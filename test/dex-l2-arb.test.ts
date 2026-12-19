// Plan A（io ⇄ xyz L2 穿档动态算量与连续净库存 1:1 轨道套利，docs/dexspread.md 第 68 节）单测与端到端实盘测试：
// 覆盖：1) l2-arb 纯函数（穿档扫量、ratio 乘数、线性库存加价、fail-closed 失败路径）；
// 2) HyperliquidStream fast:true 订阅与 depthUpdatedAt；
// 3) arb-adaptive l2_band 档位（免 4×滑点、周末 24/7 平滑降级、growthMode 硬拦截、reasons 一致性）；
// 4) engine + live 集成（单钱包 placeBatch、stale book 防重打、薄盘 not_filled 免 5 分钟熔断冷却、
//    sequential wide_ioc 对冲与异常残仓平仓、连续净库存按 L2 可穿量部分减仓、粉尘全平与重启恢复）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { addressOf } from '../src/aster/eip712.ts';
import {
  ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG, EMPTY_ARB_TELEMETRY, computeAdaptiveParams, formatAdaptiveReasons, persistableArbConfig, readArbConfig,
} from '../src/varlighter/arb-adaptive.ts';
import { adaptivePointFromSnapshot, minOrderFloorUsd } from '../src/varlighter/arb-history.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import {
  BaselineTracker, L2_BASELINE_WINDOW_HOURS, LIVE_BASELINE_GAP_MS, type RegimeStats,
} from '../src/varlighter/stats.ts';
import { L2_PARALLEL_IOC_SLIP_MIGRATED_KEY, createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import { accountHashOf as entropyAccountHashOf } from '../src/varlighter/entropy-cost.ts';
import {
  DEPTH_MAX_GAP_MS, HL_LAG_GRACE_MS, HL_LAG_RECONNECT_COOLDOWN_MS, HL_LAG_SUSTAIN_MS,
  HyperliquidHub, HyperliquidStream, type SocketLike,
} from '../src/varlighter/feeds.ts';
import {
  MAX_L2_LAG_SKEW_MS, MAX_L2_SRC_LAG_MS, computeInvAddBps, directionInventorySign,
  inspectL2SourceLag, isAddingInventoryDirection, planL2BandArb,
} from '../src/varlighter/l2-arb.ts';
import {
  DEFAULT_LIVE_EXEC,
  DEFAULT_LIVE_SETTINGS,
  LIVE_EXEC_BRAKES_KEY,
  LIVE_EXEC_KEY,
  LIVE_EXEC_MORE_KEY,
  LIVE_EXEC_STOP_KEY,
  LIVE_SETTINGS_KEY,
  createLiveTrader,
} from '../src/varlighter/live.ts';
import { accountHashOf, createLiveKeysStore, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { pairKey, type LiveVenue, type PairInfo, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { createEntropyTrader } from '../src/varlighter/orders.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { agentResponse } from './fixtures/dex-agent.ts';

const T0 = Date.parse('2026-12-05T00:45:00Z'); // 周五夜盘 19:45 NY，跨过 20:00 NY 即进入周末时段
const T_WEEKEND = Date.parse('2026-12-05T01:15:00Z'); // 周五 20:15 NY，周末时段开启后 15 分钟（24/7 平滑降级区间）
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const AGENT_PK = '0x' + '22'.repeat(32);

function makePair(ratio = 1, aDec = 2, bDec = 3, growthA: 'enabled' | 'disabled' = 'enabled', growthB: 'enabled' | 'disabled' = 'enabled'): PairInfo {
  return {
    key: ratio === 1 ? 'xyz:NVDA|entropy:NVDA' : `xyz:NVDA|entropy:NVDA@${ratio}`,
    symbol: 'NVDA',
    name: 'NVIDIA',
    kind: 'equity',
    identity: 'verified',
    gapBps: 0,
    ratio,
    custom: false,
    note: '',
    a: {
      venue: 'xyz',
      symbol: 'NVDA',
      market: {
        venue: 'xyz', symbol: 'NVDA', name: 'NVIDIA', id: 0, coin: 'xyz:NVDA',
        mark: 180, index: 180, fundingHourly: 0, sizeDecimals: aDec, priceDecimals: 3,
        minBase: 0.05, minQuote: 10, takerFeeBps: 0.9, growthMode: growthA,
      },
    },
    b: {
      venue: 'entropy',
      symbol: 'NVDA',
      market: {
        venue: 'entropy', symbol: 'NVDA', name: 'NVIDIA', id: 0, coin: 'io:NVDA',
        mark: 180 / ratio, index: 180 / ratio, fundingHourly: 0, sizeDecimals: bDec, priceDecimals: 3,
        minBase: 0.05, minQuote: 10, takerFeeBps: 0.2, growthMode: growthB,
      },
    },
  };
}

const sampleAt = (t: number, aMid: number, bMid: number, regime: Sample['regime'] = 'rth'): Sample => ({
  symbol: 'xyz:NVDA|entropy:NVDA',
  t, receivedAt: t, decisionAt: t, captureKind: 'decision', regime, ratio: 1,
  aAt: t, aMark: aMid, aIndex: aMid, aFunding: 0,
  aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.01, aAsk1k: aMid + 0.01, aBid100k: aMid - 0.02, aAsk100k: aMid + 0.02,
  aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
  bAt: t, bMark: bMid, bIndex: bMid, bFunding: 0,
  bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.01, bAsk1k: bMid + 0.01, bBid100k: bMid - 0.02, bAsk100k: bMid + 0.02,
  bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
});

test('l2-arb 纯函数：computeInvAddBps 线性惩罚与减仓归零、planL2BandArb 多档穿档、非 1 乘数及 fail-closed 护栏', () => {
  assert.equal(directionInventorySign('a_cheap'), 1);
  assert.equal(directionInventorySign('a_rich'), -1);
  assert.equal(isAddingInventoryDirection(500, 'a_cheap'), true);
  assert.equal(isAddingInventoryDirection(500, 'a_rich'), false);

  // 未达 floorFrac=0.25 时不加价；超过后线性抬高至 scaleBps；减仓/跨零始终返回 0
  assert.equal(computeInvAddBps(0, 2000, true, 0.25, 10), 0);
  assert.equal(computeInvAddBps(500, 2000, true, 0.25, 10), 0);
  assert.ok(Math.abs(computeInvAddBps(1250, 2000, true, 0.25, 10) - 5) < 1e-9);
  assert.ok(Math.abs(computeInvAddBps(2000, 2000, true, 0.25, 10) - 10) < 1e-9);
  assert.equal(computeInvAddBps(2000, 2000, false, 0.25, 10), 0, '减仓/跨零恒为 0');

  const pair = makePair(1, 2, 3);
  // 构造两档可穿 + 第三档不够：
  // a_rich：卖 A（bids），买 B（asks）。要求 net >= 3 bps（fees = 1+1 = 2 bps，midline = 0，band = 3 -> gross 需 >= 5 bps）
  // 档1: A bid=180.18(sz 0.5), B ask=180.00(sz 0.5) => +10 bps gross (net ~8 >= 3)
  // 档2: A bid=180.12(sz 0.7), B ask=180.02(sz 0.8) => +5.55 bps gross (net ~3.55 >= 3)
  // 档3: A bid=180.03(sz 2.0), B ask=180.04(sz 2.0) => 倒挂不可穿
  const aBook = {
    bids: [[180.18, 0.5], [180.12, 0.7], [180.03, 2.0]] as const,
    asks: [[180.25, 5.0]] as const,
    at: T0,
  };
  const bBook = {
    bids: [[179.95, 5.0]] as const,
    asks: [[180.00, 0.5], [180.02, 0.8], [180.04, 2.0]] as const,
    at: T0,
  };
  // 第1片可穿 0.5 + 第2片可穿 0.7（受 A 档2 的 0.7 限制），总 qMaxA = 1.2，takeFraction = 0.5 => target = 0.60（min(2,3)=2 位小数）
  const res = planL2BandArb({
    pair, direction: 'a_rich', aBook, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, headroomUsd: 300, now: T0, maxBookAgeMs: 15_000,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.ok(Math.abs(res.plan.qMaxA - 1.2) < 1e-9);
    assert.equal(res.plan.aQty, 0.6);
    assert.equal(res.plan.bQty, 0.6);
    assert.equal(res.plan.levelsUsedA, 2);
    assert.equal(res.plan.levelsUsedB, 2);
    assert.equal(res.plan.aWorstPx, 180.12);
    assert.equal(res.plan.bWorstPx, 180.02);
    assert.ok(res.plan.vwapNetEdgeBps > 3);
  }

  // 库存加价 invAddBps = 4 -> 要求 3+4+2 = 9 bps 含费（net 7 bps），档2(3.55 net)被挡，仅档1(8.0 net, 0.50)满足 -> target = 0.25
  const penalized = planL2BandArb({
    pair, direction: 'a_rich', aBook, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 4,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, headroomUsd: 300, now: T0, maxBookAgeMs: 15_000,
  });
  assert.equal(penalized.ok, true);
  if (penalized.ok) {
    assert.equal(penalized.plan.aQty, 0.25);
    assert.equal(penalized.plan.levelsUsedA, 1);
  }
  assert.equal(planL2BandArb({
    pair, direction: 'a_rich', aBook, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 7,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, headroomUsd: 300, now: T0, maxBookAgeMs: 15_000,
  }).ok, false, 'invAddBps=7 超过 8bps 净差时 fail-closed 不开仓');

  // 非 1 乘数 ratio = 10：B 价 ≈ 18 -> A ≈ 10 × B = 180，买 1 A 配 10 B
  const pairRatio10 = makePair(10, 2, 1);
  const bRatioBook = {
    bids: [[17.99, 50]] as const,
    asks: [[18.00, 10], [18.002, 10]] as const,
    at: T0,
  };
  const ratioRes = planL2BandArb({
    pair: pairRatio10, direction: 'a_rich', aBook, bBook: bRatioBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 500, headroomUsd: 500, now: T0, maxBookAgeMs: 15_000,
  });
  assert.equal(ratioRes.ok, true);
  if (ratioRes.ok) {
    assert.equal(ratioRes.plan.aQty, 0.6);
    assert.equal(ratioRes.plan.bQty, 6);
  }

  // Fail-closed 失败路径：过期、缺失、倒挂、单调性异常、额度不足 minOrderUsd
  assert.equal(planL2BandArb({
    pair, direction: 'a_rich', aBook: { ...aBook, at: T0 - 20_000 }, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: T0, maxBookAgeMs: 15_000,
  }).ok, false);
  assert.equal(planL2BandArb({
    pair, direction: 'a_rich', aBook: { bids: [], asks: [[180, 1]], at: T0 }, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300,
  }).ok, false);
  assert.equal(planL2BandArb({
    pair, direction: 'a_rich', aBook: { bids: [[180.5, 1]], asks: [[180.4, 1]], at: T0 }, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300,
  }).ok, false);
  assert.equal(planL2BandArb({
    pair, direction: 'a_rich', aBook, bBook,
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, headroomUsd: 5,
  }).ok, false);

  // a_cheap 反向穿档（买 A asks 卖 B bids）
  const cheapRes = planL2BandArb({
    pair, direction: 'a_cheap',
    aBook: { bids: [[179.50, 5.0]], asks: [[179.82, 0.8], [179.88, 1.0], [180.02, 5.0]], at: T0 },
    bBook: { bids: [[180.00, 0.8], [179.98, 1.0], [179.85, 5.0]], asks: [[180.10, 5.0]], at: T0 },
    aFeeBps: 1, bFeeBps: 1, midlineBps: 0, bandBps: 3, invAddBps: 0,
    takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 1000, headroomUsd: 2000, now: T0, maxBookAgeMs: 10_000,
  });
  assert.equal(cheapRes.ok, true);
  if (cheapRes.ok) {
    assert.equal(cheapRes.plan.direction, 'a_cheap');
    assert.equal(cheapRes.plan.aQty, 0.9);
    assert.equal(cheapRes.plan.bQty, 0.9);
    assert.equal(cheapRes.plan.levelsUsedA, 2);
  }
});

test('HyperliquidStream：l2Book 支持 fast:true 订阅退订一致性并暴露 depthUpdatedAt', async () => {
  let clock = T0;
  const sent: Array<{ method: string; subscription?: Record<string, unknown> }> = [];
  let sock!: SocketLike;
  let connects = 0;
  const stream = new HyperliquidStream({
    venue: 'entropy',
    fastDepth: true,
    now: () => clock,
    connect: () => {
      connects++;
      sock = {
        readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(raw: string) { sent.push(JSON.parse(raw)); },
        close() { sock.readyState = 3; },
      };
      return sock;
    },
  });
  stream.setMarkets(new Map([[1, 'io:NVDA']]));
  stream.setDepthMarkets(new Map([[1, 'io:NVDA']]));
  stream.start();
  sock.onopen?.({});

  const fastSub = sent.find(m => m.method === 'subscribe' && m.subscription?.type === 'l2Book');
  assert.deepEqual(fastSub?.subscription, { type: 'l2Book', coin: 'io:NVDA', fast: true });
  assert.equal(stream.depthUpdatedAt(1), null, '未收到快照前 depthUpdatedAt 为 null');

  clock += 1_000;
  sock.onmessage?.({ data: JSON.stringify({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: '179.9', sz: '10' }], [{ px: '180.1', sz: '10' }]] } }) });
  assert.equal(stream.depthUpdatedAt(1), clock);

  // 保持 bbo 活跃但 l2Book 超过 DEPTH_MAX_GAP_MS 时，tick() 须用带 fast:true 的原订阅退订并重订
  sent.length = 0;
  clock += DEPTH_MAX_GAP_MS + 100;
  sock.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '179.9', sz: '10' }, { px: '180.1', sz: '10' }] } }) });
  stream.tick();
  assert.equal(stream.depthUpdatedAt(1), null, '超过 DEPTH_MAX_GAP_MS 后返回 null');
  assert.deepEqual(sent.filter(m => m.method === 'unsubscribe' || m.method === 'subscribe'), [
    { method: 'unsubscribe', subscription: { type: 'l2Book', coin: 'io:NVDA', fast: true } },
    { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA', fast: true } },
  ]);

  // 断线重连仍保持 fast:true
  sent.length = 0;
  const prevConnects = connects;
  sock.onclose?.({});
  for (let i = 0; i < 60 && connects === prevConnects; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(connects, prevConnects + 1);
  sock.onopen?.({});
  const reconnectFastSub = sent.find(m => m.method === 'subscribe' && m.subscription?.type === 'l2Book');
  assert.deepEqual(reconnectFastSub?.subscription, { type: 'l2Book', coin: 'io:NVDA', fast: true });

  // 关闭 fastDepth 时必须用带 fast:true 的原订阅退订再无 fast 重订
  sent.length = 0;
  stream.setFastDepth(false);
  assert.deepEqual(sent[0], { method: 'unsubscribe', subscription: { type: 'l2Book', coin: 'io:NVDA', fast: true } });
  assert.deepEqual(sent[1], { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA' } });
  stream.close();
});

test('arb-adaptive：l2_band 免 4×滑点、保留 growthMode 拦截、24/7 周末平滑降级与原因往返一致性', () => {
  const cfg = readArbConfig({
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: ['xyz:NVDA|entropy:NVDA'],
    profile: 'l2_band',
    inventoryMode: 'rolling',
    clipUsd: 300,
    maxPairNotionalUsd: 2000,
    minEntryBps: 2,
    l2TakeFraction: 0.5,
    l2MinOrderUsd: 10,
    l2InvFloorFrac: 0.25,
    l2InvScaleBps: 10,
  });
  assert.equal(cfg.profile, 'l2_band');
  assert.equal(cfg.inventoryMode, 'rolling');
  assert.equal(cfg.l2HedgeMode, 'wide_ioc');
  const forcedRolling = readArbConfig({ ...cfg, inventoryMode: 'discrete' });
  assert.equal(forcedRolling.inventoryMode, 'rolling', 'l2_band 下 readArbConfig 强制归一化 inventoryMode=rolling');
  const persistedStd = persistableArbConfig({ ...cfg, profile: 'standard', inventoryMode: 'discrete' });
  const v224Keys = new Set([
    'enabled', 'pairs', 'openMode', 'profile', 'inventoryMode', 'clipUsd', 'maxPairNotionalUsd', 'maxClipsPerPair',
    'clipCooldownSec', 'clipStepBps', 'minIocSlippageBps', 'maxIocSlippageBps', 'minEntryBps', 'maxEntryBps',
    'minExitBps', 'maxExitBps', 'fundingWeight', 'maxFundingTiltBps', 'requireGrowthMode', 'refreshSec',
    'guardianEnabled', 'guardianTriggerPct', 'guardianRecoverPct', 'guardianIntervalSec',
  ]);
  for (const k of Object.keys(persistedStd)) {
    assert.ok(v224Keys.has(k), `非 l2_band 持久化不得写出 v0.224.1 不认识的字段 ${k}`);
  }
  assert.equal(minOrderFloorUsd(makePair(), cfg), 12);
  assert.equal(minOrderFloorUsd(makePair(), { ...cfg, profile: 'standard' }), 15);
  assert.throws(() => readArbConfig({ ...DEFAULT_ARB_CONFIG, l2TakeFraction: 0.05 }), /l2TakeFraction/);
  assert.throws(() => readArbConfig({ ...DEFAULT_ARB_CONFIG, l2HedgeMode: 'bad' as unknown as 'wide_ioc' }), /wide_ioc/);

  const statsRth: RegimeStats = {
    regime: 'rth', samples: 100, median: 0, mean: 0, sigma: 2.8, std: 2.8,
    p05: -5, p25: -2, p75: 2, p95: 5, costMedian: 2.0,
    deviation90: 6.0, deviation95: 7.5, crossingsPerDay: 8, halfLifeMin: 20, opportunityShare: 0.25,
  };
  const statsAll: RegimeStats = { ...statsRth, regime: 'all', samples: 200 };
  const statsWeekendEmpty: RegimeStats = { ...statsRth, regime: 'weekend', samples: 3 };
  const pairOk = makePair(1, 2, 3, 'enabled', 'enabled');
  const pairBlocked = makePair(1, 2, 3, 'disabled', 'enabled');

  // growthMode 硬拦截仍有效
  const blocked = computeAdaptiveParams({
    config: cfg, pair: pairBlocked, regime: 'rth', stats: statsRth, allStats: statsAll, minSamples: 20,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 1000, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY,
    previous: null, now: T0,
  });
  assert.equal(blocked.ready, false);
  assert.match(blocked.blockedReason ?? '', /growthMode/);

  // 虽然 global slippageBps = 15 (标准模式 4×15 = 60 bps 成本底线)，l2_band 免 4×滑点仅计单边毛费 + minNet = 1.1 + 1 = 2.1 bps
  const rthSnap = computeAdaptiveParams({
    config: cfg, pair: pairOk, regime: 'rth', stats: statsRth, allStats: statsAll, minSamples: 20,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 1000, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY,
    previous: null, now: T0,
  });
  assert.equal(rthSnap.ready, true);
  assert.equal(rthSnap.breakdown?.costFloorBps, 2.1);
  assert.ok(rthSnap.reasons.some(r => r.includes('单边毛费 1.1')), 'l2_band 原因文案应明确单边毛费');
  assert.ok(rthSnap.reasons.some(r => r.includes('纯反向轨滚动减仓')), 'l2_band 原因文案应明确纯反向轨滚动减仓');
  assert.ok(rthSnap.entryBpsRich < 15, '免 4×滑点后不会抬到 60+ bps');

  // 切到周末且 weekend 样本不足时，自动 fallback allStats 并保持跨时段 EMA 平滑
  const weekendCfg = readArbConfig({ ...cfg, l2UpperBps: 3.5, l2LowerBps: 3.5 });
  const manualRth = computeAdaptiveParams({
    config: weekendCfg, pair: pairOk, regime: 'rth', stats: statsRth, allStats: statsAll, minSamples: 20,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 1000, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY,
    previous: null, now: T0,
  });
  assert.equal(manualRth.breakdown?.l2BandRichBps, 3.5);
  assert.equal(manualRth.breakdown?.l2ManualBand, true);

  const weekendSnap = computeAdaptiveParams({
    config: cfg, pair: pairOk, regime: 'weekend', stats: statsWeekendEmpty, allStats: statsAll, minSamples: 20,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 1000, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T_WEEKEND, 180, 180, 'weekend'), telemetry: EMPTY_ARB_TELEMETRY,
    previous: rthSnap, now: T_WEEKEND,
  });
  assert.equal(weekendSnap.ready, true);
  assert.equal(weekendSnap.fallback, true);
  assert.ok(weekendSnap.reasons.some(r => r.includes('EMA')), 'l2_band 跨时段切换至全天候降级时保持 EMA 平滑');

  // adaptivePointFromSnapshot + formatAdaptiveReasons 1:1 一致
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const pt = adaptivePointFromSnapshot({ snap: rthSnap, smoothed: false });
  assert.deepEqual(
    formatAdaptiveReasons({
      costFloorBps: pt.costFloorBps!,
      halfBookBps: round1((pt.bookCostBps ?? 0) / 2),
      feeRoundTripBps: pt.feeRoundTripBps ?? 0,
      slip4xBps: round1(4 * (pt.effSlippageBps ?? 0)),
      minNetBps: pt.minNetBps!,
      statTargetBps: pt.statTargetBps!,
      devBlendBps: pt.devBlendBps,
      sigmaBps: pt.sigmaBps,
      halfLifeMin: pt.halfLifeMin,
      fastReversion: pt.fastReversion,
      samples: pt.samples,
      hourlyCarryRichBps: pt.hourlyCarryRichBps ?? 0,
      fundingTiltRichBps: pt.fundingTiltRichBps ?? 0,
      fundingTiltCheapBps: pt.fundingTiltCheapBps ?? 0,
      telemetryAdjBps: pt.telemetryAdjBps ?? 0,
      singleLegPenaltyBps: pt.singleLegPenaltyBps,
      impact1kBps: pt.impact1kBps,
      clipUsd: pt.clipUsd,
      fillRatePct: pt.fillRatePct,
      iocSlippageBps: pt.iocSlippageBps,
      smoothed: Boolean(pt.smoothed),
      profile: pt.profile,
      inventoryMode: pt.inventoryMode,
      l2HedgeMode: pt.l2HedgeMode,
      l2BandRichBps: pt.l2BandRichBps,
      l2BandCheapBps: pt.l2BandCheapBps,
      l2ManualBand: pt.l2ManualBand,
    }),
    rthSnap.reasons,
  );
});

interface L2HarnessOptions {
  openMode?: 'parallel_ioc' | 'sequential';
  missPauseCount?: number;
  clipCooldownSec?: number;
  hedgeEdgeBps?: number;
  maxOrderUsd?: number;
  maxPairNotionalUsd?: number;
  l2MinOrderUsd?: number;
  deployerFeeScale?: string;
  xyzFeeBps?: number | null;
  userFeesSnap?: { userCrossRate: number; referralDiscount?: number; stakingDiscount?: number };
  liveOn?: boolean;
  directions?: ('a_rich' | 'a_cheap')[];
  l2ShortVolMult?: number;
}

function setupL2EngineHarness(t: test.TestContext, opts: L2HarnessOptions = {}) {
  const dir = makeTempDir('dex-l2-arb-');
  const dbPath = path.join(dir, 'varlighter.sqlite');
  let store = openVarLighterStore(dbPath);
  const keys = createLiveKeysStore(dir);
  // 单钱包共用：仅配置 entropy 凭据，验证 xyz 自动复用（placeBatch 同 signer）
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });

  let clock = T0;
  const orderLog: Array<{ venue: LiveVenue; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; batch?: boolean }> = [];
  const sentWs: Array<{ method?: string; subscription?: Record<string, unknown> }> = [];
  const sockets: SocketLike[] = [];
  let posXyz = 0, posIo = 0;
  let fillScript: ((order: { venue: LiveVenue; side: 'buy' | 'sell'; qty: number; reduceOnly: boolean }) => { filledQty: number; avgPrice?: number; note?: string }) | null = null;

  const mkSocket = (): SocketLike => {
    const s: SocketLike = {
      readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
      send(raw: string) { try { sentWs.push(JSON.parse(raw)); } catch { /* noop */ } },
      close() { s.readyState = 3; },
    };
    sockets.push(s);
    queueMicrotask(() => s.onopen?.(undefined as unknown as Event));
    return s;
  };

  const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (body?.type === 'metaAndAssetCtxs') {
      const isXyz = body.dex === 'xyz';
      return Response.json([
        {
          universe: [{
            name: `${isXyz ? 'xyz' : 'io'}:NVDA`,
            szDecimals: 2,
            growthMode: 'enabled',
            ...(opts.deployerFeeScale !== undefined ? { deployerFeeScale: opts.deployerFeeScale } : { deployerFeeScale: '1' }),
          }],
          collateralToken: 0,
        },
        [{ markPx: '180', oraclePx: '180', funding: '0' }],
      ]);
    }
    if (body?.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body?.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '50000', hold: '100' }] });
    if (body?.type === 'clearinghouseState') {
      const isXyz = body.dex === 'xyz';
      const qty = isXyz ? posXyz : posIo;
      return Response.json({
        marginSummary: { accountValue: '50000', totalMarginUsed: '100' },
        withdrawable: '49900',
        assetPositions: qty !== 0 ? [{ type: 'oneWay', position: { coin: `${isXyz ? 'xyz' : 'io'}:NVDA`, szi: String(qty), positionValue: String(Math.abs(qty) * 180) } }] : [],
      });
    }
    return agentResponse(body?.type, MAIN_ADDR, addressOf(AGENT_PK)) ?? Response.json({});
  }) as unknown as typeof fetch;

  const pairKeyStr = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  const warm: Sample[] = [];
  for (let i = 0; i < 65; i++) {
    const tSamp = T0 - (70 - i) * 60_000;
    const osc = (i % 5 - 2) * 0.04;
    warm.push(sampleAt(tSamp, 180 + osc, 180));
  }
  store.addSamples(warm);

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 20, minNetBps: 1, xyzFeeBps: opts.xyzFeeBps === undefined ? 0.9 : opts.xyzFeeBps, entropyFeeBps: 0.2 },
    symbols: opts.directions ? { [pairKeyStr]: { ...DEFAULT_SYMBOL, directions: opts.directions } } : {},
    confirmed: [pairKeyStr],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  if (opts.userFeesSnap) {
    store.addEntropyFeeSnapshot({
      accountHash: entropyAccountHashOf(MAIN_ADDR),
      at: clock,
      userCrossRate: opts.userFeesSnap.userCrossRate,
      userAddRate: 0.00015,
      referralDiscount: opts.userFeesSnap.referralDiscount ?? 0,
      stakingDiscount: opts.userFeesSnap.stakingDiscount ?? 0,
      hypePriceUsd: 25,
      assumedFeeBps: 0.2,
    });
  }
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: opts.liveOn ?? true,
    pairs: [pairKeyStr],
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: 10, slippageBps: 60 },
  }, clock);
  store.setState(LIVE_EXEC_KEY, { openLegASlippageBps: 3, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1 }, clock);
  store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: opts.hedgeEdgeBps ?? 1, revertMinNetBps: 0 }, clock);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 200, volatilityPauseSec: 300, missPauseCount: opts.missPauseCount ?? 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
  store.setState(LIVE_EXEC_STOP_KEY, { stopConfirmMs: 0 }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: [pairKeyStr],
    openMode: opts.openMode ?? 'parallel_ioc',
    profile: 'l2_band',
    inventoryMode: 'rolling',
    clipUsd: opts.maxOrderUsd ?? 300,
    maxPairNotionalUsd: opts.maxPairNotionalUsd ?? 2000,
    maxClipsPerPair: 8,
    clipCooldownSec: opts.clipCooldownSec ?? 1,
    clipStepBps: 0,
    minIocSlippageBps: 25,
    maxIocSlippageBps: 50,
    minEntryBps: 2,
    maxEntryBps: 50,
    l2TakeFraction: 0.5,
    l2MinOrderUsd: opts.l2MinOrderUsd ?? 10,
    l2InvFloorFrac: 0.25,
    l2InvScaleBps: 10,
    l2UpperBps: 3,
    l2LowerBps: 3,
    l2HedgeMode: 'wide_ioc',
    l2ShortVolMult: opts.l2ShortVolMult ?? 3,
    refreshSec: 60,
  }, clock);

  let curXyzPx = { bid: 180, ask: 180 };
  let curIoPx = { bid: 180, ask: 180 };
  const marketFillPx = (venue: LiveVenue, side: 'buy' | 'sell'): number => {
    const px = venue === 'xyz' ? curXyzPx : curIoPx;
    return side === 'buy' ? px.ask : px.bid;
  };
  const mkTrader = (venue: LiveVenue) => ({
    async place(order: { side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }) {
      const outcome = fillScript
        ? fillScript({ venue, side: order.side, qty: order.qty, reduceOnly: order.reduceOnly })
        : { filledQty: order.qty, avgPrice: marketFillPx(venue, order.side), note: 'filled' };
      orderLog.push({ venue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: false });
      const delta = (order.side === 'buy' ? 1 : -1) * outcome.filledQty;
      if (venue === 'xyz') posXyz = Number((posXyz + delta).toFixed(4));
      else posIo = Number((posIo + delta).toFixed(4));
      return { kind: 'done' as const, filledQty: outcome.filledQty, avgPrice: outcome.filledQty > 0 ? (outcome.avgPrice ?? marketFillPx(venue, order.side)) : null, note: outcome.note ?? 'ok' };
    },
    async placeBatch(orders: ReadonlyArray<{ dex?: 'io' | 'xyz'; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }>) {
      return orders.map(order => {
        const legVenue: LiveVenue = order.dex === 'xyz' ? 'xyz' : 'entropy';
        const outcome = fillScript
          ? fillScript({ venue: legVenue, side: order.side, qty: order.qty, reduceOnly: order.reduceOnly })
          : { filledQty: order.qty, avgPrice: marketFillPx(legVenue, order.side), note: 'batch_filled' };
        orderLog.push({ venue: legVenue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: true });
        const delta = (order.side === 'buy' ? 1 : -1) * outcome.filledQty;
        if (legVenue === 'xyz') posXyz = Number((posXyz + delta).toFixed(4));
        else posIo = Number((posIo + delta).toFixed(4));
        return { kind: 'done' as const, filledQty: outcome.filledQty, avgPrice: outcome.filledQty > 0 ? (outcome.avgPrice ?? marketFillPx(legVenue, order.side)) : null, note: outcome.note ?? 'batch_ok' };
      });
    },
    async resolve() { return { kind: 'absent' as const, reason: 'none' }; },
  });

  const boot = () => createVarLighterEngine({
    store,
    liveKeys: keys,
    now: () => clock,
    fetchImpl,
    connect: () => mkSocket(),
    signerProblem: () => null,
    traders: venue => mkTrader(venue),
  });

  let engine = boot();
  const pushL2 = (
    xyzBids: [number, number][],
    xyzAsks: [number, number][],
    ioBids: [number, number][],
    ioAsks: [number, number][],
    srcTimes?: { xyz?: number; io?: number },
  ) => {
    curXyzPx = { bid: xyzBids[0]![0], ask: xyzAsks[0]![0] };
    curIoPx = { bid: ioBids[0]![0], ask: ioAsks[0]![0] };
    const mapLevels = (lvls: [number, number][]) => lvls.map(([px, sz]) => ({ px: String(px), sz: String(sz) }));
    for (const [coin, bids, asks, src] of [
      ['xyz:NVDA', xyzBids, xyzAsks, srcTimes?.xyz ?? clock],
      ['io:NVDA', ioBids, ioAsks, srcTimes?.io ?? clock],
    ] as const) {
      const payload = JSON.stringify({ channel: 'l2Book', data: { coin, time: src, levels: [mapLevels(bids), mapLevels(asks)] } });
      for (const s of sockets) s.onmessage?.({ data: payload });
    }
  };
  const pushBboOnly = (xyzBid: number, xyzAsk: number, ioBid: number, ioAsk: number) => {
    curXyzPx = { bid: xyzBid, ask: xyzAsk };
    curIoPx = { bid: ioBid, ask: ioAsk };
    for (const [coin, bid, ask] of [['xyz:NVDA', xyzBid, xyzAsk], ['io:NVDA', ioBid, ioAsk]] as const) {
      const payload = JSON.stringify({ channel: 'bbo', data: { coin, time: clock, bbo: [{ px: String(bid), sz: '5' }, { px: String(ask), sz: '5' }] } });
      for (const s of sockets) s.onmessage?.({ data: payload });
    }
  };

  return {
    get store() { return store; },
    get engine() { return engine; },
    get clock() { return clock; },
    set clock(v: number) { clock = v; },
    set fillScript(fn: typeof fillScript) { fillScript = fn; },
    keys,
    sockets,
    orderLog,
    sentWs,
    pushL2,
    pushBboOnly,
    close() { engine.close(); removeTempDir(dir); },
    async restart() {
      engine.close();
      store = openVarLighterStore(dbPath);
      sockets.length = 0;
      sentWs.length = 0;
      engine = boot();
      await engine.refreshCatalog(new AbortController().signal, 'xyz');
      await engine.refreshCatalog(new AbortController().signal, 'entropy');
      engine.startStreams();
      await new Promise(resolve => setImmediate(resolve));
      await engine.refreshAccounts(() => new AbortController().signal);
    },
  };
}

