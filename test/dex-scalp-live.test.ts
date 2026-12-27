// Entropy 单边剥头皮实盘状态机与引擎集成测试（docs/dexspread.md 第 45、49 节，R3）：
// - Binance 美股 U 本位永续作为唯一领先源（binance:<SYM>|entropy:<IO>），Entropy 使用独立非统一账户（entropy_scalp）；
// - 验证热路径开仓、4 种平仓与 flip 四分支降级、fail-closed 非统一模式/同地址拒绝/5% 价差阻断（永不阻断只减仓平仓）；
// - 验证升级兼容清理（旧配置清空关停、旧版活跃持仓转 stuck+halt 并支持 DISMISS）、崩溃恢复/unknown 查单与引擎+只读接口+MCP 全链路。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandKey } from '../src/dex/command-write.ts';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { readTokenAllows } from '../src/read-token.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import { EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import { signL1Action, type PackValue } from '../src/varlighter/hyperliquid.ts';
import { DEFAULT_LIVE_SETTINGS, LiveError } from '../src/varlighter/live.ts';
import { accountHashOf, createLiveKeysStore, type LiveKeys, type LiveKeysStore } from '../src/varlighter/livekeys.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { cloidOf, createEntropyTrader, type OrderOutcome, type ResolveOutcome, type VenueOrder, type VenueTrader } from '../src/varlighter/orders.ts';
import {
  DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP, SCALP_PRESETS, loadScalpLiveConfig,
  parseScalpLiveConfig, parseScalpPairKey, recommendedScalpPreset,
} from '../src/varlighter/scalp.ts';
import {
  SCALP_CLIENT_ID_BASE, SCALP_LIVE_ACTIVE_KEY, SCALP_LIVE_CONFIG_KEY, SCALP_LIVE_HISTORY_KEY, SCALP_LIVE_OPEN_MISSES_KEY, SCALP_LIVE_RUNTIME_KEY, SCALP_LIVE_SUMMARY_KEY, createScalpTrader,
  type ScalpFeeRate, type ScalpLiveCandidate, type ScalpLivePosition, type ScalpOpenMiss, type ScalpRuntimeState, type ScalpTrader,
} from '../src/varlighter/scalp-live.ts';
import { accountHashOf as entropyAccountHashOf } from '../src/varlighter/entropy-cost.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { TICK_SEQ, openTickStore } from '../src/varlighter/tick-store.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { AccountSnapshot } from '../src/varlighter/accounts.ts';
import { addressOf } from '../src/aster/eip712.ts';
import { TOOLS } from '../tools/mcp/readonly.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';

const T0 = Date.parse('2026-12-01T15:00:00Z');
const DAY_MS = 86_400_000;
const ENTROPY_ADDRESS = '0x00000000000000000000000000000000000000ee';
const ENTROPY_KEY = '0x' + '22'.repeat(32);
const SCALP_ADDRESS = '0x00000000000000000000000000000000000000cc';
const SCALP_KEY = '0x' + '44'.repeat(32);

const ALL_KEYS: LiveKeys = {
  lighter: { accountIndex: 1001, apiKeyIndex: 4, privateKey: '11'.repeat(40) },
  rh: { accountIndex: 2002, apiKeyIndex: 5, privateKey: '33'.repeat(40) },
  entropy: { address: ENTROPY_ADDRESS, privateKey: ENTROPY_KEY },
  entropy_scalp: { address: SCALP_ADDRESS, privateKey: SCALP_KEY },
};

const makeMarket = (symbol: string, id: number, growthMode: 'enabled' | 'disabled' = 'enabled'): MarketSpec => ({
  venue: 'entropy',
  symbol,
  name: symbol,
  coin: `io:${symbol}`,
  id,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  takerFeeBps: 0.2,
  deployerFeeScale: 1,
  growthMode,
  mark: 100,
  index: 100,
  fundingHourly: 0,
});

const makeCand = (binanceSymbol: string, entropySymbol: string, id: number, growthMode: 'enabled' | 'disabled' = 'enabled', quoteAsset = 'USDT'): ScalpLiveCandidate => {
  const market = makeMarket(entropySymbol, id, growthMode);
  return {
    pairKey: `binance:${binanceSymbol}|entropy:${entropySymbol}`,
    symbol: entropySymbol,
    binanceSymbol,
    quoteAsset,
    entropy: { venue: 'entropy', symbol: entropySymbol, market },
    entropyCoin: `io:${entropySymbol}`,
  };
};

const SNDK_BIN = makeCand('SNDKUSDT', 'SNDK', 1);
const GOLD_NOGROWTH = makeCand('GOLDUSDT', 'GOLD', 3, 'disabled');

interface Top { bid: number; ask: number; at: number; streamAt?: number }
type Script = { outcome: OrderOutcome | ((order: VenueOrder) => OrderOutcome); real?: number | ((order: VenueOrder) => number) };

function setupScalpHarness(t: test.TestContext) {
  const dir = makeTempDir('dex-scalp-live-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });

  const state = {
    clock: T0,
    stopped: false,
    keys: { ...ALL_KEYS } as LiveKeys,
    keysProblem: null as string | null,
    venueProb: null as string | null,
    accountAt: T0 as number | null,
    available: 10_000,
    accountMode: 'disabled' as string | null,
    readFails: false,
    book: new Map<string, number>(),
    leadHistory: new Map<string, Top[]>(),
    entHistory: new Map<string, Top[]>(),
    candidates: new Map<string, ScalpLiveCandidate>([
      [SNDK_BIN.pairKey, SNDK_BIN],
      [GOLD_NOGROWTH.pairKey, GOLD_NOGROWTH],
    ]),
    placeQueue: [] as Script[],
    resolveQueue: [] as ResolveOutcome[],
    sent: [] as VenueOrder[],
    resolved: [] as { clientId: number; sentAt: number }[],
    orderLinks: [] as Array<{ venue: string; address: string; cloid: string; positionId: string; purpose: string; assumedFeeBps: number }>,
    feeRate: null as ((leg: { market: MarketSpec }) => ScalpFeeRate) | null,
    beforePlace: null as ((order: VenueOrder) => void) | null,
    entropyFills: 0,
    finishedCount: 0,
  };

  const setLeadQuote = (binanceSymbol: string, mid: number, at: number, half = 0.01, streamAt?: number) => {
    const arr = state.leadHistory.get(binanceSymbol) ?? [];
    arr.push({ bid: Number((mid - half).toFixed(4)), ask: Number((mid + half).toFixed(4)), at, ...(streamAt !== undefined ? { streamAt } : {}) });
    arr.sort((a, b) => a.at - b.at);
    state.leadHistory.set(binanceSymbol, arr);
  };

  const setEntQuote = (entropySymbol: string, mid: number, at: number, half = 0.01, streamAt?: number) => {
    const arr = state.entHistory.get(entropySymbol) ?? [];
    arr.push({ bid: Number((mid - half).toFixed(4)), ask: Number((mid + half).toFixed(4)), at, ...(streamAt !== undefined ? { streamAt } : {}) });
    arr.sort((a, b) => a.at - b.at);
    state.entHistory.set(entropySymbol, arr);
  };

  const keysStore: LiveKeysStore = {
    read: () => ({ keys: state.keys, problem: state.keysProblem }),
    view: () => ({
      lighter: Boolean(state.keys.lighter),
      rh: Boolean(state.keys.rh),
      entropy: Boolean(state.keys.entropy),
      entropy_scalp: Boolean(state.keys.entropy_scalp),
    }),
    accounts: () => ({}),
    set: () => { throw new Error('unused'); },
    remove: () => { throw new Error('unused'); },
  };

  const traderImpl: VenueTrader = {
    async place(order, _signalFor) {
      state.beforePlace?.(order);
      order.beforeSend?.();
      state.sent.push(order);
      const next = state.placeQueue.shift();
      const res: OrderOutcome = next
        ? (typeof next.outcome === 'function' ? next.outcome(order) : next.outcome)
        : { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '默认成交', confirmAt: state.clock, confirmSource: 'sync', prepMs: 2, httpMs: 680, totalMs: 690, submitTransport: 'ws' };
      const deltaQty = next?.real !== undefined
        ? (typeof next.real === 'function' ? next.real(order) : next.real)
        : (res.kind === 'done' ? res.filledQty : 0);
      if (deltaQty > 0) {
        const coin = order.market.coin ?? `io:${order.market.symbol}`;
        state.book.set(coin, (state.book.get(coin) ?? 0) + (order.side === 'buy' ? 1 : -1) * deltaQty);
      }
      return res;
    },
    async resolve(order, sentAt) {
      state.resolved.push({ clientId: order.clientId, sentAt });
      return state.resolveQueue.shift() ?? { kind: 'absent', reason: '无此单' };
    },
  };

  const pickAt = (map: Map<string, Top[]>, key: string, at: number): Top | null => {
    const list = map.get(key) ?? [];
    let found: Top | null = null;
    for (const item of list) {
      if (item.at <= at) found = item;
      else break;
    }
    return found;
  };

  const build = (customStore = store, trader: (keys: LiveKeys) => VenueTrader = () => traderImpl): ScalpTrader => createScalpTrader({
    stopped: () => state.stopped,
    store: customStore,
    keys: keysStore,
    now: () => state.clock,
    log: () => {},
    trader,
    venueProblem: () => state.venueProb,
    candidateOf: key => state.candidates.get(key),
    leadQuoteAt: (binanceSymbol, at) => pickAt(state.leadHistory, binanceSymbol, at),
    entropyQuoteAt: (leg, at) => pickAt(state.entHistory, leg.symbol, at),
    takerFeeBps: leg => state.feeRate ? state.feeRate(leg).netFeeBps : (leg.market.takerFeeBps ?? 0),
    ...(true ? { feeRate: (leg: { market: MarketSpec }) => state.feeRate ? state.feeRate(leg) : { grossFeeBps: leg.market.takerFeeBps ?? 0, rebateRate: 0, rebateBps: 0, netFeeBps: leg.market.takerFeeBps ?? 0 } } : {}),
    account: () => state.accountAt === null ? null : {
      at: state.accountAt,
      snapshot: {
        collateral: state.available,
        available: state.available,
        ...(state.accountMode !== null ? { accountMode: state.accountMode } : {}),
        positions: [...state.book.entries()].filter(([, sz]) => sz !== 0).map(([symbol, size]) => ({ symbol, size, entryPrice: 100, unrealizedPnl: 0 })),
      } as AccountSnapshot,
    },
    readAccount: async () => {
      if (state.readFails) throw new Error('账户查询超时');
      return {
        collateral: state.available,
        available: state.available,
        ...(state.accountMode !== null ? { accountMode: state.accountMode } : {}),
        positions: [...state.book.entries()].filter(([, sz]) => sz !== 0).map(([symbol, size]) => ({ symbol, size, entryPrice: 100, unrealizedPnl: 0 })),
      } as AccountSnapshot;
    },
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { state.orderLinks.push(info); },
    onEntropyFill: () => { state.entropyFills += 1; },
    onFinished: () => { state.finishedCount += 1; },
  });

  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { dir, store, state, setLeadQuote, setEntQuote, build, settle };
}

type SignedOrder = { action: { orders: { s: string; b: boolean; r: boolean; c: string }[] }; nonce: number; signature: unknown; vaultAddress: string | null };
const statuses = (item: unknown) => ({ status: 'ok', response: { type: 'order', data: { statuses: [item] } } });
const iocMiss = () => statuses({ error: 'Order could not immediately match against any resting orders.' });

// 只替换 HTTP 和 WS 对端。正式剥头皮状态机、签名、发送前守卫、回执解析与 SQLite 都参与。
function scalpExchange(t: test.TestContext, transport: 'http' | 'ws') {
  const h = setupScalpHarness(t);
  const sub = { address: SCALP_ADDRESS, privateKey: SCALP_KEY, master: ENTROPY_ADDRESS };
  h.state.keys = { ...h.state.keys, entropy_scalp: sub };
  const sent: { transport: string; order: SignedOrder }[] = [], resolved: string[] = [];
  const peer = {
    reply: (order: SignedOrder): { status: number; body: unknown } =>
      ({ status: 200, body: statuses({ filled: { totalSz: order.action.orders[0]!.s, avgPx: '100' } }) }),
    query: (): unknown => ({ status: 'unknownOid' }),
    authorize: async () => {},
  };
  const socket: SocketLike = {
    readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, close() {},
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.method !== 'post') return;
      sent.push({ transport: 'ws', order: frame.request.payload });
      const { status, body } = peer.reply(frame.request.payload);
      const response = status === 200 ? { type: 'action', payload: body } : { type: 'error', payload: String(status) };
      socket.onmessage?.({ data: JSON.stringify({ channel: 'post', data: { id: frame.id, response } }) });
    },
  };
  const stream = transport === 'ws' ? new EntropyExecStream({ connect: () => socket, now: () => h.state.clock }) : null;
  stream?.start(); socket.onopen?.({});
  t.after(() => stream?.close());
  const exchange = createEntropyTrader({
    key: sub, now: () => h.state.clock, execStream: stream,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (url.endsWith('/exchange')) {
        sent.push({ transport: 'http', order: body });
        const result = peer.reply(body);
        return Response.json(result.body, { status: result.status });
      }
      if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
      if (body.type === 'userRole') return Response.json(body.user === SCALP_ADDRESS
        ? { role: 'subAccount', data: { master: sub.master } } : { role: 'agent', data: { user: sub.master } });
      if (body.type === 'extraAgents') {
        await peer.authorize();
        return Response.json([{ address: addressOf(SCALP_KEY), name: 'test', validUntil: T0 + DAY_MS }]);
      }
      if (body.type === 'orderStatus') { resolved.push(body.oid); return Response.json(peer.query()); }
      throw new Error(`意外的请求 ${body.type}`);
    },
  });
  const build = (store = h.store) => h.build(store, () => exchange);
  const trader = build(), key = SNDK_BIN.pairKey;
  trader.updateConfig({ on: true, limits: { maxConsecutiveErrors: 3 }, pairs: { [key]: { enabled: true,
    triggerBps: 8, exitBps: 8, followShare: 0.5, windowMs: 1000, exit: 'flip', maxHoldSec: 60, notionalUsd: 500, cooldownSec: 0 } } }, () => SNDK_BIN);
  const signal = (at: number, move: 'up' | 'down' | 'flat', target = trader) => {
    h.state.clock = h.state.accountAt = at;
    h.setLeadQuote('SNDKUSDT', 100, at - 1_000);
    h.setLeadQuote('SNDKUSDT', move === 'up' ? 100.15 : move === 'down' ? 99.85 : 100, at);
    h.setEntQuote('SNDK', 100, at - 1_000); h.setEntQuote('SNDK', 100, at);
    target.onLeadTick(SNDK_BIN, at);
    return target.idle();
  };
  return { ...h, peer, sent, resolved, build, trader, key, signal, sub };
}

for (const transport of ['http', 'ws'] as const) {
  test(`剥头皮 ${transport}：只有 master 在授权期间改变时撤回已落盘意图；恢复后按原子账户签名发送`, async t => {
    const h = scalpExchange(t, transport);
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    h.peer.authorize = () => { started(); return barrier; };
    const placing = h.signal(T0, 'up');
    await entered;
    const queued = h.store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY)![0]!;
    assert.ok(queued.pending && queued.pending.accountHash === accountHashOf('entropy_scalp', h.state.keys));
    h.state.keys = { ...h.state.keys, entropy_scalp: { ...h.sub, master: '0x' + 'aa'.repeat(20) } };
    release(); await placing;
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.store.state(SCALP_LIVE_ACTIVE_KEY), []);
    assert.match(h.trader.view().lastSkip!.reason, /发送前.*凭据已变化/);
    assert.deepEqual(h.trader.view().errors, {});
    assert.equal(h.state.orderLinks.length, 0);
    const restarted = h.build();
    await restarted.drive();
    assert.deepEqual(h.resolved, []);
    h.state.keys = { ...h.state.keys, entropy_scalp: h.sub };
    await h.signal(T0 + 2_000, 'up', restarted);
    assert.deepEqual(h.sent.map(row => row.transport), [transport]);
    const { action, signature, nonce, vaultAddress } = h.sent[0]!.order;
    assert.equal(vaultAddress, SCALP_ADDRESS);
    assert.deepEqual(signature, signL1Action(action as PackValue, nonce, SCALP_KEY, true, SCALP_ADDRESS));
    assert.notEqual(restarted.active()[0]!.orders[0]!.clientId, queued.pending.clientId);
    assert.equal(restarted.active()[0]!.state, 'open');
  });

  for (const [name, status, body] of [
    ['整批额度拒绝', 200, { status: 'err', response: 'Too many cumulative requests sent' }],
    ['保证金不足', 200, statuses({ error: 'Insufficient margin to place order.' })],
    ['格式拒绝', 400, null], ['不可受理', 422, null], ['限流', 429, null],
  ] as const) {
    test(`剥头皮 ${transport} ${name}：连续三次反手拒绝持久暂停，恢复仅按剩余量减仓`, async t => {
      const h = scalpExchange(t, transport);
      await h.signal(T0, 'up');
      const { id, qty, feesUsd, accountHash } = h.trader.active()[0]!;
      const fill = h.peer.reply;
      h.peer.reply = () => ({ status, body });
      let at = T0;
      for (let i = 1; i <= 3; i++) {
        at += 1_000;
        await h.signal(at, 'down');
        const pos = h.trader.active()[0]!;
        assert.deepEqual([pos.id, pos.accountHash, pos.qty, pos.exitQty, pos.feesUsd, pos.pending, pos.retryAt],
          [id, accountHash, qty, 0, feesUsd, null, at + 1_000]);
        assert.equal(h.trader.view().errors[h.key], i);
        assert.equal(Boolean(h.trader.view().paused[h.key]), i === 3);
        await h.signal(at + 999, 'down');
        assert.equal(h.sent.length, i + 1);
      }
      const restarted = h.build();
      assert.match(restarted.view().paused[h.key]!, /连续 3 次/);
      h.peer.reply = fill;
      await h.signal(at + 1_000, 'flat', restarted);
      assert.equal(h.sent.length, 4, '没有反向信号时不发单');
      await h.signal(at + 2_000, 'down', restarted);
      assert.deepEqual(h.sent.map(x => x.transport), Array(5).fill(transport));
      const reduced = h.sent.at(-1)!.order.action.orders[0]!;
      assert.deepEqual([reduced.r, reduced.b, Number(reduced.s)], [true, false, qty]);
      assert.equal(restarted.active().length, 0);
      assert.match(restarted.view().paused[h.key]!, /连续 3 次/);
      assert.ok(Math.abs(restarted.view().trades[0]!.feesUsd - 2 * feesUsd) < 1e-10);
      await h.signal(at + 4_000, 'up', restarted);
      assert.equal(h.sent.length, 5);
    });
  }
}

test('停服中断开仓授权只撤回意图，重启可按新信号发单', async t => {
  const h = scalpExchange(t, 'http');
  h.trader.updateConfig({ limits: { maxConsecutiveErrors: 1 } }, () => SNDK_BIN);
  let entered!: () => void, cancel!: (reason: Error) => void;
  const authorizing = new Promise<void>(resolve => { entered = resolve; });
  h.peer.authorize = () => new Promise<void>((_, reject) => { cancel = reject; entered(); });
  const work = h.signal(T0, 'up');
  await authorizing;
  h.state.stopped = true;
  cancel(new DOMException('Stopped', 'AbortError'));
  await work;
  assert.equal(h.sent.length, 0);
  h.state.stopped = false;
  h.peer.authorize = async () => {};
  const cold = h.build();
  assert.deepEqual(cold.view().errors, {});
  assert.deepEqual(cold.view().paused, {});
  assert.deepEqual(cold.active(), []);
  await h.signal(T0 + 1_000, 'up', cold);
  assert.equal(h.sent.length, 1);
});

for (const purpose of ['close', 'flip'] as const) {
  test(`已有仓位准备 ${purpose} 时停服，冷恢复保留原仓和重试次数`, async t => {
    const h = scalpExchange(t, 'http');
    await h.signal(T0, 'up');
    const original = h.store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY)![0]!;
    assert.equal(h.sent.length, 1);
    let entered!: () => void, release!: () => void;
    const authorizing = new Promise<void>(resolve => { entered = resolve; });
    h.peer.authorize = () => new Promise<void>(resolve => { release = resolve; entered(); });
    if (purpose === 'close') h.trader.manualClose({ id: original.id });
    const work = purpose === 'close' ? h.trader.idle() : h.signal(T0 + 1_000, 'down');
    await authorizing;
    const prepared = h.store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY)![0]!;
    assert.equal(prepared.pending?.purpose, purpose);
    if (purpose === 'close') assert.equal(prepared.tries, original.tries + 1);
    h.state.stopped = true;
    release();
    await work;

    h.state.stopped = false;
    const reopened = openVarLighterStore(path.join(h.dir, 'varlighter.sqlite'));
    try {
      const cold = h.build(reopened);
      if (purpose === 'flip') await cold.drive();
      const positions = cold.active();
      assert.equal(positions.length, 1);
      const [restored] = positions;
      assert.ok(restored);
      assert.deepEqual([restored.id, restored.accountHash, restored.side, restored.qty, restored.exitQty, restored.feesUsd],
        [original.id, original.accountHash, original.side, original.qty, original.exitQty, original.feesUsd]);
      assert.deepEqual([restored.pending, restored.tries, restored.closeNotSentTries ?? 0, restored.retryAt],
        [null, original.tries, original.closeNotSentTries ?? 0, original.retryAt]);
      assert.equal(restored.state, purpose === 'close' ? 'closing' : 'open');
      assert.deepEqual(cold.view().errors, {});
      assert.deepEqual(cold.view().paused, {});
      assert.equal(h.sent.length, 1, '只有已经成交的原始开仓单');
      assert.deepEqual(h.resolved, [], '冷恢复无需查询尚未发送的单号');
    } finally { reopened.close(); }
  });
}

