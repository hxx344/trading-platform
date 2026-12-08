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
  ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG, EMPTY_ARB_TELEMETRY, computeAdaptiveParams, formatAdaptiveReasons, readArbConfig,
} from '../src/varlighter/arb-adaptive.ts';
import { adaptivePointFromSnapshot } from '../src/varlighter/arb-history.ts';
import type { RegimeStats } from '../src/varlighter/stats.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import { DEPTH_MAX_GAP_MS, HyperliquidStream, type SocketLike } from '../src/varlighter/feeds.ts';
import { computeInvAddBps, directionInventorySign, isAddingInventoryDirection, planL2BandArb } from '../src/varlighter/l2-arb.ts';
import {
  DEFAULT_LIVE_SETTINGS,
  LIVE_EXEC_BRAKES_KEY,
  LIVE_EXEC_KEY,
  LIVE_EXEC_MORE_KEY,
  LIVE_EXEC_STOP_KEY,
  LIVE_SETTINGS_KEY,
} from '../src/varlighter/live.ts';
import { createLiveKeysStore, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { pairKey, type LiveVenue, type PairInfo, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL } from '../src/varlighter/strategy.ts';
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
});

test('HyperliquidStream：l2Book 支持 fast:true 订阅退订一致性并暴露 depthUpdatedAt', () => {
  let clock = T0;
  const sent: Array<{ method: string; subscription?: Record<string, unknown> }> = [];
  let sock!: SocketLike;
  const stream = new HyperliquidStream({
    venue: 'entropy',
    fastDepth: true,
    now: () => clock,
    connect: () => {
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

  // 关闭 fastDepth 时必须用带 fast:true 的原订阅退订再无 fast 重订
  sent.length = 0;
  stream.setFastDepth(false);
  assert.deepEqual(sent[0], { method: 'unsubscribe', subscription: { type: 'l2Book', coin: 'io:NVDA', fast: true } });
  assert.deepEqual(sent[1], { method: 'subscribe', subscription: { type: 'l2Book', coin: 'io:NVDA' } });

  clock += DEPTH_MAX_GAP_MS + 1;
  assert.equal(stream.depthUpdatedAt(1), null, '超过 DEPTH_MAX_GAP_MS 后返回 null');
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
  assert.equal(cfg.l2HedgeMode, 'wide_ioc');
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

  // 虽然 global slippageBps = 15 (标准模式 4×15 = 60 bps 成本底线)，l2_band 免 4×滑点仅计 feeRt + minNet = 3.2 bps
  const rthSnap = computeAdaptiveParams({
    config: cfg, pair: pairOk, regime: 'rth', stats: statsRth, allStats: statsAll, minSamples: 20,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 15, minNetBps: 1 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 1000, funding: { aHourly: 0, bHourly: 0 },
    latestSample: sampleAt(T0, 180, 180), telemetry: EMPTY_ARB_TELEMETRY,
    previous: null, now: T0,
  });
  assert.equal(rthSnap.ready, true);
  assert.equal(rthSnap.breakdown?.costFloorBps, 3.2);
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
        { universe: [{ name: `${isXyz ? 'xyz' : 'io'}:NVDA`, szDecimals: 2, growthMode: 'enabled' }], collateralToken: 0 },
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
    global: { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 20, minNetBps: 1, xyzFeeBps: 0.9, entropyFeeBps: 0.2 },
    symbols: {},
    confirmed: [pairKeyStr],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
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
  const pushL2 = (xyzBids: [number, number][], xyzAsks: [number, number][], ioBids: [number, number][], ioAsks: [number, number][]) => {
    curXyzPx = { bid: xyzBids[0]![0], ask: xyzAsks[0]![0] };
    curIoPx = { bid: ioBids[0]![0], ask: ioAsks[0]![0] };
    const mapLevels = (lvls: [number, number][]) => lvls.map(([px, sz]) => ({ px: String(px), sz: String(sz) }));
    for (const [coin, bids, asks] of [['xyz:NVDA', xyzBids, xyzAsks], ['io:NVDA', ioBids, ioAsks]] as const) {
      const payload = JSON.stringify({ channel: 'l2Book', data: { coin, time: clock, levels: [mapLevels(bids), mapLevels(asks)] } });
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