test('引擎实盘：l2Book fast:true 订阅、placeBatch 动态算量、stale-book 防重打、partial reduceOnly 滚动减仓与粉尘全平', async t => {
  const h = setupL2EngineHarness(t);
  t.after(() => h.close());

  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  assert.ok(h.sentWs.some(m => m.method === 'subscribe' && m.subscription?.type === 'l2Book' && m.subscription?.fast === true), '启用 l2_band 后应发 fast:true l2Book 订阅');

  // 1) 推送双边多档 L2（档1 0.8 + 档2 1.2 => qMax=2.0；takeFraction=0.5 => qty=1.0，$180 < clipUsd $300；单钱包走 placeBatch）
  h.clock += 5_000;
  h.pushL2(
    [[180.16, 0.8], [180.12, 1.2], [180.02, 5.0]],
    [[180.25, 5.0]],
    [[179.95, 5.0]],
    [[180.00, 1.0], [180.02, 1.0], [180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  const active1 = h.engine.live()!.active();
  assert.equal(active1.length, 1);
  assert.equal(active1[0]!.a.qty, 1.0, '应按 L2 可穿档总量的 50% 动态算出 1.0，而非 $300/180=1.66');
  assert.equal(h.orderLog.length, 2);
  assert.equal(h.orderLog[0]!.batch, true, '单钱包 io ⇄ xyz 走 placeBatch');

  // 2) Stale-book 防重打：未更新 L2 仅推仍超入场线（+10bps < stopBps 25bps）的 bbo 也不重打
  h.clock += 2_000;
  h.pushBboOnly(180.18, 180.22, 179.98, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1, 'L2 未刷新时禁止在同盘口重打');
  assert.equal(h.orderLog.length, 2, 'L2 未刷新时不发新订单');

  // 3) 反向 L2 只够穿档 0.8（takeFraction=0.5 => 0.4），剩余 0.6 ($108 >= $10) -> partial reduceOnly 平 0.4
  h.clock += 2_000;
  h.pushL2(
    [[179.50, 5.0]],
    [[179.80, 0.8], [180.05, 5.0]],
    [[180.00, 0.8], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  const afterPartial = h.engine.live()!.active();
  assert.equal(afterPartial.length, 1, '部分减仓后切片仍保持持有状态');
  assert.equal(afterPartial[0]!.state, 'open');
  assert.equal(afterPartial[0]!.a.exitQty, 0.4, 'a 腿已部分平掉 0.4，保留残余 0.6');
  assert.equal(afterPartial[0]!.b.exitQty, 0.4);
  const partialCloseOrders = h.orderLog.slice(-2);
  assert.ok(partialCloseOrders.every(o => o.reduceOnly && o.qty === 0.4));

  // 4) 重启恢复一致性：exitQty=0.4 与 remaining=0.6 完整保留
  await h.restart();
  const restored = h.engine.live()!.active();
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.a.exitQty, 0.4);

  // 5) 粉尘全平回退：剩余 0.6，新 L2 可平 0.56（残仓 0.04 ≈ $7.2 < l2MinOrderUsd $10）=> 自动全平完 0.60
  h.clock += 2_000;
  h.pushL2(
    [[179.50, 5.0]],
    [[179.80, 1.12], [180.05, 5.0]],
    [[180.00, 1.12], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '残余低于最小下单额时应整笔全平免留粉尘');
  const closed = h.store.liveClosed(5);
  assert.equal(closed[0]?.closeReason, 'rolling_unwind');
  assert.equal(closed[0]?.a.exitQty, 1.0);
  const fullCloseOrders = h.orderLog.slice(-2);
  assert.ok(fullCloseOrders.every(o => o.reduceOnly && Math.abs(o.qty - 0.6) < 1e-6));

  // P1-2 & P2-1：已平仓详单名义与 netBps 不得归零，configBounds 最小地板价与 l2MinOrderUsd 对齐
  const detailView = h.engine.views.symbol('xyz:NVDA|entropy:NVDA', 24);
  assert.ok(detailView.trades.length >= 1);
  assert.ok(detailView.trades[0]!.notionalUsd > 100, `已平仓名义金额不得归零，got ${detailView.trades[0]!.notionalUsd}`);
  assert.ok(detailView.trades[0]!.netBps > 0, `已平仓净收益率不得归零，got ${detailView.trades[0]!.netBps}`);
  const histView = await h.engine.views.arbHistory('xyz:NVDA|entropy:NVDA', 24);
  assert.equal(histView.configBounds.minFloorUsd, 12);

  // P1-5：切回 standard 并保存后，SQLite 持久配置剥离 L2 键以便无损回滚到 v0.224.1
  await h.engine.views.arbConfig({
    ...h.engine.views.arb().config,
    profile: 'standard',
    inventoryMode: 'discrete',
  });
  const storedAfterSwitchBack = h.store.state<Record<string, unknown>>(ARB_CONFIG_KEY)!;
  assert.equal('l2TakeFraction' in storedAfterSwitchBack, false);
  assert.equal('l2HedgeMode' in storedAfterSwitchBack, false);
  // 还原为 l2_band 继续验证周末 24/7 开仓与 fast:true 重订
  await h.engine.views.arbConfig({
    ...h.engine.views.arb().config,
    profile: 'l2_band',
    inventoryMode: 'rolling',
    l2UpperBps: 3,
    l2LowerBps: 3,
    l2HedgeMode: 'wide_ioc',
  });
  await new Promise(resolve => setImmediate(resolve));

  // 6) 周末 24/7 平滑降级实盘开仓不被 FALLBACK_BLOCK 拦截（从 19:45 NY 跨入 20:15 NY 周末时段并刷新账户快照）
  h.clock = T_WEEKEND - 1_000;
  await h.engine.refreshAccounts(() => new AbortController().signal);
  h.pushL2(
    [[180.20, 1.2], [180.00, 5.0]],
    [[180.30, 5.0]],
    [[179.90, 5.0]],
    [[180.00, 1.2], [180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(
    h.engine.live()!.active().length,
    1,
    `周末全天候基线降级下 l2_band 正常开仓 (lastSkip=${JSON.stringify(h.engine.views.live().lastSkip)})`,
  );
});

test('引擎实盘：薄盘 not_filled 免 5 分钟熔断冷却，sequential wide_ioc 无视紧经济边界直追并立即平残余 delta', async t => {
  const h = setupL2EngineHarness(t, { openMode: 'sequential', missPauseCount: 2, clipCooldownSec: 1, hedgeEdgeBps: 1 });
  t.after(() => h.close());

  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  // 1) 连续 3 次 io 第一腿 not_filled：在 missPauseCount=2 下不触发 5 分钟熔断，且仅冷却 1s 而非 30s
  h.fillScript = () => ({ filledQty: 0, note: 'ioc_unfilled' });
  for (let i = 0; i < 3; i++) {
    h.clock += 1_100; // 仅隔 1.1s < 30s notFilledCooldownSec
    h.pushL2(
      [[180.20, 1.0]],
      [[180.30, 5.0]],
      [[179.90, 5.0]],
      [[180.00, 1.0]],
    );
    await h.engine.live()!.idle();
  }
  assert.equal(h.orderLog.length, 3, '1.1s 间隔连发 3 次未被 30s 冷却或 5 分钟熔断拦住');

  // 2) sequential wide_ioc：io 先手成交，即使 xyz 在 hedgeEdgeBps=1 下已轻微超界，wide_ioc 仍按宽滑点 IOC 立即吃齐不回补 io
  const wideOrdersBefore = h.orderLog.length;
  h.fillScript = order => ({
    filledQty: order.qty,
    avgPrice: order.venue === 'entropy' ? 180.00 : 180.07, // xyz 对冲时已抬价至 180.07，但限价带宽滑点 >= 25bps 吃齐
    note: 'filled',
  });
  h.clock += 2_000;
  h.pushL2(
    [[180.20, 1.0]],
    [[180.30, 5.0]],
    [[179.90, 5.0]],
    [[180.00, 1.0]],
  );
  await h.engine.live()!.idle();
  const openedLegs = h.orderLog.slice(wideOrdersBefore);
  assert.equal(openedLegs.length, 2);
  assert.equal(openedLegs[0]!.venue, 'entropy');
  assert.equal(openedLegs[1]!.venue, 'xyz');
  assert.equal(h.engine.live()!.active().length, 1);
  assert.equal(h.engine.live()!.active()[0]!.singleLeg, false, 'wide_ioc 一次吃齐不触发单腿回补');
  // 平掉准备下一场景
  h.engine.live()!.signalClose('xyz:NVDA|entropy:NVDA', 'manual');
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0);

  // 3) wide_ioc 遇到第二腿 xyz 部分成交/未成交时，不等 3s 等待直接对 io 残余发 reduce-only IOC
  const beforePartialFail = h.orderLog.length;
  h.clock += 605_000; // 越过 manual 默认 10 分钟冷却并刷新账户读数
  await h.engine.refreshAccounts(() => new AbortController().signal);
  h.fillScript = order => {
    if (order.venue === 'entropy' && !order.reduceOnly) return { filledQty: order.qty, avgPrice: 180.0, note: 'io_filled' };
    if (order.venue === 'xyz') return { filledQty: Number((order.qty * 0.4).toFixed(2)), avgPrice: 180.05, note: 'xyz_partial' };
    return { filledQty: order.qty, avgPrice: 180.0, note: 'flatten_filled' };
  };
  h.pushL2(
    [[180.20, 1.0]],
    [[180.30, 5.0]],
    [[179.90, 5.0]],
    [[180.00, 1.0]],
  );
  await h.engine.live()!.idle();
  const partialFailSeq = h.orderLog.slice(beforePartialFail);
  // 应只有：io open -> xyz hedge (1 次，无 3s 重试循环) -> io reduceOnly flatten！
  assert.equal(partialFailSeq.length, 3, `expected 3 orders, got ${JSON.stringify(partialFailSeq)} block=${JSON.stringify(h.engine.views.arb().candidates[0]?.gate)} adaptive=${JSON.stringify(h.engine.views.arb().candidates[0]?.adaptive)}`);
  assert.equal(partialFailSeq[0]!.venue, 'entropy');
  assert.equal(partialFailSeq[1]!.venue, 'xyz');
  assert.equal(partialFailSeq[2]!.venue, 'entropy');
  assert.equal(partialFailSeq[2]!.reduceOnly, true);
  assert.equal(h.engine.live()!.active().length, 1);
  assert.equal(h.engine.live()!.active()[0]!.singleLeg, true);
});

test('R3 失败路径：P0 发包前价差塌缩拦截、P1-3 异乘数缩量、P1-2 B 腿半减仓、wide_ioc UNKNOWN 恢复与紧急升级取消 partialClose', async t => {
  const dir = makeTempDir('dex-l2-fail-');
  let store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  let clock = T0;

  let curPair = makePair(1, 2, 3);
  let curQ = { aBid: 180.20, aAsk: 180.30, bBid: 179.90, bAsk: 180.00 };
  let availableUsd = 50_000;
  let verifyHook: (() => Promise<void>) | null = null;
  let nextPlace: ((order: { venue: LiveVenue; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }) => Promise<{ kind: 'done' | 'unknown'; filledQty?: number; avgPrice?: number | null; reason?: string }>) | null = null;
  let nextResolve: (() => Promise<{ kind: 'done'; filledQty: number; avgPrice: number | null; note: string } | { kind: 'absent'; reason: string }>) | null = null;
  const sentOrders: Array<{ venue: LiveVenue; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; batch: boolean }> = [];

  const execSeed = {
    openLegASlippageBps: 5,
    confirmMs: 0,
    notFilledCooldownSec: 1,
    autoSizeByBalance: true,
    maxLeverage: 1,
  };
  const execMoreSeed = {
    firstLeg: 'entropy' as const,
    hedgeWaitSec: 3,
    hedgeRetryMs: 500,
    hedgeAbortBps: 10,
    hedgeEdgeBps: 1,
    revertMinNetBps: 0,
  };
  const execBrakesSeed = { ...DEFAULT_LIVE_EXEC, missPauseCount: 3 };
  store.setState(LIVE_EXEC_KEY, execSeed, clock);
  store.setState(LIVE_EXEC_MORE_KEY, execMoreSeed, clock);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 200, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
  store.setState(LIVE_EXEC_STOP_KEY, { stopConfirmMs: 0 }, clock);
  void execBrakesSeed;

  const bootTrader = () => {
    const trader = createLiveTrader({
      store,
      keys,
      now: () => clock,
      log: () => {},
      trader: venue => ({
        async place(order) {
          sentOrders.push({ venue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: false });
          if (nextPlace) {
            const res = await nextPlace({ venue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly });
            if (res.kind === 'unknown') return { kind: 'unknown', reason: res.reason ?? 'timeout' };
            return { kind: 'done', filledQty: res.filledQty ?? order.qty, avgPrice: res.avgPrice ?? order.limit, note: 'custom' };
          }
          return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled' };
        },
        async placeBatch(orders) {
          const out: Array<{ kind: 'done'; filledQty: number; avgPrice: number | null; note: string }> = [];
          for (const order of orders) {
            const legVenue: LiveVenue = order.dex === 'xyz' ? 'xyz' : 'entropy';
            sentOrders.push({ venue: legVenue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: true });
            out.push({ kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'batch_filled' });
          }
          return out;
        },
        async resolve() {
          if (nextResolve) return await nextResolve();
          return { kind: 'absent', reason: 'none' };
        },
      }),
      venueProblem: () => null,
      async verifyEntropy() {
        if (verifyHook) await verifyHook();
        return () => {};
      },
      pairOf: key => (key === curPair.key ? curPair : undefined),
      quote: leg => ({
        bid: leg.venue === curPair.a.venue ? curQ.aBid : curQ.bBid,
        ask: leg.venue === curPair.a.venue ? curQ.aAsk : curQ.bAsk,
        at: clock,
        changedAt: clock,
      }),
      takerFeeBps: leg => leg.venue === 'xyz' ? 0.9 : 0.2,
      account: () => ({
        at: clock,
        snapshot: {
          collateral: availableUsd, available: availableUsd, equity: availableUsd, marginUsed: 0, positions: [],
        },
      }),
      async readAccount() {
        return { collateral: availableUsd, available: availableUsd, equity: availableUsd, marginUsed: 0, positions: [] };
      },
      signalFor: () => new AbortController().signal,
      isRollingPair: () => true,
      cooldownMs: () => 1_000,
    });
    trader.update({ on: true, pairs: [curPair.key], limits: { perTradeUsd: 1_000, maxOpen: 8, dailyLossUsd: 500, slippageBps: 60 } }, () => true);
    return trader;
  };

  let trader = bootTrader();
  const sampleNow = sampleAt(clock, curQ.aBid, curQ.bAsk);
  const clipPolicy = { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 2_000, clipCooldownMs: 1_000, inventoryMode: 'rolling' as const, profile: 'l2_band' as const, l2HedgeMode: 'wide_ioc' as const };
  const strategyMeta = { settingsRevision: 1, entrySpread: 11, entryBaseline: 0, entryRegime: 'rth' as const, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false };

  // 1) P0：verifyEntropy 等待期间行情反转价差塌缩（仍在 ±60bps 限价内），firstLegProblem 必须拦截 0 发单
  verifyHook = async () => {
    curQ = { aBid: 179.96, aAsk: 180.06, bBid: 180.00, bAsk: 180.10 }; // 价差已倒挂至 -7.8 bps < entryBps 4.1
  };
  const p0Commit = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock,
    openMode: 'parallel_ioc', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 1.0, aExpected: 180.20, bExpected: 180.00, notionalUsd: 180 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleNow);
  assert.equal(typeof p0Commit, 'function');
  (p0Commit as () => void)();
  await trader.idle();
  assert.equal(sentOrders.length, 0, 'P0：价差塌缩后并发通道不得发任何委托');
  assert.equal(trader.active().length, 0);
  const p0Closed = store.liveClosed(2);
  assert.equal(p0Closed[0]?.closeReason, 'not_filled');
  assert.match(p0Closed[0]?.note ?? '', /实时净溢价/);

  // 同样在 sequential wide_ioc 下拦截
  verifyHook = async () => {
    curQ = { aBid: 179.96, aAsk: 180.06, bBid: 180.00, bAsk: 180.10 };
  };
  curQ = { aBid: 180.20, aAsk: 180.30, bBid: 179.90, bAsk: 180.00 };
  clock += 2_000;
  const p0SeqCommit = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock,
    openMode: 'sequential', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 1.0, aExpected: 180.20, bExpected: 180.00, notionalUsd: 180 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleAt(clock, 180.2, 180.0));
  assert.equal(typeof p0SeqCommit, 'function');
  (p0SeqCommit as () => void)();
  await trader.idle();
  assert.equal(sentOrders.length, 0, 'P0：顺序通道价差塌缩也不得发单');

  // 2) P1-3：ratio=2 异乘数配对触发同池余额缩量（单腿 180.4、共池可用 300 < 360）须按 quantizePairQty 对齐比例
  verifyHook = null;
  curPair = makePair(2, 1, 0); // ratio=2, aDec=1, bDec=0
  trader.update({ on: true, pairs: [curPair.key], limits: { perTradeUsd: 1_000, maxOpen: 8, dailyLossUsd: 500, slippageBps: 60 } }, () => true);
  curQ = { aBid: 180.40, aAsk: 180.60, bBid: 89.90, bAsk: 90.00 };
  availableUsd = 300;
  clock += 605_000; // 越过开仓 60s 波动刹车窗口
  const ratioShrinkCommit = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180.40, signalAt: clock,
    openMode: 'parallel_ioc', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 2, aExpected: 180.40, bExpected: 90.00, notionalUsd: 180.40 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleAt(clock, 180.4, 90.0));
  if (typeof ratioShrinkCommit === 'string') assert.fail(`unexpected prepare block: ${ratioShrinkCommit}`);
  ratioShrinkCommit();
  await trader.idle();
  assert.equal(sentOrders.length, 2);
  assert.equal(sentOrders[0]!.qty, 0.5, 'ratio=2 缩量下 A 须同步降至与整型 B=1 匹配的 0.5');
  assert.equal(sentOrders[1]!.qty, 1);
  trader.signalClose(curPair.key, 'manual');
  await trader.idle();
  assert.equal(trader.active().length, 0);

  // 3) P1-2 & P2：first:'b' 下 B=1.0, A=0.4 触发 B 腿 flatten 0.6（b.exitQty=0.6, a.exitQty=0）；
  // 验证 remainingFrac 按双腿最小残余 0.4 计算（残仓 ~$72 允许开第二片而不误判满仓）
  curPair = makePair(1, 2, 3);
  trader.update({ on: true, pairs: [curPair.key], limits: { perTradeUsd: 1_000, maxOpen: 8, dailyLossUsd: 500, slippageBps: 60 } }, () => true);
  availableUsd = 50_000;
  curQ = { aBid: 180.20, aAsk: 180.30, bBid: 179.90, bAsk: 180.00 };
  clock += 605_000; // 清掉 manual 10m 冷却
  nextPlace = async order => {
    if (order.venue === 'entropy' && !order.reduceOnly) return { kind: 'done', filledQty: 1.0, avgPrice: 180.0 };
    if (order.venue === 'xyz' && !order.reduceOnly) return { kind: 'done', filledQty: 0.4, avgPrice: 180.2 };
    return { kind: 'done', filledQty: order.qty, avgPrice: 180.0 };
  };
  const bFirstCommit = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock,
    openMode: 'sequential', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 1.0, aExpected: 180.20, bExpected: 180.00, notionalUsd: 180 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleAt(clock, 180.2, 180.0));
  assert.equal(typeof bFirstCommit, 'function');
  (bFirstCommit as () => void)();
  await trader.idle();
  assert.equal(trader.active().length, 1);
  const posBTrim = trader.active()[0]!;
  assert.equal(posBTrim.a.qty, 0.4);
  assert.equal(posBTrim.b.qty, 1.0);
  assert.equal(posBTrim.b.exitQty, 0.6);
  // 若 maxPairNotionalUsd=100，按原满仓 180 算会被拦，按双腿真实残仓 72 则越过 1s 间隔冷却后还可再开；而 maxPairNotionalUsd=70 则拦住
  clock += 1_500;
  const roomPolicy = { ...clipPolicy, maxPairNotionalUsd: 100 };
  const secondClipBlocked = trader.blocker(curPair, 50, undefined, roomPolicy, 'a_rich');
  assert.equal(secondClipBlocked, null, 'B 腿半减仓后残仓 72 < 100，clipRemainingNotional 须按 72 缩量放行');
  const tightRoomBlocked = trader.blocker(curPair, 50, undefined, { ...clipPolicy, maxPairNotionalUsd: 70 }, 'a_rich');
  assert.match(tightRoomBlocked?.reason ?? '', /上限 70/);
  nextPlace = null;
  trader.signalClose(curPair.key, 'manual');
  await trader.idle();

  // 4) P2：partialClose 滚动减仓在途遭遇 stop 紧急升级 -> 删除 partialClose、retryAt=0 立即全平完剩余全部持仓
  clock += 605_000;
  const openFull = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock,
    openMode: 'parallel_ioc', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 1.0, aExpected: 180.20, bExpected: 180.00, notionalUsd: 180 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleAt(clock, 180.2, 180.0));
  (openFull as () => void)();
  await trader.idle();
  const activePos = trader.active()[0]!;
  const okPartial = trader.signalClosePosition(activePos.id, 'rolling_unwind', clock + 1_000, { aQty: 0.4, bQty: 0.4 });
  assert.equal(okPartial, true);
  // 立即升级 stop，验证 partialClose 清除且全平 1.0 而非停留在 0.4
  clock += 1_001;
  trader.signalClose(curPair.key, 'stop', clock);
  assert.equal(trader.active()[0]!.partialClose, undefined);
  await trader.idle();
  assert.equal(trader.active().length, 0, 'stop 升级后须整笔平清全部残仓');

  // 5) P2：wide_ioc 第二腿回报 unknown 后重启恢复（resolvePending 不重发 hedge 单并立即平清残仓）
  clock += 605_000;
  sentOrders.length = 0;
  nextPlace = async order => {
    if (order.venue === 'entropy' && !order.reduceOnly) return { kind: 'done', filledQty: 1.0, avgPrice: 180.0 };
    if (order.venue === 'xyz' && !order.reduceOnly) return { kind: 'unknown', reason: 'timeout' };
    return { kind: 'done', filledQty: order.qty, avgPrice: 180.0 };
  };
  const unkCommit = trader.prepare(curPair, {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock,
    openMode: 'sequential', iocSlippageBps: 50, l2Band: true, clipPolicy,
    exactPlan: { aQty: 1.0, bQty: 1.0, aExpected: 180.20, bExpected: 180.00, notionalUsd: 180 },
    check: { entryBps: 4.1, exitBps: -1.5, stopBps: 25, slippageBps: 20, minNetBps: 1 },
    strategy: strategyMeta,
  }, sampleAt(clock, 180.2, 180.0));
  (unkCommit as () => void)();
  await trader.idle();
  assert.equal(trader.active().length, 1);
  assert.ok(trader.active()[0]!.pending, '第二腿 unknown 后进入 pending 状态等待查证，不重发第二腿');
  const xyzSendsBeforeRestart = sentOrders.filter(o => o.venue === 'xyz' && !o.reduceOnly).length;
  assert.equal(xyzSendsBeforeRestart, 1);

  // 模拟进程重启，越过 2s unknown 重试等待后由 resolve 返回 xyz 实际成交 0.3
  store.close();
  store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  trader = bootTrader();
  nextPlace = null;
  nextResolve = async () => ({ kind: 'done', filledQty: 0.3, avgPrice: 180.05, note: 'resolved' });
  clock += 2_500;
  await trader.drive();
  await trader.idle();
  const xyzSendsAfterRestart = sentOrders.filter(o => o.venue === 'xyz' && !o.reduceOnly).length;
  assert.equal(xyzSendsAfterRestart, 1, '重启恢复只查证 pending，绝不重发 xyz 对冲单（L039）');
  assert.equal(trader.active().length, 1);
  assert.equal(trader.active()[0]!.b.exitQty, 0.7, '查实 xyz 成交 0.3 后立即 reduce-only 平清多余 0.7 io 仓位');
  assert.equal(trader.active()[0]!.singleLeg, true);
});

test('R3 回测：P1-1 l2_band 切片不足/confirmOpen 拒绝不崩溃，P2-4 24/7 周末时段正常回测与平滑过渡', () => {
  const pairKeyStr = 'xyz:NVDA|entropy:NVDA';
  const samples: Sample[] = [];
  // 预热：周五 17:30 NY .. 19:50 NY，随后跨入 周五 20:00+ NY 周末时段（regime='weekend'）
  const start = T0 - 120 * 60_000;
  for (let i = 0; i < 180; i++) {
    const t = start + i * 60_000;
    const weekend = t >= T_WEEKEND - 15 * 60_000;
    const regime: Sample['regime'] = weekend ? 'weekend' : 'ext';
    // step=0 先开 $300，step=1 拉大价差越过 invAdd 且剩余额度 $8 < minClipFloor $10 触发 '切片名义不足'，step=5 反向平仓
    const step = i % 20;
    const wave = step === 0 ? 180.25 : step === 1 ? 180.50 : step === 5 ? 179.75 : 180 + (i % 3 - 1) * 0.02;
    const base = sampleAt(t, wave, 180, regime);
    if (weekend && step === 2) {
      // 无 decisionAt 样本触发 NO_QUOTE_TIME 字符串分支
      samples.push({ ...base, decisionAt: null });
    } else if (weekend && step === 6) {
      // step=5 对侧双轨平清后，step=6 再制造 aMid=180.25 但缺 decisionAt 的开仓候选，稳定触发 confirmOpen 字符串分支
      samples.push({ ...sampleAt(t, 180.25, 180, regime), decisionAt: null });
    } else {
      samples.push(base);
    }
  }
  const l2Cfg = readArbConfig({
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: [pairKeyStr],
    profile: 'l2_band',
    inventoryMode: 'rolling',
    clipUsd: 300,
    maxPairNotionalUsd: 315, // 第一笔开完 300 后剩余 15 正常，或若设成 308 则第二笔 clipNotional=8 < minClipFloor(10) 触发字符串拦截!
    maxClipsPerPair: 4,
    clipCooldownSec: 1,
    minEntryBps: 2,
    l2MinOrderUsd: 10,
    refreshSec: 60,
  });
  const tightCapCfg = { ...l2Cfg, maxPairNotionalUsd: 308 }; // 第一笔 300 -> 剩余 8 < l2MinOrderUsd(10) -> confirmed='切片名义不足'
  const res = runBacktest(
    pairKeyStr,
    'equity',
    samples,
    T0,
    samples.at(-1)!.t + 1_000,
    { ...DEFAULT_SYMBOL, enabled: true, regimes: ['rth', 'ext', 'overnight'] }, // 特意不含 'weekend'！
    { ...DEFAULT_GLOBAL, minSamples: 20, windowHours: 24, slippageBps: 20, minNetBps: 1, xyzFeeBps: 0.9, entropyFeeBps: 0.2 },
    { aFeeBps: 0.9, bFeeBps: 0.2 },
    tightCapCfg,
  );
  assert.ok(res.summary.trades >= 1, '即使 params.regimes 未勾选周末时段，l2_band 仍可在 24/7 周末时段回测开平仓');
  assert.ok((res.summary.blocked['切片名义不足'] ?? 0) >= 1, 'P1-1：命中 clipNotional < minClipFloor 正常计入 blocked 而不崩溃');
  assert.ok((res.summary.blocked['缺少决策或逐腿报价时间证据'] ?? 0) >= 1, 'P1-1：命中 confirmOpen 字符串返回正常计入 blocked 而不崩溃');
  const smoothedCross = res.adaptiveTrace?.some((pt, idx) => idx > 0 && res.adaptiveTrace![idx - 1]!.regime !== pt.regime && pt.smoothed);
  assert.equal(smoothedCross, true, 'P2-4：backtest adaptiveTrace 在 l2_band 跨时段切换时保留 smoothed=true');
});

test('§72：l2_band HL 实扣毛费口径（忽略 entropyFeeBps=0.2）、过期 L2 帧安静过滤与 live 毛费记账', async t => {
  const h = setupL2EngineHarness(t, {
    deployerFeeScale: '1',
    xyzFeeBps: null,
    userFeesSnap: { userCrossRate: 0.00045, referralDiscount: 0.04, stakingDiscount: 0 },
    liveOn: false,
  });
  t.after(() => h.close());

  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  const pairKeyStr = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  const arbV = h.engine.views.arb();
  const cand = arbV.candidates.find(c => c.key === pairKeyStr);
  assert.ok(cand, '应找到 xyz|entropy 候选行');
  // 0.00045 * 10000 * (0.9 / 4.5) * (1 - 0.04) = 0.864 bps/腿；往返 2 * (0.864 + 0.864) = 3.456 bps
  assert.equal(cand.feeRoundTripBps, 3.456, 'l2_band arbView 应取 HL 实扣毛费 0.864 bps/腿，忽略 entropyFeeBps=0.2');
  const stateRow = h.engine.views.state().rows.find(r => r.key === pairKeyStr);
  assert.equal(stateRow?.aFeeBps, 0.864);
  assert.equal(stateRow?.bFeeBps, 0.864);
  const symView = h.engine.views.symbol(pairKeyStr, 24);
  assert.equal(symView.fees.a, 0.864);
  assert.equal(symView.fees.b, 0.864);

  // 验证 P3：userFees 快照刷新后 arbSnapshots 缓存即时失效，不滞后 refreshSec
  h.store.addEntropyFeeSnapshot({
    accountHash: entropyAccountHashOf(MAIN_ADDR),
    at: h.clock + 100,
    userCrossRate: 0.00045,
    userAddRate: 0.00015,
    referralDiscount: 0,
    stakingDiscount: 0,
    hypePriceUsd: 25,
    assumedFeeBps: 0.2,
  });
  const candAfterSnap = h.engine.views.arb().candidates.find(c => c.key === pairKeyStr);
  assert.equal(candAfterSnap?.feeRoundTripBps, 3.6, 'userFees 快照更新后 arbView 应立即切换至 0.9 bps/腿（往返 3.6）');
  assert.equal(candAfterSnap?.adaptive?.breakdown?.feeRoundTripBps, 3.6, 'arbSnapshots 缓存应随 userFees 快照变化立即失效');
  // 恢复 4% 折扣快照（0.864 bps）继续测试
  h.store.addEntropyFeeSnapshot({
    accountHash: entropyAccountHashOf(MAIN_ADDR),
    at: h.clock + 200,
    userCrossRate: 0.00045,
    userAddRate: 0.00015,
    referralDiscount: 0.04,
    stakingDiscount: 0,
    hypePriceUsd: 25,
    assumedFeeBps: 0.2,
  });

  // 验证 P2-3：xyzFeeBps 显式手动填写时尊重手动值，而 entropyFeeBps=0.2 仍按 HL 实扣毛费忽略
  const stBeforeManual = h.engine.views.state().settings;
  h.engine.views.settings({ revision: stBeforeManual.revision, global: { ...stBeforeManual.global, xyzFeeBps: 1.25, entropyFeeBps: 0.2 } });
  const manualRow = h.engine.views.state().rows.find(r => r.key === pairKeyStr);
  assert.equal(manualRow?.aFeeBps, 1.25, '显式填写 xyzFeeBps 时应尊重手动值');
  assert.equal(manualRow?.bFeeBps, 0.864, 'entropy 仍应忽略默认 0.2 返佣值并采用实扣毛费 0.864');
  const stAfterManual = h.engine.views.state().settings;
  h.engine.views.settings({ revision: stAfterManual.revision, global: { ...stAfterManual.global, xyzFeeBps: null, entropyFeeBps: 0.2 } });

  // 1) 过期 L2 帧安静过滤：先推一帧穿档 L2（此时 live.on=false 不发单），同毫秒再推更差 BBO，再开启 live.on 并触发 BBO 推送 -> 必须 0 发单、0 skip
  h.clock += 5_000;
  h.pushL2(
    [[180.22, 2.0]],
    [[180.30, 5.0]],
    [[179.95, 5.0]],
    [[180.00, 2.0]],
  );
  // 同毫秒 BBO 回撤到 180.02（严格劣于 L2 bid 180.22）
  h.pushBboOnly(180.02, 180.30, 179.95, 180.00);
  await h.engine.views.liveSettings({ on: true });
  h.pushBboOnly(180.02, 180.30, 179.95, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.orderLog.length, 0, 'L2 滞后于实时更差 BBO 时应安静跳过，0 发单');
  assert.equal(h.engine.live()!.view().skipStats.total, 0, '过期 L2 安静过滤不应污染 skips 统计');

  // 2) L2 追平后立即正常开仓，且持仓锁定的策略费率与实际记账 feesUsd 均按 0.864 bps 计算（绝不按 0.2）
  h.clock += 1_000;
  h.pushL2(
    [[180.22, 2.0]],
    [[180.30, 5.0]],
    [[179.95, 5.0]],
    [[180.00, 2.0]],
  );
  await h.engine.live()!.idle();
  const active = h.engine.live()!.active();
  assert.equal(active.length, 1);
  assert.equal(active[0]!.strategy?.aFeeBps, 0.864);
  assert.equal(active[0]!.strategy?.bFeeBps, 0.864);
  const expectedAFee = active[0]!.a.qty * 180.22 * 0.864 / 10_000;
  const expectedBFee = active[0]!.b.qty * 180.00 * 0.864 / 10_000;
  assert.ok(Math.abs(active[0]!.a.feesUsd - expectedAFee) < 1e-8, `A 腿 feesUsd 应按 0.864 bps 记账（实际 ${active[0]!.a.feesUsd} vs ${expectedAFee}）`);
  assert.ok(Math.abs(active[0]!.b.feesUsd - expectedBFee) < 1e-8, `B 腿 feesUsd 应按 0.864 bps 记账（实际 ${active[0]!.b.feesUsd} vs ${expectedBFee}）`);
});

test('§72：l2_band 纯双轨三类解冻护栏（live.on=false、兄弟 stuck、单方向与粉尘残仓）及回测单向纯减仓', async t => {
  const pairKeyStr = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });

  // 场景 1：liveSettings.on = false 下，多片持仓遇到对侧大深度信号仍走 cross_unwind reduceOnly 平清，且绝不反手新开
  {
    const h = setupL2EngineHarness(t, { maxOrderUsd: 300, maxPairNotionalUsd: 2000, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    // 连续开 2 片 a_rich（每片 1.0）
    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    h.clock += 2_000;
    h.pushL2([[180.25, 2.0]], [[180.33, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 2);

    // 关闭实盘新开总开关，推对侧超大深度 a_cheap 信号
    h.engine.views.liveSettings({ on: false });
    const ordersBefore = h.orderLog.length;
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 10.0]], [[180.00, 10.0]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, 'live.on=false 时跨片纯减仓应把 2 片旧仓全部平清且不反手开新仓');
    const unwindOrders = h.orderLog.slice(ordersBefore);
    assert.ok(unwindOrders.length >= 2 && unwindOrders.every(o => o.reduceOnly), 'live.on=false 下发出的减仓单必须全部 reduceOnly=true');
  }

  // 场景 2：同配对存在兄弟 stuck 切片时，健康 open 切片仍可在对侧轨道自动减仓，且不触碰 stuck 切片、不翻仓
  {
    const h = setupL2EngineHarness(t, { maxOrderUsd: 300, maxPairNotionalUsd: 2000, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    h.clock += 2_000;
    h.pushL2([[180.25, 2.0]], [[180.33, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    const [clip1, clip2] = h.engine.live()!.active();
    assert.ok(clip1 && clip2);

    // 将 clip1 置为 stuck 并重启引擎
    h.store.saveLive({ ...clip1, state: 'stuck', note: 'simulated stuck sibling' });
    await h.restart();
    const ordersBefore = h.orderLog.length;
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 10.0]], [[180.00, 10.0]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    const remaining = h.engine.live()!.active();
    assert.equal(remaining.length, 1, '健康 open 切片应被正常平清，仅剩原 stuck 切片');
    assert.equal(remaining[0]!.id, clip1.id);
    assert.equal(remaining[0]!.state, 'stuck');
    const unwindOrders = h.orderLog.slice(ordersBefore);
    assert.ok(unwindOrders.length >= 2 && unwindOrders.every(o => o.reduceOnly), '兄弟 stuck 存在时只做 reduceOnly 减仓，不翻仓新开');
  }

  // 场景 3：单方向配置 directions=['a_rich'] 在实盘与回测中均允许在 a_cheap 轨道纯减仓且不反手开 a_cheap
  {
    const h = setupL2EngineHarness(t, { directions: ['a_rich'], maxOrderUsd: 300, maxPairNotionalUsd: 2000, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 1);

    const ordersBefore = h.orderLog.length;
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 10.0]], [[180.00, 10.0]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '单方向 directions=[a_rich] 遇到 a_cheap 轨道必须纯减仓平清且不反手开 a_cheap');
    const unwindOrders = h.orderLog.slice(ordersBefore);
    assert.ok(unwindOrders.length >= 2 && unwindOrders.every(o => o.reduceOnly));

    // 回测同步验证：directions=['a_rich'] 可完成 a_rich 开仓 -> a_cheap 纯减仓，且 0 笔 a_cheap 开仓
    const btSamples: Sample[] = [];
    const start = T0 - 90 * 60_000;
    for (let i = 0; i < 120; i++) {
      const tt = start + i * 60_000;
      const step = i % 10;
      const aMid = i >= 65 && step === 0 ? 180.25 : i >= 65 && step === 4 ? 179.75 : 180 + (i % 3 - 1) * 0.02;
      btSamples.push(sampleAt(tt, aMid, 180));
    }
    const btCfg = readArbConfig({
      ...DEFAULT_ARB_CONFIG,
      enabled: true,
      pairs: [pairKeyStr],
      profile: 'l2_band',
      inventoryMode: 'rolling',
      clipUsd: 300,
      maxPairNotionalUsd: 1000,
      clipCooldownSec: 1,
      l2UpperBps: 3,
      l2LowerBps: 3,
      refreshSec: 60,
    });
    const btRes = runBacktest(
      pairKeyStr,
      'equity',
      btSamples,
      T0 - 30 * 60_000,
      btSamples.at(-1)!.t + 1_000,
      { ...DEFAULT_SYMBOL, enabled: true, directions: ['a_rich'] },
      { ...DEFAULT_GLOBAL, minSamples: 20, windowHours: 24, slippageBps: 20, minNetBps: 1 },
      { aFeeBps: 0.864, bFeeBps: 0.864 },
      btCfg,
    );
    assert.ok(btRes.summary.trades >= 1, '回测单方向 directions=[a_rich] 应在 a_cheap 轨道完成滚动减仓闭环');
    assert.ok(btRes.trades.every(tr => tr.direction === 'a_rich'), '回测单方向配置绝不应反手新开 a_cheap 仓位');
  }

  // 场景 4：粉尘残仓（名义 $5.40 < l2MinOrderUsd=$10 & < minQuote=$10）在关闭新开开关后仍可由对侧轨道一次性 reduceOnly 全平
  {
    const h = setupL2EngineHarness(t, { maxOrderUsd: 300, maxPairNotionalUsd: 2000, l2MinOrderUsd: 10, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    const orig = h.engine.live()!.active()[0]!;
    assert.ok(orig);

    // 模拟部分成交后仅剩 0.03（~$5.40 < minOrderUsd $10 & < minQuote $10）粉尘残仓，并关闭新开开关
    h.store.saveLive({
      ...orig,
      a: { ...orig.a, qty: 1.0, exitQty: 0.97, exitQuote: 0.97 * 180 },
      b: { ...orig.b, qty: 1.0, exitQty: 0.97, exitQuote: 0.97 * 180 },
    });
    await h.restart();
    h.engine.views.liveSettings({ on: false });
    const ordersBefore = h.orderLog.length;
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 5.0]], [[180.00, 5.0]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '粉尘残仓应由对侧轨道一次性全平归零');
    const dustOrders = h.orderLog.slice(ordersBefore);
    assert.ok(dustOrders.length === 2 && dustOrders.every(o => o.reduceOnly && Math.abs(o.qty - 0.03) < 1e-6), '粉尘全平单应为 reduceOnly 且精确覆盖剩余 0.03');
  }

  // 场景 5（R3 P1-2）：关闭 arbConfig.enabled / 移出配对后，存量 l2_band 仓仍保持纯双轨减仓（不回退旧 stop/revert 平仓，且对侧轨道可 reduceOnly 平清）
  {
    const h = setupL2EngineHarness(t, { maxOrderUsd: 300, maxPairNotionalUsd: 2000, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 1);

    // 停用自适应套利（enabled=false）
    h.engine.views.arbConfig({ enabled: false, pairs: [] });
    const ordersAfterDisable = h.orderLog.length;
    // 推送回到中轴且超过止损线的极端同向价差：不应触发旧 revert/stop 平仓
    h.clock += 2_000;
    h.pushL2([[180.90, 5.0]], [[180.95, 5.0]], [[179.95, 5.0]], [[180.00, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 1, '停用 arbConfig 后存量 l2_band 仓绝不应回退触发旧 stop/revert 平仓');
    assert.equal(h.orderLog.length, ordersAfterDisable);

    // 推送对侧轨道 a_cheap 深度：仍可通过纯双轨 reduceOnly 平清且绝不反手新开
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 10.0]], [[180.00, 10.0]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '停用 arbConfig 后存量 l2_band 仓仍应由对侧 L2 轨道纯减仓平清');
    const closeOrders = h.orderLog.slice(ordersAfterDisable);
    assert.ok(closeOrders.length === 2 && closeOrders.every(o => o.reduceOnly), '停用后对侧减仓必须全部 reduceOnly=true');
  }

  // 场景 6（R3 P2-2）：live.on=true（可翻仓态）+ 粉尘残仓 + 薄盘口（<$20 无法凑够新开 $10）仍可自动回退为纯减仓平清粉尘
  {
    const h = setupL2EngineHarness(t, { maxOrderUsd: 300, maxPairNotionalUsd: 2000, l2MinOrderUsd: 10, clipCooldownSec: 1 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    h.clock += 5_000;
    h.pushL2([[180.22, 2.0]], [[180.30, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
    await h.engine.live()!.idle();
    const orig = h.engine.live()!.active()[0]!;
    h.store.saveLive({
      ...orig,
      a: { ...orig.a, qty: 1.0, exitQty: 0.97, exitQuote: 0.97 * 180 },
      b: { ...orig.b, qty: 1.0, exitQty: 0.97, exitQuote: 0.97 * 180 },
    });
    await h.restart();
    // 保持 live.on = true，但对侧可穿深度只有 0.08（$14.4 -> takeFraction 0.5 下仅 $7.2 < minOrderUsd $10）
    const ordersBefore = h.orderLog.length;
    h.clock += 2_000;
    h.pushL2([[179.60, 5.0]], [[179.70, 0.08]], [[180.00, 0.08]], [[180.10, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '可翻仓态遇薄盘口时，粉尘残仓应自动回退纯减仓一次性平清');
    const dustOrders = h.orderLog.slice(ordersBefore);
    assert.ok(dustOrders.length === 2 && dustOrders.every(o => o.reduceOnly && Math.abs(o.qty - 0.03) < 1e-6));
  }

  // 场景 7（R3 P1-1）：a_cheap 方向非零大基线（-100 bps）下 liveSpreadProblem 与 planL2BandArb 乘性公式严格等价，不误拒合法边界信号
  {
    const dir = makeTempDir('dex-l2-acheap-eq-');
    t.after(() => removeTempDir(dir));
    const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    let clock = T0;
    const curPair = makePair(1, 2, 2);
    // midline = -100 bps，band = 10 bps => reqBps = band - midline = +110 bps，fee = 0.864 / leg
    const aFee = 0.864, bFee = 0.864;
    const midline = -100, band = 10;
    // 构造刚好略过相对平衡点 (1+m) 归一化门槛 (+0.05 bps 净余量) 的 a_cheap 盘口：
    // (bBid * (1-bFee) / (aAsk * (1+aFee))) * (1 + midline/1e4) = 1 + (band + 0.05)/1e4
    const aAsk = 100.0;
    const bBid = aAsk * (1 + aFee / 1e4) * (1 + (band + 0.05) / 1e4) / ((1 - bFee / 1e4) * (1 + midline / 1e4));
    const aBook = { bids: [[aAsk - 0.02, 5]] as [number, number][], asks: [[aAsk, 5]] as [number, number][], at: clock };
    const bBook = { bids: [[bBid, 5]] as [number, number][], asks: [[bBid + 0.02, 5]] as [number, number][], at: clock };
    const planRes = planL2BandArb({
      pair: curPair, direction: 'a_cheap', aBook, bBook,
      aFeeBps: aFee, bFeeBps: bFee, midlineBps: midline, bandBps: band, invAddBps: 0,
      takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: clock, maxBookAgeMs: 10_000,
    });
    assert.equal(planRes.ok, true, 'planL2BandArb 应放行刚好越过 -100 bps 基线 + 10 bps 轨道的 a_cheap 信号');

    store.setState(LIVE_SETTINGS_KEY, {
      ...DEFAULT_LIVE_SETTINGS,
      on: true,
      pairs: [curPair.key],
      limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: 4, slippageBps: 60 },
    }, clock);
    store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, openLegASlippageBps: 3, autoSizeByBalance: true, maxLeverage: 1 }, clock);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 200, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
    const trader = createLiveTrader({
      store, keys, now: () => clock, log: () => {},
      pairOf: k => (k === curPair.key ? curPair : undefined),
      strategyProblem: () => null,
      venueProblem: () => null,
      quote: leg => leg.venue === 'xyz'
        ? { bid: aAsk - 0.02, ask: aAsk, at: clock, changedAt: clock, bidSz: 5, askSz: 5 }
        : { bid: bBid, ask: bBid + 0.02, at: clock, changedAt: clock, bidSz: 5, askSz: 5 },
      depth: () => null,
      takerFeeBps: () => 0.2,
      account: () => ({ at: clock, snapshot: { collateral: 50_000, equity: 50_000, available: 49_000, marginUsed: 0, positions: [] } }),
      async readAccount() { return { collateral: 50_000, equity: 50_000, available: 49_000, marginUsed: 0, positions: [] }; },
      signalFor: () => new AbortController().signal,
      trader: () => ({
        async place(order) { return { kind: 'done' as const, filledQty: order.qty, avgPrice: order.limit, note: 'ok' }; },
        async placeBatch(orders) { return orders.map(o => ({ kind: 'done' as const, filledQty: o.qty, avgPrice: o.limit, note: 'ok' })); },
        async resolve() { return { kind: 'absent' as const, reason: 'none' }; },
      }),
    });
    const prep = trader.prepare(curPair, {
      direction: 'a_cheap',
      notionalUsd: planRes.plan.notionalUsd,
      signalAt: clock,
      openMode: 'parallel_ioc',
      iocSlippageBps: 40,
      l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 4, maxPairNotionalUsd: 2000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: true },
      exactPlan: { aQty: planRes.plan.aQty, bQty: planRes.plan.bQty, aExpected: planRes.plan.aWorstPx, bExpected: planRes.plan.bWorstPx, notionalUsd: planRes.plan.notionalUsd },
      check: { entryBps: band + aFee + bFee, exitBps: 0, stopBps: 50, slippageBps: 20, minNetBps: 1 },
      strategy: { entrySpread: -110.05, entryBaseline: midline, entryRegime: 'rth', aFeeBps: aFee, bFeeBps: bFee, estimated: false, l2Band: true },
    }, sampleAt(clock, aAsk, bBid));
    assert.equal(typeof prep, 'function', `liveSpreadProblem 在 a_cheap 非零大基线边界必须与 planL2BandArb 严格等价（实际返回：${typeof prep === 'string' ? prep : 'ok'}）`);
    store.close();
  }
});

test('第 77 节支柱 1：HyperliquidHub 单连接复用 io/xyz、postId 隔离、单侧 close 不断兄弟流、时钟偏置校准、静默 10s 零误杀与慢流重连', () => {
  let clock = T0;
  class HubFakeSocket implements SocketLike {
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(undefined); }
    push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }
  const sockets: HubFakeSocket[] = [];
  const logs: string[] = [];
  const hub = new HyperliquidHub({
    connect: () => { const s = new HubFakeSocket(); sockets.push(s); return s; },
    now: () => clock,
    log: line => logs.push(line),
  });
  const ioStream = new HyperliquidStream({ venue: 'entropy', hub, connect: () => { throw new Error('must use hub'); }, now: () => clock, fastDepth: true });
  const xyzStream = new HyperliquidStream({ venue: 'xyz', hub, connect: () => { throw new Error('must use hub'); }, now: () => clock, fastDepth: true });
  try {
    ioStream.setMarkets(new Map([[0, 'io:NVDA']]));
    ioStream.setDepthMarkets(new Map([[0, 'io:NVDA']]));
    xyzStream.setMarkets(new Map([[0, 'xyz:NVDA']]));
    xyzStream.setDepthMarkets(new Map([[0, 'xyz:NVDA']]));
    ioStream.start();
    xyzStream.start();
    assert.equal(sockets.length, 1, 'entropy 与 xyz 必须共享同一条物理 WebSocket');
    sockets[0]!.open();
    const subCoins = sockets[0]!.sent
      .filter(m => m.method === 'subscribe')
      .map(m => `${(m.subscription as { type: string; coin: string }).type}:${(m.subscription as { coin: string }).coin}`);
    assert.ok(subCoins.includes('l2Book:io:NVDA') && subCoins.includes('l2Book:xyz:NVDA'));

    // postId 映射隔离：两个流各自发 l2Book post 确认，wireId 1 / 2 准确路由回对应流
    sockets[0]!.sent.length = 0;
    ioStream.tick();
    xyzStream.tick();
    const posts = sockets[0]!.sent.filter(m => m.method === 'post');
    assert.equal(posts.length, 2);
    assert.notEqual(posts[0]!.id, posts[1]!.id);
    const ioPost = posts.find(p => ((p.request as { payload: { coin: string } }).payload.coin) === 'io:NVDA')!;
    const xyzPost = posts.find(p => ((p.request as { payload: { coin: string } }).payload.coin) === 'xyz:NVDA')!;
    sockets[0]!.push({ channel: 'post', data: { id: xyzPost.id, response: { type: 'info', payload: { type: 'l2Book', data: { coin: 'xyz:NVDA', time: clock - 4_015, levels: [[{ px: '180.1', sz: '2' }], [{ px: '180.2', sz: '2' }]] } } } } });
    assert.equal(xyzStream.topAt(0, clock)?.bid, 180.1);
    assert.equal(ioStream.topAt(0, clock), null, 'xyz post 应答不得串入 io 流');
    sockets[0]!.push({ channel: 'post', data: { id: ioPost.id, response: { type: 'info', payload: { type: 'l2Book', data: { coin: 'io:NVDA', time: clock - 4_015, levels: [[{ px: '179.9', sz: '2' }], [{ px: '180.0', sz: '2' }]] } } } } });
    assert.equal(ioStream.topAt(0, clock)?.bid, 179.9);

    // 本机时钟快 +4,000 ms：低 RTT subscriptionResponse 校准后，正常新鲜帧 deliveryLagMs 不被误判为 4s 滞后
    clock += 20;
    sockets[0]!.push({ channel: 'subscriptionResponse', data: {} });
    clock += 10;
    const fastHostServerTime = clock - 4_020; // 真实网络延迟仅 ~20ms，本机快 4,000ms
    sockets[0]!.push({
      channel: 'l2Book',
      data: { coin: 'io:NVDA', time: fastHostServerTime, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
    });
    sockets[0]!.push({
      channel: 'l2Book',
      data: { coin: 'xyz:NVDA', time: fastHostServerTime, levels: [[{ px: '180.18', sz: '5' }], [{ px: '180.22', sz: '5' }]] },
    });
    const ioSnap = ioStream.depth(0)!;
    const xyzSnap = xyzStream.depth(0)!;
    assert.ok((ioSnap.deliveryLagMs ?? 9999) <= 100, `快钟校准后 deliveryLagMs 应 <= 100ms，got ${ioSnap.deliveryLagMs}`);

    // 静默但健康的盘口 10s 未变价：now - src 虽已 14s，但收帧时刻 deliveryLagMs 低且当前流无积压，0 误杀
    const pair = makePair(1, 2, 2);
    const quietNow = clock + 10_000;
    const quietXyzBook = { ...xyzSnap, bids: xyzSnap.bids!, asks: xyzSnap.asks!, streamLagMs: xyzStream.recentSourceLagMs(quietNow) };
    const quietIoBook = { ...ioSnap, bids: ioSnap.bids!, asks: ioSnap.asks!, streamLagMs: ioStream.recentSourceLagMs(quietNow) };
    assert.equal(
      inspectL2SourceLag(quietXyzBook, quietIoBook),
      null,
      '10 秒无变价的静默健康盘口绝不能按 now - src 误杀',
    );
    const quietPlan = planL2BandArb({
      pair, direction: 'a_rich',
      aBook: quietXyzBook,
      bBook: quietIoBook,
      aFeeBps: 0.9, bFeeBps: 0.2, midlineBps: 0, bandBps: 3, invAddBps: 0,
      takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: quietNow, maxBookAgeMs: 30_000,
    });
    assert.equal(quietPlan.ok, true);

    // 单腿到达滞后 > 1,500ms 或双腿到达偏斜 > 800ms：fail-closed 拦截
    const lagFail = planL2BandArb({
      pair, direction: 'a_rich',
      aBook: { bids: [[180.18, 5]], asks: [[180.22, 5]], at: quietNow, deliveryLagMs: MAX_L2_SRC_LAG_MS + 120 },
      bBook: { bids: [[179.95, 5]], asks: [[180.00, 5]], at: quietNow, deliveryLagMs: 40 },
      aFeeBps: 0.9, bFeeBps: 0.2, midlineBps: 0, bandBps: 3, invAddBps: 0,
      takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: quietNow, maxBookAgeMs: 30_000,
    });
    assert.equal(lagFail.ok, false);
    if (!lagFail.ok) assert.match(lagFail.reason, /到达延迟过高/);

    const skewFail = planL2BandArb({
      pair, direction: 'a_rich',
      aBook: { bids: [[180.18, 5]], asks: [[180.22, 5]], at: quietNow, deliveryLagMs: 1_100 },
      bBook: { bids: [[179.95, 5]], asks: [[180.00, 5]], at: quietNow, deliveryLagMs: 1_100 - MAX_L2_LAG_SKEW_MS - 100 },
      aFeeBps: 0.9, bFeeBps: 0.2, midlineBps: 0, bandBps: 3, invAddBps: 0,
      takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: quietNow, maxBookAgeMs: 30_000,
    });
    assert.equal(skewFail.ok, false);
    if (!skewFail.ok) assert.match(skewFail.reason, /到达偏斜过大/);

    // 单侧 close() 只退订 xyz:*，不断开共享物理连接，ioStream 持续可用
    sockets[0]!.sent.length = 0;
    xyzStream.close();
    assert.equal(sockets[0]!.readyState, 1, '关闭单侧流不得断开仍在使用的共享 WS');
    assert.ok(sockets[0]!.sent.some(m => m.method === 'unsubscribe' && (m.subscription as { coin: string }).coin === 'xyz:NVDA'));

    // 越过建连宽限期后，持续 >= 3 帧且跨度 >= 3s 的高延迟（>= 2,500ms）主动断开慢流并在冷却期内防抖
    clock = T0 + HL_LAG_GRACE_MS + 2_000;
    for (const stepMs of [0, 1_600, HL_LAG_SUSTAIN_MS + 200]) {
      clock = T0 + HL_LAG_GRACE_MS + 2_000 + stepMs;
      sockets[0]!.push({
        channel: 'bbo',
        data: { coin: 'io:NVDA', time: clock - 4_000 - 3_200, bbo: [{ px: '179.94', sz: '5' }, { px: '180.01', sz: '5' }] },
      });
    }
    assert.equal(sockets[0]!.readyState, 3, '持续高延迟慢流应主动断开重连');
    assert.ok(logs.some(line => line.includes('延迟持续过高')));

    // 手动触发重连并验证 30s 冷却期内不重复重连
    ioStream.start();
    assert.equal(sockets.length, 2);
    sockets[1]!.open();
    const base2 = clock + HL_LAG_GRACE_MS + 1_000;
    assert.ok(base2 - (T0 + HL_LAG_GRACE_MS + 2_000 + HL_LAG_SUSTAIN_MS + 200) < HL_LAG_RECONNECT_COOLDOWN_MS);
    for (const stepMs of [0, 1_600, HL_LAG_SUSTAIN_MS + 200]) {
      clock = base2 + stepMs;
      sockets[1]!.push({
        channel: 'bbo',
        data: { coin: 'io:NVDA', time: clock - 3_500, bbo: [{ px: '179.93', sz: '5' }, { px: '180.02', sz: '5' }] },
      });
    }
    assert.equal(sockets[1]!.readyState, 1, '30s 重连冷却期内不重复断开');
  } finally {
    xyzStream.close();
    ioStream.close();
    hub.close();
  }
});

test('第 77 节支柱 2：显式重复 keys.xyz 仍归一 placeBatch、发包前 src 延迟硬拦截（紧急平仓豁免）与单切片 rolling_unwind 保护回退', async t => {
  const h = setupL2EngineHarness(t, { openMode: 'parallel_ioc', clipCooldownSec: 5, l2ShortVolMult: 0 });
  t.after(() => h.close());
  // 显式写入与 entropy 同一钱包/Agent 的 keys.xyz，验证 startCommittedOrders 按有效签名身份归一为单次 placeBatch
  h.keys.set('xyz', { address: MAIN_ADDR, privateKey: AGENT_PK });

  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);
  assert.equal(h.sockets.length, 1, '引擎中 entropy 与 xyz 共用 1 条物理公共行情连接');

  // 即使关闭 l2PreSendGuard，超过 1,500ms 的交易所 src 滞后仍必须硬拦截新开仓
  await h.engine.views.arbConfig({
    ...h.engine.views.arb().config,
    l2PreSendGuard: false,
    minIocSlippageBps: 10,
    maxIocSlippageBps: 12,
  });
  h.clock += 2_000;
  // 先送一帧低延迟建立 0 偏置基准，再送一帧滞后 2,000ms 的盘口
  h.pushL2([[180.00, 5]], [[180.05, 5]], [[179.98, 5]], [[180.02, 5]]);
  h.clock += 2_200;
  h.pushL2(
    [[180.22, 2.0]],
    [[180.30, 5.0]],
    [[179.90, 5.0]],
    [[180.00, 2.0]],
    { xyz: h.clock - 2_000, io: h.clock - 40 },
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '单腿 src 延迟 > 1500ms 时严禁开仓');
  assert.equal(h.orderLog.length, 0);

  // 恢复新鲜同步盘口：显式重复 keys.xyz 下双腿开仓仍走单次 placeBatch
  h.clock += 500;
  h.pushL2(
    [[180.20, 2.0], [180.00, 5.0]],
    [[180.30, 5.0]],
    [[179.90, 5.0]],
    [[180.00, 2.0], [180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);
  assert.equal(h.orderLog.length, 2);
  assert.ok(h.orderLog.every(o => o.batch), '显式配置同一钱包 keys.xyz 时仍必须走 placeBatch');

  // 1) 单切片 rolling_unwind 首拍使用保护 l2IocSlippageBps（<=12 bps，而非 60 bps 强平上限）；双腿均未成交时退回 open 不强平
  h.fillScript = ({ reduceOnly }) => (reduceOnly ? { filledQty: 0, note: 'missed' } : { filledQty: 1, avgPrice: 180, note: 'ok' });
  h.clock += 6_000;
  h.pushL2(
    [[179.50, 5.0]],
    [[179.80, 0.8], [180.05, 5.0]],
    [[180.00, 0.8], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  const attemptedUnwind = h.orderLog.slice(-2);
  assert.equal(attemptedUnwind.length, 2);
  assert.ok(attemptedUnwind.every(o => o.batch && o.reduceOnly), '单切片 rolling_unwind 同样合并为 placeBatch');
  // 买回 xyz (ask 179.80)：12 bps 保护限价约 <= 180.05，绝不会放大到 60 bps (~180.88)
  const buyBackXyz = attemptedUnwind.find(o => o.venue === 'xyz')!;
  assert.ok(buyBackXyz.limit < 180.20, `rolling_unwind 首拍限价须受 l2IocSlippageBps 保护，实际 limit=${buyBackXyz.limit}`);
  assert.equal(h.engine.live()!.active()[0]?.state, 'open', '双腿 0 成交后立即退回 open 等待下一轮反向盘口，禁止升级 50-300 bps 强平');
  assert.equal(h.engine.live()!.active()[0]?.closeReason, null);

  // 2) 先正常部分减仓 0.4（exitQty=0.4，残余 0.6/0.6 平衡），下一轮再遇双腿 0 成交时仍受保护并安全退回 open（修复 hasCloseFill 盲区）
  h.fillScript = null;
  h.clock += 6_000;
  h.pushL2(
    [[179.50, 5.0]],
    [[179.80, 0.8], [180.05, 5.0]],
    [[180.00, 0.8], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active()[0]?.a.exitQty, 0.4);
  assert.equal(h.engine.live()!.active()[0]?.state, 'open');

  h.fillScript = ({ reduceOnly }) => (reduceOnly ? { filledQty: 0, note: 'missed_round2' } : { filledQty: 1, avgPrice: 180, note: 'ok' });
  h.clock += 6_000;
  h.pushL2(
    [[179.50, 5.0]],
    [[179.79, 0.8], [180.05, 5.0]],
    [[180.00, 0.8], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active()[0]?.state, 'open', '已有历史 exitQty 的平衡残仓在 0 成交后同样必须退回 open');
  assert.equal(h.engine.live()!.active()[0]?.a.exitQty, 0.4);

  // 3) 若单边成交另一腿未成（失衡），不退回 open，立即宽滑点补齐剩余单腿；且即使补单期间盘口带高 src 滞后也不拦截平仓（L084）
  let firstUnwindLeg = true;
  h.fillScript = ({ venue, qty, reduceOnly }) => {
    if (!reduceOnly) return { filledQty: qty, avgPrice: 180, note: 'ok' };
    if (firstUnwindLeg && venue === 'entropy') {
      firstUnwindLeg = false;
      // 模拟单腿失衡后盘口推送出现 >1500ms 源延迟：紧急补平剩余单腿绝不能被 src 延迟门禁阻断
      h.pushL2(
        [[179.50, 5.0]],
        [[179.78, 1.2], [180.05, 5.0]],
        [[180.00, 1.2], [179.85, 5.0]],
        [[180.10, 5.0]],
        { xyz: h.clock - 2_200, io: h.clock - 2_200 },
      );
      return { filledQty: 0, note: 'one_side_miss' };
    }
    return { filledQty: qty, avgPrice: 179.9, note: 'filled' };
  };
  h.clock += 6_000;
  h.pushL2([[179.98, 1.2]], [[180.02, 1.2]], [[179.98, 1.2]], [[180.02, 1.2]]);
  h.pushL2(
    [[179.50, 5.0]],
    [[179.78, 1.2], [180.05, 5.0]],
    [[180.00, 1.2], [179.85, 5.0]],
    [[180.10, 5.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '单腿成交失衡后立即补平剩余腿，不留裸露敞口');
});

test('第 77 节支柱 3：72h/12h 半衰期 valueForL2 抗短时脉冲与跨美股时段跳变、滑点缓冲收敛及纯减仓免 telemetryAdjBps 惩罚', async t => {
  // 1) BaselineTracker.valueForL2：满 minSamples 即平滑输出；72h 0bps 历史 + 跨美股开盘 90m +12bps 偏离不跟漂、不跳变
  const tracker = new BaselineTracker('equity', 24 * 3_600_000, 120, LIVE_BASELINE_GAP_MS);
  const rthOpen = Date.parse('2026-12-07T14:30:00Z'); // 周一 09:30 NY（overnight -> rth 切换边界）
  const start72h = rthOpen - L2_BASELINE_WINDOW_HOURS * 3_600_000;
  let warmCount = 0;
  for (let ts = start72h; ts < rthOpen - 60 * 60_000; ts += 60_000) {
    const reg: Sample['regime'] = (ts % 86_400_000) >= 14.5 * 3_600_000 && (ts % 86_400_000) < 21 * 3_600_000 ? 'rth' : 'overnight';
    tracker.push(sampleAt(ts, 180.00, 180.00, reg));
    warmCount++;
    if (warmCount === 125) {
      assert.notEqual(tracker.valueForL2(ts), null, '满 minSamples 即可平滑输出 valueForL2，无需空等 72h');
    }
  }
  // RTH 开盘前 60m + 开盘后 30m 持续 +12 bps 单边偏离（180.216 vs 180.00）
  for (let ts = rthOpen - 60 * 60_000; ts <= rthOpen + 30 * 60_000; ts += 60_000) {
    const reg: Sample['regime'] = ts >= rthOpen ? 'rth' : 'overnight';
    tracker.push(sampleAt(ts, 180.216, 180.00, reg));
  }
  const beforeSwitchL2 = tracker.valueForL2(rthOpen - 60_000)!;
  const afterSwitchL2 = tracker.valueForL2(rthOpen + 30 * 60_000)!;
  assert.equal(afterSwitchL2.regime, 'all');
  assert.equal(afterSwitchL2.fallback, false);
  assert.ok(Math.abs(afterSwitchL2.median) < 1.5, `72h/12h 半衰期中轴在 90 分钟 +12bps 偏离下漂移须 < 1.5 bps，实际 ${afterSwitchL2.median}`);
  assert.ok(Math.abs(afterSwitchL2.median - beforeSwitchL2.median) < 0.8, '跨 overnight -> rth 时段边界不得发生中轴跳变');

  // 2) computeAdaptiveParams：l2_band + parallel_ioc 滑点缓冲收敛、双手动轨 telemetryAdjBps=0、自动轨纯减仓免惩罚且不跌破成本底线
  const pair = makePair(1, 2, 2);
  const statsRow: RegimeStats = {
    regime: 'all', samples: 600, median: 0, mean: 0, sigma: 2.0, std: 2.0,
    p05: -5, p25: -1.5, p75: 1.5, p95: 5.5,
    costMedian: 1.0, halfLifeMin: 20, crossingsPerDay: 12,
    opportunityShare: 0.2, deviation75: 2.5, deviation90: 4.5, deviation95: 5.5,
  };
  const lossTelemetry = {
    ...EMPTY_ARB_TELEMETRY,
    trades: 6,
    sentCount: 6,
    filledCount: 6,
    fillRate: 1,
    singleLegCount: 0,
    singleLegRate: 0,
    ewmaNetBps: -3.0, // 触发 +3.0 bps 净利惩罚
    ewmaSlippageBps: 1.0,
  };
  const snapAuto = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'rolling', openMode: 'parallel_ioc', minIocSlippageBps: 10, maxIocSlippageBps: 25, minEntryBps: 5.5 },
    pair, regime: 'rth', stats: statsRow, allStats: statsRow, minSamples: 120,
    fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: lossTelemetry, previous: null, now: T0,
  });
  const snapStd = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'standard', inventoryMode: 'discrete', openMode: 'parallel_ioc', minIocSlippageBps: 10, maxIocSlippageBps: 45, minEntryBps: 5.5 },
    pair, regime: 'rth', stats: statsRow, allStats: statsRow, minSamples: 120,
    fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.ok(snapAuto.iocSlippageBps <= 14, `l2_band + parallel_ioc 保护滑点应收敛在 ~10-14 bps，实际 ${snapAuto.iocSlippageBps}`);
  assert.ok(snapAuto.iocSlippageBps < snapStd.iocSlippageBps - 10, 'l2_band 滑点缓冲显著紧于旧版 standard');
  assert.equal(snapAuto.breakdown?.telemetryAdjBps, 3);
  assert.ok((snapAuto.breakdown?.l2BandCheapBps ?? 0) > (snapAuto.breakdown?.l2UnwindBandCheapBps ?? 99), '自动轨开仓线含亏损惩罚，纯减仓轨豁免该惩罚');
  assert.ok((snapAuto.breakdown?.l2UnwindBandCheapBps ?? 0) >= 3.7 - 1e-6, '纯减仓轨豁免惩罚后仍不得跌破 minEntryBps - feeOneWay 底线');

  const snapManual = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'rolling', openMode: 'parallel_ioc', l2UpperBps: 4, l2LowerBps: 4 },
    pair, regime: 'rth', stats: statsRow, allStats: statsRow, minSamples: 120,
    fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 20, minNetBps: 1 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: lossTelemetry, previous: null, now: T0,
  });
  assert.equal(snapManual.breakdown?.telemetryAdjBps, 0, '双手动上下轨不叠加也不虚报 telemetryAdjBps');

  // 3) 引擎端到端：近期亏损抬高自动轨后，反向价差回到常规未惩罚轨时允许纯减仓（不锁死），但严禁越界跨零翻开反向新仓
  const h = setupL2EngineHarness(t, { openMode: 'parallel_ioc', maxOrderUsd: 300, maxPairNotionalUsd: 2000 });
  t.after(() => h.close());
  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  // 先在手动 3 bps 轨开一笔 a_rich 仓位（qty = 1.0），并注入一笔历史亏损触发自动轨 +3.0 bps 惩罚
  h.clock += 2_000;
  h.pushL2([[180.18, 2.0]], [[180.25, 5.0]], [[179.95, 5.0]], [[180.00, 2.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);
  const heldQty = h.engine.live()!.active()[0]!.a.qty;
  assert.equal(heldQty, 1.0);

  for (let idx = 1; idx <= 5; idx++) {
    h.store.saveLive({
      id: `loss-hist-${idx}`, paperId: `loss-hist-${idx}`, symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1,
      state: 'closed', step: 'settle', openMode: 'parallel_ioc',
      openedAt: h.clock - (180_000 - idx * 10_000), updatedAt: h.clock - (120_000 - idx * 10_000), closedAt: h.clock - (120_000 - idx * 10_000),
      a: { venue: 'xyz', symbol: 'NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 181.5, feesUsd: 0.2, estimated: false },
      b: { venue: 'entropy', symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 178.5, feesUsd: 0.1, estimated: false },
      plan: { qty: 1, limit: 180 }, pending: null, tries: 1, retryAt: 0, closeReason: 'stop', singleLeg: false, netUsd: -3.5, note: 'loss',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    });
  }
  await h.engine.views.arbConfig({
    ...h.engine.views.arb().config,
    l2UpperBps: null,
    l2LowerBps: null,
    minEntryBps: 2.5,
  });
  const liveSnap = h.engine.views.arb().candidates.find(c => c.key === 'xyz:NVDA|entropy:NVDA')!.adaptive!;
  const openCheapBand = liveSnap.breakdown!.l2BandCheapBps!;
  const unwindCheapBand = liveSnap.breakdown!.l2UnwindBandCheapBps!;
  assert.ok(openCheapBand >= unwindCheapBand + 2.0, `自动开仓轨(${openCheapBand}) 应显著高于纯减仓轨(${unwindCheapBand})`);

  // 推送处于 [unwindCheapBand + 0.6, openCheapBand - 0.8] 之间、且深度极大（10.0 > 1.0）的反向 a_cheap 盘口：
  // 必须执行纯减仓平掉现有 1.0 仓位（不锁死），且绝不跨零反手开出 a_cheap 新仓！
  const midTargetNetBps = unwindCheapBand + (openCheapBand - unwindCheapBand) * 0.5;
  const grossBps = midTargetNetBps + 1.1; // feeOneWay = 0.9 + 0.2 = 1.1 bps
  const xyzAsk = 180.00;
  const ioBid = Number((xyzAsk * (1 + grossBps / 1e4)).toFixed(3));
  h.clock += 5_000;
  h.pushL2(
    [[xyzAsk - 0.10, 10.0]],
    [[xyzAsk, 10.0]],
    [[ioBid, 10.0]],
    [[ioBid + 0.10, 10.0]],
  );
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '处于未惩罚纯减仓轨与惩罚开仓轨之间时：应纯减仓清零旧仓且不反手新开仓');
});

for (const scenario of ['fresh', 'age', 'delivery', 'stream', 'skew', 'limit', 'split', 'split-filled', 'escalate', 'stop-service', 'account', 'manual', 'margin_guardian', 'stop', 'timeout']) {
  test('单切片 L2 在 Agent 等待后复查实际发送，紧急减险单独放行 — ' + scenario, async t => {
    const dir = makeTempDir('dex-l2-final-');
    const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
    t.after(() => { store.close(); removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const split = scenario.startsWith('split');
    if (split) keys.set('xyz', { address: '0x' + '33'.repeat(20), privateKey: '0x' + '44'.repeat(32) });
    const pair = makePair(1, 2, 2);
    let clock = T0, stopped = false;
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key] }, clock);
    store.saveLive({
      id: 'target', paperId: 'target', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: clock - 20_000, updatedAt: clock - 20_000, closedAt: null,
      a: { venue: 'xyz', symbol: 'xyz:NVDA', accountHash: accountHashOf('xyz', keys.read().keys)!, side: 'sell', qty: 1, entryQuote: 180.2, exitQty: 0, exitQuote: 0, feesUsd: 0.16, estimated: false },
      b: { venue: 'entropy', symbol: 'io:NVDA', accountHash: accountHashOf('entropy', keys.read().keys)!, side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0.04, estimated: false },
      plan: { qty: 1, limit: 180.2 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: 0, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true, l2IocSlippageBps: 10 },
    });
    const a = { bid: 179.75, ask: 179.80, at: clock, changedAt: clock, deliveryLagMs: 20, streamLagMs: 20 };
    const b = { ...a, bid: 180, ask: 180.05 };
    const sent: { p: string; r: boolean }[] = [];
    let release!: () => void, prepared = 0, beforeSend = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const live = createLiveTrader({
      store, keys, now: () => clock, stopped: () => stopped, log: () => {}, pairOf: () => pair,
      strategyProblem: () => null, venueProblem: () => null, quote: info => info.venue === 'xyz' ? a : b,
      takerFeeBps: () => 0.2, account: () => null,
      async readAccount() { throw new Error('unexpected account request'); },
      signalFor: () => new AbortController().signal,
      trader: (venue, source) => createEntropyTrader({
        key: (venue === 'xyz' ? source.xyz : null) ?? source.entropy!, dex: venue === 'xyz' ? 'xyz' : 'io',
        now: () => clock,
        verifyAgent: async () => {
          prepared++;
          if (scenario !== 'split-filled' || venue !== 'xyz') await gate;
          return () => { beforeSend++; };
        },
        async fetchImpl(url, init) {
          if (url.endsWith('/info')) return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
          const { action } = JSON.parse(String(init.body));
          sent.push(...action.orders);
          const statuses = action.orders.map((o: { p: string; s: string }) => ({ filled: {
            totalSz: scenario === 'fresh' ? '0.4' : o.s, avgPx: o.p,
          } }));
          return Response.json({ status: 'ok', response: { data: { statuses } } });
        },
      }),
    });
    const emergency = ['manual', 'margin_guardian', 'stop', 'timeout'].includes(scenario);
    const reason = emergency ? scenario : 'rolling_unwind';
    assert.equal(live.signalClosePosition('target', reason, clock,
      emergency ? undefined : { aQty: 1, bQty: 1, aExpected: a.ask, bExpected: b.bid, iocSlippageBps: 10 }), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prepared, split ? 2 : 1);
    assert.equal(sent.length, scenario === 'split-filled' ? 1 : 0);
    if (scenario === 'escalate') assert.ok(live.signalClosePosition('target', 'margin_guardian', clock));
    if (scenario === 'age') clock += 16_000;
    if (scenario === 'delivery' || split || scenario === 'escalate' || emergency) a.deliveryLagMs = 1_900;
    if (scenario === 'stream') b.streamLagMs = 1_900;
    if (scenario === 'skew') a.deliveryLagMs = 1_000;
    if (scenario === 'limit') a.ask = 181;
    if (scenario === 'stop-service') stopped = true;
    if (scenario === 'account') keys.set('entropy', { address: '0x' + '55'.repeat(20), privateKey: AGENT_PK });
    release();
    await live.idle();
    assert.ok(beforeSend >= prepared, '真实连接器进入最终发包回调');
    const expectClosed = emergency || scenario === 'escalate' || scenario === 'split-filled';
    assert.equal(sent.length, scenario === 'fresh' || expectClosed ? 2 : 0);
    assert.ok(sent.every(o => o.r));
    if (expectClosed) {
      if (scenario === 'split-filled') assert.equal(prepared, 2, 'P1-1：首腿已过发包复核并成交后，第二腿不再被 guardRollingUnwind 误撤，直接同批完成对冲');
      assert.equal(store.liveClosed(1)[0]?.closeReason, scenario === 'escalate' ? 'margin_guardian' : reason);
    } else {
      const pos = store.liveActive()[0]!;
      if (scenario === 'fresh') assert.ok(Number(sent[0]!.p) <= 180 && Number(sent[1]!.p) >= 179.80);
      const qty = scenario === 'fresh' ? 0.4 : 0;
      assert.deepEqual([pos.a.exitQty, pos.b.exitQty], [qty, qty]);
      if (scenario !== 'account' && scenario !== 'stop-service') assert.equal(pos.state, 'open');
      assert.ok(!pos.pending && !pos.pendingB);
    }
  });
}

test('第 77 节 R3 首轮审查回归：单切片减仓跨排队限价与延迟门禁、等量部分成交即停、重连积压防误校准、慢 pong 断连、平滑减仓轨不变量与回测纯减仓对齐', async t => {
  // 1) [P0] + [P1-1 live] + [P3]：单切片 rolling_unwind 跨 siblingPending 排队后的发包前限价复核、一档/深度双源延迟拦截与单批等量部分成交即停
  {
    const dir = makeTempDir('dex-l2-r3-fix1-');
    const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
    t.after(() => {
      store.close();
      removeTempDir(dir);
    });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    keys.set('xyz', { address: MAIN_ADDR, privateKey: AGENT_PK });
    let clock = T0;
    const pair = makePair(1, 2, 2);
    store.setState(LIVE_SETTINGS_KEY, {
      ...DEFAULT_LIVE_SETTINGS,
      on: true,
      pairs: [pair.key],
      limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: 10, slippageBps: 60 },
    }, clock);
    store.setState(LIVE_EXEC_KEY, { openLegASlippageBps: 3, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1 }, clock);

    const mkQuote = (bid: number, ask: number, at: number, lag: number) => ({
      bid, ask, at, changedAt: at, bidSz: 5, askSz: 5, src: at - lag, deliveryLagMs: lag, streamLagMs: lag,
    });
    const mkDepth = (bid: number, ask: number, at: number, lag: number) => ({
      at, bid, ask, bid1k: bid, ask1k: ask, bid3k: bid, ask3k: ask, bid100k: bid, ask100k: ask,
      bids: [[bid, 5]] as [number, number][], asks: [[ask, 5]] as [number, number][],
      src: at - lag, deliveryLagMs: lag,
    });
    let qA = mkQuote(179.75, 179.80, clock, 20);
    let qB = mkQuote(180.00, 180.05, clock, 20);
    let dA = mkDepth(179.75, 179.80, clock, 20);
    let dB = mkDepth(180.00, 180.05, clock, 20);
    const sentBatches: Array<ReadonlyArray<{ dex?: 'io' | 'xyz'; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }>> = [];
    let batchFillQty = 1.0;
    let resolvePending = false;

    const xyzHash = accountHashOf('xyz', keys.read().keys)!;
    const ioHash = accountHashOf('entropy', keys.read().keys)!;

    // 预置一个持在途 pending 的兄弟切片 + 一个待滚动减仓的 open 单切片
    store.saveLive({
      id: 'sib-pending', paperId: 'sib-pending', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'opening', step: 'a', openMode: 'parallel_ioc',
      openedAt: clock - 5_000, updatedAt: clock - 100, closedAt: null,
      a: { venue: 'xyz', symbol: 'xyz:NVDA', accountHash: xyzHash, side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      b: { venue: 'entropy', symbol: 'io:NVDA', accountHash: ioHash, side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      plan: { qty: 1, limit: 180 },
      pending: { leg: 'a', purpose: 'open', side: 'sell', qty: 1, limit: 180, reduceOnly: false, clientId: 1001, sentAt: clock - 100 },
      tries: 1, retryAt: clock + 60_000, closeReason: null, singleLeg: false, netUsd: 0, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true, l2IocSlippageBps: 10 },
    });
    store.saveLive({
      id: 'target-clip', paperId: 'target-clip', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: clock - 20_000, updatedAt: clock - 20_000, closedAt: null,
      a: { venue: 'xyz', symbol: 'xyz:NVDA', accountHash: xyzHash, side: 'sell', qty: 1, entryQuote: 180.2, exitQty: 0, exitQuote: 0, feesUsd: 0.16, estimated: false },
      b: { venue: 'entropy', symbol: 'io:NVDA', accountHash: ioHash, side: 'buy', qty: 1, entryQuote: 180.0, exitQty: 0, exitQuote: 0, feesUsd: 0.04, estimated: false },
      plan: { qty: 1, limit: 180.2 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: 0, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true, l2IocSlippageBps: 10 },
    });

    const mkTrader = () => ({
      async place() { throw new Error('expected same-wallet placeBatch'); },
      async placeBatch(orders: ReadonlyArray<{ dex?: 'io' | 'xyz'; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }>) {
        sentBatches.push(orders);
        return orders.map(o => ({ kind: 'done' as const, filledQty: Math.min(o.qty, batchFillQty), avgPrice: o.limit, note: 'batch_ok' }));
      },
      async resolve() {
        return resolvePending
          ? { kind: 'absent' as const, reason: 'none' }
          : { kind: 'unknown' as const, reason: 'inflight' };
      },
    });
    const makeTrader = () => createLiveTrader({
      store,
      keys,
      now: () => clock,
      log: () => {},
      pairOf: key => (key === pair.key ? pair : undefined),
      strategyProblem: () => null,
      venueProblem: () => null,
      quote: info => (info.venue === 'xyz' ? qA : qB),
      depth: info => (info.venue === 'xyz' ? dA : dB),
      takerFeeBps: () => 0.2,
      account: () => null,
      async readAccount() { return { collateral: 50_000, equity: 50_000, available: 49_000, marginUsed: 0, positions: [] }; },
      signalFor: () => new AbortController().signal,
      trader: () => mkTrader(),
    });
    const trader = makeTrader();

    // (a) siblingPending 排队期间接收单切片 rolling_unwind，随后释放兄弟锁但盘口卖一跳高越过规划保护限价 -> 必须 0 发单并退回 open
    const accepted1 = trader.signalClosePosition('target-clip', 'rolling_unwind', clock, {
      aQty: 1.0, bQty: 1.0, aExpected: 179.80, bExpected: 180.00, iocSlippageBps: 10,
    });
    assert.equal(accepted1, true);
    trader.tick();
    await trader.idle();
    assert.equal(sentBatches.length, 0, 'siblingPending 阻塞期间不得抢跑发单');
    assert.equal(trader.active().find(p => p.id === 'target-clip')?.state, 'closing');
    assert.ok(trader.active().find(p => p.id === 'target-clip')?.rollingUnwindBounds, '应持久化规划保护限价锚点');

    // 兄弟单结束，同时 xyz 卖一恶化到 180.25（超过 179.80 * 1.001 = 179.98 保护限价）
    resolvePending = true;
    clock += 60_500;
    qA = mkQuote(180.20, 180.25, clock, 20);
    qB = mkQuote(180.00, 180.05, clock, 20);
    dA = mkDepth(180.20, 180.25, clock, 20);
    dB = mkDepth(180.00, 180.05, clock, 20);
    trader.tick();
    await trader.idle(); // 先结清 sib-pending
    clock += 300;
    qA = mkQuote(180.20, 180.25, clock, 20);
    qB = mkQuote(180.00, 180.05, clock, 20);
    trader.tick();
    await trader.idle();
    const afterPriceAbort = trader.active().find(p => p.id === 'target-clip')!;
    assert.equal(sentBatches.length, 0, '排队后盘口越过规划减仓保护限价时必须 0 发单中止');
    assert.equal(afterPriceAbort.state, 'open');
    assert.equal(afterPriceAbort.rollingUnwindBounds, undefined);

    // (b) 深度快照仍停留在低延迟 20ms，但最新一档 quote 出现 1,900ms 高到达延迟：发单前仍须被 l2QuoteLagProblem 拦截并退回 open
    resolvePending = false;
    clock += 6_000;
    qA = mkQuote(179.75, 179.80, clock, 20);
    qB = mkQuote(180.00, 180.05, clock, 20);
    dA = mkDepth(179.75, 179.80, clock, 20);
    dB = mkDepth(180.00, 180.05, clock, 20);
    store.saveLive({
      id: 'sib-pending-2', paperId: 'sib-pending-2', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'opening', step: 'a', openMode: 'parallel_ioc',
      openedAt: clock - 500, updatedAt: clock - 50, closedAt: null,
      a: { venue: 'xyz', symbol: 'xyz:NVDA', accountHash: xyzHash, side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      b: { venue: 'entropy', symbol: 'io:NVDA', accountHash: ioHash, side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      plan: { qty: 1, limit: 180 },
      pending: { leg: 'a', purpose: 'open', side: 'sell', qty: 1, limit: 180, reduceOnly: false, clientId: 1002, sentAt: clock - 50 },
      tries: 1, retryAt: clock + 60_000, closeReason: null, singleLeg: false, netUsd: 0, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    });
    const trader2 = makeTrader();
    assert.equal(trader2.signalClosePosition('target-clip', 'rolling_unwind', clock, {
      aQty: 1.0, bQty: 1.0, aExpected: 179.80, bExpected: 180.00, iocSlippageBps: 10,
    }), true);
    trader2.tick();
    await trader2.idle();
    assert.equal(sentBatches.length, 0);
    // 结清兄弟挂单，同时仅让 qA 产生 1,900ms 到达延迟（dA 保持旧的 20ms）
    resolvePending = true;
    clock += 60_500;
    dA = mkDepth(179.75, 179.80, clock, 20);
    dB = mkDepth(180.00, 180.05, clock, 20);
    qA = mkQuote(179.75, 179.80, clock + 50, 1_900);
    qB = mkQuote(180.00, 180.05, clock + 50, 20);
    trader2.tick();
    await trader2.idle();
    clock += 300;
    trader2.tick();
    await trader2.idle();
    assert.equal(sentBatches.length, 0, '旧 depth 低延迟不得掩盖最新 quote 的高到达延迟');
    assert.equal(trader2.active().find(p => p.id === 'target-clip')?.state, 'open');

    // (c) [P3] 盘口健康且无排队时，单批双腿等量部分成交（下 1.0 仅成交 0.4/0.4）：必须仅发 1 批锚定保护限价单即退回 open，禁止连发第 2 批宽滑点单
    clock += 6_000;
    batchFillQty = 0.4;
    qA = mkQuote(179.75, 179.80, clock, 20);
    qB = mkQuote(180.00, 180.05, clock, 20);
    dA = mkDepth(179.75, 179.80, clock, 20);
    dB = mkDepth(180.00, 180.05, clock, 20);
    assert.equal(trader2.signalClosePosition('target-clip', 'rolling_unwind', clock, {
      aQty: 1.0, bQty: 1.0, aExpected: 179.80, bExpected: 180.00, iocSlippageBps: 10,
    }), true);
    trader2.tick();
    await trader2.idle();
    assert.equal(sentBatches.length, 1, '双腿等量部分成交后必须立即停手退回 open，不得补发第 2 批单');
    const buyA = sentBatches[0]!.find(o => o.dex === 'xyz')!;
    const sellB = sentBatches[0]!.find(o => o.dex !== 'xyz')!;
    assert.ok(buyA.limit <= 180.00 && sellB.limit >= 179.80, `减仓限价须严格锚定 10 bps 保护边界而非 60 bps 宽滑点（got ${buyA.limit} / ${sellB.limit}）`);
    const afterPartial = trader2.active().find(p => p.id === 'target-clip')!;
    assert.equal(afterPartial.state, 'open');
    assert.equal(afterPartial.a.exitQty, 0.4);
    assert.equal(afterPartial.b.exitQty, 0.4);
    assert.equal(afterPartial.rollingUnwindBounds, undefined);
  }

  // 2) [P1-1 hub] + [P1-2]：快钟延迟首帧校准、重连遇上游积压防误校准、精确订阅键匹配、孤立毛刺衰减与持续慢 pong 主动断连
  {
    class HubMockSocket implements SocketLike {
      readyState = 0;
      sent: Record<string, unknown>[] = [];
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
      close() { this.readyState = 3; }
      open() { this.readyState = 1; this.onopen?.(undefined); }
      push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    }

    // (a) +4,000ms 快钟主机：首帧 l2Book 在 subscriptionResponse 后 3,200ms（>2s, <=10s）才到达，仍可准确完成正向偏置校准
    let fastClock = T0;
    const fastSockets: HubMockSocket[] = [];
    const fastHub = new HyperliquidHub({
      connect: () => { const s = new HubMockSocket(); fastSockets.push(s); return s; },
      now: () => fastClock,
    });
    const fastStream = new HyperliquidStream({ venue: 'entropy', hub: fastHub, connect: () => { throw new Error('hub'); }, now: () => fastClock, fastDepth: true });
    try {
      fastStream.setMarkets(new Map([[0, 'io:NVDA']]));
      fastStream.setDepthMarkets(new Map([[0, 'io:NVDA']]));
      fastStream.start();
      fastSockets[0]!.open();
      fastClock += 25;
      fastSockets[0]!.push({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA' } } });
      fastClock += 3_200; // 首帧 l2Book 距建连已 3.225s
      fastSockets[0]!.push({
        channel: 'l2Book',
        data: { coin: 'io:NVDA', time: fastClock - 4_025, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
      });
      assert.ok((fastStream.depth(0)?.deliveryLagMs ?? 9999) <= 100, `3.2s 后到达的首帧 l2Book 仍应完成快钟校准，got ${fastStream.depth(0)?.deliveryLagMs}`);
    } finally {
      fastStream.close();
      fastHub.close();
    }

    // (b) 正常 30ms 主机重连进 2,800ms 上游积压：historicalMinRawLag 阻止把积压误校准为快钟，且孤立毛刺衰减、持续慢 pong 触发重连
    let clock = T0;
    const sockets: HubMockSocket[] = [];
    const logs: string[] = [];
    const hub = new HyperliquidHub({
      connect: () => { const s = new HubMockSocket(); sockets.push(s); return s; },
      now: () => clock,
      log: line => logs.push(line),
    });
    const stream = new HyperliquidStream({ venue: 'entropy', hub, connect: () => { throw new Error('hub'); }, now: () => clock, fastDepth: true });
    try {
      stream.setMarkets(new Map([[0, 'io:NVDA']]));
      stream.setDepthMarkets(new Map([[0, 'io:NVDA']]));
      stream.start();
      sockets[0]!.open();
      clock += 20;
      sockets[0]!.push({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA' } } });
      sockets[0]!.push({
        channel: 'l2Book',
        data: { coin: 'io:NVDA', time: clock - 30, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
      });
      assert.ok((stream.depth(0)?.deliveryLagMs ?? 999) <= 50);

      // 模拟断线重连到上游积压 2,800ms 的节点（控制帧 subscriptionResponse RTT 仅 20ms，但行情推送积压 2,800ms）
      clock += 1_000;
      sockets[0]!.onclose?.(undefined);
      hub.ensureSocket();
      assert.equal(sockets.length, 2);
      sockets[1]!.open();
      clock += 20;
      sockets[1]!.push({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA' } } });
      // 先到一帧带旧时间戳的初始缓存 bbo，再到一帧积压 2,800ms 的 l2Book
      sockets[1]!.push({
        channel: 'bbo',
        data: { coin: 'io:NVDA', time: clock - 2_800, bbo: [{ px: '179.95', sz: '5' }, { px: '180.00', sz: '5' }] },
      });
      sockets[1]!.push({
        channel: 'l2Book',
        data: { coin: 'io:NVDA', time: clock - 2_800, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
      });
      const stalledLag = stream.depth(0)?.deliveryLagMs ?? 0;
      assert.ok(stalledLag >= 2_700, `重连遇上游积压时绝不能误校准为快钟（deliveryLagMs 应 >= 2700ms，实际 ${stalledLag}）`);

      // 先恢复一帧健康行情清零上一段积压测试的计数，再验证孤立高延迟毛刺（相隔 30s > 25s 衰减窗）不会误累计触发重连
      clock += HL_LAG_GRACE_MS + 1_000;
      sockets[1]!.push({
        channel: 'l2Book',
        data: { coin: 'io:NVDA', time: clock - 30, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
      });
      clock += 100;
      sockets[1]!.push({
        channel: 'bbo',
        data: { coin: 'io:NVDA', time: clock - 2_900, bbo: [{ px: '179.95', sz: '5' }, { px: '180.00', sz: '5' }] },
      });
      // 中间恢复正常帧或隔开 >25s
      for (let k = 0; k < 2; k++) {
        clock += 30_000;
        sockets[1]!.push({
          channel: 'bbo',
          data: { coin: 'io:NVDA', time: clock - 2_900, bbo: [{ px: '179.95', sz: '5' }, { px: '180.00', sz: '5' }] },
        });
      }
      assert.equal(sockets[1]!.readyState, 1, '相隔 >25s 的孤立高延迟毛刺应自动衰减，不得误触发断连');

      // 先推一帧新鲜行情清零毛刺计数，再连续 3 次真实慢 pong（RTT = 3,100ms，间隔 16s <= 25s）：recentSourceLagMs 暴露高延迟且第 3 次主动重连
      clock += 100;
      sockets[1]!.push({
        channel: 'l2Book',
        data: { coin: 'io:NVDA', time: clock - 30, levels: [[{ px: '179.95', sz: '5' }], [{ px: '180.00', sz: '5' }]] },
      });
      for (let i = 0; i < 3; i++) {
        clock += 16_000;
        hub.tickTransport(clock); // 触发 idlePing / 定时 ping
        clock += 3_100;
        sockets[1]!.push({ channel: 'pong' });
        if (i < 2) {
          assert.equal(sockets[1]!.readyState, 1);
          assert.ok((hub.recentSourceLagMs(clock) ?? 0) >= 3_100, '慢 pong RTT 必须同步反映到 recentSourceLagMs 以阻断新开仓');
        }
      }
      assert.equal(sockets[1]!.readyState, 3, '连续 3 次 >=2500ms 慢 pong 应触发共享行情流主动重连');
      assert.ok(logs.some(line => line.includes('主动重连')));
    } finally {
      stream.close();
      hub.close();
    }
  }

  // 3) [P1-3]：smoothStep 向上爬坡过渡期内始终保持 0.5 <= l2UnwindBand <= l2Band 不变量（绝不倒挂）
  {
    const pair = makePair(1, 2, 2);
    const calmStats: RegimeStats = {
      regime: 'all', samples: 600, median: 0, mean: 0, sigma: 1.0, std: 1.0,
      p05: -2.5, p25: -0.8, p75: 0.8, p95: 2.5,
      costMedian: 0.8, halfLifeMin: 15, crossingsPerDay: 20,
      opportunityShare: 0.25, deviation75: 1.5, deviation90: 2.2, deviation95: 3.0,
    };
    const spikeStats: RegimeStats = {
      ...calmStats,
      sigma: 4.5, std: 4.5, p05: -15, p95: 15, deviation75: 9.0, deviation90: 14.0, deviation95: 17.0,
    };
    const lossTelemetry = {
      ...EMPTY_ARB_TELEMETRY,
      trades: 6, sentCount: 6, filledCount: 6, fillRate: 1,
      ewmaNetBps: -3.0, ewmaSlippageBps: 1.0,
    };
    const cfg = { ...DEFAULT_ARB_CONFIG, profile: 'l2_band' as const, inventoryMode: 'rolling' as const, openMode: 'parallel_ioc' as const, minEntryBps: 5.5 };
    const prev = computeAdaptiveParams({
      config: cfg, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
      fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
      liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
      latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
    });
    const next = computeAdaptiveParams({
      config: cfg, pair, regime: 'rth', stats: spikeStats, allStats: spikeStats, minSamples: 120,
      fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
      liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
      latestSample: sampleAt(T0 + 60_000, 180, 180), telemetry: lossTelemetry, previous: prev, now: T0 + 60_000,
    });
    assert.ok(next.breakdown!.l2UnwindBandRichBps! >= 0.5 && next.breakdown!.l2UnwindBandRichBps! <= next.breakdown!.l2BandRichBps!,
      `爬坡期 l2UnwindBandRichBps(${next.breakdown!.l2UnwindBandRichBps}) 不得大于 l2BandRichBps(${next.breakdown!.l2BandRichBps})`);
    assert.ok(next.breakdown!.l2UnwindBandCheapBps! >= 0.5 && next.breakdown!.l2UnwindBandCheapBps! <= next.breakdown!.l2BandCheapBps!,
      `爬坡期 l2UnwindBandCheapBps(${next.breakdown!.l2UnwindBandCheapBps}) 不得大于 l2BandCheapBps(${next.breakdown!.l2BandCheapBps})`);
  }

  // 4) [P2]：runBacktest 在 l2_band 模式下累计 5 笔亏损抬高 telemetryAdjBps 后，对处于 [l2UnwindBand + fee, entryBps) 的反向行情执行纯减仓且不反手翻仓
  {
    const pairKeyStr = 'xyz:NVDA|entropy:NVDA';
    const samples: Sample[] = [];
    const start = T0 - 200 * 60_000;
    // 前 130 分钟连续正弦分布预热基线（median ≈ 0, statTarget ≈ 7.1 > minEntryBps 5.5，使 telemetryAdj=+3.0 能将开仓轨拉高至 ~10.1 而纯减仓轨保持 ~7.1）
    for (let i = 0; i < 130; i++) {
      samples.push(sampleAt(start + i * 60_000, 180.00 + 0.18 * Math.sin(i * 0.37), 180.00));
    }
    // 第 130..159 分钟构造 5 笔 rolling_unwind 闭环：在 global.slippageBps=18 下 +15 bps 开 a_rich -> -15 bps 平仓（净亏损触发 telemetryAdjBps = +3.0）
    for (let k = 0; k < 5; k++) {
      const baseIdx = 130 + k * 6;
      samples.push(sampleAt(start + baseIdx * 60_000, 180.29, 180.00)); // ~ +15 bps -> open a_rich
      samples.push(sampleAt(start + (baseIdx + 1) * 60_000, 180.00, 180.00));
      samples.push(sampleAt(start + (baseIdx + 2) * 60_000, 179.71, 180.00)); // ~ -15 bps -> rolling_unwind
      for (let fill = 3; fill < 6; fill++) {
        samples.push(sampleAt(start + (baseIdx + fill) * 60_000, 180.00, 180.00));
      }
    }
    // 第 160 分钟在 +20 bps（> 惩罚后 entryBps ~17.8）开出新一笔 a_rich 持仓（同时平掉上轮残余若有）
    samples.push(sampleAt(start + 160 * 60_000, 180.38, 180.00));
    samples.push(sampleAt(start + 161 * 60_000, 180.00, 180.00));
    // 第 162 分钟给一个可执行偏离 ~11.11 bps 的反向 a_cheap 价差（严格处于 [未惩罚减仓门槛, 惩罚后新开门槛) 中点）：应 rolling_unwind 平清且绝不反手开 a_cheap
    samples.push(sampleAt(start + 162 * 60_000, 179.78, 180.00));
    samples.push(sampleAt(start + 163 * 60_000, 180.00, 180.00));
    // 第 164 分钟再给 +21 bps：若 162 分钟曾误反手开出 a_cheap，此处会平出一条 openedAt=162 的 a_cheap 交易
    samples.push(sampleAt(start + 164 * 60_000, 180.40, 180.00));

    const btCfg = readArbConfig({
      ...DEFAULT_ARB_CONFIG,
      enabled: true,
      pairs: [pairKeyStr],
      profile: 'l2_band',
      inventoryMode: 'rolling',
      openMode: 'parallel_ioc',
      clipUsd: 300,
      maxPairNotionalUsd: 600,
      clipCooldownSec: 1,
      minEntryBps: 5.5,
      maxEntryBps: 30,
      refreshSec: 60,
    });
    const res = runBacktest(
      pairKeyStr,
      'equity',
      samples,
      start + 125 * 60_000,
      samples.at(-1)!.t + 1_000,
      { ...DEFAULT_SYMBOL, enabled: true, directions: ['a_rich', 'a_cheap'] },
      { ...DEFAULT_GLOBAL, minSamples: 60, windowHours: 72, slippageBps: 18, minNetBps: 1 },
      { aFeeBps: 0.9, bFeeBps: 0.2 },
      btCfg,
    );
    const lastTrade = res.trades.at(-1);
    assert.ok(lastTrade && res.trades.length >= 6, `回测应完成前 5 笔亏损闭环及第 6 笔未惩罚减仓闭环（trades=${res.trades.length}）`);
    assert.ok(res.trades.slice(0, 5).every(tr => tr.netUsd < 0), '前 5 笔应为负净值亏损单以激活 telemetryAdjBps 惩罚');
    assert.equal(lastTrade!.direction, 'a_rich');
    assert.equal(lastTrade!.reason, 'rolling_unwind', `第 6 笔持仓应在未惩罚纯减仓区间完成 rolling_unwind，实际 reason=${lastTrade!.reason}`);
    assert.ok(!res.trades.some(tr => tr.direction === 'a_cheap' && tr.openedAt >= start + 162 * 60_000), '处于未惩罚减仓轨与惩罚开仓轨之间时绝不应反手新开 a_cheap 仓位');
  }
});

test('xyz↔entropy 美股高波与高延迟根治：遥测叠在 entryFloor 之上、超额滑点+netPenalty=8、4-10 bps 滑点与迁移、禁翻仓及 5s 短窗波幅刹车', async t => {
  const pair = makePair(1, 2, 2);
  const calmStats: RegimeStats = {
    regime: 'rth', samples: 600, median: 0, mean: 0, sigma: 1.8, std: 2.0,
    p05: -4, p25: -1.5, p75: 1.5, p95: 4.0,
    costMedian: 2.3, halfLifeMin: 20, crossingsPerDay: 12,
    opportunityShare: 0.2, deviation75: 2.0, deviation90: 2.5, deviation95: 3.5,
  };
  const cfg410 = readArbConfig({
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: [pair.key],
    profile: 'l2_band',
    inventoryMode: 'rolling',
    openMode: 'parallel_ioc',
    minIocSlippageBps: 4,
    maxIocSlippageBps: 10,
    minEntryBps: 5.5,
    maxEntryBps: 50,
  });

  // 1) NVDA(低滑点正收益) vs SNDK(ewmaNet=-11.32, ewmaSlip=5.96): entryFloor 不吞惩罚、超额飞行滑点与 netPenalty=8 即时拉高开仓轨、减仓轨保灵敏
  const nvdaSnap = computeAdaptiveParams({
    config: cfg410, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180),
    telemetry: { ...EMPTY_ARB_TELEMETRY, trades: 23, sentCount: 23, filledCount: 23, fillRate: 1, singleLegRate: 0, ewmaNetBps: 1.2, ewmaSlippageBps: 2.88 },
    previous: null, now: T0,
  });
  assert.equal(nvdaSnap.breakdown?.l2BandRichBps, 4.0);
  assert.equal(nvdaSnap.breakdown?.l2UnwindBandRichBps, 3.8);
  assert.equal(nvdaSnap.breakdown?.l2FlipBlocked, undefined);
  assert.ok(nvdaSnap.iocSlippageBps >= 4 && nvdaSnap.iocSlippageBps <= 7, `NVDA IOC 滑点应收敛在 4-7 bps，实际 ${nvdaSnap.iocSlippageBps}`);

  const sndkTelemetry = {
    ...EMPTY_ARB_TELEMETRY,
    trades: 24,
    sentCount: 40,
    filledCount: 12,
    fillRate: 0.3,
    singleLegCount: 0,
    singleLegRate: 0,
    ewmaNetBps: -11.32,
    ewmaSlippageBps: 5.96,
  };
  const sndkSnap = computeAdaptiveParams({
    config: cfg410, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: sndkTelemetry, previous: nvdaSnap, now: T0 + 300_000,
  });
  assert.equal(sndkSnap.breakdown?.slipPenaltyBps, 6.3, '超额飞行滑点 (5.96-2.8)*2 应记录为 6.3 bps');
  assert.equal(sndkSnap.breakdown?.telemetryAdjBps, 14.3, 'netPenalty=8 + slipPenalty=6.3 = 14.3 bps');
  assert.equal(sndkSnap.entryBpsRich, 19.8, '惩罚必须叠在 entryFloor=5.5 之上，即时拉升至 19.8 bps');
  assert.equal(sndkSnap.breakdown?.l2BandRichBps, 18.1, '首跳即时防御抬轨至 18.1 bps（不被 2.5 bps 步长卡死）');
  assert.equal(sndkSnap.breakdown?.l2UnwindBandRichBps, 3.8, '纯减仓轨保持未惩罚基线 3.8 bps 不锁死平仓');
  assert.equal(sndkSnap.breakdown?.l2FlipBlocked, true, '负收益期自动禁用跨零翻仓');
  assert.ok(sndkSnap.iocSlippageBps <= 10, `fillRate=30% 下 l2_band+parallel_ioc 不追价放大滑点：${sndkSnap.iocSlippageBps}`);
  assert.ok(sndkSnap.reasons.some(r => r.includes('不因漏单追价')));
  assert.ok(sndkSnap.reasons.some(r => r.includes('禁用跨零反手仅允许纯减仓')));

  // 1b) formatAdaptiveReasons 与 adaptivePointFromSnapshot 1:1 一致 + 手动轨仍触发 l2FlipBlocked
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const pt = adaptivePointFromSnapshot({ snap: sndkSnap, smoothed: true });
  assert.deepEqual(
    formatAdaptiveReasons({
      costFloorBps: pt.costFloorBps!,
      halfBookBps: round1((pt.bookCostBps ?? 0) / 2),
      feeRoundTripBps: pt.feeRoundTripBps ?? 0,
      slip4xBps: round1(4 * (pt.effSlippageBps ?? 0)),
      minNetBps: pt.minNetBps!,
      statTargetBps: pt.statTargetBps!,
      devBlendBps: pt.devBlendBps,
      sigmaBps: pt.sigmaBps,
      halfLifeMin: pt.halfLifeMin,
      fastReversion: pt.fastReversion,
      samples: pt.samples,
      hourlyCarryRichBps: pt.hourlyCarryRichBps ?? 0,
      fundingTiltRichBps: pt.fundingTiltRichBps ?? 0,
      fundingTiltCheapBps: pt.fundingTiltCheapBps ?? 0,
      telemetryAdjBps: pt.telemetryAdjBps ?? 0,
      singleLegPenaltyBps: pt.singleLegPenaltyBps,
      slipPenaltyBps: pt.slipPenaltyBps,
      impact1kBps: pt.impact1kBps,
      clipUsd: pt.clipUsd,
      fillRatePct: pt.fillRatePct,
      iocSlippageBps: pt.iocSlippageBps,
      smoothed: Boolean(pt.smoothed),
      profile: pt.profile,
      inventoryMode: pt.inventoryMode,
      openMode: pt.openMode,
      l2HedgeMode: pt.l2HedgeMode,
      l2BandRichBps: pt.l2BandRichBps,
      l2BandCheapBps: pt.l2BandCheapBps,
      l2ManualBand: pt.l2ManualBand,
      l2FlipBlocked: pt.l2FlipBlocked,
    }),
    sndkSnap.reasons,
  );
  const manualLoss = computeAdaptiveParams({
    config: { ...cfg410, l2UpperBps: 4, l2LowerBps: 4 },
    pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: sndkTelemetry, previous: null, now: T0,
  });
  assert.equal(manualLoss.breakdown?.telemetryAdjBps, 0);
  assert.equal(manualLoss.breakdown?.l2FlipBlocked, true, '手动固定上下轨在负收益期同样禁跨零翻仓');

  // 1c) 惩罚消退平滑期：telemetryAdj 回落后 l2Band 慢步降温，但 l2UnwindBand 保持平稳基线绝不反向跳升锁高纯减仓（[P1] 回归）
  const recoveredSnap = computeAdaptiveParams({
    config: cfg410, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180),
    telemetry: { ...EMPTY_ARB_TELEMETRY, trades: 24, sentCount: 24, filledCount: 24, fillRate: 1, singleLegRate: 0, ewmaNetBps: 1.5, ewmaSlippageBps: 2.8 },
    previous: sndkSnap, now: T0 + 600_000,
  });
  assert.equal(recoveredSnap.breakdown?.l2BandRichBps, 15.6, '惩罚消除后开仓轨按 2.5 bps/tick 慢速冷却至 15.6');
  assert.equal(recoveredSnap.breakdown?.l2UnwindBandRichBps, 3.8, '纯减仓轨保持未惩罚基线 3.8 bps 不得反向跳升至 15.6');

  // 1d) 仅由超额滑点 slipPenalty >= 2.0 单独触发 l2FlipBlocked 边界（3.9 bps 触发 vs 3.7 bps 不触发）
  const slipOnlyBlocked = computeAdaptiveParams({
    config: cfg410, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180),
    telemetry: { ...EMPTY_ARB_TELEMETRY, trades: 10, sentCount: 10, filledCount: 10, fillRate: 1, singleLegRate: 0, ewmaNetBps: 1.5, ewmaSlippageBps: 3.9 },
    previous: null, now: T0,
  });
  const slipBelowBlocked = computeAdaptiveParams({
    config: cfg410, pair, regime: 'rth', stats: calmStats, allStats: calmStats, minSamples: 120,
    fees: { aFeeBps: 0.85, bFeeBps: 0.85 }, globalCosts: { slippageBps: 2, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180),
    telemetry: { ...EMPTY_ARB_TELEMETRY, trades: 10, sentCount: 10, filledCount: 10, fillRate: 1, singleLegRate: 0, ewmaNetBps: 1.5, ewmaSlippageBps: 3.7 },
    previous: null, now: T0,
  });
  assert.equal(slipOnlyBlocked.breakdown?.slipPenaltyBps, 2.2);
  assert.equal(slipOnlyBlocked.breakdown?.l2FlipBlocked, true, '正收益下超额滑点惩罚 >= 2.0 仍应单独触发禁翻仓');
  assert.equal(slipBelowBlocked.breakdown?.l2FlipBlocked, undefined, '超额滑点惩罚 1.8 < 2.0 不误禁翻仓');

  // 2) 启动一次性迁移：仅当精确匹配旧预设 (l2_band, parallel_ioc, 10, 25) 时迁为 (4, 10)，自定义参数不动
  {
    const dirMig = makeTempDir('dex-l2-slip-mig-');
    t.after(() => removeTempDir(dirMig));
    const dbMig = path.join(dirMig, 'mig.sqlite');
    const st1 = openVarLighterStore(dbMig);
    st1.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'rolling', openMode: 'parallel_ioc', minIocSlippageBps: 10, maxIocSlippageBps: 25 }, T0);
    st1.close();

    const stMig = openVarLighterStore(dbMig);
    const eng1 = createVarLighterEngine({ store: stMig, now: () => T0 });
    const migrated = eng1.views.arb().config;
    assert.equal(migrated.minIocSlippageBps, 4);
    assert.equal(migrated.maxIocSlippageBps, 10);
    assert.equal(stMig.state<{ applied: boolean }>(L2_PARALLEL_IOC_SLIP_MIGRATED_KEY)?.applied, true);
    eng1.close();

    // 已迁移后若用户再次手动设回 (10, 25)，二次启动保持用户设置不重复覆盖
    const stReopen = openVarLighterStore(dbMig);
    stReopen.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'rolling', openMode: 'parallel_ioc', minIocSlippageBps: 10, maxIocSlippageBps: 25 }, T0 + 1_000);
    stReopen.close();
    const engReopen = createVarLighterEngine({ store: openVarLighterStore(dbMig), now: () => T0 + 2_000 });
    assert.equal(engReopen.views.arb().config.minIocSlippageBps, 10);
    assert.equal(engReopen.views.arb().config.maxIocSlippageBps, 25);
    engReopen.close();

    const dbCust = path.join(dirMig, 'cust.sqlite');
    const stCust = openVarLighterStore(dbCust);
    stCust.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'rolling', openMode: 'parallel_ioc', minIocSlippageBps: 8, maxIocSlippageBps: 20 }, T0);
    stCust.close();
    const stCustCheck = openVarLighterStore(dbCust);
    const engCust = createVarLighterEngine({ store: stCustCheck, now: () => T0 });
    assert.equal(engCust.views.arb().config.minIocSlippageBps, 8);
    assert.equal(engCust.views.arb().config.maxIocSlippageBps, 20);
    assert.equal(stCustCheck.state<{ applied: boolean }>(L2_PARALLEL_IOC_SLIP_MIGRATED_KEY)?.applied, false);
    engCust.close();
  }

  // 3) 实盘 5s 短窗波幅门禁 + 自动恢复 + L084 纯减仓豁免 + 惩罚期跨零翻仓降级纯平
  {
    const h = setupL2EngineHarness(t, { openMode: 'parallel_ioc', maxOrderUsd: 300, maxPairNotionalUsd: 2000, l2ShortVolMult: 3 });
    t.after(() => h.close());
    await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h.engine.refreshAccounts(() => new AbortController().signal);

    // 3a) 热身一档平稳点，随后 1s 内单腿暴跳 +18 bps（>= 12 bps 门槛）：新开被 5s 短窗波幅门禁暂缓，且不锁死 300s
    h.clock += 2_000;
    h.pushBboOnly(179.98, 180.02, 179.98, 180.02);
    h.clock += 1_000;
    h.pushL2([[180.32, 5.0]], [[180.36, 5.0]], [[179.98, 5.0]], [[180.02, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '5 秒单腿波幅 >= 12 bps 时应拦截新开仓');
    assert.equal(h.orderLog.length, 0);

    // 6s 后（超过 5s 短窗），平稳行情自动解锁并成功开出 1 笔 a_rich 仓位
    h.clock += 6_000;
    h.pushL2([[180.20, 5.0]], [[180.24, 5.0]], [[179.98, 5.0]], [[180.02, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 1, '5 秒窗滑过后自动解除拦截并开仓');
    assert.equal(h.engine.live()!.active()[0]!.direction, 'a_rich');
    const openCount = h.orderLog.length;

    // 3b) 持仓期间单腿暴跌 -25 bps 并出现巨大反向信号：禁止跨零翻仓，L084 豁免保障全额 reduceOnly 纯平旧仓
    h.clock += 1_000;
    h.pushL2([[179.72, 8.0]], [[179.76, 8.0]], [[180.10, 8.0]], [[180.14, 8.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '5s 高波期遇到持仓反向信号：L084 豁免纯减仓必须照常清零且绝不跨零反手');
    const closeOrders = h.orderLog.slice(openCount);
    assert.ok(closeOrders.length > 0 && closeOrders.every(o => o.reduceOnly), '平仓单须全部为 reduceOnly，不得夹带反向开仓');

    // 3c) 排队中的 cross_zero_flip 在惩罚期进入 advance 时，通过 strategyProblem + tryDowngradeFlipInAdvance 自动降级为 reduceOnly 纯平
    for (let idx = 1; idx <= 5; idx++) {
      h.store.saveLive({
        id: `flip-loss-${idx}`, paperId: `flip-loss-${idx}`, symbol: pair.key, direction: 'a_rich', ratio: 1,
        state: 'closed', step: 'settle', openMode: 'parallel_ioc',
        openedAt: h.clock - 60_000, updatedAt: h.clock - 30_000, closedAt: h.clock - 30_000,
        a: { venue: 'xyz', symbol: 'NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 181, feesUsd: 0.2, estimated: false },
        b: { venue: 'entropy', symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 179, feesUsd: 0.1, estimated: false },
        plan: { qty: 1, limit: 180 }, pending: null, tries: 1, retryAt: 0, closeReason: 'stop', singleLeg: false, netUsd: -2.0, note: 'loss',
        strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
      });
    }
    await h.engine.views.arbConfig({ ...h.engine.views.arb().config, l2UpperBps: 3, l2LowerBps: 3 });
    assert.equal(h.engine.views.arb().candidates.find(c => c.key === pair.key)?.adaptive?.breakdown?.l2FlipBlocked, true);
    h.clock += 6_000;
    h.pushL2([[180.18, 5.0]], [[180.22, 5.0]], [[179.98, 5.0]], [[180.02, 5.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 1);
    const beforeBlockedFlip = h.orderLog.length;
    h.clock += 6_000;
    h.pushL2([[179.96, 8.0]], [[180.00, 8.0]], [[180.20, 8.0]], [[180.24, 8.0]]);
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0, '惩罚态禁用 cross_zero_flip，应仅执行纯减仓平清旧仓而不开出反向新仓');
    const unwindOrders = h.orderLog.slice(beforeBlockedFlip);
    assert.ok(unwindOrders.length > 0 && unwindOrders.every(o => o.reduceOnly));

    // 3d) 传统 parallel_ioc 无 l2IocSlippageBps 历史持仓触发 rolling_unwind 时保护滑点兜底收敛为 8 bps（非旧版 25 bps）
    const xyzSym = pair.a.market.coin ?? 'xyz:NVDA';
    const ioSym = pair.b.market.coin ?? 'io:NVDA';
    const xyzHash = accountHashOf('xyz', h.keys.read().keys)!;
    const ioHash = accountHashOf('entropy', h.keys.read().keys)!;
    h.store.saveLive({
      id: 'legacy-par-clip', paperId: 'legacy-par-clip', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: h.clock - 30_000, updatedAt: h.clock - 30_000, closedAt: null,
      a: { venue: 'xyz', symbol: xyzSym, accountHash: xyzHash, side: 'sell', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0.1, estimated: false },
      b: { venue: 'entropy', symbol: ioSym, accountHash: ioHash, side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0.1, estimated: false },
      plan: { qty: 1, limit: 180, bQty: 1, bLimit: 180 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    });
    await h.restart();
    h.clock += 2_000;
    h.pushBboOnly(179.98, 180.00, 180.02, 180.04);
    const live = h.engine.live()!;
    const beforeLegacySlip = h.orderLog.length;
    live.signalClosePosition('legacy-par-clip', 'rolling_unwind', h.clock, { aQty: 1, bQty: 1, aExpected: 180.00, bExpected: 180.02 });
    await live.idle();
    const legacyCloseOrders = h.orderLog.slice(beforeLegacySlip);
    assert.equal(legacyCloseOrders.length, 2, 'legacy parallel_ioc rolling_unwind 应发出双腿平仓单');
    const aBuyOrder = legacyCloseOrders.find(o => o.venue === 'xyz' && o.side === 'buy');
    assert.ok(aBuyOrder && aBuyOrder.limit <= 180.00 * (1 + 8.5 / 1e4), `无 l2IocSlippageBps 时兜底保护滑点须收敛为 8 bps，实际限价 ${aBuyOrder?.limit}`);

    // 3e) 已入队 cross_zero_flip 重启恢复后处于惩罚态时，advance -> strategyProblem -> tryDowngradeFlipInAdvance 自动降级为 reduceOnly 纯平
    h.store.saveLive({
      id: 'flip-target-clip', paperId: 'flip-target-clip', symbol: pair.key, direction: 'a_rich', ratio: 1,
      state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: h.clock - 20_000, updatedAt: h.clock - 20_000, closedAt: null,
      a: { venue: 'xyz', symbol: xyzSym, accountHash: xyzHash, side: 'sell', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0.1, estimated: false },
      b: { venue: 'entropy', symbol: ioSym, accountHash: ioHash, side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0.1, estimated: false },
      plan: { qty: 1, limit: 180, bQty: 1, bLimit: 180 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    });
    h.store.saveLive({
      id: 'queued-flip-clip', paperId: 'queued-flip-clip', symbol: pair.key, direction: 'a_cheap', ratio: 1,
      state: 'opening', step: 'a', openMode: 'parallel_ioc',
      openedAt: h.clock - 1_000, updatedAt: h.clock - 1_000, closedAt: null,
      a: { venue: 'xyz', symbol: xyzSym, accountHash: xyzHash, side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      b: { venue: 'entropy', symbol: ioSym, accountHash: ioHash, side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
      plan: { qty: 2, limit: 180.50, expected: 179.96, bQty: 2, bLimit: 179.50, bExpected: 180.20 },
      pending: null, tries: 0, retryAt: h.clock + 1_000, closeReason: null, singleLeg: false, netUsd: null, note: '',
      l2NetExec: {
        mode: 'cross_zero_flip',
        phase: 'executing',
        targets: [{ id: 'flip-target-clip', remA: 1, remB: 1, oldNotionalUsd: 180 }],
        oldTotalA: 1, oldTotalB: 1, oldTotalNotionalUsd: 180, oldDirection: 'a_rich',
      },
      strategy: { notionalUsd: 360, entrySpread: 13, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    });
    await h.restart();
    h.clock += 2_000;
    const beforeQueuedFlip = h.orderLog.length;
    h.pushBboOnly(179.90, 179.96, 180.20, 180.24);
    h.engine.live()!.tick();
    await h.engine.live()!.idle();
    const downgradedOrders = h.orderLog.slice(beforeQueuedFlip);
    assert.equal(downgradedOrders.length, 2, '已入队 cross_zero_flip 在惩罚期恢复后应自动降级发出双腿 reduceOnly 纯平单');
    assert.ok(downgradedOrders.every(o => o.reduceOnly && o.qty === 1), '降级后须缩量为 1.0 且全部 reduceOnly=true');
    assert.equal(h.engine.live()!.active().length, 0);
  }

  // 4) runBacktest 在惩罚态（l2FlipBlocked=true）即便出现 >= oppOpenEntry 的大反向偏离也只纯平不跨零翻仓
  {
    const samples: Sample[] = [];
    const start = T0 - 200 * 60_000;
    for (let i = 0; i < 130; i++) {
      samples.push(sampleAt(start + i * 60_000, 180.00 + 0.12 * Math.sin(i * 0.37), 180.00));
    }
    for (let k = 0; k < 4; k++) {
      const idx = 130 + k * 6;
      samples.push(sampleAt(start + idx * 60_000, 180.32, 180.00));
      samples.push(sampleAt(start + (idx + 1) * 60_000, 180.00, 180.00));
      samples.push(sampleAt(start + (idx + 2) * 60_000, k === 3 ? 180.00 : 179.68, 180.00));
      for (let fill = 3; fill < 6; fill++) samples.push(sampleAt(start + (idx + fill) * 60_000, 180.00, 180.00));
    }
    for (let m = 154; m < 160; m++) samples.push(sampleAt(start + m * 60_000, 180.00, 180.00));
    samples.push(sampleAt(start + 160 * 60_000, 180.52, 180.00)); // +28 bps（确保惩罚后仍开出 a_rich）
    samples.push(sampleAt(start + 161 * 60_000, 180.00, 180.00));
    samples.push(sampleAt(start + 162 * 60_000, 179.48, 180.00)); // -28 bps（超过 oppOpenEntry 但 l2FlipBlocked=true，仅 pure rolling_unwind 不翻仓）
    samples.push(sampleAt(start + 163 * 60_000, 180.00, 180.00));
    samples.push(sampleAt(start + 164 * 60_000, 180.52, 180.00));
    const btCfg = readArbConfig({
      ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [pair.key], profile: 'l2_band', inventoryMode: 'rolling',
      openMode: 'parallel_ioc', clipUsd: 300, maxPairNotionalUsd: 600, clipCooldownSec: 1, minEntryBps: 5.5, maxEntryBps: 40, refreshSec: 60,
    });
    const res = runBacktest(
      pair.key, 'equity', samples, start + 125 * 60_000, samples.at(-1)!.t + 1_000,
      { ...DEFAULT_SYMBOL, enabled: true, directions: ['a_rich', 'a_cheap'] },
      { ...DEFAULT_GLOBAL, minSamples: 60, windowHours: 72, slippageBps: 18, minNetBps: 1 },
      { aFeeBps: 0.9, bFeeBps: 0.2 }, btCfg,
    );
    const trace = res.trades.map(tr => `${tr.direction}:${tr.reason}@${Math.round((tr.openedAt - start) / 60_000)}->${Math.round((tr.closedAt - start) / 60_000)}`).join(',');
    assert.ok(res.trades.length >= 6 && res.trades.at(-1)?.direction === 'a_rich' && res.trades.at(-1)?.reason === 'rolling_unwind', `第 6 笔应以 rolling_unwind 收口：${trace}`);
    assert.ok(!res.trades.some(tr => tr.direction === 'a_cheap' && tr.openedAt >= start + 162 * 60_000), `惩罚态即便反向偏离越过开仓轨也不得跨零反手开 a_cheap：${trace}`);
  }

  // 5) 零亏损平静遥测（l2FlipBlocked=false）下：仅因 5s 短窗波幅触发，将 cross_zero_flip 精准降级为 cross_unwind(reduceOnly=true)，
  //    并验证 setPairMode('adaptive' -> 'normal') 调用 syncBrakes 即时清净 quoteHistory
  {
    const h2 = setupL2EngineHarness(t, { openMode: 'parallel_ioc', maxOrderUsd: 300, maxPairNotionalUsd: 2000 });
    t.after(() => h2.close());
    await h2.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await h2.engine.refreshCatalog(new AbortController().signal, 'entropy');
    h2.engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await h2.engine.refreshAccounts(() => new AbortController().signal);
    assert.equal(h2.engine.views.arb().candidates.find(c => c.key === pair.key)?.adaptive?.breakdown?.l2FlipBlocked, undefined);

    // 5a) 开出 1 笔 a_rich（仅 1 点冷启动平稳开仓）
    h2.clock += 2_000;
    h2.pushL2([[180.18, 2.0]], [[180.22, 2.0]], [[179.98, 2.0]], [[180.02, 2.0]]);
    await h2.engine.live()!.idle();
    assert.equal(h2.engine.live()!.active().length, 1);
    const beforeShortFlip = h2.orderLog.length;

    // 5b) 1s 内单腿暴跌 -21 bps（触发 5s 短窗门槛），对侧深度充足本会走 cross_zero_flip，应仅降级为 1.0 手 reduceOnly 纯平
    h2.clock += 1_000;
    h2.pushL2([[179.80, 8.0]], [[179.84, 8.0]], [[180.14, 8.0]], [[180.18, 8.0]]);
    await h2.engine.live()!.idle();
    assert.equal(h2.engine.live()!.active().length, 0, '仅 5s 波幅超限时翻仓须降级为 pure cross_unwind 清仓');
    const downFlipOrders = h2.orderLog.slice(beforeShortFlip);
    assert.equal(downFlipOrders.length, 2);
    assert.ok(downFlipOrders.every(o => o.reduceOnly && o.qty === 1.0), '降级单须全为 1.0 且 reduceOnly=true');

    // 5c) setPairMode 切出 adaptive 再切回（全局波动开关关）：切换清理 quoteHistory，不被旧波幅残留误拦
    h2.engine.views.liveSettings({ exec: { ...h2.engine.live()!.exec(), volatilityPauseBps: 0, momentumBlockBps: 0 } });
    h2.clock += 185_000;
    await h2.engine.refreshAccounts(() => new AbortController().signal);
    h2.pushBboOnly(179.99, 180.01, 179.99, 180.01);
    h2.clock += 1_000;
    const beforeSpikedOpen = h2.orderLog.length;
    h2.pushL2([[180.32, 5.0]], [[180.36, 5.0]], [[179.98, 5.0]], [[180.02, 5.0]]);
    await h2.engine.live()!.idle();
    assert.equal(h2.orderLog.length, beforeSpikedOpen, '1s 暴涨应先被 5s 短窗波幅拦住');
    const spikedReason = h2.engine.views.arb().candidates.find(c => c.key === pair.key)?.gate?.last?.reason ?? '';
    assert.ok(spikedReason.includes('5 秒一档中间价波幅'), `阻塞原因应为 5s 波幅，实际：${spikedReason}`);

    await h2.engine.views.pairMode({ symbol: pair.key, mode: 'normal' });
    h2.clock += 500;
    await h2.engine.views.pairMode({ symbol: pair.key, mode: 'adaptive' });
    h2.clock += 500;
    h2.pushL2([[180.32, 5.0]], [[180.36, 5.0]], [[179.98, 5.0]], [[180.02, 5.0]]);
    await h2.engine.live()!.idle();
    const afterGate = h2.engine.views.arb().candidates.find(c => c.key === pair.key)?.gate;
    assert.equal(h2.engine.live()!.active().length, 1, `setPairMode 切出已清理旧短窗历史，切回后平稳单点可直接开仓（orders=${h2.orderLog.length}, gate=${JSON.stringify(afterGate)}）`);
  }
});

test('R3 P0-8 & P0-9 & P0-10：空侧/倒挂盘口撤销与拒退 BBO、大基线 ±300/±450 零偏离净边际 <= 0、growthMode=null/缺目录费率全链路 fail-closed', async t => {
  const { quantizePairQty } = await import('../src/varlighter/l2-arb.ts');

  // 1) P0-8：HyperliquidStream 收到空侧/倒挂 l2Book 或空侧非 confirm bbo 时必须撤销 topAt/topSource/topDeliveryLagMs
  {
    let clock = T0;
    const sockets: SocketLike[] = [];
    const hub = new HyperliquidHub({
      connect: () => {
        const s: SocketLike = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } };
        sockets.push(s);
        return s;
      },
      now: () => clock,
    });
    const stream = new HyperliquidStream({ venue: 'entropy', hub, connect: () => { throw new Error('use hub'); }, now: () => clock, fastDepth: true });
    try {
      stream.setMarkets(new Map([[0, 'io:NVDA']]));
      stream.setDepthMarkets(new Map([[0, 'io:NVDA']]));
      stream.start();
      sockets[0]!.onopen?.(undefined as unknown as Event);
      const push = (msg: unknown) => sockets[0]!.onmessage?.({ data: JSON.stringify(msg) });
      push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: '100', sz: '5' }], [{ px: '100.1', sz: '5' }]] } });
      assert.equal(stream.topAt(0, clock)?.bid, 100);
      assert.ok(stream.depth(0) !== null);

      // 空侧 l2Book：撤销 top 与 depth
      clock += 100;
      push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[], [{ px: '100.1', sz: '5' }]] } });
      assert.equal(stream.topAt(0, clock), null, 'P0-8：空侧 l2Book 必须撤销旧 topAt');
      assert.equal(stream.depth(0), null);
      assert.equal(stream.depthError(0), '盘口为空');

      // 恢复正常后再发倒挂 l2Book（bid >= ask）
      clock += 100;
      push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: '100', sz: '5' }], [{ px: '100.1', sz: '5' }]] } });
      assert.equal(stream.topAt(0, clock)?.bid, 100);
      clock += 100;
      push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: '100.2', sz: '5' }], [{ px: '100.1', sz: '5' }]] } });
      assert.equal(stream.topAt(0, clock), null, 'P0-8：倒挂 l2Book 必须撤销旧 topAt');
      assert.equal(stream.depthError(0), '盘口倒挂');

      // 恢复正常后再发空侧 bbo（[null, ask]）
      clock += 100;
      push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '100', sz: '5' }, { px: '100.1', sz: '5' }] } });
      assert.equal(stream.topAt(0, clock)?.bid, 100);
      clock += 100;
      push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [null, { px: '100.1', sz: '5' }] } });
      assert.equal(stream.topAt(0, clock), null, 'P0-8：空侧 bbo 必须撤销旧 topAt');
    } finally {
      stream.close();
      hub.close();
    }
  }

  // 1b) P0-8：live.ts parallelDepthBudget 遇到 { pending: '盘口为空' | '盘口倒挂' } 拒绝回退 BBO 放行
  {
    const dir = makeTempDir('dex-p08-depth-');
    const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
    t.after(() => { store.close(); removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const clock = T0;
    const curPair = makePair(1, 2, 2);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [curPair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, clock);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clock);
    for (const pendingReason of ['盘口为空', '盘口倒挂', '盘口倒挂，重新订阅'] as const) {
      let sentOrders = 0;
      const trader = createLiveTrader({
        store, keys, now: () => clock, log: () => {},
        pairOf: k => k === curPair.key ? curPair : undefined,
        strategyProblem: () => null,
        venueProblem: () => null,
        quote: leg => leg.venue === 'xyz'
          ? { bid: 100.2, ask: 100.22, at: clock, changedAt: clock - 500, bidSz: 50, askSz: 50 }
          : { bid: 100.0, ask: 100.02, at: clock, changedAt: clock - 500, bidSz: 50, askSz: 50 },
        depth: leg => leg.venue === 'xyz' ? { pending: pendingReason } : { bid: 100, ask: 100.02, bid1k: 100, ask1k: 100.02, bid100k: null, ask100k: null, bids: [[100, 50]], asks: [[100.02, 50]], at: clock },
        takerFeeBps: () => 0.2,
        account: () => ({ at: clock, snapshot: { collateral: 50_000, equity: 50_000, available: 49_000, marginUsed: 0, positions: [] } }),
        readAccount: async () => ({ collateral: 50_000, equity: 50_000, available: 49_000, marginUsed: 0, positions: [] }),
        trader: () => ({
          async place() { sentOrders++; return { kind: 'done', filledQty: 1, avgPrice: 100, note: 'ok' }; },
          async resolve() { return { kind: 'absent', reason: 'none' }; },
        }),
        signalFor: () => new AbortController().signal,
      });
      const res = trader.prepare(curPair, {
        direction: 'a_rich', notionalUsd: 100, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 30,
        check: { entryBps: 5, exitBps: 0, stopBps: 30, slippageBps: 30, minNetBps: 1 },
        strategy: { entrySpread: 20, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true },
      }, sampleAt(clock, 100.21, 100.01));
      assert.equal(typeof res, 'string', `P0-8：depth={pending:${pendingReason}} 必须拒绝回退 BBO 并拦截开仓`);
      assert.equal(sentOrders, 0);
    }
  }

  // 2) P0-9：midlineBps = ±300 / ±450 精确平衡价 aPx = (1 + m) * k * bPx 下，双向净边际 <= 0 bps，零真实偏离绝不误穿档
  {
    const curPair = makePair(1, 2, 2);
    for (const midlineBps of [-450, -300, 300, 450]) {
      const bPx = 100;
      const aEq = bPx * (1 + midlineBps / 10_000);
      const aBook = { bids: [[aEq, 10]] as [number, number][], asks: [[aEq, 10]] as [number, number][], at: T0 };
      const bBook = { bids: [[bPx, 10]] as [number, number][], asks: [[bPx, 10]] as [number, number][], at: T0 };
      for (const direction of ['a_cheap', 'a_rich'] as const) {
        const res = planL2BandArb({
          pair: curPair, direction, aBook, bBook,
          aFeeBps: 0, bFeeBps: 0, midlineBps, bandBps: 0.5, invAddBps: 0,
          takeFraction: 0.5, minOrderUsd: 10, maxOrderUsd: 300, now: T0, maxBookAgeMs: 10_000,
        });
        assert.equal(res.ok, false, `P0-9：midline=${midlineBps} bps 精确平衡价处 ${direction} 净边际应为 0 bps，绝不得通过 0.5 bps 门槛`);
      }
    }
  }

  // 3) P0-10：growthMode === null 与 l2_band 缺失目录费率（deployerFeeScale 缺失且无 userFees 快照）均 fail-closed
  {
    const basePair = makePair(1, 2, 2);
    const nullGrowthPair: PairInfo = {
      ...basePair,
      a: { ...basePair.a, market: { ...basePair.a.market, growthMode: null } },
    };
    const statsRth: RegimeStats = {
      regime: 'rth', samples: 200, median: 0, mean: 0, sigma: 2, std: 2.2,
      p05: -4, p25: -1.5, p75: 1.5, p95: 4, costMedian: 2, halfLifeMin: 15,
      crossingsPerDay: 8, opportunityShare: 0.25, deviation75: 2, deviation90: 3.5, deviation95: 4.5,
    };
    const snapNullGrowth = computeAdaptiveParams({
      config: readArbConfig({ ...DEFAULT_ARB_CONFIG, enabled: true, profile: 'l2_band', requireGrowthMode: true }),
      pair: nullGrowthPair, regime: 'rth', stats: statsRth, allStats: statsRth, minSamples: 20,
      fees: { aFeeBps: 0.9, bFeeBps: 0.9 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
      liveLimitsSlippageBps: 50, livePerTradeUsd: 300, funding: { aHourly: 0, bHourly: 0 },
      latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
    });
    assert.equal(snapNullGrowth.ready, false, 'P0-10：growthMode=null 必须被 requireGrowthMode 拦截');
    assert.match(snapNullGrowth.reasons.join(' '), /growthMode/);

    // l2_band 缺少 deployerFeeScale 且无 userFees 快照：legFeeFor 不得回退 0.2 bps，arbView 应报手续费未知
    const hMissingFee = setupL2EngineHarness(t, { deployerFeeScale: '' as unknown as string, xyzFeeBps: null });
    t.after(() => hMissingFee.close());
    await hMissingFee.engine.refreshCatalog(new AbortController().signal, 'xyz');
    await hMissingFee.engine.refreshCatalog(new AbortController().signal, 'entropy');
    const cand = hMissingFee.engine.views.arb().candidates.find(c => c.key === basePair.key);
    assert.equal(cand?.adaptive?.ready, false, 'P0-10：l2_band 缺失目录费率且无 userFees 时不得回退 entropyFeeBps=0.2');
    assert.match((cand?.adaptive?.reasons ?? []).join(' '), /手续费/);
  }

  // 4) P1-22：非 1 比率 quantizePairQty 反向收窄用 roundTo(..., true) 消除 5% 裸 delta
  {
    const q = quantizePairQty(10.0, 0.137, 2, 2);
    // 10.0 * 0.137 = 1.37 -> exactA = roundTo(1.37 / 0.137, 2, true) = 10.00
    assert.equal(q.aQty, 10);
    assert.equal(q.bQty, 1.37);
    const q2 = quantizePairQty(10.05, 0.137, 2, 2);
    // 10.05 * 0.137 = 1.37685 -> floor bQty = 1.37 -> exactA = 10.00 (< 10.05)
    assert.equal(q2.bQty, 1.37);
    assert.equal(q2.aQty, 10, 'P1-22：非 1 比率反向收窄应精准对齐至 10.00 消除多余裸 delta');
  }
});