for (const purpose of ['open', 'flip'] as const) {
  test(`准备失败时撤回 ${purpose} 意图的事务已记录暂停和退避`, async t => {
    const h = scalpExchange(t, 'http');
    h.trader.updateConfig({ limits: { maxConsecutiveErrors: 1 } }, () => SNDK_BIN);
    if (purpose === 'flip') await h.signal(T0, 'up');
    h.peer.authorize = async () => { throw new Error('模拟普通授权读数超时'); };
    let wasPending = false;
    const withdrawals: { errors: number; pause: string; retryAt: number }[] = [];
    const write = h.store.writeLiveTransaction;
    t.mock.method(h.store, 'writeLiveTransaction', (batch: () => void) => {
      write(batch);
      const positions = h.store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY) ?? [];
      const pending = positions.some(position => position.pending?.purpose === purpose);
      if (wasPending && !pending) {
        const runtime = h.store.state<ScalpRuntimeState>(SCALP_LIVE_RUNTIME_KEY)!;
        withdrawals.push({ errors: runtime.errors[h.key] ?? 0, pause: runtime.paused[h.key] ?? '',
          retryAt: purpose === 'open' ? runtime.cooldown[h.key] : positions[0]!.retryAt });
      }
      wasPending = pending;
    });
    await h.signal(T0 + 1_000, purpose === 'open' ? 'up' : 'down');
    assert.equal(withdrawals.length, 1);
    assert.equal(withdrawals[0]!.errors, 1);
    assert.match(withdrawals[0]!.pause, /连续 1 次/);
    assert.equal(withdrawals[0]!.retryAt, T0 + 2_000);
    assert.equal(h.sent.length, purpose === 'open' ? 0 : 1);
    assert.match(h.build().view().paused[h.key]!, /连续 1 次/);
  });
}

for (const source of ['venue', 'identity lookup', 'intent storage'] as const) {
  test(`开仓持续失败（${source}）按实际尝试计数，重启保留冷却和暂停`, async t => {
    const h = scalpExchange(t, 'http');
    let attempts = 0;
    if (source === 'venue') h.peer.reply = () => { attempts++; return { status: 429, body: {} }; };
    if (source === 'identity lookup') h.peer.authorize = async () => { attempts++; throw new Error('模拟授权查询不可用'); };
    if (source === 'intent storage') {
      const write = h.store.saveLiveState;
      t.mock.method(h.store, 'saveLiveState', (...args: Parameters<typeof write>) => {
        if (args[0] === SCALP_LIVE_ACTIVE_KEY && Array.isArray(args[1]) && args[1].some(pos => pos.pending)) {
          attempts++; throw new Error('模拟意图写入失败');
        }
        return write(...args);
      });
    }
    let trader = h.trader;
    for (let i = 0; i < 3; i++) {
      const at = T0 + i * 1_000;
      await h.signal(at, 'up', trader);
      assert.equal(attempts, i + 1);
      assert.equal(trader.view().errors[h.key], i + 1);
      assert.deepEqual(trader.active(), []);
      trader = h.build();
      await h.signal(at + 999, 'up', trader);
      assert.equal(attempts, i + 1);
    }
    await h.signal(T0 + 10_000, 'up', trader);
    assert.match(trader.view().paused[h.key]!, /连续 3 次/);
    assert.equal(attempts, 3);
    assert.equal(h.sent.length, source === 'venue' ? 3 : 0);
    assert.equal(h.resolved.length, 0);
  });
}

test('超过持仓时限后持续拒绝减仓，坚持只减原仓，十次尝试后转人工并停止发送', async t => {
  const h = scalpExchange(t, 'http');
  await h.signal(T0, 'up');
  const { id, qty, feesUsd } = h.trader.active()[0]!;
  h.peer.reply = () => ({ status: 429, body: {} });
  for (let i = 0; i <= 10; i++) {
    h.state.clock = h.state.accountAt = T0 + 60_000 + i * 5_000;
    h.setEntQuote('SNDK', 100, h.state.clock);
    await h.trader.drive();
    assert.equal(h.sent.length, 1 + Math.min(i + 1, 10));
  }
  assert.ok(h.sent.slice(1).every(x => x.order.action.orders[0]!.r && Number(x.order.action.orders[0]!.s) === qty));
  const restarted = h.build(), pos = restarted.active()[0]!;
  assert.deepEqual([pos.state, pos.id, pos.qty, pos.exitQty, pos.feesUsd], ['stuck', id, qty, 0, feesUsd]);
  await h.signal(T0 + 150_000, 'down', restarted);
  await restarted.drive();
  assert.equal(h.sent.length, 11);
});

test('反手收到 IOC 未撮合不累计失败；未知结果经原编号查到零成交只计一次，超时只减仓', async t => {
  const h = scalpExchange(t, 'http');
  await h.signal(T0, 'up');
  const { id, qty, feesUsd } = h.trader.active()[0]!;
  const fill = h.peer.reply;
  h.peer.reply = () => ({ status: 200, body: iocMiss() });
  for (let index = 0; index < 4; index++) {
    await h.signal(T0 + 1_000 + index * 10, 'down');
    assert.equal(h.trader.active()[0]!.retryAt, 0);
  }
  assert.equal(h.sent.length, 5);
  assert.deepEqual(h.trader.view().errors, {});
  h.peer.reply = () => ({ status: 503, body: {} });
  let target = h.trader;
  for (let i = 1; i <= 3; i++) {
    const at = T0 + 3_000 * i;
    await h.signal(at, 'down', target);
    const pending = target.active()[0]!.pending!;
    assert.equal(target.active()[0]!.retryAt, at + 2_000);
    assert.equal(target.view().errors[h.key], i);
    await h.signal(at + 1_999, 'down', target);
    assert.equal(h.sent.length, 5 + i);
    h.peer.query = () => ({ status: 'order', order: { status: 'canceled', order: {
      coin: 'io:SNDK', cloid: cloidOf(pending.clientId), side: 'A', origSz: String(pending.qty), sz: String(pending.qty),
    } } });
    target = h.build();
    h.state.clock = at + 2_000;
    await target.drive();
    assert.equal(h.resolved.at(-1), cloidOf(pending.clientId));
    assert.equal(target.view().errors[h.key], i);
    const pos = target.active()[0]!;
    assert.deepEqual([pos.id, pos.qty, pos.exitQty, pos.feesUsd, pos.pending, pos.retryAt], [id, qty, 0, feesUsd, null, at + 3_000]);
  }
  h.peer.reply = fill;
  h.state.clock = T0 + 60_000;
  await target.drive();
  assert.equal(h.sent.length, 9);
  assert.equal(h.sent.at(-1)!.order.action.orders[0]!.r, true);
  assert.equal(target.view().trades[0]!.reason, 'timeout');
});

test('正式引擎主槽测速与子账户剥头皮平仓共享签名者 nonce，同毫秒、回拨及换钥再换回均保持唯一', async t => {
  const h = scalpExchange(t, 'http');
  await h.signal(T0, 'up');
  const position = h.trader.active()[0]!;
  const store = openVarLighterStore(path.join(h.dir, 'nonce.sqlite'));
  store.setState(SCALP_LIVE_ACTIVE_KEY, [position], T0);
  const keys = createLiveKeysStore(h.dir);
  keys.set('entropy', { address: ENTROPY_ADDRESS, privateKey: SCALP_KEY });
  keys.set('entropy_scalp', h.sub);
  let now = T0 - 1_000;
  const orders: SignedOrder[] = [], marketSockets: SocketLike[] = [];
  const engine = createVarLighterEngine({
    store, liveKeys: keys, now: () => now, entropyExecWs: false,
    connect: url => {
      const socket: SocketLike = { readyState: 1, onopen: null, onclose: null, onmessage: null, onerror: null, send() {}, close() {} };
      if (url.includes('hyperliquid')) marketSockets.push(socket);
      return socket;
    },
    fetchImpl: async (url, init) => {
      if (url.includes('exchangeInfo')) return Response.json({ symbols: [] });
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/exchange')) {
        orders.push(body);
        return Response.json(body.vaultAddress ? statuses({ filled: { totalSz: body.action.orders[0].s, avgPx: '100' } }) : iocMiss());
      }
      if (body.type === 'metaAndAssetCtxs') return Response.json([
        { universe: ['io:TEST', 'io:SNDK'].map(name => ({ name, szDecimals: 2, growthMode: 'enabled' })), collateralToken: 0 },
        [0, 1].map(() => ({ markPx: '100', oraclePx: '100', funding: '0', openInterest: '1000' })),
      ]);
      if (body.type === 'userRole') return Response.json(body.user === SCALP_ADDRESS
        ? { role: 'subAccount', data: { master: ENTROPY_ADDRESS } } : { role: 'agent', data: { user: ENTROPY_ADDRESS } });
      if (body.type === 'extraAgents') return Response.json([SCALP_KEY, ENTROPY_KEY].map(pk => ({ address: addressOf(pk), name: 'test', validUntil: T0 + DAY_MS })));
      if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
      if (body.type === 'userAbstraction') return Response.json('disabled');
      throw new Error(`意外的请求 ${body.type}`);
    },
  });
  try {
    await engine.refreshCatalog(new AbortController().signal, 'entropy');
    engine.startStreams();
    for (const ws of marketSockets) {
      ws.onopen?.({});
      ws.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:SNDK', time: now, bbo: [{ px: '99.99', sz: '20', n: 1 }, { px: '100.01', sz: '20', n: 1 }] } }) });
    }
    const mainOrder = async () => {
      engine.views.orderBenchStart({ venue: 'entropy', symbol: 'SNDK', count: 1, confirmed: true });
      for (let turn = 0; turn < 100 && engine.views.orderBench().active; turn++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(engine.views.orderBench().history[0]?.status, 'completed');
    };
    now = T0;
    await mainOrder();
    engine.views.scalpClose({ id: position.id });
    await engine.scalp()!.idle();
    await mainOrder();
    now -= 500;
    await engine.views.liveKeys({ venue: 'entropy', address: ENTROPY_ADDRESS, privateKey: ENTROPY_KEY });
    await mainOrder();
    await engine.views.liveKeys({ venue: 'entropy', address: ENTROPY_ADDRESS, privateKey: SCALP_KEY });
    await mainOrder();
    assert.deepEqual(orders.map(o => [o.vaultAddress, o.nonce]),
      [[null, T0], [SCALP_ADDRESS, T0 + 1], [null, T0 + 2], [null, T0 - 500], [null, T0 + 3]]);
    orders.forEach((o, i) => assert.deepEqual(o.signature, signL1Action(o.action as PackValue, o.nonce, i === 3 ? ENTROPY_KEY : SCALP_KEY, true, o.vaultAddress ?? undefined)));
  } finally { engine.close(); }
});

test('预设模型、仅允许 Binance 美股领先校验与同 Entropy 合约互斥（400）', () => {
  assert.equal(SCALP_PRESETS.length, 6);
  const trailPreset = SCALP_PRESET_MAP.get('nvda_trail')!;
  assert.equal(trailPreset.params.exit, 'trail');
  assert.equal(trailPreset.params.trailBps, 6);
  assert.equal(trailPreset.params.maxHoldSec, 30);
  assert.equal('trailBps' in SCALP_PRESET_MAP.get('nvda_conservative_rev')!.params, false, '非 trail 预设不序列化 trailBps，保持回退兼容');
  assert.equal(recommendedScalpPreset('binance:SNDKUSDT|entropy:SNDK').id, 'sndk_balanced');
  assert.equal(recommendedScalpPreset('binance:NVDAUSDT|entropy:NVDA').id, 'nvda_conservative_rev');
  assert.equal(recommendedScalpPreset('binance:AAPLUSDT|entropy:AAPL').id, 'nvda_conservative_rev');

  assert.ok(parseScalpPairKey('binance:NVDAUSDT|entropy:NVDA'));
  assert.equal(parseScalpPairKey('lighter:SNDK|entropy:SNDK'), null);
  assert.equal(parseScalpPairKey('rh:SNDK|entropy:SNDK'), null);
  assert.equal(parseScalpPairKey('var:SNDK|entropy:SNDK'), null);
  assert.equal(parseScalpPairKey('entropy:SNDK|entropy:NVDA'), null);
  assert.equal(parseScalpPairKey('binance:NVDAUSDT|xyz:NVDA'), null);

  const p1 = SCALP_PRESET_MAP.get('sndk_impulse')!.params;
  const p2 = SCALP_PRESET_MAP.get('nvda_conservative_rev')!.params;
  const parsedOk = parseScalpLiveConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxOpen: 2, maxNotionalUsd: 1500 },
    pairs: {
      'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: 'sndk_impulse', ...p1 },
      'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: 'nvda_conservative_rev', ...p2 },
    },
  });
  assert.equal(parsedOk.pairs['binance:SNDKUSDT|entropy:SNDK']!.windowMs, 500);
  assert.equal(parsedOk.pairs['binance:NVDAUSDT|entropy:NVDA']!.exit, 'reverse');
  assert.equal('trailBps' in parsedOk.pairs['binance:NVDAUSDT|entropy:NVDA']!, false);
  const parsedTrail = parseScalpLiveConfig({
    on: true,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: 'nvda_trail', ...trailPreset.params } },
  });
  assert.deepEqual([parsedTrail.pairs['binance:NVDAUSDT|entropy:NVDA']!.exit, parsedTrail.pairs['binance:NVDAUSDT|entropy:NVDA']!.trailBps], ['trail', 6]);
  // 非 trail 改回序列化时主动剥离 trailBps，保证与 v0.173.0 回滚兼容。
  const strippedRev = parseScalpLiveConfig({
    on: true,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: 'custom', ...trailPreset.params, exit: 'reverse' } },
  });
  assert.equal('trailBps' in strippedRev.pairs['binance:NVDAUSDT|entropy:NVDA']!, false);
  assert.throws(() => parseScalpLiveConfig({
    on: true,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: 'custom', ...trailPreset.params, trailBps: 0.1 } },
  }), /回撤止盈阈值/);

  assert.throws(() => parseScalpLiveConfig({
    on: true,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...p1 } },
  }), /仅支持 Binance/);

  assert.throws(() => parseScalpLiveConfig({
    on: true,
    pairs: {
      'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...p1 },
      'binance:SNDKUSDC|entropy:SNDK': { enabled: true, presetId: 'rh_strict', ...p1 },
    },
  }), /同一 Entropy 合约 SNDK 只能启用一个剥头皮配对/);

  assert.throws(() => parseScalpLiveConfig({ on: true, limits: { maxOpen: 0 } }), /1 到 20/);
  assert.throws(() => parseScalpLiveConfig({ foo: 1 }), /未知字段/);

  const loaded = loadScalpLiveConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: {
      'lighter:SNDK|entropy:SNDK': { enabled: true, ...p1 },
      'binance:NVDAUSDT|entropy:NVDA': { enabled: false, ...p2 },
    },
  });
  assert.deepEqual(loaded.droppedPairs, ['lighter:SNDK|entropy:SNDK']);
  assert.equal(loaded.forcedOff, true);
  assert.equal(loaded.config.on, false);
  assert.ok(loaded.config.pairs['binance:NVDAUSDT|entropy:NVDA']);
});

test('剥头皮对账：异常快照重复、无效和断源均不确认，新快照仍对不上才停新仓', async t => {
  const { state, build } = setupScalpHarness(t);
  const trader = build(), preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true, limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params } },
  }, k => state.candidates.get(k));
  state.book.set('io:SNDK', 1);
  for (const [at, usable] of [
    [T0 + 20_000, true], [T0 + 20_000, true], [NaN, false], [T0 + 250_000, false], [null, false], [T0 + 20_000, false],
  ] as const) {
    state.accountAt = at;
    state.clock += 60_000;
    trader.tick();
    await trader.idle();
    assert.equal(trader.view().halt, null);
    if (usable) {
      assert.match(trader.pairBlocker(SNDK_BIN)?.reason ?? '', /存在未记录实仓或账实不符/);
    } else {
      assert.equal(trader.pairBlocker(SNDK_BIN)?.reason, 'Entropy 剥头皮账户读数不够新');
    }
  }
  state.clock += 60_000;
  state.accountAt = state.clock;
  trader.tick();
  await trader.idle();
  assert.match(trader.view().halt!, /与剥头皮记录对不上：Entropy io:SNDK/);
  assert.equal(state.sent.length, 0);
});

test('热路径触发开仓（绑定 entropy_scalp）、已跟上跳过、行情老化与 growthMode / 保证金拦截', async t => {
  const { store, state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, requireGrowthMode: true, maxQuoteAgeSec: 5 },
    pairs: {
      'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, notionalUsd: 500 },
      'binance:GOLDUSDT|entropy:GOLD': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, notionalUsd: 500 },
    },
  }, k => state.candidates.get(k));

  // 1. Entropy 已跟上超过 50% -> 不触发
  setLeadQuote('SNDKUSDT', 100.0, T0);
  setEntQuote('SNDK', 100.0, T0);
  setLeadQuote('SNDKUSDT', 100.15, T0 + 200);
  setEntQuote('SNDK', 100.08, T0 + 200);
  trader.onLeadTick(SNDK_BIN, T0 + 200);
  await settle();
  assert.equal(state.sent.length, 0, 'Entropy 已跟上不触发');

  // 2. growthMode=disabled 被拦
  setLeadQuote('GOLDUSDT', 100.0, T0 - 1_000);
  setEntQuote('GOLD', 100.0, T0 - 1_000);
  setLeadQuote('GOLDUSDT', 100.2, T0 + 200);
  setEntQuote('GOLD', 100.0, T0 + 200);
  trader.onLeadTick(GOLD_NOGROWTH, T0 + 200);
  await settle();
  assert.equal(state.sent.length, 0, '非 growthMode 禁止开新仓');
  assert.match(trader.view().lastSkip?.reason ?? '', /growthMode/);

  // 3. 盘口老化超过 maxQuoteAgeSec (5s) -> 跳过
  setEntQuote('SNDK', 100.0, T0 + 1000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 7000);
  trader.onLeadTick(SNDK_BIN, T0 + 7000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /有效期/);

  // 4. 可用余额不足含 5% 缓冲 -> 跳过（需要 500 / 0.95 = 526.3）
  state.clock = T0 + 10_000;
  state.accountAt = state.clock;
  state.available = 510;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 9_500);
  setEntQuote('SNDK', 100.0, T0 + 9_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 10_000);
  setEntQuote('SNDK', 100.0, T0 + 10_000);
  trader.onLeadTick(SNDK_BIN, T0 + 10_000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /5% 缓冲/);

  // 5. 余额充足且账户为非统一模式 disabled -> 绑定 entropy_scalp 发买单开多
  state.available = 2_000;
  trader.onLeadTick(SNDK_BIN, T0 + 10_000);
  await settle();
  assert.equal(state.sent.length, 1);
  const sent = state.sent[0]!;
  assert.equal(sent.side, 'buy');
  assert.equal(sent.reduceOnly, false);
  assert.ok(sent.clientId >= SCALP_CLIENT_ID_BASE);
  assert.equal(state.entropyFills, 1);
  assert.equal(state.orderLinks.length, 1);
  assert.equal(state.orderLinks[0]!.address, SCALP_ADDRESS, '成本关联必须归属 entropy_scalp 独立地址');
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.leadVenue, 'binance');
  assert.equal(trader.active()[0]!.accountHash, accountHashOf('entropy_scalp', ALL_KEYS));
  assert.equal(store.state<unknown>(SCALP_LIVE_CONFIG_KEY) !== null, true);
});

