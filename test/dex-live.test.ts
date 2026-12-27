// DEX 价差实盘的状态机（src/varlighter/live.ts，docs/dexspread.md 第 13 节）的失败场景：零成交、部分成交、单腿回补、结果未知、
// 进程重启、平仓重试、对账、凭据被移除。v0.112.0 起开平仓信号来自策略（prepare / signalClose），不再跟随模拟盘。下单连接器、账户、报价全是替身，库是临时目录里的真实 SQLite；不连任何外部服务。
// 贯穿的要求：结果未知的单不重发（L039、L093）；同一自编号不发两次；同一时刻只有一笔单在途；告警、事件与日志不带账户标识。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';
import { dexCommandKey, type DexCommandWrite } from '../src/dex/command-write.ts';
import type { TradeRequestStatus } from '../src/trade-request.ts';
import { fetchShardedLighterAccount, type AccountSnapshot } from '../src/varlighter/accounts.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_KEY, LIVE_EXEC_MORE_KEY, LIVE_EXEC_STOP_KEY, LIVE_RUNTIME_KEY, LIVE_SETTINGS_KEY, LIVE_SKIP_STATS_KEY, LiveError, QUIET_RECHECK_GONE, REVERT_ABORT_COOLDOWN_MS, REVERT_ROOM_ABORT_COOLDOWN_MS, SKIP_EVENT_MS, createLiveTrader, type LiveAlert, type LiveLimits, type LivePosition, type LiveSignal, type LiveSkipStats, type LiveTrader } from '../src/varlighter/live.ts';
import { accountHashOf, keyVenueOf, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { isHyperliquidVenue, pairKey, type LegInfo, type LiveVenue, type PairInfo, type Sample, type VenueId } from '../src/varlighter/model.ts';
import { createEntropyTrader, createLighterTrader, verifyEntropyAgent, ORDER_EXPIRY_MS, type OrderOutcome, type ResolveOutcome, type VenueOrder, type VenueTrader } from '../src/varlighter/orders.ts';
import { hedgeBound } from '../src/varlighter/plan.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { Direction } from '../src/varlighter/strategy.ts';
import type { LiveView } from '../src/varlighter/views.ts';
import { openSettingsEngine } from './fixtures/dex-live-settings.ts';
import { agentResponse } from './fixtures/dex-agent.ts';

const T0 = Date.parse('2026-11-27T15:00:00Z');
// 假凭据：编号与地址挑不会偶然出现在别处的值，用来核对输出里不带它们。
const ACCOUNT = 987654, RH_ACCOUNT = 876543, ADDRESS = '0x00000000000000000000000000000000000000ab';
const LIGHTER_KEY = 'ab'.repeat(40), RH_KEY = 'cd'.repeat(40), ENTROPY_KEY = '0x' + '11'.repeat(32);
const ALL_KEYS: LiveKeys = { lighter: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY }, rh: { accountIndex: RH_ACCOUNT, apiKeyIndex: 6, privateKey: RH_KEY }, entropy: { address: ADDRESS, privateKey: ENTROPY_KEY } };
// live.ts 里没有导出的时限：重试间隔、按账户持仓核对的起点、结果一直不明的上限、对账间隔。
const RETRY_MS = 5_000, UNKNOWN_FIRST_MS = 2_000, CHECK_LIGHTER_MS = 60_000, CHECK_ENTROPY_MS = 20_000, UNKNOWN_STUCK_MS = 15 * 60_000, RECONCILE_MS = 60_000, ACCOUNT_FRESH_MS = 3 * 60_000;

const leg = (venue: VenueId, symbol: string, id: number): LegInfo => ({ venue, symbol, market: { venue, symbol, name: symbol, id, ...(venue === 'entropy' ? { coin: `io:${symbol}` } : {}), mark: 100, index: null, fundingHourly: 0,
  sizeDecimals: venue === 'var' ? null : 2, priceDecimals: venue === 'var' ? null : 2, minBase: venue === 'var' ? 0 : 0.01, minQuote: venue === 'var' ? 0 : 10, takerFeeBps: 0 } });
const pairOf = (a: LegInfo, b: LegInfo, ratio = 1, extra: Partial<PairInfo> = {}): PairInfo => ({ key: pairKey(a, b, ratio), a, b, ratio, symbol: a.symbol, name: a.symbol, kind: 'equity', identity: 'verified', gapBps: 0, custom: false, note: '', ...extra });
/** 主用配对：Lighter 主网对 Entropy，乘数 1。 */
const NVDA = pairOf(leg('lighter', 'NVDA', 7), leg('entropy', 'NVDA', 3));
/** 乘数 2：A（Lighter RH）价约为 B（Lighter 主网）的两倍，两条腿都与 NVDA 不重合。 */
const GOLD = pairOf(leg('rh', 'XAU', 11), leg('lighter', 'PAXG', 12), 2);
/** 与 NVDA 共用 Entropy 那条腿。 */
const SHARED = pairOf(leg('rh', 'NVDA', 13), leg('entropy', 'NVDA', 3));
const VARP = pairOf(leg('var', 'NVDA', 0), leg('lighter', 'NVDA', 7));
const MISMATCH = pairOf(leg('rh', 'TSLA', 14), leg('lighter', 'TSLA', 15), 1, { identity: 'mismatch' });
const PAIRS = [NVDA, GOLD, SHARED, VARP, MISMATCH];
/** v0.117.0 及以前的执行方式。 */
const LEGACY_EXEC = { firstLeg: 'a', hedgeWaitSec: 0, revertMinNetBps: -100 } as const;
const LEGACY_BRAKES = { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 0, missPauseCount: 0, momentumBlockBps: 0 } as const;
const bookKey = (venue: string, symbol: string) => `${venue}:${symbol}`;
const positionSymbol = (info: LegInfo) => info.venue === 'entropy' ? info.market.coin! : info.symbol;

function sample(key: string, t: number, aMid: number, bMid: number, ratio = 1, extra: Partial<Sample> = {}): Sample {
  return {
    symbol: key, t, receivedAt: t, regime: 'all', ratio, captureKind: 'decision', decisionAt: t, aRxAt: t, bRxAt: t, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: t, aMark: aMid, aIndex: null, aFunding: 0, aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.02, aAsk1k: aMid + 0.02, aBid100k: null, aAsk100k: null, aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: t - 500, bMark: bMid, bIndex: bMid, bFunding: 0, bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.02, bAsk1k: bMid + 0.02, bBid100k: null, bAsk100k: null, bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bBidTk: null, bAskTk: null, bTkAt: null, ...extra,
  };
}

interface Sent { venue: LiveVenue; symbol: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; clientId: number; at: number }
/** 一笔单的剧本：给状态机的结果，以及交易所那边真实成交了多少（默认与结果一致；结果未知时默认 0）。 */
type Script = { outcome: OrderOutcome | ((order: VenueOrder) => OrderOutcome); real?: number | ((order: VenueOrder) => number) } | 'hang';
const done = (filledQty: number, avgPrice: number | null, note = '替身'): OrderOutcome => ({ kind: 'done', filledQty, avgPrice, note });
const unknown = (reason = '请求没有应答'): { kind: 'unknown'; reason: string } => ({ kind: 'unknown', reason });
/** 查单读成功了，但交易所没有这笔单的最终结果。 */
const absent = (reason = '交易所查无此单'): ResolveOutcome => ({ kind: 'absent', reason });
/** 成交：不给数量就全部成交，不给价格就按限价成交。 */
const fill = (qty?: number, price?: number | null): Script => ({ outcome: order => done(qty ?? order.qty, price === undefined ? order.limit : price) });
const miss = (): Script => ({ outcome: done(0, null, '未成交') });
/** 结果未知；real 是交易所那边实际成交的量（'all' 为全部）。 */
const lost = (real: number | 'all' = 0): Script => ({ outcome: unknown(), real: real === 'all' ? order => order.qty : real });

function harness(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-live-'));
  const dbFile = path.join(dir, 'varlighter.sqlite');
  let store = openVarLighterStore(dbFile);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const retiredOutput: { view: ReturnType<LiveTrader['view']>; alerts: LiveAlert[] }[] = [];
  const s = {
    clock: T0, keys: { ...ALL_KEYS } as LiveKeys, keysProblem: null as string | null, venueProblem: {} as Partial<Record<LiveVenue, string>>,
    pairs: new Map(PAIRS.map(pair => [pair.key, pair])), catalog: true,
    quoteAt: new Map<string, number>(), quoteChangedAt: new Map<string, number>(),
    quotes: new Map<string, { bid: number; ask: number } | null>([['lighter:NVDA', { bid: 100.29, ask: 100.31 }], ['entropy:NVDA', { bid: 99.99, ask: 100.01 }], ['rh:XAU', { bid: 200.59, ask: 200.61 }], ['lighter:PAXG', { bid: 99.99, ask: 100.01 }],
      ['rh:NVDA', { bid: 100.29, ask: 100.31 }], ['rh:TSLA', { bid: 100.29, ask: 100.31 }], ['lighter:TSLA', { bid: 99.99, ask: 100.01 }]]),
    /** 交易所那边的真实持仓（场所:代码 → 带符号数量）。 */ book: new Map<string, number>(),
    cachedBook: null as Map<string, number> | null, readError: 'HTTP 500', failedVenue: null as LiveVenue | null,
    available: { lighter: 1000, rh: 1000, entropy: 1000, xyz: 1000 } as Record<LiveVenue, number>,
    /** 定时读到账户的时刻：不设就是此刻，null 为还没读到。 */ accountAt: {} as Partial<Record<LiveVenue, number | null>>,
    readFails: false, /** 设了就让现读账户挂起到它 resolve（模拟读的期间状态变化）。 */ readGate: null as Promise<void> | null, fees: { lighter: 2, rh: 2, entropy: 5, xyz: 5 } as Record<LiveVenue, number>,
    place: { lighter: [], rh: [], entropy: [], xyz: [] } as Record<LiveVenue, Script[]>, resolve: { lighter: [], rh: [], entropy: [], xyz: [] } as Record<LiveVenue, ResolveOutcome[]>, stopped: false,
    resolveGate: {} as Partial<Record<LiveVenue, Promise<void>>>,
    realTrader: {} as Partial<Record<LiveVenue, VenueTrader>>,
    boundShard: {} as Partial<Record<LiveVenue, number>>,
    freshByVenue: {} as Partial<Record<LiveVenue, AccountSnapshot>>,
    sent: [] as Sent[], resolved: [] as { venue: LiveVenue; clientId: number; sentAt: number; at: number }[], reads: [] as LiveVenue[], logs: [] as string[], traders: [] as LiveTrader[],
    queriedOrders: [] as VenueOrder[],
    maxConcurrent: 0,
    /** v0.117.0 及以前的执行方式（先发 A 腿、第二腿不重试、回归平仓不收紧限价）：这个文件里 v0.118.0 以前的用例都按它跑；第 23 节的用例把它关掉用默认值。 */
    legacyExec: true, wakes: [] as number[], quoteReads: 0,
    /** 状态机请引擎在静默期满时复判的记录；recheckFails 让这个回调抛错。 */
    rechecks: [] as { symbol: string; delayMs: number }[], recheckFails: false,
  };
  const quote = (info: LegInfo) => {
    s.quoteReads++;
    const key = bookKey(info.venue, info.symbol), value = s.quotes.get(key);
    return value ? { ...value, at: s.quoteAt.get(key) ?? s.clock, changedAt: s.quoteChangedAt.get(key) ?? s.clock - 1_000 } : null;
  };
  const inFlight: Record<LiveVenue, number> = { lighter: 0, rh: 0, entropy: 0, xyz: 0 };
  const snapshot = (venue: LiveVenue, book = s.book): AccountSnapshot => ({ collateral: 1000, available: s.available[venue],
    positions: [...book].filter(([key, size]) => key.startsWith(`${venue}:`) && Math.abs(size) > 1e-9).map(([key, size]) => ({ symbol: key.slice(venue.length + 1), size, valueUsd: Math.abs(size) * 100 })) });
  const symbolOf = (venue: LiveVenue, order: VenueOrder) => isHyperliquidVenue(venue) ? order.market.coin! : order.market.symbol;
  const trader = (venue: LiveVenue) => ({
    boundAccountOf() { return s.boundShard[venue] ?? null; },
    async place(order: VenueOrder): Promise<OrderOutcome> {
      assert.equal(++inFlight[venue], 1, `同一场所 ${venue} 同一时刻只有一笔单在途`);
      s.maxConcurrent = Math.max(s.maxConcurrent, inFlight.lighter + inFlight.rh + inFlight.entropy + inFlight.xyz);
      s.sent.push({ venue, symbol: symbolOf(venue, order), side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, clientId: order.clientId, at: s.clock });
      try {
        await new Promise(resolve => setImmediate(resolve));
      } finally {
        inFlight[venue]--;
      }
      const script = s.place[venue].shift() ?? fill();
      // 进程在等应答时被杀掉：这个调用永远不返回。
      if (script === 'hang') return new Promise<OrderOutcome>(() => {});
      const outcome = typeof script.outcome === 'function' ? script.outcome(order) : script.outcome;
      const real = typeof script.real === 'function' ? script.real(order) : script.real ?? (outcome.kind === 'done' ? outcome.filledQty : 0);
      const key = bookKey(venue, symbolOf(venue, order));
      s.book.set(key, Math.round(((s.book.get(key) ?? 0) + (order.side === 'buy' ? 1 : -1) * real) * 1e9) / 1e9);
      return outcome;
    },
    async resolve(order: VenueOrder, sentAt: number): Promise<ResolveOutcome> {
      s.resolved.push({ venue, clientId: order.clientId, sentAt, at: s.clock });
      s.queriedOrders.push(order);
      await new Promise(resolve => setImmediate(resolve));
      if (s.resolveGate[venue]) await s.resolveGate[venue];
      return s.resolve[venue].shift() ?? unknown('交易所暂时查不到这笔单');
    },
  });
  const traders = { lighter: trader('lighter'), rh: trader('rh'), entropy: trader('entropy'), xyz: trader('xyz') };
  /** 建一个实盘状态机（再调一次相当于进程重启：同一个库，内存状态全部重来）。 */
  function boot(verifyEntropy?: Parameters<typeof createLiveTrader>[0]['verifyEntropy']): LiveTrader {
    if (s.legacyExec && !store.state(LIVE_EXEC_MORE_KEY)) store.setState(LIVE_EXEC_MORE_KEY, LEGACY_EXEC, s.clock);
    if (s.legacyExec && !store.state(LIVE_EXEC_BRAKES_KEY)) store.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, s.clock);
    const live = createLiveTrader({
      wake: delayMs => { s.wakes.push(delayMs); },
      recheck: (symbol, delayMs) => { if (s.recheckFails) throw new Error('替身：复判排不上'); s.rechecks.push({ symbol, delayMs }); },
      store, stopped: () => s.stopped, now: () => s.clock, log: line => { s.logs.push(line); },
      keys: { read: () => ({ keys: s.keysProblem ? {} : s.keys, problem: s.keysProblem }), view: () => ({ lighter: !!s.keys.lighter, rh: !!s.keys.rh, entropy: !!s.keys.entropy, entropy_scalp: !!s.keys.entropy_scalp }), accounts: () => ({}), set() { assert.fail('状态机不改凭据'); }, remove() { assert.fail('状态机不改凭据'); } },
      trader: (venue, keys) => { assert.ok(keys[keyVenueOf(venue)], '没有凭据的场所不该取连接器'); return s.realTrader[venue] ?? traders[venue]; },
      venueProblem: venue => s.venueProblem[venue] ?? null,
      verifyEntropy,
      pairOf: key => s.catalog ? s.pairs.get(key) : undefined,
      quote,
      takerFeeBps: info => s.fees[info.venue as LiveVenue],
      account: venue => { const at = s.accountAt[venue]; return at === null ? null : { at: at ?? s.clock, snapshot: snapshot(venue, s.cachedBook ?? s.book) }; },
      readPositions: async venue => {
        s.reads.push(venue);
        if (s.readGate && (!s.failedVenue || venue === s.failedVenue)) await s.readGate;
        if (s.readFails || venue === s.failedVenue) throw new Error(s.readError);
        return snapshot(venue);
      },
      readAccount: async venue => { s.reads.push(venue); if (s.readGate) await s.readGate; if (s.readFails) throw new Error('HTTP 500'); return s.freshByVenue[venue] ?? snapshot(venue); },
      signalFor: () => new AbortController().signal,
    });
    s.traders.push(live);
    return live;
  }
  const api = {
    s, get store() { return store; }, boot,
    reopen() {
      for (const live of s.traders.splice(0)) retiredOutput.push({ view: live.view(), alerts: live.alerts() });
      store.close();
      store = openVarLighterStore(dbFile);
      return boot();
    },
    /** 打开总开关并勾选配对。 */
    enable(live: LiveTrader, pairs: PairInfo[], limits: Partial<LiveLimits> = {}) { return live.update({ on: true, pairs: pairs.map(pair => pair.key), limits: { ...DEFAULT_LIVE_SETTINGS.limits, ...limits } }, key => s.pairs.has(key)); },
    /** 策略发出开仓信号并等这一轮推进结束；返回被挡下的原因，提交了为 null。 */
    async open(live: LiveTrader, pair: PairInfo, options: { direction?: Direction; notionalUsd?: number; aMid?: number; bMid?: number; sample?: Partial<Sample> } = {}): Promise<string | null> {
      const reason = commit(live.prepare(pair, sig(options.direction ?? 'a_rich', options.notionalUsd ?? 100), sample(pair.key, s.clock, options.aMid ?? (pair.ratio === 1 ? 100.3 : 100.3 * pair.ratio), options.bMid ?? 100, pair.ratio, options.sample)));
      await live.idle();
      return reason;
    },
    /** 策略发出平仓信号。 */
    async closeSignal(live: LiveTrader, pair: PairInfo, reason = 'revert'): Promise<void> {
      live.signalClose(pair.key, reason);
      await live.idle();
    },
    /** 时钟前进一段并推进一轮。 */
    async step(live: LiveTrader, ms: number): Promise<void> { s.clock += ms; live.tick(); await live.idle(); },
    async run(live: LiveTrader, totalMs: number, stepMs = 1_000): Promise<void> { for (let passed = 0; passed < totalMs; passed += stepMs) await api.step(live, stepMs); },
    position(live: LiveTrader, pair: PairInfo = NVDA): LivePosition { const found = live.view().positions.find(item => item.symbol === pair.key); assert.ok(found, `${pair.key} 应有未结束的实盘持仓`); return found; },
    trades: (live: LiveTrader) => live.view().trades,
    resolvedCount: () => s.resolved.length,
    alerts: (): LiveAlert[] => s.traders.flatMap(live => live.alerts()),
    events: () => store.events(1000).filter(item => item.kind === 'live').map(item => item.message).reverse(),
    /** 发出的单的简写：场所 方向 数量（只减仓的加 R）。 */
    orders: (from = 0) => s.sent.slice(from).map(item => `${item.venue} ${item.side} ${item.qty}${item.reduceOnly ? ' R' : ''}`),
    /** 每个用例结束时都调：自编号不重复且递增；任何输出里都没有账户编号、地址与私钥。 */
    check(): void {
      const ids = s.sent.map(item => item.clientId);
      assert.equal(new Set(ids).size, ids.length, '同一个自编号发了两次');
      ids.forEach((id, index) => { assert.ok(Number.isSafeInteger(id) && id > 0 && id < 2 ** 48, '自编号须为小于 2^48 的正整数'); if (index > 0) assert.ok(id > ids[index - 1]!, '自编号须递增'); });
      for (const item of s.sent) assert.ok(item.qty > 0 && item.limit > 0 && Number.isFinite(item.qty) && Number.isFinite(item.limit), '发出的单数量与限价须为正');
      const output = JSON.stringify([retiredOutput, api.alerts(), store.events(1000), s.logs, s.traders.map(live => live.view()), store.state(LIVE_RUNTIME_KEY), store.state(LIVE_SETTINGS_KEY), store.state(LIVE_EXEC_KEY), store.state(LIVE_SKIP_STATS_KEY), store.liveActive(), store.liveClosed(100)]).toLowerCase();
      for (const secret of [String(ACCOUNT), String(RH_ACCOUNT), ADDRESS.slice(2), LIGHTER_KEY.slice(0, 16), RH_KEY.slice(0, 16), ENTROPY_KEY.slice(2, 18)]) assert.ok(!output.includes(secret), `输出里带了账户标识或私钥：${secret.slice(0, 6)}…`);
    },
  };
  return api;
}
/** 一笔刚落库、还没发出第一腿的开仓意图（进程在落库与发送之间退出时库里就是这样）。 */
const intent = (openedAt: number): LivePosition => {
  const side = (info: LegInfo, way: 'buy' | 'sell') => ({ venue: info.venue as LiveVenue, accountHash: accountHashOf(info.venue as LiveVenue, ALL_KEYS)!, symbol: positionSymbol(info), side: way, qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: info.market, code: info.symbol });
  return { id: 'lseed-1', symbol: NVDA.key, direction: 'a_rich', ratio: 1, state: 'opening', step: 'a', openedAt, updatedAt: openedAt, closedAt: null, a: side(NVDA.a, 'sell'), b: side(NVDA.b, 'buy'),
    plan: { qty: 1, limit: 99.97 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '' };
};
/** 策略的开仓信号（读数只记在持仓上，状态机不拿它判断）。 */
const sig = (direction: Direction, notionalUsd: number): LiveSignal => ({ direction, notionalUsd, strategy: { entrySpread: 30, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false } });
/** 引擎拿到可提交的开仓就提交；被挡下的返回原因。 */
const commit = (result: string | (() => void)): string | null => { if (typeof result === 'string') return result; result(); return null; };
const near = (actual: number | null, expected: number, label = '') => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-6, `${label} 实际 ${actual}，应为 ${expected}`);
const liveError = (work: () => unknown): [string, number] | null => { try { work(); } catch (error) { assert.ok(error instanceof LiveError, `应为 LiveError：${String(error)}`); return [error.code, error.status]; } return null; };

test('重启的原账户指纹约束查单、账户判零、对冲和平仓；旧记录转人工且能逐笔结清', async t => {
  for (const fault of ['other-account', 'legacy-leg', 'legacy-intent', 'different-intent', 'rotated-key']) {
    const h = harness(t), live = h.boot();
    h.enable(live, [NVDA]);
    h.s.place.lighter.push(lost('all'));
    await h.open(live, NVDA);
    const saved = h.store.liveActive()[0]!;
    assert.equal(saved.pending!.accountHash, saved.a.accountHash);
    assert.equal(saved.b.accountHash, accountHashOf('entropy', ALL_KEYS));
    if (fault === 'other-account') h.s.keys = { ...ALL_KEYS, lighter: { ...ALL_KEYS.lighter!, accountIndex: ACCOUNT + 1 } };
    if (fault === 'legacy-leg') delete saved.b.accountHash;
    if (fault === 'legacy-intent') delete saved.pending!.accountHash;
    if (fault === 'different-intent') saved.pending!.accountHash = saved.b.accountHash;
    if (fault === 'rotated-key') h.s.keys = { ...ALL_KEYS, lighter: { ...ALL_KEYS.lighter!, privateKey: 'ef'.repeat(40), apiKeyIndex: 9 } };
    h.store.saveLive(saved);
    h.s.resolve.lighter.push({ kind: 'done', filledQty: saved.pending!.qty, avgPrice: saved.pending!.limit, note: '原单' });
    const recovered = h.boot();
    await h.step(recovered, ORDER_EXPIRY_MS.lighter + 1);
    if (fault === 'rotated-key') {
      assert.equal(h.position(recovered).state, 'open'); assert.equal(h.s.resolved.length, 1); assert.equal(h.s.sent.length, 2);
      h.s.keys = { ...ALL_KEYS, lighter: { ...ALL_KEYS.lighter!, accountIndex: ACCOUNT + 1 } };
      recovered.close({ id: saved.id }); await recovered.idle();
      assert.equal(h.s.sent.length, 2); assert.equal(h.position(recovered).state, 'stuck');
    } else {
      assert.equal(h.position(recovered).state, 'stuck', fault);
      assert.deepEqual([h.s.resolved.length, h.s.reads.length, h.s.sent.length], [0, 0, 1]);
      assert.throws(() => recovered.resume(), /先处理/);
      recovered.dismiss({ id: saved.id, confirm: 'DISMISS' }); recovered.resume();
      assert.equal(h.trades(recovered)[0]!.closeReason, 'dismissed');
    }
  }
});

test('实盘开平仓：先下 A、按 A 的实际成交量乘乘数下 B，跟随模拟盘平仓；净盈亏含两腿手续费，名义取模拟名义与单笔上限的较小值', async t => {
  const h = harness(t), live = h.boot();
  h.enable(live, [NVDA, GOLD]);
  assert.deepEqual(live.settings().limits, { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 });
  h.s.place.lighter.push(fill(1, 100.25), fill(1, 100.05));
  h.s.place.entropy.push(fill(1, 100.02), fill(1, 100));
  // 模拟盘名义 500，实盘单笔上限 100：A 腿 1.00（100 ÷ B 中间价 100），卖出限价 = 可成交买价 100.28 下浮默认 A 腿滑点 2 基点向下取整（100.25）。
  await h.open(live, NVDA, { notionalUsd: 500 });
  assert.deepEqual(h.s.sent.map(({ clientId: _id, at: _at, ...rest }) => rest), [
    { venue: 'lighter', symbol: 'NVDA', side: 'sell', qty: 1, limit: 100.25, reduceOnly: false },
    // B 的限价按下单时的盘口卖一 100.01 上浮 30 基点（100.31003）、5 位有效数字严格向上取整为 100.32。
    { venue: 'entropy', symbol: 'io:NVDA', side: 'buy', qty: 1, limit: 100.32, reduceOnly: false },
  ]);
  const opened = h.position(live);
  assert.deepEqual([opened.state, opened.pending, opened.singleLeg, opened.a.qty, opened.b.qty, opened.a.estimated, opened.b.estimated, opened.a.symbol, opened.b.symbol], ['open', null, false, 1, 1, false, false, 'NVDA', 'io:NVDA']);
  near(opened.a.entryQuote, 100.25); near(opened.b.entryQuote, 100.02);
  assert.deepEqual([live.venueInUse('lighter'), live.venueInUse('entropy'), live.venueInUse('rh')], [true, true, false]);
  assert.ok(h.events().some(text => /^实盘开仓：Lighter 卖 1\.000000，Entropy 买 1\.000000$/.test(text)));
  // 持仓期间不动。
  await h.run(live, 30_000);
  assert.equal(h.s.sent.length, 2);

  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(h.s.sent.slice(2).map(({ clientId: _id, at: _at, ...rest }) => rest), [
    // 平仓两腿都只减仓；保护价至少 50 基点。
    { venue: 'lighter', symbol: 'NVDA', side: 'buy', qty: 1, limit: 100.82, reduceOnly: true },
    { venue: 'entropy', symbol: 'io:NVDA', side: 'sell', qty: 1, limit: 99.49, reduceOnly: true },
  ]);
  const [trade] = h.trades(live);
  assert.deepEqual([trade!.state, trade!.closeReason, trade!.singleLeg, live.view().positions.length], ['closed', 'revert', false, 0]);
  // A 卖 100.25 买回 100.05 赚 0.20，B 买 100.02 卖 100.00 亏 0.02；手续费 A 2 基点 ×（100.25 + 100.05）、B 5 基点 ×（100.02 + 100.00）。
  const expected = 0.20 - 0.02 - (100.25 + 100.05) * 2 / 10_000 - (100.02 + 100) * 5 / 10_000;
  near(trade!.netUsd, expected, '净盈亏');
  near(trade!.a.feesUsd, 0.04006); near(trade!.b.feesUsd, 0.10001);
  near(live.view().todayNetUsd, expected); near(live.view().totals.netUsd, expected);
  assert.deepEqual([live.view().totals.trades, live.view().totals.wins, live.venueInUse('lighter')], [1, 1, false]);
  assert.deepEqual([...h.s.book.values()].filter(size => size !== 0), [], '交易所那边也平了');

  // 模拟名义 50 小于单笔上限：按 50 下，A 买入方向（a_cheap）。
  await h.open(live, NVDA, { notionalUsd: 50, direction: 'a_cheap' });
  assert.deepEqual(h.orders(4), ['lighter buy 0.5', 'entropy sell 0.5']);
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(6), ['lighter sell 0.5 R', 'entropy buy 0.5 R']);

  // 乘数 2：计划 A 0.50（B 1.00 ÷ 2）；A 只成交 0.30，B 按 0.30 × 2 = 0.60 对冲，不按计划的 1.00。
  h.s.place.rh.push(fill(0.3));
  await h.open(live, GOLD);
  assert.deepEqual(h.orders(8), ['rh sell 0.5', 'lighter buy 0.6']);
  const gold = h.position(live, GOLD);
  assert.deepEqual([gold.state, gold.a.qty, gold.b.qty, gold.ratio, gold.singleLeg], ['open', 0.3, 0.6, 2, false]);
  await h.closeSignal(live, GOLD);
  assert.deepEqual(h.orders(10), ['rh buy 0.3 R', 'lighter sell 0.6 R']);
  assert.equal(live.view().totals.trades, 3);
  h.check();
});

test('不开仓的条件：总开关、配对未勾选、凭据、签名器、账户读数、余额、预演不通过——都不发任何订单', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  const skips = new Set<string>();
  async function refused(label: string, pair: PairInfo, pattern: RegExp, options: Parameters<typeof h.open>[2] = {}): Promise<void> {
    const before = live.view().lastSkip;
    await h.open(live, pair, options);
    assert.deepEqual([s.sent.length, live.view().positions.length, h.store.liveActive().length], [0, 0, 0], `${label}：不该有订单与持仓`);
    const skip = live.view().lastSkip;
    assert.ok(skip && skip !== before, `${label}：应记下没跟的原因`);
    assert.deepEqual([skip.symbol, skip.at], [pair.key, s.clock], label);
    assert.match(skip.reason, pattern, label);
    skips.add(`${pair.key}
${skip.reason}`);
  }
  // 默认设置：总开关关。
  assert.deepEqual(live.settings(), DEFAULT_LIVE_SETTINGS);
  await refused('默认总开关关', NVDA, /^实盘总开关未开$/);
  live.update({ on: false, pairs: [NVDA.key], limits: DEFAULT_LIVE_SETTINGS.limits }, () => true);
  await refused('勾了配对但总开关关', NVDA, /^实盘总开关未开$/);
  h.enable(live, [GOLD]);
  await refused('总开关开但这个配对没勾', NVDA, /^这个配对没有开实盘$/);
  h.enable(live, [NVDA, VARP, MISMATCH]);

  await refused('带 Var 腿', VARP, /带 Var 腿的配对不上实盘/);
  s.keysProblem = '实盘凭据文件读不懂，未使用：不是有效的 JSON';
  await refused('凭据文件读不懂', NVDA, /实盘凭据文件读不懂/);
  s.keysProblem = null;
  s.keys = { entropy: ALL_KEYS.entropy };
  await refused('缺 A 腿凭据', NVDA, /^Lighter 还没有录入凭据$/);
  s.keys = { lighter: ALL_KEYS.lighter, rh: ALL_KEYS.rh };
  await refused('缺 B 腿凭据', NVDA, /^Entropy 还没有录入凭据$/);
  s.keys = {};
  await refused('都没有凭据', NVDA, /还没有录入凭据/);
  s.keys = { ...ALL_KEYS };
  s.venueProblem = { lighter: 'Lighter 签名器文件不存在' };
  await refused('签名器不可用', NVDA, /^Lighter 签名器文件不存在$/);
  s.venueProblem = {};
  s.accountAt = { lighter: null };
  await refused('A 腿账户还没读到', NVDA, /^Lighter 账户读数不够新$/);
  s.accountAt = { entropy: s.clock - ACCOUNT_FRESH_MS - 1 };
  await refused('B 腿账户读数过期', NVDA, /^Entropy 账户读数不够新$/);
  s.accountAt = {};
  live.update({ exec: { autoSizeByBalance: false } }, () => true);
  s.available.lighter = 99.99;
  await refused('关闭余额自动缩量后 A 腿可用余额不足', NVDA, /^Lighter 可用余额 99\.99 不足单笔金额 100$/);
  live.update({ exec: { autoSizeByBalance: true } }, () => true);
  s.available.lighter = 1000;
  s.available.entropy = 0;
  await refused('B 腿可用余额为 0', NVDA, /^Entropy 可用余额 0\.00 不足最小金额 10$/);
  s.available.entropy = 1000;
  // 下单预演不通过：报价太旧、两腿报价对不齐、金额小于场所下限、规格不同。
  await refused('报价太旧', NVDA, /较慢一腿报价 91 秒前/, { sample: { aAt: s.clock - 91_000, bAt: s.clock - 91_000 } });
  await refused('两腿报价对不齐', NVDA, /报价相差 80 秒/, { sample: { bAt: s.clock - 80_000 } });
  await refused('小于最小金额', NVDA, /不小于 Lighter 最小金额 10 USDC/, { notionalUsd: 5 });
  await refused('数量取整后为 0', NVDA, /取整后数量 0\.00/, { notionalUsd: 0.5 });
  await refused('两边规格不同', MISMATCH, /规格不同/);
  await refused('缺可成交价', NVDA, /./, { sample: { aBid1k: null, aAsk1k: null, aBid0: 0, aAsk0: 0 } });

  assert.equal(h.events().filter(text => text.startsWith('实盘没有开仓：')).length, skips.size, '每个配对的每种原因留一条事件（10 分钟内不重复）');
  assert.deepEqual([s.sent.length, s.resolved.length, s.reads.length, h.store.liveClosed(10).length], [0, 0, 0, 0], '全程没有发单、查单、现读账户，也没有留下持仓记录');
  // 条件恢复后照常开仓；账户读数刚好在时限上算新的。
  s.accountAt = { lighter: s.clock - ACCOUNT_FRESH_MS };
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
  h.check();
});

test('不开仓的条件：同配对已有持仓、腿被占用、到持仓上限、已停止', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD, SHARED], { maxOpen: 1 });
  await h.open(live, NVDA);
  assert.equal(s.sent.length, 2);
  await h.open(live, NVDA);
  assert.match(live.view().lastSkip!.reason, /^这个配对已有实盘持仓$/);
  await h.open(live, SHARED);
  assert.match(live.view().lastSkip!.reason, /^有一条腿已被别的实盘持仓占用$/, '同一场所同一代码上的两笔持仓无法各自对账');
  await h.open(live, GOLD);
  assert.match(live.view().lastSkip!.reason, /^实盘持仓已到上限 1 笔$/);
  assert.deepEqual([s.sent.length, live.view().positions.length], [2, 1], '被挡下的都没有发单');
  h.enable(live, [NVDA, GOLD, SHARED], { maxOpen: 2 });
  await h.open(live, GOLD);
  assert.deepEqual(h.orders(2), ['rh sell 0.5', 'lighter buy 1']);
  await h.open(live, SHARED);
  assert.match(live.view().lastSkip!.reason, /^有一条腿已被别的实盘持仓占用$/);
  assert.equal(s.sent.length, 4);
  h.check();
});

