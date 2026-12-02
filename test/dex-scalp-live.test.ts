// Entropy 单边剥头皮实盘（src/varlighter/scalp-live.ts & scalp.ts & host & engine 集成）完整 R3 测试：
// - 5 套预设与推荐映射、配置校验与同合约 400、与双腿/测速双向互斥 409、换钥/删钥持仓锁 409
// - 热路径触发、followShare 过滤、maxQuoteAgeSec 过滤、growthMode 与 5% 保证金缓冲
// - 4 种平仓模式（hold/reverse/mirror/timeout 无 tick 定时平仓）+ flip 四分支结算 + 禁开时降级为 reduceOnly reverse
// - R3 故障路径：saveLiveIntent 失败不发单、beforeSend 拦截清理、重启 unknown 不重发、60s 过期 + 账户持仓差（含 otherExpectedEntropy）核对、
//   15m 超时转 stuck + halt、有界平仓重试与 closeNotSentTries 上限、manualClose / dismiss(DISMISS) / resume
// - HTTP host 路由、只读令牌权限与 MCP view=scalp
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { readTokenAllows } from '../src/read-token.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import { DEFAULT_LIVE_SETTINGS, LiveError, createLiveTrader } from '../src/varlighter/live.ts';
import { accountHashOf, type LiveKeys, type LiveKeysStore } from '../src/varlighter/livekeys.ts';
import { pairKey, type LegInfo, type LiveVenue, type PairInfo } from '../src/varlighter/model.ts';
import { ORDER_EXPIRY_MS, createEntropyTrader, type OrderOutcome, type ResolveOutcome, type VenueOrder, type VenueTrader } from '../src/varlighter/orders.ts';
import { DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP, SCALP_PRESETS, parseScalpLiveConfig, parseScalpPairKey, recommendedScalpPreset } from '../src/varlighter/scalp.ts';
import {
  SCALP_CLIENT_ID_BASE, SCALP_LIVE_ACTIVE_KEY, SCALP_LIVE_CONFIG_KEY, SCALP_LIVE_SUMMARY_KEY, createScalpTrader, type ScalpLivePosition, type ScalpTrader,
} from '../src/varlighter/scalp-live.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { AccountSnapshot } from '../src/varlighter/accounts.ts';
import { addressOf } from '../src/aster/eip712.ts';
import { agentResponse } from './fixtures/dex-agent.ts';
import { TOOLS } from '../tools/mcp/readonly.ts';

const T0 = Date.parse('2026-12-01T15:00:00Z');
const ENTROPY_ADDRESS = '0x00000000000000000000000000000000000000ee';
const ENTROPY_KEY = '0x' + '22'.repeat(32);
const ALL_KEYS: LiveKeys = {
  lighter: { accountIndex: 1001, apiKeyIndex: 4, privateKey: '11'.repeat(40) },
  rh: { accountIndex: 2002, apiKeyIndex: 5, privateKey: '33'.repeat(40) },
  entropy: { address: ENTROPY_ADDRESS, privateKey: ENTROPY_KEY },
};

const makeLeg = (venue: 'lighter' | 'rh' | 'entropy' | 'var', symbol: string, id: number, growthMode: 'enabled' | 'disabled' | null = 'enabled'): LegInfo => ({
  venue,
  symbol,
  market: {
    venue,
    symbol,
    name: symbol,
    id,
    ...(venue === 'entropy' ? { coin: `io:${symbol}`, growthMode } : {}),
    mark: 100,
    index: null,
    fundingHourly: 0,
    sizeDecimals: 2,
    priceDecimals: 2,
    minBase: 0.01,
    minQuote: 10,
    takerFeeBps: venue === 'entropy' ? 0.2 : 0,
  },
});

const makePair = (a: LegInfo, b: LegInfo, extra: Partial<PairInfo> = {}): PairInfo => ({
  key: pairKey(a, b, 1),
  a,
  b,
  ratio: 1,
  symbol: a.symbol,
  name: a.symbol,
  kind: 'equity',
  identity: 'verified',
  gapBps: 0,
  custom: false,
  note: '',
  ...extra,
});

const SNDK_LIGHTER = makePair(makeLeg('lighter', 'SNDK', 101), makeLeg('entropy', 'SNDK', 1));
const SNDK_RH = makePair(makeLeg('rh', 'SNDK', 201), makeLeg('entropy', 'SNDK', 1));
const NVDA_LIGHTER = makePair(makeLeg('lighter', 'NVDA', 102), makeLeg('entropy', 'NVDA', 2));
const GOLD_NOGROWTH = makePair(makeLeg('lighter', 'GOLD', 103), makeLeg('entropy', 'GOLD', 3, 'disabled'));
const ALL_PAIRS = [SNDK_LIGHTER, SNDK_RH, NVDA_LIGHTER, GOLD_NOGROWTH];

type Top = { bid: number; ask: number; at: number };
type Script = { outcome: OrderOutcome | ((order: VenueOrder) => OrderOutcome); real?: number | ((order: VenueOrder) => number) };

function setupScalpHarness(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-scalp-live-'));
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const state = {
    clock: T0,
    stopped: false,
    keys: { ...ALL_KEYS } as LiveKeys,
    keysProblem: null as string | null,
    venueProb: null as string | null,
    pairs: new Map(ALL_PAIRS.map(p => [p.key, p])),
    // timeline: `${venue}:${symbol}` -> list of { at, bid, ask }
    history: new Map<string, Top[]>(),
    book: new Map<string, number>(), // exchange net signed size per coin (`io:SNDK`, etc.)
    available: 2_000,
    accountAt: T0 as number | null,
    readFails: false,
    placeQueue: [] as Script[],
    resolveQueue: [] as ResolveOutcome[],
    sent: [] as VenueOrder[],
    resolved: [] as { clientId: number; sentAt: number }[],
    extBlock: null as { reason: string; attention: boolean } | null,
    otherExpected: new Map<string, number>(),
    otherCommitted: 0,
    orderLinks: [] as unknown[],
    entropyFills: 0,
    finishedCount: 0,
  };

  const setQuote = (legKeyStr: string, mid: number, at: number, half = 0.01) => {
    const arr = state.history.get(legKeyStr) ?? [];
    arr.push({ bid: Number((mid - half).toFixed(4)), ask: Number((mid + half).toFixed(4)), at });
    arr.sort((a, b) => a.at - b.at);
    state.history.set(legKeyStr, arr);
  };

  const keysStore: LiveKeysStore = {
    read: () => ({ keys: state.keys, problem: state.keysProblem }),
    view: () => ({ lighter: Boolean(state.keys.lighter), rh: Boolean(state.keys.rh), entropy: Boolean(state.keys.entropy) }),
    accounts: () => ({}),
    set: () => { throw new Error('unused'); },
    remove: () => { throw new Error('unused'); },
  };

  const traderImpl: VenueTrader = {
    async place(order, _signalFor) {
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

  const build = (customStore = store): ScalpTrader => createScalpTrader({
    stopped: () => state.stopped,
    store: customStore,
    keys: keysStore,
    now: () => state.clock,
    log: () => {},
    trader: () => traderImpl,
    venueProblem: () => state.venueProb,
    pairOf: key => state.pairs.get(key),
    quoteAt: (leg, at) => {
      const list = state.history.get(`${leg.venue}:${leg.symbol}`) ?? [];
      let found: Top | null = null;
      for (const item of list) {
        if (item.at <= at) found = item;
        else break;
      }
      return found;
    },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 0,
    account: () => state.accountAt === null ? null : {
      at: state.accountAt,
      snapshot: {
        collateral: state.available,
        available: state.available,
        positions: [...state.book.entries()].filter(([, sz]) => sz !== 0).map(([symbol, size]) => ({ symbol, size, entryPrice: 100, unrealizedPnl: 0 })),
      } as AccountSnapshot,
    },
    readAccount: async () => {
      if (state.readFails) throw new Error('账户查询超时');
      return {
        collateral: state.available,
        available: state.available,
        positions: [...state.book.entries()].filter(([, sz]) => sz !== 0).map(([symbol, size]) => ({ symbol, size, entryPrice: 100, unrealizedPnl: 0 })),
      } as AccountSnapshot;
    },
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { state.orderLinks.push(info); },
    onEntropyFill: () => { state.entropyFills += 1; },
    onFinished: () => { state.finishedCount += 1; },
    externalBlock: () => state.extBlock,
    otherExpectedEntropy: coin => state.otherExpected.get(coin) ?? 0,
    otherCommittedEntropy: () => state.otherCommitted,
  });

  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { dir, store, state, setQuote, build, settle };
}

test('预设模型、配置校验与同 Entropy 合约互斥（400）', () => {
  assert.equal(SCALP_PRESETS.length, 5);
  assert.equal(recommendedScalpPreset('lighter:SNDK|entropy:SNDK').id, 'sndk_balanced');
  assert.equal(recommendedScalpPreset('rh:SNDK|entropy:SNDK').id, 'rh_strict');
  assert.equal(recommendedScalpPreset('lighter:NVDA|entropy:NVDA').id, 'nvda_short_flip');
  assert.equal(recommendedScalpPreset('rh:NVDA|entropy:NVDA').id, 'nvda_conservative_rev');
  assert.equal(recommendedScalpPreset('entropy:SNDK|lighter:SNDK').id, 'sndk_balanced');
  assert.equal(parseScalpPairKey('var:SNDK|entropy:SNDK'), null);
  assert.equal(parseScalpPairKey('entropy:SNDK|entropy:NVDA'), null);

  const p1 = SCALP_PRESET_MAP.get('sndk_impulse')!.params;
  const p2 = SCALP_PRESET_MAP.get('nvda_conservative_rev')!.params;
  const parsedOk = parseScalpLiveConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxOpen: 2, maxNotionalUsd: 1500 },
    pairs: {
      'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_impulse', ...p1 },
      'rh:NVDA|entropy:NVDA': { enabled: true, presetId: 'nvda_conservative_rev', ...p2 },
    },
  });
  assert.equal(parsedOk.pairs['lighter:SNDK|entropy:SNDK']!.windowMs, 500);
  assert.equal(parsedOk.pairs['rh:NVDA|entropy:NVDA']!.exit, 'reverse');

  assert.throws(() => parseScalpLiveConfig({
    on: true,
    pairs: {
      'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...p1 },
      'rh:SNDK|entropy:SNDK': { enabled: true, presetId: 'rh_strict', ...p1 },
    },
  }), /同一 Entropy 合约 SNDK 只能启用一个剥头皮配对/);

  assert.throws(() => parseScalpLiveConfig({ on: true, limits: { maxOpen: 0 } }), /1 到 20/);
  assert.throws(() => parseScalpLiveConfig({ foo: 1 }), /未知字段/);
});