test('fail-closed 安全闸门：非统一账户（unified/portfolio/未知）、同地址、5% 价差保护与升级旧态清理', async t => {
  const { store, state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));

  // 1. fail-closed 非统一账户校验：unifiedAccount / portfolioMargin / null 均阻断开仓，default 与 disabled 放行
  state.clock = T0 + 1_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100, T0);
  setEntQuote('SNDK', 100, T0);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 1_000);
  setEntQuote('SNDK', 100, T0 + 1_000);

  for (const [badMode, expectedRe] of [['unifiedAccount', /unifiedAccount/], ['portfolioMargin', /portfolioMargin/], [null, /尚未确认/]] as const) {
    state.accountMode = badMode;
    trader.onLeadTick(SNDK_BIN, T0 + 1_000);
    await settle();
    assert.equal(state.sent.length, 0, `${String(badMode)} 禁止开新仓`);
    assert.match(trader.view().lastSkip?.reason ?? '', expectedRe);
  }

  // 2. 同地址保护：entropy_scalp 与主 entropy 同地址 -> 禁止开仓
  state.accountMode = 'default';
  state.keys = { ...ALL_KEYS, entropy_scalp: { address: ENTROPY_ADDRESS, privateKey: SCALP_KEY } };
  trader.onLeadTick(SNDK_BIN, T0 + 1_000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /独立主钱包/);

  // 3. 5% 实时价差保护（gap > 500 bps）阻断新开，恢复正常价差后允许开仓
  state.keys = { ...ALL_KEYS };
  state.clock = T0 + 3_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 106.0, T0 + 2_000);
  setEntQuote('SNDK', 100.0, T0 + 2_000);
  setLeadQuote('SNDKUSDT', 106.2, T0 + 3_000);
  setEntQuote('SNDK', 100.0, T0 + 3_000);
  trader.onLeadTick(SNDK_BIN, T0 + 3_000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /5% 保护阈值/);
  assert.match(trader.pairBlocker(SNDK_BIN)?.reason ?? '', /5% 保护阈值/);

  // 正常价差下在 default 模式成功开多
  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 4_000);
  setEntQuote('SNDK', 100.0, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100.0, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  assert.equal(state.sent.length, 1);

  // 4. 持仓期间账户切回 unifiedAccount（或 5% 价差拉宽）-> flip 自动降级为只减仓 reduceOnly 平仓，绝不阻断平仓！
  state.accountMode = 'unifiedAccount';
  state.clock = T0 + 7_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.2, T0 + 6_000);
  setEntQuote('SNDK', 100.0, T0 + 6_000);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 7_000);
  setEntQuote('SNDK', 100.0, T0 + 7_000);
  trader.onLeadTick(SNDK_BIN, T0 + 7_000);
  await settle();
  assert.equal(state.sent.length, 2);
  assert.equal(state.sent[1]!.reduceOnly, true, 'unifiedAccount 下 flip 自动降级为 reduceOnly 平仓且不阻断');
  assert.equal(trader.active().length, 0);

  // 5. 升级前遗留非 Binance 配置与活跃持仓启动兜底
  const legDir = makeTempDir('dex-scalp-legacy-');
  const legStore = openVarLighterStore(path.join(legDir, 's.sqlite'));
  t.after(() => { legStore.close(); removeTempDir(legDir); });
  legStore.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, ...baseParams }, [SNDK_BIN.pairKey]: { enabled: false, ...baseParams } },
  }, T0);
  legStore.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'legacy-1', pairKey: 'lighter:SNDK|entropy:SNDK', symbol: 'SNDK', leadVenue: 'lighter', leadSymbol: 'SNDK', leadMarketId: 101,
    entropySymbol: 'io:SNDK', entropyCode: 'SNDK', entropyMarketId: 1, accountHash: accountHashOf('entropy', ALL_KEYS)!,
    market: SNDK_BIN.entropy.market, side: 'buy', state: 'open', openedAt: T0, updatedAt: T0, qty: 3, entryQuote: 300,
    exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 300, limitBps: 2, maxHoldSec: 300, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 5, presetId: 'sndk_balanced' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  }], T0);
  const legTrader = build(legStore);
  assert.equal(legTrader.config().on, false, '升级遗留配置存在已启用旧配对时必须关闭总开关');
  assert.equal(legTrader.config().pairs['lighter:SNDK|entropy:SNDK'], undefined);
  assert.ok(legTrader.view().halt, '检测到旧版活跃持仓必须自动停机');
  assert.equal(legTrader.active()[0]!.state, 'stuck');
  assert.equal(legTrader.venueInUse('entropy_scalp'), false, '遗留旧持仓不阻塞移除 entropy_scalp 凭据');
  legTrader.dismiss({ id: 'legacy-1', confirm: 'DISMISS' });
  legTrader.resume();
  assert.equal(legTrader.active().length, 0);
  assert.equal(legTrader.view().halt, null);
});

test('平仓模式（reverse / timeout 无 tick 定时平仓）与 flip 4 分支及禁开自动降级', async t => {
  const { state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, exit: 'flip', maxHoldSec: 10, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));

  state.clock = T0 + 1_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0);
  setEntQuote('SNDK', 100.0, T0);
  setLeadQuote('SNDKUSDT', 100.12, T0 + 1_000);
  setEntQuote('SNDK', 100.0, T0 + 1_000);
  trader.onLeadTick(SNDK_BIN, T0 + 1_000);
  await settle();
  const priorQty = state.sent[0]!.qty;

  // 1. flip 零成交（IOC 正常没对上）
  state.clock = T0 + 2_500;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成', iocMiss: true, confirmAt: state.clock } });
  setLeadQuote('SNDKUSDT', 100.15, T0 + 1_500);
  setEntQuote('SNDK', 100.02, T0 + 1_500);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 2_500);
  setEntQuote('SNDK', 100.02, T0 + 2_500);
  trader.onLeadTick(SNDK_BIN, T0 + 2_500);
  await settle();
  assert.equal(state.sent[1]!.qty, priorQty * 2);
  assert.equal(trader.active()[0]!.side, 'buy');
  assert.equal(trader.active()[0]!.exitQty, 0);
  assert.equal(trader.active()[0]!.retryAt, 0, 'flip 的 IOC 没对上后不再等待');

  // 1b. 零成交回报后 100 毫秒内的下一条信号立即重发（不再等 1 秒），仍是 2 倍数量、同一时刻只有一笔在途
  state.clock = T0 + 2_600;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所没有受理（HTTP 429）', confirmAt: state.clock } });
  setLeadQuote('SNDKUSDT', 100.0, T0 + 2_600);
  setEntQuote('SNDK', 100.02, T0 + 2_600);
  trader.onLeadTick(SNDK_BIN, T0 + 2_600);
  await settle();
  assert.equal(state.sent.length, 3, 'flip 零成交后的下一条信号立即重发');
  assert.equal(state.sent[2]!.qty, priorQty * 2);
  assert.equal(trader.active()[0]!.side, 'buy');
  assert.equal(trader.active()[0]!.exitQty, 0);

  // 1c. 上一笔是交易所没有受理（限流等拒单，不带 iocMiss）：仍等 1 秒，期间满足条件的信号不发单，到点后才重发
  assert.equal(trader.active()[0]!.retryAt, T0 + 3_600, '拒单后保留 1 秒等待');
  state.clock = T0 + 2_700;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 2_700);
  setEntQuote('SNDK', 100.02, T0 + 2_700);
  trader.onLeadTick(SNDK_BIN, T0 + 2_700);
  await settle();
  assert.equal(state.sent.length, 3, '拒单后的 1 秒内不重发');
  state.clock = T0 + 3_800;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: '未成交：Insufficient margin', confirmAt: state.clock } });
  setLeadQuote('SNDKUSDT', 100.15, T0 + 2_800);
  setEntQuote('SNDK', 100.02, T0 + 2_800);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 3_800);
  setEntQuote('SNDK', 100.02, T0 + 3_800);
  trader.onLeadTick(SNDK_BIN, T0 + 3_800);
  await settle();
  assert.equal(state.sent.length, 4, '等待到点后重发');
  assert.equal(trader.active()[0]!.retryAt, T0 + 4_800, '单笔 error 但不是 IOC 没对上（保证金不足等）同样保留 1 秒');

  // 2. flip 部分成交
  state.clock = T0 + 4_900;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 2, avgPrice: 100.02, note: '部分成交', confirmAt: state.clock } });
  setLeadQuote('SNDKUSDT', 100.15, T0 + 3_900);
  setEntQuote('SNDK', 100.02, T0 + 3_900);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 4_900);
  setEntQuote('SNDK', 100.02, T0 + 4_900);
  trader.onLeadTick(SNDK_BIN, T0 + 4_900);
  await settle();
  assert.equal(trader.active()[0]!.exitQty, 2);
  assert.equal(trader.active()[0]!.retryAt, 0, 'flip 部分成交后不再等待');

  // 2b. 部分成交回报后 100 毫秒内的下一条信号立即重发：数量 = 旧仓剩余 + 新开仓，零成交后旧仓不变
  const sentBefore = state.sent.length;
  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成', iocMiss: true, confirmAt: state.clock } });
  setLeadQuote('SNDKUSDT', 100.0, T0 + 5_000);
  setEntQuote('SNDK', 100.02, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  assert.equal(state.sent.length, sentBefore + 1, 'flip 部分成交后的下一条信号立即重发');
  assert.equal(state.sent.at(-1)!.reduceOnly, false);
  assert.ok(Math.abs(state.sent.at(-1)!.qty - (priorQty * 2 - 2)) < 1e-9, '重发数量 = 旧仓剩余（已平掉 2）+ 新开仓');
  assert.equal(trader.active()[0]!.side, 'buy');
  assert.equal(trader.active()[0]!.exitQty, 2);

  // 3. flip 完整反手
  const rem = Number((trader.active()[0]!.qty - trader.active()[0]!.exitQty).toFixed(2));
  state.clock = T0 + 6_500;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.15, T0 + 5_500);
  setEntQuote('SNDK', 100.02, T0 + 5_500);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 6_500);
  setEntQuote('SNDK', 100.02, T0 + 6_500);
  trader.onLeadTick(SNDK_BIN, T0 + 6_500);
  await settle();
  assert.equal(trader.active()[0]!.side, 'sell');
  assert.equal(trader.view().trades[0]!.reason, 'flip');
  assert.ok(trader.view().trades[0]!.qty >= rem - 0.01);

  // 4. 关开关降级平仓
  trader.updateConfig({ on: false }, k => state.candidates.get(k));
  state.clock = T0 + 8_500;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 7_500);
  setEntQuote('SNDK', 100.0, T0 + 7_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 8_500);
  setEntQuote('SNDK', 100.0, T0 + 8_500);
  trader.onLeadTick(SNDK_BIN, T0 + 8_500);
  await settle();
  assert.equal(state.sent.at(-1)!.reduceOnly, true);
  assert.equal(trader.active().length, 0);

  // 5. timeout 平仓
  trader.updateConfig({ on: true }, k => state.candidates.get(k));
  state.clock = T0 + 20_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 19_000);
  setEntQuote('SNDK', 100.0, T0 + 19_000);
  setLeadQuote('SNDKUSDT', 100.15, T0 + 20_000);
  setEntQuote('SNDK', 100.0, T0 + 20_000);
  trader.onLeadTick(SNDK_BIN, T0 + 20_000);
  await settle();
  state.clock = T0 + 31_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.05, T0 + 31_000);
  await trader.drive();
  assert.equal(trader.active().length, 0);
  assert.equal(trader.view().trades[0]!.reason, 'timeout');
});

test('R3 故障路径：写盘失败不发单、重启 unknown 查单与账户差核对、beforeSend 回滚、503 状态保护', async t => {
  const { store, state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);

  // 1. 写库失败不发单
  store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...SCALP_PRESET_MAP.get('sndk_balanced')!.params, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, T0);
  const badTrader = createScalpTrader({
    store: { ...store, writeLiveTransaction: () => { throw new Error('disk full'); } } as never,
    keys: { read: () => ({ keys: state.keys, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: true }), accounts: () => ({}), set: () => {}, remove: () => {} },
    now: () => state.clock,
    log: () => {},
    trader: () => ({ async place() { throw new Error('MUST_NOT_SEND'); }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    venueProblem: () => null,
    candidateOf: k => state.candidates.get(k),
    leadQuoteAt: (s, at) => (state.leadHistory.get(s) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    entropyQuoteAt: (l, at) => (state.entHistory.get(l.symbol) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: state.clock, snapshot: { collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] } as never }),
    readAccount: async () => ({ collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] } as never),
    signalFor: () => new AbortController().signal,
  });
  setLeadQuote('SNDKUSDT', 100, T0);
  setEntQuote('SNDK', 100, T0);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 200);
  setEntQuote('SNDK', 100, T0 + 200);
  state.clock = T0 + 200;
  badTrader.onLeadTick(SNDK_BIN, T0 + 200);
  await settle();
  assert.equal(badTrader.active().length, 0);

  // 2. 重启后 unknown 查单与账户差核对（独立账户下不再混入双腿预期）
  const trader = build();
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...SCALP_PRESET_MAP.get('sndk_balanced')!.params, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, k => state.candidates.get(k));

  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '网络抖动' }, real: order => order.qty });
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  assert.equal(trader.active()[0]!.state, 'opening');

  const rebooted = build();
  // P1-7：未满 ORDER_EXPIRY_MS.entropy（60s）前不得按账户差额结单
  state.clock = T0 + 26_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '交易所查询暂时超时' });
  await rebooted.drive();
  assert.equal(state.sent.length, 1);
  assert.equal(state.resolved.length, 1);
  assert.equal(rebooted.active()[0]!.state, 'opening', '未满 ORDER_EXPIRY_MS.entropy 前保持 opening');

  // 过有效期仍不能仅凭账户持仓增量认领。原号核实成交后再推进。
  state.clock = T0 + 5_000 + 61_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '交易所查询暂时超时' });
  await rebooted.drive();
  assert.equal(state.sent.length, 1);
  assert.equal(state.resolved.length, 2);
  assert.equal(rebooted.active()[0]!.state, 'opening');
  assert.equal(rebooted.active()[0]!.pending?.clientId, state.sent[0]!.clientId);
  state.clock += 5_000;
  state.resolveQueue.push({ kind: 'done', filledQty: state.sent[0]!.qty, avgPrice: null, note: '原号确认' });
  await rebooted.drive();
  assert.equal(state.sent.length, 1);
  assert.equal(rebooted.active()[0]!.state, 'open');

  // 3. 超期 unknown -> stuck -> DISMISS -> resume
  state.clock += 1_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '一直不明' }, real: 0 });
  rebooted.manualClose({ id: rebooted.active()[0]!.id });
  await settle();
  state.clock = T0 + 27_000 + 16 * 60_000;
  state.readFails = true;
  // P1-31：冷重启单次/二次查单失败不得立即判 stuck，须连续 >=3 次非中止未知核对才判 stuck
  state.resolveQueue.push({ kind: 'unknown', reason: '查不到' });
  await rebooted.drive();
  assert.equal(rebooted.active()[0]!.state, 'closing', '第 1 次查单失败不得直接判 stuck');
  state.clock += 5_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '查不到' });
  await rebooted.drive();
  assert.equal(rebooted.active()[0]!.state, 'closing', '第 2 次查单失败不得直接判 stuck');
  state.clock += 5_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '查不到' });
  await rebooted.drive();
  const stuckPos = rebooted.active()[0]!;
  assert.equal(stuckPos.state, 'stuck');
  assert.throws(() => rebooted.resume(), /人工核对/);
  rebooted.dismiss({ id: stuckPos.id, confirm: 'DISMISS' });
  assert.throws(() => rebooted.resume(), /快照缺失或已过期|净持仓与剥头皮记录不一致/);
  state.book.clear();
  state.readFails = false;
  state.accountAt = state.clock;
  rebooted.resume();
  assert.equal(rebooted.active().length, 0);
  assert.equal(rebooted.view().halt, null);

  // 4. beforeSend 拦截 notSent + 503 写盘失败回滚
  const dir2 = makeTempDir('dex-scalp-notsent-');
  const store2 = openVarLighterStore(path.join(dir2, 'varlighter.sqlite'));
  t.after(() => { store2.close(); removeTempDir(dir2); });
  let clock2 = T0, avail2 = 1000, exchangeHit = 0, monoTick = 1000;
  const qLead = new Map<string, Top[]>(), qEnt = new Map<string, Top[]>(), links: unknown[] = [];
  const keysStore2: LiveKeysStore = {
    read: () => { monoTick += 5; return { keys: ALL_KEYS, problem: null }; },
    view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: true }),
    accounts: () => ({ entropy_scalp: { address: SCALP_ADDRESS } }),
    set: () => {}, remove: () => {},
  };
  let onAgent: (() => void) | null = null;
  const mockFetch2: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string };
      if (body.type === 'userRole') { onAgent?.(); onAgent = null; return Response.json({ role: 'agent', data: { user: SCALP_ADDRESS } }); }
      if (body.type === 'extraAgents') return Response.json([{ address: addressOf(SCALP_KEY), name: 'offline', validUntil: 4_102_444_800_000 }]);
      if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
    }
    if (u.includes('hyperliquid.xyz/exchange')) {
      exchangeHit += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { action?: { orders?: { s?: string }[] } };
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: body?.action?.orders?.[0]?.s ?? '4.99', avgPx: '100' } }] } } });
    }
    return Response.json({ ok: true });
  };
  const entTrader = createEntropyTrader({ key: ALL_KEYS.entropy_scalp!, dex: 'io', fetchImpl: mockFetch2, now: () => clock2, monoNow: () => monoTick });
  const t2 = createScalpTrader({
    stopped: () => false,
    store: store2,
    keys: keysStore2,
    now: () => clock2,
    monoNow: () => monoTick,
    log: () => {},
    trader: () => entTrader,
    venueProblem: () => null,
    candidateOf: k => (k === SNDK_BIN.pairKey ? SNDK_BIN : undefined),
    leadQuoteAt: (s, at) => (qLead.get(s) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    entropyQuoteAt: (l, at) => (qEnt.get(l.symbol) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock2, snapshot: { collateral: avail2, available: avail2, accountMode: 'disabled', positions: [] } as AccountSnapshot }),
    readAccount: async () => ({ collateral: avail2, available: avail2, accountMode: 'disabled', positions: [] } as AccountSnapshot),
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { links.push(info); },
  });
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  t2.updateConfig({ on: true, pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...baseParams, notionalUsd: 500 } } }, k => (k === SNDK_BIN.pairKey ? SNDK_BIN : undefined));
  qLead.set('SNDKUSDT', [{ bid: 99.99, ask: 100.01, at: clock2 - 1_000 }, { bid: 100.19, ask: 100.21, at: clock2 }]);
  qEnt.set('SNDK', [{ bid: 99.99, ask: 100.01, at: clock2 - 1_000 }, { bid: 99.99, ask: 100.01, at: clock2 }]);
  onAgent = () => { avail2 = 100; };
  t2.onLeadTick(SNDK_BIN, clock2);
  await new Promise(resolve => setImmediate(resolve));
  await t2.idle();
  assert.equal(exchangeHit, 0);
  assert.equal(t2.active().length, 0);
  assert.equal(links.length, 0);

  // 正常开仓并在 manualClose 时触发 503
  clock2 += 2_000; avail2 = 1_000;
  qLead.set('SNDKUSDT', [{ bid: 99.99, ask: 100.01, at: clock2 - 1_000 }, { bid: 100.19, ask: 100.21, at: clock2 }]);
  qEnt.set('SNDK', [{ bid: 99.99, ask: 100.01, at: clock2 - 1_000 }, { bid: 99.99, ask: 100.01, at: clock2 }]);
  t2.onLeadTick(SNDK_BIN, clock2);
  await new Promise(resolve => setImmediate(resolve));
  await t2.idle();
  assert.equal(exchangeHit, 1);
  assert.ok((t2.active()[0]!.orders[0]!.prepMs ?? 0) >= 5);
  const origTx = store2.writeLiveTransaction.bind(store2);
  let failTx = true;
  store2.writeLiveTransaction = fn => { if (failTx) throw new Error('busy'); return origTx(fn); };
  assert.throws(() => t2.manualClose({ id: t2.active()[0]!.id }), (err: unknown) => err instanceof LiveError && err.status === 503);
  failTx = false;
  assert.deepEqual(t2.manualClose({ id: t2.active()[0]!.id }), { ok: true });
  await t2.idle();
  assert.equal(t2.active().length, 0);
});