test('当日已实现亏损到上限：告警并不再开仓，第二天（UTC）恢复', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA], { dailyLossUsd: 1 });
  // A 卖 100 买回 101.5，亏 1.5。
  s.place.lighter.push(fill(1, 100), fill(1, 101.5));
  s.place.entropy.push(fill(1, 100), fill(1, 100));
  await h.open(live, NVDA);
  assert.equal(h.alerts().length, 0);
  await h.closeSignal(live, NVDA);
  const net = live.view().todayNetUsd;
  assert.ok(net < -1.5 && net > -1.7, `当日净 ${net}`);
  assert.deepEqual(h.alerts().map(item => [item.key.split(':')[0], /当日已实现亏损 1\.\d\d 美元，达到上限 1 美元/.test(item.text)]), [['loss', true]]);
  await h.open(live, NVDA);
  assert.match(live.view().lastSkip!.reason, /^当日已实现亏损达到上限 1 美元$/);
  assert.equal(s.sent.length, 4);
  assert.equal(live.view().halt, null, '亏损上限不是停止，第二天自己恢复');
  // 过了 UTC 零点。
  s.clock = Date.parse('2026-11-28T00:00:01Z');
  await h.open(live, NVDA);
  assert.equal(s.sent.length, 6);
  h.check();
});

test('第一腿零成交或被拒：放弃，不发第二腿，不算单腿也不计入成交笔数', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  for (const [label, script] of [['IOC 未成交', miss()], ['交易所拒绝', { outcome: done(0, null, '交易所拒绝：margin') }], ['没有发出', { outcome: done(0, null, '没有发出：读不到下一个 nonce') }]] as [string, Script][]) {
    const before = s.sent.length;
    s.place.lighter.push(script);
    await h.open(live, NVDA);
    assert.deepEqual(h.orders(before), ['lighter sell 1'], `${label}：只发了第一腿`);
    assert.equal(live.view().positions.length, 0, label);
    const trade = h.trades(live)[0]!;
    assert.deepEqual([trade.state, trade.closeReason, trade.netUsd, trade.singleLeg, trade.a.qty, trade.b.qty, trade.note], ['closed', 'not_filled', 0, false, 0, 0, 'Lighter 第一腿没有成交，放弃'], label);
  }
  assert.deepEqual(live.view().totals, { trades: 0, netUsd: 0, wins: 0 }, '没成交的不算笔数');
  for (const [label, trader] of [['逐笔累加', live], ['重启后从库里读', h.boot()]] as const) assert.deepEqual(trader.view().outcomes?.total, { traded: 0, notFilled: 3, other: 0, singleLeg: 0, unsent: 0 }, `${label}：第一腿发出去没成交，不算发单前放弃`);
  assert.deepEqual([live.view().paused, live.view().halt, h.alerts()], [{}, null, []]);
  assert.equal(h.events().filter(text => text === '实盘未开成：Lighter 第一腿没有成交，放弃').length, 3);
  // 放弃之后可以立刻再开。
  await h.open(live, NVDA);
  assert.equal(h.position(live).state, 'open');
  h.check();
});

test('第二腿零成交：第一腿只减仓反向平掉，记单腿；连续两次单腿暂停该配对并告警，中间有一笔正常的则重新计数', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 2 });
  const single = async (label: string) => {
    const before = s.sent.length;
    s.place.lighter.push(fill(1, 100.25), fill(1, 100.35));
    s.place.entropy.push(miss());
    await h.open(live, NVDA);
    assert.deepEqual(h.orders(before), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R'], `${label}：A 多出的 1 只减仓买回`);
    const trade = h.trades(live)[0]!;
    assert.deepEqual([trade.closeReason, trade.singleLeg, trade.a.qty, trade.a.exitQty, trade.b.qty, trade.note], ['single_leg', true, 1, 1, 0, 'Entropy 第二腿没有成交，第一腿已平掉'], label);
    // 卖 100.25 买回 100.35 亏 0.10，加 A 腿两笔手续费。
    near(trade.netUsd, -0.10 - (100.25 + 100.35) * 2 / 10_000, label);
    assert.equal(live.view().positions.length, 0, label);
    assert.equal(s.book.get('lighter:NVDA'), 0, `${label}：交易所那边没有留下裸露的仓位`);
  };
  await single('第一次');
  // 回补的保护价比开仓宽：至少 100 基点，买回的限价高于卖一。
  assert.ok(s.sent[2]!.limit > 100.31 * 1.009 && s.sent[2]!.limit < 100.31 * 1.011, `回补限价 ${s.sent[2]!.limit}`);
  assert.deepEqual([live.view().paused, h.alerts()], [{}, []], '一次单腿不暂停');
  // 中间一笔两腿都成交的：单腿计数清零。
  await h.open(live, NVDA);
  await h.closeSignal(live, NVDA);
  await single('第二次（前面隔了一笔正常的）');
  assert.deepEqual(live.view().paused, {}, '不连续，不暂停');
  await single('第三次');
  assert.deepEqual(live.view().paused, { [NVDA.key]: '连续两次单腿' });
  assert.deepEqual(h.alerts().map(item => [item.key.split(':')[0], item.text.includes('连续两次单腿，已暂停这个配对的实盘')]), [['paused', true]]);
  assert.ok(h.events().includes('连续两次单腿，已暂停这个配对的实盘'));
  const before = s.sent.length;
  await h.open(live, NVDA);
  assert.match(live.view().lastSkip!.reason, /^这个配对的实盘已暂停：连续两次单腿$/);
  assert.equal(s.sent.length, before);
  // 只暂停这一个配对；暂停是持久的（重启后还在），恢复后解除。
  await h.open(live, GOLD);
  assert.equal(h.position(live, GOLD).state, 'open');
  await h.closeSignal(live, GOLD);
  const again = h.boot();
  assert.deepEqual([again.view().paused, again.settings().pairs], [{ [NVDA.key]: '连续两次单腿' }, [GOLD.key, NVDA.key].sort()]);
  const sent = s.sent.length;
  await h.open(again, NVDA);
  assert.equal(s.sent.length, sent, '重启后仍然暂停');
  again.resume();
  await h.open(again, NVDA);
  assert.equal(h.position(again).state, 'open');
  h.check();
});

test('第二腿部分成交、没有报价或数量不足：第一腿多出的部分只减仓平掉，剩下的照常持有与平仓', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD]);
  // B 只成交 0.40：A 多出 0.60 买回。
  s.place.entropy.push(fill(0.4));
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1', 'lighter buy 0.6 R']);
  let position = h.position(live);
  assert.deepEqual([position.state, position.singleLeg, position.a.qty, position.a.exitQty, position.b.qty, position.tries], ['open', true, 1, 0.6, 0.4, 0]);
  assert.deepEqual([s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [-0.4, 0.4], '两边剩下的数量对得上');
  assert.ok(h.events().some(text => text.includes('（第二腿只成交了一部分，多出的已平掉）')));
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(3), ['lighter buy 0.4 R', 'entropy sell 0.4 R'], '平仓只平剩下的');
  assert.deepEqual([h.trades(live)[0]!.singleLeg, h.trades(live)[0]!.closeReason, s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [true, 'revert', 0, 0]);

  // 回补自己也只成交一部分：接着平剩下的，不等。
  let from = s.sent.length;
  s.place.entropy.push(miss());
  s.place.lighter.push(fill(), fill(0.7), fill());
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R', 'lighter buy 0.3 R']);
  assert.deepEqual([h.trades(live)[0]!.closeReason, s.book.get('lighter:NVDA')], ['single_leg', 0]);
  live.resume();

  // 开仓时 B 腿没有报价：第一腿也不发（发第一腿前核对两腿此刻的报价）。
  from = s.sent.length;
  s.quotes.set('entropy:NVDA', null);
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(from), live.view().lastSkip?.reason], [[], 'Entropy 此刻没有报价']);
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  // 第一腿成交后 B 腿的报价才没了：不发 B，A 直接平掉。
  s.place.lighter.push({ outcome: order => { s.quotes.set('entropy:NVDA', null); return done(order.qty, order.limit); } });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['lighter sell 1', 'lighter buy 1 R'], '没有报价就不下第二腿');
  assert.equal(h.trades(live)[0]!.closeReason, 'single_leg');
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  live.resume();

  // A 成交得太少，折到 B 不够最小数量（乘数 2 的配对：A 成交 0.004 不可能，这里用 A 0.01 × 乘数 2 = 0.02，把 B 的最小数量调到 0.05）。
  from = s.sent.length;
  const tight = pairOf(GOLD.a, { ...GOLD.b, market: { ...GOLD.b.market, minBase: 0.05, minQuote: 0 } }, 2);
  s.pairs.set(tight.key, tight);
  s.place.rh.push(fill(0.01));
  await h.open(live, tight);
  assert.deepEqual(h.orders(from), ['rh sell 0.5', 'rh buy 0.01 R'], 'B 的数量不够下限时不下 B，A 平掉');
  assert.equal(h.trades(live)[0]!.closeReason, 'single_leg');

  // 回补时 A 腿没有报价：等，不消耗次数，有了报价再发。
  live.resume();
  from = s.sent.length;
  s.place.entropy.push(miss());
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R']);
  h.check();

  const g = harness(t), other = g.boot();
  g.enable(other, [NVDA]);
  g.s.place.entropy.push(miss());
  g.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  const original = g.s.place.lighter;
  original.push({ outcome: order => { g.s.quotes.set('lighter:NVDA', null); return done(order.qty, order.limit); } });
  await g.open(other, NVDA);
  assert.deepEqual(g.orders(), ['lighter sell 1', 'entropy buy 1'], 'A 腿没有报价时先不回补');
  position = g.position(other);
  assert.deepEqual([position.state, position.tries, position.singleLeg], ['opening', 0, true]);
  await g.run(other, 30_000);
  assert.equal(g.s.sent.length, 2);
  g.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await g.run(other, RETRY_MS);
  assert.deepEqual(g.orders(2), ['lighter buy 1 R']);
  assert.equal(g.trades(other)[0]!.closeReason, 'single_leg');
  g.check();
});

test('回补三次都平不掉：持仓转人工处理、停止开新仓并告警；其余持仓照常平仓；dismiss 要确认文字，有卡住的持仓时不能恢复', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 2 });
  await h.open(live, GOLD);
  s.place.entropy.push(miss());
  s.place.lighter.push(fill(), miss(), miss(), miss());
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(2), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R'], '第一次回补没成交');
  assert.deepEqual([h.position(live).state, h.position(live).tries], ['opening', 1]);
  await h.step(live, RETRY_MS - 1);
  assert.equal(s.sent.length, 5, '没到重试间隔不发');
  await h.step(live, 1);
  await h.step(live, RETRY_MS);
  assert.deepEqual(h.orders(5), ['lighter buy 1 R', 'lighter buy 1 R']);
  const limits = s.sent.slice(4).map(item => item.limit);
  assert.ok(limits[0]! < limits[1]! && limits[1]! < limits[2]! && limits[2]! <= 100.31 * 1.0301, `回补的保护价逐次放宽但不超过 300 基点：${limits.join(' ')}`);
  assert.equal(live.view().halt, null, '三次机会用完之前不停止');
  await h.step(live, RETRY_MS);
  assert.equal(s.sent.length, 7, '第四次不再发单');
  const stuck = h.position(live);
  assert.deepEqual([stuck.state, stuck.note, stuck.singleLeg, stuck.a.qty, stuck.a.exitQty, stuck.b.qty], ['stuck', 'Lighter 多出的 1 平不掉（第二腿没有补齐）', true, 1, 0, 0]);
  assert.match(live.view().halt!, /需要人工处理：Lighter 多出的 1 平不掉/);
  assert.deepEqual(h.alerts().map(item => [item.key.split(':')[0], /需要人工处理/.test(item.text)]), [['stuck', true], ['halt', true]]);
  assert.match(h.alerts()[1]!.text, /【DEX 价差实盘已停止】/);
  assert.equal(s.book.get('lighter:NVDA'), -1, '交易所那边确实留着裸露的 A 腿：必须告警');
  // 卡住之后不再自己动。
  await h.run(live, 120_000, 5_000);
  assert.equal(s.sent.length, 7);
  assert.equal(h.alerts().length, 2, '同一件事只告警一次');

  // 停止期间：不开新仓，但已有的持仓照常跟平仓信号。
  await h.closeSignal(live, NVDA);
  assert.equal(h.position(live).state, 'stuck', '卡住的持仓不会被平仓信号推动');
  await h.closeSignal(live, GOLD);
  assert.deepEqual(h.orders(7), ['rh buy 0.5 R', 'lighter sell 1 R'], '另一笔持仓照常平掉');
  await h.open(live, GOLD);
  assert.match(live.view().lastSkip!.reason, /^实盘已停止：/);
  assert.equal(s.sent.length, 9);

  // 人工处理：恢复被拒、手动平仓被拒、dismiss 要确认文字。
  const id = stuck.id;
  assert.deepEqual(liveError(() => live.resume()), ['busy', 409]);
  assert.deepEqual(liveError(() => live.close({ id })), ['busy', 409]);
  for (const body of [{ id }, { id, confirm: 'dismiss' }, { id, confirm: true }, { id: 'nope', confirm: 'DISMISS' }, { confirm: 'DISMISS' }, null, 'DISMISS', [id]]) assert.deepEqual(liveError(() => live.dismiss(body)), ['not_found', 404], JSON.stringify(body));
  assert.equal(h.position(live).state, 'stuck');
  assert.equal(live.venueInUse('lighter'), true, '卡住的持仓仍占着凭据');
  assert.deepEqual(live.dismiss({ id, confirm: 'DISMISS' }), { ok: true });
  const trade = h.trades(live)[0]!;
  assert.deepEqual([trade.closeReason, trade.state, live.view().positions.length, live.venueInUse('lighter')], ['dismissed', 'closed', 0, false]);
  // 没平掉的部分不计盈亏，只算已付的开仓手续费。
  near(trade.netUsd, -1 * 100.25 * 2 / 10_000);
  assert.match(live.view().halt!, /需要人工处理/, 'dismiss 不自动恢复');
  await h.open(live, GOLD);
  assert.equal(s.sent.length, 9);
  assert.deepEqual(live.resume(), { ok: true });
  assert.deepEqual([live.view().halt, live.view().paused], [null, {}]);
  await h.open(live, GOLD);
  assert.equal(s.sent.length, 11, '恢复后照常开仓');
  assert.equal(s.sent.length - 11, 0, 'dismiss 与 resume 自己不发任何单');
  // 不是卡住的持仓不能 dismiss。
  assert.deepEqual(liveError(() => live.dismiss({ id: h.position(live, GOLD).id, confirm: 'DISMISS' })), ['busy', 409]);
  h.check();
});

test('第一腿结果未知：不重发，按自编号查到成交后继续下第二腿；查到没成交就放弃', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  s.place.lighter.push(lost('all'));
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1']);
  let position = h.position(live);
  assert.deepEqual([position.state, position.a.qty, position.pending?.leg, position.pending?.purpose, position.pending?.clientId, position.pending?.sentAt], ['opening', 0, 'a', 'open', s.sent[0]!.clientId, T0]);
  assert.deepEqual(h.store.liveActive()[0]!.pending?.clientId, s.sent[0]!.clientId, '在途的意图已落库');
  // 两秒内不查；之后每 5 秒查一次，查不到就继续等，始终不重发。
  await h.step(live, UNKNOWN_FIRST_MS - 1);
  assert.equal(s.resolved.length, 0);
  await h.step(live, 1);
  assert.deepEqual(s.resolved, [{ venue: 'lighter', clientId: s.sent[0]!.clientId, sentAt: T0, at: T0 + UNKNOWN_FIRST_MS }]);
  await h.run(live, 20_000);
  assert.deepEqual([s.sent.length, s.resolved.length, s.reads.length], [1, 5, 0], '没到核对持仓的时限，只查单');
  // 查到全部成交（查单不给均价）：按限价估，接着下第二腿。
  s.resolve.lighter.push(done(1, null, '已成交'));
  await h.run(live, RETRY_MS);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
  position = h.position(live);
  assert.deepEqual([position.state, position.pending, position.a.qty, position.a.estimated, position.b.estimated], ['open', null, 1, true, false]);
  near(position.a.entryQuote, 100.25, '按限价估');
  await h.closeSignal(live, NVDA);
  assert.ok(h.events().some(text => text.includes('（部分成交价按限价估）')));

  // 查到没有成交：放弃，不发第二腿。
  const from = s.sent.length, asked = s.resolved.length;
  s.place.lighter.push(lost(0));
  await h.open(live, NVDA);
  s.resolve.lighter.push(done(0, null, '交易所查无此单'));
  await h.step(live, UNKNOWN_FIRST_MS);
  assert.deepEqual(h.orders(from), ['lighter sell 1']);
  assert.deepEqual([s.resolved.length - asked, s.resolved.at(-1)!.clientId, h.trades(live)[0]!.closeReason, live.view().positions.length], [1, s.sent[from]!.clientId, 'not_filled', 0]);

  // 查到部分成交：第二腿按查到的量对冲。
  const next = s.sent.length;
  s.place.lighter.push(lost(0.4));
  await h.open(live, NVDA);
  s.resolve.lighter.push(done(0.4, 100.2, '交易所撤销'));
  await h.step(live, UNKNOWN_FIRST_MS);
  assert.deepEqual(h.orders(next), ['lighter sell 1', 'entropy buy 0.4']);
  assert.deepEqual([h.position(live).state, h.position(live).a.qty, h.position(live).a.estimated], ['open', 0.4, false]);
  h.check();
});

test('第二腿与回补、平仓的单结果未知：同样只查不重发，查到的成交量决定下一步', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  // 第二腿未知，实际成交 0.4。
  s.place.entropy.push(lost(0.4));
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
  assert.deepEqual([h.position(live).state, h.position(live).step, h.position(live).pending?.leg, h.position(live).pending?.purpose], ['opening', 'settle', 'b', 'hedge']);
  await h.run(live, 10_000);
  assert.equal(s.sent.length, 2, '第二腿结果未知时不回补、不重发');
  s.resolve.entropy.push(done(0.4, 100.02));
  // 回补的单也未知，实际全部成交。
  s.place.lighter.push(lost('all'));
  await h.run(live, RETRY_MS);
  assert.deepEqual(h.orders(2), ['lighter buy 0.6 R']);
  assert.deepEqual([h.position(live).state, h.position(live).pending?.purpose, h.position(live).tries], ['opening', 'flatten', 1]);
  await h.run(live, 10_000);
  assert.equal(s.sent.length, 3, '回补结果未知时不再发第二笔回补');
  s.resolve.lighter.push(done(0.6, null));
  await h.run(live, RETRY_MS);
  assert.deepEqual([s.sent.length, h.position(live).state, h.position(live).a.exitQty, h.position(live).b.qty], [3, 'open', 0.6, 0.4]);

  // 平仓的单未知：A 实际平了 0.1，B 并发同时未知；先只有 A 查到 0.1 时等 B 也定论再重发下一轮，两腿都定论后 A 接着平 0.3、B 重发 0.4。
  s.place.lighter.push(lost(0.1));
  s.place.entropy.push(lost(0));
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(3), ['lighter buy 0.4 R', 'entropy sell 0.4 R']);
  assert.deepEqual([h.position(live).state, h.position(live).pending?.purpose, h.position(live).pendingB?.purpose], ['closing', 'close', 'close']);
  s.resolve.lighter.push(done(0.1, 100.3));
  await h.run(live, RETRY_MS);
  assert.deepEqual(h.orders(5), [], 'B 腿结果尚不明时不发出下一轮平仓单');
  assert.equal(h.position(live).pending, null, 'A 腿成交 0.1 已记账并清掉 pending');
  assert.equal(h.position(live).pendingB?.leg, 'b', 'B 腿继续保留 pendingB');
  s.resolve.entropy.push(done(0, null, '交易所查无此单'));
  await h.run(live, RETRY_MS);
  assert.deepEqual(h.orders(5), ['lighter buy 0.3 R', 'entropy sell 0.4 R'], '两腿都确认后再并发补平');
  assert.deepEqual([live.view().positions.length, h.trades(live)[0]!.closeReason, s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [0, 'revert', 0, 0]);
  assert.deepEqual(s.resolved.map(item => item.clientId), [...new Set(s.resolved.map(item => item.clientId))].flatMap(id => s.resolved.filter(item => item.clientId === id).map(() => id)), '查的都是发过的单');
  assert.ok(s.resolved.every(item => s.sent.some(order => order.clientId === item.clientId && order.at === item.sentAt && order.venue === item.venue)));
  h.check();
});

for (const bindingChanges of [false, true]) {
  test(`重开 DEX 账本后恢复并发减仓（${bindingChanges ? '查单期间换账户' : '查单未明后按原号确认'}）`, async t => {
    const h = harness(t), { s } = h, live = h.boot();
    h.enable(live, [NVDA]);
    assert.equal(await h.open(live, NVDA), null);
    s.place.lighter.push(fill(0.4));
    s.place.entropy.push(lost('all'));
    await h.closeSignal(live, NVDA, 'manual');
    const saved = h.store.liveActive()[0]!;
    const pending = saved.pendingB!;
    assert.deepEqual([saved.a.exitQty, saved.b.exitQty, saved.pending, pending.reduceOnly], [0.4, 0, null, true]);
    assert.equal(pending.clientId, s.sent.at(-1)!.clientId);
    const sends = s.sent.length, recovered = h.reopen();

    if (bindingChanges) {
      let release!: () => void;
      s.resolveGate.entropy = new Promise(resolve => { release = resolve; });
      s.resolve.entropy.push(done(1, 100));
      s.clock += RETRY_MS;
      recovered.tick();
      try {
        await waitUntil(() => s.resolved.length === 1);
        s.keys.entropy = { ...s.keys.entropy!, address: '0x00000000000000000000000000000000000000ac' };
      } finally { release(); }
      await recovered.idle();
      const stopped = h.store.liveActive()[0]!;
      assert.deepEqual([stopped.state, stopped.a.exitQty, stopped.b.exitQty], ['stuck', 0.4, 0]);
      assert.match(stopped.note, /原账户指纹/);
      assert.deepEqual(stopped.pendingB, pending);
      assert.deepEqual(stopped.orders, saved.orders);
      assert.equal(s.sent.length, sends);
    } else {
      // P1-7：过期窗后现读账户，但只有原号确认成交才能继续平另一腿。
      await h.step(recovered, CHECK_ENTROPY_MS);
      assert.deepEqual(s.reads, []);
      await h.step(recovered, ORDER_EXPIRY_MS.entropy - CHECK_ENTROPY_MS);
      assert.deepEqual(s.reads, ['entropy']);
      assert.deepEqual(h.orders(sends), []);
      assert.equal(h.store.liveActive()[0]!.pendingB?.clientId, pending.clientId);
      s.resolve.entropy.push(done(1, null));
      await h.step(recovered, RETRY_MS);
      assert.deepEqual(h.orders(sends), ['lighter buy 0.6 R']);
      const trade = h.trades(recovered)[0]!;
      assert.deepEqual([trade.a.exitQty, trade.b.exitQty, trade.pending, trade.pendingB], [1, 1, null, null]);
      assert.deepEqual(trade.orders?.filter(order => order.clientId === pending.clientId).map(order => order.confirmSource), ['rest']);
    }
    const lastResolved = s.resolved.at(-1)!;
    assert.deepEqual([lastResolved.venue, lastResolved.clientId, lastResolved.sentAt], ['entropy', pending.clientId, pending.sentAt]);
    assert.deepEqual(s.queriedOrders.at(-1), {
      market: NVDA.b.market, side: pending.side, qty: pending.qty, limit: pending.limit,
      reduceOnly: true, clientId: pending.clientId, verifyIdentity: true,
    });
    h.check();
  });
}

for (const externalQty of [0, 0.4, 1]) {
  test(`DEX 原号未知：到期后净仓变化 ${externalQty} 不能代替原号，重启不重发`, async t => {
    const h = harness(t), live = h.boot(), { s } = h;
    h.enable(live, [NVDA]);
    s.place.lighter.push(lost(0));
    await h.open(live, NVDA);
    const clientId = s.sent[0]!.clientId;
    // 原单从未成交；其他操作在同合约形成与委托同向的净持仓。
    s.book.set('lighter:NVDA', -externalQty);
    await h.step(live, ORDER_EXPIRY_MS.lighter + 1);
    assert.equal(h.store.liveActive()[0]?.pending?.clientId, clientId);
    assert.deepEqual(h.orders(), ['lighter sell 1']);
    const recovered = h.boot();
    s.book.set('lighter:NVDA', 0);
    if (externalQty > 0) {
      s.resolve.lighter.push(absent());
      await h.step(recovered, RETRY_MS);
      assert.equal(h.store.liveActive()[0]?.pending?.clientId, clientId, '曾见反证，重启后的一次空读不能推翻');
    }
    s.resolve.lighter.push(done(0, null, '原号终态未成交'));
    await h.step(recovered, RETRY_MS);
    assert.deepEqual([h.orders(), recovered.view().positions.length, h.trades(recovered)[0]?.closeReason], [['lighter sell 1'], 0, 'not_filled']);
    assert.ok(s.resolved.every(query => query.clientId === clientId));
    h.check();
  });
}

for (const stage of ['轮询回调', '查单回报', '持续写失败'] as const) {
  test(`DEX 原号反证写盘故障：${stage}补写后重启仍保留 0.4 成交下界`, async t => {
    const h = harness(t), live = h.boot(), { s } = h;
    h.enable(live, [NVDA]);
    s.place.lighter.push(lost(0.4));
    await h.open(live, NVDA);
    const clientId = s.sent[0]!.clientId;
    const save = h.store.saveLive.bind(h.store);
    let failed = 0, restored = false, queries = 0;
    h.store.saveLive = position => {
      if (position.pending?.observedFilledQty === 0.4 && !restored && (!failed || stage === '持续写失败')) {
        failed++;
        throw new Error('offline SQLITE_BUSY');
      }
      return save(position);
    };
    const observed = { kind: 'unknown', active: true, observedFilledQty: 0.4, reason: '活动单部分成交' } as const;
    s.realTrader.lighter = {
      async place() { return assert.fail('不允许补发原单'); },
      async resolve(order) {
        queries++;
        if (stage !== '查单回报') order.onUnconfirmed!(observed);
        return observed;
      },
    };
    await h.step(live, ORDER_EXPIRY_MS.lighter + 1);
    assert.ok(failed > 0);
    if (stage === '持续写失败') {
      await h.step(live, RETRY_MS);
      assert.equal(queries, 1, '补写成功之前不得再请求原单');
      restored = true;
      await h.step(live, RETRY_MS);
    }
    assert.equal(h.store.liveActive()[0]?.pending?.observedFilledQty, 0.4, '退出本轮即补写已见成交');
    assert.deepEqual(s.reads, [], '写盘失败不能走普通查单失败的账户兜底');
    assert.deepEqual(h.orders(), ['lighter sell 1']);
    delete s.realTrader.lighter;
    const reboot = h.reopen();
    s.resolve.lighter.push(done(0, null, '滞后零量'), done(0.4, 100));
    await h.step(reboot, RETRY_MS);
    assert.equal(h.store.liveActive()[0]?.pending?.clientId, clientId);
    await h.step(reboot, RETRY_MS);
    assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 0.4']);
    assert.deepEqual([h.position(reboot).a.qty, h.position(reboot).b.qty], [0.4, 0.4]);
    h.check();
  });
}

for (const stage of ['下单', '查单', '查单截断', '下单轮询中断'] as const) {
  test(`DEX 累计下界：${stage}已见部分成交，重启不采信倒退终态，不重复对冲`, async t => {
    const h = harness(t), live = h.boot(), { s } = h;
    h.enable(live, [NVDA]);
    const evidence = { kind: 'unknown', active: true, reason: '原号尚在挂单', observedFilledQty: 0.4 } as const;
    if (stage === '下单轮询中断') {
      s.place.lighter.push({ outcome: order => { order.onUnconfirmed?.(evidence); throw new Error('模拟下次请求中断'); } });
    } else {
      s.place.lighter.push(stage === '下单' ? { outcome: evidence, real: 0 } : lost());
    }
    await h.open(live, NVDA);
    const clientId = s.sent[0]!.clientId;
    if (stage === '查单' || stage === '查单截断') {
      s.resolve.lighter.push(stage === '查单' ? evidence : { kind: 'unknown', conflict: true, observedFilledQty: 0.4, reason: '后续页截断' });
      await h.step(live, RETRY_MS);
    }
    const recovered = h.reopen();
    s.resolve.lighter.push(absent(), { ...evidence, observedFilledQty: 0.2 }, done(0, null), done(0.3, 100));
    for (const ms of [ORDER_EXPIRY_MS.lighter + 1, RETRY_MS, RETRY_MS, RETRY_MS]) {
      await h.step(recovered, ms);
      assert.equal(h.store.liveActive()[0]?.pending?.clientId, clientId);
      assert.deepEqual(h.orders(), ['lighter sell 1']);
    }
    s.book.set('lighter:NVDA', -0.4);
    s.resolve.lighter.push(done(0.4, 100, '原号末笔核清'));
    await h.step(recovered, RETRY_MS);
    assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 0.4']);
    assert.equal(h.position(recovered).a.qty, 0.4);
    assert.equal(h.position(recovered).b.qty, 0.4);
    assert.ok(s.resolved.every(query => query.clientId === clientId));
    h.check();
  });
}

for (const venue of ['lighter', 'rh'] as const) {
  for (const issue of ['跨号抵消', '缺原单归属', '缺分片明细', '缺非主分片', '同号空仓', '原仓错号', '原仓同号'] as const) {
    test(`DEX 逐分片核单：${venue} ${issue}`, async t => {
      const h = harness(t), { s } = h;
      const pair = venue === 'lighter' ? NVDA : SHARED;
      const key = { ...ALL_KEYS[venue]!, accountIndex: 201, accountIndices: [201, 202] };
      s.keys[venue] = key;
      if (issue !== '缺原单归属') s.boundShard[venue] = 202;
      const live = h.boot();
      h.enable(live, [pair]);
      const closing = issue === '原仓错号' || issue === '原仓同号';
      if (closing) assert.equal(await h.open(live, pair), null);
      s.place[venue].push(lost(0));
      if (closing) await h.closeSignal(live, pair, 'manual');
      else assert.equal(await h.open(live, pair), null);
      const original = h.store.liveActive()[0]!.pending!;
      assert.equal(original.accountIndex, s.boundShard[venue]);
      const sent = s.sent.length;
      const snapshot = await fetchShardedLighterAccount(async url => {
        const index = Number(new URL(url).searchParams.get('value'));
        const size = issue === '跨号抵消' ? (index === 202 ? -1 : 1)
          : closing && index === (issue === '原仓同号' ? 202 : 201) ? -1 : 0;
        return Response.json({ code: 200, accounts: [{
          account_index: index, collateral: '500', available_balance: '400',
          positions: size ? [{ symbol: 'NVDA', market_id: pair.a.market.id, sign: Math.sign(size), position: '1', position_value: '100' }] : [],
        }] });
      }, new AbortController().signal, venue, key, { aggregateLighterShards: true });
      assert.equal(snapshot.positions.reduce((sum, p) => sum + p.size, 0), closing ? -1 : 0, '汇总读数与总账一致');
      if (issue === '缺分片明细') delete snapshot.lighterShardPositions;
      if (issue === '缺非主分片') delete snapshot.lighterShardPositions![202];
      s.freshByVenue[venue] = snapshot;
      s.resolve[venue].push(absent());
      const reboot = h.reopen();
      await h.step(reboot, ORDER_EXPIRY_MS[venue] + 1);
      if (issue === '同号空仓') {
        assert.equal(h.trades(reboot)[0]?.closeReason, 'not_filled');
        assert.equal(s.sent.length, sent);
      } else if (issue === '原仓同号') {
        assert.notEqual(h.store.liveActive()[0]?.pending?.clientId, original.clientId);
        assert.equal(s.queriedOrders[0]!.accountIndex, 202);
        assert.deepEqual(h.orders(sent), [`${venue} buy 1 R`]);
      } else {
        assert.equal(h.store.liveActive()[0]?.pending?.clientId, original.clientId, '未核清时不能结单或补发');
        assert.equal(s.sent.length, sent);
        if (issue === '跨号抵消') {
          snapshot.positions = [];
          snapshot.lighterShardPositions = { 201: [], 202: [] };
          const again = h.reopen();
          s.resolve[venue].push(absent());
          await h.step(again, RETRY_MS);
          assert.equal(h.store.liveActive()[0]?.pending?.clientId, original.clientId, '重启后不能遗忘原分片变仓');
          s.resolve[venue].push(done(1, 100, '按原号确认'));
          await h.step(again, RETRY_MS);
          assert.deepEqual(h.orders(sent), ['entropy buy 1']);
          assert.equal(h.position(again, pair).a.qty, 1);
          assert.ok(s.queriedOrders.every(order => order.clientId === original.clientId && order.accountIndex === 202));
        }
      }
      h.check();
    });
  }
}