test('热路径触发开仓、已跟上跳过、行情老化与 growthMode / 保证金拦截', async t => {
  const { store, state, setQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const preset = SCALP_PRESET_MAP.get('sndk_impulse')!;
  trader.updateConfig({
    on: true,
    limits: { ...DEFAULT_SCALP_LIVE_LIMITS, requireGrowthMode: true, maxQuoteAgeSec: 5 },
    pairs: {
      'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, exitBps: 10, windowMs: 500, followShare: 0.5, notionalUsd: 500 },
      'lighter:GOLD|entropy:GOLD': { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 10, notionalUsd: 500 },
    },
  }, k => state.pairs.get(k));

  // 1. Entropy 已跟上超过 50% -> 不触发
  setQuote('lighter:SNDK', 100.0, T0);
  setQuote('entropy:SNDK', 100.0, T0);
  setQuote('lighter:SNDK', 100.15, T0 + 200); // +15 bps
  setQuote('entropy:SNDK', 100.08, T0 + 200); // +8 bps >= 10 * 0.5
  trader.onLeadTick(SNDK_LIGHTER, T0 + 200);
  await settle();
  assert.equal(state.sent.length, 0, 'Entropy 已跟上不触发');

  // 2. growthMode=disabled 被拦
  setQuote('lighter:GOLD', 100.0, T0 - 1_000);
  setQuote('entropy:GOLD', 100.0, T0 - 1_000);
  setQuote('lighter:GOLD', 100.2, T0 + 200);
  setQuote('entropy:GOLD', 100.0, T0 + 200);
  trader.onLeadTick(GOLD_NOGROWTH, T0 + 200);
  await settle();
  assert.equal(state.sent.length, 0, '非 growthMode 禁止开新仓');
  assert.match(trader.view().lastSkip?.reason ?? '', /growthMode/);

  // 3. 盘口老化超过 maxQuoteAgeSec (5s) -> 跳过
  setQuote('entropy:SNDK', 100.0, T0 + 1000);
  setQuote('lighter:SNDK', 100.2, T0 + 7000); // entropy last quote at T0+1000 -> 6s old > 5s
  trader.onLeadTick(SNDK_LIGHTER, T0 + 7000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /有效期/);

  // 4. 可用余额不足含 5% 缓冲 -> 跳过（需要 500 / 0.95 = 526.3）
  state.clock = T0 + 10_000;
  state.accountAt = state.clock;
  state.available = 510;
  setQuote('lighter:SNDK', 100.0, T0 + 9_500);
  setQuote('entropy:SNDK', 100.0, T0 + 9_500);
  setQuote('lighter:SNDK', 100.2, T0 + 10_000); // +20 bps
  setQuote('entropy:SNDK', 100.0, T0 + 10_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 10_000);
  await settle();
  assert.equal(state.sent.length, 0);
  assert.match(trader.view().lastSkip?.reason ?? '', /5% 缓冲/);

  // 5. 余额充足且 Entropy 未跟上 -> 顺利发出 >= 2^45 的买单开多！
  state.available = 2_000;
  trader.onLeadTick(SNDK_LIGHTER, T0 + 10_000);
  await settle();
  assert.equal(state.sent.length, 1);
  const sent = state.sent[0]!;
  assert.equal(sent.side, 'buy');
  assert.equal(sent.reduceOnly, false);
  assert.ok(sent.clientId >= SCALP_CLIENT_ID_BASE);
  assert.equal(state.entropyFills, 1);
  assert.equal(state.orderLinks.length, 1);
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.state, 'open');
  assert.equal(store.state<unknown>(SCALP_LIVE_CONFIG_KEY) !== null, true);
});