test('引擎集成：entropy_scalp 凭据隔离、无双腿互斥、Binance 美股视图与只读/MCP 全链路', async t => {
  const dir = makeTempDir('dex-scalp-eng-');
  const tickFile = path.join(dir, 'ticks.sqlite');
  const engStore = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  // 一笔带成交明细的历史成交：视图按自编号补出撮合时刻与延时拆分（第 53 节）。
  const seedClientId = SCALP_CLIENT_ID_BASE + 7;
  engStore.setState(SCALP_LIVE_HISTORY_KEY, [{
    id: 'seed-1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA', side: 'buy',
    openedAt: T0 - 60_000, closedAt: T0 - 50_000, qty: 1, entryPrice: 180, exitPrice: 180.1, notionalUsd: 180, grossUsd: 0.1, feesUsd: 0.03, netUsd: 0.07, netBps: 3.9,
    reason: 'close', estimated: false,
    orders: [{
      role: 'open', side: 'buy', clientId: seedClientId, qty: 1, filledQty: 1, expectedPrice: 180, limitPrice: 180.04, avgPrice: 180, slippageBps: 0,
      leadMoveBps: 6, signalAt: T0 - 60_701, sentAt: T0 - 60_700, ackAt: T0 - 60_000, confirmAt: T0 - 60_000, confirmSource: 'sync', status: 'filled', prepMs: 3, httpMs: 700,
    }],
  }], T0);
  // 成交的交易所时间比本机发单时刻早 2 秒（本机时钟偏快）：查询起点往前留了一分钟，仍要取得到。
  engStore.upsertEntropyFills([{
    accountHash: entropyAccountHashOf(SCALP_ADDRESS), tid: 1, oid: 1, cloid: cloidOf(seedClientId), time: T0 - 62_700, coin: 'io:NVDA', side: 'B', dir: 'Open Long',
    crossed: true, px: 180, sz: 1, notionalUsd: 180, feeUsd: 0.015, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: null, livePositionId: null, livePurpose: null,
    assumedFeeBps: null, catalogFeeBps: null, deployerFeeScale: null, growthMode: null, hlCrossRate: null, hlReferralDiscount: null, hlStakingDiscount: null, hypePriceUsd: null,
    recordedAt: T0,
  }]);
  let engineRef: { close(): void } | null = null;
  t.after(() => { engineRef?.close(); removeTempDir(dir); });
  let keysMem: LiveKeys = {
    lighter: ALL_KEYS.lighter,
    rh: ALL_KEYS.rh,
    entropy: ALL_KEYS.entropy,
  };
  let hlMode = 'disabled';
  const binanceSockets: FakeSocket[] = [];
  const hlSockets: FakeSocket[] = [];
  class FakeSocket implements SocketLike {
    readyState = 1;
    sent: Record<string, unknown>[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
    close() { this.readyState = 3; }
  }
  const ackBinance = (ws: FakeSocket): void => {
    ws.onmessage?.({ data: JSON.stringify({ result: null, id: ws.sent[0]!.id }) });
  };
  const fetchMock: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('fapi/v1/exchangeInfo')) {
      return Response.json({
        symbols: [
          { symbol: 'NVDAUSDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' },
          { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT' },
        ],
      });
    }
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string; user?: string; dex?: string };
      if (body.type === 'userRole') {
        const isScalp = body.user?.toLowerCase() === addressOf(SCALP_KEY).toLowerCase();
        return Response.json({ role: 'agent', data: { user: isScalp ? SCALP_ADDRESS : ENTROPY_ADDRESS } });
      }
      if (body.type === 'extraAgents') {
        const isScalp = body.user?.toLowerCase() === SCALP_ADDRESS.toLowerCase();
        return Response.json([{ address: isScalp ? addressOf(SCALP_KEY) : addressOf(ENTROPY_KEY), name: 'offline', validUntil: 4_102_444_800_000 }]);
      }
      if (body.type === 'userAbstraction') return Response.json(hlMode);
      if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '600', totalMarginUsed: '0' }, withdrawable: '600', assetPositions: [] });
      if (body.type === 'spotClearinghouseState') return Response.json({ balances: [] });
      if (body.type === 'metaAndAssetCtxs') {
        return Response.json([
          { universe: [{ name: 'io:NVDA', szDecimals: 2, maxLeverage: 5, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '180.0', oraclePx: '180.0', funding: '0', openInterest: '1000' }],
        ]);
      }
    }
    if (u.includes('orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [{ symbol: 'NVDA', market_id: 112, market_type: 'perp', supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', last_trade_price: 180, status: 'active' }],
      });
    }
    return Response.json({ ok: true });
  };

  const engine = createVarLighterEngine({
    store: engStore,
    tickStoreFile: tickFile,
    now: () => T0,
    fetchImpl: fetchMock,
    connect: url => {
      const ws = new FakeSocket();
      if (url.includes('binance.com')) binanceSockets.push(ws);
      else if (url.includes('hyperliquid.xyz')) hlSockets.push(ws);
      return ws;
    },
    liveKeys: {
      read: () => ({ keys: keysMem, problem: null }),
      view: () => ({
        lighter: Boolean(keysMem.lighter),
        rh: Boolean(keysMem.rh),
        entropy: Boolean(keysMem.entropy),
        entropy_scalp: Boolean(keysMem.entropy_scalp),
      }),
      accounts: () => ({
        ...(keysMem.entropy ? { entropy: { address: keysMem.entropy.address } } : {}),
        ...(keysMem.entropy_scalp ? { entropy_scalp: { address: keysMem.entropy_scalp.address } } : {}),
      }),
      set: (venue, value) => {
        if (venue === 'entropy_scalp') keysMem = { ...keysMem, entropy_scalp: value as LiveKeys['entropy_scalp'] };
        else if (venue === 'entropy') keysMem = { ...keysMem, entropy: value as LiveKeys['entropy'] };
      },
      remove: venue => { const copy = { ...keysMem }; delete copy[venue]; keysMem = copy; },
    },
    signerProblem: () => null,
    traders: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock' }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS } }, problem: null }),
  });
  engineRef = engine;
  await engine.refreshCatalog(new AbortController().signal, 'lighter');
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  engine.startStreams();
  const hlWs = hlSockets.at(-1);
  if (hlWs) {
    hlWs.onopen?.({});
    hlWs.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: T0, bbo: [{ px: '179.95', sz: '10', n: 1 }, { px: '180.05', sz: '10', n: 1 }] } }) });
  }

  const views = varLighterViews({ engine, error: null });

  // 1. 禁止把 entropy_scalp 配成与主 Entropy 相同的主钱包地址 -> 400
  const sameRes = await routePage(views, { method: 'POST', path: 'live/keys', query: [], body: { venue: 'entropy_scalp', address: ENTROPY_ADDRESS, privateKey: SCALP_KEY } }, () => {});
  assert.equal(sameRes.status, 400);

  // 2. 录入独立主钱包 entropy_scalp -> 200，触发 Binance Scalp Feed 拉取目录并刷新账本
  const setScalp = await routePage(views, { method: 'POST', path: 'live/keys', query: [], body: { venue: 'entropy_scalp', address: SCALP_ADDRESS, privateKey: SCALP_KEY } }, () => {});
  assert.equal(setScalp.status, 200);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await engine.refreshAccounts(() => new AbortController().signal);

  const viewRes = await routePage(views, { method: 'GET', path: 'scalp', query: [], body: null }, () => {});
  assert.equal(viewRes.status, 200);
  const scalpBody = viewRes.body as {
    config: { on: boolean }; presets: unknown[];
    leadFeed: { catalogOkAt: number | null; targetCount: number; subscribedCount: number; connected: boolean; connections?: number; targetConnections?: number };
    account: { configured: boolean; sameAsMain: boolean; isNonUnified: boolean; accountMode: string | null };
    candidates: { pairKey: string; lead: { venue: string; symbol: string; stale: boolean; subscribed?: boolean } }[];
    venueNames: Record<string, string>;
  };
  assert.equal(scalpBody.presets.length, 6);
  const statBody = viewRes.body as unknown as {
    stats: { historyTrades: number; all: { orders: { sent: number; filled: number }; latency: { httpMs: { p50: number | null }; sendToMatchMs: unknown; matchToAckMs: { p50: number | null } } }; byPair: Record<string, unknown> };
    trades: { id: string; orders: { matchedAt: number | null; sendToMatchMs: number | null; matchToAckMs: number | null }[] }[];
  };
  assert.equal(statBody.stats.historyTrades, 1);
  assert.equal(statBody.stats.all.orders.sent, 1);
  assert.equal(statBody.stats.all.latency.httpMs.p50, 700);
  assert.deepEqual(statBody.stats.all.latency.sendToMatchMs, { n: 1, p50: -2000, p90: -2000, max: -2000 });
  assert.equal(statBody.stats.all.latency.matchToAckMs.p50, 2700);
  assert.deepEqual(Object.keys(statBody.stats.byPair), ['binance:NVDAUSDT|entropy:NVDA']);
  assert.equal(statBody.trades[0]!.orders[0]!.matchedAt, T0 - 62_700, '成交时刻早于最早发单时刻也取得到');
  assert.equal(statBody.trades[0]!.orders[0]!.sendToMatchMs, -2000);
  assert.equal(Object.keys(viewRes.body as object).at(-1), 'trades', '成交明细排在应答最后');
  assert.ok(scalpBody.leadFeed.catalogOkAt !== null);
  assert.equal(binanceSockets.length, 0, '总开关关且无持仓时不打开 Binance WS');
  assert.equal(scalpBody.leadFeed.subscribedCount, 0);
  assert.equal(scalpBody.leadFeed.targetConnections, 0);
  assert.equal(scalpBody.leadFeed.connected, false);
  assert.equal(scalpBody.account.configured, true);
  assert.equal(scalpBody.account.sameAsMain, false);
  assert.equal(scalpBody.account.isNonUnified, true);
  assert.equal(scalpBody.venueNames.binance, 'Binance 美股永续');
  assert.ok(scalpBody.candidates.some(c => c.pairKey === 'binance:NVDAUSDT|entropy:NVDA' && c.lead.venue === 'binance' && c.lead.subscribed === false && c.lead.stale === false));

  // 3. 启用剥头皮 binance:NVDAUSDT|entropy:NVDA -> 200，立即建立 3 路竞速 WS 订阅 NVDAUSDT
  const cfg = await routePage(views, { method: 'POST', path: 'scalp/config', query: [], body: {
    on: true,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 } },
  } }, () => {});
  assert.equal(cfg.status, 200);
  assert.equal(binanceSockets.length, 3, '启用实盘配对后建立 3 路并行竞速连接');
  for (const ws of binanceSockets) ws.onopen?.({});
  const pendingScalp = (await routePage(views, { method: 'GET', path: 'scalp', query: [], body: null }, () => {})).body as typeof scalpBody;
  assert.equal(pendingScalp.leadFeed.subscribedCount, 0);
  assert.equal(pendingScalp.candidates[0]!.lead.subscribed, false);
  assert.equal(pendingScalp.candidates[0]!.lead.stale, false);
  for (const ws of binanceSockets) ackBinance(ws);
  const activeScalp = (await routePage(views, { method: 'GET', path: 'scalp', query: [], body: null }, () => {})).body as typeof scalpBody;
  assert.equal(activeScalp.leadFeed.connected, true);
  assert.equal(activeScalp.leadFeed.connections, 3);
  assert.equal(activeScalp.leadFeed.targetConnections, 3);
  assert.equal(activeScalp.leadFeed.subscribedCount, 1);
  assert.equal(activeScalp.candidates[0]!.lead.subscribed, true);
  for (const ws of binanceSockets) {
    assert.deepEqual(ws.sent, [{ method: 'SUBSCRIBE', params: ['nvdausdt@bookTicker'], id: ws.sent[0]!.id }]);
  }

  // 4. 账户隔离后：主 Entropy 账户的双腿实盘 / 自适应套利 / 测速 与 entropy_scalp 同标的不再互斥！
  const liveOk = await routePage(views, { method: 'POST', path: 'live/settings', query: [], body: {
    on: true,
    pairs: ['lighter:NVDA|entropy:NVDA'],
    limits: DEFAULT_LIVE_SETTINGS.limits,
  } }, () => {});
  assert.equal(liveOk.status, 200);
  const benchOk = await routePage(views, { method: 'POST', path: 'order-bench/start', query: [], body: {
    venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, offsetBps: 300, note: 't', confirmed: true,
  } }, () => {});
  assert.equal(benchOk.status, 200);
  await routePage(views, { method: 'POST', path: 'order-bench/stop', query: [], body: {} }, () => {});

  // 5. 详情页关联 scalpBacktestKey 与默认剥头皮净费率（无快照回退目录 -0.27），accounts 展示 entropy_scalp，readiness 纳入准备检查
  const detail = await engine.views.symbolAsync('lighter:NVDA|entropy:NVDA', 24, 100);
  assert.equal(detail.scalpBacktestKey, 'binance:NVDAUSDT|entropy:NVDA');
  assert.ok(Math.abs((detail.scalpFeeBps ?? 0) - (-0.27)) < 1e-12, '无快照时 SymbolView.scalpFeeBps 回退目录 130% 净费率 -0.27');
  const accts = engine.views.accounts({ trades: 10, funding: 10, points: 0 });
  assert.equal(accts.venues.find(v => v.venue === 'entropy_scalp')?.name, 'Entropy 剥头皮');
  assert.ok(engine.views.readiness().items.some(i => i.key === 'accounts' && i.detail.includes('Entropy 剥头皮')));

  // 6. ticksPage 与只读 MCP 路由验证
  const ticks = openTickStore(tickFile);
  ticks.appendTicks([
    ['binance:NVDAUSDT', T0 * TICK_SEQ, 179.9, 180.1],
    ['entropy:NVDA', T0 * TICK_SEQ, 179.9, 180.1],
  ]);
  ticks.close();
  assert.equal(engine.views.ticks('binance:NVDAUSDT|entropy:NVDA', 'binance', null, 10).leg, 'binance:NVDAUSDT');
  assert.equal(engine.views.ticks('binance:NVDAUSDT|entropy:NVDA', 'b', null, 10).leg, 'entropy:NVDA');
  assert.equal(readTokenAllows(new URL('/api/varlighter/scalp', 'http://x')), true);
  assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/config', 'http://x')), false);

  const vlTool = TOOLS.find(tool => tool.name === 'varlighter')!;
  let mcpPath = '';
  await vlTool.run({ view: 'scalp' }, Object.assign(async (p: string) => { mcpPath = p; return viewRes.body; }, { source: { origin: 'http://127.0.0.1:1' } as never }), null);
  assert.equal(mcpPath, '/api/varlighter/scalp');

  // 6b. 关掉剥头皮总开关后（且无持仓），3 路 Binance WS 自动断开
  const cfgOff = await routePage(views, { method: 'POST', path: 'scalp/config', query: [], body: {
    on: false,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 } },
  } }, () => {});
  assert.equal(cfgOff.status, 200);
  assert.ok(binanceSockets.every(ws => ws.readyState === 3), '关闭总开关且无持仓后关闭全部 Binance WS');
  const offScalp = (await routePage(views, { method: 'GET', path: 'scalp', query: [], body: null }, () => {})).body as typeof scalpBody;
  assert.equal(offScalp.leadFeed.connected, false);
  assert.equal(offScalp.leadFeed.targetConnections, 0);
  assert.equal(offScalp.leadFeed.subscribedCount, 0);

  // 7. 存在活跃 entropy_scalp 持仓时，仅拦截更换/移除 entropy_scalp，不拦截主 entropy！
  const posDir = makeTempDir('dex-scalp-lock2-');
  const posStore = openVarLighterStore(path.join(posDir, 's.sqlite'));
  posStore.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'active-nvda-1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', leadSymbol: 'NVDAUSDT', leadMarketId: null,
    entropySymbol: 'io:NVDA', entropyCode: 'NVDA', entropyMarketId: 0, accountHash: accountHashOf('entropy_scalp', ALL_KEYS)!,
    market: makeMarket('NVDA', 0), side: 'buy', state: 'open', openedAt: T0, updatedAt: T0, qty: 2, entryQuote: 360,
    exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 360, limitBps: 2, maxHoldSec: 300, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 5, presetId: 'nvda_conservative_rev' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  } satisfies ScalpLivePosition], T0);
  const eng2 = createVarLighterEngine({
    store: posStore, now: () => T0, fetchImpl: fetchMock,
    liveKeys: {
      read: () => ({ keys: ALL_KEYS, problem: null }),
      view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: true }),
      accounts: () => ({}), set: () => {}, remove: () => {},
    },
    signerProblem: () => null,
    traders: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock' }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS }, entropy_scalp: { address: SCALP_ADDRESS } }, problem: null }),
  });
  t.after(() => { eng2.close(); removeTempDir(posDir); });
  const views2 = varLighterViews({ engine: eng2, error: null });
  const swapScalp409 = await routePage(views2, { method: 'POST', path: 'live/keys', query: [], body: { venue: 'entropy_scalp', address: '0x' + '55'.repeat(20), privateKey: '0x' + '66'.repeat(32) } }, () => {});
  assert.equal(swapScalp409.status, 409);
  const remScalp409 = await routePage(views2, { method: 'POST', path: 'live/keys/remove', query: [], body: { venue: 'entropy_scalp' } }, () => {});
  assert.equal(remScalp409.status, 409);
  const remMain200 = await routePage(views2, { method: 'POST', path: 'live/keys/remove', query: [], body: { venue: 'entropy' } }, () => {});
  assert.equal(remMain200.status, 200, 'entropy_scalp 持仓不阻断移除主 entropy 凭据');
  assert.equal((await routePage(views2, { method: 'POST', path: 'scalp/close', query: [], body: { id: 'active-nvda-1' } }, () => {})).status, 200);

  // 8. 存在活跃持仓时关闭总开关（或清空启用配对）：引擎仍保持 3 路 Binance WS 订阅，平仓结清后自动全部断开
  const holdDir = makeTempDir('dex-scalp-hold-ws-');
  const holdStore = openVarLighterStore(path.join(holdDir, 'h.sqlite'));
  holdStore.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, ...SCALP_PRESET_MAP.get('nvda_conservative_rev')!.params } },
  }, T0);
  holdStore.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'hold-ws-nvda-1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', leadSymbol: 'NVDAUSDT', leadMarketId: null,
    entropySymbol: 'io:NVDA', entropyCode: 'NVDA', entropyMarketId: 0, accountHash: accountHashOf('entropy_scalp', ALL_KEYS)!,
    market: makeMarket('NVDA', 0), side: 'buy', state: 'open', openedAt: T0, updatedAt: T0, qty: 2, entryQuote: 360,
    exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 360, limitBps: 2, maxHoldSec: 300, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 5, presetId: 'nvda_conservative_rev' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  } satisfies ScalpLivePosition], T0);
  const holdBinanceSockets: FakeSocket[] = [];
  const holdHlSockets: FakeSocket[] = [];
  const engHold = createVarLighterEngine({
    store: holdStore, now: () => T0, fetchImpl: fetchMock,
    connect: url => {
      const ws = new FakeSocket();
      if (url.includes('binance.com')) holdBinanceSockets.push(ws);
      else if (url.includes('hyperliquid.xyz')) holdHlSockets.push(ws);
      return ws;
    },
    liveKeys: {
      read: () => ({ keys: ALL_KEYS, problem: null }),
      view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: true }),
      accounts: () => ({ entropy: { address: ENTROPY_ADDRESS }, entropy_scalp: { address: SCALP_ADDRESS } }),
      set: () => {}, remove: () => {},
    },
    signerProblem: () => null,
    traders: () => ({
      async place(order) { return { kind: 'done', filledQty: order.qty, avgPrice: 180, note: 'mock', confirmAt: T0, confirmSource: 'sync' }; },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS }, entropy_scalp: { address: SCALP_ADDRESS } }, problem: null }),
  });
  t.after(() => { engHold.close(); removeTempDir(holdDir); });
  await engHold.refreshCatalog(new AbortController().signal, 'entropy');
  engHold.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const holdHlWs = holdHlSockets.at(-1);
  if (holdHlWs) {
    holdHlWs.onopen?.({});
    holdHlWs.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: T0, bbo: [{ px: '179.95', sz: '10', n: 1 }, { px: '180.05', sz: '10', n: 1 }] } }) });
  }
  assert.equal(holdBinanceSockets.length, 3);
  for (const ws of holdBinanceSockets) {
    ws.onopen?.({});
    ackBinance(ws);
  }

  const viewsHold = varLighterViews({ engine: engHold, error: null });
  const disableRes = await routePage(viewsHold, { method: 'POST', path: 'scalp/config', query: [], body: { on: false, pairs: {} } }, () => {});
  assert.equal(disableRes.status, 200);
  const duringHold = (await routePage(viewsHold, { method: 'GET', path: 'scalp', query: [], body: null }, () => {})).body as typeof scalpBody;
  assert.equal(duringHold.leadFeed.connected, true, '持仓期间关总开关不能断开对应 Binance WS');
  assert.equal(duringHold.leadFeed.targetConnections, 3);
  assert.equal(duringHold.leadFeed.subscribedCount, 1);
  assert.ok(holdBinanceSockets.every(ws => ws.readyState === 1));

  const closeHoldRes = await routePage(viewsHold, { method: 'POST', path: 'scalp/close', query: [], body: { id: 'hold-ws-nvda-1' } }, () => {});
  assert.equal(closeHoldRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 40));
  const afterClose = (await routePage(viewsHold, { method: 'GET', path: 'scalp', query: [], body: null }, () => {})).body as typeof scalpBody;
  assert.equal(afterClose.leadFeed.connected, false, '持仓平仓结清后自动断开全部 Binance WS');
  assert.equal(afterClose.leadFeed.targetConnections, 0);
  assert.equal(afterClose.leadFeed.subscribedCount, 0);
  assert.ok(holdBinanceSockets.every(ws => ws.readyState === 3));
});