test('查单暂时不明：到期后须有原号证据才能结清或按原量对冲，过期前不读账户（P1-7）', async t => {
  // Lighter 的第一腿：满 ORDER_EXPIRY_MS.lighter（11 分钟）后现读账户，原号核实后继续。
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  s.place.lighter.push(lost('all'));
  await h.open(live, NVDA);
  await h.run(live, ORDER_EXPIRY_MS.lighter - 10_000, 5_000);
  assert.deepEqual([s.sent.length, s.reads.length, h.position(live).pending !== null], [1, 0, true], '过期之前不按持仓判定');
  await h.run(live, 10_000, 5_000);
  assert.deepEqual([s.reads, h.orders()], [['lighter'], ['lighter sell 1']]);
  s.resolve.lighter.push(done(1, null));
  await h.step(live, RETRY_MS);
  assert.deepEqual([s.reads, h.orders()], [['lighter'], ['lighter sell 1', 'entropy buy 1']]);
  assert.deepEqual([h.position(live).state, h.position(live).a.qty, h.position(live).a.estimated], ['open', 1, true]);
  near(h.position(live).a.entryQuote, 100.25);
  h.check();

  // 实际没有成交：过期前不读账户，过期后仍须原号明确查无。
  const g = harness(t), second = g.boot();
  g.enable(second, [NVDA]);
  g.s.place.lighter.push(lost(0));
  await g.open(second, NVDA);
  await g.run(second, ORDER_EXPIRY_MS.lighter - 10_000, 5_000);
  assert.equal(g.s.reads.length, 0, '未过 ORDER_EXPIRY_MS.lighter 前不读账户核对');
  assert.deepEqual([g.orders(), g.position(second).state, g.position(second).pending?.clientId, second.view().halt], [['lighter sell 1'], 'opening', g.s.sent[0]!.clientId, null],
    'Lighter 的交易过期（约 11 分钟）之前，持仓没变不能算没成交：它还可能被打包');
  await g.run(second, 20_000, 5_000);
  assert.equal(g.position(second).pending?.clientId, g.s.sent[0]!.clientId);
  g.s.resolve.lighter.push(absent());
  await g.step(second, RETRY_MS);
  assert.deepEqual([g.orders(), second.view().positions.length, g.trades(second)[0]!.closeReason], [['lighter sell 1'], 0, 'not_filled'], '过期之后查无且账户没有变化才放弃');
  g.check();

  // 过期之前这笔单晚到成交了：先保留原号，核实后接着对冲。
  const late = harness(t), lateLive = late.boot();
  late.enable(lateLive, [NVDA]);
  late.s.place.lighter.push(lost(0));
  await late.open(lateLive, NVDA);
  await late.run(lateLive, 5 * 60_000, 10_000);
  assert.equal(late.s.sent.length, 1);
  late.s.book.set('lighter:NVDA', -1);
  await late.run(lateLive, ORDER_EXPIRY_MS.lighter - 5 * 60_000 + 10_000, 10_000);
  assert.equal(late.s.sent.length, 1);
  late.s.resolve.lighter.push(done(1, null));
  await late.step(lateLive, RETRY_MS);
  assert.deepEqual([late.orders(), late.position(lateLive).state, late.position(lateLive).a.qty], [['lighter sell 1', 'entropy buy 1'], 'open', 1]);
  late.check();

  // Entropy 没有过期机制：持仓没变时还要查单这一次读成功且查无此单，才算没成交；查单一直没读成就继续等。
  const n = harness(t), none = n.boot();
  n.enable(none, [NVDA]);
  n.s.place.entropy.push(lost(0));
  await n.open(none, NVDA);
  await n.run(none, ORDER_EXPIRY_MS.entropy + 60_000, 5_000);
  assert.deepEqual([n.orders(), n.position(none).pending?.leg, n.position(none).state], [['lighter sell 1', 'entropy buy 1'], 'b', 'opening'], '查单没读成时，持仓没变也不认定没成交');
  n.s.resolve.entropy.push(absent());
  await n.run(none, RETRY_MS, RETRY_MS);
  assert.deepEqual(n.orders(2), ['lighter buy 1 R'], '查无此单且持仓没变：第二腿没成交，回补第一腿');
  assert.equal(n.trades(none)[0]!.closeReason, 'single_leg');
  n.check();

  // 过期之前查到「查无此单」不等于没成交。
  const early = harness(t), earlyLive = early.boot();
  early.enable(earlyLive, [NVDA]);
  early.s.place.entropy.push(lost(0));
  await early.open(earlyLive, NVDA);
  for (let index = 0; index < 20; index++) early.s.resolve.entropy.push(absent());
  await early.run(earlyLive, ORDER_EXPIRY_MS.entropy - 10_000, 5_000);
  assert.deepEqual([early.s.sent.length, early.position(earlyLive).pending?.leg], [2, 'b']);
  early.check();

  // Entropy 的第二腿：满 ORDER_EXPIRY_MS.entropy（60 秒）后原号确认 0.4，A 回补 0.6。
  const e = harness(t), third = e.boot();
  e.enable(third, [NVDA]);
  e.s.place.entropy.push(lost(0.4));
  await e.open(third, NVDA);
  await e.run(third, ORDER_EXPIRY_MS.entropy - 5_000, 5_000);
  assert.deepEqual([e.s.sent.length, e.s.reads.length], [2, 0]);
  await e.step(third, RETRY_MS);
  assert.deepEqual(e.orders(2), []);
  e.s.resolve.entropy.push(done(0.4, null));
  await e.step(third, RETRY_MS);
  assert.deepEqual([e.s.reads, e.orders(2)], [['entropy'], ['lighter buy 0.6 R']]);
  assert.deepEqual([e.position(third).state, e.position(third).b.qty, e.position(third).b.estimated, e.position(third).singleLeg], ['open', 0.4, true, true]);
  e.check();

  // 平仓单未知、实际全部平掉：持仓差量按「记录里还没减掉的量」算；B 腿并发已平完。
  const c = harness(t), fourth = c.boot();
  c.enable(fourth, [NVDA]);
  await c.open(fourth, NVDA);
  c.s.place.lighter.push(lost('all'));
  await c.closeSignal(fourth, NVDA);
  assert.deepEqual(c.orders(2), ['lighter buy 1 R', 'entropy sell 1 R']);
  await c.run(fourth, ORDER_EXPIRY_MS.lighter + 3_000, 10_000);
  assert.deepEqual([c.orders(4), c.position(fourth).b.exitQty], [[], 1]);
  c.s.resolve.lighter.push(done(1, null));
  await c.step(fourth, RETRY_MS);
  assert.deepEqual([c.orders(4), fourth.view().positions.length, c.trades(fourth)[0]!.a.exitQty, c.trades(fourth)[0]!.a.estimated], [[], 0, 1, true]);
  c.check();
});

test('查单不明且账户持仓对不上或读不到：不猜、不重发，15 分钟后转人工处理并停止', async t => {
  for (const [label, arrange, reason] of [
    ['账户上多出别的仓位', (s: ReturnType<typeof harness>['s']) => { s.book.set('lighter:NVDA', -3); }, /账户持仓与记录对不上/],
    ['账户方向相反', (s: ReturnType<typeof harness>['s']) => { s.book.set('lighter:NVDA', 0.5); }, /账户持仓与记录对不上/],
    ['账户读不到', (s: ReturnType<typeof harness>['s']) => { s.readFails = true; }, /读账户失败：HTTP 500/],
  ] as [string, (s: ReturnType<typeof harness>['s']) => void, RegExp][]) {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    s.place.lighter.push(lost(0));
    await h.open(live, NVDA);
    arrange(s);
    await h.run(live, UNKNOWN_STUCK_MS - 10_000, 5_000);
    assert.deepEqual([s.sent.length, h.position(live).state, live.view().halt], [1, 'opening', null], `${label}：15 分钟之前继续等`);
    assert.ok(s.reads.length > 40 && s.reads.every(venue => venue === 'lighter'), `${label}：过 ORDER_EXPIRY_MS 后每轮都现读账户`);
    await h.run(live, 20_000, 5_000);
    const position = h.position(live);
    assert.deepEqual([s.sent.length, position.state, position.pending?.clientId, position.a.qty], [1, 'stuck', s.sent[0]!.clientId, 0], `${label}：转人工，在途的意图留着供人核对`);
    assert.match(position.note, /^Lighter 有一笔单的结果一直定不下来/, label);
    assert.match(position.note, reason, label);
    assert.match(live.view().halt!, /结果一直定不下来/, label);
    assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]), ['stuck', 'halt'], label);
    // 卡住之后不再查、不再发。
    const asked = s.resolved.length;
    await h.run(live, 60_000, 5_000);
    assert.deepEqual([s.sent.length, s.resolved.length], [1, asked], label);
    assert.ok(s.resolved.every(item => item.clientId === s.sent[0]!.clientId), label);
    h.check();
  }
});

async function waitUntil(check: () => boolean, ms = 1_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待状态超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('进程重启：带着在途意图的持仓先查单，不重发；设置与停止状态也都还在', async t => {
  const h = harness(t), first = h.boot(), s = h.s;
  h.enable(first, [NVDA], { perTradeUsd: 200 });
  // 第二腿发出去之后进程被杀：应答永远没回来。
  s.place.entropy.push('hang');
  commit(first.prepare(NVDA, sig('a_rich', 200), sample(NVDA.key, s.clock, 100.3, 100)));
  await waitUntil(() => s.sent.length >= 2 && h.store.liveActive()[0]?.pending?.leg === 'b');
  assert.deepEqual(h.orders(), ['lighter sell 2', 'entropy buy 2']);
  const saved = h.store.liveActive();
  assert.deepEqual([saved.length, saved[0]!.state, saved[0]!.step, saved[0]!.a.qty, saved[0]!.pending?.leg, saved[0]!.pending?.purpose, saved[0]!.pending?.clientId, saved[0]!.pending?.qty],
    [1, 'opening', 'settle', 2, 'b', 'hedge', s.sent[1]!.clientId, 2], '发送之前意图已落库');
  s.book.set('entropy:io:NVDA', 2);
  // v0.111 及以前写下的持仓带着 paperId：照样接着走，不因为模拟持仓不在了自己平。
  h.store.saveLive({ ...h.store.liveActive()[0]!, paperId: 'p-legacy' });

  s.clock += 3_000;
  const live = h.boot();
  assert.deepEqual([live.settings().on, live.settings().pairs, live.settings().limits.perTradeUsd, live.view().positions.length, live.venueInUse('entropy')], [true, [NVDA.key], 200, 1, true]);
  s.resolve.entropy.push(done(2, null, '查单结果：filled'));
  live.tick(); await live.idle();
  assert.deepEqual(s.resolved, [{ venue: 'entropy', clientId: s.sent[1]!.clientId, sentAt: T0, at: T0 + 3_000 }], '重启后先按原来的自编号查');
  assert.deepEqual(h.orders(), ['lighter sell 2', 'entropy buy 2'], '没有重发');
  assert.deepEqual([h.position(live).state, h.position(live).b.qty, h.position(live).b.estimated, h.position(live).pending], ['open', 2, true, null]);
  // 重启后同配对不会再开一笔。
  await h.open(live, NVDA);
  assert.match(live.view().lastSkip!.reason, /^这个配对已有实盘持仓$/);
  await h.step(live, 1_000);
  assert.deepEqual([h.orders(2), h.position(live).state], [[], 'open'], '旧记录不按 paper_gone 平');
  // 策略的平仓信号到了才平。
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(2), ['lighter buy 2 R', 'entropy sell 2 R']);
  assert.equal(h.trades(live)[0]!.closeReason, 'revert');
  assert.ok(s.sent[2]!.clientId > s.sent[1]!.clientId, '重启后的自编号仍然更大');

  // 回补的单在途时重启：查到没成交后才重新回补，次数接着算。
  s.place.entropy.push(miss());
  s.place.lighter.push(fill(), 'hang');
  commit(live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100)));
  await waitUntil(() => h.orders(4).length >= 3);
  assert.deepEqual(h.orders(4), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R']);
  s.clock += 3_000;
  const third = h.boot();
  assert.deepEqual([h.position(third).pending?.purpose, h.position(third).tries, h.position(third).singleLeg], ['flatten', 1, true]);
  s.resolve.lighter.push(done(0, null, '交易所查无此单'));
  third.tick(); await third.idle();
  assert.deepEqual(h.orders(7), ['lighter buy 1 R']);
  assert.equal(h.trades(third)[0]!.closeReason, 'single_leg');

  // 停止状态跨重启保留。
  s.place.entropy.push(miss());
  s.place.lighter.push(fill(), miss(), miss(), miss());
  await h.open(third, NVDA);
  await h.run(third, 4 * RETRY_MS, RETRY_MS);
  assert.equal(h.position(third).state, 'stuck');
  const fourth = h.boot();
  assert.match(fourth.view().halt!, /需要人工处理/);
  assert.deepEqual([h.position(fourth).state, liveError(() => fourth.resume())], ['stuck', ['busy', 409]]);
  const before = s.sent.length;
  await h.run(fourth, 60_000, 5_000);
  assert.equal(s.sent.length, before, '重启后卡住的持仓仍然不动');
  h.check();
});

test('进程重启：第一腿发出后、结果回来之前重启，查到结果后不能把第一腿再发一遍', async t => {
  // 查到已全部成交 → 应当直接去下第二腿。
  const h = harness(t), first = h.boot(), s = h.s;
  h.enable(first, [NVDA]);
  s.place.lighter.push('hang');
  commit(first.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100)));
  await waitUntil(() => s.sent.length >= 1 && h.store.liveActive().length >= 1);
  assert.deepEqual(h.orders(), ['lighter sell 1']);
  assert.deepEqual([h.store.liveActive()[0]!.pending?.purpose, h.store.liveActive()[0]!.pending?.clientId, h.store.liveActive()[0]!.step], ['open', s.sent[0]!.clientId, 'b'], '步骤与在途意图同一次落库');
  s.book.set('lighter:NVDA', -1);
  s.clock += 3_000;
  const live = h.boot();
  s.resolve.lighter.push(done(1, 100.25, '已成交'));
  live.tick(); await live.idle();
  assert.deepEqual(s.resolved.map(item => item.clientId), [s.sent[0]!.clientId]);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1'], '第一腿已成交 1，只该补第二腿 1；不能再卖一次');
  assert.deepEqual([h.position(live).state, h.position(live).a.qty, h.position(live).b.qty], ['open', 1, 1]);
  h.check();

  // 查到没有成交 → 应当放弃（与不重启时一致），不自动再发。
  const g = harness(t), before = g.boot();
  g.enable(before, [NVDA]);
  g.s.place.lighter.push('hang');
  commit(before.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, g.s.clock, 100.3, 100)));
  await waitUntil(() => g.s.sent.length >= 1 && g.store.liveActive().length >= 1);
  g.s.clock += 20_000;
  const after = g.boot();
  g.s.resolve.lighter.push(done(0, null, '交易所查无此单'));
  after.tick(); await after.idle();
  assert.deepEqual(g.orders(), ['lighter sell 1'], '第一腿没成交就放弃，不拿 20 秒前的限价再发一遍');
  assert.deepEqual([after.view().positions.length, g.trades(after)[0]?.closeReason], [0, 'not_filled']);
  g.check();
});

test('dailyLoss：跨北京零点分两天减完的持仓，各日只计当天成交，重启后不变', async t => {
  const h = harness(t), s = h.s;
  let live = h.boot();
  h.enable(live, [NVDA]);
  // T0 是北京 23:00，零点在一小时后。
  const midnight = Date.parse('2026-11-27T16:00:00Z');
  await h.open(live, NVDA);
  await h.step(live, midnight - s.clock - 1_000);
  s.place.lighter.push(fill(0.4, 110), miss());
  s.place.entropy.push(fill(1, 100));
  await h.closeSignal(live, NVDA);
  assert.deepEqual([h.position(live).state, h.position(live).a.exitQty], ['closing', 0.4]);
  const first = live.view().dailyLoss;
  assert.equal(first.dayStartMs, midnight - 86_400_000);
  assert.equal(first.complete, true);
  assert.ok(first.netUsd! < -3, `未结清的减仓亏损须当日计入：${first.netUsd}`);

  live = h.boot();
  near(live.view().dailyLoss.netUsd!, first.netUsd!);
  s.place.lighter.push(fill(0.6, 120));
  await h.step(live, RETRY_MS);
  const trade = h.trades(live)[0]!, second = live.view().dailyLoss;
  assert.deepEqual([trade.state, second.dayStartMs, second.complete], ['closed', midnight, true]);
  near(second.netUsd!, trade.netUsd! - first.netUsd!);
  assert.ok(second.netUsd! < -11);
  near(h.boot().view().dailyLoss.netUsd!, second.netUsd!);
});

test('dailyLoss：旧版已部分减仓、没有归属标记的持仓，升级后平完时整笔计入，不漏掉升级前的亏损', async t => {
  const h = harness(t), s = h.s;
  let live = h.boot();
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  s.place.lighter.push(fill(0.4, 110), miss());
  s.place.entropy.push(fill(1, 100));
  await h.closeSignal(live, NVDA);
  const { exitDay, ...legacy } = h.store.liveActive()[0]!;
  assert.ok(exitDay);
  h.store.saveLive(legacy);
  live = h.boot();
  s.place.lighter.push(fill(0.6, 100.3));
  await h.step(live, RETRY_MS);
  const trade = h.trades(live)[0]!, view = live.view().dailyLoss;
  assert.deepEqual([trade.state, view.complete], ['closed', true]);
  assert.ok(trade.netUsd! < -3);
  near(view.netUsd!, trade.netUsd!);
});

test('平仓重试：部分成交后接着平剩下的；一直平不掉到上限后转人工并停止；没有报价时等', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  // A 分三次平完（0.4、0、0.6），中间没成交的那次之后等 5 秒。
  s.place.lighter.push(fill(0.4, 100.3), miss(), fill(0.6, 100.4));
  s.place.entropy.push(fill(1, 100));
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(2), ['lighter buy 1 R', 'entropy sell 1 R', 'lighter buy 0.6 R'], '平仓两腿并发：B 腿立即平完，A 腿部分成交后马上接着平');
  assert.deepEqual([h.position(live).state, h.position(live).a.exitQty, h.position(live).tries, h.position(live).closeReason], ['closing', 0.4, 2, 'revert']);
  await h.step(live, RETRY_MS - 1);
  assert.equal(s.sent.length, 5);
  await h.step(live, 1);
  assert.deepEqual(h.orders(5), ['lighter buy 0.6 R']);
  const trade = h.trades(live)[0]!;
  assert.deepEqual([trade.closeReason, trade.a.exitQty, trade.b.exitQty, s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], ['revert', 1, 1, 0, 0]);
  near(trade.a.exitQuote, 0.4 * 100.3 + 0.6 * 100.4);

  // 没有报价：不发单、不消耗次数。
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', null);
  await h.closeSignal(live, NVDA);
  await h.run(live, 30_000, 5_000);
  assert.deepEqual([s.sent.length, h.position(live).state, h.position(live).tries], [8, 'closing', 0]);
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });

  // 一直没成交：第一轮 B 腿并发已先平完（不再暴露），A 腿共 10 次保护价逐步放宽（封顶 300 基点），之后转人工。
  for (let index = 0; index < 10; index++) s.place.lighter.push(miss());
  await h.run(live, 9 * RETRY_MS + RETRY_MS, RETRY_MS);
  const closeLighter = s.sent.slice(8).filter(item => item.venue === 'lighter');
  assert.equal(closeLighter.length, 10);
  const limits = closeLighter.map(item => item.limit);
  assert.ok(limits.every((limit, index) => index === 0 || limit >= limits[index - 1]!) && limits[9]! > limits[0]! && limits[9]! <= 100.31 * 1.0301, `保护价 ${limits.join(' ')}`);
  assert.deepEqual([h.position(live).state, live.view().halt], ['closing', null]);
  await h.step(live, RETRY_MS);
  assert.equal(s.sent.length, 19, '第 11 次不发');
  assert.deepEqual([h.position(live).state, h.position(live).note], ['stuck', 'Lighter 剩余 1.000000 平不掉']);
  assert.match(live.view().halt!, /平不掉/);
  assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]), ['stuck', 'halt']);
  assert.equal(s.book.get('entropy:io:NVDA'), 0, 'B 腿并发已在第一轮先平完');
  h.check();
});

test('平仓单的意图落不了库：不发单、不占次数；从第一次失败起一分钟告警、十分钟转人工，中途发出过一笔就重新计时', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  const original = h.store.saveLive.bind(h.store);
  let broken = true;
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => { if (broken && position.pending) throw new Error('disk full'); original(position); };
  await h.closeSignal(live, NVDA, 'stop');
  await h.run(live, 55_000, 5_000);
  assert.deepEqual([h.alerts(), s.sent.length, h.position(live).state, h.position(live).tries, h.position(live).pending], [[], 2, 'closing', 0, null], '一分钟内只重试，不占平仓次数');
  // 库恢复：照常发出两腿的平仓单（A 腿这次没成交），计时清掉。
  broken = false;
  s.place.lighter.push(miss());
  s.place.entropy.push(fill(1, 100));
  await h.step(live, 5_000);
  assert.deepEqual([h.orders(2), h.position(live).tries, h.alerts()], [['lighter buy 1 R', 'entropy sell 1 R'], 1, []]);
  // 又落不了库：从这一次失败重新算一分钟。
  broken = true;
  await h.run(live, 60_000, 5_000);
  assert.deepEqual(h.alerts(), [], '上一段的失败不累计');
  await h.step(live, 5_000);
  assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]), ['closefail']);
  assert.match(h.alerts()[0]!.text, /要平仓，平仓单 \d+ 秒仍没有发出.*持仓还在交易所/);
  await h.run(live, 535_000, 5_000);
  assert.deepEqual([h.position(live).state, live.view().halt], ['closing', null], '差 5 秒到十分钟');
  await h.step(live, 5_000);
  assert.deepEqual([...new Set(h.alerts().map(item => item.key.split(':')[0]))].sort(), ['closefail', 'halt', 'stuck']);
  assert.deepEqual([live.view().positions[0]!.state, live.view().positions[0]!.tries, s.sent.length, s.book.get('lighter:NVDA')], ['stuck', 1, 4, -1], '转人工：A 腿还在交易所，没有再发单');
  assert.match(live.view().positions[0]!.note, /平仓单一直没有发出/);
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = original;
  h.check();
});
test('手动平仓、只按策略信号平仓、开仓途中收到平仓信号', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  const id = h.position(live).id;
  for (const body of [null, {}, { id: 7 }, { id: 'nope' }, [id]]) assert.deepEqual(liveError(() => live.close(body)), ['not_found', 404], JSON.stringify(body));
  // 手动平仓途中（A 的平仓单未知）再点一次：拒绝。
  s.place.lighter.push(lost('all'));
  assert.deepEqual(live.close({ id }), { ok: true });
  await live.idle();
  assert.deepEqual(liveError(() => live.close({ id })), ['busy', 409]);
  s.resolve.lighter.push(done(1, 100.3));
  await h.run(live, RETRY_MS);
  assert.deepEqual([h.orders(2), h.trades(live)[0]!.closeReason], [['lighter buy 1 R', 'entropy sell 1 R'], 'manual']);
  assert.deepEqual(liveError(() => live.close({ id })), ['not_found', 404], '已结束的不能再平');

  // 持有中：没有平仓信号就一直持有；信号带的原因记在持仓上。
  await h.open(live, NVDA);
  await h.run(live, 5_000);
  assert.deepEqual([h.orders(6), h.position(live).state], [[], 'open']);
  await h.closeSignal(live, NVDA, 'timeout');
  assert.deepEqual([h.orders(6), h.trades(live)[0]!.closeReason], [['lighter buy 1 R', 'entropy sell 1 R'], 'timeout']);
  // 没有持仓的配对收到平仓信号：什么也不做。
  await h.closeSignal(live, GOLD);
  assert.equal(s.sent.length, 8);

  // 开仓途中（第一腿结果未知）策略就给了平仓信号：不动，先把开仓走完；持有后策略下一次判断再给信号时平掉，不留仓位。
  s.place.lighter.push(lost('all'));
  await h.open(live, NVDA);
  await h.closeSignal(live, NVDA, 'stop');
  assert.deepEqual([h.orders(8), h.position(live).state], [['lighter sell 1'], 'opening'], '开仓没走完时不发平仓单');
  s.resolve.lighter.push(done(1, null));
  await h.run(live, RETRY_MS);
  await h.run(live, 2_000);
  assert.deepEqual([h.orders(8), h.position(live).state, h.position(live).closeReason], [['lighter sell 1', 'entropy buy 1'], 'open', null]);
  await h.closeSignal(live, NVDA, 'stop');
  assert.deepEqual(h.orders(8), ['lighter sell 1', 'entropy buy 1', 'lighter buy 1 R', 'entropy sell 1 R']);
  assert.deepEqual([live.view().positions.length, s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [0, 0, 0]);
  h.check();
});

test('带号手动平仓先保存平仓意图和回执，写入失败不发单，重开库后同号不重做', async t => {
  const h = harness(t), s = h.s;
  let live = h.boot();
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  const { id } = h.position(live);
  const session = 's'.repeat(43), input = { id };
  const failedId = dexCommandFixtureId('live-close', input);
  const acceptedId = dexCommandFixtureId('live-close', input);
  const store = h.store;
  const denied = createDexCommandStore({ ...store, setState(key, value, at) {
    store.setState(key, value, at);
    if (key === dexCommandKey(failedId) && (value as { receipt?: unknown })?.receipt) throw new Error('模拟回执写失败');
  } }, () => s.clock);
  const project = (_: unknown, positionId: string) => h.store.liveStatus(positionId);
  const close = async (input: unknown, commit?: DexCommandWrite) => {
    assert.ok(commit);
    return { status: 200, body: live.close(input, commit) };
  };
  const body = (requestId: string) => ({ requestId, input });
  await assert.rejects(denied.submit('live-close', body(failedId), session, close, project));
  assert.equal(h.position(live).state, 'open');
  assert.equal(h.store.liveStatus(id), 'open');
  assert.deepEqual(h.orders(2), []);
  assert.equal(denied.read('live-close', failedId, session, project).state, 'unknown');

  const writer = createDexCommandStore(h.store, () => s.clock);
  const first = (await writer.submit('live-close', body(acceptedId), session, close, project)).body as TradeRequestStatus;
  assert.ok(first.state === 'accepted');
  assert.deepEqual(first.receipt.reference, { kind: 'live-position', id });
  await live.idle();
  assert.deepEqual(h.orders(2), ['lighter buy 1 R', 'entropy sell 1 R']);
  live = h.reopen();
  const recovered = createDexCommandStore(h.store, () => s.clock);
  const replay = (await recovered.submit('live-close', body(acceptedId), session, close, project)).body as TradeRequestStatus;
  assert.ok(replay.state === 'accepted');
  assert.deepEqual(replay.receipt, first.receipt);
  assert.deepEqual(replay.result, { state: 'available', value: 'closed' });
  assert.equal(s.sent.length, 4);
  h.check();
});

test('对账：记录与账户持仓连续两次对不上才停止，只一次不停；太旧的账户读数不用；对账自己不发单', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  // 账户读数停在开仓那一刻（动作结束后 10 秒内的读数不用）：即使对不上也不计。
  s.accountAt = { lighter: T0 + 5_000, entropy: T0 + 5_000 };
  s.book.set('lighter:NVDA', -3);
  await h.run(live, 5 * RECONCILE_MS);
  assert.equal(live.view().halt, null, '读数早于动作结束，不拿来对账');
  // 读数新了、持仓对得上。
  s.accountAt = {};
  s.book.set('lighter:NVDA', -1);
  await h.run(live, 2 * RECONCILE_MS);
  assert.equal(live.view().halt, null);
  // 只对不上一次（下一次又对上了）：不停止。
  s.book.set('lighter:NVDA', -3);
  await h.run(live, RECONCILE_MS);
  assert.equal(live.view().halt, null, '一次对不上不停止');
  s.book.set('lighter:NVDA', -1);
  await h.run(live, RECONCILE_MS);
  s.book.set('entropy:io:NVDA', 0);
  await h.run(live, RECONCILE_MS);
  assert.equal(live.view().halt, null, '中间对上过，重新计数');
  // 连续第二次：停止并告警，写明哪条腿差多少。
  await h.run(live, RECONCILE_MS);
  assert.equal(live.view().halt, '账户持仓与实盘记录对不上：Entropy io:NVDA 记录 1.000000、账户 0.000000');
  assert.deepEqual(h.alerts().map(item => [item.key.split(':')[0], item.text.includes('账户持仓与实盘记录对不上')]), [['halt', true]]);
  assert.deepEqual([s.sent.length, s.resolved.length, h.position(live).state], [2, 0, 'open'], '对账不发单，持仓状态不变');
  // 停止后：不开新仓；已有持仓仍按平仓信号平（只减仓）。
  await h.closeSignal(live, NVDA);
  assert.deepEqual(h.orders(2), ['lighter buy 1 R', 'entropy sell 1 R']);
  await h.open(live, NVDA);
  assert.match(live.view().lastSkip!.reason, /^实盘已停止：账户持仓与实盘记录对不上/);
  // 恢复后重新计数：恢复后的第一次对不上不会马上再停。
  live.resume();
  s.book.clear();
  await h.open(live, NVDA);
  s.book.set('lighter:NVDA', -2);
  await h.run(live, RECONCILE_MS + 15_000);
  assert.equal(live.view().halt, null);
  await h.run(live, RECONCILE_MS);
  assert.match(live.view().halt!, /Lighter NVDA 记录 -1\.000000、账户 -2\.000000/);
  h.check();
});

test('对账：40 秒和 100 秒前的同一份异常快照只算一次，正常腿刷新不确认异常腿', async t => {
  for (const on of [true, false]) {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    await h.open(live, NVDA);
    if (!on) live.update({ on: false }, () => true);
    s.book.set('entropy:io:NVDA', 0); // 关实盘时只平一条腿，走外部平仓未覆盖分支
    s.accountAt.entropy = T0 + 20_000;
    await h.step(live, RECONCILE_MS);
    await h.step(live, RECONCILE_MS);
    assert.deepEqual([live.view().halt, h.alerts(), s.sent.length], [null, [], 2]);
    s.accountAt.entropy = s.clock + 1;
    s.accountAt.lighter = s.clock; // 正常腿这次不更新
    await h.step(live, RECONCILE_MS);
    assert.match(live.view().halt!, /对不上：Entropy io:NVDA/);
    assert.deepEqual([h.position(live).state, s.sent.length, h.alerts().length], ['open', 2, 1]);
    h.check();
  }
});

test('对账：更换账户或合约从首份异常重新确认，读数倒退不降低确认门槛', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD]);
  s.book.set('lighter:NVDA', 1);
  await h.step(live, RECONCILE_MS);
  s.keys.lighter = { ...ALL_KEYS.lighter!, accountIndex: ACCOUNT + 1 };
  await h.step(live, RECONCILE_MS);
  assert.equal(live.view().halt, null);
  s.book.clear();
  s.book.set('lighter:PAXG', 1);
  await h.step(live, RECONCILE_MS);
  assert.equal(live.view().halt, null);
  const first = s.clock;
  for (const at of [first - 1, first, first + 1]) {
    s.accountAt.lighter = at;
    await h.step(live, RECONCILE_MS);
    assert.equal(Boolean(live.view().halt), at > first);
  }
  assert.match(live.view().halt!, /Lighter PAXG/);
  h.check();
});

test('对账：异常快照断源后仍拒绝开仓并告警，恢复时正常快照清除异常', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD]);
  await h.open(live, NVDA);
  s.book.set('lighter:NVDA', -2);
  s.accountAt.lighter = T0 + 20_000;
  await h.run(live, 14 * RECONCILE_MS, RECONCILE_MS);
  assert.equal(live.view().halt, null);
  assert.deepEqual(h.alerts().map(a => a.key.split(':')[0]), ['blind']);
  for (const at of [T0 + 20_000, s.clock + 1, NaN]) {
    s.accountAt.lighter = at;
    assert.match((await h.open(live, GOLD))!, /账户读数不够新/);
  }
  s.accountAt = {};
  s.book.set('lighter:NVDA', -1);
  await h.step(live, RECONCILE_MS);
  s.book.set('lighter:NVDA', -2);
  await h.step(live, RECONCILE_MS);
  assert.equal(live.view().halt, null);
  assert.equal(s.sent.length, 2);
  h.check();
});

test('外部平仓：现读非零使两轮旧缓存失效，须等两次更新的归零快照', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  live.update({ on: false }, () => true);
  const sent = s.sent.length;
  s.cachedBook = new Map();
  s.readFails = true;
  await h.step(live, RECONCILE_MS); // 第一轮缓存为零，现读失败
  s.accountAt = { lighter: s.clock + 10_000, entropy: s.clock + 10_000 };
  s.readFails = false;
  await h.step(live, 20_000); // 第二份缓存已到达，但比本次两腿非零的直接读取早
  assert.equal(s.reads.length, 4);
  s.readFails = true;
  await h.step(live, 40_000);
  assert.equal(live.active().length, 1, '后读到的真实持仓否定了更早的两份归零缓存');
  s.accountAt = {};
  await h.step(live, RECONCILE_MS);
  assert.equal(live.active().length, 1, '反证后首份归零仍不能结束');
  await h.step(live, RECONCILE_MS);
  assert.equal(h.trades(live)[0]?.closeReason, 'external');
  assert.equal(s.sent.length, sent);
  h.check();
});

test('外部平仓：单腿读回非零，另一所挂起再失败，期间不能抢用缓存结算', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  live.update({ on: false }, () => true);
  const sent = s.sent.length;
  s.cachedBook = new Map();
  s.readFails = true;
  await h.step(live, RECONCILE_MS);
  let release!: () => void;
  s.readFails = false;
  s.failedVenue = 'entropy';
  s.readGate = new Promise<void>(resolve => { release = resolve; });
  await h.step(live, 55_000);
  await h.step(live, 5_000);
  assert.equal(s.reads.length, 4);
  assert.equal(live.active().length, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  s.readFails = true;
  await h.step(live, RECONCILE_MS);
  assert.equal(live.active().length, 1, '单腿非零使首次缓存归零失效');
  await h.step(live, RECONCILE_MS);
  assert.equal(h.trades(live)[0]?.closeReason, 'external');
  assert.equal(s.sent.length, sent);
  h.check();
});

test('外部平仓：缓存非零阻止更早发起的直接确认，迟到的零仓应答不能跨过反证', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  live.update({ on: false }, () => true);
  const sent = s.sent.length;
  s.cachedBook = new Map(s.book);
  s.book.clear();
  s.accountAt = { lighter: T0, entropy: T0 };
  await h.step(live, 56_000);
  let release!: () => void;
  s.readGate = new Promise<void>(resolve => { release = resolve; });
  await h.step(live, 3_000);
  assert.equal(s.reads.length, 4);
  s.accountAt = { lighter: T0 + 60_000, entropy: T0 + 60_000 };
  await h.step(live, 1_000);
  s.readGate = null;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.active().length, 1, '反证比本轮直接读取发起时间新');
  await h.step(live, 10_000);
  assert.equal(live.active().length, 1);
  await h.step(live, 3_000);
  assert.equal(h.trades(live)[0]?.closeReason, 'external');
  assert.equal(s.sent.length, sent);
  h.check();
});

test('外部平仓：新周期取消 5 分钟故障退避，明确 HTTP 429 冷却在开关切换后仍有效', async t => {
  for (const scenario of ['toggle', 'new-position', 'limit']) {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    await h.open(live, NVDA);
    live.update({ on: false }, () => true);
    s.readFails = true;
    s.readError = scenario === 'limit' ? 'HTTP 429' : 'HTTP 500';
    for (const delta of [10, 20, 40, 80, 160]) await h.step(live, delta * 1_000);
    assert.equal(s.reads.length, 10);
    await h.step(live, 1_000);
    assert.equal(s.reads.length, 10, '故障期间不得持续请求');
    if (scenario === 'new-position') {
      live.close({ id: h.position(live).id });
      await live.idle();
      await h.step(live, 15_000);
      assert.equal(live.active().length, 0);
      assert.equal(s.reads.length, 10, '无仓不请求');
    }
    h.enable(live, [NVDA]);
    if (scenario === 'new-position') assert.equal(await h.open(live, NVDA), null);
    await h.step(live, 1_000);
    assert.equal(s.reads.length, 10, '开启实盘期间不探测');
    live.update({ on: false }, () => true);
    s.readFails = false;
    s.book.clear();
    const sent = s.sent.length;
    await h.step(live, 10_000);
    if (scenario === 'limit') {
      assert.equal(s.reads.length, 10);
      await h.step(live, 288_000);
    }
    assert.equal(s.reads.length, 12, scenario);
    await h.step(live, 3_000);
    assert.equal(h.trades(live)[0]?.closeReason, 'external');
    assert.equal(s.sent.length, sent);
    h.check();
  }
});