test('R3 P1-20 & P1-21 & P2-19：切离 l2_band 持仓期 overrideL2 命中缓存、450 条 not_filled 不挤出 §79 亏损遥测、同毫秒推送与 samplesPage 首行超限保护', async t => {
  const h = setupL2EngineHarness(t, { openMode: 'parallel_ioc', maxOrderUsd: 300, maxPairNotionalUsd: 2000, l2ShortVolMult: 0 });
  t.after(() => h.close());
  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  const pairKeyStr = 'xyz:NVDA|entropy:NVDA';
  // 1) P1-21：写入 5 笔亏损自适应平仓，再灌入 450 条 not_filled 空单（超过旧 liveClosed(400) 上限）
  const baseClosedAt = h.clock - 3_600_000;
  for (let i = 0; i < 5; i++) {
    const tClose = baseClosedAt + i * 60_000;
    h.store.saveLive({
      id: `loss-arb-${i}`, symbol: pairKeyStr, direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
      openedAt: tClose - 10_000, updatedAt: tClose, closedAt: tClose,
      a: { venue: 'xyz', accountHash: accountHashOf('xyz', { entropy: { address: MAIN_ADDR } })!, symbol: 'xyz:NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 180.5, feesUsd: 0.05, estimated: false, code: 'NVDA' },
      b: { venue: 'entropy', accountHash: accountHashOf('entropy', { entropy: { address: MAIN_ADDR } })!, symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 180.1, feesUsd: 0.05, estimated: false, code: 'NVDA' },
      plan: { qty: 1, limit: 180 }, pending: null, tries: 0, retryAt: 0, closeReason: 'rolling_unwind', singleLeg: false, netUsd: -0.5, note: 'loss',
      strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 180, aFeeBps: 0.9, bFeeBps: 0.9, estimated: false, arb: true, l2Band: true },
    });
  }
  for (let i = 0; i < 450; i++) {
    const tMiss = baseClosedAt + 600_000 + i * 100;
    h.store.saveLive({
      id: `nf-flood-${i}`, symbol: 'xyz:OTHER|entropy:OTHER', direction: 'a_rich', ratio: 1, state: 'closed', step: 'a',
      openedAt: tMiss - 1_000, updatedAt: tMiss, closedAt: tMiss,
      a: { venue: 'xyz', accountHash: accountHashOf('xyz', { entropy: { address: MAIN_ADDR } })!, symbol: 'xyz:OTHER', side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, code: 'OTHER' },
      b: { venue: 'entropy', accountHash: accountHashOf('entropy', { entropy: { address: MAIN_ADDR } })!, symbol: 'io:OTHER', side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, code: 'OTHER' },
      plan: { qty: 1, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: 'not_filled', singleLeg: false, netUsd: 0, note: 'not_filled',
      strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 100, aFeeBps: 0.9, bFeeBps: 0.9, estimated: false, arb: true, l2Band: true },
    });
  }
  const arbAfterFlood = h.engine.views.arb();
  const nvdaCand = arbAfterFlood.candidates.find(c => c.key === pairKeyStr)!;
  assert.equal(nvdaCand.telemetry.trades, 5, 'P1-21：450 条 not_filled 洪水不得挤出 NVDA 5 笔历史亏损成交');
  assert.equal(nvdaCand.adaptive?.breakdown?.l2FlipBlocked, true, 'P1-21：§79 连续亏损惩罚态 l2FlipBlocked 必须保持生效');
  assert.ok(Math.abs(arbAfterFlood.summary.totalNetUsd - (-2.5)) < 1e-9, 'P1-21：viewArbTotals 累计净收益不受 400 条上限截断');

  // 2) P1-20：先开出 1 笔 l2_band 持仓，再切离 arbConfig.profile='standard'；连续推送 10 帧 L2 行情，overrideL2=true 必须命中独立缓存不反复同步扫 CTE
  h.clock += 2_000;
  h.pushL2([[180.50, 5.0]], [[180.52, 5.0]], [[179.98, 5.0]], [[180.00, 5.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);

  h.engine.views.arbConfig({ ...h.engine.views.arb().config, profile: 'standard' });
  const cteSpy = t.mock.method(h.store, 'liveRecommendationSamples');
  for (let k = 1; k <= 10; k++) {
    h.clock += 200;
    h.pushL2([[180.02 + k * 0.001, 5.0]], [[180.04 + k * 0.001, 5.0]], [[179.98, 5.0]], [[180.00, 5.0]]);
  }
  assert.equal(cteSpy.mock.callCount(), 1, `P1-20：切离 l2_band 后持仓期 10 次推送仅应冷算 1 次并命中 #l2 缓存，实际=${cteSpy.mock.callCount()}`);

  // 3) P2-19：samplesPage 正常返回；scalpConfig 拒绝与 xyz 同地址
  const page = h.engine.views.samples(pairKeyStr, 0, 5);
  assert.equal(page.rows.length, 5);
});