test('R3 第二轮补强：halt 下已有持仓超时与降级平仓、只读主地址同址拦、beforeSend 行情失真 fail-closed、缺目录关开关、noFetch 零请求', async t => {
  const { store, state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;

  // 1. runtime.halt 激活时：无持仓新开被拒，已有 open 持仓既允许 reverse/flip->close 降级 reduceOnly 平仓，也允许到达 maxHoldSec 超时平仓
  store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: {
      [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, exit: 'flip', maxHoldSec: 20, notionalUsd: 500, cooldownSec: 0 },
      [GOLD_NOGROWTH.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...baseParams, notionalUsd: 500 },
    },
  }, T0);
  store.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'halt-flip-pos', pairKey: SNDK_BIN.pairKey, symbol: 'SNDK', leadVenue: 'binance', leadSymbol: 'SNDKUSDT', leadMarketId: null,
    entropySymbol: 'io:SNDK', entropyCode: 'SNDK', entropyMarketId: 1, accountHash: accountHashOf('entropy_scalp', ALL_KEYS)!,
    market: SNDK_BIN.entropy.market, side: 'buy', state: 'open', openedAt: T0, updatedAt: T0, qty: 5, entryQuote: 500,
    exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 500, limitBps: 2, maxHoldSec: 20, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 0, presetId: 'sndk_balanced' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  } satisfies ScalpLivePosition], T0);
  store.setState(SCALP_LIVE_RUNTIME_KEY, { halt: '外部原因停机', haltSeq: 1, lastClientId: SCALP_CLIENT_ID_BASE + 10, paused: {}, errors: {}, cooldown: {} }, T0);

  const haltedTrader = build(store);
  state.clock = T0 + 2_000;
  state.accountAt = state.clock;
  setLeadQuote('GOLDUSDT', 100.0, T0 + 1_000);
  setEntQuote('GOLD', 100.0, T0 + 1_000);
  setLeadQuote('GOLDUSDT', 100.3, T0 + 2_000);
  setEntQuote('GOLD', 100.0, T0 + 2_000);
  haltedTrader.onLeadTick({ ...GOLD_NOGROWTH, entropy: { ...GOLD_NOGROWTH.entropy, market: { ...GOLD_NOGROWTH.entropy.market, growthMode: 'enabled' } } }, T0 + 2_000);
  await settle();
  assert.equal(state.sent.length, 0, 'halt 下无持仓配对仍严格禁止开新仓');

  setLeadQuote('SNDKUSDT', 100.15, T0 + 1_000);
  setEntQuote('SNDK', 100.0, T0 + 1_000);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 2_000);
  setEntQuote('SNDK', 100.0, T0 + 2_000);
  haltedTrader.onLeadTick(SNDK_BIN, T0 + 2_000);
  await settle();
  assert.equal(state.sent.length, 1, 'halt 下 flip 信号降级为 reduceOnly 平仓而不阻断');
  assert.equal(state.sent[0]!.reduceOnly, true);
  assert.equal(state.sent[0]!.qty, 5);
  assert.equal(haltedTrader.active().length, 0);

  // 超时平仓同样不被 halt 阻断
  const timeoutDir = makeTempDir('dex-scalp-halt-to-');
  const timeoutStore = openVarLighterStore(path.join(timeoutDir, 'halt-timeout.sqlite'));
  t.after(() => { timeoutStore.close(); removeTempDir(timeoutDir); });
  timeoutStore.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'halt-to-pos', pairKey: SNDK_BIN.pairKey, symbol: 'SNDK', leadVenue: 'binance', leadSymbol: 'SNDKUSDT', leadMarketId: null,
    entropySymbol: 'io:SNDK', entropyCode: 'SNDK', entropyMarketId: 1, accountHash: accountHashOf('entropy_scalp', ALL_KEYS)!,
    market: SNDK_BIN.entropy.market, side: 'sell', state: 'open', openedAt: T0, updatedAt: T0, qty: 4, entryQuote: 400,
    exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 400, limitBps: 2, maxHoldSec: 15, exit: 'reverse', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 0, presetId: 'sndk_balanced' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  } satisfies ScalpLivePosition], T0);
  timeoutStore.setState(SCALP_LIVE_RUNTIME_KEY, { halt: '外部原因停机', haltSeq: 1, lastClientId: SCALP_CLIENT_ID_BASE + 20, paused: {}, errors: {}, cooldown: {} }, T0);
  const haltedToTrader = build(timeoutStore);
  state.clock = T0 + 16_000;
  state.accountAt = state.clock;
  await haltedToTrader.drive();
  assert.equal(state.sent.length, 2, 'halt 下持仓到期仍自动触发 reduceOnly 超时平仓');
  assert.equal(state.sent[1]!.reduceOnly, true);
  assert.equal(haltedToTrader.active().length, 0);

  // 2. mainEntropyAddress 仅配于 keys.env 且与 entropy_scalp 同址 -> openGate & pairBlocker 拦，
  //    beforeSend 遇行情超龄 / 缺失 / >500bps fail-closed；flip 异步 wait 后遇 openGuard 拦截必须就地降级为 reduceOnly 平仓，遇凭据变化转 stuck，缺目录放行 { on: false }
  let beforeSendMode: 'none' | 'stale' | 'missing' | 'wide_gap' = 'none';
  let leadWideGap = false;
  let leadMissingInPlace = false;
  let quoteAt = T0 + 30_000;
  let placeEntered = 0;
  const envDir = makeTempDir('dex-scalp-env-gate-');
  const envStore = openVarLighterStore(path.join(envDir, 'env-gate.sqlite'));
  t.after(() => { envStore.close(); removeTempDir(envDir); });
  const keysNoMain: LiveKeysStore = {
    read: () => ({ keys: { entropy_scalp: ALL_KEYS.entropy_scalp }, problem: null }),
    view: () => ({ lighter: false, rh: false, entropy: false, entropy_scalp: true }),
    accounts: () => ({}), set: () => {}, remove: () => {},
  };
  let mainEnvAddr: string | null = SCALP_ADDRESS;
  const sentBefore: VenueOrder[] = [];
  const envTrader = createScalpTrader({
    store: envStore, keys: keysNoMain, mainEntropyAddress: () => mainEnvAddr, now: () => state.clock, log: () => {},
    trader: () => ({
      async place(order) {
        placeEntered += 1;
        if (beforeSendMode === 'stale') state.clock += (DEFAULT_SCALP_LIVE_LIMITS.maxQuoteAgeSec + 2) * 1000;
        if (beforeSendMode === 'missing') leadMissingInPlace = true;
        if (beforeSendMode === 'wide_gap') leadWideGap = true;
        order.beforeSend?.();
        sentBefore.push(order);
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok', confirmAt: state.clock };
      },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    venueProblem: () => null, candidateOf: k => state.candidates.get(k),
    leadQuoteAt: (_s, at) => {
      if (leadMissingInPlace) return null;
      if (leadWideGap) return { bid: 109.99, ask: 110.01, at: quoteAt };
      if (at < quoteAt) return { bid: 99.99, ask: 100.01, at };
      return { bid: 100.19, ask: 100.21, at: quoteAt };
    },
    entropyQuoteAt: () => ({ bid: 99.99, ask: 100.01, at: quoteAt }),
    takerFeeBps: () => 0.2,
    account: () => ({ at: state.clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } as AccountSnapshot }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } as AccountSnapshot),
    signalFor: () => new AbortController().signal,
  });
  envTrader.updateConfig({ on: true, pairs: { [SNDK_BIN.pairKey]: { enabled: true, notionalUsd: 300, cooldownSec: 0 } } }, k => state.candidates.get(k));
  assert.match(envTrader.pairBlocker(SNDK_BIN)?.reason ?? '', /不能与主 Entropy 账户相同/);

  // 切换独立地址，真实触发 open 信号进入 place() 后在 beforeSend 前注入 3 种失败，确认全部 fail-closed 拦截且 skip 原因命中
  mainEnvAddr = '0x00000000000000000000000000000000000000ee';
  state.clock = T0 + 30_000;
  quoteAt = state.clock;
  beforeSendMode = 'stale';
  envTrader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  assert.equal(placeEntered, 1, '必须真实触发开仓信号进入 place()');
  assert.equal(sentBefore.length, 0, 'beforeSend 行情超龄 fail-closed 拦截');
  assert.equal(envTrader.active().length, 0);
  assert.match(envTrader.view().lastSkip?.reason ?? '', /新鲜度阈值/);

  beforeSendMode = 'missing';
  leadMissingInPlace = false;
  state.clock = T0 + 40_000;
  quoteAt = state.clock;
  envTrader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  assert.equal(placeEntered, 2);
  assert.equal(sentBefore.length, 0, 'beforeSend 行情缺失 fail-closed 拦截');
  assert.match(envTrader.view().lastSkip?.reason ?? '', /暂不可用/);

  beforeSendMode = 'wide_gap';
  leadMissingInPlace = false;
  leadWideGap = false;
  state.clock = T0 + 50_000;
  quoteAt = state.clock;
  envTrader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  assert.equal(placeEntered, 3);
  assert.equal(sentBefore.length, 0, 'beforeSend >500bps 价差 fail-closed 拦截');
  assert.match(envTrader.view().lastSkip?.reason ?? '', /5% 保护阈值/);

  // flip 异步 wait 期间遇 openGuard (stale) 在 beforeSend 拦截 -> 不吞退出信号，立即就地降级发出 reduceOnly 平仓单！
  beforeSendMode = 'none';
  leadWideGap = false;
  leadMissingInPlace = false;
  state.clock = T0 + 60_000;
  envTrader.updateConfig({ pairs: { [SNDK_BIN.pairKey]: { enabled: true, exit: 'flip', triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, notionalUsd: 300, cooldownSec: 0 } } }, k => state.candidates.get(k));
  const leadTimeline = new Map<number, number>([[T0 + 59_000, 100.0], [T0 + 60_000, 100.2], [T0 + 61_000, 100.2], [T0 + 62_000, 100.0]]);
  const flipDir = makeTempDir('dex-scalp-flip-guard-');
  const flipStore = openVarLighterStore(path.join(flipDir, 's.sqlite'));
  t.after(() => { flipStore.close(); removeTempDir(flipDir); });
  let flipClock = T0 + 60_000;
  let flipQuoteAt = T0 + 60_000;
  let flipKey = ALL_KEYS.entropy_scalp!;
  let flipPlaceHook: ((order: VenueOrder) => void) | null = null;
  const flipSent: VenueOrder[] = [];
  const flipTrader = createScalpTrader({
    store: flipStore,
    keys: {
      read: () => ({ keys: { entropy: ALL_KEYS.entropy, entropy_scalp: flipKey }, problem: null }),
      view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: true }),
      accounts: () => ({}), set: () => {}, remove: () => {},
    },
    now: () => flipClock,
    log: () => {},
    trader: () => ({
      async place(order) {
        flipPlaceHook?.(order);
        order.beforeSend?.();
        flipSent.push(order);
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok', confirmAt: flipClock };
      },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    venueProblem: () => null,
    candidateOf: k => state.candidates.get(k),
    leadQuoteAt: (_s, at) => {
      let best = 100.0;
      for (const [tAt, px] of leadTimeline) if (tAt <= at) best = px;
      return { bid: best - 0.01, ask: best + 0.01, at: Math.min(at, flipQuoteAt) };
    },
    entropyQuoteAt: () => ({ bid: 99.99, ask: 100.01, at: flipQuoteAt }),
    takerFeeBps: () => 0.2,
    account: () => ({ at: flipClock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } as AccountSnapshot }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } as AccountSnapshot),
    signalFor: () => new AbortController().signal,
  });
  flipTrader.updateConfig({ on: true, pairs: { [SNDK_BIN.pairKey]: { enabled: true, exit: 'flip', triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, maxHoldSec: 300, notionalUsd: 300, cooldownSec: 0 } } }, k => state.candidates.get(k));
  flipTrader.onLeadTick(SNDK_BIN, flipClock);
  await settle();
  assert.equal(flipSent.length, 1);
  assert.equal(flipTrader.active().length, 1);
  const openQty = flipTrader.active()[0]!.qty;
  // 触发 flip 反手信号，并在异步 wait 后（beforeSend 前）使行权时刻推进 > maxQuoteAgeSec（openGuard 拦）-> 必须立即降级发出 reduceOnly 平仓单！
  flipClock = T0 + 62_000;
  flipQuoteAt = T0 + 62_000;
  let injected = false;
  flipPlaceHook = order => {
    if (!injected && !order.reduceOnly) {
      injected = true;
      flipClock += (DEFAULT_SCALP_LIVE_LIMITS.maxQuoteAgeSec + 2) * 1000;
    }
  };
  flipTrader.onLeadTick(SNDK_BIN, flipClock);
  await settle();
  assert.equal(injected, true, 'flip 委托已进入异步 place() 且被 beforeSend openGuard 拦截');
  assert.equal(flipSent.length, 2, 'flip 被 beforeSend 拦截后必须就地发出 reduceOnly 平仓单');
  assert.equal(flipSent[1]!.reduceOnly, true);
  assert.equal(flipSent[1]!.qty, openQty);
  assert.equal(flipTrader.active().length, 0, '既有持仓已被 reduceOnly 立即结清而不暴露至超时');
  assert.equal(flipTrader.view().trades[0]?.reason, 'reverse');

  // flip 在 beforeSend 前凭据绑定变化 -> 安全转 stuck（不在错误账户发单）
  flipPlaceHook = null;
  flipClock = T0 + 70_000;
  flipQuoteAt = T0 + 70_000;
  leadTimeline.set(T0 + 69_000, 100.0);
  leadTimeline.set(T0 + 70_000, 100.2);
  flipTrader.onLeadTick(SNDK_BIN, flipClock);
  await settle();
  assert.equal(flipTrader.active().length, 1);
  flipClock = T0 + 72_000;
  leadTimeline.set(T0 + 71_000, 100.2);
  leadTimeline.set(T0 + 72_000, 100.0);
  flipPlaceHook = order => {
    if (!order.reduceOnly) flipKey = { address: '0x00000000000000000000000000000000000000ee', privateKey: '0x' + '66'.repeat(32) };
  };
  flipTrader.onLeadTick(SNDK_BIN, flipClock);
  await settle();
  assert.equal(flipTrader.active()[0]?.state, 'stuck', 'beforeSend 凭据变化必须转 stuck');

  // 已启用配对暂时离开目录时，关闭总开关与调小限额必须成功，新启用未知配对仍拒绝
  assert.equal(envTrader.updateConfig({ on: false }, () => undefined).on, false);
  assert.equal(envTrader.updateConfig({ limits: { dailyLossUsd: 15 } }, () => undefined).limits.dailyLossUsd, 15);
  assert.throws(() => envTrader.updateConfig({ pairs: { 'binance:TSLAUSDT|entropy:TSLA': { enabled: true } } }, () => undefined), /不在当前 Binance/);

  // 3. GET scalp 带 noFetch=true 时不得触发外网请求
  const nfDir = makeTempDir('dex-scalp-nofetch-');
  const nfStore = openVarLighterStore(path.join(nfDir, 's.sqlite'));
  let nfFetchCount = 0;
  const nfKeys: LiveKeysStore = {
    read: () => ({ keys: {}, problem: null }),
    view: () => ({ lighter: false, rh: false, entropy: false, entropy_scalp: false }),
    accounts: () => ({}), set: () => {}, remove: () => {},
  };
  const nfEng = createVarLighterEngine({
    store: nfStore,
    now: () => T0,
    fetchImpl: (async () => { nfFetchCount++; return Response.json({ symbols: [] }); }) as unknown as typeof fetch,
    connect: (): SocketLike => ({
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() { (this as { readyState: number }).readyState = 3; },
    }),
    liveKeys: nfKeys,
    signerProblem: () => null,
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS } }, problem: null }),
  });
  t.after(() => { nfEng.close(); removeTempDir(nfDir); });
  nfEng.startStreams();
  await settle();
  const nfViews = varLighterViews({ engine: nfEng, error: null });
  const roRes = await routePage(nfViews, { method: 'GET', path: 'scalp', query: [], body: null, noFetch: true }, () => {});
  assert.equal(roRes.status, 200);
  await settle();
  assert.equal(nfFetchCount, 0, 'noFetch GET /scalp 不触发外网目录拉取');

  const sessRes = await routePage(nfViews, { method: 'GET', path: 'scalp', query: [], body: null }, () => {});
  assert.equal(sessRes.status, 200);
  await settle();
  assert.ok(nfFetchCount >= 1, '正常会话 GET /scalp 按需触发 Binance 目录拉取');
});

test('订单记录：同步回报时补记发单与回报时刻的两腿一档，零成交另记对手价路径；零成交开仓单另存并随重启恢复（第 53 节）', async t => {
  const MISS_NOTE = 'Order could not immediately match against any resting orders.';
  const openOnce = async (script: (h: ReturnType<typeof setupScalpHarness>) => Script | null) => {
    const h = setupScalpHarness(t);
    const { state, setLeadQuote, setEntQuote, settle } = h;
    const trader = h.build();
    const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
    trader.updateConfig({
      on: true,
      limits: { ...DEFAULT_SCALP_LIVE_LIMITS, requireGrowthMode: true, maxQuoteAgeSec: 5 },
      pairs: { 'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, notionalUsd: 500 } },
    }, k => state.candidates.get(k));
    state.clock = T0 + 10_000;
    state.accountAt = state.clock;
    state.available = 2_000;
    setLeadQuote('SNDKUSDT', 100.0, T0 + 9_500);
    setEntQuote('SNDK', 100.0, T0 + 9_500);
    setLeadQuote('SNDKUSDT', 100.2, T0 + 10_000);
    setEntQuote('SNDK', 100.0, T0 + 10_000);
    // 发单之后的 Entropy 盘口：只影响订单记录，不影响这次判断（判断只看 T0+10000 及以前）。
    setEntQuote('SNDK', 100.3, T0 + 10_100);
    setEntQuote('SNDK', 100.4, T0 + 10_200);
    const next = script(h);
    if (next) state.placeQueue.push(next);
    trader.onLeadTick(SNDK_BIN, T0 + 10_000);
    await settle();
    assert.equal(state.sent.length, 1);
    return { ...h, trader };
  };

  // 1. 同步回报零成交：两腿一档、对手价路径（买单看卖一，到回报时刻为止）与另存的零成交开仓单。
  const miss = await openOnce(() => ({
    outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: MISS_NOTE, iocMiss: true, ackAt: T0 + 10_250, confirmAt: T0 + 10_250, confirmSource: 'sync', prepMs: 2, httpMs: 250, totalMs: 252, submitTransport: 'ws' },
    real: 0,
  }));
  assert.equal(miss.trader.active().length, 0);
  assert.equal(miss.trader.history().length, 0, '零成交的开仓不形成成交记录');
  const missed = miss.trader.openMisses();
  assert.equal(missed.length, 1);
  assert.equal(missed[0]!.pairKey, 'binance:SNDKUSDT|entropy:SNDK');
  assert.equal(missed[0]!.order.role, 'open');
  assert.equal(missed[0]!.order.filledQty, 0);
  assert.equal(missed[0]!.order.iocMiss, true, '交易所明确说没对上时落结构化标记');
  assert.deepEqual(missed[0]!.order.quotes, {
    sent: { ent: [99.99, 100.01], lead: [100.19, 100.21] },
    ack: { ent: [100.39, 100.41], lead: [100.19, 100.21] },
  });
  assert.deepEqual(missed[0]!.order.path, [100.01, 100.31, 100.41]);
  const persisted = miss.store.state<ScalpOpenMiss[]>(SCALP_LIVE_OPEN_MISSES_KEY);
  assert.equal(persisted?.length, 1, '随同一次状态写盘落库');
  assert.equal(persisted![0]!.order.clientId, missed[0]!.order.clientId);
  assert.equal(miss.build().openMisses().length, 1, '重启后恢复');
  miss.store.setState(SCALP_LIVE_OPEN_MISSES_KEY, [null, { pairKey: 1 }, { pairKey: 'x', order: {} }, persisted![0]], T0);
  assert.equal(miss.build().openMisses().length, 1, '读到脏数据只留完整的记录');

  // 2. 同步回报成交：只记两腿一档，不记路径；不进零成交开仓单。
  const fill = await openOnce(() => ({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled', ackAt: T0 + 10_250, confirmAt: T0 + 10_250, confirmSource: 'sync', prepMs: 2, httpMs: 250, totalMs: 252, submitTransport: 'ws' }),
  }));
  const filledOrder = fill.trader.active()[0]!.orders[0]!;
  assert.ok(filledOrder.filledQty > 0);
  assert.deepEqual(filledOrder.quotes?.sent.ent, [99.99, 100.01]);
  assert.deepEqual(filledOrder.quotes?.ack.ent, [100.39, 100.41]);
  assert.equal(filledOrder.path, undefined);
  assert.equal(filledOrder.iocMiss, undefined);
  assert.equal(fill.trader.openMisses().length, 0);
  assert.equal(fill.store.state<unknown>(SCALP_LIVE_OPEN_MISSES_KEY) ?? null, null);

  // 3. 回报不带时刻（默认夹具）：不补记。
  const plain = await openOnce(() => null);
  assert.equal(plain.trader.active()[0]!.orders[0]!.quotes, undefined);
  assert.equal(plain.trader.active()[0]!.orders[0]!.path, undefined);

  // 4. 取行情历史抛错：订单照常入账，只是没有补记。
  const broken = await openOnce(h => ({
    outcome: order => {
      // 只让紧接着的第一次读取（补记发单时刻一档）抛错，之后恢复，不影响后续调度。
      const real = h.state.entHistory;
      let thrown = false;
      h.state.entHistory = { get(key: string) { if (!thrown) { thrown = true; throw new Error('boom'); } return real.get(key); } } as never;
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled', ackAt: T0 + 10_250, confirmAt: T0 + 10_250, confirmSource: 'sync', prepMs: 2, httpMs: 250, totalMs: 252, submitTransport: 'ws' };
    },
  }));
  const brokenPos = broken.trader.active()[0]!;
  assert.equal(brokenPos.state, 'open');
  assert.ok(brokenPos.orders[0]!.filledQty > 0);
  assert.equal(brokenPos.orders[0]!.quotes, undefined);
  assert.equal(brokenPos.entryQuote > 0, true);
});