test('实盘关闭后在交易所手动平掉两腿：现读两次确认后十几秒内按外部平仓结束，不停止、不发单；只平一条腿或总开关开着照常停止', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  assert.equal(h.position(live).state, 'open');
  live.update({ on: false }, () => true);
  // 两腿都还在：现读看不到归零，不结束。
  await h.run(live, 30_000);
  assert.equal(live.view().positions.length, 1);
  const readsBefore = s.reads.length;
  assert.ok(readsBefore >= 4, '实盘关闭且有持仓时按 10 秒节拍现读两边账户');
  // 两腿都在交易所手动平掉。
  s.book.clear();
  await h.run(live, 2_000);
  assert.equal(live.view().positions.length, 1, '只看到一次归零不结束');
  await h.run(live, 15_000);
  assert.deepEqual([live.view().positions.length, live.view().halt, s.sent.length], [0, null, 2], '十几秒内结束记录，不停止、不发单');
  const closed = h.trades(live)[0]!;
  assert.equal(closed.closeReason, 'external');
  assert.match(closed.note, /手动平仓/);
  assert.deepEqual([closed.a.exitQty, closed.b.exitQty], [closed.a.qty, closed.b.qty], '未平部分按中间价估算出场');
  assert.ok(closed.a.estimated && closed.b.estimated);
  assert.ok(Number.isFinite(closed.netUsd));
  // 没有持仓了就不再现读。
  const readsAfter = s.reads.length;
  await h.run(live, 30_000);
  assert.ok(s.reads.length - readsAfter <= 1, '没有持仓不再现读');
  h.check();

  // 只平了一条腿：仍按对不上停止，记录保留。
  const g = harness(t), other = g.boot();
  g.enable(other, [NVDA]);
  await g.open(other, NVDA);
  other.update({ on: false }, () => true);
  g.s.book.set('entropy:io:NVDA', 0);
  await g.run(other, 2 * RECONCILE_MS + 15_000);
  assert.equal(other.view().positions.length, 1);
  assert.match(other.view().halt!, /账户持仓与实盘记录对不上：Entropy io:NVDA/);
  g.check();

  // 总开关开着时手动平仓：照旧停止，不自动结束记录（账户应当专用），也不额外现读。
  const k = harness(t), on = k.boot();
  k.enable(on, [NVDA]);
  await k.open(on, NVDA);
  k.s.book.clear();
  const readsOn = k.s.reads.length;
  await k.run(on, 2 * RECONCILE_MS + 15_000);
  assert.equal(on.view().positions.length, 1);
  assert.match(on.view().halt!, /账户持仓与实盘记录对不上/);
  assert.equal(k.s.reads.length, readsOn, '总开关开着不做外部平仓现读');
  k.check();
});

test('外部平仓判定的失败场景：换了账户不结束；现读失败时由定时对账兜底且两轮须是两份不同的读数；读的期间有动作作废；保存失败等待重试期间不停止、不重复估价，之后续做', async t => {
  // 凭据换成别的账户：新账户上两腿为零不代表原账户已平，不结束、照旧停止。
  const h = harness(t), live = h.boot();
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  live.update({ on: false }, () => true);
  h.s.keys = { ...ALL_KEYS, lighter: { ...ALL_KEYS.lighter!, accountIndex: ACCOUNT + 1 } };
  h.s.book.clear();
  await h.run(live, 3 * RECONCILE_MS + 15_000);
  assert.equal(live.view().positions.length, 1, '换了账户不按外部平仓结束');
  assert.ok(live.view().halt, '照旧停止（转人工或对不上）');
  assert.equal(h.trades(live).length, 0);
  assert.equal(h.s.sent.length, 2);

  // 现读一直失败：定时对账兜底；账户读数停在同一份快照时不论多少轮都不确认，换了新读数才结束。
  const g = harness(t), other = g.boot();
  g.enable(other, [NVDA]);
  await g.open(other, NVDA);
  other.update({ on: false }, () => true);
  g.s.readFails = true;
  g.s.book.clear();
  await g.run(other, 20_000);
  g.s.accountAt = { lighter: g.s.clock, entropy: g.s.clock };
  await g.run(other, 3 * RECONCILE_MS);
  assert.deepEqual([other.view().positions.length, other.view().halt], [1, null], '同一份快照不算两轮');
  g.s.accountAt = {};
  await g.run(other, RECONCILE_MS);
  assert.deepEqual([other.view().positions.length, g.trades(other)[0]!.closeReason], [0, 'external']);
  g.check();

  // 现读期间打开了实盘：这次读数作废，不结束记录。
  const m = harness(t), fourth = m.boot();
  m.enable(fourth, [NVDA]);
  await m.open(fourth, NVDA);
  fourth.update({ on: false }, () => true);
  m.s.book.clear();
  let reads = 0;
  Object.defineProperty(m.s, 'readFails', { configurable: true, get() { if (++reads === 3) m.enable(fourth, [NVDA]); return false; } });
  await m.run(fourth, 30_000);
  assert.deepEqual([fourth.view().positions.length, m.trades(fourth).length], [1, 0], '读的期间开了实盘，不按外部平仓结束');
  m.check();

  // 第一次现读归零、第二次现读仍有持仓（第一次是残缺读数）：不结束；之后真的归零才重新两次确认。
  const n = harness(t), fifth = n.boot();
  n.enable(fifth, [NVDA]);
  await n.open(fifth, NVDA);
  fifth.update({ on: false }, () => true);
  await n.run(fifth, 15_000);
  const held = new Map(n.s.book);
  n.s.book.clear();
  const firstFlat = n.s.reads.length;
  while (n.s.reads.length < firstFlat + 2) await n.step(fifth, 1_000);
  for (const [key, value] of held) n.s.book.set(key, value);
  await n.run(fifth, 25_000);
  assert.deepEqual([fifth.view().positions.length, n.trades(fifth).length], [1, 0], '第二次读到持仓就不结束');
  n.s.book.clear();
  await n.run(fifth, 25_000);
  assert.equal(n.trades(fifth)[0]!.closeReason, 'external');
  n.check();

  // 确认那次现读挂起期间有操作、换账户或停止服务，都作废该次读数。
  for (const change of ['close', 'keys', 'stop', 'toggle'] as const) {
    const q = harness(t), sixth = q.boot();
    q.enable(sixth, [NVDA]);
    await q.open(sixth, NVDA);
    sixth.update({ on: false }, () => true);
    await q.run(sixth, 15_000);
    q.s.book.clear();
    const before = q.s.reads.length;
    while (q.s.reads.length < before + 2) await q.step(sixth, 1_000);
    let release!: () => void;
    q.s.readGate = new Promise(resolve => { release = resolve; });
    while (q.s.reads.length < before + 3) await q.step(sixth, 1_000);
    const id = q.position(sixth).id, sent = q.s.sent.length;
    if (change === 'close') sixth.close({ id });
    else if (change === 'stop') q.s.stopped = true;
    else if (change === 'toggle') {
      q.enable(sixth, [NVDA]);
      sixth.update({ on: false }, () => true);
    }
    else q.s.keys = { ...ALL_KEYS, lighter: { ...ALL_KEYS.lighter!, accountIndex: ACCOUNT + 1 } };
    q.s.readGate = null;
    release();
    await q.run(sixth, change === 'toggle' ? 1_000 : 5_000);
    assert.ok(!q.trades(sixth).some(row => row.closeReason === 'external'), `${change}：读的期间状态变了，不按外部平仓结束`);
    if (change === 'close') assert.ok(q.trades(sixth).some(row => row.id === id && row.closeReason === 'manual') || sixth.view().positions.some(row => row.id === id && row.state === 'closing'), '手动平仓照常进行');
    else {
      assert.ok(sixth.view().positions.some(row => row.id === id));
      assert.equal(q.s.sent.length, sent);
    }
    q.check();
  }

  // 结算写库失败：等待保存结算，期间不停止、不再估价，恢复后续做且估价不变。
  const k = harness(t), third = k.boot();
  k.enable(third, [NVDA]);
  await k.open(third, NVDA);
  third.update({ on: false }, () => true);
  k.s.book.clear();
  const event = k.store.event;
  let failing = true;
  t.mock.method(k.store, 'event', (...args: Parameters<typeof event>) => {
    if (failing && args[3].startsWith('实盘平仓')) throw new Error('模拟短暂写入故障');
    event(...args);
  });
  await k.run(third, 30_000);
  const waiting = k.position(third);
  assert.match(waiting.note, /等待保存结算/);
  const exitA = waiting.a.exitQuote;
  k.s.quotes.set('lighter:NVDA', { bid: 150, ask: 150.02 });
  await k.run(third, 2 * RECONCILE_MS);
  assert.deepEqual([third.view().halt, k.position(third).a.exitQuote], [null, exitA], '等待期间不停止、不重复估价');
  failing = false;
  await k.run(third, 10_000);
  assert.deepEqual([third.view().positions.length, k.trades(third)[0]!.closeReason, k.trades(third)[0]!.a.exitQuote, k.s.sent.length], [0, 'external', exitA, 2]);
  k.check();
});

test('持仓途中凭据被移除或凭据文件读不懂：还没发过单的放弃；发过单的转人工并停止，不再发任何单', async t => {
  // 还没发过单（目录还没取到，持仓停在第一步）时凭据没了：放弃。
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  h.store.saveLive(intent(s.clock));
  s.keys = { entropy: ALL_KEYS.entropy };
  const reborn = h.boot();
  reborn.tick(); await reborn.idle();
  assert.deepEqual([s.sent.length, reborn.view().positions.length, h.trades(reborn)[0]!.closeReason, h.trades(reborn)[0]!.note, reborn.view().halt], [0, 0, 'not_filled', '凭据已不在，没有下单', null]);
  h.check();

  // 第一腿结果未知时凭据被移除：没法查单，转人工。
  const g = harness(t), second = g.boot();
  g.enable(second, [NVDA]);
  g.s.place.lighter.push(lost('all'));
  await g.open(second, NVDA);
  g.s.keys = { entropy: ALL_KEYS.entropy };
  await g.step(second, UNKNOWN_FIRST_MS);
  assert.deepEqual([g.s.sent.length, g.s.resolved.length, g.position(second).state, g.position(second).note, g.position(second).pending?.clientId], [1, 0, 'stuck', '交易凭据已不在，无法继续下单', g.s.sent[0]!.clientId]);
  assert.match(second.view().halt!, /交易凭据已不在/);
  assert.deepEqual(g.alerts().map(item => item.key.split(':')[0]), ['stuck', 'halt']);
  g.check();

  // 持仓中另一条腿的凭据被移除：下一轮即转人工，平仓信号不再发送半边订单。
  const e = harness(t), third = e.boot();
  e.enable(third, [NVDA]);
  await e.open(third, NVDA);
  e.s.keys = { lighter: ALL_KEYS.lighter };
  await e.run(third, 30_000, 5_000);
  assert.equal(e.position(third).state, 'stuck');
  assert.match(third.view().halt!, /交易凭据已不在/);
  await e.closeSignal(third, NVDA);
  assert.deepEqual([e.s.sent.length, e.position(third).state, e.position(third).note], [2, 'stuck', '交易凭据已不在，无法继续下单']);
  e.check();

  // 凭据文件读不懂与被移除同样处理。
  const c = harness(t), fourth = c.boot();
  c.enable(fourth, [NVDA]);
  await c.open(fourth, NVDA);
  c.s.keysProblem = '实盘凭据文件读不懂，未使用：不是有效的 JSON';
  await c.closeSignal(fourth, NVDA);
  assert.deepEqual([c.s.sent.length, c.position(fourth).state], [2, 'stuck']);
  // 凭据回来后：仍然要人处理（dismiss），不会自己接着发单。
  c.s.keysProblem = null;
  await c.run(fourth, 30_000, 5_000);
  assert.deepEqual([c.s.sent.length, c.position(fourth).state], [2, 'stuck']);
  c.check();
});

test('实盘设置：未知字段、越界、未知配对键一律拒绝且不改现有设置；合法设置去重排序并落库', t => {
  const h = harness(t), live = h.boot();
  const limits = DEFAULT_LIVE_SETTINGS.limits, known = (key: string) => h.s.pairs.has(key);
  const good = { on: true, pairs: [NVDA.key], limits };
  const bad: [string, unknown][] = [
    ['null', null], ['数组', []], ['字符串', 'on'],
    ['未知字段', { ...good, extra: 1 }], ['未知字段 halt', { ...good, halt: null }], ['on 不是布尔', { ...good, on: 'true' }], ['on 是 1', { ...good, on: 1 }],
    ['pairs 不是数组', { ...good, pairs: NVDA.key }], ['未知配对键', { ...good, pairs: ['lighter:NOPE|entropy:NOPE'] }], ['配对键不是字符串', { ...good, pairs: [7] }],
    ['有一个未知配对键', { ...good, pairs: [NVDA.key, 'x'] }], ['超过 50 个配对', { ...good, pairs: Array(51).fill(NVDA.key) }],
    ['limits 不是对象', { ...good, limits: [] }], ['limits 未知字段', { ...good, limits: { ...limits, leverage: 5 } }], ['limits 缺字段', { ...good, limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20 } }],
    ...([['perTradeUsd', 9.99], ['perTradeUsd', 100_001], ['perTradeUsd', '100'], ['perTradeUsd', NaN], ['perTradeUsd', Infinity], ['perTradeUsd', -100], ['maxOpen', 0], ['maxOpen', 31], ['maxOpen', 1.5],
      ['dailyLossUsd', 0], ['dailyLossUsd', 0.99], ['dailyLossUsd', 100_001], ['dailyLossUsd', null], ['slippageBps', 0], ['slippageBps', 301], ['slippageBps', -1]] as [keyof LiveLimits, unknown][])
      .map(([key, value]): [string, unknown] => [`${key} = ${String(value)}`, { ...good, limits: { ...limits, [key]: value } }]),
  ];
  for (const [label, body] of bad) {
    assert.deepEqual(liveError(() => live.update(body, known)), ['invalid_params', 400], label);
    assert.deepEqual([live.settings(), h.store.state(LIVE_SETTINGS_KEY)], [DEFAULT_LIVE_SETTINGS, null], `${label}：被拒的设置不生效、不落库`);
  }
  // 报错不回显提交的值。
  try { live.update({ ...good, pairs: ['secret-pair-key'] }, known); assert.fail('应当被拒'); } catch (error) { assert.ok(!(error as Error).message.includes('secret-pair-key')); }
  // 可以只带一部分字段，没带的保持原值；没带 pairs 时，原有配对即使已不在目录里也留着。
  assert.deepEqual(live.update({ pairs: [NVDA.key] }, known), { on: false, pairs: [NVDA.key], limits });
  assert.deepEqual(live.update({ limits: { ...limits, perTradeUsd: 50 } }, known), { on: false, pairs: [NVDA.key], limits: { ...limits, perTradeUsd: 50 } });
  assert.deepEqual(live.update({ on: true }, () => false), { on: true, pairs: [NVDA.key], limits: { ...limits, perTradeUsd: 50 } }, '只开总开关：配对与限额不动');
  assert.deepEqual(liveError(() => live.update({ pairs: [NVDA.key] }, () => false)), ['invalid_params', 400], '带了 pairs 就要按目录核对');
  assert.deepEqual(liveError(() => live.update({ on: 'yes' }, known)), ['invalid_params', 400]);
  assert.equal(live.settings().on, true);
  assert.deepEqual(live.update({ on: false }, known).on, false);
  // 边界值可以；配对去重排序。
  const edge = { perTradeUsd: 10, maxOpen: 30, dailyLossUsd: 100_000, slippageBps: 300 };
  assert.deepEqual(live.update({ on: true, pairs: [NVDA.key, GOLD.key, NVDA.key], limits: edge }, known), { on: true, pairs: [GOLD.key, NVDA.key].sort(), limits: edge });
  assert.deepEqual(h.store.state(LIVE_SETTINGS_KEY), live.settings());
  assert.deepEqual(h.boot().settings(), live.settings(), '重启后还在');
  assert.ok(h.events().some(text => /^实盘设置已更新：总开关开，配对 2 个，单笔 10 美元、最多 30 笔、当日亏损上限 100000 美元$/.test(text)));
  // 库里的设置坏了（旧版本、手改）：按默认（关）处理，不带着半懂的限额开实盘。
  h.store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [NVDA.key], limits: { ...limits, perTradeUsd: 1e9 } }, T0);
  assert.deepEqual(h.boot().settings(), DEFAULT_LIVE_SETTINGS);
  h.store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [NVDA.key], limits, extra: true }, T0);
  assert.deepEqual(h.boot().settings(), DEFAULT_LIVE_SETTINGS);
  // 目录里已经没有的配对：读设置时保留（开仓时再看）。
  h.store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: ['rh:GONE|lighter:GONE'], limits }, T0);
  assert.deepEqual(h.boot().settings().pairs, ['rh:GONE|lighter:GONE']);
  h.check();
});

const settingKeys = [LIVE_SETTINGS_KEY, LIVE_EXEC_KEY, LIVE_EXEC_MORE_KEY, LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_STOP_KEY];
const savedBase = { ...DEFAULT_LIVE_SETTINGS, pairs: [GOLD.key] };
const savedExec = { ...DEFAULT_LIVE_EXEC, maxLeverage: 2, hedgeWaitSec: 1, hedgeQuietMs: 50 };
const requestedBase = { on: true, pairs: [NVDA.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 200 } };
const requestedExec = { maxLeverage: 3, hedgeWaitSec: 8, hedgeQuietMs: 900 };

function settingsFile(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-live-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'varlighter.sqlite');
  const { engine } = openSettingsEngine(file);
  try { engine.views.liveSettings({ ...savedBase, exec: savedExec }); } finally { engine.close(); }
  return file;
}

/** 重新打开数据库、按正式启动路径加载，既看生效值也保留每个旧版键的原始内容。 */
function reopenedSettings(file: string) {
  const { engine, store } = openSettingsEngine(file);
  try {
    const live = engine.live()!;
    return { settings: live.settings(), exec: live.exec(), rows: settingKeys.map(key => store.state<Record<string, unknown>>(key)) };
  } finally { engine.close(); }
}

for (const includeBase of [false, true]) {
  const label = includeBase ? '开关、配对、限额与执行参数' : '只改执行参数';
  const keys = includeBase ? settingKeys : settingKeys.slice(1);
  const body = includeBase ? { ...requestedBase, exec: requestedExec } : { exec: requestedExec };
  const nextBase = includeBase ? requestedBase : savedBase;
  const committed = (previous: ReturnType<typeof reopenedSettings>) => ({
    settings: nextBase, exec: { ...savedExec, ...requestedExec },
    rows: [nextBase, { ...previous.rows[1], maxLeverage: 3 }, { ...previous.rows[2], hedgeWaitSec: 8 }, { ...previous.rows[3], hedgeQuietMs: 900 }, previous.rows[4]],
  });

  test(`#108 ${label}：逐键写完或 COMMIT 失败后，API、内存、数据库与重启一致`, async t => {
    const file = settingsFile(t), previous = reopenedSettings(file);
    const messages: string[] = [], errors: string[] = [];
    const { engine, store } = openSettingsEngine(file, line => messages.push(line));
    const db = new DatabaseSync(file);
    try {
      const views = varLighterViews({ engine, error: null }), live = engine.live()!;
      const post = (body: unknown) => routePage(views, { method: 'POST', path: 'live/settings', query: [], body }, line => errors.push(line));
      const events = store.events(100), logs = [...messages];
      const save = store.saveLiveState, writes: string[] = [];
      let failAt = '';
      store.saveLiveState = (key, value, at) => {
        save(key, value, at);
        writes.push(key);
        if (key === failAt) throw new Error(`写完 ${key} 后中断`);
      };
      for (const invalid of [{ ...body, exec: { ...requestedExec, hedgeQuietMs: -1 } }, { ...body, on: 'true' }]) {
        assert.equal((await post(invalid)).status, 400);
      }
      assert.deepEqual(writes, [], '任一组非法都在首个写入之前拒绝');
      for (failAt of [...keys, 'COMMIT']) {
        if (failAt === 'COMMIT') {
          // 最后一键写完时制造延迟外键违例，直到 SQLite 真正提交才会报错。
          db.exec(`CREATE TABLE required_setting (id INTEGER PRIMARY KEY);
            CREATE TABLE failed_setting (id INTEGER REFERENCES required_setting(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER UPDATE ON state WHEN NEW.key = 'liveExecBrakes'
            BEGIN INSERT INTO failed_setting VALUES (1); END`);
        }
        assert.equal((await post(body)).status, 500, failAt);
        assert.ok(errors.at(-1)?.includes(failAt === 'COMMIT' ? 'FOREIGN KEY constraint failed' : `写完 ${failAt} 后中断`), failAt);
        const read = await routePage(views, { method: 'GET', path: 'live', query: [] }, line => errors.push(line));
        assert.equal(read.status, 200);
        const view = read.body as LiveView;
        assert.deepEqual([live.settings(), live.exec(), view.settings, view.exec], [savedBase, savedExec, savedBase, savedExec], failAt);
        assert.deepEqual(reopenedSettings(file), previous, failAt);
        assert.deepEqual([store.events(100), messages], [events, logs], '失败不发布设置更新事件或开关日志');
      }
      db.exec('DROP TRIGGER fail_commit');
      writes.length = 0;
      assert.equal((await post(body)).status, 200);
      assert.deepEqual(writes, keys);
      assert.deepEqual(reopenedSettings(file), committed(previous), '重试成功后各版本的设置键可独立读取');
    } finally { db.close(); engine.close(); }
  });

  test(`#108 ${label}：逐键写完、提交前后强制结束进程，仅在提交后恢复全部新值`, t => {
    const file = settingsFile(t), previous = reopenedSettings(file);
    for (const point of [...keys, 'before-commit', 'after-commit']) {
      const child = spawnSync(process.execPath, [path.join(import.meta.dirname, 'fixtures', 'dex-live-settings.ts'), file, point, JSON.stringify(body)], { encoding: 'utf8', timeout: 20_000 });
      assert.ifError(child.error);
      assert.equal(child.stdout, point, child.stderr);
      assert.notEqual(child.status, 0, '写入进程应已被强制终止');
      assert.deepEqual(reopenedSettings(file), point === 'after-commit' ? committed(previous) : previous, point);
    }
  });
}

test('凭据占用：有未结束持仓（含开仓途中、平仓途中）的场所算在用，结束后释放', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 2 });
  assert.deepEqual((['lighter', 'rh', 'entropy'] as const).map(venue => live.venueInUse(venue)), [false, false, false]);
  s.place.lighter.push(lost('all'));
  await h.open(live, NVDA);
  assert.deepEqual((['lighter', 'rh', 'entropy'] as const).map(venue => live.venueInUse(venue)), [true, false, true], '开仓途中两条腿都算在用（第二腿还没发也算）');
  s.resolve.lighter.push(done(1, null));
  await h.run(live, RETRY_MS);
  s.place.entropy.push(lost('all'));
  await h.closeSignal(live, NVDA);
  assert.deepEqual([h.position(live).state, live.venueInUse('lighter'), live.venueInUse('entropy')], ['closing', true, true], '平仓途中仍算在用');
  s.resolve.entropy.push(done(1, null));
  await h.run(live, RETRY_MS);
  assert.deepEqual((['lighter', 'rh', 'entropy'] as const).map(venue => live.venueInUse(venue)), [false, false, false]);
  await h.open(live, GOLD);
  assert.deepEqual((['lighter', 'rh', 'entropy'] as const).map(venue => live.venueInUse(venue)), [true, true, false]);
  h.check();
});

test('开仓意图落库后没能马上发出（进程重启）：还新鲜且条件都在才发第一腿；过期、总开关已关、配对取消勾选或已停止时作废，不按旧限价补发', async t => {
  for (const [label, arrange, sends] of [
    ['3 秒后重启，条件都在', () => {}, true],
    ['16 秒后重启', (s: ReturnType<typeof harness>['s']) => { s.clock += 13_000; }, false],
  ] as [string, (s: ReturnType<typeof harness>['s']) => void, boolean][]) {
    const h = harness(t), s = h.s;
    h.enable(h.boot(), [NVDA]);
    h.store.saveLive(intent(s.clock));
    s.clock += 3_000;
    arrange(s);
    const live = h.boot();
    live.tick(); await live.idle();
    if (sends) assert.deepEqual([h.orders(), h.position(live).state], [['lighter sell 1', 'entropy buy 1'], 'open'], label);
    else {
      assert.deepEqual([s.sent.length, live.view().positions.length, h.trades(live)[0]!.closeReason, h.trades(live)[0]!.note], [0, 0, 'not_filled', '开仓意图已过期，没有下单'], label);
      for (const trader of [live, h.boot()]) assert.deepEqual(trader.view().outcomes?.total, { traded: 0, notFilled: 1, other: 0, singleLeg: 0, unsent: 1 }, `${label}：没发单就放弃的单独计数（逐笔累加与重启后读库一致）`);
    }
    h.check();
  }
  // 总开关已关、配对取消勾选、已停止。
  for (const [label, arrange] of [['总开关已关', (h: ReturnType<typeof harness>) => { h.boot().update({ on: false }, () => true); }], ['配对取消勾选', (h: ReturnType<typeof harness>) => { h.boot().update({ pairs: [GOLD.key] }, () => true); }], ['已停止', (h: ReturnType<typeof harness>) => { h.store.setState(LIVE_RUNTIME_KEY, { halt: '人工停止', paused: {}, singles: {} }, T0); }]] as [string, (h: ReturnType<typeof harness>) => void][]) {
    const h = harness(t);
    h.enable(h.boot(), [NVDA]);
    h.store.saveLive(intent(h.s.clock));
    arrange(h);
    const live = h.boot();
    live.tick(); await live.idle();
    assert.deepEqual([h.s.sent.length, live.view().positions.length, h.trades(live)[0]!.note], [0, 0, '开仓意图已过期，没有下单'], label);
    h.check();
  }
});

test('Entropy 首腿等待授权期间，对冲腿变价、往返成本触及止损、日亏触线或关闭实盘都会拦住发包', async t => {
  for (const scenario of ['hedge', 'cost', 'loss', 'disabled'] as const) {
    const h = harness(t), { s } = h, live = h.boot();
    h.enable(live, [NVDA]);
    live.update({ exec: { firstLeg: 'entropy' } }, () => true);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    let exchangeCalls = 0, roleCalls = 0;
    s.realTrader.entropy = createEntropyTrader({ key: s.keys.entropy!, now: () => s.clock, fetchImpl: async (url, init) => {
      const req = JSON.parse(String(init.body));
      if (String(url).endsWith('/exchange')) { exchangeCalls++; return Response.json({ status: 'err', response: 'unexpected order' }); }
      if (req.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
      if (req.type === 'userRole') { roleCalls++; entered(); await gate; }
      return agentResponse(req.type, ADDRESS) ?? assert.fail('未知授权请求');
    } });
    const signal = { ...sig('a_rich', 100), check: { entryBps: 5, exitBps: -20, stopBps: 10, slippageBps: 0, minNetBps: 0 } };
    assert.equal(commit(live.prepare(NVDA, signal, sample(NVDA.key, s.clock, 100.3, 100))), null);
    await waiting;
    if (scenario === 'hedge') s.quotes.set('lighter:NVDA', { bid: 99, ask: 99.02 });
    // 卖 A、买 B 的价格和净利仍过线，只有此时买回 A 的成本越过止损。
    if (scenario === 'cost') s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.56 });
    if (scenario === 'loss') t.mock.method(h.store, 'liveNetSince', () => -1_000);
    if (scenario === 'disabled') live.update({ on: false }, () => true);
    release(); await live.idle();
    assert.equal(roleCalls, 1);
    assert.deepEqual([exchangeCalls, h.orders(), live.active().length], [0, [], 0]);
    const reason = { hedge: /Lighter.*买一.*越过限价/, cost: /往返成本已达止损线/, loss: /当日已实现亏损/, disabled: /开仓意图已过期/ }[scenario];
    assert.match(h.trades(live)[0]?.orders?.[0]?.status ?? '', reason);
  }
});

test('Lighter 等待 nonce 后仅在原 Entropy 对冲授权尚有效时发送首腿，到期当毫秒也拦截', async t => {
  for (const delay of [99, 100, 150]) {
    const h = harness(t), { s } = h;
    let agent = '', sends = 0, signed = 0;
    const live = h.boot((key, signal) => verifyEntropyAgent(key, async (_url, init) => {
      const request = JSON.parse(String(init.body));
      if (request.type === 'userRole') { agent = request.user; return Response.json({ role: 'agent', data: { user: key.address } }); }
      assert.equal(request.type, 'extraAgents');
      return Response.json([{ address: agent, validUntil: T0 + 100 }]);
    }, signal, () => s.clock));
    s.realTrader.lighter = createLighterTrader({ venue: 'lighter', key: s.keys.lighter!, now: () => s.clock,
      signer: async () => ({ signCreateOrder() { signed++; return { txType: 1, txInfo: '{}', txHash: 'offline' }; }, createAuthToken: () => 'offline' }),
      fetchImpl: async url => {
        if (String(url).includes('/nextNonce?')) { s.clock += delay; return Response.json({ code: 200, nonce: 1 }); }
        assert.ok(String(url).endsWith('/sendTx')); sends++;
        return Response.json({ code: 400, message: 'offline rejection' }, { status: 400 });
      },
    });
    h.enable(live, [NVDA]);
    await h.open(live, NVDA);
    assert.deepEqual([signed, sends], [1, delay < 100 ? 1 : 0]);
    if (delay >= 100) assert.match(h.trades(live)[0]?.orders?.[0]?.status ?? '', /授权缺失或已过期/);
  }
});

test('成交量超过委托量的回报不可信：按结果未知处理，不照着它对冲，等原号核对', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  // 委托 1，回报说成交了 100（单位读错）；交易所那边实际成交 1。
  s.place.lighter.push({ outcome: done(100, 100.25), real: 1 });
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(), h.position(live).a.qty, h.position(live).pending?.leg], [['lighter sell 1'], 0, 'a'], '不按 100 去下第二腿');
  // 查单回来的数量同样离谱：也不信。
  s.resolve.lighter.push(done(100, 100.25));
  await h.run(live, 10_000);
  assert.deepEqual([s.sent.length, h.position(live).a.qty], [1, 0]);
  await h.run(live, ORDER_EXPIRY_MS.lighter, 10_000);
  assert.deepEqual([s.sent.length, h.position(live).a.qty], [1, 0]);
  s.resolve.lighter.push(done(1, 100.25));
  await h.step(live, RETRY_MS);
  assert.deepEqual([h.orders(), h.position(live).state, h.position(live).a.qty, h.position(live).b.qty], [['lighter sell 1', 'entropy buy 1'], 'open', 1, 1]);
  // 负数、NaN 的成交量一样不信。
  await h.closeSignal(live, NVDA);
  for (const bad of [-1, NaN]) {
    const from = s.sent.length;
    s.place.lighter.push({ outcome: done(bad, 100.25), real: 0 });
    await h.open(live, NVDA);
    assert.deepEqual([h.orders(from), h.position(live).pending?.leg], [['lighter sell 1'], 'a'], String(bad));
    s.resolve.lighter.push(done(0, null, '交易所撤销'));
    await h.run(live, RETRY_MS);
    assert.equal(live.view().positions.length, 0);
  }
  h.check();
});

test('回补或平仓一直取不到报价：一分钟后告警，十分钟后转人工并停止，期间不发单', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', null);
  await h.closeSignal(live, NVDA);
  await h.run(live, 55_000, 5_000);
  assert.deepEqual([h.alerts(), h.position(live).state], [[], 'closing']);
  await h.run(live, 10_000, 5_000);
  assert.deepEqual(h.alerts().map(item => [item.key.split(':')[0], /要平仓但 Lighter 取不到报价/.test(item.text)]), [['noquote', true]]);
  await h.run(live, 8 * 60_000, 5_000);
  assert.deepEqual([h.position(live).state, live.view().halt, h.alerts().length, s.sent.length], ['closing', null, 1, 2]);
  await h.run(live, 60_000, 5_000);
  assert.deepEqual([h.position(live).state, h.position(live).note, s.sent.length], ['stuck', 'Lighter 一直取不到报价，剩余持仓平不掉', 2]);
  assert.match(live.view().halt!, /一直取不到报价/);
  h.check();

  // 中途报价回来：照常平掉，计时清零。
  const g = harness(t), other = g.boot();
  g.enable(other, [NVDA]);
  await g.open(other, NVDA);
  g.s.quotes.set('lighter:NVDA', null);
  await g.closeSignal(other, NVDA);
  await g.run(other, 5 * 60_000, 5_000);
  g.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await g.run(other, RETRY_MS, RETRY_MS);
  assert.deepEqual([g.orders(2), other.view().positions.length, other.view().halt], [['lighter buy 1 R', 'entropy sell 1 R'], 0, null]);
  g.check();
});

test('没有实盘持仓时也对账：总开关开着，勾选配对的合约上出现不属于实盘的仓位，连续两次就停止（L205）', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.run(live, 3 * RECONCILE_MS, 5_000);
  assert.equal(live.view().halt, null, '账户是空的：不停止');
  s.book.set('entropy:io:NVDA', 0.5);
  await h.run(live, RECONCILE_MS, 5_000);
  assert.equal(live.view().halt, null);
  await h.run(live, RECONCILE_MS, 5_000);
  assert.equal(live.view().halt, '账户持仓与实盘记录对不上：Entropy io:NVDA 记录 0.000000、账户 0.500000');
  const before = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual([s.sent.length, before], [0, 0], '不在有手动仓位的账户上开仓');

  // 总开关关着、没有持仓：不核对。
  const g = harness(t), off = g.boot();
  off.update({ on: false, pairs: [NVDA.key] }, () => true);
  g.s.book.set('entropy:io:NVDA', 0.5);
  await g.run(off, 5 * RECONCILE_MS, 5_000);
  assert.equal(off.view().halt, null);
  // 有持仓而账户一直读不到：十分钟后告警（不停止）。
  const b = harness(t), blind = b.boot();
  b.enable(blind, [NVDA]);
  await b.open(blind, NVDA);
  b.s.accountAt = { lighter: T0, entropy: T0 };
  await b.run(blind, 9 * 60_000, 5_000);
  assert.deepEqual(b.alerts(), []);
  await b.run(blind, 6 * 60_000, 5_000);
  assert.deepEqual([b.alerts().map(item => [item.key.split(':')[0], /读不到，有实盘持仓无法对账/.test(item.text)]), blind.view().halt], [[['blind', true]], null]);
  h.check(); g.check(); b.check();
});