test('平仓模式（reverse / timeout 无 tick 定时平仓）与 flip 4 分支及禁开自动降级', async t => {
  const { state, setQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, exit: 'flip', maxHoldSec: 10, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.pairs.get(k));

  // 开多单 5 张（价格 100）
  state.clock = T0 + 1_000;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100.0, T0);
  setQuote('entropy:SNDK', 100.0, T0);
  setQuote('lighter:SNDK', 100.12, T0 + 1_000);
  setQuote('entropy:SNDK', 100.0, T0 + 1_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 1_000);
  await settle();
  assert.equal(state.sent.length, 1);
  const priorQty = state.sent[0]!.qty;
  assert.equal(trader.active()[0]!.side, 'buy');

  // 1. flip 分支一：零成交 -> 保持原多单不变
  state.clock = T0 + 2_500;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成', confirmAt: state.clock } });
  setQuote('lighter:SNDK', 100.15, T0 + 1_500);
  setQuote('entropy:SNDK', 100.02, T0 + 1_500);
  setQuote('lighter:SNDK', 100.0, T0 + 2_500); // -15 bps
  setQuote('entropy:SNDK', 100.02, T0 + 2_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 2_500);
  await settle();
  assert.equal(state.sent.length, 2);
  assert.equal(state.sent[1]!.qty, priorQty * 2);
  assert.equal(state.sent[1]!.reduceOnly, false);
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.side, 'buy');
  assert.equal(trader.active()[0]!.exitQty, 0);

  // 2. flip 分支二：部分成交小于 priorQty（平掉 2 张，原仓仍留 3 张）
  state.clock = T0 + 4_500;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'done', filledQty: 2, avgPrice: 100.02, note: '部分成交', confirmAt: state.clock } });
  setQuote('lighter:SNDK', 100.15, T0 + 3_500);
  setQuote('entropy:SNDK', 100.02, T0 + 3_500);
  setQuote('lighter:SNDK', 100.0, T0 + 4_500);
  setQuote('entropy:SNDK', 100.02, T0 + 4_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 4_500);
  await settle();
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.side, 'buy');
  assert.equal(trader.active()[0]!.exitQty, 2);

  // 3. flip 分支三+四：完整反手（剩余约 3 张全平 + 新开空仓）
  const rem = Number((trader.active()[0]!.qty - trader.active()[0]!.exitQty).toFixed(2));
  state.clock = T0 + 6_500;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100.15, T0 + 5_500);
  setQuote('entropy:SNDK', 100.02, T0 + 5_500);
  setQuote('lighter:SNDK', 100.0, T0 + 6_500);
  setQuote('entropy:SNDK', 100.02, T0 + 6_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 6_500);
  await settle();
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.side, 'sell', '已原子翻转为新空单');
  assert.equal(trader.view().trades.length, 1);
  assert.equal(trader.view().trades[0]!.reason, 'flip');
  assert.ok(trader.view().trades[0]!.qty >= rem - 0.01);

  // 4. 关闭总开关后再来反转信号 -> flip 自动降级为只减仓 reduceOnly=true reverse 平掉空单！
  trader.updateConfig({ on: false }, k => state.pairs.get(k));
  state.clock = T0 + 8_500;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100.0, T0 + 7_500);
  setQuote('entropy:SNDK', 100.0, T0 + 7_500);
  setQuote('lighter:SNDK', 100.2, T0 + 8_500); // +20 bps reverse signal
  setQuote('entropy:SNDK', 100.0, T0 + 8_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 8_500);
  await settle();
  assert.equal(state.sent.at(-1)!.reduceOnly, true, '总开关关闭时 flip 自动降级为 reduceOnly 平仓');
  assert.equal(trader.active().length, 0);
  assert.equal(trader.view().trades.length, 2);
  assert.equal(trader.view().trades[0]!.reason, 'reverse');

  // 5. timeout：完全没有新 tick，定时 tick() 在超过 maxHoldSec (10s) 后照样平仓
  trader.updateConfig({ on: true }, k => state.pairs.get(k));
  state.clock = T0 + 20_000;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100.0, T0 + 19_000);
  setQuote('entropy:SNDK', 100.0, T0 + 19_000);
  setQuote('lighter:SNDK', 100.15, T0 + 20_000);
  setQuote('entropy:SNDK', 100.0, T0 + 20_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 20_000);
  await settle();
  assert.equal(trader.active().length, 1);
  // 时间走到 +11s（无新 lead tick），直接调用 tick()/drive()
  state.clock = T0 + 31_000;
  state.accountAt = state.clock;
  setQuote('entropy:SNDK', 100.05, T0 + 31_000);
  await trader.drive();
  assert.equal(trader.active().length, 0);
  assert.equal(trader.view().trades[0]!.reason, 'timeout');
});

test('R3 故障路径：意图落库失败不发单、beforeSend 拦截清理、重启 unknown 查单与账户差核对（含 otherExpectedEntropy）', async t => {
  const { store, state, setQuote, build, settle } = setupScalpHarness(t);

  // 1. saveLiveState / writeLiveTransaction 失败 -> 决不调用 trader.place
  const badStore = {
    ...store,
    writeLiveTransaction: () => { throw new Error('sqlite disk full'); },
  };
  const badTrader = createScalpTrader({
    store: badStore as never,
    keys: { read: () => ({ keys: state.keys, problem: null }), view: () => ({}), accounts: () => ({}), set: () => {}, remove: () => {} } as never,
    now: () => state.clock,
    log: () => {},
    trader: () => ({ async place() { throw new Error('MUST_NOT_SEND'); }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    venueProblem: () => null,
    pairOf: k => state.pairs.get(k),
    quoteAt: (leg, at) => {
      const list = state.history.get(`${leg.venue}:${leg.symbol}`) ?? [];
      return list.filter(x => x.at <= at).at(-1) ?? null;
    },
    takerFeeBps: () => 0.2,
    account: () => ({ at: state.clock, snapshot: { collateral: 2000, available: 2000, positions: [] } as never }),
    readAccount: async () => ({ collateral: 2000, available: 2000, positions: [] } as never),
    signalFor: () => new AbortController().signal,
  });
  // configure directly via store first cleanly, then test badStore
  store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...SCALP_PRESET_MAP.get('sndk_balanced')!.params, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, T0);
  const badTrader2 = createScalpTrader({
    store: { ...store, writeLiveTransaction: badStore.writeLiveTransaction } as never,
    keys: { read: () => ({ keys: state.keys, problem: null }), view: () => ({}), accounts: () => ({}), set: () => {}, remove: () => {} } as never,
    now: () => state.clock,
    log: () => {},
    trader: () => ({ async place() { throw new Error('MUST_NOT_SEND'); }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    venueProblem: () => null,
    pairOf: k => state.pairs.get(k),
    quoteAt: (leg, at) => (state.history.get(`${leg.venue}:${leg.symbol}`) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: state.clock, snapshot: { collateral: 2000, available: 2000, positions: [] } as never }),
    readAccount: async () => ({ collateral: 2000, available: 2000, positions: [] } as never),
    signalFor: () => new AbortController().signal,
  });
  void badTrader;
  setQuote('lighter:SNDK', 100, T0);
  setQuote('entropy:SNDK', 100, T0);
  setQuote('lighter:SNDK', 100.2, T0 + 200);
  setQuote('entropy:SNDK', 100, T0 + 200);
  state.clock = T0 + 200;
  badTrader2.onLeadTick(SNDK_LIGHTER, T0 + 200);
  await settle();
  assert.equal(badTrader2.active().length, 0, '写库失败绝不发单、不残留在途状态');

  // 2. 重启后对 unknown 订单查单 + 结合 otherExpectedEntropy 用账户持仓差核对，不重发！
  const trader = build();
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...SCALP_PRESET_MAP.get('sndk_balanced')!.params, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, k => state.pairs.get(k));

  state.clock = T0 + 5_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '网络抖动' }, real: order => order.qty });
  // 模拟同一合约下另一个子模块原本就有的预期持仓（确保 delta 只归因到本单）
  state.otherExpected.set('io:SNDK', 2.0);
  state.book.set('io:SNDK', 2.0);
  setQuote('lighter:SNDK', 100, T0 + 4_000);
  setQuote('entropy:SNDK', 100, T0 + 4_000);
  setQuote('lighter:SNDK', 100.2, T0 + 5_000);
  setQuote('entropy:SNDK', 100, T0 + 5_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 5_000);
  await settle();
  assert.equal(state.sent.length, 1);
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.state, 'opening');
  assert.ok(trader.active()[0]!.pending);

  // 模拟进程重启：用同一 store 重建 trader 实例，且查单继续 unknown，但时间满 20s 后通过账户差 (+order.qty) 核对成功！
  const rebooted = build();
  assert.equal(rebooted.active().length, 1);
  state.clock = T0 + 26_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '交易所查询暂时超时' });
  await rebooted.drive();
  assert.equal(state.sent.length, 1, '重启后绝不重发同一意图订单');
  assert.equal(state.resolved.length, 1);
  assert.equal(rebooted.active()[0]!.state, 'open');
  assert.equal(rebooted.active()[0]!.pending, null);
  assert.equal(rebooted.active()[0]!.qty, state.sent[0]!.qty);

  // 3. 15 分钟超期仍不明 -> stuck + halt，需要 manual dismiss('DISMISS') 与 resume
  state.clock = T0 + 27_000;
  state.accountAt = state.clock;
  state.placeQueue.push({ outcome: { kind: 'unknown', reason: '一直不明' }, real: 0 });
  rebooted.manualClose({ id: rebooted.active()[0]!.id });
  await settle();
  assert.equal(rebooted.active()[0]!.state, 'closing');
  state.clock = T0 + 27_000 + 16 * 60_000;
  state.resolveQueue.push({ kind: 'unknown', reason: '一直查不到' });
  state.readFails = true;
  await rebooted.drive();
  const stuckPos = rebooted.active()[0]!;
  assert.equal(stuckPos.state, 'stuck');
  assert.ok(rebooted.view().halt);

  assert.throws(() => rebooted.resume(), /人工核对/);
  assert.throws(() => rebooted.dismiss({ id: stuckPos.id, confirm: 'NOPE' }), /DISMISS/);
  rebooted.dismiss({ id: stuckPos.id, confirm: 'DISMISS' });
  assert.equal(rebooted.active().length, 0);
  rebooted.resume();
  assert.equal(rebooted.view().halt, null);
});