for (const recovery of ['tick', 'numbered'] as const) test(`零成交开仓单写盘失败后由${recovery === 'tick' ? '原有调度' : '编号恢复命令'}补写，期间不发新单`, async t => {
  const h = setupScalpHarness(t);
  const { store, state, setLeadQuote, setEntQuote, settle } = h;
  let failTx = false;
  let rejectReceipt: string | undefined;
  let txCount = 0;
  const flaky: typeof store = {
    ...store,
    writeLiveTransaction(work) {
      txCount++;
      if (failTx) throw new Error('disk full');
      store.writeLiveTransaction(work);
    },
    setState(key, value, at) {
      if (key === rejectReceipt) throw new Error('回执写入故障替身');
      store.setState(key, value, at);
    },
  };
  const trader = h.build(flaky);
  const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, requireGrowthMode: true, maxQuoteAgeSec: 5 },
    pairs: { 'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));
  state.clock = T0 + 10_000;
  state.accountAt = state.clock;
  state.available = 2_000;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 9_500);
  setEntQuote('SNDK', 100.0, T0 + 9_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 10_000);
  setEntQuote('SNDK', 100.0, T0 + 10_000);
  // 发单前的意图照常落库；交易所回报之后的那次写盘开始失败。
  state.placeQueue.push({
    outcome: () => {
      failTx = true;
      return { kind: 'done', filledQty: 0, avgPrice: null, note: 'Order could not immediately match against any resting orders.', iocMiss: true, ackAt: T0 + 10_250, confirmAt: T0 + 10_250, confirmSource: 'sync', prepMs: 2, httpMs: 250, totalMs: 252, submitTransport: 'ws' };
    },
    real: 0,
  });
  trader.onLeadTick(SNDK_BIN, T0 + 10_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 1);
  assert.equal(trader.openMisses().length, 1, '内存里已有这笔零成交开仓单');
  assert.equal(store.state<unknown>(SCALP_LIVE_OPEN_MISSES_KEY) ?? null, null, '事务失败时新键没有落库');
  assert.equal((store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY) ?? []).length, 1, '同一事务里的在途状态也没有更新，库里还是发单前的意图');

  // 写盘仍然失败时再来信号：其余状态没写完，按原有的 fail-closed 规则不发新单。
  state.clock = T0 + 20_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.2, T0 + 19_500);
  setEntQuote('SNDK', 100.2, T0 + 19_500);
  setLeadQuote('SNDKUSDT', 100.4, T0 + 20_000);
  setEntQuote('SNDK', 100.2, T0 + 20_000);
  trader.onLeadTick(SNDK_BIN, T0 + 20_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 1, '状态没写完时不发新单');

  failTx = false;
  const before = txCount;
  if (recovery === 'tick') {
    trader.tick();
    await settle();
    await trader.idle();
  } else {
    const operation = 'scalp-resume', session = 'scalp-test-session';
    const input = {};
    const commands = createDexCommandStore(flaky, () => state.clock);
    const project = () => undefined;
    const submit = (requestId: string, failReceipt = false) => commands.submit(operation, { requestId, input }, session,
      async (_input, commit) => {
        if (failReceipt) rejectReceipt = dexCommandKey(requestId);
        try { return { status: 200, body: trader.resume(commit) }; }
        finally { rejectReceipt = undefined; }
      }, project);

    const failedId = dexCommandFixtureId(operation, input);
    await assert.rejects(submit(failedId, true), /保存恢复状态失败/);
    assert.equal(commands.read(operation, failedId, session, project).state, 'unknown');
    assert.equal(store.state(SCALP_LIVE_OPEN_MISSES_KEY), null, '回执写入失败时回滚零成交记录');
    assert.equal(store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY)?.length, 1, '回执写入失败时也回滚持仓状态');

    const acceptedId = dexCommandFixtureId(operation, input);
    assert.equal((await submit(acceptedId)).status, 200);
    const receipt = commands.read(operation, acceptedId, session, project);
    assert.ok(receipt.state === 'accepted');
    assert.deepEqual(receipt.receipt.reference, { kind: 'scalp-runtime', id: 'scalp/runtime' });
  }
  assert.ok(txCount > before);
  const persisted = store.state<ScalpOpenMiss[]>(SCALP_LIVE_OPEN_MISSES_KEY);
  assert.equal(persisted?.length, 1, '补写后新键落库');
  assert.equal(persisted![0]!.order.clientId, trader.openMisses()[0]!.order.clientId);
  assert.equal((store.state<ScalpLivePosition[]>(SCALP_LIVE_ACTIVE_KEY) ?? []).length, 0);
});

test('trail 实盘状态机：ackAt 峰值追踪、halt/5%价差不拦平仓、部分成交与重启恢复', async t => {
  const { store, state, setLeadQuote, setEntQuote, build, settle } = setupScalpHarness(t);
  const NVDA_BIN = makeCand('NVDAUSDT', 'NVDA', 2);
  state.candidates.set(NVDA_BIN.pairKey, NVDA_BIN);
  const p = SCALP_PRESET_MAP.get('nvda_trail')!.params;
  store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS },
    pairs: { [NVDA_BIN.pairKey]: { enabled: true, presetId: 'nvda_trail', ...p } },
  }, T0);

  let releaseOpen: (() => void) | null = null;
  const openAckAt = T0 + 1_120;
  state.placeQueue.push(
    {
      outcome: order => new Promise(resolve => {
        releaseOpen = () => resolve({ kind: 'done', filledQty: order.qty, avgPrice: 100.01, note: '已成交', ackAt: openAckAt, confirmAt: T0 + 1_150, confirmSource: 'sync' });
      }) as unknown as OrderOutcome,
    },
    // 第一次平仓故意只成交 1 股（部分成交），第二次平完剩余部分。
    { outcome: () => ({ kind: 'done', filledQty: 1, avgPrice: 100.25, note: '部分成交', ackAt: state.clock + 40, confirmAt: state.clock + 50, confirmSource: 'sync' }) },
    { outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.24, note: '已成交', ackAt: state.clock + 40, confirmAt: state.clock + 50, confirmSource: 'sync' }) },
  );
  const trader = build();

  // t=1000ms 领先腿急涨 +10bp 开多，并在 ackAt=1120ms 时领先价抬升到 100.20；随后再涨至 100.30。
  state.clock = T0 + 1_000;
  state.accountAt = T0 + 1_000;
  setLeadQuote('NVDAUSDT', 100.0, T0 + 500);
  setEntQuote('NVDA', 100.0, T0 + 500);
  setLeadQuote('NVDAUSDT', 100.10, T0 + 1_000);
  setEntQuote('NVDA', 100.0, T0 + 1_000);
  trader.onLeadTick(NVDA_BIN, T0 + 1_000);
  await settle();
  state.clock = T0 + 1_120;
  setLeadQuote('NVDAUSDT', 100.20, T0 + 1_120);
  releaseOpen!();
  await settle();
  await trader.idle();

  const opened = trader.active()[0]!;
  assert.equal(opened.state, 'open');
  assert.ok(Math.abs(opened.bestLeadMid! - 100.2) < 1e-9, `按 ackAt 时刻的领先价初始化 bestLeadMid: ${opened.bestLeadMid}`);

  // 推高至 100.30，再小回撤 -3bp 到 100.27 不触发平仓，且 peak 保持在 100.30。
  state.clock = T0 + 1_300;
  setLeadQuote('NVDAUSDT', 100.30, T0 + 1_300);
  trader.onLeadTick(NVDA_BIN, T0 + 1_300);
  state.clock = T0 + 1_400;
  setLeadQuote('NVDAUSDT', 100.27, T0 + 1_400);
  trader.onLeadTick(NVDA_BIN, T0 + 1_400);
  assert.equal(trader.active()[0]!.state, 'open');
  assert.ok(Math.abs(trader.active()[0]!.bestLeadMid! - 100.3) < 1e-9);

  // 重启恢复：先 drive() 把内存 bestLeadMid 刷盘，重启后 peak=100.30 应保留；
  // 接着即使触发 halt 且 Entropy 偏离 >5%，领先回撤 >= 6bp 至 100.22 仍须发减仓平仓单并完成结算。
  await trader.drive();
  store.setState(SCALP_LIVE_RUNTIME_KEY, { ...store.state(SCALP_LIVE_RUNTIME_KEY) as object, halt: '模拟暂停不影响减仓' }, T0 + 1_450);
  const restarted = build();
  assert.ok(Math.abs(restarted.active()[0]!.bestLeadMid! - 100.3) < 1e-9, '重启后保留峰值');

  state.clock = T0 + 2_000;
  setEntQuote('NVDA', 112.0, T0 + 2_000);
  setLeadQuote('NVDAUSDT', 100.22, T0 + 2_000);
  restarted.onLeadTick(NVDA_BIN, T0 + 2_000);
  await settle();
  await restarted.idle();

  // 第一次平仓部分成交：必须留在 closing 且保留 closeReason='trail'，未到重试窗口不重复发单，到期后完成结算为 reason='trail'。
  const partialPos = restarted.active()[0]!;
  assert.equal(partialPos.state, 'closing');
  assert.equal(partialPos.closeReason, 'trail');
  state.clock = T0 + 3_200;
  state.accountAt = state.clock;
  setEntQuote('NVDA', 100.24, T0 + 3_200);
  await restarted.drive();
  assert.equal(restarted.active().length, 1, 'SCALP_RETRY_MS (5s) 内不提前重发平仓');
  state.clock = T0 + 7_500;
  state.accountAt = state.clock;
  setEntQuote('NVDA', 100.24, T0 + 7_500);
  restarted.tick();
  await settle();
  await restarted.idle();
  assert.equal(restarted.active().length, 0);
  assert.equal(restarted.history()[0]!.reason, 'trail');

  // 验证做空 trail 懒初始化、过期报价保护，以及 busy 期间回调由 drive() 兜底接管。
  const h2 = setupScalpHarness(t);
  h2.state.candidates.set(NVDA_BIN.pairKey, NVDA_BIN);
  h2.store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS },
    pairs: { [NVDA_BIN.pairKey]: { enabled: true, presetId: 'nvda_trail', ...p, trailBps: 5, maxHoldSec: 30 } },
  }, T0);
  const shortSeed: ScalpLivePosition = {
    id: 'scalp-short-trail',
    pairKey: NVDA_BIN.pairKey,
    symbol: 'NVDA',
    leadVenue: 'binance',
    leadSymbol: 'NVDAUSDT',
    leadMarketId: null,
    entropySymbol: NVDA_BIN.entropyCoin,
    entropyCode: NVDA_BIN.entropy.symbol,
    entropyMarketId: NVDA_BIN.entropy.market.id,
    accountHash: accountHashOf('entropy_scalp', ALL_KEYS)!,
    market: NVDA_BIN.entropy.market,
    side: 'sell',
    state: 'open',
    openedAt: T0,
    updatedAt: T0,
    qty: 3,
    entryQuote: 300,
    exitQty: 0,
    exitQuote: 0,
    feesUsd: 0.01,
    estimated: false,
    plan: {
      notionalUsd: 300,
      limitBps: 2,
      maxHoldSec: 30,
      exit: 'trail',
      exitBps: 6,
      trailBps: 5,
      followShare: 0.5,
      windowMs: 500,
      feeBps: 0.2,
      closeSlippageBps: 30,
      cooldownSec: 5,
      presetId: 'nvda_trail',
    },
    bestLeadMid: null,
    bestLeadAt: null,
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: null,
    closeSignalAt: null,
    note: '',
    orders: [],
  };
  h2.store.setState(SCALP_LIVE_ACTIVE_KEY, [shortSeed], T0);
  h2.state.book.set('io:NVDA', -3);
  h2.state.clock = T0 + 25_000;
  h2.state.accountAt = h2.state.clock;
  h2.setLeadQuote('NVDAUSDT', 99.80, T0 + 1_000); // > 10s 过期报价
  h2.setEntQuote('NVDA', 99.85, T0 + 25_000);
  const shortTrader = h2.build();
  await shortTrader.drive();
  assert.equal(h2.state.sent.length, 0, '过期报价不初始化也不平仓');
  assert.equal(shortTrader.active()[0]!.bestLeadMid ?? null, null);

  // 新鲜报价懒初始化空头峰值 99.80 -> 下探至 99.70 -> 回升 6bp 至 99.76 经 drive() 触发 trail 平仓。
  h2.setLeadQuote('NVDAUSDT', 99.80, T0 + 25_000);
  shortTrader.onLeadTick(NVDA_BIN, T0 + 25_000);
  assert.ok(Math.abs(shortTrader.active()[0]!.bestLeadMid! - 99.8) < 1e-9);
  h2.state.clock = T0 + 25_200;
  h2.setLeadQuote('NVDAUSDT', 99.70, T0 + 25_200);
  shortTrader.onLeadTick(NVDA_BIN, T0 + 25_200);
  assert.ok(Math.abs(shortTrader.active()[0]!.bestLeadMid! - 99.7) < 1e-9);
  h2.state.clock = T0 + 25_400;
  h2.state.accountAt = h2.state.clock;
  h2.setLeadQuote('NVDAUSDT', 99.76, T0 + 25_400);
  await shortTrader.drive();
  assert.equal(h2.state.sent.length, 1);
  assert.equal(shortTrader.history()[0]!.reason, 'trail');

  // busy 期间收到 trail 回撤 tick：onLeadTick 设置 reschedule，待前单结束后由 drive() 自动接管平仓（无需等到 1s 定时轮询）。
  const h3 = setupScalpHarness(t);
  h3.state.candidates.set(NVDA_BIN.pairKey, NVDA_BIN);
  const busySeed: ScalpLivePosition = { ...shortSeed, id: 'scalp-busy-trail', side: 'buy', bestLeadMid: 100.3, bestLeadAt: T0 + 1_000 };
  const sndkCfg = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  h3.store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxOpen: 2 },
    pairs: {
      [SNDK_BIN.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...sndkCfg },
      [NVDA_BIN.pairKey]: { enabled: true, presetId: 'nvda_trail', ...p, trailBps: 5, maxHoldSec: 30 },
    },
  }, T0);
  h3.store.setState(SCALP_LIVE_ACTIVE_KEY, [busySeed], T0);
  h3.state.book.set('io:NVDA', 3);
  let releaseBusyOpen: (() => void) | null = null;
  h3.state.placeQueue.push(
    {
      outcome: order => new Promise(resolve => {
        releaseBusyOpen = () => resolve({ kind: 'done', filledQty: order.qty, avgPrice: 50.01, note: '已成交', ackAt: T0 + 2_100, confirmAt: T0 + 2_100, confirmSource: 'sync' });
      }) as unknown as OrderOutcome,
    },
    { outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.22, note: '已成交', ackAt: T0 + 2_200, confirmAt: T0 + 2_200, confirmSource: 'sync' }) },
  );
  h3.state.clock = T0 + 2_000;
  h3.state.accountAt = h3.state.clock;
  h3.setLeadQuote('SNDKUSDT', 50, T0 + 1_000);
  h3.setEntQuote('SNDK', 50, T0 + 1_000);
  h3.setLeadQuote('SNDKUSDT', 50.10, T0 + 2_000);
  h3.setEntQuote('SNDK', 50, T0 + 2_000);
  h3.setEntQuote('NVDA', 100.22, T0 + 2_000);
  const busyTrader = h3.build();
  busyTrader.onLeadTick(SNDK_BIN, T0 + 2_000); // 占住 busy=true
  assert.equal(busyTrader.isBusy(), true);
  // busy 期间领先腿先创出高于原峰值(100.30)的新高 100.50，再回撤到 100.40（距新高 10bp >= 5bp，但仍高于原峰值 100.30）。
  h3.state.clock = T0 + 2_050;
  h3.setLeadQuote('NVDAUSDT', 100.50, T0 + 2_050);
  busyTrader.onLeadTick(NVDA_BIN, T0 + 2_050);
  h3.state.clock = T0 + 2_100;
  h3.state.accountAt = h3.state.clock;
  h3.setLeadQuote('NVDAUSDT', 100.40, T0 + 2_100);
  busyTrader.onLeadTick(NVDA_BIN, T0 + 2_100);
  assert.equal(busyTrader.isBusy(), true);
  releaseBusyOpen!();
  assert.equal(busyTrader.isBusy(), true, 'scheduled 重调度期间 isBusy() 保持 true，idle() 不提前放行');
  await busyTrader.idle();
  assert.equal(busyTrader.isBusy(), false);
  assert.equal(busyTrader.history().some(item => item.pairKey === NVDA_BIN.pairKey && item.reason === 'trail'), true, 'busy 期间先创新高再回撤由同步追峰+drive 自动平仓');
});

test('v0.175.0 修复：静默 bbo 连接段存活放行、L084 过旧行情不拦平仓/反手降级与纯量变心跳到期平仓', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxQuoteAgeSec: 10, requireGrowthMode: true },
    pairs: { 'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, exit: 'flip', triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, maxHoldSec: 30, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));

  // 1) Entropy bbo 25s 未变价，但连接段 streamAt 仅 1s 前存活：不误判过旧，正常触发开仓！
  state.clock = T0 + 30_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, T0 + 5_000, 0.01, T0 + 29_000);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 29_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 30_000);
  trader.onLeadTick(SNDK_BIN, T0 + 30_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 1, 'bbo 静默但连接段新鲜时照常开仓');
  assert.equal(state.sent[0]!.side, 'buy');
  assert.equal(trader.active().length, 1);

  // 2) 已有持仓（flip 模式）时 Entropy 真的过旧（streamAt = 29_000，当前 T0+45_000 超过 maxQuoteAgeSec=10s）：
  // 绝不静默丢弃信号（L084），且 flip 自动降级为只减仓平仓（reduceOnly=true），不反向开新仓！
  state.clock = T0 + 45_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.2, T0 + 44_500);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 45_000);
  trader.onLeadTick(SNDK_BIN, T0 + 45_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 2, '过旧行情下已有持仓的 flip 必须降级平仓而非静默跳过');
  assert.equal(state.sent[1]!.reduceOnly, true);
  assert.equal(state.sent[1]!.side, 'sell');
  assert.equal(trader.active().length, 0);

  // 3) 无持仓且行情真过旧：仍 fail-closed 拦截开仓
  state.clock = T0 + 46_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 45_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 46_000);
  trader.onLeadTick(SNDK_BIN, T0 + 46_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 2, '无持仓时真过旧行情照常拦截');
  assert.equal(trader.view().lastSkip?.reason, '一档行情已超过有效期');

  // 4) reverse 模式持仓 + 过旧行情同样直接减仓平仓，再测 onLeadHeartbeat 到期唤醒
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxQuoteAgeSec: 10, requireGrowthMode: true },
    pairs: { 'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, exit: 'reverse', triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, maxHoldSec: 5, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));
  state.clock = T0 + 50_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, T0 + 49_000, 0.01, T0 + 49_500);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 49_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 50_000);
  trader.onLeadTick(SNDK_BIN, T0 + 50_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 3);
  assert.equal(trader.active().length, 1);

  // 未到 maxHoldSec=5s 时纯量变心跳不触发平仓
  state.clock = T0 + 53_000;
  trader.onLeadHeartbeat(SNDK_BIN.pairKey, state.clock);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 3);
  // 达到 maxHoldSec=5s 时纯量变心跳唤醒到期平仓
  state.clock = T0 + 55_000;
  trader.onLeadHeartbeat(SNDK_BIN.pairKey, state.clock);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, 4, '纯量变心跳在持仓到期时唤醒平仓');
  assert.equal(state.sent[3]!.reduceOnly, true);
  assert.equal(trader.active().length, 0);
  assert.equal(trader.history()[0]!.reason, 'timeout');
});