test('服务正在停止：不再推进、不再发单；重启后从库里接着走', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  s.stopped = true;
  await h.closeSignal(live, NVDA);
  await h.run(live, 30_000, 5_000);
  assert.deepEqual([s.sent.length, h.position(live).state], [2, 'closing'], '停止过程中不发平仓单');
  s.stopped = false;
  const again = h.boot();
  again.tick(); await again.idle();
  assert.deepEqual([h.orders(2), h.trades(again)[0]!.closeReason], [['lighter buy 1 R', 'entropy sell 1 R'], 'revert']);
  h.check();
});

test('第一腿成交后落库失败：不重发第一腿；重启后按库里的在途意图查单，查到成交接着下第二腿', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  // 第一腿发出前的两次落库（自编号、意图）都成功，回来之后记成交的那次落库失败。
  const original = h.store.saveLive.bind(h.store);
  let saves = 0, failed = false;
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => {
    if (position.pending === null && position.a.qty > 0 && !failed) { failed = true; throw new Error('disk I/O error'); }
    saves++; original(position);
  };
  s.place.lighter.push('hang');
  commit(live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100)));
  await waitUntil(() => s.sent.length >= 1 && saves > 0);
  assert.ok(saves > 0);
  assert.equal(h.store.liveActive()[0]!.pending?.purpose, 'open', '发单前意图已落库');
  // 换一个进程（上一个卡在等应答）：这次让第一腿的应答回来，但记成交的落库失败。
  s.book.set('lighter:NVDA', -1);
  const second = h.boot();
  s.resolve.lighter.push(done(1, 100.25, '已成交'));
  second.tick();
  await second.idle().catch(() => undefined);
  assert.equal(failed, true, '记成交的那次落库失败了');
  assert.deepEqual(h.orders().filter(item => item.startsWith('lighter sell')), ['lighter sell 1'], '落库失败也不重发第一腿');
  assert.equal(h.store.liveActive()[0]!.pending?.leg === 'a' || h.store.liveActive()[0]!.a.qty === 1, true, '库里要么还留着在途意图，要么已记下成交');
  // 再重启一次：库里若还是在途意图，只查单、不重发。
  const third = h.boot();
  s.resolve.lighter.push(done(1, 100.25, '已成交'));
  await h.run(third, 10_000, 1_000);
  assert.deepEqual(h.orders().filter(item => item.startsWith('lighter sell')), ['lighter sell 1'], '重启后也只有一笔第一腿');
  assert.equal(h.orders().filter(item => item === 'entropy buy 1').length, 1, '第二腿只下一次');
  assert.deepEqual([s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [-1, 1]);
  h.check();
});

test('乘数除不尽的取整余量：不到第二腿一个步长的等值，不算单腿、不回补，平仓时两腿各自平掉', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  // 乘数 3，第二腿步长 1：第一腿成交 0.5 → 第二腿 floor(1.5) = 1，第一腿余 0.5 − 1/3 ≈ 0.16，不到 B 一个步长的等值（1/3）。
  const coarse = pairOf(GOLD.a, { ...GOLD.b, market: { ...GOLD.b.market, sizeDecimals: 0, minBase: 1, minQuote: 0 } }, 3);
  s.pairs.set(coarse.key, coarse);
  s.quotes.set('rh:XAU', { bid: 300.89, ask: 300.91 });
  h.enable(live, [coarse], { perTradeUsd: 300 });
  s.place.rh.push(fill(0.5));
  await h.open(live, coarse, { aMid: 300.9, bMid: 100, notionalUsd: 300 });
  const position = h.position(live, coarse);
  assert.deepEqual([position.state, position.singleLeg, position.a.qty, position.a.exitQty, position.b.qty], ['open', false, 0.5, 0, 1], JSON.stringify(h.orders()));
  assert.ok(!h.orders().some(item => item.endsWith(' R')), '没有回补单');
  await h.closeSignal(live, coarse);
  assert.deepEqual(h.orders().slice(-2), ['rh buy 0.5 R', 'lighter sell 1 R']);
  assert.deepEqual([h.trades(live)[0]!.singleLeg, h.trades(live)[0]!.closeReason], [false, 'revert']);
  h.check();
});

test('重启后告警重新给出：已停止与需要人工处理的持仓各一条，键与重启前相同', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  s.place.lighter.push(lost());
  await h.open(live, NVDA);
  s.readFails = true;
  await h.run(live, 16 * 60_000, 60_000);
  const before = live.alerts().map(item => item.key).sort();
  assert.deepEqual(before.map(key => key.split(':')[0]), ['halt', 'stuck']);
  const again = h.boot();
  assert.deepEqual(again.alerts().map(item => item.key).sort(), before, '重启后同样的告警、同样的键');
  assert.ok(again.alerts().every(item => item.text.length > 0));
  h.check();
});

test('发第一腿前核对两腿此刻的报价：样本里的价差已不存在（B 的卖一越过预演限价）就不跟，不发任何单', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  // 样本说 B 中间价 100，但 Entropy 此刻卖一已到 101：按样本下 A、再按当前价对冲 B 会直接亏掉价差。
  s.quotes.set('entropy:NVDA', { bid: 100.99, ask: 101.01 });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), []);
  assert.match(live.view().lastSkip?.reason ?? '', /Entropy 此刻的卖一 101\.01 已越过限价/);
  // A 的买一跌破了卖出限价：同样不跟。
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  s.quotes.set('lighter:NVDA', { bid: 99.5, ask: 99.52 });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), []);
  assert.match(live.view().lastSkip?.reason ?? '', /Lighter 此刻的买一 99\.5 已越过限价/);
  // 报价回到样本附近：照常跟。
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
  h.check();
});

test('恢复后又因同样的原因停止：告警键不同，执行服务会再发一次通知；重启后键不变', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  // 账户上凭空多出一笔不属于实盘的仓位：连续两次对不上就停止。
  s.book.set('entropy:io:NVDA', 0.5);
  await h.run(live, 3 * RECONCILE_MS, 30_000);
  const first = live.alerts().filter(item => item.key.startsWith('halt:')).map(item => item.key);
  assert.equal(first.length, 1);
  live.resume();
  await h.run(live, 3 * RECONCILE_MS, 30_000);
  const keys = live.alerts().filter(item => item.key.startsWith('halt:')).map(item => item.key);
  assert.equal(keys.length, 2, '第二次停止要有新的告警');
  assert.notEqual(keys[0], keys[1]);
  assert.equal(live.alerts().find(item => item.key === keys[0])!.text, live.alerts().find(item => item.key === keys[1])!.text, '原因文字相同');
  assert.deepEqual(h.boot().alerts().filter(item => item.key.startsWith('halt:')).map(item => item.key), [keys[1]], '重启后给出的是这一次停止的键');
  h.check();
});

test('服务在两腿之间开始停止：不落第二腿的意图、不发单；重启后从第二腿接着对冲，不算单腿', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  s.place.lighter.push({ outcome: order => { s.stopped = true; return done(order.qty, order.limit); } });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1'], '停止后不再发第二腿');
  const saved = h.store.liveActive()[0]!;
  assert.deepEqual([saved.pending, saved.step, saved.a.qty, saved.singleLeg], [null, 'b', 1, false], '库里没有一笔从没发出的「在途」单');
  s.stopped = false;
  const again = h.boot();
  again.tick(); await again.idle();
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
  assert.deepEqual([h.position(again).state, h.position(again).singleLeg], ['open', false]);
  h.check();
});

test('落意图失败：内存退回发送前，不发单，也不留一笔「结果不明」去等过期', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  const original = h.store.saveLive.bind(h.store);
  let fail = false;
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => { if (fail && position.pending?.leg === 'b') throw new Error('disk I/O error'); original(position); };
  s.place.lighter.push({ outcome: order => { fail = true; return done(order.qty, order.limit); } });
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1'], '第二腿的意图没落库就不发');
  assert.equal(h.position(live).pending, null, '内存里没有一笔没发出的在途单');
  fail = false;
  await h.run(live, RETRY_MS + 1_000, 1_000);
  assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1'], '落库恢复后马上对冲，不等过期');
  assert.equal(h.resolvedCount(), 0, '没有去查一笔从没发出的单');
  h.check();
});

test('第二腿少成交一个步长也是真实敞口：回补并记单腿（乘数 3 与乘数 1 两种）', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  const coarse = pairOf(GOLD.a, { ...GOLD.b, market: { ...GOLD.b.market, sizeDecimals: 0, minBase: 1, minQuote: 0 } }, 3);
  s.pairs.set(coarse.key, coarse);
  s.quotes.set('rh:XAU', { bid: 300.89, ask: 300.91 });
  h.enable(live, [coarse, NVDA], { perTradeUsd: 300, maxOpen: 2 });
  // A 成交 1 → B 目标 3，只成交 2（差一个步长）：A 多出 0.33，要平掉。
  s.place.lighter.push(fill(2));
  await h.open(live, coarse, { aMid: 300.9, bMid: 100, notionalUsd: 300 });
  const position = h.position(live, coarse);
  assert.deepEqual(h.orders(), ['rh sell 1', 'lighter buy 3', 'rh buy 0.33 R']);
  assert.deepEqual([position.state, position.singleLeg, position.b.qty], ['open', true, 2]);
  // 乘数 1：B 成交 0.99 对 A 的 1，差 0.01 也要平。
  const from = s.sent.length;
  s.place.entropy.push(fill(0.99));
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['lighter sell 1', 'entropy buy 1', 'lighter buy 0.01 R']);
  assert.equal(h.position(live, NVDA).singleLeg, true);
  h.check();
});

test('第一腿成交后第二腿的意图一直落不了库：一分钟告警，十分钟转人工并停止，不会无限重试', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA]);
  const original = h.store.saveLive.bind(h.store);
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => { if (position.pending?.leg === 'b' || (position.a.qty > 0 && position.state === 'stuck')) throw new Error('disk full'); original(position); };
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(), ['lighter sell 1']);
  await h.run(live, 50_000, 5_000);
  assert.deepEqual(h.alerts(), [], '一分钟内只重试');
  await h.run(live, 20_000, 5_000);
  assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]), ['hedgefail']);
  await h.run(live, 10 * 60_000, 30_000);
  assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]).sort(), ['halt', 'hedgefail', 'stuck']);
  assert.equal(live.view().positions[0]!.state, 'stuck');
  // 库恢复可写之后也不再发：转人工就是停下等人。
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = original;
  await h.run(live, 5 * 60_000, 30_000);
  assert.deepEqual(h.orders(), ['lighter sell 1'], '转人工后不再发单');
  assert.match(live.view().positions[0]!.note, /先在实盘页核对并处理这笔，再重启服务/);
  h.check();
});

test('开仓意图落库后、发第一腿前报价变了：作废，不发单', async t => {
  const h = harness(t), s = h.s;
  h.boot().update({ on: true, pairs: [NVDA.key], limits: DEFAULT_LIVE_SETTINGS.limits }, () => true);
  h.store.saveLive({ ...intent(s.clock), plan: { qty: 1, limit: 99.97, bLimit: 100.32 } });
  s.quotes.set('entropy:NVDA', { bid: 100.49, ask: 100.51 });
  const live = h.boot();
  live.tick(); await live.idle();
  assert.deepEqual([h.orders(), h.trades(live)[0]?.closeReason], [[], 'not_filled']);
  assert.match(live.view().lastSkip?.reason ?? '', /Entropy 此刻的卖一 100\.51 已越过限价 100\.32/);
  h.check();
});

test('单已成交、记成交的那次落库失败：不能当成没发出，下一轮不再发同一腿，也不报第二腿没发出', async t => {
  for (const leg of ['a', 'b'] as const) {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    const original = h.store.saveLive.bind(h.store);
    let failed = false;
    // 记成交时 pending 已清空、这条腿已有数量：只让这一次失败。
    (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => {
      if (!failed && position.pending === null && position[leg].qty > 0 && (leg === 'a' ? position.b.qty === 0 && position.step === 'b' : position.step === 'settle')) { failed = true; throw new Error('SQLITE_BUSY'); }
      original(position);
    };
    await h.open(live, NVDA);
    await h.run(live, 60_000, 5_000);
    assert.equal(failed, true, `${leg} 腿记成交的落库确实失败过`);
    assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1'], `${leg} 腿不会再发一遍`);
    assert.deepEqual([h.position(live).state, h.position(live).a.qty, h.position(live).b.qty, h.position(live).singleLeg], ['open', 1, 1, false]);
    assert.deepEqual(h.alerts(), [], '没有「第二腿没发出」之类的告警');
    // 落库恢复后库里与内存一致：重启也不会多发。
    const again = h.boot();
    await h.run(again, 30_000, 5_000);
    assert.deepEqual(h.orders(), ['lighter sell 1', 'entropy buy 1']);
    h.check();
  }
});

test('Entropy 发单关联与成交钩子：发单前记录 cloid 与假设费率，成交触发补采，钩子异常不阻断下单', async t => {
  const h = harness(t), s = h.s;
  const links: { cloid: string; positionId: string; purpose: string; assumedFeeBps: number }[] = [];
  let fillHooks = 0;
  const live = createLiveTrader({
    store: h.store, stopped: () => s.stopped, now: () => s.clock, log: line => s.logs.push(line),
    keys: { read: () => ({ keys: s.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: (venue) => ({
      async place(order) {
        s.sent.push({ venue, symbol: isHyperliquidVenue(venue) ? order.market.coin! : order.market.symbol, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, clientId: order.clientId, at: s.clock });
        const key = `${venue}:${isHyperliquidVenue(venue) ? order.market.coin! : order.market.symbol}`;
        s.book.set(key, (s.book.get(key) ?? 0) + (order.side === 'buy' ? 1 : -1) * order.qty);
        return done(order.qty, order.limit);
      },
      async resolve() { return absent(); },
    }),
    venueProblem: () => null, pairOf: key => s.pairs.get(key),
    quote: info => { const value = s.quotes.get(bookKey(info.venue, info.symbol)); return value ? { ...value, at: s.clock, changedAt: s.clock - 1_000 } : null; },
    takerFeeBps: info => info.venue === 'entropy' ? 0.2 : 0,
    account: venue => ({ at: s.clock, snapshot: { collateral: 1000, available: 1000, positions: [...s.book].filter(([k]) => k.startsWith(`${venue}:`)).map(([k, size]) => ({ symbol: k.slice(venue.length + 1), size, valueUsd: Math.abs(size) * 100 })) } }),
    readAccount: async venue => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { links.push({ cloid: info.cloid, positionId: info.positionId, purpose: info.purpose, assumedFeeBps: info.assumedFeeBps }); throw new Error('link write failed'); },
    onEntropyFill: () => { fillHooks++; throw new Error('sync schedule failed'); },
  });
  h.enable(live, [NVDA]);
  await h.open(live, NVDA);
  // 这个状态机不经 boot，用的是默认执行参数：Entropy 是第一腿。
  assert.deepEqual(links.map(l => [l.purpose, l.assumedFeeBps]), [['open', 0.2]]);
  assert.match(links[0]!.cloid, /^0x[0-9a-f]{32}$/);
  assert.equal(fillHooks, 1, 'Entropy 成交触发补采钩子');
  assert.equal(h.position(live, NVDA).state, 'open', '钩子抛出异常绝不阻断实盘开仓');
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(links.map(l => l.purpose), ['open', 'close']);
  assert.equal(fillHooks, 2);
  h.check();
});

test('策略开仓信号被挡下：返回原因，不落库、不发单；同一配对同一原因的事件 10 分钟最多一条；提交前再核对一次', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  const skips = () => h.events().filter(text => text.startsWith('实盘没有开仓：'));
  assert.equal(await h.open(live, NVDA), '实盘总开关未开');
  h.enable(live, [GOLD]);
  assert.equal(await h.open(live, NVDA), '这个配对没有开实盘');
  for (let i = 0; i < 5; i++) { s.clock += 60_000; assert.equal(await h.open(live, NVDA), '这个配对没有开实盘'); }
  assert.deepEqual([s.sent.length, h.store.liveActive().length, live.view().lastSkip?.reason], [0, 0, '这个配对没有开实盘']);
  assert.deepEqual(skips(), ['实盘没有开仓：实盘总开关未开', '实盘没有开仓：这个配对没有开实盘'], '同一原因 10 分钟内只记一条');
  s.clock += SKIP_EVENT_MS;
  await h.open(live, NVDA);
  assert.equal(skips().length, 3, '过了 10 分钟再记');
  // 带 Var 腿的配对勾不上实盘；即使勾上也不开。
  h.enable(live, [NVDA, VARP]);
  assert.equal(await h.open(live, VARP), '带 Var 腿的配对不上实盘');
  // 两次 prepare 都通过，第一笔提交后第二笔在提交时被挡下：只有一笔落库。
  const first = live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100)), second = live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100));
  assert.ok(typeof first === 'function' && typeof second === 'function');
  first(); second();
  await live.idle();
  assert.deepEqual([h.store.liveActive().length, h.orders(), live.view().lastSkip?.reason], [1, ['lighter sell 1', 'entropy buy 1'], '这个配对已有实盘持仓']);
  // 持仓记下策略读数，名义取信号与单笔上限的较小值。
  assert.deepEqual(h.position(live).strategy, { entrySpread: 30, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false, notionalUsd: 100 });
  h.check();
});

test('#9 实盘下单自编号与意图在同一持久事务中落库：失败整体回滚、成功后持久化可读', async t => {
  const h = harness(t), live = h.boot();
  h.enable(live, [NVDA]);
  const db = new DatabaseSync(h.store.file);
  try {
    const beforeId = (h.store.state<{ lastClientId?: number }>(LIVE_RUNTIME_KEY) ?? {}).lastClientId ?? 0;
    const origSave = h.store.saveLive;
    h.store.saveLive = position => {
      if (position.pending !== null) throw new Error('SQLITE_BUSY');
      origSave(position);
    };
    await h.open(live, NVDA);
    assert.equal(h.orders().length, 0);
    assert.equal(h.store.liveActive()[0]?.pending, null);
    assert.equal((h.store.state<{ lastClientId?: number }>(LIVE_RUNTIME_KEY) ?? {}).lastClientId ?? 0, beforeId);
    assert.equal((JSON.parse((db.prepare('SELECT json FROM state WHERE key = ?').get(LIVE_RUNTIME_KEY) as { json: string } | undefined)?.json ?? '{}') as { lastClientId?: number }).lastClientId ?? 0, beforeId);
    // Recover saveLive and advance past retryAt: durable commit persists both lastClientId and opened position.
    h.store.saveLive = origSave;
    await h.step(live, 5_000);
    const afterId = (JSON.parse((db.prepare('SELECT json FROM state WHERE key = ?').get(LIVE_RUNTIME_KEY) as { json: string }).json) as { lastClientId: number }).lastClientId;
    assert.ok(afterId > beforeId);
    assert.equal(h.position(live, NVDA).state, 'open');
  } finally {
    db.close();
    h.check();
  }
});

test('v0.113.0 执行优化：余额 95% 自动缩量与回滚键隔离、实时双腿价差复算、并发平仓断电恢复与全链路遥测', async t => {
  // 1. 余额自动缩量（含 499.62 -> 474 场景）与 LIVE_SETTINGS_KEY 回滚兼容隔离。
  const h = harness(t), live = h.boot(), s = h.s;
  live.update({ on: true, pairs: [NVDA.key], limits: { perTradeUsd: 500, maxOpen: 3, dailyLossUsd: 20, slippageBps: 30 } }, () => true);
  assert.deepEqual(live.exec(), { ...DEFAULT_LIVE_EXEC, ...LEGACY_EXEC, ...LEGACY_BRAKES });
  assert.equal('exec' in (h.store.state<Record<string, unknown>>(LIVE_SETTINGS_KEY) ?? {}), false, 'liveSettings 绝不混入 exec 字段以保 v0.112.2 回滚安全');
  // 非法 exec 设置整份拒绝且不改库：
  assert.deepEqual(liveError(() => live.update({ exec: { openLegASlippageBps: 31 } }, () => true)), ['invalid_params', 400]);
  assert.equal(live.exec().openLegASlippageBps, 2);

  s.available.lighter = 499.62;
  s.available.entropy = 1000.22;
  await h.open(live, NVDA, { notionalUsd: 500 });
  const scaledPos = h.position(live, NVDA);
  assert.equal(scaledPos.strategy!.notionalUsd, 474, '499.62 × 0.95 向下取整为 474（<= 1x 可用保证金）');
  assert.equal(s.sent[0]!.limit, 100.25, '开仓 A 腿用 2bp 紧限价');
  assert.equal(s.sent[1]!.limit, 100.32, '对冲 B 腿继续用 limits.slippageBps=30bp');

  // 并发平仓：A 与 B 同时下发，maxConcurrent === 2；两腿结束后记全 4 笔订单遥测。
  await h.closeSignal(live, NVDA, 'revert');
  assert.equal(s.maxConcurrent, 2, '平仓阶段两腿并发下发');
  const [closed] = h.trades(live);
  assert.equal(closed!.orders!.length, 4);
  assert.deepEqual(closed!.orders!.map(o => o.role), ['openA', 'openB', 'closeA', 'closeB']);
  assert.ok(closed!.orders![0]!.slippageBps !== null && closed!.orders![0]!.expectedPrice !== null);

  // 2. 下单前实时双腿价差复算：在 prepare 与 advance step=a 两关拦截已塌缩信号，且持久化 skipStats。
  const checkSig: LiveSignal = {
    direction: 'a_rich', notionalUsd: 400, signalAt: s.clock - 100,
    check: { entryBps: 15, exitBps: -2, stopBps: 60, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: 30, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
  };
  // 样本本身过关，但提交前盘口 BBO 已塌缩到 10 bps（还在 2bp/30bp 单腿限价容差附近但总价差不足入场线）：
  s.quotes.set('lighter:NVDA', { bid: 100.26, ask: 100.28 });
  s.quotes.set('entropy:NVDA', { bid: 100.14, ask: 100.16 });
  assert.match(commit(live.prepare(NVDA, checkSig, sample(NVDA.key, s.clock, 100.3, 100))) ?? '', /实时价差偏离/);
  const skipStat = h.store.state<LiveSkipStats>(LIVE_SKIP_STATS_KEY);
  assert.ok(skipStat && skipStat.total >= 1 && skipStat.byReason['实时价差已缩窄']! >= 1, '拒绝统计按自然日落库');

  // prepare 通过时，若下一微秒 advance 发 A 腿前盘口塌缩，也在 step=a 拦截作废，不发单：
  // 库内已有已入库 intent、但在 advance step=a 发第一腿前盘口塌缩时，是否在 step=a 二次复算拦截并作废：
  const sentBeforeDecay = s.sent.length;
  h.store.saveLive({
    ...intent(s.clock),
    id: 'l-decay-check',
    plan: { qty: 1, limit: 100.25, bLimit: 100.31, expected: 100.28 },
    strategy: { ...checkSig.strategy, notionalUsd: 400, check: checkSig.check },
  });
  s.quotes.set('lighter:NVDA', { bid: 100.26, ask: 100.28 });
  s.quotes.set('entropy:NVDA', { bid: 100.14, ask: 100.16 });
  const decayBoot = h.boot();
  decayBoot.tick();
  await decayBoot.idle();
  assert.equal(s.sent.length, sentBeforeDecay, 'advance step=a 发第一腿前二次复算双腿价差并作废');
  assert.equal(h.trades(decayBoot)[0]!.closeReason, 'not_filled');

  // 3. 并发平仓一腿成功一腿 unknown 重启恢复：A 已平掉清空 pending，B 保留 pendingB 重启后只查 B 不重发 A，且 NotSentError 不耗 tries。
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  await h.open(live, NVDA, { notionalUsd: 100 });
  const beforeCloseCount = s.sent.length;
  s.place.entropy.push(lost('all'));
  await h.closeSignal(live, NVDA, 'manual');
  const persisted = h.store.liveActive()[0]!;
  assert.equal(persisted.pending, null, 'A 腿已成交并清除');
  assert.equal(persisted.pendingB?.leg, 'b', 'B 腿结果未知保留 pendingB');
  // 重启：验证 lastClientId 计入 pendingB，且 resolve 只查 B 不再重发 A；NotSentError (stopped=true) 不增加 tries。
  const reborn = h.boot();
  s.stopped = true;
  reborn.tick(); await reborn.idle();
  assert.equal(reborn.active()[0]!.tries, 1);
  s.stopped = false;
  s.resolve.entropy.push(done(1, 100.02, '查单成交'));
  await h.run(reborn, RETRY_MS, RETRY_MS);
  assert.equal(s.sent.length, beforeCloseCount + 2, '重启后只查 B 腿，未重发任何单');
  assert.equal(reborn.active().length, 0);

  // 4. maxLeverage (1–5x)：校验边界、按 可用余额×倍率×95% 放行/缩量、同刷新窗口保证金扣减、minNetBps/minFloor 失败分支与并发部分平仓退避。
  assert.deepEqual(liveError(() => reborn.update({ exec: { maxLeverage: 0.9 } }, () => true)), ['invalid_params', 400]);
  assert.deepEqual(liveError(() => reborn.update({ exec: { maxLeverage: 5.1 } }, () => true)), ['invalid_params', 400]);
  reborn.update({ pairs: [NVDA.key, GOLD.key], limits: { perTradeUsd: 2000, maxOpen: 2, dailyLossUsd: 100, slippageBps: 30 }, exec: { maxLeverage: 3, autoSizeByBalance: false } }, () => true);
  s.available.lighter = 500;
  s.available.entropy = 500;
  s.available.rh = 500;
  assert.match(await h.open(reborn, NVDA, { notionalUsd: 1500 }) ?? '', /按 3× 预留 5% 缓冲上限 1425\.00/);
  reborn.update({ exec: { maxLeverage: 3, autoSizeByBalance: true } }, () => true);
  assert.equal(await h.open(reborn, NVDA, { notionalUsd: 2000, sample: { aBid100k: 100.28, aAsk100k: 100.32, bBid100k: 99.98, bAsk100k: 100.02 } }), null);
  assert.equal(h.position(reborn, NVDA).strategy!.notionalUsd, 1425, '500 × 3 × 0.95 向下取整为 1425');
  // 第一笔占用约 1425/3=475 保证金（可用 500，余 25，按 3×95% 上限约 71）；同一刷新窗口开第二笔 GOLD 自动缩到 71：
  assert.equal(await h.open(reborn, GOLD, { notionalUsd: 500 }), null);
  assert.equal(h.position(reborn, GOLD).strategy!.notionalUsd, 71, '未刷新账户读数前扣减同窗口开仓占用的保证金');

  // 并发平仓一腿部分成交、另一腿 0 成交：触发 stalledLeg 5 秒退避（retryAt = now + RETRY_MS）。
  s.place.lighter.push(fill(0.5, 100.3));
  s.place.entropy.push(miss());
  await h.closeSignal(reborn, NVDA, 'revert');
  const stalled = h.position(reborn, NVDA);
  assert.equal(stalled.state, 'closing');
  assert.equal(stalled.retryAt, s.clock + RETRY_MS, '一腿停滞时进入 5s 重试退避');
  await h.step(reborn, RETRY_MS);
  assert.equal(reborn.active().find(p => p.symbol === NVDA.key), undefined, '5s 后续平完成');

  // minNetBps 拦截与 95% 缩量低于 minFloor 拒绝分支：
  await h.closeSignal(reborn, GOLD, 'revert');
  const netSig: LiveSignal = {
    direction: 'a_rich', notionalUsd: 200,
    check: { entryBps: 15, exitBps: 0, stopBps: 60, slippageBps: 1, minNetBps: 15 },
    strategy: { entrySpread: 16, entryBaseline: 0, entryRegime: 'all', aFeeBps: 2, bFeeBps: 2, estimated: false },
  };
  s.quotes.set('lighter:NVDA', { bid: 100.16, ask: 100.17 });
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.00 });
  assert.match(commit(reborn.prepare(NVDA, netSig, sample(NVDA.key, s.clock, 100.2, 100))) ?? '', /实时预期净利/);
  reborn.update({ exec: { maxLeverage: 1, autoSizeByBalance: true } }, () => true);
  s.available.lighter = 10.2;
  assert.match(await h.open(reborn, NVDA, { notionalUsd: 100 }) ?? '', /不足最小金额 10/);

  // 5. opening 在途与账户读数交错竞态 + 按开仓时倍率折算保证金（R3 第二轮 P1/P3 回归）：
  await h.closeSignal(reborn, NVDA, 'revert').catch(() => {});
  reborn.update({ limits: { perTradeUsd: 2000, maxOpen: 2, dailyLossUsd: 200, slippageBps: 30 }, exec: { maxLeverage: 1, autoSizeByBalance: false } }, () => true);
  s.available.lighter = 500;
  s.available.entropy = 500;
  s.available.rh = 500;
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  const openedAt = s.clock;
  s.place.lighter.push(lost('all'));
  assert.equal(await h.open(reborn, NVDA, { notionalUsd: 200 }), null);
  assert.equal(h.position(reborn, NVDA).state, 'opening');
  // 在 opening 尚未确认期间账户读数刷新（read.at = openedAt + 10ms），随后把倍率调到 5x：
  s.clock += 10;
  s.accountAt.lighter = s.clock;
  reborn.update({ exec: { maxLeverage: 5, autoSizeByBalance: false } }, () => true);
  // 第一笔仍在 opening 且按开仓时 1x 占 200（可用 500 剩 300，按 5x×95% 上限 1425 < 1500）：
  assert.match(await h.open(reborn, GOLD, { notionalUsd: 1500 }) ?? '', /按 5× 预留 5% 缓冲上限 1425\.00/);
  // 第一笔于 openedAt + 500ms 完成开仓并记入 confirmAt（> read.at），仍按 1x 占满 200，不复用可用余额：
  s.resolve.lighter.push(done(2, 100.25, 'WS/查单确认'));
  await h.run(reborn, RETRY_MS, RETRY_MS);
  const nvdaPos = h.position(reborn, NVDA);
  assert.equal(nvdaPos.state, 'open');
  const confirmAt = nvdaPos.orders!.find(o => o.venue === 'lighter')!.confirmAt;
  assert.match(await h.open(reborn, GOLD, { notionalUsd: 1500 }) ?? '', /按 5× 预留 5% 缓冲上限 1425\.00/);
  // 当后续账户读数晚于 confirmAt（confirmAt + 1ms）后不再重复扣减，1500 <= 500*5*0.95=2375 顺利开出：
  s.clock = confirmAt + 1;
  s.accountAt.lighter = s.clock;
  assert.equal(await h.open(reborn, GOLD, { notionalUsd: 1500, sample: { aBid100k: 200.55, aAsk100k: 200.65, bBid100k: 99.95, bAsk100k: 100.05 } }), null);
  h.check();
});

test('被挡下的统计落库节流：同一秒里被挡多次只落一次库，下一次推进时补齐；只读的拦截检查不计入统计', async t => {
  const h = harness(t), s = h.s, live = h.boot();
  h.enable(live, [NVDA]);
  s.accountAt.lighter = null;
  const save = h.store.saveLiveState;
  let writes = 0;
  t.mock.method(h.store, 'saveLiveState', (key: string, value: unknown, at: number) => { if (key === LIVE_SKIP_STATS_KEY) writes++; return save(key, value, at); });
  assert.match(live.blocker(NVDA, 100)?.reason ?? '', /账户读数不够新/);
  assert.deepEqual([live.view().skipStats.total, writes], [0, 0], '只读检查不计数、不落库');
  for (let index = 0; index < 20; index++) assert.match(commit(live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100))) ?? '', /账户读数不够新/);
  assert.deepEqual([live.view().skipStats.total, writes, h.store.state<LiveSkipStats>(LIVE_SKIP_STATS_KEY)?.total], [20, 1, 1], '第一次马上落库，同一秒里的后 19 次先记在内存');
  live.tick(); await live.idle();
  assert.deepEqual([writes, h.store.state<LiveSkipStats>(LIVE_SKIP_STATS_KEY)?.total], [2, 20], '下一次推进补齐');
  live.tick(); await live.idle();
  assert.equal(writes, 2, '没有新的就不再写');
  s.clock += 1_000;
  commit(live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100)));
  assert.deepEqual([writes, h.store.state<LiveSkipStats>(LIVE_SKIP_STATS_KEY)?.total], [3, 21], '隔了一秒的马上落库');
  s.accountAt.lighter = undefined;
  assert.equal(live.blocker(NVDA, 100), null);
  h.check();
});

test('只读的拦截检查分出要不要人处理；一次页面读数里各配对共用签名器检查与当日已实现，下单路径每次现读', async t => {
  const h = harness(t), s = h.s, live = h.boot();
  // 用户自己的设置：不用处理。
  assert.deepEqual(live.blocker(NVDA, 100), { reason: '实盘总开关未开', attention: false });
  h.enable(live, [GOLD]);
  assert.deepEqual(live.blocker(NVDA, 100), { reason: '这个配对没有开实盘', attention: false });
  h.enable(live, [NVDA, GOLD, SHARED]);
  assert.equal(live.blocker(NVDA, 100), null);
  // 不处理就一直开不了的。
  s.venueProblem = { lighter: 'Lighter 签名器文件不存在' };
  assert.deepEqual(live.blocker(NVDA, 100), { reason: 'Lighter 签名器文件不存在', attention: true });
  s.venueProblem = {};
  s.accountAt.lighter = null;
  assert.deepEqual(live.blocker(NVDA, 100), { reason: 'Lighter 账户读数不够新', attention: true });
  s.accountAt.lighter = undefined;
  s.keysProblem = '凭据文件读不懂';
  assert.deepEqual(live.blocker(NVDA, 100), { reason: '凭据文件读不懂', attention: true });
  s.keysProblem = null;
  // 已有持仓、腿被占用是策略本来就会等的。
  assert.equal(await h.open(live, NVDA), null);
  assert.deepEqual(live.blocker(NVDA, 100), { reason: '这个配对已有实盘持仓', attention: false });
  assert.deepEqual(live.blocker(SHARED, 100), { reason: '有一条腿已被别的实盘持仓占用', attention: false });

  // NVDA 是 Lighter + Entropy，GOLD 是 RH + Lighter：共用读数时三个场所各查一次、当日已实现读一次。
  const fresh = harness(t), other = fresh.boot();
  fresh.enable(other, [NVDA, GOLD]);
  let probes = 0;
  fresh.s.venueProblem = new Proxy({}, { get: () => { probes++; return undefined; } });
  const net = t.mock.method(fresh.store, 'liveNetSince');
  const memo = { venues: new Map() };
  assert.deepEqual([other.blocker(NVDA, 100, memo), other.blocker(GOLD, 100, memo), other.blocker(NVDA, 100, memo)], [null, null, null]);
  assert.deepEqual([probes, net.mock.callCount()], [3, 1]);
  probes = 0;
  assert.deepEqual([other.blocker(NVDA, 100), other.blocker(GOLD, 100)], [null, null]);
  assert.deepEqual([probes, net.mock.callCount()], [4, 3], '不传共用读数时每次现读');
  // 共用读数只在一次读数里有效：下一次读数重新查。
  fresh.s.venueProblem = { lighter: 'Lighter 签名器文件不存在' };
  assert.equal(other.blocker(NVDA, 100, memo), null, '同一次读数内沿用');
  assert.equal(other.blocker(NVDA, 100, { venues: new Map() })?.attention, true);
  // 同一份 memo 跨过 UTC 零点：当日已实现按新的一天重读，不沿用昨天。
  fresh.s.venueProblem = {};
  fresh.s.clock += 86_400_000;
  net.mock.mockImplementation((since: number) => since > T0 ? -100 : 0);
  assert.match(other.blocker(NVDA, 100, memo)?.reason ?? '', /当日已实现亏损达到上限/);
  assert.equal(net.mock.callCount(), 4);
  h.check(); fresh.check();
});