test('有界平仓重试、closeNotSentTries 上限、以及引擎双向互斥与 host/read-token/MCP 路由', async t => {
  // part A: bounded close tries -> stuck
  const { store, state, setQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...SCALP_PRESET_MAP.get('sndk_balanced')!.params, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, k => state.pairs.get(k));

  state.clock = T0 + 100_000;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100, T0 + 99_000);
  setQuote('entropy:SNDK', 100, T0 + 99_000);
  setQuote('lighter:SNDK', 100.2, T0 + 100_000);
  setQuote('entropy:SNDK', 100, T0 + 100_000);
  for (let i = 0; i < 12; i++) {
    state.placeQueue.push({ outcome: { kind: 'done', filledQty: 0, avgPrice: null, note: '平仓未成', confirmAt: T0 + 101_000 + i * 6000 } });
  }
  // 第一笔（open）成交，其余 12 笔（close）未成
  state.placeQueue.unshift({ outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100.01, note: '开多成交', confirmAt: T0 + 100_000 }) });
  trader.onLeadTick(SNDK_LIGHTER, T0 + 100_000);
  await settle();
  trader.manualClose({ id: trader.active()[0]!.id });
  await settle();
  for (let i = 1; i <= 10; i++) {
    state.clock = T0 + 101_000 + i * 6_000;
    await trader.drive();
  }
  assert.equal((trader.active()[0] as ScalpLivePosition).state, 'stuck');
  assert.match(trader.view().halt ?? '', /连续 10 次平仓/);

  // part B: engine + host + read-token + MCP 集成互斥验证
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-scalp-eng-'));
  const engStore = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const keysMem: LiveKeys = { ...ALL_KEYS };
  const fetchMock: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string };
      const agent = agentResponse(body.type, ENTROPY_ADDRESS, addressOf(ENTROPY_KEY));
      if (agent) return agent;
      if (body.type === 'metaAndAssetCtxs') {
        return Response.json([
          { universe: [{ name: 'io:SNDK', szDecimals: 2, maxLeverage: 5, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '61.0', oraclePx: '61.0', funding: '0', openInterest: '1000' }],
        ]);
      }
    }
    if (u.includes('orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [{ symbol: 'SNDK', market_id: 111, market_type: 'perp', supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', last_trade_price: 61, status: 'active' }],
      });
    }
    return Response.json({ ok: true });
  };

  const engine = createVarLighterEngine({
    store: engStore,
    now: () => T0,
    fetchImpl: fetchMock,
    liveKeys: {
      read: () => ({ keys: keysMem, problem: null }),
      view: () => ({ lighter: true, rh: true, entropy: true }),
      accounts: () => ({}),
      set: () => {},
      remove: () => {},
    },
    signerProblem: () => null,
    traders: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock' }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS } }, problem: null }),
  });
  await engine.refreshCatalog(new AbortController().signal, 'lighter');
  await engine.refreshCatalog(new AbortController().signal, 'entropy');

  const views = varLighterViews({ engine, error: null });
  // 启用剥头皮 lighter:SNDK|entropy:SNDK
  const cfg = await routePage(views, { method: 'POST', path: 'scalp/config', query: [], body: {
    on: true,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 } },
  } }, () => {});
  assert.equal(cfg.status, 200);

  // 同合约禁止在双腿实盘中同时开启 -> 409
  const liveConflict = await routePage(views, { method: 'POST', path: 'live/settings', query: [], body: {
    on: true,
    pairs: ['lighter:SNDK|entropy:SNDK'],
    limits: DEFAULT_LIVE_SETTINGS.limits,
  } }, () => {});
  assert.equal(liveConflict.status, 409);

  // 开启双腿实盘总开关（空列表）后，通过 pair-mode 试图启用同合约自适应/普通策略也必须返回 409 且不污染配置
  const liveOnEmpty = await routePage(views, { method: 'POST', path: 'live/settings', query: [], body: {
    on: true,
    pairs: [],
    limits: DEFAULT_LIVE_SETTINGS.limits,
  } }, () => {});
  assert.equal(liveOnEmpty.status, 200);
  const pairModeConflict = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: {
    symbol: 'lighter:SNDK|entropy:SNDK',
    mode: 'adaptive',
    confirmSpec: true,
  } }, () => {});
  assert.equal(pairModeConflict.status, 409);
  const arbAfter = views.arb() as { config: { enabled: boolean; pairs: string[] } };
  const liveAfter = views.live() as { settings: { pairs: string[] } };
  assert.equal(arbAfter.config.enabled, false);
  assert.deepEqual(arbAfter.config.pairs, []);
  assert.deepEqual(liveAfter.settings.pairs, []);

  // GET /api/varlighter/scalp 返回完整视图且读令牌允许 GET 禁止 POST
  const viewRes = await routePage(views, { method: 'GET', path: 'scalp', query: [], body: null }, () => {});
  assert.equal(viewRes.status, 200);
  const scalpBody = viewRes.body as { config: { on: boolean }; presets: unknown[]; candidates: { pairKey: string }[] };
  assert.equal(scalpBody.config.on, true);
  assert.equal(scalpBody.presets.length, 5);
  assert.ok(scalpBody.candidates.some(c => c.pairKey === 'lighter:SNDK|entropy:SNDK'));

  assert.equal(readTokenAllows(new URL('/api/varlighter/scalp', 'http://x')), true);
  assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/config', 'http://x')), false);

  const vlTool = TOOLS.find(tool => tool.name === 'varlighter')!;
  let mcpPath = '';
  await vlTool.run({ view: 'scalp' }, Object.assign(async (p: string) => { mcpPath = p; return viewRes.body; }, { source: { origin: 'http://127.0.0.1:1' } as never }), null);
  assert.equal(mcpPath, '/api/varlighter/scalp');

  engine.close();
  void store;
});