test('v0.176.0 130% 返佣拆账（T3 自返 80% + 推荐全返 50%）：负净费率守恒、跨日清零、旧仓/旧口径兼容、默认负费率回测与引擎 feeModel 无地址泄漏', async t => {
  const h = setupScalpHarness(t);
  const { store, state, setLeadQuote, setEntQuote, settle } = h;
  const fullRate: ScalpFeeRate = { grossFeeBps: 0.864, rebateRate: 1.3, rebateBps: 1.1232, netFeeBps: -0.2592 };
  state.feeRate = () => fullRate;

  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxQuoteAgeSec: 10, requireGrowthMode: true },
    pairs: { 'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, exit: 'flip', triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, maxHoldSec: 60, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));

  // 1) 开仓 + 反手（flip）+ 平仓，检查每笔 130% 拆账、负 feesUsd 与等式守恒
  state.clock = T0 + 10_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, T0 + 9_500);
  setEntQuote('SNDK', 100.0, T0 + 10_000);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 9_500);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 10_000);
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.0, note: 'filled', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  trader.onLeadTick(SNDK_BIN, T0 + 10_000);
  await settle();
  await trader.idle();
  assert.ok(Math.abs((state.orderLinks.at(-1)?.assumedFeeBps ?? 0) - (-0.2592)) < 1e-12, 'onOrderSent 按 130% 负净费率落关联');
  const pos1 = trader.active()[0]!;
  assert.ok(Math.abs((pos1.grossFeesUsd ?? 0) - pos1.qty * 100 * 0.864 / 10_000) < 1e-12);
  assert.ok(Math.abs((pos1.rebateUsd ?? 0) - (pos1.grossFeesUsd ?? 0) * 1.3) < 1e-12);
  assert.ok(pos1.feesUsd < 0, '130% 返佣下持仓净手续费为负');
  assert.ok(Math.abs(pos1.feesUsd - ((pos1.grossFeesUsd ?? 0) - (pos1.rebateUsd ?? 0))) < 1e-12);

  // 反手（flip）平多开空
  state.clock = T0 + 15_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.2, T0 + 14_500);
  setEntQuote('SNDK', 100.2, T0 + 15_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 14_500);
  setLeadQuote('SNDKUSDT', 100.0, T0 + 15_000);
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.2, note: 'flipped', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  trader.onLeadTick(SNDK_BIN, T0 + 15_000);
  await settle();
  await trader.idle();
  const trade1 = trader.history()[0]!;
  assert.equal(trade1.reason, 'flip');
  assert.ok(trade1.feesUsd < 0, '已平仓成交净手续费为负（返佣超实扣）');
  assert.ok(trade1.netUsd > trade1.grossUsd, '130% 返佣下净盈亏高于毛盈亏');
  assert.ok(Math.abs((trade1.grossFeesUsd ?? 0) - (trade1.rebateUsd ?? 0) - trade1.feesUsd) < 1e-12);
  assert.ok(Math.abs((trade1.netBeforeRebateUsd ?? 0) + (trade1.rebateUsd ?? 0) - trade1.netUsd) < 1e-12);
  assert.ok((trade1.rebateUsd ?? 0) > (trade1.grossFeesUsd ?? 0));
  // flip 建出的新仓 plan 同样保留 grossFeeBps 与 rebateRate = 1.3
  const flippedPos = trader.active()[0]!;
  assert.ok(Math.abs((flippedPos.plan.grossFeeBps ?? 0) - 0.864) < 1e-12);
  assert.ok(Math.abs((flippedPos.plan.rebateRate ?? 0) - 1.3) < 1e-12);
  // flip 部分成交（filled < priorRem）后人工结清（dismiss）同样保持 T3 费用守恒
  const flipPartialClock = T0 + 20_000;
  state.clock = flipPartialClock;
  state.accountAt = flipPartialClock;
  setEntQuote('SNDK', 100.0, flipPartialClock - 500);
  setEntQuote('SNDK', 100.0, flipPartialClock);
  setLeadQuote('SNDKUSDT', 100.0, flipPartialClock - 500);
  setLeadQuote('SNDKUSDT', 100.2, flipPartialClock);
  const partialFillQty = Number((flippedPos.qty / 2).toFixed(2));
  state.placeQueue.push({
    outcome: () => ({ kind: 'done', filledQty: partialFillQty, avgPrice: 100.0, note: 'partial-flip', confirmAt: flipPartialClock, confirmSource: 'sync' }),
  });
  trader.onLeadTick(SNDK_BIN, flipPartialClock);
  await settle();
  await trader.idle();
  const afterPartial = trader.active()[0]!;
  assert.equal(afterPartial.id, flippedPos.id);
  assert.ok(Math.abs((afterPartial.grossFeesUsd ?? 0) - (afterPartial.rebateUsd ?? 0) - afterPartial.feesUsd) < 1e-12);
  // 再发一次刚好只平完原仓、无新仓腿（newFill === 0）的 flip
  const flipExactClock = T0 + 22_000;
  state.clock = flipExactClock;
  state.accountAt = flipExactClock;
  setEntQuote('SNDK', 99.9, flipExactClock - 500);
  setEntQuote('SNDK', 99.9, flipExactClock);
  setLeadQuote('SNDKUSDT', 99.9, flipExactClock - 500);
  setLeadQuote('SNDKUSDT', 100.1, flipExactClock);
  const remAfterPartial = afterPartial.qty - afterPartial.exitQty;
  state.placeQueue.push({
    outcome: () => ({ kind: 'done', filledQty: remAfterPartial, avgPrice: 99.9, note: 'exact-close-flip', confirmAt: flipExactClock, confirmSource: 'sync' }),
  });
  trader.onLeadTick(SNDK_BIN, flipExactClock);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 0);
  const exactFlipTrade = trader.history()[0]!;
  assert.equal(exactFlipTrade.id, flippedPos.id);
  assert.ok(Math.abs((exactFlipTrade.grossFeesUsd ?? 0) - (exactFlipTrade.rebateUsd ?? 0) - exactFlipTrade.feesUsd) < 1e-12);
  assert.ok(Math.abs((exactFlipTrade.netBeforeRebateUsd ?? 0) + (exactFlipTrade.rebateUsd ?? 0) - exactFlipTrade.netUsd) < 1e-12);
  const v1 = trader.view();
  assert.ok(Math.abs((v1.todayNetBeforeRebateUsd ?? 0) + (v1.todayRebateUsd ?? 0) - v1.todayNetUsd) < 1e-12);
  assert.ok(Math.abs((v1.todayGrossFeesUsd ?? 0) - ((trade1.grossFeesUsd ?? 0) + (exactFlipTrade.grossFeesUsd ?? 0))) < 1e-12);

  // 跨 UTC 自然日清零当日四项，但 totals 与 byPair 累计保留
  state.clock = T0 + 86_400_000 + 10_000;
  const vNextDay = trader.view();
  assert.equal(vNextDay.todayNetUsd, 0);
  assert.equal(vNextDay.todayGrossFeesUsd, 0);
  assert.equal(vNextDay.todayRebateUsd, 0);
  assert.equal(vNextDay.todayNetBeforeRebateUsd, 0);
  assert.equal(vNextDay.totals.trades, 2);
  assert.ok((vNextDay.totals.rebateUsd ?? 0) > 0);

  // 1.5) beforeSend 阶段 gapGuardProblem 复核：streamAt 在发单前突然超期时拦截开仓；flip 则降级为 reduceOnly 平仓
  state.clock = T0 + 86_400_000 + 20_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, state.clock - 15_000, 0.01, state.clock - 9_500);
  setLeadQuote('SNDKUSDT', 100.0, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.2, state.clock);
  const sentBeforeGuard = state.sent.length;
  const openSentAt = state.clock;
  state.beforePlace = () => {
    state.beforePlace = null;
    state.clock = openSentAt + 2_000;
    state.accountAt = state.clock;
  };
  trader.onLeadTick(SNDK_BIN, openSentAt);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, sentBeforeGuard, 'beforeSend 复核时 streamAt 已超期，拦截开新仓不发单');
  assert.match(trader.view().lastSkip?.reason ?? '', /新鲜度阈值/);

  // 先正常开一笔仓，再验证 flip 在 beforeSend 遇 streamAt 超期时降级为 reduceOnly 平仓
  state.clock = openSentAt + 10_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, state.clock - 1_000, 0.01, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.0, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.2, state.clock);
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.0, note: 'opened-for-guard', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  trader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 1);

  const flipGuardT = state.clock + 9_000; // streamAt=state.clock-500，距 flipGuardT 为 9.5s <= 10s
  state.clock = flipGuardT;
  state.accountAt = flipGuardT;
  setLeadQuote('SNDKUSDT', 100.2, flipGuardT - 500);
  setLeadQuote('SNDKUSDT', 100.0, flipGuardT);
  const sentBeforeFlipGuard = state.sent.length;
  state.beforePlace = order => {
    if (!order.reduceOnly) {
      state.beforePlace = null;
      state.clock = flipGuardT + 2_000; // beforeSend 复核时 streamAt 达 11.5s > 10s -> open_guard 触发降级为 reduceOnly 平仓
      state.accountAt = state.clock;
    }
  };
  trader.onLeadTick(SNDK_BIN, flipGuardT);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, sentBeforeFlipGuard + 1, 'flip 在 beforeSend 遇 streamAt 超期时降级为只减仓平仓');
  assert.equal(state.sent.at(-1)?.reduceOnly, true);
  assert.equal(trader.active().length, 0);

  // 1.6) 部分平仓后卡住人工结清（dismiss）同样保持 T3 费用守恒，且不完整 summary 归一化仍守恒
  state.clock += 5_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, state.clock - 500, 0.01, state.clock);
  setLeadQuote('SNDKUSDT', 100.0, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.2, state.clock);
  trader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  await trader.idle();
  const dismissPos = trader.active()[0]!;
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: Number((order.qty / 2).toFixed(2)), avgPrice: 100.05, note: 'partial-close', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  trader.manualClose({ id: dismissPos.id });
  await settle();
  await trader.idle();
  const stuckPos: ScalpLivePosition = { ...trader.active()[0]!, state: 'stuck', note: 'test-stuck' };
  store.setState(SCALP_LIVE_ACTIVE_KEY, [stuckPos], state.clock);
  store.setState(SCALP_LIVE_SUMMARY_KEY, {
    day: Math.floor(state.clock / 86_400_000) * 86_400_000,
    dayNetUsd: 1.0,
    dayRebateUsd: 0.2,
    totals: { trades: 1, wins: 1, netUsd: 1.0, rebateUsd: 0.2 },
    byPair: { 'binance:SNDKUSDT|entropy:SNDK': { pairKey: 'binance:SNDKUSDT|entropy:SNDK', trades: 1, wins: 1, netUsd: 1.0, grossUsd: 1.05, feesUsd: 0.05, rebateUsd: 0.2 } },
  }, state.clock);
  const partialSummaryTrader = h.build();
  assert.ok(Math.abs((partialSummaryTrader.view().todayNetBeforeRebateUsd ?? 0) - 0.8) < 1e-12, '缺 dayNetBeforeRebateUsd 时按 dayNetUsd - dayRebateUsd 守恒');
  assert.ok(Math.abs((partialSummaryTrader.view().totals.netBeforeRebateUsd ?? 0) - 0.8) < 1e-12);
  assert.ok(Math.abs((partialSummaryTrader.view().byPair[0]!.netBeforeRebateUsd ?? 0) - 0.8) < 1e-12);
  partialSummaryTrader.dismiss({ id: dismissPos.id, confirm: 'DISMISS' });
  state.book.clear();
  const dismissedTrade = partialSummaryTrader.history()[0]!;
  assert.equal(dismissedTrade.reason, 'dismissed');
  assert.ok(Math.abs((dismissedTrade.grossFeesUsd ?? 0) - (dismissedTrade.rebateUsd ?? 0) - dismissedTrade.feesUsd) < 1e-12);
  assert.ok(Math.abs((dismissedTrade.netBeforeRebateUsd ?? 0) + (dismissedTrade.rebateUsd ?? 0) - dismissedTrade.netUsd) < 1e-12);

  // 重新开仓一笔用于后续升级前旧仓构造
  state.clock += 5_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.0, state.clock - 500, 0.01, state.clock);
  setLeadQuote('SNDKUSDT', 100.0, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.2, state.clock);
  partialSummaryTrader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  await partialSummaryTrader.idle();
  assert.equal(partialSummaryTrader.active().length, 1);

  // 2) 升级前旧仓（无 grossFeesUsd / rebateUsd）与旧 summary 重启兼容
  const legacyPos: ScalpLivePosition = {
    ...partialSummaryTrader.active()[0]!,
    id: 'legacy-open-1',
    feesUsd: 0.01,
  };
  delete legacyPos.grossFeesUsd;
  delete legacyPos.rebateUsd;
  store.setState(SCALP_LIVE_ACTIVE_KEY, [legacyPos], state.clock);
  store.setState(SCALP_LIVE_SUMMARY_KEY, {
    day: Math.floor(state.clock / 86_400_000) * 86_400_000,
    dayNetUsd: -0.5,
    totals: { trades: 1, wins: 0, netUsd: -0.5 },
    byPair: { 'binance:SNDKUSDT|entropy:SNDK': { pairKey: 'binance:SNDKUSDT|entropy:SNDK', trades: 1, wins: 0, netUsd: -0.5, grossUsd: -0.48, feesUsd: 0.02 } },
  }, state.clock);
  const reborn = h.build();
  assert.equal(reborn.view().todayNetBeforeRebateUsd, -0.5);
  assert.equal(reborn.view().todayRebateUsd, 0);
  state.accountAt = state.clock;
  setEntQuote('SNDK', 100.1, state.clock);
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.1, note: 'closed', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  reborn.manualClose({ id: 'legacy-open-1' });
  await settle();
  await reborn.idle();
  const closedLegacy = reborn.history()[0]!;
  assert.equal(closedLegacy.id, 'legacy-open-1');
  assert.ok(Math.abs((closedLegacy.grossFeesUsd ?? 0) - (closedLegacy.rebateUsd ?? 0) - closedLegacy.feesUsd) < 1e-12);
  assert.ok(Math.abs((closedLegacy.netBeforeRebateUsd ?? 0) + (closedLegacy.rebateUsd ?? 0) - closedLegacy.netUsd) < 1e-12);

  // 2.5) 80% 旧汇总与 130% 新成交混合叠加守恒，且 rebateRate 超过 ENTROPY_MAX_REBATE_RATE(2) 被钳位
  state.clock += 5_000;
  state.accountAt = state.clock;
  state.feeRate = () => ({ grossFeeBps: 0.864, rebateRate: 5, rebateBps: 4.32, netFeeBps: -3.456 });
  store.setState(SCALP_LIVE_SUMMARY_KEY, {
    day: Math.floor(state.clock / 86_400_000) * 86_400_000,
    dayNetUsd: 0.9667,
    dayGrossFeesUsd: 0.0865,
    dayRebateUsd: 0.0692,
    dayNetBeforeRebateUsd: 0.8975,
    totals: { trades: 1, wins: 1, netUsd: 0.9667, grossUsd: 0.984, feesUsd: 0.0173, grossFeesUsd: 0.0865, rebateUsd: 0.0692, netBeforeRebateUsd: 0.8975 },
    byPair: { 'binance:SNDKUSDT|entropy:SNDK': { pairKey: 'binance:SNDKUSDT|entropy:SNDK', trades: 1, wins: 1, netUsd: 0.9667, grossUsd: 0.984, feesUsd: 0.0173, grossFeesUsd: 0.0865, rebateUsd: 0.0692, netBeforeRebateUsd: 0.8975 } },
  }, state.clock);
  const clampedTrader = h.build();
  setEntQuote('SNDK', 100.0, state.clock - 500, 0.01, state.clock);
  setLeadQuote('SNDKUSDT', 100.0, state.clock - 500);
  setLeadQuote('SNDKUSDT', 100.2, state.clock);
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.0, note: 'clamped-open', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  clampedTrader.onLeadTick(SNDK_BIN, state.clock);
  await settle();
  await clampedTrader.idle();
  const clampedPos = clampedTrader.active()[0]!;
  assert.equal(clampedPos.plan.rebateRate, 2, '异常 rebateRate=5 钳位至 ENTROPY_MAX_REBATE_RATE=2');
  assert.ok(Math.abs(clampedPos.plan.feeBps - (-0.864)) < 1e-12);
  state.feeRate = () => fullRate;
  state.placeQueue.push({
    outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.0, note: 'clamped-close', confirmAt: state.clock, confirmSource: 'sync' }),
  });
  clampedTrader.manualClose({ id: clampedPos.id });
  await settle();
  await clampedTrader.idle();
  const mixedView = clampedTrader.view();
  assert.equal(mixedView.totals.trades, 2);
  assert.ok(Math.abs((mixedView.todayNetBeforeRebateUsd ?? 0) + (mixedView.todayRebateUsd ?? 0) - mixedView.todayNetUsd) < 1e-12, '80% 旧笔与 130% 新笔混合汇总守恒');
  assert.ok(Math.abs((mixedView.totals.grossFeesUsd ?? 0) - (mixedView.totals.rebateUsd ?? 0) - (mixedView.totals.feesUsd ?? 0)) < 1e-12);

  // 3) 引擎 scalpView：验证独立钱包不跨账户借用主 Entropy 快照、子账户借用主账户快照时推荐折扣置 0、自有快照优先生效，且 feeModel 不含地址/哈希
  const eDir = makeTempDir('dex-scalp-fee-model-');
  const eStore = openVarLighterStore(path.join(eDir, 'varlighter.sqlite'));
  let eEngine: ReturnType<typeof createVarLighterEngine> | null = null;
  t.after(() => { if (eEngine) eEngine.close(); else eStore.close(); removeTempDir(eDir); });
  let engineKeys: LiveKeys = { ...ALL_KEYS };
  const keysStore: LiveKeysStore = {
    read: () => ({ keys: engineKeys, problem: null }),
    view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: true }),
    accounts: () => ({ entropy: { address: ENTROPY_ADDRESS }, entropy_scalp: { address: SCALP_ADDRESS } }),
    set: () => { throw new Error('unused'); },
    remove: () => { throw new Error('unused'); },
  };
  const fetchImpl = (async (url: string) => {
    if (String(url).includes('exchangeInfo')) {
      return Response.json({
        symbols: [
          { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
          { symbol: 'AAPLUSDT', baseAsset: 'AAPL', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
        ],
      });
    }
    if (String(url).includes('hyperliquid')) {
      return Response.json([
        {
          universe: [
            { name: 'io:NVDA', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled' },
            { name: 'io:AAPL', szDecimals: 2, deployerFeeScale: '1', growthMode: 'disabled' },
            { name: 'io:BTC', szDecimals: 3, deployerFeeScale: '1', growthMode: 'enabled' },
          ],
          collateralToken: 0,
        },
        [{ markPx: '145' }, { markPx: '230' }, { markPx: '95000' }],
      ]);
    }
    if (String(url).includes('orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [
          { symbol: 'NVDA', market_id: 112, market_type: 'perp', supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', last_trade_price: 145, status: 'active' },
          { symbol: 'AAPL', market_id: 113, market_type: 'perp', supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', last_trade_price: 230, status: 'active' },
          { symbol: 'BTC', market_id: 114, market_type: 'perp', supported_size_decimals: 3, supported_price_decimals: 1, min_base_amount: '0.001', min_quote_amount: '10', last_trade_price: 95000, status: 'active' },
        ],
      });
    }
    return Response.json({ listings: [], order_book_details: [] });
  }) as typeof fetch;
  const engine = createVarLighterEngine({
    store: eStore,
    fetchImpl,
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }) as SocketLike,
    now: () => T0,
    liveKeys: keysStore,
  });
  eEngine = engine;
  await engine.refreshCatalog(new AbortController().signal, 'lighter');
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  engine.startStreams();
  // 首次 scalp() 触发 Binance 目录拉取
  engine.views.scalp();
  await settle();
  await settle();

  // 先仅写入主 Entropy 账户的快照（0.00035 + 4% 推荐折扣）：独立剥头皮钱包（master 未设）绝不跨账户借用，仍走目录回退 0.90 / -0.27
  eStore.addEntropyFeeSnapshot({
    accountHash: entropyAccountHashOf(ENTROPY_ADDRESS),
    at: T0 - 90_000,
    userCrossRate: 0.00035,
    userAddRate: 0.0001,
    referralDiscount: 0.04,
    stakingDiscount: 0,
    hypePriceUsd: 66,
    assumedFeeBps: 0.2,
  });
  const catalogView = engine.views.scalp({ touch: false });
  assert.equal(catalogView.feeModel?.source, 'catalog', '独立剥头皮钱包不借用主 Entropy 账户快照');
  assert.ok(Math.abs((catalogView.feeModel?.rebateRate ?? 0) - 1.3) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.selfRebateRate ?? 0) - 0.8) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.referrerRebateRate ?? 0) - 0.5) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.grossFeeBps ?? 0) - 0.9) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.rebateBps ?? 0) - 1.17) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.selfRebateBps ?? 0) - 0.72) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.referrerRebateBps ?? 0) - 0.45) < 1e-12);
  assert.ok(Math.abs((catalogView.feeModel?.netFeeBps ?? 0) - (-0.27)) < 1e-12);
  assert.ok(!/0x[0-9a-f]{16,}/i.test(JSON.stringify(catalogView.feeModel)));
  assert.ok(!JSON.stringify(catalogView.feeModel).toLowerCase().includes(SCALP_ADDRESS.slice(-8).toLowerCase()));

  // 切换为显式子账户（master = ENTROPY_ADDRESS），在子账户自身尚未同步前借用主账户档位（0.00035）且 referralDiscount 强制归 0 -> 0.70 / -0.21 bps
  engineKeys = { ...ALL_KEYS, entropy_scalp: { address: SCALP_ADDRESS, master: ENTROPY_ADDRESS, privateKey: SCALP_KEY } };
  const subFallbackView = engine.views.scalp({ touch: false });
  assert.equal(subFallbackView.feeModel?.source, 'snapshot');
  assert.equal(subFallbackView.feeModel?.referralDiscount, 0, '子账户借用主账户快照时不继承推荐折扣');
  assert.ok(Math.abs((subFallbackView.feeModel?.grossFeeBps ?? 0) - 0.7) < 1e-12);
  assert.ok(Math.abs((subFallbackView.feeModel?.netFeeBps ?? 0) - (-0.21)) < 1e-12);

  // 写入 entropy_scalp 自身快照（HL Tier 0 + 4% 推荐折扣）：自有快照优先 -> 0.864 / 1.1232 / -0.2592 / 往返 -0.5184
  eStore.addEntropyFeeSnapshot({
    accountHash: entropyAccountHashOf(SCALP_ADDRESS),
    at: T0 - 60_000,
    userCrossRate: 0.00045,
    userAddRate: 0.00015,
    referralDiscount: 0.04,
    stakingDiscount: 0,
    hypePriceUsd: 66,
    assumedFeeBps: -0.2592,
  });
  const snapView = engine.views.scalp({ touch: false });
  assert.equal(snapView.feeModel?.source, 'snapshot');
  assert.ok(Math.abs((snapView.feeModel?.grossFeeBps ?? 0) - 0.864) < 1e-12);
  assert.ok(Math.abs((snapView.feeModel?.rebateBps ?? 0) - 1.1232) < 1e-12);
  assert.ok(Math.abs((snapView.feeModel?.selfRebateBps ?? 0) - 0.6912) < 1e-12);
  assert.ok(Math.abs((snapView.feeModel?.referrerRebateBps ?? 0) - 0.432) < 1e-12);
  assert.ok(Math.abs((snapView.feeModel?.netFeeBps ?? 0) - (-0.2592)) < 1e-12);
  assert.ok(Math.abs((snapView.feeModel?.roundTripNetFeeBps ?? 0) - (-0.5184)) < 1e-12);
  const nvdaCand = snapView.candidates.find(c => c.symbol === 'NVDA');
  const aaplCand = snapView.candidates.find(c => c.symbol === 'AAPL');
  assert.ok(nvdaCand && Math.abs((nvdaCand.feeBps ?? 0) - (-0.2592)) < 1e-12);
  assert.ok(aaplCand && Math.abs((aaplCand.feeBps ?? 0) - (-2.592)) < 1e-12, '非 growthMode 候选按 10× 算（-2.592 bps）');
  assert.ok(!JSON.stringify(snapView.feeModel).includes(entropyAccountHashOf(SCALP_ADDRESS)));

  // 4) SymbolView.scalpFeeBps 多场景（快照 Growth -0.2592、非 Growth -2.592、无剥头皮关联省略）与默认负费率回测
  const nvdaSymbol = engine.views.symbol('lighter:NVDA|entropy:NVDA', 24, 0);
  assert.equal(nvdaSymbol.scalpBacktestKey, 'binance:NVDAUSDT|entropy:NVDA');
  assert.ok(Math.abs((nvdaSymbol.scalpFeeBps ?? 0) - (-0.2592)) < 1e-12, 'Growth 快照 SymbolView.scalpFeeBps 为 -0.2592');
  const aaplSymbol = engine.views.symbol('lighter:AAPL|entropy:AAPL', 24, 0);
  assert.equal(aaplSymbol.scalpBacktestKey, 'binance:AAPLUSDT|entropy:AAPL');
  assert.ok(Math.abs((aaplSymbol.scalpFeeBps ?? 0) - (-2.592)) < 1e-12, '非 Growth 快照 SymbolView.scalpFeeBps 为 -2.592');
  const btcSymbol = engine.views.symbol('lighter:BTC|entropy:BTC', 24, 0);
  assert.equal(btcSymbol.scalpBacktestKey, null);
  assert.equal('scalpFeeBps' in btcSymbol, false, '无剥头皮关联配对不输出 scalpFeeBps');
  await assert.rejects(
    () => engine.views.scalpBacktest({ mode: 'scalp', symbol: 'binance:NVDAUSDT|entropy:NVDA', hours: 1 }),
    (err: unknown) => err instanceof Error && /还没有逐笔录制库/.test(err.message),
    '省略 feeBps 时自动套用 -0.2592 通过参数校验并进入逐笔库检查',
  );
});