// ---- docs/dexspread.md 第 23 节：先发腿可选、第二腿经济边界与短时重试、回归平仓保利限价（默认执行参数） ----
/** 用默认执行参数（先发 Entropy 腿、第二腿等 3 秒、回归平仓保利）建状态机。 */
function modern(t: test.TestContext, limits: Partial<LiveLimits> = {}) {
  const h = harness(t);
  h.s.legacyExec = false;
  const live = h.boot();
  h.enable(live, [NVDA, GOLD], limits);
  return { h, live, s: h.s };
}
const sentRows = (s: { sent: Sent[] }, from = 0) => s.sent.slice(from).map(item => `${item.venue} ${item.side} ${item.qty} @ ${item.limit}${item.reduceOnly ? ' R' : ''}`);

test('第 23 节 先发腿：配对里有 Entropy 腿时先发它，另一条腿按它的实际成交量对冲；没有 Entropy 腿的配对仍先发 A；设成 a 与上一版相同', async t => {
  const { h, live, s } = modern(t, { maxOpen: 2 });
  assert.deepEqual([live.firstLeg(NVDA), live.firstLeg(GOLD), live.firstLeg(pairOf(leg('entropy', 'NVDA', 3), leg('lighter', 'NVDA', 7)))], ['b', 'a', 'a'], '只有 B 腿是 Entropy 时先发 B');
  s.place.entropy.push(fill(0.6, 100.01));
  s.place.lighter.push(fill(0.6, 100.29));
  await h.open(live, NVDA);
  // 第一腿 Entropy 用收紧的 2 基点（可成交卖价 100.02 上浮 100.040004 严格向上取整 100.05）；第二腿 Lighter 只发第一腿实际成交的 0.6，限价是买一 100.29 下浮 30 基点。
  assert.deepEqual(sentRows(s), ['entropy buy 1 @ 100.05', 'lighter sell 0.6 @ 99.98']);
  const opened = h.position(live);
  assert.deepEqual([opened.state, opened.first, opened.singleLeg, opened.a.qty, opened.b.qty, opened.plan.bQty, opened.hedge?.sends, opened.hedge?.limit], ['open', 'b', false, 0.6, 0.6, 1, 1, 99.98]);
  assert.deepEqual(opened.orders?.map(item => [item.role, item.leg, item.venue]), [['openA', 'b', 'entropy'], ['openB', 'a', 'lighter']], '角色按先后，leg 是实际的腿');
  assert.deepEqual([s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [-0.6, 0.6]);
  assert.ok(h.events().some(text => text.includes('（先发 B 腿）')));
  // 没有 Entropy 腿的配对（乘数 2）：仍先发 A，记录里不写 first。
  await h.open(live, GOLD);
  assert.deepEqual(h.orders(2), ['rh sell 0.5', 'lighter buy 1']);
  assert.equal('first' in h.position(live, GOLD), false);
  await h.closeSignal(live, NVDA, 'stop'); await h.closeSignal(live, GOLD, 'stop');
  // 第一腿（Entropy）没成交：放弃，不发 Lighter。
  s.place.entropy.push(miss());
  const before = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(before), h.trades(live)[0]!.closeReason, h.trades(live)[0]!.note], [['entropy buy 1'], 'not_filled', 'Entropy 第一腿没有成交，放弃']);
  // 设成 a：先发 A，持仓记录与上一版同形（没有 first、bQty）。
  live.update({ exec: { firstLeg: 'a' } }, () => true);
  const from = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['lighter sell 1', 'entropy buy 1']);
  assert.deepEqual(['first' in h.position(live), 'bQty' in h.position(live).plan], [false, false]);
  h.check();
});

test('第 23 节 第二腿没补齐：时限内按第一次定下的限价重试，补齐不算单腿；到时限才回补第一腿并记单腿，累计里算有成交', async t => {
  const { h, live, s } = modern(t);
  // 第一次没成交，500 毫秒后重试成交 0.4，再过 500 毫秒补上剩下的 0.6。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss(), fill(0.4, 100.2), fill(0.6, 100.1));
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(), h.position(live).state, h.position(live).step, s.wakes], [['entropy buy 1', 'lighter sell 1'], 'opening', 'settle', [500]]);
  await h.step(live, 499);
  assert.equal(s.sent.length, 2, '没到间隔不发');
  await h.step(live, 1);
  await h.step(live, 500);
  assert.deepEqual(sentRows(s, 1), ['lighter sell 1 @ 99.98', 'lighter sell 1 @ 99.98', 'lighter sell 0.6 @ 99.98'], '限价不再放宽，数量是没补齐的部分');
  const opened = h.position(live);
  assert.deepEqual([opened.state, opened.singleLeg, opened.a.qty, opened.b.qty, opened.hedge?.sends], ['open', false, 1, 1, 3]);
  assert.deepEqual(opened.orders?.map(item => item.role), ['openA', 'openB', 'openB', 'openB']);
  await h.closeSignal(live, NVDA, 'stop');

  // 一档在限价之外：只等不发；回到限价以内再发。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss());
  let from = s.sent.length;
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', { bid: 99.9, ask: 99.92 });
  await h.run(live, 1_000, 500);
  assert.deepEqual(h.orders(from), ['entropy buy 1', 'lighter sell 1'], '买一 99.90 低于限价 99.98：不发');
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await h.step(live, 500);
  assert.deepEqual([h.orders(from), h.position(live).state], [['entropy buy 1', 'lighter sell 1', 'lighter sell 1'], 'open']);
  await h.closeSignal(live, NVDA, 'stop');

  // 一直没成交：第 0、0.5、…、2.5 秒共发 6 笔，第 3 秒到时限，在 Entropy 上只减仓平掉第一腿。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss(), miss(), miss(), miss(), miss(), miss());
  from = s.sent.length;
  await h.open(live, NVDA);
  await h.run(live, 2_500, 500);
  assert.deepEqual([s.sent.length - from, h.position(live).state], [7, 'opening']);
  await h.step(live, 500);
  assert.deepEqual(sentRows(s, from + 6), ['lighter sell 1 @ 99.98', 'entropy sell 1 @ 98.99 R']);
  const single = h.trades(live)[0]!;
  assert.deepEqual([single.closeReason, single.singleLeg, single.a.qty, single.b.qty, single.b.exitQty, single.note, single.hedge?.over], ['single_leg', true, 0, 1, 1, 'Lighter 第二腿没有成交，第一腿已平掉', true]);
  assert.deepEqual([s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [0, 0], '交易所那边没有留下裸露的仓位');
  // A 腿开仓量是 0 的单腿也算有成交：累计、结果计数与重启后从库里读出的口径一致。
  const outcomes = live.view().outcomes!.total;
  assert.deepEqual([outcomes.traded, outcomes.singleLeg, live.view().totals.trades], [3, 1, 3]);
  const reborn = h.boot();
  assert.deepEqual([reborn.view().outcomes!.total.traded, reborn.view().outcomes!.total.singleLeg, reborn.view().totals.trades, h.store.liveTotals().trades], [3, 1, 3, 3]);
  near(reborn.view().totals.netUsd, live.view().totals.netUsd);
  h.check();
});

test('第 23 节 第二腿等待的提前结束：第一腿回补价不利超过阈值、发满 8 笔、没补齐的量不够最小金额、时限设 0，都立刻回补', async t => {
  const { h, live, s } = modern(t);
  // 等待中 Entropy 的买一从 99.99 掉到 99.80（19 基点，超过 10）：不等到 3 秒，下一次检查就回补。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss());
  await h.open(live, NVDA);
  assert.equal(h.position(live).hedge?.ref, 99.99);
  s.quotes.set('entropy:NVDA', { bid: 99.8, ask: 99.82 });
  await h.step(live, 500);
  assert.deepEqual([sentRows(s, 1), h.trades(live)[0]!.closeReason], [['lighter sell 1 @ 99.98', 'entropy sell 1 @ 98.8 R'], 'single_leg']);
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });

  // 时限放到 30 秒、间隔 200 毫秒：最多发 8 笔。这是连续第二次单腿，配对被暂停。
  live.update({ exec: { hedgeWaitSec: 30, hedgeRetryMs: 200 } }, () => true);
  s.place.entropy.push(fill(1, 100.01));
  for (let index = 0; index < 8; index++) s.place.lighter.push(miss());
  let from = s.sent.length;
  await h.open(live, NVDA);
  await h.run(live, 1_600, 200);
  assert.deepEqual(h.orders(from), ['entropy buy 1', ...Array<string>(8).fill('lighter sell 1'), 'entropy sell 1 R']);
  assert.match(live.view().paused[NVDA.key] ?? '', /连续两次单腿/);
  live.resume();

  // 第二腿只差 0.05（约 5 美元，低于最小金额 10）：不重试，直接回补多出的。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(fill(0.95, 100.29));
  from = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(from), h.position(live).state, h.position(live).singleLeg, h.position(live).b.exitQty], [['entropy buy 1', 'lighter sell 1', 'entropy sell 0.05 R'], 'open', true, 0.05]);
  await h.closeSignal(live, NVDA, 'stop');

  // 时限 0：与上一版相同，第二腿一次没成交就回补。
  live.update({ exec: { hedgeWaitSec: 0 } }, () => true);
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss());
  from = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual(h.orders(from), ['entropy buy 1', 'lighter sell 1', 'entropy sell 1 R']);
  h.check();
});

test('第 23 节 第二腿等待中的失败场景：没有报价先等、重试的单结果未知只查不重发、进程重启后过了时限直接回补', async t => {
  const { h, live, s } = modern(t);
  // 第一腿成交的同时 Lighter 的报价没了：时限内等，报价回来再发，不算单腿。
  s.place.entropy.push({ outcome: order => { s.quotes.set('lighter:NVDA', null); return done(order.qty, 100.01); } });
  await h.open(live, NVDA);
  assert.deepEqual([h.orders(), h.position(live).step, h.position(live).hedge?.sends], [['entropy buy 1'], 'b', 0]);
  await h.step(live, 500);
  assert.equal(s.sent.length, 1);
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await h.step(live, 500);
  assert.deepEqual([h.orders(), h.position(live).state, h.position(live).singleLeg], [['entropy buy 1', 'lighter sell 1'], 'open', false]);
  await h.closeSignal(live, NVDA, 'stop');

  // 重试的那一笔结果未知（交易所其实成交了）：不再发，进程重启后按自编号查到成交，开仓完成、不算单腿。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss(), lost('all'));
  let from = s.sent.length;
  await h.open(live, NVDA);
  await h.step(live, 500);
  assert.deepEqual([h.orders(from), h.position(live).pending?.purpose, h.position(live).pending?.leg], [['entropy buy 1', 'lighter sell 1', 'lighter sell 1'], 'hedge', 'a']);
  await h.run(live, 2_000, 500);
  assert.equal(s.sent.length - from, 3, '结果未知时不重试、不回补');
  const reborn = h.boot();
  s.resolve.lighter.push(done(1, 100.2));
  await h.step(reborn, RETRY_MS);
  assert.deepEqual([s.sent.length - from, h.position(reborn).state, h.position(reborn).singleLeg, h.position(reborn).a.qty, s.book.get('lighter:NVDA')], [3, 'open', false, 1, -1]);
  await h.closeSignal(reborn, NVDA, 'stop');

  // 等待中进程重启、回来已过时限：不再发第二腿，直接回补第一腿。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss());
  from = s.sent.length;
  await h.open(reborn, NVDA);
  const saved = h.store.liveActive()[0]!;
  assert.deepEqual([saved.step, saved.hedge?.since, saved.hedge?.sends, saved.hedge?.over], ['settle', s.clock, 1, undefined], '窗口的开始时刻在库里');
  const again = h.boot();
  await h.step(again, 10_000);
  assert.deepEqual([h.orders(from), h.trades(again)[0]!.closeReason, s.book.get('entropy:io:NVDA')], [['entropy buy 1', 'lighter sell 1', 'entropy sell 1 R'], 'single_leg', 0]);
  h.check();
});

test('第 23 节 第二腿限价：滑点边界与经济边界取较宽者，经济边界不超过第一次回补的滑点；第一腿成交价是估的时只用滑点边界', async t => {
  // 经济边界价：第一腿成交价、乘数、基线与留存基点 → 第二腿最差可成交价。
  near(hedgeBound('a_rich', 'a', 100.3, 1, 0, 5), 100.3 / 1.0005);
  near(hedgeBound('a_cheap', 'a', 100, 2, 10, 5), 100 / (2 * 1.0005));
  near(hedgeBound('a_rich', 'b', 100, 2, 10, 5), 100 * 2 * 1.0015);
  near(hedgeBound('a_cheap', 'b', 100, 1, 0, 5), 100 * 0.9995);
  assert.deepEqual([hedgeBound('a_rich', 'a', 0, 1, 0, 5), hedgeBound('a_cheap', 'a', 100, 1, -10_000, 5), hedgeBound('a_rich', 'b', 100, 0, 0, 5)], [null, null, null]);

  const { h, live, s } = modern(t, { slippageBps: 1 });
  // 滑点只给 1 基点（卖出限价 100.27）；Entropy 买在 100.01，Lighter 卖在 100.07 以上仍离基线 5 基点：限价放宽到 100.07。
  s.place.entropy.push(fill(1, 100.01));
  await h.open(live, NVDA);
  assert.deepEqual(sentRows(s, 1), ['lighter sell 1 @ 100.07']);
  await h.closeSignal(live, NVDA, 'stop');
  // 第一腿成交价是按限价估的（查单没给均价）：不拿它算经济边界。
  s.place.entropy.push(fill(1, null));
  let from = s.sent.length;
  await h.open(live, NVDA);
  assert.deepEqual([sentRows(s, from + 1), h.position(live).b.estimated], [['lighter sell 1 @ 100.27'], true]);
  await h.closeSignal(live, NVDA, 'stop');
  // 基线读数离谱（−500 基点）时经济边界算出 95.06：最多放宽到第一次回补的 100 基点（99.28），不会按它扫盘口。
  s.place.entropy.push(fill(1, 100.01));
  from = s.sent.length;
  const wild = sig('a_rich', 100);
  assert.equal(commit(live.prepare(NVDA, { ...wild, strategy: { ...wild.strategy, entryBaseline: -500 } }, sample(NVDA.key, s.clock, 100.3, 100))), null);
  await live.idle();
  assert.deepEqual(sentRows(s, from + 1), ['lighter sell 1 @ 99.28']);
  h.check();
});

test('第 23 节 先发 B 腿、乘数 2：第二腿数量按第一腿成交量除以乘数，没补齐的在第一腿上按乘数折回去平掉', async t => {
  const h = harness(t), s = h.s;
  s.legacyExec = false;
  const RATIO = pairOf(leg('lighter', 'XAU2', 21), leg('entropy', 'PAXG2', 22), 2);
  s.pairs.set(RATIO.key, RATIO);
  s.quotes.set('lighter:XAU2', { bid: 200.59, ask: 200.61 }); s.quotes.set('entropy:PAXG2', { bid: 99.99, ask: 100.01 });
  const live = h.boot();
  h.enable(live, [RATIO]);
  live.update({ exec: { hedgeWaitSec: 1 } }, () => true);
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(fill(0.3, 200.59), miss());
  await h.open(live, RATIO);
  await h.run(live, 1_000, 500);
  // B 买 1 → A 该卖 0.5，只卖出 0.3；B 多出 1 − 0.3 × 2 = 0.4，只减仓卖掉。
  assert.deepEqual(h.orders(), ['entropy buy 1', 'lighter sell 0.5', 'lighter sell 0.2', 'entropy sell 0.4 R']);
  const position = h.position(live, RATIO);
  assert.deepEqual([position.state, position.singleLeg, position.a.qty, position.b.qty, position.b.exitQty], ['open', true, 0.3, 1, 0.4]);
  assert.deepEqual([s.book.get('lighter:XAU2'), s.book.get('entropy:io:PAXG2')], [-0.3, 0.6]);
  await h.closeSignal(live, RATIO, 'stop');
  assert.deepEqual([h.orders(4), s.book.get('lighter:XAU2'), s.book.get('entropy:io:PAXG2')], [['lighter buy 0.3 R', 'entropy sell 0.6 R'], 0, 0]);
  h.check();
});

test('第 23 节 回归平仓保利限价：已亏损不发出、有利润按保利收紧（最紧 1 基点）、两次未成退回 open + 冷却不强平；止损与部分成交走原滑点', async t => {
  const { h, live, s } = modern(t);
  const open = async () => {
    s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
    s.place.entropy.push(fill(1, 100.01)); s.place.lighter.push(fill(1, 100.29));
    await h.open(live, NVDA);
    return s.sent.length;
  };
  // 1) 按此刻一档平仓已是亏损（room < 1）：revert 保持 open 不发倒亏平仓单；止损照常按宽滑点平掉。
  let from = await open();
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(sentRows(s, from), []);
  assert.equal(h.position(live, NVDA).state, 'open');
  await h.closeSignal(live, NVDA, 'stop');
  assert.deepEqual(sentRows(s, from), ['lighter buy 1 @ 100.82 R', 'entropy sell 1 @ 99.49 R']);
  // 2) Lighter 回落到 99.81：按一档平仓净赚约 0.32 美元，两腿各让 16 基点后仍不亏；前两次未成后退回 open 并冷却，不再按 100 基点强平。
  from = await open();
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  s.place.lighter.push(miss(), miss()); s.place.entropy.push(miss(), miss());
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(sentRows(s, from), ['lighter buy 1 @ 99.97 R', 'entropy sell 1 @ 99.82 R']);
  const worst = (100.29 - 99.97) + (99.82 - 100.01) - (100.29 + 99.97) * 2 / 10_000 - (100.01 + 99.82) * 5 / 10_000;
  assert.ok(worst > -0.01, `两腿都成交在限价上时净额 ${worst.toFixed(4)}，不亏（差一个价格步长以内）`);
  await h.step(live, RETRY_MS);
  assert.deepEqual(sentRows(s, from + 2), ['lighter buy 1 @ 99.97 R', 'entropy sell 1 @ 99.82 R'], '第二次仍按保利限价');
  assert.deepEqual([h.position(live, NVDA).state, h.position(live, NVDA).closeReason, h.position(live, NVDA).tries], ['open', null, 0], '两次未成后退回持有状态');
  await h.step(live, RETRY_MS);
  assert.equal(sentRows(s, from).length, 4, '退回后不再按 100 bps 倒亏强平');
  // 冷却期内 revert 拦住，期满后再触发正常平仓
  await h.closeSignal(live, NVDA, 'revert');
  assert.equal(sentRows(s, from).length, 4, '冷却期内拦截 revert');
  s.clock += REVERT_ABORT_COOLDOWN_MS;
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(sentRows(s, from + 4), ['lighter buy 1 @ 99.97 R', 'entropy sell 1 @ 99.82 R']);
  assert.equal(live.view().positions.length, 0);
  // 3) 正在 closing(revert) 等待重试期间触发 stop：立即升级并按宽滑点平仓
  from = await open();
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  s.place.lighter.push(miss()); s.place.entropy.push(miss());
  await h.closeSignal(live, NVDA, 'revert');
  assert.equal(h.position(live, NVDA).state, 'closing');
  await h.closeSignal(live, NVDA, 'stop');
  assert.deepEqual(sentRows(s, from + 2), ['lighter buy 1 @ 100.31 R', 'entropy sell 1 @ 99.49 R']);
  assert.equal(live.view().positions.length, 0);
  // 4) 保利限价下 Entropy 成交、Lighter 没成交：不等 5 秒，同一轮里按原来的 50 基点平 Lighter。
  from = await open();
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  s.place.lighter.push(miss());
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual([sentRows(s, from), s.sent.slice(from).every(item => item.at === s.clock), live.view().positions.length], [['lighter buy 1 @ 99.97 R', 'entropy sell 1 @ 99.82 R', 'lighter buy 1 @ 100.31 R'], true, 0]);
  // 5) 止损、超时、手动：不收紧。
  from = await open();
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  await h.closeSignal(live, NVDA, 'stop');
  assert.deepEqual(sentRows(s, from), ['lighter buy 1 @ 100.31 R', 'entropy sell 1 @ 99.49 R']);
  // 6) 设到下限 −100：关闭保护，亏损下 revert 也用原来的滑点。
  live.update({ exec: { revertMinNetBps: -100 } }, () => true);
  from = await open();
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  await h.closeSignal(live, NVDA, 'revert');
  assert.deepEqual(sentRows(s, from), ['lighter buy 1 @ 100.31 R', 'entropy sell 1 @ 99.49 R']);
  h.check();
});

test('第 23 节 执行参数：新增的落在 liveExecMore，liveExec 保持原来的 5 个字段；非法值整份拒绝；重启后都还在', t => {
  const h = harness(t);
  h.s.legacyExec = false;
  const live = h.boot();
  assert.deepEqual(live.exec(), DEFAULT_LIVE_EXEC);
  assert.deepEqual([DEFAULT_LIVE_EXEC.firstLeg, DEFAULT_LIVE_EXEC.hedgeWaitSec, DEFAULT_LIVE_EXEC.hedgeRetryMs, DEFAULT_LIVE_EXEC.hedgeAbortBps, DEFAULT_LIVE_EXEC.hedgeEdgeBps, DEFAULT_LIVE_EXEC.revertMinNetBps], ['entropy', 3, 500, 10, 5, 0]);
  for (const bad of [{ firstLeg: 'b' }, { firstLeg: 'lighter' }, { hedgeWaitSec: 31 }, { hedgeWaitSec: -1 }, { hedgeRetryMs: 199 }, { hedgeRetryMs: 500.5 }, { hedgeAbortBps: 0 }, { hedgeEdgeBps: 101 }, { revertMinNetBps: -101 }, { revertMinNetBps: '0' }, { unknown: 1 }]) {
    assert.deepEqual(liveError(() => live.update({ exec: bad }, () => true)), ['invalid_params', 400], JSON.stringify(bad));
  }
  assert.deepEqual([live.exec(), h.store.state(LIVE_EXEC_KEY), h.store.state(LIVE_EXEC_MORE_KEY)], [DEFAULT_LIVE_EXEC, null, null], '拒绝的不落库');
  live.update({ exec: { maxLeverage: 2, firstLeg: 'a', hedgeWaitSec: 1.5, revertMinNetBps: -20 } }, () => true);
  assert.deepEqual(h.store.state(LIVE_EXEC_KEY), { openLegASlippageBps: 2, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 2 }, '上一版读得懂的字段集合');
  assert.deepEqual(h.store.state(LIVE_EXEC_MORE_KEY), { firstLeg: 'a', hedgeWaitSec: 1.5, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: -20 });
  assert.ok(h.events().some(text => text.includes('先发 A 腿') && text.includes('第二腿等待 1.5 s')));
  const reborn = h.boot();
  assert.deepEqual(reborn.exec(), { ...DEFAULT_LIVE_EXEC, maxLeverage: 2, firstLeg: 'a', hedgeWaitSec: 1.5, revertMinNetBps: -20 });
  // 新键读不懂：只有这一组退回默认，原来的 5 个字段照用。
  h.store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'x' }, h.s.clock);
  assert.deepEqual(h.boot().exec(), { ...DEFAULT_LIVE_EXEC, maxLeverage: 2 });
  h.check();
});

test('第 23 节 先发 B 腿与等待窗口里的重启：第一腿结果未知时只查不重发，按原号核实后再发第二腿；窗口中途重启按库里的限价与笔数续做', async t => {
  const { h, live, s } = modern(t);
  // 第一腿（Entropy，B 腿）发出后没有应答，交易所其实成交了；进程随即重启。
  s.place.entropy.push(lost('all'));
  await h.open(live, NVDA);
  const waiting = h.store.liveActive()[0]!;
  assert.deepEqual([waiting.step, waiting.first, waiting.pending?.leg, waiting.pending?.purpose], ['b', 'b', 'b', 'open'], '步骤与在途的单同一次落库');
  const reborn = h.boot();
  await h.run(reborn, ORDER_EXPIRY_MS.entropy - RETRY_MS, RETRY_MS);
  assert.deepEqual([h.orders(), h.position(reborn).pending?.leg], [['entropy buy 1'], 'b'], '结果未知：过期前只查，不重发第一腿，也不发第二腿');
  assert.ok(h.resolvedCount() > 0);
  // 账户多出 1 不能推断成交，原号核清数量后才发第二腿，价格仍是估值。
  await h.step(reborn, RETRY_MS);
  assert.deepEqual(h.orders(), ['entropy buy 1']);
  s.resolve.entropy.push(done(1, null));
  await h.step(reborn, RETRY_MS);
  const opened = h.position(reborn);
  assert.deepEqual([sentRows(s), opened.state, opened.singleLeg, opened.a.qty, opened.b.qty, opened.b.estimated], [['entropy buy 1 @ 100.05', 'lighter sell 1 @ 99.98'], 'open', false, 1, 1, true]);
  assert.deepEqual([s.book.get('lighter:NVDA'), s.book.get('entropy:io:NVDA')], [-1, 1]);
  await h.closeSignal(reborn, NVDA, 'stop');

  // 第二腿第一笔没成交，进程在等待窗口里重启：回来还在时限内，按库里的限价 99.98 接着发，笔数接着数；一档变了也不重算限价。
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss(), fill(1, 100.1));
  const from = s.sent.length;
  await h.open(reborn, NVDA);
  const saved = h.store.liveActive()[0]!;
  assert.deepEqual([saved.step, saved.hedge?.sends, saved.hedge?.limit, saved.hedge?.over], ['settle', 1, 99.98, undefined]);
  s.quotes.set('lighter:NVDA', { bid: 100.19, ask: 100.21 });
  const again = h.boot();
  await h.step(again, 500);
  const resumed = h.position(again);
  assert.deepEqual([sentRows(s, from), resumed.state, resumed.singleLeg, resumed.hedge?.sends], [['entropy buy 1 @ 100.05', 'lighter sell 1 @ 99.98', 'lighter sell 1 @ 99.98'], 'open', false, 2]);
  h.check();
});

// ---- docs/dexspread.md 第 24 节：开仓刹车与新鲜度收紧（默认执行参数） ----
test('第 24 节 对冲腿静默期：刚变价不开仓，300 毫秒后放行；先发 B 腿时检查的是 A 腿', async t => {
  const { h, live, s } = modern(t);
  s.quoteChangedAt.set('lighter:NVDA', s.clock);
  assert.match(await h.open(live, NVDA) ?? '', /对冲腿 Lighter 一档刚变价.*300 毫秒/);
  assert.equal(s.sent.length, 0);
  await h.step(live, 299);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  await h.step(live, 1);
  assert.equal(await h.open(live, NVDA), null);
  assert.deepEqual(h.orders(), ['entropy buy 1', 'lighter sell 1']);
  h.check();
});

test('第 25 节 静默期满复判：只因对冲腿静默被挡时按剩余毫秒请引擎复判，放行、关闭静默与第一腿发出前的复查都不请', async t => {
  const { h, live, s } = modern(t);
  s.quoteChangedAt.set('lighter:NVDA', s.clock);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  assert.deepEqual(s.rechecks, [{ symbol: NVDA.key, delayMs: 300 }], '刚变价：剩余整段静默期');
  await h.step(live, 299);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  assert.deepEqual(s.rechecks.at(-1), { symbol: NVDA.key, delayMs: 1 }, '剩余 1 毫秒');
  // 变价时刻比本机时钟还新（时钟回拨）：延迟不超过静默期本身。
  s.quoteChangedAt.set('lighter:NVDA', s.clock + 10_000);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  assert.deepEqual(s.rechecks.at(-1), { symbol: NVDA.key, delayMs: 300 });
  // 回调抛错：这次仍然不开仓，只记日志。
  s.recheckFails = true;
  s.quoteChangedAt.set('lighter:NVDA', s.clock);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  assert.equal(s.sent.length, 0);
  assert.ok(s.logs.some(line => line.includes('静默期满复判没有排上')));
  s.recheckFails = false;
  // 静默期满：不再请求复判，照常开仓。
  const before = s.rechecks.length;
  s.quoteChangedAt.set('lighter:NVDA', s.clock - 300);
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(s.rechecks.length, before);
  assert.deepEqual(h.orders(), ['entropy buy 1', 'lighter sell 1']);
  // 提交前复核那一刻对冲腿才变价：同样不开仓并请求复判。
  const gap = modern(t);
  const pending = gap.live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, gap.s.clock, 100.3, 100));
  assert.equal(typeof pending, 'function', '预演时对冲腿是稳定的');
  gap.s.quoteChangedAt.set('lighter:NVDA', gap.s.clock);
  commit(pending);
  await gap.live.idle();
  assert.deepEqual([gap.s.sent.length, gap.live.view().positions.length, gap.h.trades(gap.live).length], [0, 0, 0], '没有落开仓记录');
  assert.deepEqual(gap.s.rechecks, [{ symbol: NVDA.key, delayMs: 300 }]);
  assert.match(gap.live.view().lastSkip?.reason ?? '', /静默/);
  gap.h.check();

  // 复判时信号已消失：计入当日被挡统计。
  live.recheckMissed(NVDA.key);
  assert.equal(live.view().skipStats.byReason[QUIET_RECHECK_GONE], 1);
  assert.deepEqual(live.view().lastSkip?.reason, QUIET_RECHECK_GONE);
  h.check();

  // 关闭静默：对冲腿刚变价也直接开，不请求复判。
  const off = modern(t);
  off.live.update({ exec: { hedgeQuietMs: 0 } }, () => true);
  off.s.quoteChangedAt.set('lighter:NVDA', off.s.clock);
  assert.equal(await off.h.open(off.live, NVDA), null);
  assert.deepEqual(off.s.rechecks, []);
  off.h.check();

  // 第一腿发出前的复查（意图已落库）被静默挡下：按 not_filled 结束，不请求复判。
  const late = harness(t);
  late.s.legacyExec = false;
  late.enable(late.boot(), [NVDA]);
  late.store.saveLive(intent(late.s.clock));
  late.s.quoteChangedAt.set('entropy:NVDA', late.s.clock);
  const reborn = late.boot();
  reborn.tick(); await reborn.idle();
  assert.equal(late.s.sent.length, 0);
  assert.match(late.trades(reborn)[0]!.note, /对冲腿 Entropy 一档刚变价/);
  assert.deepEqual(late.s.rechecks, []);
  late.check();
});

test('第 24 节 开仓报价年龄与信号延迟：超过上限不发，边界值放行；平仓不受这些开仓限制', async t => {
  const stale = modern(t);
  stale.s.quoteAt.set('lighter:NVDA', stale.s.clock - 15_001);
  assert.match(await stale.h.open(stale.live, NVDA) ?? '', /一档已 \d+ 秒没有确认.*15 秒/);
  assert.equal(stale.s.sent.length, 0);
  stale.s.quoteAt.set('lighter:NVDA', stale.s.clock - 15_000);
  assert.equal(await stale.h.open(stale.live, NVDA), null, '正好 15 秒仍可用');
  // 已有持仓要平仓时，即使报价年龄与变价静默会拦住开仓，也只减仓单照常发出。
  stale.s.quoteAt.set('lighter:NVDA', stale.s.clock - 60_000);
  stale.s.quoteAt.set('entropy:NVDA', stale.s.clock - 60_000);
  stale.s.quoteChangedAt.set('lighter:NVDA', stale.s.clock);
  await stale.h.closeSignal(stale.live, NVDA, 'manual');
  assert.deepEqual(stale.h.trades(stale.live).map(item => item.state), ['closed']);
  assert.deepEqual(stale.h.orders(2), ['lighter buy 1 R', 'entropy sell 1 R']);
  stale.h.check();

  const late = modern(t);
  const signal = { ...sig('a_rich', 100), signalAt: late.s.clock - 2_001 };
  assert.match(commit(late.live.prepare(NVDA, signal, sample(NVDA.key, late.s.clock, 100.3, 100))) ?? '', /信号到下单已 2001 毫秒/);
  assert.equal(late.s.sent.length, 0);
  assert.equal(commit(late.live.prepare(NVDA, { ...signal, signalAt: late.s.clock - 2_000 }, sample(NVDA.key, late.s.clock, 100.3, 100))), null, '正好 2 秒仍可提交');
  await late.live.idle();
  assert.equal(late.s.sent.length, 2);
  late.h.check();
});

test('第 24 节 波幅暂停：60 秒中间价波幅超限自动暂停，到期自动恢复，历史走出窗口后可再开', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { volatilityPauseBps: 10, volatilityPauseSec: 1 } }, () => true);
  live.notePair(NVDA.key);
  await h.step(live, 1_000);
  s.quotes.set('lighter:NVDA', { bid: 101.29, ask: 101.31 });
  live.notePair(NVDA.key);
  assert.match(await h.open(live, NVDA) ?? '', /开仓自动暂停：Lighter 60 秒一档中间价波幅/);
  const until = live.view().brakes?.[NVDA.key]?.until;
  assert.equal(until, s.clock + 1_000);
  assert.equal(s.sent.length, 0);
  await h.step(live, 500);
  assert.match(await h.open(live, NVDA) ?? '', /1 秒后恢复/);
  await h.step(live, 500);
  assert.deepEqual(live.view().brakes, {}, '到期读取即恢复，不需要人工按钮');
  await h.step(live, 59_000);
  live.notePair(NVDA.key);
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(s.sent.length, 2);
  h.check();
});

test('第 24 节 漏单暂停：发单前被拦不计数，第一腿两次未成交自动暂停，到期后重新开仓', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { missPauseCount: 2, missPauseSec: 1 } }, () => true);
  s.quoteChangedAt.set('lighter:NVDA', s.clock);
  assert.match(await h.open(live, NVDA) ?? '', /静默/);
  s.quoteChangedAt.set('lighter:NVDA', s.clock - 1_000);
  s.place.entropy.push(miss(), miss());
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(live.view().brakes?.[NVDA.key], undefined, '一次漏单加一次未发出还不到两次');
  assert.equal(await h.open(live, NVDA), null);
  assert.match(live.view().brakes?.[NVDA.key]?.reason ?? '', /第一腿 2 次发出但未成交/);
  assert.match(await h.open(live, NVDA) ?? '', /自动暂停/);
  assert.equal(s.sent.length, 2, '暂停期间没有再发单');
  await h.step(live, 1_000);
  assert.deepEqual(live.view().brakes, {});
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(s.sent.length, 4);
  h.check();
});