test('补充 R3 边界：beforeSend 清理存储、closeNotSentTries 转 stuck、mirror/hold 模式、活跃持仓锁定换钥/删钥/测速', async t => {
  const { store, state, setQuote, build, settle } = setupScalpHarness(t);
  const trader = build();
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;

  // 1. beforeSend 拦截（stopped=true 在 beforeSend 触发）后，持久化 scalpLiveActive 必须清理干净
  let throwInPlace = false;
  const dir2 = mkdtempSync(path.join(tmpdir(), 'dex-scalp-bs-'));
  const store2 = openVarLighterStore(path.join(dir2, 'varlighter.sqlite'));
  t.after(() => { store2.close(); rmSync(dir2, { recursive: true, force: true }); });
  let clock2 = T0;
  const quotes2 = new Map<string, Top[]>();
  const setQ2 = (k: string, mid: number, at: number) => {
    const arr = quotes2.get(k) ?? [];
    arr.push({ bid: mid - 0.01, ask: mid + 0.01, at });
    quotes2.set(k, arr);
  };
  const bsTrader = createScalpTrader({
    stopped: () => false,
    store: store2,
    keys: {
      read: () => ({ keys: ALL_KEYS, problem: null }),
      view: () => ({ lighter: true, rh: true, entropy: true }),
      accounts: () => ({}),
      set: () => {},
      remove: () => {},
    },
    now: () => clock2,
    log: () => {},
    trader: () => ({
      async place(order) {
        if (throwInPlace) throw new Error('模拟前置 abort');
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '成交', confirmAt: clock2 };
      },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    venueProblem: () => null,
    pairOf: k => state.pairs.get(k),
    quoteAt: (leg, at) => (quotes2.get(`${leg.venue}:${leg.symbol}`) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock2, snapshot: { collateral: 2000, available: 2000, positions: [] } }),
    readAccount: async () => ({ collateral: 2000, available: 2000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  // 注意：使用 externalBlock 或 keys 变化让 beforeSendFail 置位：这里用 keys 切换触发 beforeSendFailed
  let keysMem: LiveKeys = { ...ALL_KEYS };
  const bsKeysTrader = createScalpTrader({
    stopped: () => false,
    store: store2,
    keys: {
      read: () => ({ keys: keysMem, problem: null }),
      view: () => ({ lighter: true, rh: true, entropy: true }),
      accounts: () => ({}),
      set: () => {},
      remove: () => {},
    },
    now: () => clock2,
    log: () => {},
    trader: () => ({
      async place(order) {
        keysMem = { ...ALL_KEYS, entropy: { address: ENTROPY_ADDRESS, privateKey: '0x' + '99'.repeat(32) } };
        order.beforeSend?.();
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '成交', confirmAt: clock2 };
      },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    venueProblem: () => null,
    pairOf: k => state.pairs.get(k),
    quoteAt: (leg, at) => (quotes2.get(`${leg.venue}:${leg.symbol}`) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock2, snapshot: { collateral: 2000, available: 2000, positions: [] } }),
    readAccount: async () => ({ collateral: 2000, available: 2000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  void bsTrader;
  bsKeysTrader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, windowMs: 1000, notionalUsd: 500 } },
  }, k => state.pairs.get(k));
  setQ2('lighter:SNDK', 100, T0 - 1_000);
  setQ2('entropy:SNDK', 100, T0 - 1_000);
  setQ2('lighter:SNDK', 100.2, T0 + 200);
  setQ2('entropy:SNDK', 100, T0 + 200);
  clock2 = T0 + 200;
  bsKeysTrader.onLeadTick(SNDK_LIGHTER, T0 + 200);
  await settle();
  assert.equal(bsKeysTrader.active().length, 0);
  assert.deepEqual(store2.state<unknown[]>(SCALP_LIVE_ACTIVE_KEY), [], 'beforeSend 拦截后磁盘上 scalpLiveActive 也已同步清理');

  // 2. closeNotSentTries 达到上限 10 次 -> 转 stuck（L084）
  const dir3b = mkdtempSync(path.join(tmpdir(), 'dex-scalp-ns2-'));
  const base3b = openVarLighterStore(path.join(dir3b, 'varlighter.sqlite'));
  t.after(() => { base3b.close(); rmSync(dir3b, { recursive: true, force: true }); });
  let block3b = false;
  const wrap3b = new Proxy(base3b, {
    get(target, prop) {
      if (prop === 'writeLiveTransaction') {
        return (work: () => void) => {
          if (block3b) throw new Error('disk locked');
          return target.writeLiveTransaction(work);
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
  let clock3b = T0;
  const ns3b = createScalpTrader({
    stopped: () => false,
    store: wrap3b,
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true }), accounts: () => ({}), set: () => {}, remove: () => {} },
    now: () => clock3b,
    log: () => {},
    trader: () => ({ async place(order) { return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '成', confirmAt: clock3b }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    venueProblem: () => null,
    pairOf: k => state.pairs.get(k),
    quoteAt: (leg, at) => (state.history.get(`${leg.venue}:${leg.symbol}`) ?? []).filter(x => x.at <= at).at(-1) ?? null,
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock3b, snapshot: { collateral: 2000, available: 2000, positions: [] } }),
    readAccount: async () => ({ collateral: 2000, available: 2000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  ns3b.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'sndk_balanced', ...baseParams, triggerBps: 8, windowMs: 1000, maxHoldSec: 1, notionalUsd: 500 } },
  }, k => state.pairs.get(k));
  setQuote('lighter:SNDK', 100, T0 - 1_000);
  setQuote('entropy:SNDK', 100, T0 - 1_000);
  setQuote('lighter:SNDK', 100.2, T0 + 200);
  setQuote('entropy:SNDK', 100, T0 + 200);
  clock3b = T0 + 200;
  ns3b.onLeadTick(SNDK_LIGHTER, T0 + 200);
  await settle();
  assert.equal(ns3b.active().length, 1);
  block3b = true;
  for (let i = 1; i <= 10; i++) {
    clock3b = T0 + 2_000 + i * 6_000;
    await ns3b.drive();
  }
  block3b = false;
  assert.equal(ns3b.active()[0]!.state, 'stuck');
  assert.match(ns3b.view().halt ?? '', /连续 10 次未能提交/);

  // 3. mirror 与 hold 模式差异验证
  trader.updateConfig({
    on: true,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'custom', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, exit: 'hold', maxHoldSec: 100, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.pairs.get(k));
  state.sent.length = 0;
  state.clock = T0 + 20_000;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100, T0 + 19_000);
  setQuote('entropy:SNDK', 100, T0 + 19_000);
  setQuote('lighter:SNDK', 100.2, T0 + 20_000);
  setQuote('entropy:SNDK', 100, T0 + 20_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 20_000);
  await settle();
  assert.equal(state.sent.length, 1);
  // 强烈反向（-20bp）但 exit=hold，不应平仓
  state.clock = T0 + 21_500;
  setQuote('lighter:SNDK', 100.2, T0 + 20_500);
  setQuote('entropy:SNDK', 100, T0 + 20_500);
  setQuote('lighter:SNDK', 100.0, T0 + 21_500);
  setQuote('entropy:SNDK', 100, T0 + 21_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 21_500);
  await settle();
  assert.equal(state.sent.length, 1, 'hold 模式忽略反向平仓信号');
  trader.manualClose({ id: trader.active()[0]!.id });
  await settle();

  // mirror：Entropy 同向已跟进 >= 50% 不平；未跟进时才平
  trader.updateConfig({
    pairs: { 'lighter:SNDK|entropy:SNDK': { enabled: true, presetId: 'custom', ...baseParams, triggerBps: 8, exitBps: 8, windowMs: 1000, followShare: 0.5, exit: 'mirror', maxHoldSec: 100, notionalUsd: 500, cooldownSec: 0 } },
  }, k => state.pairs.get(k));
  state.sent.length = 0;
  state.clock = T0 + 30_000;
  state.accountAt = state.clock;
  setQuote('lighter:SNDK', 100, T0 + 29_000);
  setQuote('entropy:SNDK', 100, T0 + 29_000);
  setQuote('lighter:SNDK', 100.2, T0 + 30_000);
  setQuote('entropy:SNDK', 100, T0 + 30_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 30_000);
  await settle();
  assert.equal(state.sent.length, 1);
  // 反向 -20bps 且 Entropy 也反向跌了 -12bps (> 8*0.5) -> 已跟上，不平！
  state.clock = T0 + 31_500;
  setQuote('lighter:SNDK', 100.2, T0 + 30_500);
  setQuote('entropy:SNDK', 100.12, T0 + 30_500);
  setQuote('lighter:SNDK', 100.0, T0 + 31_500);
  setQuote('entropy:SNDK', 100.0, T0 + 31_500);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 31_500);
  await settle();
  assert.equal(state.sent.length, 1, 'mirror 检测到 Entropy 已跟进时不平仓');
  // 再次反向 -20bps 且 Entropy 没动 -> 平仓！
  state.clock = T0 + 33_000;
  setQuote('lighter:SNDK', 100.2, T0 + 32_000);
  setQuote('entropy:SNDK', 100.0, T0 + 32_000);
  setQuote('lighter:SNDK', 100.0, T0 + 33_000);
  setQuote('entropy:SNDK', 100.0, T0 + 33_000);
  trader.onLeadTick(SNDK_LIGHTER, T0 + 33_000);
  await settle();
  assert.equal(state.sent.length, 2, 'mirror 在 Entropy 未跟上时执行平仓');
  assert.equal(state.sent[1]!.reduceOnly, true);

  // 4. 引擎存在活跃剥头皮持仓时，换用不同账户密钥（409）、移除凭据（409）与启动同标的测速（409）均被拦截
  const dir4 = mkdtempSync(path.join(tmpdir(), 'dex-scalp-lock-'));
  const store4 = openVarLighterStore(path.join(dir4, 'varlighter.sqlite'));
  t.after(() => { rmSync(dir4, { recursive: true, force: true }); });
  let clock4 = T0;
  store4.setState(SCALP_LIVE_ACTIVE_KEY, [{
    id: 'active-sndk-1',
    pairKey: 'lighter:SNDK|entropy:SNDK',
    symbol: 'SNDK',
    leadVenue: 'lighter',
    leadSymbol: 'SNDK',
    leadMarketId: 111,
    entropySymbol: 'io:SNDK',
    entropyCode: 'SNDK',
    entropyMarketId: 0,
    accountHash: accountHashOf('entropy', ALL_KEYS)!,
    market: makeLeg('entropy', 'SNDK', 0).market,
    side: 'buy',
    state: 'open',
    openedAt: T0,
    updatedAt: T0,
    qty: 5,
    entryQuote: 305,
    exitQty: 0,
    exitQuote: 0,
    feesUsd: 0.01,
    estimated: false,
    plan: { notionalUsd: 305, limitBps: 2, maxHoldSec: 300, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 5, presetId: 'sndk_balanced' },
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: null,
    closeSignalAt: null,
    note: '',
    orders: [],
  }], T0);
  const fetchMock4: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string };
      const agent = agentResponse(body.type, ENTROPY_ADDRESS, addressOf(ENTROPY_KEY));
      if (agent) return agent;
      if (body.type === 'metaAndAssetCtxs') {
        return Response.json([
          { universe: [{ name: 'io:SNDK', szDecimals: 2, maxLeverage: 5, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '61.0', oraclePx: '61.0', funding: '0', openInterest: '1000' }],
        ]);
      }
    }
    return Response.json({ ok: true });
  };
  const eng4 = createVarLighterEngine({
    store: store4,
    now: () => clock4,
    fetchImpl: fetchMock4,
    liveKeys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true }), accounts: () => ({}), set: () => {}, remove: () => {} },
    signerProblem: () => null,
    traders: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock' }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS } }, problem: null }),
  });
  await eng4.refreshCatalog(new AbortController().signal, 'entropy');
  const views4 = varLighterViews({ engine: eng4, error: null });
  const swapRes = await routePage(views4, { method: 'POST', path: 'live/keys', query: [], body: { venue: 'entropy', address: '0x' + '55'.repeat(20), privateKey: '0x' + '66'.repeat(32) } }, () => {});
  assert.equal(swapRes.status, 409, '活跃剥头皮持仓期间禁止更换其他 Entropy 账户凭据');
  const remRes = await routePage(views4, { method: 'POST', path: 'live/keys/remove', query: [], body: { venue: 'entropy' } }, () => {});
  assert.equal(remRes.status, 409, '活跃剥头皮持仓期间禁止移除 Entropy 凭据');
  const benchRes = await routePage(views4, { method: 'POST', path: 'order-bench/start', query: [], body: { venue: 'entropy', symbol: 'SNDK', count: 1, intervalMs: 500, offsetBps: 300, note: 't', confirmed: true } }, () => {});
  assert.equal(benchRes.status, 409, '活跃剥头皮持仓期间禁止启动同标的测速');
  eng4.close();
  void throwInPlace;
});