test('P0-3：剥头皮 recordClosed 写盘失败设脏后，openGate 拒开新仓且下次 sendOrder 事务原子刷出脏 history/summary 保住日亏熔断', async t => {
  const h = setupScalpHarness(t);
  const { store, state, setLeadQuote, setEntQuote, settle } = h;
  let failTx = false;
  const flaky: typeof store = {
    ...store,
    writeLiveTransaction(work) {
      if (failTx) throw new Error('SQLITE_BUSY');
      store.writeLiveTransaction(work);
    },
  };
  const trader = h.build(flaky);
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
  const NVDA_BIN = makeCand('NVDAUSDT', 'NVDA', 102);
  state.candidates.set(NVDA_BIN.pairKey, NVDA_BIN);
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, dailyLossUsd: 5, maxOpen: 2, maxNotionalUsd: 2_000, requireGrowthMode: true, maxQuoteAgeSec: 5 },
    pairs: {
      [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, exitBps: 8, windowMs: 1_000, followShare: 0.5, notionalUsd: 500, cooldownSec: 0, maxHoldSec: 10 },
      [NVDA_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, exitBps: 8, windowMs: 1_000, followShare: 0.5, notionalUsd: 500, cooldownSec: 0, maxHoldSec: 60 },
    },
  }, k => state.candidates.get(k));

  // 1) 开两笔仓：SNDK 与 NVDA
  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  await trader.idle();

  setLeadQuote('NVDAUSDT', 100, T0 + 4_000);
  setEntQuote('NVDA', 100, T0 + 4_000);
  setLeadQuote('NVDAUSDT', 100.2, T0 + 5_000);
  setEntQuote('NVDA', 100, T0 + 5_000);
  trader.onLeadTick(NVDA_BIN, T0 + 5_000);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 2);

  // 2) SNDK 触发平仓亏损 ~$10（超过 dailyLossUsd=5），回报后写盘遇 SQLITE_BUSY 导致 history/summary 留脏
  const sndkPos = trader.active().find(p => p.pairKey === SNDK_BIN.pairKey)!;
  state.clock = T0 + 16_000;
  state.accountAt = state.clock;
  setEntQuote('SNDK', 98.0, T0 + 16_000);
  setLeadQuote('SNDKUSDT', 98.0, T0 + 16_000);
  state.placeQueue.push({
    outcome: order => {
      failTx = true;
      return { kind: 'done', filledQty: order.qty, avgPrice: 98.0, note: 'filled', ackAt: state.clock, confirmAt: state.clock, confirmSource: 'sync' };
    },
    real: order => order.qty,
  });
  trader.manualClose({ id: sndkPos.id });
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 1, 'SNDK 已从内存 active 移除');
  assert.equal((store.state<unknown[]>(SCALP_LIVE_HISTORY_KEY) ?? []).length, 0, '写盘失败后磁盘尚无平仓记录');

  // 3) 此时仍有脏键未落盘：来新的开仓信号必须被 openGate 拦截，不得覆盖 active 丢账！
  state.clock = T0 + 17_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 98.0, T0 + 16_000);
  setEntQuote('SNDK', 98.0, T0 + 16_000);
  setLeadQuote('SNDKUSDT', 98.2, T0 + 17_000);
  setEntQuote('SNDK', 98.0, T0 + 17_000);
  const sendsBeforeGate = state.sent.length;
  trader.onLeadTick(SNDK_BIN, T0 + 17_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, sendsBeforeGate, 'hasDirty() 期间 openGate 必须拒绝新开仓');

  // 4) 写库恢复后对仍在持的 NVDA 执行平仓 sendOrder：
  //    sendOrder 落盘事务必须把脏 history/summary 与新 active/runtime 同事务一起刷盘！
  //    假设发单后立刻崩溃（不等平仓成交），重启后 SNDK 的平仓记录与日亏熔断必须完整保留！
  failTx = false;
  state.clock = T0 + 18_000;
  state.accountAt = state.clock;
  setEntQuote('NVDA', 100.0, T0 + 18_000);
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '进程崩溃前断网' }, real: 0 });
  trader.manualClose({ id: trader.active()[0]!.id });
  await settle();
  await trader.idle();

  const diskHistory = store.state<unknown[]>(SCALP_LIVE_HISTORY_KEY) ?? [];
  const diskSummary = store.state<{ totals: { trades: number }; dayNetUsd: number }>(SCALP_LIVE_SUMMARY_KEY);
  assert.equal(diskHistory.length, 1, 'sendOrder 事务必须把此前脏 history 同步落盘');
  assert.ok(diskSummary && diskSummary.totals.trades === 1 && diskSummary.dayNetUsd < -5, 'sendOrder 事务必须同步落盘脏 summary 并保留日亏');

  const rebooted = h.build(store);
  assert.equal(rebooted.history().length, 1, '重启后已平仓账本完整保留');
  assert.ok(rebooted.view().todayNetUsd < -5, '重启后当日已实现亏损不丢失，继续守住日亏熔断');
});

test('DEX 累计下界：剥头皮重启仍拒绝低于已见部分成交的终态，核清后按原量认领', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
  trader.updateConfig({
    on: true, limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, windowMs: 1_000, notionalUsd: 500 } },
  }, k => state.candidates.get(k));
  state.clock = state.accountAt = T0 + 5_000;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '断联' }, real: 0.4 });
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  await trader.idle();
  state.clock += 5_000;
  state.resolveQueue.push({ kind: 'unknown', active: true, observedFilledQty: 0.4, reason: '活动单' });
  await trader.drive();
  const reboot = h.build();
  for (const qty of [0, 0.3]) {
    state.clock += 5_000;
    state.resolveQueue.push({ kind: 'done', filledQty: qty, avgPrice: qty ? 100 : null, note: '回退终态' });
    await reboot.drive();
    assert.equal(reboot.active()[0]?.pending?.clientId, state.sent[0]!.clientId);
  }
  state.clock += 5_000;
  state.resolveQueue.push({ kind: 'done', filledQty: 0.4, avgPrice: 100, note: '原号核清' });
  await reboot.drive();
  assert.equal(reboot.active()[0]?.state, 'open');
  assert.equal(reboot.active()[0]?.qty, 0.4);
  assert.equal(state.sent.length, 1);
});

test('P1-7：剥头皮未知单在活动单、身份冲突与查无叠加外部持仓变化时禁止按账户差额结单', async t => {
  const cases: Array<[string, ResolveOutcome, number]> = [
    ['活动单（这笔单还挂着）', { kind: 'unknown', reason: '这笔单还挂着', active: true }, 5],
    ['身份冲突', { kind: 'unknown', reason: '交易所返回的订单身份与原订单不符', conflict: true }, 5],
    ['超量成交', { kind: 'done', filledQty: 10, avgPrice: 100, note: '回报量异常' }, 0],
    ['查无此单叠加外部/ADL 同向仓位变化', { kind: 'absent', reason: '交易所查无此单' }, 5],
  ];
  for (const [label, resolveOutcome, externalSize] of cases) {
    const h = setupScalpHarness(t);
    const { state, setLeadQuote, setEntQuote, settle } = h;
    const trader = h.build();
    const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
    trader.updateConfig({
      on: true,
      limits: DEFAULT_SCALP_LIVE_LIMITS,
      pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, windowMs: 1_000, notionalUsd: 500 } },
    }, k => state.candidates.get(k));

    state.clock = T0 + 5_000;
    state.accountAt = state.clock;
    state.placeQueue.push({ outcome: { kind: 'unknown', reason: '网络抖动' }, real: 0 });
    setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
    setEntQuote('SNDK', 100, T0 + 4_000);
    setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
    setEntQuote('SNDK', 100, T0 + 5_000);
    trader.onLeadTick(SNDK_BIN, T0 + 5_000);
    await settle();
    await trader.idle();
    assert.equal(trader.active()[0]!.state, 'opening');

    // 模拟交易所账户出现同向持仓差额，并推进时间超过 ORDER_EXPIRY_MS.entropy（60s）
    state.book.set('SNDK', externalSize);
    state.clock = T0 + 5_000 + 65_000;
    state.resolveQueue.push(resolveOutcome);
    await trader.drive();
    assert.equal(trader.active()[0]!.state, 'opening', `${label}：严禁按账户差额结单`);
    assert.ok(trader.active()[0]!.pending !== null, `${label}：必须保留 pending 待核对`);
    const reboot = h.build();
    state.book.set('SNDK', 0);
    state.clock += 5_000;
    state.resolveQueue.push({ kind: 'absent', reason: '交易所查无此单' });
    await reboot.drive();
    assert.equal(reboot.active()[0]?.pending?.clientId, state.sent[0]!.clientId, `${label}：重启后的查无和平仓不能抹掉此前的反证`);
    assert.equal(state.sent.length, 1);
    state.clock += 5_000;
    state.book.set('SNDK', state.sent[0]!.qty);
    state.resolveQueue.push({ kind: 'done', filledQty: state.sent[0]!.qty, avgPrice: 100, note: '原号核实' });
    await reboot.drive();
    assert.equal(reboot.active()[0]?.state, 'open', `${label}：原号核实后正常认领`);
  }
});

test('R3 P0-10/P2-19：growthMode=null 与 XYZ 同址碰撞均被 openGate 拦截', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  const origCand = state.candidates.get(SNDK_BIN.pairKey)!;
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;

  // 1) growthMode === null 且 requireGrowthMode === true -> 必须拦截开仓
  state.candidates.set(SNDK_BIN.pairKey, {
    ...origCand,
    entropy: { ...origCand.entropy, market: { ...origCand.entropy.market, growthMode: null } },
  });
  const trader1 = h.build();
  trader1.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, requireGrowthMode: true },
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, windowMs: 1_000, notionalUsd: 500 } },
  }, k => state.candidates.get(k));
  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  const nullGrowthCand = state.candidates.get(SNDK_BIN.pairKey)!;
  trader1.onLeadTick(nullGrowthCand, T0 + 5_000);
  await settle();
  await trader1.idle();
  assert.equal(state.sent.length, 0, 'growthMode=null 时不得开仓');
  assert.match(trader1.view().lastSkip?.reason ?? '', /Growth Mode|growthMode/i);

  // 2) 恢复 growthMode=enabled，但 XYZ 地址与剥头皮账户同址 -> openGate 必须拦下
  state.candidates.set(SNDK_BIN.pairKey, origCand);
  state.keys = { ...ALL_KEYS, xyz: { address: SCALP_ADDRESS, privateKey: '0x' + '55'.repeat(32) } };
  state.clock = T0 + 6_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.4, T0 + 6_000);
  setEntQuote('SNDK', 100, T0 + 6_000);
  trader1.onLeadTick(SNDK_BIN, T0 + 6_000);
  await settle();
  await trader1.idle();
  assert.equal(state.sent.length, 0, 'XYZ 同址碰撞时不得发单');
  assert.match(trader1.view().lastSkip?.reason ?? '', /XYZ/);
});

test('R3 P1-30：多标的并行时 trail 峰值刷新不触发 hasDirty()，不阻塞另一标的开仓', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  const NVDA_BIN = makeCand('NVDAUSDT', 'NVDA', 2);
  state.candidates.set(NVDA_BIN.pairKey, NVDA_BIN);
  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxOpen: 2, maxNotionalUsd: 2_000 },
    pairs: {
      [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, exit: 'trail', trailBps: 8, triggerBps: 8, windowMs: 1_000, notionalUsd: 300 },
      [NVDA_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, exit: 'trail', trailBps: 8, triggerBps: 8, windowMs: 1_000, notionalUsd: 300 },
    },
  }, k => state.candidates.get(k));

  // 1) SNDK 先开多仓
  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 1);

  // 2) SNDK 领先价走高刷新 bestLeadMid（仅标记 deferredActiveDirty，不置 hasDirty()）
  state.clock = T0 + 6_000;
  state.accountAt = state.clock;
  setLeadQuote('SNDKUSDT', 100.35, T0 + 6_000);
  trader.onLeadTick(SNDK_BIN, T0 + 6_000);
  assert.equal(trader.active()[0]!.bestLeadMid, 100.35);

  // 3) 未执行 drive() 前，NVDA 收到触发信号：不得被 SNDK 的峰值刷新卡在 hasDirty()！
  setLeadQuote('NVDAUSDT', 100, T0 + 5_000);
  setEntQuote('NVDA', 100, T0 + 5_000);
  setLeadQuote('NVDAUSDT', 100.2, T0 + 6_000);
  setEntQuote('NVDA', 100, T0 + 6_000);
  trader.onLeadTick(NVDA_BIN, T0 + 6_000);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 2, 'trail 刷新峰值不得阻塞第二标的开仓');
});

test('R3 P1-31：停机中止（stopped=true）与冷重启前 2 次查单异常不误判 stuck/halt', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, windowMs: 1_000, notionalUsd: 300 } },
  }, k => state.candidates.get(k));

  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: 'timeout' }, real: 0 });
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  await trader.idle();
  assert.equal(trader.active()[0]!.state, 'opening');

  // 超过 15 分钟且服务停机（state.stopped=true）：连续调用 5 次 drive() 均不得误判 stuck 或 halt
  state.stopped = true;
  state.readFails = true;
  state.clock = T0 + 20 * 60_000;
  for (let i = 0; i < 5; i++) {
    state.clock += 5_000;
    state.resolveQueue.push({ kind: 'unknown', reason: 'aborted' });
    await trader.drive();
  }
  assert.equal(trader.active()[0]!.state, 'opening', '停机中止查单不得推进 stuck');
  assert.equal(trader.view().halt, null, '停机中止查单不得置 halt');

  // 重启恢复后，第 1 次失败、第 2 次查到成交 -> 恢复成功且不进入 stuck
  state.resolveQueue.length = 0;
  state.stopped = false;
  state.readFails = false;
  state.accountAt = state.clock;
  const rebooted = h.build();
  state.resolveQueue.push({ kind: 'unknown', reason: '冷启动网络抖动' });
  await rebooted.drive();
  assert.equal(rebooted.active()[0]!.state, 'opening');
  state.clock += 10_000;
  state.accountAt = state.clock;
  const pendingQty = rebooted.active()[0]!.pending!.qty;
  state.resolveQueue.push({ kind: 'done', filledQty: pendingQty, avgPrice: null, note: 'recovered', confirmAt: state.clock });
  await rebooted.drive();
  const recovered = rebooted.active()[0]!;
  assert.equal(recovered.state, 'open', '冷重启后第 2 次查单恢复成交不应误判 stuck');
  assert.equal(recovered.openedAt, T0 + 5_000, 'P2-23：非 sync 恢复应保持 openedAt=pending.sentAt');
  assert.equal(recovered.orders.at(-1)?.slippageBps, null, 'P2-23：无真实 avgPrice 时 slippageBps 必须为 null');
});

test('R3 P1-32/P2-23：未反映快照 flip 按全额校验降级平仓；发单前下调名义被 beforeSend 拦截；UTC 回拨保日亏；reconcile 检出未启用遗留仓', async t => {
  const h = setupScalpHarness(t);
  const { state, setLeadQuote, setEntQuote, settle } = h;
  state.available = 400;
  const trader = h.build();
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxNotionalUsd: 1_000 },
    pairs: { [SNDK_BIN.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, exit: 'flip', triggerBps: 8, exitBps: 8, windowMs: 1_000, notionalUsd: 350 } },
  }, k => state.candidates.get(k));

  // 1) 开仓 $350（快照时刻 T0 + 4_500，成交确认在 T0 + 5_000 -> 快照尚未反映这笔仓位）
  state.clock = T0 + 5_000;
  state.accountAt = T0 + 4_500;
  setLeadQuote('SNDKUSDT', 100, T0 + 4_000);
  setEntQuote('SNDK', 100, T0 + 4_000);
  setLeadQuote('SNDKUSDT', 100.2, T0 + 5_000);
  setEntQuote('SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_BIN, T0 + 5_000);
  await settle();
  await trader.idle();
  assert.equal(trader.active().length, 1);

  // 2) 调高目标名义至 $700，保持 read.at = T0 + 4_500 < confirmAt (T0 + 5_000)，触发反向信号：
  //    因快照未反映原仓位，flip 不得按增量保证金放行，必须降级为 reduceOnly 纯平仓！
  trader.updateConfig({
    pairs: { [SNDK_BIN.pairKey]: { notionalUsd: 700 } },
  }, k => state.candidates.get(k));
  state.clock = T0 + 6_000;
  setLeadQuote('SNDKUSDT', 100.0, T0 + 6_000);
  setEntQuote('SNDK', 100.1, T0 + 6_000);
  const sentBeforeFlip = state.sent.length;
  trader.onLeadTick(SNDK_BIN, T0 + 6_000);
  await settle();
  await trader.idle();
  assert.equal(state.sent.length, sentBeforeFlip + 1);
  assert.equal(state.sent.at(-1)!.reduceOnly, true, '未反映快照下 flip 必须降级为 reduceOnly 平仓');
  assert.equal(trader.active().length, 0);

  // 3) 发单签名后/网络发包前同步下调 notionalUsd 与 maxNotionalUsd（$500 -> $100）-> beforeSend openGuard 必须拦截拒发
  state.available = 5_000;
  state.clock = T0 + 12_000;
  state.accountAt = state.clock;
  trader.updateConfig({
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxNotionalUsd: 1_000 },
    pairs: { [SNDK_BIN.pairKey]: { notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.candidates.get(k));
  state.beforePlace = () => {
    trader.updateConfig({
      limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxNotionalUsd: 100 },
      pairs: { [SNDK_BIN.pairKey]: { notionalUsd: 100, cooldownSec: 0 } },
    }, k => state.candidates.get(k));
  };
  setLeadQuote('SNDKUSDT', 100.0, T0 + 11_000);
  setEntQuote('SNDK', 100.0, T0 + 11_000);
  setLeadQuote('SNDKUSDT', 100.3, T0 + 12_000);
  setEntQuote('SNDK', 100.0, T0 + 12_000);
  const sentBeforeTighten = state.sent.length;
  trader.onLeadTick(SNDK_BIN, T0 + 12_000);
  await settle();
  await trader.idle();
  state.beforePlace = null;
  assert.equal(state.sent.length, sentBeforeTighten, 'P2-23：beforeSend 必须拦截发单途中已下调超限的签名委托');
  assert.equal(trader.active().length, 0);

  // 4) 跨日 UTC 午夜回拨不得清空当日已实现盈亏
  const prevNet = trader.view().todayNetUsd;
  state.clock = T0 - 60_000; // 墙钟回拨至前一日
  assert.equal(trader.view().todayNetUsd, prevNet, '时钟回拨不得清零当日盈亏');

  // 5) P3：reconcile 检出未启用标的的遗留外部持仓并经两次独立快照确认后触发熔断与告警
  state.book.set('io:STRAY', 2);
  state.clock = T0 + 120_000;
  state.accountAt = state.clock;
  await trader.drive();
  state.clock = T0 + 190_000;
  state.accountAt = state.clock;
  await trader.drive();
  assert.ok(trader.view().halt?.includes('io:STRAY'), `未启用标的的遗留外部持仓须触发对账熔断，实际 halt=${trader.view().halt}`);
  assert.ok(trader.alerts().some(a => a.text.includes('io:STRAY')), '未启用标的的遗留外部持仓须产生对账告警');
});