test('第 24 节 可选动量过滤：第一腿买看卖一上涨，至少两个相隔 200 毫秒的点；历史不足或回落后放行', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { momentumBlockBps: 1, volatilityPauseBps: 0 } }, () => true);
  live.notePair(NVDA.key);
  await h.step(live, 500);
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.03 });
  live.notePair(NVDA.key);
  assert.match(await h.open(live, NVDA) ?? '', /第一腿 Entropy 2 秒不利动量 .*达到 1 基点/);
  assert.equal(s.sent.length, 0);
  await h.step(live, 500);
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  live.notePair(NVDA.key);
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(s.sent.length, 2);

  const short = modern(t);
  short.live.update({ exec: { momentumBlockBps: 1, volatilityPauseBps: 0 } }, () => true);
  short.live.notePair(NVDA.key);
  await short.h.step(short.live, 100);
  short.s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.03 });
  short.live.notePair(NVDA.key);
  assert.equal(await short.h.open(short.live, NVDA), null, '报价点相隔不到 200 毫秒时不判断');
  h.check(); short.h.check();
});

test('第 24 节 执行参数：刹车独立落在 liveExecBrakes，前两个键字段集合不变；非法值拒绝，损坏只重置这一组', t => {
  const h = harness(t);
  h.s.legacyExec = false;
  const live = h.boot();
  for (const bad of [{ hedgeQuietMs: -1 }, { hedgeQuietMs: 0.5 }, { openQuoteMaxAgeMs: 60_001 }, { openSignalMaxLagMs: 15_001 }, { volatilityPauseBps: 1001 }, { volatilityPauseSec: 0 }, { missPauseCount: 1.5 }, { missPauseCount: 21 }, { missPauseSec: 0 }, { momentumBlockBps: 101 }]) {
    assert.deepEqual(liveError(() => live.update({ exec: bad }, () => true)), ['invalid_params', 400], JSON.stringify(bad));
  }
  const exec = { hedgeQuietMs: 0, openQuoteMaxAgeMs: 8_000, openSignalMaxLagMs: 1_000, volatilityPauseBps: 50, volatilityPauseSec: 60, missPauseCount: 2, missPauseSec: 120, momentumBlockBps: 1 };
  live.update({ exec }, () => true);
  assert.deepEqual(h.store.state(LIVE_EXEC_KEY), { openLegASlippageBps: 2, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1 });
  assert.deepEqual(h.store.state(LIVE_EXEC_MORE_KEY), { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 });
  assert.deepEqual(h.store.state(LIVE_EXEC_BRAKES_KEY), exec);
  assert.deepEqual(h.boot().exec(), { ...DEFAULT_LIVE_EXEC, ...exec });
  h.store.setState(LIVE_EXEC_BRAKES_KEY, { missPauseCount: -2 }, h.s.clock);
  assert.deepEqual(h.boot().exec(), DEFAULT_LIVE_EXEC, '只有刹车这组损坏时退回默认');
  h.check();
});
test('第 31 节 止损持续确认：独立落在 liveExecStop，其余三个键字段集合不变；非法值拒绝，损坏只重置这一组', t => {
  const h = harness(t);
  h.s.legacyExec = false;
  const live = h.boot();
  assert.equal(DEFAULT_LIVE_EXEC.stopConfirmMs, 1_000);
  for (const bad of [{ stopConfirmMs: -1 }, { stopConfirmMs: 5_001 }, { stopConfirmMs: 0.5 }, { stopConfirmMs: '1000' }]) {
    assert.deepEqual(liveError(() => live.update({ exec: bad }, () => true)), ['invalid_params', 400], JSON.stringify(bad));
  }
  live.update({ exec: { stopConfirmMs: 0, hedgeQuietMs: 100 } }, () => true);
  assert.deepEqual(h.store.state(LIVE_EXEC_STOP_KEY), { stopConfirmMs: 0 });
  assert.equal('stopConfirmMs' in (h.store.state<Record<string, unknown>>(LIVE_EXEC_BRAKES_KEY) ?? {}), false, '刹车键不夹带新字段，回滚到 v0.132 仍读得懂');
  assert.deepEqual(h.store.state(LIVE_EXEC_BRAKES_KEY), { ...Object.fromEntries(['hedgeQuietMs', 'openQuoteMaxAgeMs', 'openSignalMaxLagMs', 'volatilityPauseBps', 'volatilityPauseSec', 'missPauseCount', 'missPauseSec', 'momentumBlockBps'].map(key => [key, DEFAULT_LIVE_EXEC[key as keyof typeof DEFAULT_LIVE_EXEC]])), hedgeQuietMs: 100 });
  assert.deepEqual(h.boot().exec(), { ...DEFAULT_LIVE_EXEC, stopConfirmMs: 0, hedgeQuietMs: 100 });
  h.store.setState(LIVE_EXEC_STOP_KEY, { stopConfirmMs: 99_999 }, h.s.clock);
  assert.deepEqual(h.boot().exec(), { ...DEFAULT_LIVE_EXEC, hedgeQuietMs: 100 }, '只有止损确认这组损坏时这组退回默认');
  h.check();
});
test('第 23 节 等待中意图落不了库与参考价缺失：重试与回补的意图都落不了库时一分钟告警、十分钟转人工；第一腿当时没有报价时参考价后补，不利放弃照样生效', async t => {
  const { h, live, s } = modern(t);
  const original = h.store.saveLive.bind(h.store);
  let broken = false;
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = position => { if (broken && position.pending) throw new Error('disk full'); original(position); };
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(miss());
  await h.open(live, NVDA);
  broken = true;
  // 重试那一笔的意图落不了库：不发，笔数与限价退回去。
  await h.step(live, 500);
  assert.deepEqual([h.orders(), h.position(live).step, h.position(live).hedge?.sends, h.position(live).hedge?.limit, h.position(live).pending], [['entropy buy 1', 'lighter sell 1'], 'settle', 1, 99.98, null]);
  // 过了时限去回补，回补的意图同样落不了库：不发单，从第一次失败起一分钟告警、十分钟转人工。
  await h.run(live, 55_000, 5_000);
  assert.deepEqual([h.alerts(), s.sent.length, h.position(live).hedge?.over], [[], 2, true], '一分钟内只重试');
  // 计时从重试那一笔失败算起，改去回补不重新计：正好满一分钟、满十分钟时触发。
  await h.step(live, 5_000);
  assert.deepEqual(h.alerts().map(item => item.key.split(':')[0]), ['hedgefail']);
  assert.match(h.alerts()[0]!.text, /回补单 \d+ 秒仍没有发出/);
  await h.run(live, 535_000, 5_000);
  assert.deepEqual([h.position(live).state, live.view().halt], ['opening', null], '差 5 秒到十分钟');
  await h.step(live, 5_000);
  assert.deepEqual([...new Set(h.alerts().map(item => item.key.split(':')[0]))].sort(), ['halt', 'hedgefail', 'stuck']);
  assert.deepEqual([live.view().positions[0]!.state, s.sent.length, s.book.get('entropy:io:NVDA')], ['stuck', 2, 1], '转人工：第一腿还在交易所，没有再发单');
  assert.match(live.view().positions[0]!.note, /回补单一直没有发出/);
  (h.store as { saveLive: (position: LivePosition) => void }).saveLive = original;
  h.check();

  // 第一腿成交的那一刻它自己的报价没了：参考价等报价回来再记，之后不利超过 10 基点照样提前回补。
  const second = modern(t);
  second.s.place.entropy.push({ outcome: order => { second.s.quotes.set('entropy:NVDA', null); return done(order.qty, 100.01); } });
  second.s.place.lighter.push(miss(), miss());
  await second.h.open(second.live, NVDA);
  assert.deepEqual([second.h.orders(), second.h.position(second.live).hedge?.ref], [['entropy buy 1', 'lighter sell 1'], undefined]);
  second.s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  await second.h.step(second.live, 500);
  assert.deepEqual([second.s.sent.length, second.h.position(second.live).hedge?.ref], [3, 99.99]);
  second.s.quotes.set('entropy:NVDA', { bid: 99.8, ask: 99.82 });
  await second.h.step(second.live, 500);
  assert.deepEqual([sentRows(second.s, 3), second.h.trades(second.live)[0]!.closeReason], [['entropy sell 1 @ 98.8 R'], 'single_leg']);
  second.h.check();
});

test('第 24 节 提交前报价年龄与意图恢复：提交时变旧不落开仓记录，2001 毫秒后恢复仍按原 15 秒意图窗口', async t => {
  const { h, live, s } = modern(t);
  const prepared = live.prepare(NVDA, sig('a_rich', 100), sample(NVDA.key, s.clock, 100.3, 100));
  assert.equal(typeof prepared, 'function');
  s.quoteAt.set('lighter:NVDA', s.clock - 15_001);
  assert.equal(commit(prepared), null);
  assert.match(live.view().lastSkip?.reason ?? '', /一档已 \d+ 秒没有确认/);
  assert.deepEqual([live.active().length, h.trades(live).length, s.sent.length], [0, 0, 0], '提交前挡下，不留 not_filled 与冷却记录');
  s.quoteAt.delete('lighter:NVDA');
  h.store.saveLive({ ...intent(T0), id: 'l-open-lag-recovery' });
  s.clock += 2_001;
  const again = h.boot();
  again.tick();
  await again.idle();
  assert.deepEqual([h.position(again).state, s.sent.length], ['open', 2], '2001 毫秒不另缩短原 15 秒意图有效期');
  h.check();
});

test('第 24 节 第一腿卖出动量：买一下跌达到阈值时不开仓', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { momentumBlockBps: 1, volatilityPauseBps: 0 } }, () => true);
  live.notePair(NVDA.key);
  await h.step(live, 500);
  s.quotes.set('entropy:NVDA', { bid: 99.98, ask: 100.02 });
  live.notePair(NVDA.key);
  assert.match(await h.open(live, NVDA, { direction: 'a_cheap' }) ?? '', /第一腿 Entropy 2 秒不利动量/);
  assert.equal(s.sent.length, 0);
  h.check();
});

test('第 24 节 短历史只跟踪勾选配对：波幅与动量都关闭或未勾选时不读报价', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { volatilityPauseBps: 0, momentumBlockBps: 0 } }, () => true);
  const before = s.quoteReads;
  live.notePair(NVDA.key);
  assert.equal(s.quoteReads, before);
  live.update({ exec: { volatilityPauseBps: 100 } }, () => true);
  live.notePair(SHARED.key);
  assert.equal(s.quoteReads, before, '未勾选的目录配对不留历史');
  live.notePair(NVDA.key);
  assert.equal(s.quoteReads, before + 2);
  live.update({ pairs: [GOLD.key] }, () => true);
  live.notePair(NVDA.key);
  assert.equal(s.quoteReads, before + 2, '取消勾选后不再跟踪，旧历史随设置清理');
  live.update({ exec: { volatilityPauseBps: 0, momentumBlockBps: 0 } }, () => true);
  live.notePair(GOLD.key);
  assert.equal(s.quoteReads, before + 2);
  h.check();
});

test('第 24 节 历史失效：取消勾选再恢复、关闭再开启都不复用旧波幅；取消勾选也清空漏单计数', async t => {
  const seed = (live: LiveTrader, s: ReturnType<typeof modern>['s']) => {
    live.notePair(NVDA.key);
    s.clock += 1_000;
    s.quotes.set('lighter:NVDA', { bid: 101.29, ask: 101.31 });
    live.notePair(NVDA.key);
  };
  const restore = (s: ReturnType<typeof modern>['s']) => s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  const first = modern(t);
  first.live.update({ exec: { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 10, missPauseCount: 0, momentumBlockBps: 0 } }, () => true);
  seed(first.live, first.s);
  first.live.update({ pairs: [GOLD.key] }, () => true);
  first.live.update({ pairs: [NVDA.key] }, () => true);
  restore(first.s);
  assert.equal(await first.h.open(first.live, NVDA), null, '重新勾选后只有当前点，旧高低点已清除');
  assert.equal(first.live.view().brakes?.[NVDA.key], undefined);
  first.h.check();

  const second = modern(t);
  second.live.update({ exec: { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 10, missPauseCount: 0, momentumBlockBps: 0 } }, () => true);
  seed(second.live, second.s);
  second.live.update({ exec: { volatilityPauseBps: 0, momentumBlockBps: 0 } }, () => true);
  second.live.update({ exec: { volatilityPauseBps: 10 } }, () => true);
  restore(second.s);
  assert.equal(await second.h.open(second.live, NVDA), null, '关闭功能时清空，重新开启不从旧历史暂停');
  second.h.check();

  const third = modern(t);
  third.live.update({ exec: { volatilityPauseBps: 0, momentumBlockBps: 0, missPauseCount: 2, missPauseSec: 300 } }, () => true);
  third.s.place.entropy.push(miss(), miss());
  assert.equal(await third.h.open(third.live, NVDA), null);
  third.live.update({ pairs: [GOLD.key] }, () => true);
  third.live.update({ pairs: [NVDA.key] }, () => true);
  assert.equal(await third.h.open(third.live, NVDA), null);
  assert.equal(third.live.view().brakes?.[NVDA.key], undefined, '第二次漏单重新从一次计，不沿用取消勾选前计数');
  third.h.check();
});

test('终态写入和 COMMIT 失败：持仓继续占用，重试或重启只结算一次', async t => {
  for (const reason of ['manual', 'not_filled', 'dismissed', 'single_leg'] as const) {
    for (const fault of ['write', 'commit'] as const) {
      for (const restart of [false, true]) await t.test(`${reason} / ${fault} / ${restart ? '重启' : '原进程'}`, async t => {
        const h = harness(t), s = h.s;
        let live = h.boot();
        h.enable(live, [NVDA, SHARED, GOLD]);
        if (reason === 'manual' || reason === 'dismissed') await h.open(live, NVDA);
        if (reason === 'dismissed') {
          s.place.lighter.push(lost()); s.place.entropy.push(lost());
          await h.closeSignal(live, NVDA);
          s.readFails = true;
          await h.step(live, UNKNOWN_STUCK_MS);
          assert.equal(h.position(live).state, 'stuck');
        }
        const unknownIds = s.sent.slice(-2).map(order => order.clientId);
        const sql = (statement: string) => {
          const raw = new DatabaseSync(h.store.file);
          try { raw.exec(statement); } finally { raw.close(); }
        };
        sql(`CREATE TABLE finish_parent (id INTEGER PRIMARY KEY);
          CREATE TABLE finish_fault (id INTEGER REFERENCES finish_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_finish BEFORE INSERT ON live_positions WHEN NEW.state = 'closed'
          BEGIN ${fault === 'write' ? "SELECT RAISE(ABORT, 'finish write failed')" : 'INSERT INTO finish_fault VALUES (1)'}; END;`);
        const closedAt = s.clock;
        if (reason === 'manual') {
          await h.closeSignal(live, NVDA, reason);
        } else if (reason === 'dismissed') {
          assert.throws(() => live.dismiss({ id: h.position(live).id, confirm: 'DISMISS' }));
        } else {
          if (reason === 'not_filled') s.place.lighter.push(miss());
          else s.place.entropy.push(miss());
          await h.open(live, NVDA);
        }
        const pending = h.position(live), orderCount = s.sent.length;
        assert.notEqual(pending.state, 'closed');
        assert.match(pending.note, /等待保存结算/);
        assert.equal(h.store.liveActive()[0]?.finishPending?.reason, reason);
        assert.equal(live.venueInUse('lighter'), true);
        if (reason !== 'dismissed') {
          assert.match(live.blocker(NVDA, 100)!.reason, /已有实盘持仓/);
          assert.match(live.blocker(SHARED, 100)!.reason, /腿.*占用/);
          assert.match(live.blocker(GOLD, 100)!.reason, /上限/);
        } else {
          assert.deepEqual([pending.pending?.clientId, pending.pendingB?.clientId], unknownIds);
        }
        await h.step(live, RETRY_MS);
        assert.equal(h.trades(live).length, 0);
        assert.equal(live.view().totals.trades, 0);
        const waiting = live.view().dailyLoss;
        assert.deepEqual([waiting.netUsd, waiting.complete], [null, false], '已平仓但结算没落库时当日净额不完整');
        assert.match(waiting.note!, /1 笔已平仓记录没有写入数据库/);
        assert.equal(h.store.state('cooldown2'), null);
        assert.equal(h.store.state<{ singles: Record<string, number> }>(LIVE_RUNTIME_KEY)?.singles[NVDA.key], undefined);
        assert.equal(live.alerts().filter(item => item.key === `finish:${pending.id}`).length, 1);
        if (restart) live = h.boot();
        s.keys = {}; s.catalog = false;
        sql('DROP TRIGGER reject_finish');
        await h.step(live, RETRY_MS);
        await h.step(live, RETRY_MS);
        const cold = h.boot();
        for (const trader of [live, cold]) {
          assert.equal(trader.active().length, 0);
          assert.equal(h.trades(trader).length, 1);
          const trade = h.trades(trader)[0]!;
          assert.deepEqual([trade.state, trade.closeReason, trade.closedAt, trade.finishPending], ['closed', reason, closedAt, undefined]);
          if (reason === 'dismissed') assert.deepEqual(trade.dismissedOrders?.map(order => order.clientId), unknownIds);
          assert.equal(trader.view().totals.trades, reason === 'not_filled' ? 0 : 1);
          assert.equal(trader.view().totals.netUsd, trade.netUsd);
          assert.deepEqual([trader.view().dailyLoss.netUsd, trader.view().dailyLoss.complete], [trade.netUsd, true]);
        }
        assert.equal(h.store.state<Record<string, number>>('cooldown2')?.[NVDA.key], closedAt + (reason === 'not_filled' ? DEFAULT_LIVE_EXEC.notFilledCooldownSec * 1_000 : 60_000));
        assert.equal(h.store.state<{ singles: Record<string, number> }>(LIVE_RUNTIME_KEY)?.singles[NVDA.key], reason === 'single_leg' ? 1 : undefined);
        assert.equal(h.events().filter(text => /实盘平仓（|实盘未开成：/.test(text)).length, 1);
        await h.step(cold, RETRY_MS);
        assert.equal(s.sent.length, orderCount);
        h.check();
      });
    }
  }
});

for (const restart of [false, true]) test(`人工结束等待两腿在途核对完毕，保留迟到成交和未知单编号（${restart ? '核对期间重启' : '原进程'}）`, async t => {
  const h = harness(t), s = h.s;
  let live = h.boot();
  h.enable(live, [NVDA, GOLD], { maxOpen: 2 });
  await h.open(live, NVDA);
  s.place.lighter.push(lost()); s.place.entropy.push(lost('all'));
  await h.closeSignal(live, NVDA);
  s.clock += UNKNOWN_STUCK_MS;
  s.readFails = true;
  let release!: () => void;
  s.resolveGate.entropy = new Promise(resolve => { release = resolve; });
  s.resolve.entropy.push(done(1, 100));
  live.tick();
  await waitUntil(() => s.reads.includes('lighter'));
  assert.equal(h.store.liveActive()[0]!.state, 'closing', '另一侧仍在查单时不能持久转人工');
  assert.match(h.store.state<{ halt: string }>(LIVE_RUNTIME_KEY)!.halt, /结果一直定不下来/);
  assert.deepEqual(liveError(() => live.resume()), ['busy', 409]);
  assert.match(live.blocker(GOLD, 100)!.reason, /实盘已停止/);
  assert.deepEqual(liveError(() => live.dismiss({ id: h.position(live).id, confirm: 'DISMISS' })), ['busy', 409]);
  assert.equal(h.trades(live).length, 0);
  if (restart) {
    // 原进程退出前的响应不再送达。新进程按原有编号重查两侧。
    delete s.resolveGate.entropy;
    live = h.boot();
    live.tick();
  } else release();
  await live.idle();
  assert.equal(h.store.liveActive()[0]!.state, 'stuck');
  live.dismiss({ id: h.position(live).id, confirm: 'DISMISS' });
  const trade = h.trades(h.boot())[0]!;
  assert.equal(trade.b.exitQty, 1);
  assert.deepEqual(trade.dismissedOrders?.map(order => order.clientId), [s.sent[2]!.clientId]);
  assert.equal(s.sent.length, 4);
  h.check();
});

test('人工确认首次写入也失败时保留待收尾，重启只承接已持久接受的确认', async t => {
  for (const restart of [false, true]) {
    const h = harness(t);
    h.store.saveLive({ ...intent(h.s.clock), state: 'stuck', note: '订单结果未知' });
    let live = h.boot();
    const id = h.position(live).id, save = h.store.saveLive;
    const deny = t.mock.method(h.store, 'saveLive', (row: LivePosition) => {
      if (row.finishPending) throw new Error('模拟存储暂时不可写');
      save(row);
    });
    const confirmation = { id, confirm: 'DISMISS' };
    assert.deepEqual(liveError(() => live.dismiss(confirmation)), ['storage_unavailable', 503]);
    assert.equal(h.store.liveActive()[0]!.finishPending, undefined);
    assert.equal(h.position(live).finishPending?.reason, 'dismissed');
    deny.mock.restore();
    if (restart) {
      live = h.boot();
      await h.step(live, RETRY_MS);
      assert.equal(h.position(live).state, 'stuck');
      assert.equal(h.trades(live).length, 0);
      live.dismiss(confirmation);
    } else await h.step(live, RETRY_MS);
    assert.equal(h.trades(live)[0]!.closeReason, 'dismissed');
    assert.equal(h.s.sent.length, 0);
  }
});

test('已成交亏损等待结算时独立配对也不开仓，结算后按已提交的日亏继续拦截', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 3, dailyLossUsd: 10 });
  await h.open(live, NVDA);
  const prepared = live.prepare(GOLD, sig('a_rich', 100), sample(GOLD.key, s.clock, 200.6, 100, 2));
  assert.equal(typeof prepared, 'function');
  s.quotes.set('lighter:NVDA', { bid: 130, ask: 130.02 });
  s.place.lighter.push(fill(1, 130));
  const event = h.store.event;
  const fail = t.mock.method(h.store, 'event', (...args: Parameters<typeof event>) => {
    if (args[3].startsWith('实盘平仓')) throw new Error('模拟短暂写入故障');
    event(...args);
  });
  const closing = h.closeSignal(live, NVDA, 'manual');
  const queued = live.prepare(GOLD, sig('a_rich', 100), sample(GOLD.key, s.clock, 200.6, 100, 2));
  assert.equal(typeof queued, 'function');
  if (typeof queued === 'function') queued();
  assert.ok(h.store.liveActive().some(row => row.symbol === GOLD.key && row.step === 'a'));
  await closing;
  assert.match(h.trades(live).find(row => row.symbol === GOLD.key)!.note, /等待保存结算/);
  assert.equal(h.store.liveNetSince(T0), 0);
  assert.equal(h.position(live).finishPending?.reason, 'manual');
  fail.mock.restore();
  assert.match(live.blocker(GOLD, 100)!.reason, /等待保存结算/);
  assert.match((await h.open(live, GOLD))!, /等待保存结算/);
  if (typeof prepared === 'function') prepared();
  await live.idle();
  assert.equal(s.sent.length, 4, '预先准备的信号也不能跨过待结算的亏损');
  await h.step(live, RETRY_MS);
  assert.ok(h.store.liveNetSince(T0) < -10);
  assert.match((await h.open(live, GOLD))!, /当日已实现亏损/);
  assert.equal(s.sent.length, 4);
});

test('排队中的首腿发送前复核刚提交的平仓亏损', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 2, dailyLossUsd: 10 });
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', { bid: 130, ask: 130.02 });
  s.place.lighter.push(fill(1, 130));
  const closing = h.closeSignal(live, NVDA, 'manual');
  assert.equal(commit(live.prepare(GOLD, sig('a_rich', 100), sample(GOLD.key, s.clock, 200.6, 100, 2))), null);
  await closing;
  assert.match(h.trades(live).find(row => row.symbol === GOLD.key)!.note, /当日已实现亏损/);
  assert.equal(h.store.liveActive().length, 0);
  assert.equal(s.sent.length, 4);
});

test('空闲时提交的草稿先推进旧仓查单，旧仓亏损提交后也拦住新首腿', async t => {
  const h = harness(t), live = h.boot(), s = h.s;
  h.enable(live, [NVDA, GOLD], { maxOpen: 2, dailyLossUsd: 10 });
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', { bid: 130, ask: 130.02 });
  s.place.lighter.push(lost('all'));
  await h.closeSignal(live, NVDA, 'manual');
  assert.equal(h.position(live).pending?.purpose, 'close');
  assert.equal(live.isBusy(), false);
  s.resolve.lighter.push(done(1, 130));
  s.clock += UNKNOWN_FIRST_MS;
  assert.equal(await h.open(live, GOLD), null);
  assert.ok(h.store.liveNetSince(T0) < -10);
  assert.equal(s.sent.length, 4, '之前的查单结算已亏过限额，空闲时提交的草稿也不能发首腿');
  assert.match(h.trades(live).find(row => row.symbol === GOLD.key)!.note, /当日已实现亏损/);
});