test('monoNow 将 sendOrder 前置校验与意图落盘耗时记入 prepMs 与 totalMs', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-scalp-mono-'));
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = T0;
  let monoTick = 1000;
  const quotes = new Map<string, Top[]>();
  const setQ = (k: string, mid: number, at: number) => {
    const arr = quotes.get(k) ?? [];
    arr.push({ bid: mid - 0.01, ask: mid + 0.01, at });
    quotes.set(k, arr);
  };
  const keysStore: LiveKeysStore = {
    read: () => {
      monoTick += 7;
      return { keys: ALL_KEYS, problem: null };
    },
    view: () => ({ lighter: true, rh: true, entropy: true }),
    accounts: () => ({ entropy: { address: ENTROPY_ADDRESS } }),
    set: () => { throw new Error('unused'); },
    remove: () => { throw new Error('unused'); },
  };
  const trader = createScalpTrader({
    stopped: () => false,
    store,
    keys: keysStore,
    now: () => clock,
    monoNow: () => monoTick,
    log: () => {},
    trader: () => ({
      async place(order) {
        order.beforeSend?.();
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '成交', confirmAt: clock, confirmSource: 'sync', prepMs: 2, httpMs: 680, totalMs: 690, submitTransport: 'ws' };
      },
      async resolve() { return { kind: 'absent', reason: 'mock' }; },
    }),
    venueProblem: () => null,
    pairOf: key => (key === SNDK_LIGHTER.key ? SNDK_LIGHTER : undefined),
    quoteAt: (leg, at) => {
      const list = quotes.get(`${leg.venue}:${leg.symbol}`) ?? [];
      let found: Top | null = null;
      for (const item of list) if (item.at <= at) found = item; else break;
      return found;
    },
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock, snapshot: { collateral: 10_000, available: 10_000, positions: [] } as AccountSnapshot }),
    readAccount: async () => ({ collateral: 10_000, available: 10_000, positions: [] } as AccountSnapshot),
    signalFor: () => new AbortController().signal,
  });
  const baseParams = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  trader.updateConfig({ on: true, pairs: { [SNDK_LIGHTER.key]: { enabled: true, presetId: 'sndk_balanced', ...baseParams } } }, key => (key === SNDK_LIGHTER.key ? SNDK_LIGHTER : undefined));
  setQ('lighter:SNDK', 100, clock - 1_000);
  setQ('entropy:SNDK', 100, clock - 1_000);
  setQ('lighter:SNDK', 100.2, clock);
  setQ('entropy:SNDK', 100, clock);
  trader.onLeadTick(SNDK_LIGHTER, clock);
  await new Promise(resolve => setImmediate(resolve));
  const pos = trader.active()[0]!;
  assert.ok(pos, '已建剥头皮持仓');
  assert.equal(pos.orders.length, 1);
  // sendOrder 内 tPrepStart 后 keys.read() 调用 1 次 (+7ms)，tSendStart - tPrepStart = 7ms
  assert.equal(pos.orders[0]!.prepMs, 9);
  assert.equal(pos.orders[0]!.totalMs, 697);
});