test('实盘下单遥测将落盘与前置准备耗时计入 prepMs/totalMs（单腿 place 与同所 placeBatch）', async t => {
  const h = harness(t), s = h.s;
  let mono = 500;
  const origSaveIntent = h.store.saveLiveIntent.bind(h.store);
  (h.store as { saveLiveIntent: typeof origSaveIntent }).saveLiveIntent = (k, r, p, at) => {
    mono += 5;
    origSaveIntent(k, r, p, at);
  };

  // 1) 单腿 place：prePlaceMs=5 叠加到 outcome 的 prepMs(2) 和 totalMs(50)，httpMs(48) 不变
  const singleTraders = {
    lighter: {
      async place(): Promise<OrderOutcome> {
        return { kind: 'done', filledQty: 1, avgPrice: 100.25, note: '成交', ackAt: s.clock, confirmAt: s.clock, confirmSource: 'sync', prepMs: 2, httpMs: 48, totalMs: 50 };
      },
      async resolve() { return absent(); },
    },
    entropy: {
      async place(): Promise<OrderOutcome> {
        return { kind: 'done', filledQty: 1, avgPrice: 100.01, note: '成交', ackAt: s.clock, confirmAt: s.clock, confirmSource: 'sync', prepMs: 3, httpMs: 60, totalMs: 63 };
      },
      async resolve() { return absent(); },
    },
  };
  const live1 = createLiveTrader({
    store: h.store, stopped: () => s.stopped, now: () => s.clock, monoNow: () => mono, log: line => s.logs.push(line),
    keys: { read: () => ({ keys: s.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: venue => singleTraders[venue as 'lighter' | 'entropy'] ?? s.realTrader[venue]!,
    venueProblem: () => null, pairOf: key => s.pairs.get(key),
    quote: info => { const value = s.quotes.get(bookKey(info.venue, info.symbol)); return value ? { ...value, at: s.clock, changedAt: s.clock - 1_000 } : null; },
    takerFeeBps: () => 0,
    account: () => ({ at: s.clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  h.enable(live1, [NVDA]);
  await h.open(live1, NVDA);
  const pos1 = h.position(live1, NVDA);
  assert.equal(pos1.orders?.length, 2);
  assert.deepEqual([pos1.orders![0]!.prepMs, pos1.orders![0]!.httpMs, pos1.orders![0]!.totalMs], [8, 60, 68]);
  assert.deepEqual([pos1.orders![1]!.prepMs, pos1.orders![1]!.httpMs, pos1.orders![1]!.totalMs], [7, 48, 55]);

  // 2) 同所 placeBatch：双腿并发开仓（parallel_ioc，xyz + entropy 共用 HL 凭据）各自加上 prePlaceMs=5
  const h2 = harness(t), s2 = h2.s;
  const origSaveIntent2 = h2.store.saveLiveIntent.bind(h2.store);
  (h2.store as { saveLiveIntent: typeof origSaveIntent2 }).saveLiveIntent = (k, r, p, at) => {
    mono += 5;
    origSaveIntent2(k, r, p, at);
  };
  const XYZ_PAIR = pairOf(leg('xyz', 'NVDA', 2), leg('entropy', 'NVDA', 3));
  s2.pairs.set(XYZ_PAIR.key, XYZ_PAIR);
  s2.quotes.set('xyz:NVDA', { bid: 100.29, ask: 100.31 });
  let batchSeq = 0;
  const dispatchOrder: string[] = [];
  const batchTrader: VenueTrader = {
    async place() { return assert.fail('同所双腿应走 placeBatch'); },
    async placeBatch(orders, _signal, beforeSend) {
      batchSeq++;
      if (batchSeq === 1) {
        const saved = h2.store.liveActive()[0]!;
        assert.ok(saved.pending && saved.pendingB, '调用批量适配器前已持久化两个未决槽位');
        assert.deepEqual(orders.map(order => [order.dex, order.clientId, order.verifyIdentity]), [
          ['xyz', saved.pending.clientId, true], ['io', saved.pendingB.clientId, true],
        ]);
        const runtime = h2.store.state(LIVE_RUNTIME_KEY) as { lastClientId: number };
        assert.equal(runtime.lastClientId, saved.pendingB.clientId);
        assert.ok(beforeSend, '批量适配器取得发包前复核');
        beforeSend();
        dispatchOrder.push('connector');
        await Promise.resolve();
        dispatchOrder.push('reply');
        return orders.map(() => ({ kind: 'done' as const, filledQty: 1, avgPrice: 100.1, note: '成交', ackAt: s2.clock, confirmAt: s2.clock, confirmSource: 'sync' as const, prepMs: 2, httpMs: 70, totalMs: 72 }));
      }
      // 并发平仓时第 1 腿同步成交、第 2 腿返回 unknown，交由 resolvePending 补录
      return [
        { kind: 'done' as const, filledQty: 1, avgPrice: 100.1, note: '成交', ackAt: s2.clock, confirmAt: s2.clock, confirmSource: 'sync' as const, prepMs: 2, httpMs: 70, totalMs: 72 },
        { kind: 'unknown' as const, reason: 'WS 断线' },
      ];
    },
    async resolve() {
      return { kind: 'done', filledQty: 1, avgPrice: 100.1, note: '查单成交', confirmAt: s2.clock, confirmSource: 'rest' };
    },
  };
  const live2 = createLiveTrader({
    store: h2.store, stopped: () => s2.stopped, now: () => s2.clock, monoNow: () => mono, log: line => s2.logs.push(line),
    keys: { read: () => ({ keys: s2.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: () => batchTrader,
    venueProblem: () => null, pairOf: key => s2.pairs.get(key),
    quote: info => { const value = s2.quotes.get(bookKey(info.venue, info.symbol)); return value ? { ...value, at: s2.clock, changedAt: s2.clock - 1_000 } : null; },
    takerFeeBps: () => 0,
    onOrderSent: () => { dispatchOrder.push('link'); },
    account: () => ({ at: s2.clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  h2.enable(live2, [XYZ_PAIR]);
  assert.equal(commit(live2.prepare(XYZ_PAIR, { ...sig('a_rich', 100), openMode: 'parallel_ioc' }, sample(XYZ_PAIR.key, s2.clock, 100.3, 100))), null);
  await live2.idle();
  const pos2 = h2.position(live2, XYZ_PAIR);
  assert.deepEqual(dispatchOrder, ['connector', 'link', 'reply']);
  assert.equal(pos2.orders?.length, 2);
  assert.deepEqual(pos2.orders!.map(o => [o.prepMs, o.httpMs, o.totalMs]), [
    [7, 70, 77],
    [7, 70, 77],
  ]);

  // 并发平仓部分 unknown + resolvePending 补录：同步腿含 prePlaceMs=5，查单补录腿不叠加（保持 undefined）
  s2.quotes.set('xyz:NVDA', { bid: 99.79, ask: 99.81 });
  await h2.closeSignal(live2, XYZ_PAIR, 'revert');
  assert.equal(h2.position(live2, XYZ_PAIR).orders?.length, 3);
  await h2.step(live2, UNKNOWN_FIRST_MS);
  const closed2 = h2.trades(live2)[0]!;
  assert.equal(closed2.orders?.length, 4);
  assert.deepEqual([closed2.orders![2]!.role, closed2.orders![2]!.prepMs, closed2.orders![2]!.httpMs, closed2.orders![2]!.totalMs], ['closeA', 7, 70, 77]);
  assert.deepEqual([closed2.orders![3]!.role, closed2.orders![3]!.confirmSource, closed2.orders![3]!.prepMs, closed2.orders![3]!.totalMs], ['closeB', 'rest', undefined, undefined]);

  // 3) LiveDeps 未传 monoNow 时 prePlaceMs = 0：outcome 字段原样透传不引入假耗时
  const h3 = harness(t), s3 = h3.s;
  const origSaveIntent3 = h3.store.saveLiveIntent.bind(h3.store);
  (h3.store as { saveLiveIntent: typeof origSaveIntent3 }).saveLiveIntent = (k, r, p, at) => {
    mono += 11;
    origSaveIntent3(k, r, p, at);
  };
  s3.realTrader.lighter = singleTraders.lighter;
  s3.realTrader.entropy = singleTraders.entropy;
  const live3 = h3.boot();
  h3.enable(live3, [NVDA]);
  await h3.open(live3, NVDA);
  const pos3 = h3.position(live3, NVDA);
  assert.deepEqual(pos3.orders!.map(o => [o.venue, o.prepMs, o.httpMs, o.totalMs]), [
    ['lighter', 2, 48, 50],
    ['entropy', 3, 60, 63],
  ]);
});

test('v0.156.0 回归：closing(revert) 手动与并发升级不覆写 retryAt、parallel_ioc 亏损拦 revert 与盈利宽滑点、flatten 不误关保利', async t => {
  const { h, live, s } = modern(t);
  live.update({ exec: { hedgeWaitSec: 0 } }, () => true);

  // 1) sequential closing(revert) 等待重试期间可直接手动 close({ id }) 升级为 manual 强平
  s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  s.place.entropy.push(fill(1, 100.01));
  s.place.lighter.push(fill(1, 100.29));
  await h.open(live, NVDA);
  s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  s.place.entropy.push(miss());
  s.place.lighter.push(miss());
  assert.equal(live.signalClose(NVDA.key, 'revert'), true);
  await live.idle();
  const closingRev = h.position(live, NVDA);
  assert.deepEqual([closingRev.state, closingRev.closeReason], ['closing', 'revert']);
  assert.deepEqual(live.close({ id: closingRev.id }), { ok: true });
  await live.idle();
  assert.equal(live.active().length, 0);
  assert.equal(h.trades(live)[0]!.closeReason, 'manual');

  // 2) sendBatch await 期间由 revert 升级为 stop 时保持 retryAt=0，立即用宽滑点平仓
  s.clock += 65_000;
  const inflight: { release: (() => void) | null } = { release: null };
  let interceptLighterClose = true;
  const h2 = harness(t);
  const live2 = createLiveTrader({
    store: h2.store, stopped: () => h2.s.stopped, now: () => h2.s.clock, log: line => h2.s.logs.push(line),
    keys: { read: () => ({ keys: h2.s.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: (venue) => ({
      async place(o) {
        h2.s.sent.push({ venue, symbol: isHyperliquidVenue(venue) ? o.market.coin! : o.market.symbol, side: o.side, qty: o.qty, limit: o.limit, reduceOnly: o.reduceOnly, clientId: o.clientId, at: h2.s.clock });
        if (interceptLighterClose && o.reduceOnly && venue === 'lighter') {
          interceptLighterClose = false;
          await new Promise<void>(resolve => { inflight.release = resolve; });
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'missed in flight' };
        }
        const script = h2.s.place[venue].shift();
        if (!script) return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'auto' };
        if (script === 'hang') return { kind: 'unknown', reason: 'hang' };
        return typeof script.outcome === 'function' ? script.outcome(o) : script.outcome;
      },
      async resolve() { return absent(); },
    }),
    venueProblem: () => null, pairOf: key => h2.s.pairs.get(key),
    quote: info => { const v = h2.s.quotes.get(bookKey(info.venue, info.symbol)); return v ? { ...v, at: h2.s.clock, changedAt: h2.s.clock - 1_000 } : null; },
    takerFeeBps: () => 0.2,
    account: () => ({ at: h2.s.clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  live2.update({ on: true, pairs: [NVDA.key], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 }, exec: { revertMinNetBps: 0, hedgeQuietMs: 0, volatilityPauseBps: 0 } }, () => true);
  h2.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  await h2.open(live2, NVDA);
  h2.s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  h2.s.place.entropy.push(miss());
  assert.equal(live2.signalClose(NVDA.key, 'revert'), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(inflight.release, '确认已进入 await sendBatch');
  assert.equal(live2.signalClose(NVDA.key, 'stop'), true);
  inflight.release();
  await live2.idle();
  assert.equal(live2.active().length, 0);
  assert.equal(h2.trades(live2)[0]!.closeReason, 'stop');

  // 3) parallel_ioc 实盘 BBO 已净亏时拦下 revert，止损仍可执行；盈利 revert 按 v0.147 宽滑点全平
  h2.s.clock += 65_000;
  h2.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
  h2.s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  h2.s.place.lighter.push(fill(1, 100.29));
  h2.s.place.entropy.push(fill(1, 100.01));
  const parFn = live2.prepare(NVDA, { ...sig('a_rich', 100), openMode: 'parallel_ioc', iocSlippageBps: 30 }, sample(NVDA.key, h2.s.clock, 100.3, 100)) as () => void;
  parFn();
  await live2.idle();
  assert.equal(live2.active().length, 1);
  // 此时 quotes 仍在 100.29/100.01（按 BBO 现平净亏）：parallel_ioc 也拦下倒亏 revert
  const beforeParRevert = h2.s.sent.length;
  assert.equal(live2.signalClose(NVDA.key, 'revert'), false);
  await live2.idle();
  assert.equal(h2.s.sent.length, beforeParRevert);
  // 价差有利回归（room >= 0）：parallel_ioc 放行 revert 并按 wide >= 50 bps 成交
  h2.s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
  assert.equal(live2.signalClose(NVDA.key, 'revert'), true);
  await live2.idle();
  assert.equal(live2.active().length, 0);
  assert.ok(h2.s.sent[beforeParRevert]!.limit >= 100.30, '盈利 parallel_ioc revert 按宽滑点同块全平');

  // 4) hasCloseFill 不把 flatten 误判为平仓成交：仅含 flatten 成交时，sequential 若 singleLeg=false 仍按 tight 处理
  const fPos: LivePosition = {
    id: 'lflat-1', symbol: NVDA.key, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: h2.s.clock, updatedAt: h2.s.clock, closedAt: null,
    a: { venue: 'lighter', accountHash: h2.store.liveClosed(5)[0]!.a.accountHash, symbol: 'NVDA', side: 'sell', qty: 1, entryQuote: 100.40, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: NVDA.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: h2.store.liveClosed(5)[0]!.b.accountHash, symbol: 'io:NVDA', side: 'buy', qty: 1.5, entryQuote: 150.00, exitQty: 0.5, exitQuote: 50.05, feesUsd: 0.03, estimated: false, market: NVDA.b.market, code: 'NVDA' },
    plan: { qty: 1, limit: 100.3 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    orders: [{ role: 'flatten', leg: 'b', venue: 'entropy', side: 'sell', clientId: 1, qty: 0.5, filledQty: 0.5, expectedPrice: 100.01, limitPrice: 99.01, avgPrice: 100.1, slippageBps: -9, signalAt: h2.s.clock, sentAt: h2.s.clock, ackAt: h2.s.clock, confirmAt: h2.s.clock, confirmSource: 'sync', status: 'filled' }],
  };
  h2.s.clock += 65_000;
  h2.store.saveLive(fPos);
  const reborn = h2.boot();
  const h2Rev = createLiveTrader({
    store: h2.store, stopped: () => h2.s.stopped, now: () => h2.s.clock, log: line => h2.s.logs.push(line),
    keys: { read: () => ({ keys: h2.s.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: (venue) => ({
      async place(o) { h2.s.sent.push({ venue, symbol: isHyperliquidVenue(venue) ? o.market.coin! : o.market.symbol, side: o.side, qty: o.qty, limit: o.limit, reduceOnly: o.reduceOnly, clientId: o.clientId, at: h2.s.clock }); return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
      async resolve() { return absent(); },
    }),
    venueProblem: () => null, pairOf: key => h2.s.pairs.get(key),
    quote: info => { const v = h2.s.quotes.get(bookKey(info.venue, info.symbol)); return v ? { ...v, at: h2.s.clock, changedAt: h2.s.clock - 1_000 } : null; },
    takerFeeBps: () => 0.2,
    account: () => ({ at: h2.s.clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  assert.ok(reborn);
  // 报价亏损时即使 b.exitQty=0.5 也不关闭保利保护
  h2.s.quotes.set('lighter:NVDA', { bid: 100.59, ask: 100.61 });
  h2.s.quotes.set('entropy:NVDA', { bid: 99.99, ask: 100.01 });
  assert.equal(h2Rev.signalClosePosition(fPos.id, 'revert', h2.s.clock), false);
  await h2Rev.idle();
  assert.equal(h2Rev.active()[0]!.state, 'open');
  h2Rev.signalClosePosition(fPos.id, 'stop', h2.s.clock);
  await h2Rev.idle();
  h.check();
  h2.check();

  // 5) REVERT_ROOM_ABORT_COOLDOWN_MS（5s，tries=0 因净利不足退回 open）与 REVERT_ABORT_COOLDOWN_MS（20s）区分
  {
    const { h: h5, live: l5, s: s5 } = modern(t);
    s5.place.lighter.push(fill(1, 100.29));
    s5.place.entropy.push(fill(1, 100.01));
    await h5.open(l5, NVDA);
    const p5 = h5.position(l5, NVDA);
    h5.store.saveLive({ ...p5, state: 'closing', closeReason: 'revert', closeSignalAt: s5.clock, tries: 0, retryAt: 0 });
    const sentBefore5 = s5.sent.length;
    const r5 = h5.boot();
    r5.tick();
    await r5.idle();
    assert.equal(s5.sent.length, sentBefore5);
    assert.deepEqual([r5.active()[0]!.state, r5.active()[0]!.tries], ['open', 0]);
    s5.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
    s5.clock += REVERT_ROOM_ABORT_COOLDOWN_MS - 1_000;
    assert.equal(r5.signalClosePosition(p5.id, 'revert', s5.clock), false);
    s5.clock += 1_000;
    assert.equal(r5.signalClosePosition(p5.id, 'revert', s5.clock), true);
    await r5.idle();
    assert.equal(r5.active().length, 0);
    h5.check();
  }

  // 6) closing(revert) 连续 2 次 unknown 经 resolvePending 归零后触发 abortRevertToOpen 并进入 20s 冷却
  {
    const { h: h6, live: l6, s: s6 } = modern(t);
    l6.update({ exec: { hedgeWaitSec: 0, revertMinNetBps: 0, hedgeQuietMs: 0, volatilityPauseBps: 0 } }, () => true);
    s6.place.lighter.push(fill(1, 100.29));
    s6.place.entropy.push(fill(1, 100.01));
    await h6.open(l6, NVDA);
    s6.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
    s6.place.entropy.push(miss());
    s6.place.lighter.push(lost(0));
    assert.equal(l6.signalClose(NVDA.key, 'revert'), true);
    await l6.idle();
    assert.equal(h6.position(l6, NVDA).tries, 1);
    assert.ok(h6.position(l6, NVDA).pending);
    s6.resolve.lighter.push(done(0, null, '交易所撤销'));
    s6.place.entropy.push(miss());
    s6.place.lighter.push(lost(0));
    await h6.step(l6, RETRY_MS);
    assert.equal(h6.position(l6, NVDA).tries, 2);
    assert.ok(h6.position(l6, NVDA).pending);
    s6.resolve.lighter.push(done(0, null, '交易所撤销'));
    await h6.step(l6, RETRY_MS);
    assert.deepEqual([h6.position(l6, NVDA).state, h6.position(l6, NVDA).closeReason, h6.position(l6, NVDA).tries], ['open', null, 0]);
    s6.clock += REVERT_ABORT_COOLDOWN_MS - 1_000;
    assert.equal(l6.signalClose(NVDA.key, 'revert'), false);
    s6.clock += 1_000;
    assert.equal(l6.signalClose(NVDA.key, 'revert'), true);
    await l6.idle();
    assert.equal(l6.active().length, 0);
    h6.check();
  }

  // 7) requestClose 与 abortRevertToOpen 写库失败回滚（内存字段与冷却时间不破坏）
  {
    const { h: h7, live: l7, s: s7 } = modern(t);
    l7.update({ exec: { hedgeWaitSec: 0, revertMinNetBps: 0, hedgeQuietMs: 0, volatilityPauseBps: 0 } }, () => true);
    s7.place.lighter.push(fill(1, 100.29));
    s7.place.entropy.push(fill(1, 100.01));
    await h7.open(l7, NVDA);
    s7.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
    s7.place.lighter.push(miss(), miss());
    s7.place.entropy.push(miss(), miss());
    await h7.closeSignal(l7, NVDA, 'revert');
    await h7.step(l7, RETRY_MS);
    assert.equal(h7.position(l7, NVDA).state, 'open');

    const origSave = h7.store.saveLive.bind(h7.store);
    (h7.store as { saveLive: typeof origSave }).saveLive = () => { throw new Error('disk full'); };
    assert.throws(() => l7.signalClose(NVDA.key, 'stop'), /disk full/);
    (h7.store as { saveLive: typeof origSave }).saveLive = origSave;
    assert.deepEqual([h7.position(l7, NVDA).state, h7.position(l7, NVDA).closeReason, h7.position(l7, NVDA).tries], ['open', null, 0]);
    assert.equal(l7.signalClose(NVDA.key, 'revert'), false, 'requestClose 落库失败不清除既有冷却');

    s7.clock += REVERT_ABORT_COOLDOWN_MS;
    s7.place.lighter.push(miss(), miss());
    s7.place.entropy.push(miss(), miss());
    await h7.closeSignal(l7, NVDA, 'revert');
    assert.equal(h7.position(l7, NVDA).state, 'closing');
    (h7.store as { saveLive: typeof origSave }).saveLive = p => {
      if (p.state === 'open') throw new Error('disk full');
      origSave(p);
    };
    await h7.step(l7, RETRY_MS);
    assert.deepEqual([h7.position(l7, NVDA).state, h7.position(l7, NVDA).closeReason, h7.position(l7, NVDA).tries], ['closing', 'revert', 2]);
    (h7.store as { saveLive: typeof origSave }).saveLive = origSave;
    await h7.step(l7, RETRY_MS);
    assert.deepEqual([h7.position(l7, NVDA).state, h7.position(l7, NVDA).closeReason, h7.position(l7, NVDA).tries], ['open', null, 0]);
    assert.equal(l7.signalClose(NVDA.key, 'revert'), false);
    s7.clock += REVERT_ABORT_COOLDOWN_MS;
    assert.equal(l7.signalClose(NVDA.key, 'revert'), true);
    await l7.idle();
    assert.equal(l7.active().length, 0);
    h7.check();
  }

  // 8) 缺报价 revertCloseBlock fail-closed + parallel_ioc 退回 open 5s 冷却及在途升级 retryAt=0
  {
    const h8 = harness(t);
    h8.s.legacyExec = false;
    let interceptRev = false;
    const revFlight: { release: (() => void) | null } = { release: null };
    const bootCustom = () => createLiveTrader({
      store: h8.store, stopped: () => h8.s.stopped, now: () => h8.s.clock, log: line => h8.s.logs.push(line),
      keys: { read: () => ({ keys: h8.s.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
      trader: (venue) => ({
        async place(o) {
          h8.s.sent.push({ venue, symbol: isHyperliquidVenue(venue) ? o.market.coin! : o.market.symbol, side: o.side, qty: o.qty, limit: o.limit, reduceOnly: o.reduceOnly, clientId: o.clientId, at: h8.s.clock });
          if (interceptRev && o.reduceOnly && venue === 'lighter') {
            interceptRev = false;
            await new Promise<void>(resolve => { revFlight.release = resolve; });
            return { kind: 'done', filledQty: 0, avgPrice: null, note: 'missed in flight' };
          }
          const script = h8.s.place[venue].shift();
          if (!script) return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'auto' };
          return script === 'hang' ? { kind: 'unknown', reason: 'hang' } : (typeof script.outcome === 'function' ? script.outcome(o) : script.outcome);
        },
        async resolve() { return absent(); },
      }),
      venueProblem: () => null, pairOf: key => h8.s.pairs.get(key),
      quote: info => { const v = h8.s.quotes.get(bookKey(info.venue, info.symbol)); return v ? { ...v, at: h8.s.clock, changedAt: h8.s.clock - 1_000 } : null; },
      takerFeeBps: () => 0.2,
      account: () => ({ at: h8.s.clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
      readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    const l8 = bootCustom();
    l8.update({ on: true, pairs: [NVDA.key], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 }, exec: { revertMinNetBps: 0, hedgeQuietMs: 0, volatilityPauseBps: 0 } }, () => true);
    h8.s.place.lighter.push(fill(1, 100.29));
    h8.s.place.entropy.push(fill(1, 100.01));
    (l8.prepare(NVDA, { ...sig('a_rich', 100), openMode: 'parallel_ioc', iocSlippageBps: 30 }, sample(NVDA.key, h8.s.clock, 100.3, 100)) as () => void)();
    await l8.idle();

    const savedQuote = h8.s.quotes.get('lighter:NVDA')!;
    h8.s.quotes.set('lighter:NVDA', null);
    assert.equal(l8.signalClose(NVDA.key, 'revert'), false, '缺报价时 revertCloseBlock fail-closed');
    h8.s.quotes.set('lighter:NVDA', savedQuote);

    const p8 = h8.position(l8, NVDA);
    h8.store.saveLive({ ...p8, state: 'closing', closeReason: 'revert', closeSignalAt: h8.s.clock, tries: 0, retryAt: 0 });
    const r8 = bootCustom();
    r8.tick();
    await r8.idle();
    assert.deepEqual([r8.active()[0]!.state, r8.active()[0]!.tries], ['open', 0]);
    h8.s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
    h8.s.clock += REVERT_ROOM_ABORT_COOLDOWN_MS - 1_000;
    assert.equal(r8.signalClosePosition(p8.id, 'revert', h8.s.clock), false);
    h8.s.clock += 1_000;

    r8.signalClosePosition(p8.id, 'stop', h8.s.clock);
    await r8.idle();
    h8.s.clock += 65_000;
    h8.s.quotes.set('lighter:NVDA', { bid: 100.29, ask: 100.31 });
    h8.s.place.lighter.push(fill(1, 100.29));
    h8.s.place.entropy.push(fill(1, 100.01));
    (r8.prepare(NVDA, { ...sig('a_rich', 100), openMode: 'parallel_ioc', iocSlippageBps: 30 }, sample(NVDA.key, h8.s.clock, 100.3, 100)) as () => void)();
    await r8.idle();
    h8.s.quotes.set('lighter:NVDA', { bid: 99.79, ask: 99.81 });
    interceptRev = true;
    h8.s.place.entropy.push(miss());
    assert.equal(r8.signalClose(NVDA.key, 'revert'), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(revFlight.release);
    assert.equal(r8.signalClose(NVDA.key, 'stop'), true);
    revFlight.release();
    await r8.idle();
    assert.equal(r8.active().length, 0);
    assert.equal(h8.trades(r8)[0]!.closeReason, 'stop');
    h8.check();
  }
});

test('阶段 2：配置独立 xyz 账户后同池不误做 unifiedAccount 对半缩量且不跨地址 placeBatch', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-live-xyz-sep-'));
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const XYZ_ADDR = '0x00000000000000000000000000000000000000ef';
  const XYZ_PK = '0x' + '33'.repeat(32);
  const keys: LiveKeys = {
    ...ALL_KEYS,
    xyz: { address: XYZ_ADDR, privateKey: XYZ_PK },
  };
  const xyzLeg: LegInfo = {
    venue: 'xyz', symbol: 'NVDA',
    market: { venue: 'xyz', symbol: 'NVDA', name: 'NVDA', id: 21, coin: 'xyz:NVDA', growthMode: 'enabled', mark: 100, index: null, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0 },
  };
  const ioLeg = leg('entropy', 'NVDA', 3);
  const xyzPair = pairOf(xyzLeg, ioLeg);
  let batchCalls = 0;
  const placed: LiveVenue[] = [];
  const makeTrader = (venue: LiveVenue): VenueTrader => ({
    async place(o) {
      placed.push(venue);
      return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
    },
    async placeBatch() {
      batchCalls++;
      return [];
    },
    async resolve() { return { kind: 'absent', reason: 'none' }; },
  });
  const live = createLiveTrader({
    store,
    stopped: () => false,
    now: () => T0,
    log: () => {},
    keys: { read: () => ({ keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, xyz: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: venue => makeTrader(venue),
    venueProblem: () => null,
    verifyEntropy: async () => () => {},
    pairOf: key => key === xyzPair.key ? xyzPair : undefined,
    quote: info => info.venue === 'xyz' ? { bid: 100.29, ask: 100.31, at: T0, changedAt: T0 - 1_000 } : { bid: 99.99, ask: 100.01, at: T0, changedAt: T0 - 1_000 },
    takerFeeBps: () => 0,
    account: () => ({
      at: T0,
      snapshot: { collateral: 200, available: 100, accountMode: 'unifiedAccount', positions: [] },
    }),
    readAccount: async () => ({ collateral: 200, available: 100, accountMode: 'unifiedAccount', positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  live.update({ on: true, pairs: [xyzPair.key], limits: { perTradeUsd: 100, maxOpen: 2, dailyLossUsd: 50, slippageBps: 30 } }, key => key === xyzPair.key);
  live.update({ exec: { ...LEGACY_EXEC, ...LEGACY_BRAKES, autoSizeByBalance: false } }, () => true);

  // available=100 各账户：若误按同池对半缩量上限仅 50 将被拒；独立地址应允许开满 100 并拆为两笔 place（禁止跨地址 placeBatch）
  assert.equal(live.blocker(xyzPair, 100), null);
  const prepared = live.prepare(xyzPair, sig('a_rich', 100), sample(xyzPair.key, T0, 100.3, 100));
  assert.equal(typeof prepared, 'function', typeof prepared === 'string' ? prepared : 'expected committer');
  (prepared as () => void)();
  await live.idle();
  assert.equal(batchCalls, 0, '独立 xyz 与主 entropy 地址不同时绝不跨地址合并 placeBatch');
  assert.deepEqual(placed.sort(), ['entropy', 'xyz']);
  assert.equal(live.active().length, 1);
  assert.equal(live.active()[0]!.a.accountHash, accountHashOf('xyz', { xyz: { address: XYZ_ADDR } }));
  assert.equal(live.active()[0]!.b.accountHash, accountHashOf('entropy', { entropy: { address: ADDRESS } }));
});

test('P1-1：individual 分发 rolling_unwind 中第一腿已通过 beforeSend 推动盘口后，第二腿不再被 guardRollingUnwind 中止', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-live-p1-1-'));
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const XYZ_ADDR = '0x00000000000000000000000000000000000000ef';
  const XYZ_PK = '0x' + '33'.repeat(32);
  const keys: LiveKeys = { ...ALL_KEYS, xyz: { address: XYZ_ADDR, privateKey: XYZ_PK } };
  const xyzLeg: LegInfo = {
    venue: 'xyz', symbol: 'NVDA',
    market: { venue: 'xyz', symbol: 'NVDA', name: 'NVDA', id: 21, coin: 'xyz:NVDA', growthMode: 'enabled', mark: 180, index: null, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0 },
  };
  const ioLeg = leg('entropy', 'NVDA', 3);
  const xyzPair = pairOf(xyzLeg, ioLeg);
  let clock = T0;
  let xyzQuote = { bid: 179.75, ask: 179.80, at: clock, changedAt: clock - 1_000 };
  let ioQuote = { bid: 180.00, ask: 180.05, at: clock, changedAt: clock - 1_000 };

  const xyzHash = accountHashOf('xyz', keys)!;
  const ioHash = accountHashOf('entropy', keys)!;
  store.saveLive({
    id: 'p1-1-pos', paperId: 'p1-1-pos', symbol: xyzPair.key, direction: 'a_rich', ratio: 1,
    state: 'open', step: 'settle', openMode: 'parallel_ioc',
    openedAt: clock - 20_000, updatedAt: clock - 20_000, closedAt: null,
    a: { venue: 'xyz', symbol: 'xyz:NVDA', accountHash: xyzHash, side: 'sell', qty: 1, entryQuote: 180.2, exitQty: 0, exitQuote: 0, feesUsd: 0.16, estimated: false },
    b: { venue: 'entropy', symbol: 'io:NVDA', accountHash: ioHash, side: 'buy', qty: 1, entryQuote: 180.0, exitQty: 0, exitQuote: 0, feesUsd: 0.04, estimated: false },
    plan: { qty: 1, limit: 180.2 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: 0, note: '',
    strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true, l2IocSlippageBps: 10 },
  });

  const sentVenues: LiveVenue[] = [];
  const makeTrader = (venue: LiveVenue): VenueTrader => ({
    async place(o) {
      if (venue === 'entropy') {
        // 模拟第二腿略慢进入 beforeSend：第一腿已通过 beforeSend 并发单扫穿盘口导致 xyz 卖一恶化越过保护限价
        await new Promise(resolve => setImmediate(resolve));
      }
      o.beforeSend?.();
      sentVenues.push(venue);
      if (venue === 'xyz') {
        // Leg 1 通过 beforeSend 后立即把盘口推坏（超过 179.80 * 1.001 = 179.98 保护限价）
        xyzQuote = { bid: 181.50, ask: 181.60, at: clock, changedAt: clock };
      }
      return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
    },
    async resolve() { return { kind: 'absent', reason: 'none' }; },
  });

  const live = createLiveTrader({
    store,
    stopped: () => false,
    now: () => clock,
    log: () => {},
    keys: { read: () => ({ keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, xyz: true, entropy_scalp: false }), accounts: () => ({}), set() {}, remove() {} },
    trader: venue => makeTrader(venue),
    venueProblem: () => null,
    verifyEntropy: async () => () => {},
    pairOf: key => key === xyzPair.key ? xyzPair : undefined,
    quote: info => info.venue === 'xyz' ? xyzQuote : ioQuote,
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock, snapshot: { collateral: 10_000, available: 9_000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 10_000, available: 9_000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  live.update({ on: true, pairs: [xyzPair.key], limits: { perTradeUsd: 500, maxOpen: 2, dailyLossUsd: 50, slippageBps: 60 } }, key => key === xyzPair.key);

  const accepted = live.signalClosePosition('p1-1-pos', 'rolling_unwind', clock, {
    aQty: 1, bQty: 1, aExpected: 179.80, bExpected: 180.00, iocSlippageBps: 10,
  });
  assert.equal(accepted, true);
  live.tick();
  await live.idle();

  assert.deepEqual(sentVenues.sort(), ['entropy', 'xyz'], 'Leg 1 已放行发单后，Leg 2 不得被 guardRollingUnwind 反向中止造成单腿裸敞口');
  assert.equal(live.active().length, 0, '双腿滚动减仓应完整平清');
});

test('P1-7：活动单、身份冲突与查无叠加外部仓位变化时，严禁按账户差额结单', async t => {
  // 1) 查单明确返回活动单（active=true / 这笔单还挂着）即使满 ORDER_EXPIRY_MS 且账户已有仓位差额，也不得按账户差额结单
  {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    s.place.entropy.push(lost('all'));
    await h.open(live, NVDA);
    for (let i = 0; i < 30; i++) s.resolve.entropy.push({ kind: 'unknown', reason: '这笔单还挂着', active: true });
    await h.run(live, ORDER_EXPIRY_MS.entropy + 30_000, 10_000);
    assert.equal(s.reads.length, 0, '活动单禁止走账户差额核对');
    assert.equal(h.position(live).state, 'opening');
    assert.ok(h.position(live).pending !== null);
  }

  // 2) 查单返回身份冲突（conflict=true）即使满过期窗也禁止走账户差额结单
  {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    s.place.entropy.push(lost('all'));
    await h.open(live, NVDA);
    for (let i = 0; i < 30; i++) s.resolve.entropy.push({ kind: 'unknown', reason: '交易所返回的订单身份与原订单不符', conflict: true });
    await h.run(live, ORDER_EXPIRY_MS.entropy + 30_000, 10_000);
    assert.equal(s.reads.length, 0, '身份冲突单禁止走账户差额核对');
    assert.equal(h.position(live).state, 'opening');
    assert.ok(h.position(live).pending !== null);
  }

  // 3) 交易所查无此单（absent）但账户出现同向正向差额（外部/ADL 变动）：严禁将外部仓位误记为本单成交
  {
    const h = harness(t), live = h.boot(), s = h.s;
    h.enable(live, [NVDA]);
    s.place.entropy.push(lost(0));
    await h.open(live, NVDA);
    // 订单未成交，但外部手动开仓在 entropy 上出现同向 +1 仓位
    s.book.set('entropy:io:NVDA', 1);
    for (let i = 0; i < 30; i++) s.resolve.entropy.push(absent());
    await h.run(live, ORDER_EXPIRY_MS.entropy + 30_000, 10_000);
    assert.ok(s.reads.length >= 1, '满过期窗后读了账户');
    assert.equal(h.position(live).state, 'opening', 'absent + 正向差额不得按本单成交结单');
    assert.equal(h.position(live).b.qty, 0);
    assert.ok(h.position(live).pending !== null);
  }
});

test('R3 P0-5 & P1-12 & P2-10/11/12：兄弟 stuck/pending 隔离账户恢复、opening->open 写库回滚重试、notSent 隔离与 haltSeq 绑定', async t => {
  // 1) P0-5：同标的同所存在 stuck 兄弟切片（实盘持仓未计净）时，另一切片满 ORDER_EXPIRY_MS 严禁走 recoverFromAccount 盗计成交
  {
    const h = harness(t), s = h.s;
    const live = h.boot();
    h.enable(live, [NVDA]);
    // 预置一个 stuck 兄弟切片（lighter:NVDA 实际多出 -1 仓位，本地未记 qty）
    h.store.saveLive({
      id: 'p1-stuck-sibling', symbol: NVDA.key, direction: 'a_rich', ratio: 1, state: 'stuck', step: 'settle',
      openedAt: T0 - 20 * 60_000, updatedAt: T0 - 5 * 60_000, closedAt: null,
      a: { venue: 'lighter', accountHash: accountHashOf('lighter', ALL_KEYS)!, symbol: 'NVDA', side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: NVDA.a.market, code: 'NVDA' },
      b: { venue: 'entropy', accountHash: accountHashOf('entropy', ALL_KEYS)!, symbol: 'io:NVDA', side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: NVDA.b.market, code: 'NVDA' },
      plan: { qty: 1, limit: 100.3 }, pending: null, tries: 1, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '前笔转人工',
    });
    // 预置第二笔 P2：pending 在 lighter:NVDA，实际 0 成交，但交易所账户上挂着属于 P1 的 -1 仓位！
    h.store.saveLive({
      id: 'p2-unknown-slice', symbol: NVDA.key, direction: 'a_rich', ratio: 1, state: 'opening', step: 'a',
      openedAt: T0, updatedAt: T0, closedAt: null,
      a: { venue: 'lighter', accountHash: accountHashOf('lighter', ALL_KEYS)!, symbol: 'NVDA', side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: NVDA.a.market, code: 'NVDA' },
      b: { venue: 'entropy', accountHash: accountHashOf('entropy', ALL_KEYS)!, symbol: 'io:NVDA', side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: NVDA.b.market, code: 'NVDA' },
      plan: { qty: 1, limit: 100.3 },
      pending: { leg: 'a', purpose: 'open', side: 'sell', qty: 1, limit: 100.3, reduceOnly: false, accountHash: accountHashOf('lighter', ALL_KEYS)!, clientId: 90001, sentAt: T0 },
      tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    });
    s.book.set('lighter:NVDA', -1); // 交易所实际仓位属于 P1
    const reborn = h.boot();
    for (let i = 0; i < 40; i++) s.resolve.lighter.push(unknown('timeout'));
    await h.run(reborn, ORDER_EXPIRY_MS.lighter + 60_000, 60_000);
    const p2 = reborn.active().find(p => p.id === 'p2-unknown-slice')!;
    assert.ok(p2);
    assert.equal(p2.a.qty, 0, 'P0-5：存在同所同标的 stuck 兄弟切片时，P2 绝不得盗计账户持仓差额为自身成交');
    assert.equal(s.reads.length, 0, 'P0-5：检测到兄弟歧义切片前应直接拒绝走账户差额恢复');
  }

  // 2) P1-12：opening -> open 时 saveLive 抛 SQLite 瞬态错误，内存须回滚到 opening 并在下轮 drive() 重试落盘
  {
    const h = harness(t), s = h.s;
    const origSave = h.store.saveLive.bind(h.store);
    let failOpenSaveOnce = true;
    (h.store as { saveLive: (p: LivePosition) => void }).saveLive = pos => {
      if (failOpenSaveOnce && pos.state === 'open') {
        failOpenSaveOnce = false;
        throw new Error('SQLITE_BUSY simulated on open transition');
      }
      origSave(pos);
    };
    const live = h.boot();
    h.enable(live, [NVDA]);
    await h.open(live, NVDA);
    assert.equal(failOpenSaveOnce, false, '已触发一次 opening->open 写库异常');
    assert.equal(h.position(live).state, 'opening', 'P1-12：save() 失败后内存必须回滚到 opening，不得停留在虚假 open');
    assert.equal(h.store.liveActive()[0]?.state, 'opening', 'SQLite 此时仍为 opening');
    await h.step(live, RETRY_MS);
    assert.equal(h.position(live).state, 'open', 'P1-12：重试后成功落盘转为 open');
    assert.equal(h.store.liveActive()[0]?.state, 'open', 'SQLite 已同步落盘为 open');
    (h.store as { saveLive: (p: LivePosition) => void }).saveLive = origSave;
  }

  // 3) P2-10：notSent 保留审计订单记录，但不触发 5m 漏单暂停且 liveSummaryRows 记为 sent:false (unsent)
  {
    const { h, live, s } = modern(t);
    live.update({ exec: { missPauseCount: 2, missPauseSec: 300 } }, () => true);
    s.place.entropy.push(
      { outcome: { kind: 'done', filledQty: 0, avgPrice: null, notSent: true, note: '没有发出：本地预检拦截' } },
      { outcome: { kind: 'done', filledQty: 0, avgPrice: null, notSent: true, note: '没有发出：本地预检拦截' } },
    );
    await h.open(live, NVDA);
    await h.open(live, NVDA);
    assert.equal(live.view().brakes?.[NVDA.key], undefined, 'P2-10：两次 notSent 绝不触发第一腿漏单 5 分钟自动暂停');
    assert.equal(live.view().outcomes?.total.unsent, 2, 'P2-10：notSent 应归类为 unsent 而非 sent');
    const summaryRows = h.store.liveSummaryRows();
    assert.equal(summaryRows.every(r => r.sent === false), true, 'P2-10：SQL liveSummaryRows 同样排除 notSent:true');
  }

  // 4) P2-12：resume(command?, expectedHaltSeq?) 绑定 haltSeq 防过期恢复误清后续新停机
  {
    const h = harness(t), s = h.s;
    const live = h.boot();
    h.enable(live, [NVDA]);
    s.place.lighter.push(lost(0));
    await h.open(live, NVDA);
    s.readFails = true;
    await h.step(live, UNKNOWN_STUCK_MS);
    const v1 = live.view();
    assert.ok(v1.halt !== null);
    assert.ok((v1.haltSeq ?? 0) >= 1, 'LiveView 暴露单调递增 haltSeq');
    assert.throws(
      () => live.resume(undefined, (v1.haltSeq ?? 0) - 1),
      (err: unknown) => err instanceof LiveError && err.status === 409 && err.code === 'halt_changed',
      'P2-12：过期 haltSeq 必须返回 409 halt_changed',
    );
    assert.ok(live.view().halt !== null);
    live.dismiss({ id: live.active()[0]!.id, confirm: 'DISMISS' });
    live.resume(undefined, v1.haltSeq);
    assert.equal(live.view().halt, null, '匹配当前 haltSeq 允许恢复');
  }
});

test('#273 Entropy 冲突回包在重启后仍按原 clientId 核单且不再发送', async t => {
  const h = harness(t), { s } = h, live = h.boot();
  h.enable(live, [NVDA]);
  live.update({ exec: { firstLeg: 'entropy' } }, () => true);
  let sent = 0;
  s.realTrader.entropy = createEntropyTrader({ key: s.keys.entropy!, now: () => s.clock, fetchImpl: async (url, init) => {
    const req = JSON.parse(String(init.body));
    if (String(url).endsWith('/exchange')) {
      sent++;
      return Response.json({ status: 'err', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '1', avgPx: '100' } }] } } });
    }
    if (req.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
    if (req.type === 'orderStatus') return Response.json({ status: 'unknownOid' });
    return agentResponse(req.type, ADDRESS) ?? assert.fail('未知授权请求');
  } });
  assert.equal(await h.open(live, NVDA), null);
  assert.equal(sent, 1);
  const original = h.position(live).pending?.clientId;
  assert.ok(original);
  delete s.realTrader.entropy;
  const restarted = h.boot();
  await h.step(restarted, 5_000);
  assert.equal(s.resolved.at(-1)?.clientId, original);
  assert.equal(h.position(restarted).pending?.clientId, original);
  assert.deepEqual([sent, h.orders()], [1, []]);
  h.check();
});