test('R3 修复验证：selfCommittedSince 不重复计算开仓草稿、createEntropyTrader notSent 回滚、503 写盘失败保护与 pair_busy 409', async t => {
  // 1. P0-1：available=800, notionalUsd=500（满足 800*0.95=760>=500）在 beforeSend 内不再因草稿双扣误拦
  const h1 = setupScalpHarness(t);
  h1.state.available = 800;
  const t1 = h1.build();
  const preset = SCALP_PRESET_MAP.get('sndk_balanced')!.params;
  t1.updateConfig({ on: true, pairs: { [SNDK_LIGHTER.key]: { enabled: true, presetId: 'sndk_balanced', ...preset, notionalUsd: 500 } } }, k => h1.state.pairs.get(k));
  h1.setQuote('lighter:SNDK', 100, T0 - 1_000);
  h1.setQuote('entropy:SNDK', 100, T0 - 1_000);
  h1.setQuote('lighter:SNDK', 100.2, T0);
  h1.setQuote('entropy:SNDK', 100, T0);
  t1.onLeadTick(SNDK_LIGHTER, T0);
  await h1.settle();
  assert.equal(h1.state.sent.length, 1, 'available=800 下 notional=500 正常开仓');
  assert.equal(t1.active().length, 1);

  // 2. P0-2：接入真实 createEntropyTrader + mock fetchImpl，verifyAgent 异步期间停服/超限，done(0,'没有发出：...') 不写 onOrderSent、不计 tries、不留幻影记录
  const dir2 = mkdtempSync(path.join(tmpdir(), 'dex-scalp-notsent-'));
  const store2 = openVarLighterStore(path.join(dir2, 'varlighter.sqlite'));
  t.after(() => { store2.close(); rmSync(dir2, { recursive: true, force: true }); });
  let clock2 = T0;
  let stopped2 = false;
  let avail2 = 1000;
  let exchangeHit = 0;
  const orderLinks2: unknown[] = [];
  const quotes2 = new Map<string, Top[]>();
  const setQ2 = (k: string, mid: number, at: number) => {
    const arr = quotes2.get(k) ?? [];
    arr.push({ bid: mid - 0.01, ask: mid + 0.01, at });
    quotes2.set(k, arr);
  };
  const keysStore2: LiveKeysStore = {
    read: () => ({ keys: ALL_KEYS, problem: null }),
    view: () => ({ lighter: true, rh: true, entropy: true }),
    accounts: () => ({ entropy: { address: ENTROPY_ADDRESS } }),
    set: () => { throw new Error('unused'); },
    remove: () => { throw new Error('unused'); },
  };
  let onAgentCheck: (() => void) | null = null;
  const mockFetch2: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string };
      const agent = agentResponse(body.type, ENTROPY_ADDRESS, addressOf(ENTROPY_KEY));
      if (agent) {
        onAgentCheck?.();
        onAgentCheck = null;
        return agent;
      }
      if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
    }
    if (u.includes('hyperliquid.xyz/exchange')) {
      exchangeHit += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { action?: { orders?: { s?: string }[] } } : null;
      const sz = body?.action?.orders?.[0]?.s ?? '4.99';
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: sz, avgPx: '100' } }] } } });
    }
    return Response.json({ ok: true });
  };
  const entTrader = createEntropyTrader({ key: ALL_KEYS.entropy!, dex: 'io', fetchImpl: mockFetch2, now: () => clock2 });
  const t2 = createScalpTrader({
    stopped: () => stopped2,
    store: store2,
    keys: keysStore2,
    now: () => clock2,
    log: () => {},
    trader: () => entTrader,
    venueProblem: () => null,
    pairOf: k => (k === SNDK_LIGHTER.key ? SNDK_LIGHTER : undefined),
    quoteAt: (leg, at) => {
      const list = quotes2.get(`${leg.venue}:${leg.symbol}`) ?? [];
      let found: Top | null = null;
      for (const item of list) if (item.at <= at) found = item; else break;
      return found;
    },
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock2, snapshot: { collateral: avail2, available: avail2, positions: [] } as AccountSnapshot }),
    readAccount: async () => ({ collateral: avail2, available: avail2, positions: [] } as AccountSnapshot),
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { orderLinks2.push(info); },
  });
  t2.updateConfig({ on: true, pairs: { [SNDK_LIGHTER.key]: { enabled: true, presetId: 'sndk_balanced', ...preset, notionalUsd: 500 } } }, k => (k === SNDK_LIGHTER.key ? SNDK_LIGHTER : undefined));
  // verifyAgent 期间可用余额骤降至 100 -> createEntropyTrader 返回 done(0,'没有发出：...')
  setQ2('lighter:SNDK', 100, clock2 - 1_000);
  setQ2('entropy:SNDK', 100, clock2 - 1_000);
  setQ2('lighter:SNDK', 100.2, clock2);
  setQ2('entropy:SNDK', 100, clock2);
  onAgentCheck = () => { avail2 = 100; };
  t2.onLeadTick(SNDK_LIGHTER, clock2);
  await new Promise(resolve => setImmediate(resolve));
  await t2.idle();
  assert.equal(exchangeHit, 0);
  assert.equal(t2.active().length, 0, 'notSent 后必须从 active 清除开仓草稿');
  assert.equal(t2.view().trades.length, 0, 'notSent 不得写入 not_filled 成交历史');
  assert.equal(orderLinks2.length, 0, 'notSent 不得写入孤儿 onOrderSent 关联');
  assert.deepEqual(t2.view().cooldown, {}, 'notSent 不得触发冷却');

  // 正常开仓后，flip 期间 stopped=true 触发 beforeSend 拦截 -> 不写入幻影 flip 记录且保持 open
  clock2 += 2_000;
  avail2 = 1_000;
  setQ2('lighter:SNDK', 100, clock2 - 1_000);
  setQ2('entropy:SNDK', 100, clock2 - 1_000);
  setQ2('lighter:SNDK', 100.2, clock2);
  setQ2('entropy:SNDK', 100, clock2);
  t2.onLeadTick(SNDK_LIGHTER, clock2);
  await new Promise(resolve => setImmediate(resolve));
  await t2.idle();
  assert.equal(exchangeHit, 1);
  assert.equal(t2.active().length, 1);
  assert.equal(t2.active()[0]!.orders.length, 1);
  assert.equal(orderLinks2.length, 1);

  clock2 += 2_000;
  setQ2('lighter:SNDK', 100.2, clock2 - 1_000);
  setQ2('entropy:SNDK', 100, clock2 - 1_000);
  setQ2('lighter:SNDK', 100.0, clock2);
  setQ2('entropy:SNDK', 100, clock2);
  onAgentCheck = () => { stopped2 = true; };
  t2.onLeadTick(SNDK_LIGHTER, clock2);
  await new Promise(resolve => setImmediate(resolve));
  await t2.idle();
  assert.equal(exchangeHit, 1, 'flip pre-send 拦截不发交易所请求');
  assert.equal(t2.active().length, 1);
  assert.equal(t2.active()[0]!.state, 'open');
  assert.equal(t2.active()[0]!.orders.length, 1, 'flip 未发出不得追加幻影 orders 行');
  assert.equal(orderLinks2.length, 1);

  // 3. P1-1：persistState 分键失败降级恢复 + manualClose / resume / dismiss 写盘失败返回 503 且不破坏内存
  stopped2 = false;
  const origWriteTx = store2.writeLiveTransaction.bind(store2);
  let failTx = true;
  store2.writeLiveTransaction = fn => {
    if (failTx) throw new Error('sqlite busy mock');
    return origWriteTx(fn);
  };
  assert.throws(() => t2.manualClose({ id: t2.active()[0]!.id }), (err: unknown) => err instanceof LiveError && err.status === 503);
  assert.equal(t2.active()[0]!.state, 'open', 'manualClose 失败后内存保持 open');
  failTx = false;
  assert.deepEqual(t2.manualClose({ id: t2.active()[0]!.id }), { ok: true });
  await t2.idle();
  // mock 平仓在 clock2+2000 已成交清仓；再造 stuck 持仓验证 dismiss 503 与 resume 503
  assert.equal(t2.active().length, 0);

  const stuckPos: ScalpLivePosition = {
    id: 'stuck-503-1', pairKey: SNDK_LIGHTER.key, symbol: 'SNDK', leadVenue: 'lighter', leadSymbol: 'SNDK', leadMarketId: 101,
    entropySymbol: 'io:SNDK', entropyCode: 'SNDK', entropyMarketId: 1, accountHash: accountHashOf('entropy', ALL_KEYS)!,
    market: SNDK_LIGHTER.b.market, side: 'buy', state: 'stuck', openedAt: T0, updatedAt: T0, qty: 2, entryQuote: 200,
    exitQty: 1, exitQuote: 100, feesUsd: 0.01, estimated: false,
    plan: { notionalUsd: 100, limitBps: 2, maxHoldSec: 300, exit: 'flip', exitBps: 8, followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 5, presetId: 'sndk_balanced' },
    pending: null, tries: 10, retryAt: 0, closeReason: 'manual', closeSignalAt: T0, note: 'mock stuck', orders: [],
  };
  const h3 = setupScalpHarness(t);
  h3.store.setState(SCALP_LIVE_ACTIVE_KEY, [stuckPos], T0);
  const t3 = h3.build();
  const origTx3 = h3.store.writeLiveTransaction.bind(h3.store);
  let failTx3 = true;
  h3.store.writeLiveTransaction = fn => {
    if (failTx3) throw new Error('disk full mock');
    return origTx3(fn);
  };
  assert.throws(() => t3.dismiss({ id: 'stuck-503-1', confirm: 'DISMISS' }), (err: unknown) => err instanceof LiveError && err.status === 503);
  assert.equal(t3.active().length, 1, 'dismiss 503 不得从内存删除 stuck 持仓');
  assert.equal(h3.state.finishedCount, 0, 'dismiss 503 不得触发 onFinished 副作用');
  assert.equal(h3.store.events(50).filter(e => e.kind === 'scalp').length, 0, 'dismiss 503 不得写虚假 scalp 事件');
  assert.equal(t3.view().totals.trades, 0, 'dismiss 503 不得污染 summary');
  assert.equal(t3.view().trades.length, 0, 'dismiss 503 不得污染 history');
  failTx3 = false;
  assert.deepEqual(t3.dismiss({ id: 'stuck-503-1', confirm: 'DISMISS' }), { ok: true });
  assert.equal(t3.active().length, 0);
  assert.equal(h3.state.finishedCount, 1);
  assert.equal(t3.view().totals.trades, 1);
  assert.equal(t3.view().trades.length, 1);

  // 验证平仓先累计 closeNotSentTries，遇到在途 deps.stopped() 时不累加，发单成功后再清零并落盘
  const openStopPos: ScalpLivePosition = { ...stuckPos, id: 'open-stop-close', qty: 1, entryQuote: 100, exitQty: 0, exitQuote: 0, state: 'closing', closeReason: 'manual', tries: 0, closeNotSentTries: 0 };
  const hStop = setupScalpHarness(t);
  hStop.store.setState(SCALP_LIVE_ACTIVE_KEY, [openStopPos], T0);
  const tStop = hStop.build();
  hStop.state.clock = T0 + 2_000;
  hStop.setQuote('entropy:SNDK', 100, T0 + 2_000);
  hStop.state.placeQueue.push({ outcome: () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: '没有发出：测试未送出' }) });
  await tStop.drive();
  assert.equal(hStop.state.placeQueue.length, 0);
  assert.equal(tStop.active()[0]!.tries, 0);
  assert.equal(tStop.active()[0]!.closeNotSentTries, 1);

  hStop.state.clock = T0 + 8_000;
  hStop.setQuote('entropy:SNDK', 100, T0 + 8_000);
  hStop.state.placeQueue.push({
    outcome: () => {
      hStop.state.stopped = true;
      return { kind: 'done', filledQty: 0, avgPrice: null, note: '没有发出：服务正在停止' };
    },
  });
  await tStop.drive();
  assert.equal(hStop.state.placeQueue.length, 0, 'stopped 测试必须真正进入 sendCloseOrder');
  assert.equal(tStop.active()[0]!.state, 'closing');
  assert.equal(tStop.active()[0]!.tries, 0);
  assert.equal(tStop.active()[0]!.closeNotSentTries, 1, '停服期间不得继续推高 closeNotSentTries');

  hStop.state.stopped = false;
  hStop.state.clock = T0 + 14_000;
  hStop.setQuote('entropy:SNDK', 100, T0 + 14_000);
  hStop.state.placeQueue.push({ outcome: () => ({ kind: 'done', filledQty: 0.4, avgPrice: 100, note: '部分平仓', confirmAt: T0 + 14_000 }) });
  await tStop.drive();
  assert.equal(hStop.state.placeQueue.length, 0);
  assert.equal(tStop.active()[0]!.tries, 1);
  assert.equal(tStop.active()[0]!.closeNotSentTries, 0, '平仓单实际发出后须清零 closeNotSentTries');
  assert.equal(tStop.active()[0]!.failSince, null);
  const tStopReload = hStop.build();
  assert.equal(tStopReload.active()[0]!.closeNotSentTries, 0, '重载持久化状态也须保持 closeNotSentTries 为 0');
  assert.equal(tStopReload.active()[0]!.failSince, null);

  failTx3 = true;
  assert.throws(() => t3.resume(), (err: unknown) => err instanceof LiveError && err.status === 503);
  failTx3 = false;
  assert.deepEqual(t3.resume(), { ok: true });

  // 验证先局部 summary/history 写盘失败再 persistRuntime 时不丢失脏标记（重建后仍能读出当日统计）
  t3.updateConfig({ on: true, pairs: { [SNDK_LIGHTER.key]: { enabled: true, presetId: 'sndk_balanced', ...preset, notionalUsd: 500 } } }, k => h3.state.pairs.get(k));
  h3.state.clock = T0 + 20_000;
  h3.state.accountAt = h3.state.clock;
  h3.setQuote('lighter:SNDK', 100, T0 + 19_000);
  h3.setQuote('entropy:SNDK', 100, T0 + 19_000);
  h3.setQuote('lighter:SNDK', 100.2, T0 + 20_000);
  h3.setQuote('entropy:SNDK', 100, T0 + 20_000);
  h3.state.placeQueue.push({ outcome: order => ({ kind: 'done', filledQty: order.qty, avgPrice: 100, note: '开', confirmAt: T0 + 20_000 }) });
  t3.onLeadTick(SNDK_LIGHTER, T0 + 20_000);
  await h3.settle();
  const openedId = t3.active()[0]!.id;
  h3.state.clock = T0 + 21_000;
  h3.setQuote('entropy:SNDK', 101, T0 + 21_000);
  h3.state.placeQueue.push({
    outcome: order => {
      failTx3 = true; // 模拟平仓写盘 recordClosed 时 SQLite 暂不可用
      return { kind: 'done', filledQty: order.qty, avgPrice: 101, note: '平', confirmAt: T0 + 21_000 };
    },
  });
  t3.manualClose({ id: openedId });
  await h3.settle();
  await t3.idle();
  // 数据库恢复后通过 resume() 触发 persistRuntime()，合并刷新之前未落盘的 active/history/summary 脏键
  failTx3 = false;
  t3.resume();
  const t3Reload = h3.build();
  assert.equal(t3Reload.active().length, 0);
  assert.equal(t3Reload.view().trades.length, 2);
  assert.equal(t3Reload.view().totals.trades, 2);
  assert.ok(t3Reload.view().todayNetUsd > 0, '重建后当日收益不得丢失');

  // 4. P1-2 & routePage：启用 rh:SNDK 剥头皮后，关闭 rh|entropy 组合报 409 pair_busy，并覆盖 close/dismiss/resume 路由
  const dir4 = mkdtempSync(path.join(tmpdir(), 'dex-scalp-busy-'));
  const store4 = openVarLighterStore(path.join(dir4, 'varlighter.sqlite'));
  t.after(() => { rmSync(dir4, { recursive: true, force: true }); });
  store4.setState(SCALP_LIVE_ACTIVE_KEY, [{ ...stuckPos, id: 'open-route-1', pairKey: SNDK_RH.key, leadVenue: 'rh', leadMarketId: 201, state: 'open', qty: 1, entryQuote: 100, exitQty: 0, exitQuote: 0 }], T0);
  const fetchMock4: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { type?: string };
      const agent = agentResponse(body.type, ENTROPY_ADDRESS, addressOf(ENTROPY_KEY));
      if (agent) return agent;
      if (body.type === 'metaAndAssetCtxs') {
        return Response.json([
          { universe: [{ name: 'io:SNDK', szDecimals: 2, maxLeverage: 5, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '61.0', oraclePx: '61.0', funding: '0', openInterest: '1000' }],
        ]);
      }
    }
    if (u.includes('orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [{ symbol: 'SNDK', market_id: 201, market_type: 'perp', supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', last_trade_price: 61, status: 'active' }],
      });
    }
    return Response.json({ ok: true });
  };
  const eng4 = createVarLighterEngine({
    store: store4,
    now: () => T0,
    fetchImpl: fetchMock4,
    liveKeys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true }), accounts: () => ({}), set: () => {}, remove: () => {} },
    signerProblem: () => null,
    traders: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock' }; }, async resolve() { return { kind: 'absent', reason: 'mock' }; } }),
    accounts: () => ({ accounts: { entropy: { address: ENTROPY_ADDRESS } }, problem: null }),
  });
  await eng4.refreshCatalog(new AbortController().signal, 'rh');
  await eng4.refreshCatalog(new AbortController().signal, 'entropy');
  const views4 = varLighterViews({ engine: eng4, error: null });
  const curState = views4.state() as { settings: { revision: number; combos: string[] } };
  const openCombo = await routePage(views4, { method: 'POST', path: 'settings', query: [], body: { revision: curState.settings.revision, combos: [...curState.settings.combos, 'rh|entropy'] } }, () => {});
  assert.equal(openCombo.status, 200);
  const closeCombo = await routePage(views4, { method: 'POST', path: 'settings', query: [], body: { revision: (openCombo.body as { revision: number }).revision, combos: curState.settings.combos } }, () => {});
  assert.equal(closeCombo.status, 409, '活跃剥头皮期间关闭对应组合必须报 409');
  assert.equal((closeCombo.body as { code: string }).code, 'pair_busy');

  const routeClose = await routePage(views4, { method: 'POST', path: 'scalp/close', query: [], body: { id: 'open-route-1' } }, () => {});
  assert.equal(routeClose.status, 200);
  const routeResume = await routePage(views4, { method: 'POST', path: 'scalp/resume', query: [], body: {} }, () => {});
  assert.equal(routeResume.status, 200);
  const badDismiss = await routePage(views4, { method: 'POST', path: 'scalp/dismiss', query: [], body: { id: 'missing', confirm: 'DISMISS' } }, () => {});
  assert.equal(badDismiss.status, 404);
  eng4.close();
  void SCALP_LIVE_SUMMARY_KEY;
});
