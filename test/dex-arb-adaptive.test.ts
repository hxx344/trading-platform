// 自适应套利（docs/dexspread.md 第 37 节）与 XYZ 场所（Hyperliquid HIP-3 `xyz`）全链路单元测试：
// 覆盖目录 growthMode 识别与 10× 拦截、共享单调 nonce、自适应数学与滞后、并发保护 IOC 全周期与单腿恢复、
// 重启 unknown 恢复、unifiedAccount 共享保证金/权益去重、多切片限额与平仓串行、因果回测与 host/read-token 路由。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { addressOf } from '../src/aster/eip712.ts';
import {
  HyperliquidStream, LighterStream, bookDepthNotional, depthSnapshot, effectiveBookDepth, mergeBookSideLevels, type SocketLike,
} from '../src/varlighter/feeds.ts';
import { routeDexTrade, routePage, varLighterViews } from '../src/dex/host.ts';
import { DEX_COMMAND_PATH, DEX_COMMAND_STATUS } from '../src/dex/trade-commands.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';
import { DexOutcomeUnknown, createDexClient } from '../src/dex/ipc.ts';
import { READ_TOKEN_MAX_BYTES, readTokenAllows, readTokenScope } from '../src/read-token.ts';
import { fetchAccount, type AccountSnapshot } from '../src/varlighter/accounts.ts';
import {
  ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG, EMPTY_ARB_TELEMETRY, computeAdaptiveParams, computeSyncedLivePairs, formatAdaptiveReasons, readArbConfig, summarizeArbTelemetry,
  type ArbTelemetryPosition,
} from '../src/varlighter/arb-adaptive.ts';
import {
  adaptivePointFromSnapshot, capArbHistory, replayArbHistory, summarizeArbHistory, toArbReplayPair, type ArbHistoryPoint,
} from '../src/varlighter/arb-history.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import {
  DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_KEY, LIVE_SETTINGS_KEY,
  createLiveTrader, type ArbClipPolicy, type LivePosition, type LiveSettings, type LiveSignal,
} from '../src/varlighter/live.ts';
import { accountHashOf, createLiveKeysStore, keyVenueOf, type LiveKeys } from '../src/varlighter/livekeys.ts';
import {
  COMBOS, DEFAULT_COMBOS, REVIEW_KINDS, comboPairs, hyperliquidCoinOf, isHyperliquidVenue, kindOf, pairKey, parseHyperliquidMarkets, regimeOf,
  type LiveVenue, type MarketSpec, type PairInfo, type Sample,
} from '../src/varlighter/model.ts';
import { ORDER_EXPIRY_MS, cloidOf, createEntropyTrader, createLighterTrader, verifyEntropyAgent, type BatchVenueOrder, type OrderOutcome, type ResolveOutcome, type VenueOrder } from '../src/varlighter/orders.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { VarLighterError } from '../src/varlighter/engine.ts';

const T0 = Date.parse('2026-11-30T15:00:00Z');
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const AGENT_PK = '0x' + '22'.repeat(32);
const AGENT_ADDR = addressOf(AGENT_PK).toLowerCase();
const ALL_KEYS: LiveKeys = {
  lighter: { accountIndex: 101, apiKeyIndex: 4, privateKey: 'aa'.repeat(40) },
  rh: { accountIndex: 102, apiKeyIndex: 4, privateKey: 'bb'.repeat(40) },
  entropy: { address: MAIN_ADDR, privateKey: AGENT_PK },
};

const spec = (venue: LiveVenue, symbol: string, overrides: Partial<MarketSpec> = {}): MarketSpec => ({
  venue,
  symbol,
  name: symbol,
  id: venue === 'xyz' ? 1 : 2,
  mark: 180,
  index: 180,
  fundingHourly: 0.00001,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  takerFeeBps: isHyperliquidVenue(venue) ? 0.9 : 0,
  coin: isHyperliquidVenue(venue) ? hyperliquidCoinOf(venue, symbol) : undefined,
  ...(isHyperliquidVenue(venue) && { growthMode: 'enabled', deployerFeeScale: 1 }),
  ...overrides,
});

const makePair = (a: MarketSpec, b: MarketSpec, ratio = 1): PairInfo => ({
  key: pairKey({ venue: a.venue, symbol: a.symbol }, { venue: b.venue, symbol: b.symbol }, ratio),
  a: { venue: a.venue, symbol: a.symbol, market: a },
  b: { venue: b.venue, symbol: b.symbol, market: b },
  ratio,
  symbol: a.symbol,
  name: a.symbol,
  kind: 'equity',
  identity: 'verified',
  gapBps: 0,
  custom: false,
  note: '',
});

const sampleAt = (t: number, aMid: number, bMid: number, extra: Partial<Sample> = {}): Sample => ({
  symbol: 'xyz:NVDA|entropy:NVDA',
  t,
  receivedAt: t,
  decisionAt: t,
  captureKind: 'decision',
  regime: 'rth',
  ratio: 1,
  aAt: t, aMark: aMid, aIndex: aMid, aFunding: 0.00001,
  aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.015, aAsk1k: aMid + 0.015, aBid100k: aMid - 0.05, aAsk100k: aMid + 0.05,
  aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
  bAt: t, bMark: bMid, bIndex: bMid, bFunding: 0.00001,
  bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.015, bAsk1k: bMid + 0.015, bBid100k: bMid - 0.05, bAsk100k: bMid + 0.05,
  bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
  ...extra,
});

test('xyz 目录 growthMode 识别、组合配对、账户指纹映射与只读共享', () => {
  assert.ok(COMBOS.includes('xyz|entropy') && COMBOS.includes('lighter|xyz'));
  assert.equal(keyVenueOf('xyz'), 'entropy');
  assert.equal(keyVenueOf('entropy'), 'entropy');
  assert.notEqual(accountHashOf('xyz', { entropy: { address: MAIN_ADDR } }), accountHashOf('entropy', { entropy: { address: MAIN_ADDR } }));

  const xyzRaw = [
    {
      universe: [
        { name: 'xyz:NVDA', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled' },
        { name: 'xyz:GOLD', szDecimals: 2, deployerFeeScale: '1', growthMode: 'disabled' },
      ],
      collateralToken: 0,
    },
    [
      { markPx: '182.10', oraclePx: '182.05', funding: '0.000012' },
      { markPx: '2650.0', oraclePx: '2650.0', funding: '0.000010' },
    ],
  ];
  const xyzMarkets = parseHyperliquidMarkets(xyzRaw, 'xyz');
  assert.equal(xyzMarkets.length, 2);
  assert.equal(xyzMarkets[0]!.venue, 'xyz');
  assert.equal(xyzMarkets[0]!.coin, 'xyz:NVDA');
  assert.equal(xyzMarkets[0]!.growthMode, 'enabled');
  assert.equal(xyzMarkets[0]!.takerFeeBps, 0.9);
  assert.equal(xyzMarkets[1]!.growthMode, 'disabled');
  assert.equal(xyzMarkets[1]!.takerFeeBps, 9);

  const ioMarkets = [spec('entropy', 'NVDA'), spec('entropy', 'GOLD', { mark: 2650, growthMode: 'disabled', takerFeeBps: 9 })];
  const paired = comboPairs('xyz|entropy', xyzMarkets, ioMarkets);
  assert.equal(paired.length, 2);
  assert.equal(paired.every(item => item.identity === 'review'), true, '含 XYZ 的组合初始规格待确认');
});

test('Hyperliquid io 与 xyz 并发下单共享单调递增 nonce', async () => {
  let lastNonce = 0;
  const fixedNow = () => 1_796_000_000_000;
  const nextHlNonce = () => (lastNonce = Math.max(lastNonce + 1, fixedNow()));
  const observedNonces: { dexAsset: number; nonce: number }[] = [];

  const mockFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
    if (body.type === 'userRole') return Response.json({ role: 'agent', data: { user: MAIN_ADDR } });
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, validUntil: fixedNow() + 86_400_000 }]);
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    const action = body.action as { orders?: { a: number }[] } | undefined;
    observedNonces.push({ dexAsset: action?.orders?.[0]?.a ?? -1, nonce: Number(body.nonce) });
    return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '1', avgPx: '180.0' } }] } } });
  };

  const ioTrader = createEntropyTrader({ key: ALL_KEYS.entropy!, dex: 'io', nextNonce: nextHlNonce, fetchImpl: mockFetch, now: fixedNow });
  const xyzTrader = createEntropyTrader({ key: ALL_KEYS.entropy!, dex: 'xyz', nextNonce: nextHlNonce, fetchImpl: mockFetch, now: fixedNow });

  const [r1, r2] = await Promise.all([
    ioTrader.place({ market: spec('entropy', 'NVDA', { id: 2 }), side: 'buy', qty: 1, limit: 181, reduceOnly: false, clientId: 10 }, () => new AbortController().signal),
    xyzTrader.place({ market: spec('xyz', 'NVDA', { id: 1 }), side: 'sell', qty: 1, limit: 179, reduceOnly: false, clientId: 11 }, () => new AbortController().signal),
  ]);
  assert.equal(r1.kind, 'done');
  assert.equal(r2.kind, 'done');
  assert.equal(observedNonces.length, 2);
  assert.equal(observedNonces[0]!.nonce === 1_796_000_000_000 || observedNonces[1]!.nonce === 1_796_000_000_000, true);
  assert.notEqual(observedNonces[0]!.nonce, observedNonces[1]!.nonce, '同毫秒并发 nonce 绝不碰撞');
  assert.equal(Math.max(observedNonces[0]!.nonce, observedNonces[1]!.nonce) - Math.min(observedNonces[0]!.nonce, observedNonces[1]!.nonce), 1);
  assert.equal(ORDER_EXPIRY_MS.xyz, ORDER_EXPIRY_MS.entropy);
});

test('computeAdaptiveParams 覆盖 growthMode 拦截、成本底线、资金费非对称、过冲平仓、冲击缩量与 EMA 平滑', () => {
  const pairOk = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const pairNoGrowth = makePair(spec('xyz', 'GOLD', { growthMode: 'disabled' }), spec('entropy', 'GOLD', { growthMode: 'disabled' }));

  const blocked = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair: pairNoGrowth, regime: 'all',
    stats: { regime: 'all', samples: 200, median: 0, mean: 0, sigma: 8, std: 9, p05: -10, p25: -4, p75: 4, p95: 12, costMedian: 2, halfLifeMin: 20, crossingsPerDay: 10, opportunityShare: 0.2, deviation75: 6, deviation90: 14, deviation95: 18 },
    allStats: null, minSamples: 60, fees: { aFeeBps: 4.5, bFeeBps: 4.5 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(blocked.ready, false);
  assert.match(blocked.blockedReason ?? '', /非 growthMode 合约/);

  // 顺风/逆风资金费 + 快回归（halfLifeMin=25, crossings=8） + 高 1k 冲击 + 遥测惩罚
  const latestWithImpact = sampleAt(T0, 180, 180, {
    aBid1k: 179.85, aAsk1k: 180.15, bBid1k: 179.92, bAsk1k: 180.08, // 较 0 档额外 > 4 bps 冲击
  });
  const badTelemetryPos: ArbTelemetryPosition = {
    symbol: pairOk.key, openedAt: T0 - 300_000, updatedAt: T0 - 100_000, closedAt: T0 - 100_000, closeReason: 'single_leg', singleLeg: true, netUsd: -2,
    a: { qty: 1, entryQuote: 180, exitQty: 1 }, b: { qty: 0, exitQty: 0 }, plan: { qty: 1, limit: 180 },
    orders: [
      { role: 'openA', filledQty: 1, slippageBps: 4, confirmAt: T0 - 299_000 },
      { role: 'openA', filledQty: 1, slippageBps: 4, confirmAt: T0 - 250_000 },
      { role: 'openA', filledQty: 1, slippageBps: 4, confirmAt: T0 - 200_000 },
    ],
    strategy: { notionalUsd: 500 },
  };
  const telemetry = summarizeArbTelemetry([
    badTelemetryPos,
    { ...badTelemetryPos, openedAt: T0 - 80_000, updatedAt: T0 - 50_000, closedAt: T0 - 50_000, singleLeg: false, netUsd: 0.4, b: { qty: 1, exitQty: 1 } },
    { ...badTelemetryPos, openedAt: T0 - 40_000, updatedAt: T0 - 10_000, closedAt: T0 - 10_000, singleLeg: false, netUsd: 0.5, b: { qty: 1, exitQty: 1 } },
  ], pairOk.key, T0 - 86_400_000, T0);
  assert.ok((telemetry.singleLegRate ?? 0) > 0.3);

  const first = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair: pairOk, regime: 'rth',
    stats: { regime: 'rth', samples: 300, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 5, p95: 13, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 6, deviation90: 15, deviation95: 19 },
    allStats: null, minSamples: 60, fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500,
    funding: { aHourly: 0.00025, bHourly: 0.00005 }, // hourlyCarryRich = +2 bps/h -> 卖A收资金费，entryBpsRich < entryBpsCheap
    latestSample: latestWithImpact, telemetry, previous: null, now: T0,
  });
  assert.equal(first.ready, true);
  assert.ok(first.entryBpsRich < first.entryBpsCheap, '顺资金费方向入场阈值应更低');
  assert.ok(first.exitBpsRich < 0 && first.exitBpsCheap < 0, '快回归启用过冲平仓 exitBps < 0');
  assert.ok(first.clipUsd < 500, '高 1k 冲击与高单腿率自动缩小单笔切片');

  // EMA 平滑滞后防抖动
  const next = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair: pairOk, regime: 'rth',
    stats: { regime: 'rth', samples: 300, median: 0, mean: 0, sigma: 18, std: 20, p05: -20, p25: -8, p75: 12, p95: 25, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 15, deviation90: 36, deviation95: 42 },
    allStats: null, minSamples: 60, fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0.00025, bHourly: 0.00005 },
    latestSample: latestWithImpact, telemetry, previous: first, now: T0 + 300_000,
  });
  assert.ok(next.entryBpsRich - first.entryBpsRich <= 2.5 + 1e-9, '单次更新受 EMA ±2.5 bps 步长约束');
  assert.equal(first.breakdown?.minNetBps, 3);
  assert.equal(first.breakdown?.fastReversion, true);
  assert.equal(first.breakdown?.halfLifeMin, 25);
  assert.equal(first.breakdown?.singleLegPenaltyBps, 2);
  assert.ok(typeof first.breakdown?.devBlendBps === 'number' && typeof first.breakdown?.sigmaBps === 'number');

  // 历史快照经 adaptivePointFromSnapshot 与 formatAdaptiveReasons 还原出的说明应与实时快照 reasons 严格一致
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const nextPoint = adaptivePointFromSnapshot({ snap: next, smoothed: true });
  assert.deepEqual(
    formatAdaptiveReasons({
      costFloorBps: nextPoint.costFloorBps!,
      halfBookBps: round1((nextPoint.bookCostBps ?? 0) / 2),
      feeRoundTripBps: nextPoint.feeRoundTripBps ?? 0,
      slip4xBps: round1(4 * (nextPoint.effSlippageBps ?? 0)),
      minNetBps: nextPoint.minNetBps!,
      statTargetBps: nextPoint.statTargetBps!,
      devBlendBps: nextPoint.devBlendBps,
      sigmaBps: nextPoint.sigmaBps,
      halfLifeMin: nextPoint.halfLifeMin,
      fastReversion: nextPoint.fastReversion,
      samples: nextPoint.samples,
      hourlyCarryRichBps: nextPoint.hourlyCarryRichBps ?? 0,
      fundingTiltRichBps: nextPoint.fundingTiltRichBps ?? 0,
      fundingTiltCheapBps: nextPoint.fundingTiltCheapBps ?? 0,
      telemetryAdjBps: nextPoint.telemetryAdjBps ?? 0,
      singleLegPenaltyBps: nextPoint.singleLegPenaltyBps,
      impact1kBps: nextPoint.impact1kBps,
      clipUsd: nextPoint.clipUsd,
      fillRatePct: nextPoint.fillRatePct,
      iocSlippageBps: nextPoint.iocSlippageBps,
      smoothed: Boolean(nextPoint.smoothed),
    }),
    next.reasons,
    '历史点还原的拆解说明应与实时快照 reasons 逐字一致',
  );

  // 低成交率场景（sentCount >= 5 且 fillRate < 0.7）校验 fillRatePct 与自适应放宽滑点往返
  const lowFillSnap = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair: pairOk, regime: 'rth',
    stats: { regime: 'rth', samples: 300, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 5, p95: 13, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 6, deviation90: 15, deviation95: 19 },
    allStats: null, minSamples: 60, fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: latestWithImpact,
    telemetry: { ...telemetry, sentCount: 5, filledCount: 3, fillRate: 0.6 }, previous: first, now: T0 + 600_000,
  });
  assert.equal(lowFillSnap.breakdown?.fillRatePct, 60);
  const lowFillPt = adaptivePointFromSnapshot({ snap: lowFillSnap, smoothed: true });
  assert.equal(lowFillPt.fillRatePct, 60);
  assert.ok(lowFillSnap.reasons.some(r => r.includes('近期成交率 60%')));
  assert.deepEqual(
    formatAdaptiveReasons({
      costFloorBps: lowFillPt.costFloorBps!,
      halfBookBps: round1((lowFillPt.bookCostBps ?? 0) / 2),
      feeRoundTripBps: lowFillPt.feeRoundTripBps ?? 0,
      slip4xBps: round1(4 * (lowFillPt.effSlippageBps ?? 0)),
      minNetBps: lowFillPt.minNetBps!,
      statTargetBps: lowFillPt.statTargetBps!,
      devBlendBps: lowFillPt.devBlendBps,
      sigmaBps: lowFillPt.sigmaBps,
      halfLifeMin: lowFillPt.halfLifeMin,
      fastReversion: lowFillPt.fastReversion,
      samples: lowFillPt.samples,
      hourlyCarryRichBps: lowFillPt.hourlyCarryRichBps ?? 0,
      fundingTiltRichBps: lowFillPt.fundingTiltRichBps ?? 0,
      fundingTiltCheapBps: lowFillPt.fundingTiltCheapBps ?? 0,
      telemetryAdjBps: lowFillPt.telemetryAdjBps ?? 0,
      singleLegPenaltyBps: lowFillPt.singleLegPenaltyBps,
      impact1kBps: lowFillPt.impact1kBps,
      clipUsd: lowFillPt.clipUsd,
      fillRatePct: lowFillPt.fillRatePct,
      iocSlippageBps: lowFillPt.iocSlippageBps,
      smoothed: Boolean(lowFillPt.smoothed),
    }),
    lowFillSnap.reasons,
  );

  // minQuote 下限拦截
  const floorBlocked = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, clipUsd: 12 }, pair: makePair(spec('xyz', 'NVDA', { minQuote: 20 }), spec('entropy', 'NVDA')),
    regime: 'rth', stats: { regime: 'rth', samples: 300, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 5, p95: 13, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 6, deviation90: 15, deviation95: 19 },
    allStats: null, minSamples: 60, fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(floorBlocked.ready, false);
  assert.match(floorBlocked.blockedReason ?? '', /低于两腿最小下单额/);
});

test('实盘状态机：parallel_ioc 双腿并发、B 腿先成/A 未成对称回补与不翻转主腿、重启 unknown 恢复、unifiedAccount 与多切片', async t => {
  const pair = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const clipPolicy: ArbClipPolicy = { isArb: true, maxClipsPerPair: 3, maxPairNotionalUsd: 600, clipCooldownMs: 3_000 };

  function makeLiveHarness(accountMode: 'unifiedAccount' | 'disabled' = 'unifiedAccount', autoSizeByBalance = false) {
    const dir = makeTempDir('dex-arb-live-');
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { store.close(); removeTempDir(dir); });
    const s = {
      clock: T0,
      available: { lighter: 1000, rh: 1000, entropy: 500, xyz: 500 } as Record<LiveVenue, number>,
      quotes: new Map<string, { bid: number; ask: number }>([
        ['xyz:NVDA', { bid: 180.50, ask: 180.52 }],
        ['entropy:NVDA', { bid: 179.99, ask: 180.01 }],
      ]),
      book: new Map<string, number>(),
      place: { lighter: [], rh: [], entropy: [], xyz: [] } as Record<LiveVenue, ((order: VenueOrder) => OrderOutcome)[]>,
      resolve: { lighter: [], rh: [], entropy: [], xyz: [] } as Record<LiveVenue, ResolveOutcome[]>,
      sent: [] as { venue: LiveVenue; symbol: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; clientId: number; at: number }[],
      inFlight: { lighter: 0, rh: 0, entropy: 0, xyz: 0 },
      maxConcurrent: 0,
      saveIntentCalls: 0,
      onBeforeSend: null as ((venue: LiveVenue, order: VenueOrder) => Promise<void> | void) | null,
    };
    const origSaveIntent = store.saveLiveIntent?.bind(store);
    if (origSaveIntent) {
      store.saveLiveIntent = (...args) => { s.saveIntentCalls++; return origSaveIntent(...args); };
    }
    const traderFor = (venue: LiveVenue) => ({
      async place(order: VenueOrder): Promise<OrderOutcome> {
        try {
          if (s.onBeforeSend) await s.onBeforeSend(venue, order);
          order.beforeSend?.();
        } catch (err) {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: err instanceof Error ? err.message : String(err), confirmSource: 'sync', confirmAt: s.clock };
        }
        s.inFlight[venue]++;
        s.maxConcurrent = Math.max(s.maxConcurrent, s.inFlight.xyz + s.inFlight.entropy);
        s.sent.push({ venue, symbol: order.market.coin!, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, clientId: order.clientId, at: s.clock });
        await new Promise(r => setImmediate(r));
        s.inFlight[venue]--;
        const fn = s.place[venue].shift();
        const outcome: OrderOutcome = fn ? fn(order) : { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled', confirmSource: 'sync', confirmAt: s.clock };
        if (outcome.kind === 'done' && outcome.filledQty > 0) {
          const bk = `${venue}:${order.market.coin!}`;
          s.book.set(bk, Math.round(((s.book.get(bk) ?? 0) + (order.side === 'buy' ? 1 : -1) * outcome.filledQty) * 1e8) / 1e8);
        }
        return outcome;
      },
      async resolve() {
        return s.resolve[venue].shift() ?? { kind: 'absent', reason: '交易所查无此单' };
      },
    });
    const boot = () => createLiveTrader({
      store, now: () => s.clock, log: () => {},
      keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
      trader: venue => traderFor(venue),
      venueProblem: () => null,
      pairOf: key => key === pair.key ? pair : undefined,
      quote: info => { const q = s.quotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: s.clock, changedAt: s.clock - 1_000 } : null; },
      takerFeeBps: () => 0.2,
      account: venue => ({
        at: s.clock,
        snapshot: {
          collateral: s.available[venue], available: s.available[venue], accountMode,
          positions: [...s.book].filter(([k, size]) => k.startsWith(`${venue}:`) && Math.abs(size) > 1e-9).map(([k, size]) => ({ symbol: k.slice(venue.length + 1), size, valueUsd: Math.abs(size) * 180 })),
        },
      }),
      readAccount: async venue => ({
        collateral: s.available[venue], available: s.available[venue], accountMode,
        positions: [...s.book].filter(([k, size]) => k.startsWith(`${venue}:`) && Math.abs(size) > 1e-9).map(([k, size]) => ({ symbol: k.slice(venue.length + 1), size, valueUsd: Math.abs(size) * 180 })),
      }),
      signalFor: () => new AbortController().signal,
    });
    store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, hedgeWaitSec: 2, hedgeRetryMs: 200, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, autoSizeByBalance }, s.clock);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { perTradeUsd: 600, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, s.clock);
    return { s, store, boot };
  }

  const arbSig = (notionalUsd: number): LiveSignal => ({
    direction: 'a_rich', notionalUsd, signalAt: T0, openMode: 'parallel_ioc', iocSlippageBps: 15, clipPolicy,
    check: { entryBps: 5, exitBps: -2, stopBps: 80, slippageBps: 1, minNetBps: 1 },
    strategy: { entrySpread: 28, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, rules: { exitBps: -2, stopBps: 80, maxHoldMinutes: 60 } },
  });
  const sample = sampleAt(T0, 180.51, 180.0);

  // 1) 并发双成、单事务落两笔 pending、2x unifiedAccount 共享保证金校验（禁止缩量拦截 + 允许缩量自动缩小） + venueInUse('entropy')
  {
    const autoH = makeLiveHarness('unifiedAccount', true);
    const autoLive = autoH.boot();
    const scaled = autoLive.prepare(pair, arbSig(300), sample);
    assert.equal(typeof scaled, 'function', '开启余额缩量时自动将 300 缩容到 250 以内放行');
    (scaled as () => void)();
    await autoLive.idle();
    assert.equal(autoLive.active()[0]!.strategy?.notionalUsd, 237);

    const h = makeLiveHarness('unifiedAccount', false);
    const live = h.boot();
    // 可用 500 -> dual leg under unifiedAccount => cap = 500/2 = 250; 请求 300 应拦截！
    const tooBig = live.prepare(pair, arbSig(300), sample);
    assert.equal(typeof tooBig, 'string');
    assert.match(tooBig as string, /Hyperliquid 统一账户共享可用余额/);

    const ok1 = live.prepare(pair, arbSig(180), sample);
    assert.equal(typeof ok1, 'function');
    (ok1 as () => void)();
    await live.idle();
    assert.equal(h.s.maxConcurrent, 2, 'parallel_ioc 同刻并发发出 xyz + entropy 两笔 IOC');
    assert.equal(h.s.saveIntentCalls, 1, '双笔 pending 仅需单次原子事务');
    assert.equal(live.active().length, 1);
    assert.equal(live.active()[0]!.state, 'open');
    assert.equal(live.venueInUse('entropy'), true, '持有 xyz 仓位时阻止删除 entropy 凭据');

    // 2) 多切片规则：提足共享可用后，冷却期内拒加仓；过冷却后允许同向加第2笔
    h.s.available.xyz = 1000;
    h.s.available.entropy = 1000;
    assert.match(String(live.prepare(pair, arbSig(180), sample)), /加仓间隔冷却中/);
    h.s.clock += 3_100;
    const ok2 = live.prepare(pair, arbSig(180), sampleAt(h.s.clock, 180.51, 180.0));
    assert.equal(typeof ok2, 'function');
    (ok2 as () => void)();
    await live.idle();
    assert.equal(live.active().length, 2);

    // 3) 兄弟切片平仓串行：第1笔平仓返回 unknown 在途，第2笔平仓须等第1笔查清再发
    const [pos1, pos2] = live.active() as [LivePosition, LivePosition];
    h.s.quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
    h.s.place.xyz.push(() => ({ kind: 'unknown', reason: 'timeout' }));
    live.signalClosePosition(pos1.id, 'revert', h.s.clock);
    await live.idle();
    assert.ok(pos1.pending || pos1.pendingB, 'pos1 仍有在途单');
    const sentBeforePos2 = h.s.sent.length;
    live.signalClosePosition(pos2.id, 'revert', h.s.clock);
    await live.idle();
    assert.equal(h.s.sent.length, sentBeforePos2, 'pos1 在途时 pos2 不发平仓单');

    // pos1 查单确认全平后，pos2 再发平仓单（resolvePending 首次查单须间隔 >= 2000ms）
    h.s.resolve.xyz.push({ kind: 'done', filledQty: pos1.pending?.qty ?? 1, avgPrice: 180.5, note: 'resolved', confirmSource: 'rest', confirmAt: h.s.clock + 200 });
    h.s.clock += 2_500;
    live.tick();
    await live.idle();
    h.s.clock += 300;
    live.tick();
    await live.idle();
    assert.equal(live.active().length, 0);
  }

  // 4) B 腿全成 / A 腿零成交：对称以 B 为主腿尝试补 A，A 仍未成时反向平 B（且在半平仓平局时维持 leadName='b' 不翻转）
  {
    const h = makeLiveHarness('disabled'); // 分账模式下 500 允许单腿<=500
    const live = h.boot();
    // open: xyz(a)=0, entropy(b)=filled(1.0); settle hedge retry xyz=0 -> flatten entropy(b): first flatten fills 0.6 (leaves bRem=0.4, aRem=0, B continues!), second fills 0.4
    h.s.place.xyz.push(
      () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc miss', confirmSource: 'sync', confirmAt: h.s.clock }),
      () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'hedge miss', confirmSource: 'sync', confirmAt: h.s.clock + 10 }),
    );
    h.s.place.entropy.push(
      o => ({ kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'b filled', confirmSource: 'sync', confirmAt: h.s.clock }),
      () => ({ kind: 'done', filledQty: 0.6, avgPrice: 179.95, note: 'flatten part 1', confirmSource: 'sync', confirmAt: h.s.clock + 20 }),
      () => ({ kind: 'done', filledQty: 0.4, avgPrice: 179.94, note: 'flatten part 2', confirmSource: 'sync', confirmAt: h.s.clock + 2_500 }),
    );
    const fn = live.prepare(pair, arbSig(180), sample) as () => void;
    fn();
    await live.idle();
    // Wait out hedgeWaitSec (2s) so settle stops retrying A and flattens B
    h.s.clock += 2_500;
    live.tick();
    await live.idle();
    h.s.clock += 2_500;
    live.tick();
    await live.idle();
    assert.equal(live.active().length, 0);
    const closed = h.store.liveClosed(10)[0]!;
    assert.equal(closed.closeReason, 'single_leg');
    assert.equal(closed.singleLeg, true);
    assert.equal(h.s.book.get('entropy:io:NVDA') ?? 0, 0, 'B 腿净持仓平清为零');
  }

  // 5) 进程重启恢复并发双 unknown：查单核清后顺利转 open
  {
    const h = makeLiveHarness('disabled');
    let live = h.boot();
    h.s.place.xyz.push(() => ({ kind: 'unknown', reason: 'crash' }));
    h.s.place.entropy.push(() => ({ kind: 'unknown', reason: 'crash' }));
    (live.prepare(pair, arbSig(180), sample) as () => void)();
    await live.idle();
    assert.ok(live.active()[0]!.pending && live.active()[0]!.pendingB, '两笔并发意图同时保留在 pending & pendingB');

    // 重启状态机
    live = h.boot();
    h.s.resolve.xyz.push({ kind: 'done', filledQty: 1, avgPrice: 180.5, note: 'rest fill', confirmSource: 'rest', confirmAt: h.s.clock + 100 });
    h.s.resolve.entropy.push({ kind: 'done', filledQty: 1, avgPrice: 180.0, note: 'rest fill', confirmSource: 'rest', confirmAt: h.s.clock + 100 });
    h.s.clock += 2_500;
    live.tick();
    await live.idle();
    assert.equal(live.active()[0]!.state, 'open', '重启后双查单恢复为 open');
  }

  // 6) parallel_ioc beforeSend 复核超信号延时拦截，且 committedSinceRead 取最新 openA 确认时间
  {
    const h = makeLiveHarness('unifiedAccount', false);
    const live = h.boot();
    live.update({ exec: { openSignalMaxLagMs: 100 } }, () => true);
    let shifted = false;
    h.s.onBeforeSend = () => {
      if (!shifted) { shifted = true; h.s.clock += 200; }
    };
    const fn = live.prepare(pair, { ...arbSig(180), signalAt: h.s.clock }, sampleAt(h.s.clock, 180.51, 180.0)) as () => void;
    assert.equal(typeof fn, 'function');
    fn();
    await live.idle();
    assert.equal(h.s.sent.length, 0, 'beforeSend 检查超出 openSignalMaxLagMs 后双腿不发单');
    assert.equal(live.active().length, 0);
    assert.equal(h.store.liveClosed(10)[0]?.closeReason, 'not_filled');

    // 第 1 次未成 confirmAt < readAt，第 2 次 retry confirmAt >= readAt：committedSinceRead 应取最新 confirmAt 计入占用保证金
    const hc = makeLiveHarness('disabled', false);
    const readAt = hc.s.clock;
    hc.store.saveLive({
      id: 'l-retry-open', symbol: pair.key, paperId: 'p-retry', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
      openedAt: readAt - 10_000, updatedAt: readAt, closedAt: null,
      a: { venue: 'xyz', accountHash: accountHashOf('xyz', ALL_KEYS)!, symbol: 'xyz:NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: pair.a.market, code: 'NVDA' },
      b: { venue: 'entropy', accountHash: accountHashOf('entropy', ALL_KEYS)!, symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: pair.b.market, code: 'NVDA' },
      plan: { qty: 1, limit: 180.5 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { notionalUsd: 200, entrySpread: 28, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true, clipPolicy },
      orders: [
        { role: 'openA', leg: 'a', venue: 'xyz', side: 'sell', clientId: 1, qty: 1, filledQty: 0, expectedPrice: 180.5, limitPrice: 180.4, avgPrice: null, slippageBps: null, signalAt: null, sentAt: readAt - 6_000, ackAt: null, confirmAt: readAt - 5_000, confirmSource: 'sync', status: 'miss' },
        { role: 'openA', leg: 'a', venue: 'xyz', side: 'sell', clientId: 2, qty: 1, filledQty: 1, expectedPrice: 180.5, limitPrice: 180.4, avgPrice: 180.5, slippageBps: 0, signalAt: null, sentAt: readAt - 100, ackAt: null, confirmAt: readAt, confirmSource: 'sync', status: 'filled' },
      ],
    });
    const hcLive = hc.boot();
    const blockedRetry = hcLive.prepare(pair, arbSig(400), sampleAt(readAt, 180.51, 180.0));
    assert.equal(typeof blockedRetry, 'string');
    assert.match(blockedRetry as string, /可用余额 300\.00 不足单笔金额 400/);

    // 6b) settle 阶段单腿补救 sendHedge 不受开仓 beforeSend 校验误拦（超时 + 价差收敛但仍在 hedgeLimit 内）
    const hHedge = makeLiveHarness('disabled', false);
    const liveHedge = hHedge.boot();
    liveHedge.update({ exec: { openSignalMaxLagMs: 100, hedgeWaitSec: 2, hedgeRetryMs: 200 } }, () => true);
    hHedge.s.place.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'a filled', confirmSource: 'sync', confirmAt: hHedge.s.clock }));
    hHedge.s.place.entropy.push(
      () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'b miss', confirmSource: 'sync', confirmAt: hHedge.s.clock }),
      () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'b retry 1 miss', confirmSource: 'sync', confirmAt: hHedge.s.clock }),
    );
    (liveHedge.prepare(pair, { ...arbSig(180), signalAt: hHedge.s.clock }, sampleAt(hHedge.s.clock, 180.51, 180.0)) as () => void)();
    await liveHedge.idle();
    assert.equal(liveHedge.active()[0]!.state, 'opening');
    // 超过开仓信号有效期且盘口价差已收窄到低于入场线（但 B 腿卖一仍在 hedgeLimit 范围内）
    hHedge.s.clock += 500;
    hHedge.s.quotes.set('xyz:NVDA', { bid: 180.01, ask: 180.03 });
    hHedge.s.quotes.set('entropy:NVDA', { bid: 180.00, ask: 180.02 });
    await liveHedge.drive();
    assert.equal(liveHedge.active()[0]!.state, 'open', 'settle sendHedge 不被开仓条件拦下，单腿补救成功');
    assert.equal(liveHedge.active()[0]!.singleLeg, false);

    // 6c) parallel_ioc 腿 1 已通过 beforeSend 后耗时超限/行情微变，腿 2 不再因 openGuard 误放弃并发对冲
    const hRace = makeLiveHarness('disabled', false);
    const liveRace = hRace.boot();
    liveRace.update({ exec: { openSignalMaxLagMs: 100 } }, () => true);
    hRace.s.onBeforeSend = async venue => {
      if (venue === 'entropy') {
        await new Promise(r => setTimeout(r, 15));
        hRace.s.clock += 200;
      }
    };
    const raceFn = liveRace.prepare(pair, { ...arbSig(180), signalAt: hRace.s.clock }, sampleAt(hRace.s.clock, 180.51, 180.0)) as () => void;
    raceFn();
    await liveRace.idle();
    assert.equal(hRace.s.sent.length, 2, '首腿已跨过 beforeSend 后，兄弟腿继续发单不制造额外单腿');
    assert.equal(liveRace.active()[0]?.state, 'open');
  }

  // 7) 兄弟切片转入 stuck（仍留 pending）后，不阻塞正常兄弟切片的回归/止损平仓
  {
    const h = makeLiveHarness('disabled', false);
    const live = h.boot();
    (live.prepare(pair, arbSig(180), sample) as () => void)();
    await live.idle();
    h.s.clock += 3_100;
    (live.prepare(pair, arbSig(180), sampleAt(h.s.clock, 180.51, 180.0)) as () => void)();
    await live.idle();
    const [pos1, pos2] = live.active() as [LivePosition, LivePosition];
    h.s.quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
    h.s.place.xyz.push(() => ({ kind: 'unknown', reason: 'stuck timeout' }));
    live.signalClosePosition(pos1.id, 'revert', h.s.clock);
    await live.idle();
    assert.ok(pos1.pending || pos1.pendingB);
    h.s.resolve.xyz.push({ kind: 'unknown', reason: 'exchange 502' });
    h.s.clock += 16 * 60_000;
    await live.drive();
    assert.equal(pos1.state, 'stuck');
    assert.ok(pos1.pending || pos1.pendingB, 'stuck 持仓保留未决意图供人工核对');

    h.s.quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
    live.signalClosePosition(pos2.id, 'revert', h.s.clock);
    await live.idle();
    assert.deepEqual(live.active().map(p => [p.id, p.state]), [[pos1.id, 'stuck']], 'stuck 兄弟不阻塞 pos2 正常平仓');
  }
});

test('accountsView 统一账户去重、分账模式独立合计、strategyProblem arb 分支与 host/read-token 端点', async t => {
  const dir = makeTempDir('dex-arb-engine-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  let closeOwner: { close(): void } = store;
  t.after(() => { closeOwner.close(); removeTempDir(dir); });

  let clock = T0;
  let mode: 'unifiedAccount' | 'disabled' = 'unifiedAccount';
  let xyzGrowthMode: 'enabled' | 'disabled' = 'enabled';
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.includes('/orderBookDetails')) {
      return Response.json({ code: 200, order_book_details: [{ symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_quote_amount: '10', taker_fee: '0', mark_price: '180' }] });
    }
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      const gm = dex === 'xyz' ? xyzGrowthMode : 'enabled';
      return Response.json([
        { universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: gm }], collateralToken: 0 },
        [{ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' }],
      ]);
    }
    if (body.type === 'userAbstraction') return Response.json(mode);
    if (body.type === 'spotClearinghouseState') {
      return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '500.0', hold: '20.0' }] });
    }
    if (body.type === 'clearinghouseState') {
      const isXyz = body.dex === 'xyz';
      return Response.json({
        marginSummary: { accountValue: isXyz ? '150.0' : '350.0', totalMarginUsed: isXyz ? '10.0' : '20.0' },
        withdrawable: isXyz ? '140.0' : '330.0',
        assetPositions: [{ type: 'oneWay', position: { coin: `${body.dex}:NVDA`, szi: isXyz ? '1' : '-1', positionValue: '180', entryPx: '180', unrealizedPnl: isXyz ? '2.0' : '3.0' } }],
      });
    }
    if (body.type === 'userRole') return Response.json({ role: 'agent', data: { user: MAIN_ADDR } });
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, name: 'test', validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') {
      return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10 },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'] }, clock);
  store.addSamples(Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0, 180.0)));

  const engine = createVarLighterEngine({
    store,
    fetchImpl: fetchImpl as typeof fetch,
    now: () => clock,
    signerProblem: () => null,
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  closeOwner = engine;

  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  await engine.refreshAccounts(() => new AbortController().signal);

  const unifiedView = engine.views.accounts();
  const xyzVenue = unifiedView.venues.find(v => v.venue === 'xyz')!;
  const entVenue = unifiedView.venues.find(v => v.venue === 'entropy')!;
  assert.equal(xyzVenue.sharedMarginWith, 'entropy');
  assert.equal(entVenue.sharedMarginWith, undefined);
  assert.equal(unifiedView.totals.equityUsd, 500, 'unifiedAccount 下不重复加倍共享 USDC 权益');
  assert.equal(unifiedView.totals.availableUsd, 480, 'unifiedAccount 下不重复加倍可用余额');
  assert.equal(unifiedView.totals.marginUsedUsd, 30, '各 sub-dex 已用保证金正常合并');
  assert.equal(unifiedView.totals.unrealizedPnlUsd, 5, '各 sub-dex 未实现盈亏正常合并');

  // 切为 disabled（分账模式）时应正常累加两边账户权益与可用
  mode = 'disabled';
  clock += 10_000;
  await engine.refreshAccounts(() => new AbortController().signal);
  const separateSnap = await fetchAccount(fetchImpl as typeof fetch, new AbortController().signal, 'xyz', { entropy: { address: MAIN_ADDR } });
  assert.equal(separateSnap.accountMode, 'disabled');
  const sepView = engine.views.accounts();
  assert.equal(sepView.venues.find(v => v.venue === 'xyz')!.sharedMarginWith, undefined);
  assert.equal(sepView.totals.equityUsd, 500, '分账模式下合计 xyz(150) + entropy(350)');
  assert.equal(sepView.totals.availableUsd, 470, '分账模式下合计 xyz(140) + entropy(330)');

  // host 路由与 read-token 校验
  const holder = { engine, error: null };
  const views = varLighterViews(holder);
  const getRes = await routePage(views, { method: 'GET', path: 'arb', query: [], body: undefined }, () => {});
  assert.equal(getRes.status, 200);
  const postRes = await routePage(views, { method: 'POST', path: 'arb/config', query: [], body: { clipUsd: 650 } }, () => {});
  assert.equal(postRes.status, 200);
  assert.equal(engine.views.arb().config.clipUsd, 650);

  const btRes = await routePage(views, { method: 'POST', path: 'arb/backtest', query: [], body: { symbol: 'xyz:NVDA|entropy:NVDA', hours: 2 } }, () => {});
  assert.equal(btRes.status, 200);

  // refreshCatalog 切换 growthMode 后立即清空 arbSnapshots 缓存（不改 clock / revision）
  assert.equal(engine.views.arb().candidates[0]!.adaptive?.ready, true);
  xyzGrowthMode = 'disabled';
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  const invalidatedArb = engine.views.arb().candidates[0]!.adaptive!;
  assert.equal(invalidatedArb.ready, false);
  assert.match(invalidatedArb.blockedReason ?? '', /非 growthMode/);
  xyzGrowthMode = 'enabled';
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/arb')), 'portfolio');
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/arb')), true);
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/arb/config')), false);

  // strategyProblem 对 saved.arb 持仓忽略普通设置 revision 变化，仅受 arbConfig 与手续费约束
  const liveDir = makeTempDir('dex-arb-strategy-');
  const liveStore = openVarLighterStore(path.join(liveDir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(liveDir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const credKeys = keys.read().keys;
  let liveEngine: { close(): void } = liveStore;
  t.after(() => { liveEngine.close(); removeTempDir(liveDir); });
  liveStore.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10 },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  liveStore.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'] }, clock);
  liveStore.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: ['xyz:NVDA|entropy:NVDA'], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  const makeArbDraft = (id: string): LivePosition => ({
    id, symbol: 'xyz:NVDA|entropy:NVDA', paperId: `p-${id}`, direction: 'a_rich', ratio: 1, state: 'opening', step: 'a', openMode: 'parallel_ioc',
    openedAt: clock, updatedAt: clock, closedAt: null,
    a: { venue: 'xyz', accountHash: accountHashOf('xyz', credKeys)!, symbol: 'xyz:NVDA', side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: spec('xyz', 'NVDA', { id: 0 }), code: 'NVDA' },
    b: { venue: 'entropy', accountHash: accountHashOf('entropy', credKeys)!, symbol: 'io:NVDA', side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: spec('entropy', 'NVDA', { id: 0 }), code: 'NVDA' },
    plan: { qty: 0.5, limit: 180.5, bQty: 0.5, bLimit: 180.0 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { notionalUsd: 100, entrySpread: 30, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, settingsRevision: 1 },
  });
  liveStore.saveLive(makeArbDraft('arb-rev-ok'));
  const eng1 = createVarLighterEngine({
    store: liveStore, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null,
    liveKeys: keys, accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }), traders: () => { throw new Error('不应发单'); },
  });
  liveEngine = eng1;
  await eng1.refreshCatalog(new AbortController().signal, 'entropy');
  await eng1.refreshCatalog(new AbortController().signal, 'xyz');
  await eng1.refreshAccounts(() => new AbortController().signal);
  eng1.views.settings({ revision: 1, symbols: { 'xyz:NVDA|entropy:NVDA': { entryBps: 99 } } });
  await eng1.live()!.drive();
  const c1 = liveStore.liveClosed(10).find(p => p.id === 'arb-rev-ok')!;
  assert.ok(c1, 'arb-rev-ok 推进后因无盘口而终止，未被旧设置拦下');
  assert.doesNotMatch(c1.note, /开仓策略设置已变化/);
  assert.match(c1.note, /没有报价/);

  eng1.close();
  const liveStore2 = openVarLighterStore(path.join(liveDir, 'varlighter.sqlite'));
  liveEngine = liveStore2;
  liveStore2.saveLive(makeArbDraft('arb-off'));
  const eng2 = createVarLighterEngine({
    store: liveStore2, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null,
    liveKeys: keys, accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }), traders: () => { throw new Error('不应发单'); },
  });
  liveEngine = eng2;
  await eng2.refreshCatalog(new AbortController().signal, 'entropy');
  await eng2.refreshCatalog(new AbortController().signal, 'xyz');
  await eng2.refreshAccounts(() => new AbortController().signal);
  await eng2.views.arbConfig({ enabled: false });
  await eng2.live()!.drive();
  const c2 = liveStore2.liveClosed(10).find(p => p.id === 'arb-off')!;
  assert.equal(c2?.note, '自适应套利已关闭或已移除该配对');
});

test('runBacktest 因果步进自适应与多切片：growthMode=disabled 拦截与纯因果阈值演化', () => {
  const samples: Sample[] = [];
  for (let i = 0; i < 60; i++) {
    const t = T0 - (60 - i) * 60_000;
    const spike = i === 30 || i === 32 ? 0.36 : i === 38 ? -0.10 : 0;
    samples.push(sampleAt(t, 180 + spike, 180));
  }
  const cfg = readArbConfig({ enabled: true, clipUsd: 400, maxClipsPerPair: 2, maxPairNotionalUsd: 800, clipCooldownSec: 3, minEntryBps: 6, maxEntryBps: 60 });

  const normalBt = runBacktest(
    'xyz:NVDA|entropy:NVDA', 'equity', samples, T0 - 40 * 60_000, T0,
    DEFAULT_SYMBOL, { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 2 },
    { aFeeBps: 0.2, bFeeBps: 0.2 }, cfg, { aGrowthMode: 'enabled', bGrowthMode: 'enabled', aMinQuote: 10, bMinQuote: 10 },
  );
  assert.ok(normalBt.summary.trades >= 1, 'growthMode=enabled 在基差脉冲下至少完成 1 笔往返');
  assert.ok((normalBt.adaptiveTrace?.length ?? 0) >= 2, '自适应回测应附带参数演化轨迹');
  const plainBt = runBacktest(
    'xyz:NVDA|entropy:NVDA', 'equity', samples, T0 - 40 * 60_000, T0,
    DEFAULT_SYMBOL, { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 2 },
    { aFeeBps: 0.2, bFeeBps: 0.2 },
  );
  assert.equal(plainBt.adaptiveTrace, undefined, '非自适应回测不附带 adaptiveTrace');

  const blockedBt = runBacktest(
    'xyz:GOLD|entropy:GOLD', 'metal', samples.map(s => ({ ...s, symbol: 'xyz:GOLD|entropy:GOLD' })), T0 - 40 * 60_000, T0,
    DEFAULT_SYMBOL, { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 2 },
    { aFeeBps: 4.5, bFeeBps: 4.5 }, cfg, { aGrowthMode: 'disabled', bGrowthMode: 'disabled', aMinQuote: 10, bMinQuote: 10 },
  );
  assert.equal(blockedBt.summary.trades, 0);
  assert.ok(Object.keys(blockedBt.summary.blocked).some(msg => msg.includes('非 growthMode 合约')));
});

test('分进程 IPC 转发 POST arb/backtest 应答丢失按 504 dex_timeout 返回，不抛 DexOutcomeUnknown', async t => {
  const dir = makeTempDir('dex-arb-ipc-');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-lost` : path.join(dir, 'lost.sock');
  const server = createServer(connection => connection.once('data', () => connection.destroy()));
  await new Promise<void>(resolve => server.listen(sock, resolve));
  const client = createDexClient(sock);
  t.after(async () => { client.close(); await new Promise(resolve => server.close(resolve)); removeTempDir(dir); });

  assert.equal((await client.page({ method: 'POST', path: 'arb/backtest', query: [], body: {} })).status, 504);
  await assert.rejects(client.page({ method: 'POST', path: 'arb/config', query: [], body: {} }), DexOutcomeUnknown);
});

class IntegrationFakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

test('端到端引擎接线：createVarLighterEngine + agent-proofs 并发/顺序开仓、arbConfig 保活、xyz 校验与迟到授权隔离', async t => {
  const dir = makeTempDir('dex-arb-e2e-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });

  let clock = T0;
  let roleMode: 'agent' | 'missing' = 'agent';
  let userRoleCalls = 0;
  let holdRoleGate = () => {};
  let holdNextRole = false;
  const exchangeReqs: { asset: number; nonce: number; reduceOnly: boolean; cloid: string }[] = [];
  const exchangeBatches: { nonce: number; orders: { a: number; r: boolean; s: string; p: string; c: string }[] }[] = [];
  const sockets: IntegrationFakeSocket[] = [];

  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        { universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
        [{ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' }],
      ]);
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'userRole') {
      userRoleCalls++;
      // 先快照发起时的角色状态，确保延迟放行仍准确反映旧请求收到的应答（R4 P3）
      const roleAtStart = roleMode;
      if (holdNextRole) {
        holdNextRole = false;
        await new Promise<void>(resolve => { holdRoleGate = resolve; });
      }
      return Response.json(roleAtStart === 'agent' ? { role: 'agent', data: { user: MAIN_ADDR } } : { role: 'missing' });
    }
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, name: 'test', validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '2000.0', hold: '20.0' }] });
    if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '1000.0', totalMarginUsed: '0' }, withdrawable: '1000.0', assetPositions: [] });
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') {
      return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    }
    if (body.action && typeof body.action === 'object') {
      const orders = (body.action as { orders?: { a: number; r: boolean; s: string; p: string; c: string }[] }).orders ?? [];
      exchangeBatches.push({ nonce: Number(body.nonce), orders });
      for (const order of orders) {
        exchangeReqs.push({ asset: order.a, nonce: Number(body.nonce), reduceOnly: order.r, cloid: order.c });
      }
      return Response.json({
        status: 'ok',
        response: { type: 'order', data: { statuses: orders.map(order => ({ filled: { totalSz: order.s, avgPx: order.p } })) } },
      });
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, slippageBps: 1, minNetBps: 1 },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'], clipUsd: 200, minEntryBps: 5, maxEntryBps: 60,
  }, clock);
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS, on: true, pairs: ['xyz:NVDA|entropy:NVDA'], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 },
  }, clock);
  store.addSamples(Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0, 180.0)));

  const engine = createVarLighterEngine({
    store,
    fetchImpl: fetchImpl as typeof fetch,
    now: () => clock,
    signerProblem: () => null,
    liveKeys: keys,
    entropyExecWs: false,
    connect: () => { const s = new IntegrationFakeSocket(); sockets.push(s); return s; },
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.views.liveSettings({
    exec: { confirmMs: 0, hedgeWaitSec: 2, hedgeRetryMs: 200, hedgeQuietMs: 0, openQuoteMaxAgeMs: 5_000, openSignalMaxLagMs: 1_000, volatilityPauseBps: 0 },
  });

  const pushBbo = (xyzMid: number, ioMid: number) => {
    for (const sock of sockets) {
      const coins = sock.sent
        .map(m => (m as { subscription?: { coin?: string } }).subscription?.coin)
        .filter((c): c is string => typeof c === 'string');
      if (coins.includes('xyz:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: String(xyzMid - 0.01), sz: '50', n: 1 }, { px: String(xyzMid + 0.01), sz: '50', n: 1 }] } });
      }
      if (coins.includes('io:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: String(ioMid - 0.01), sz: '50', n: 1 }, { px: String(ioMid + 0.01), sz: '50', n: 1 }] } });
      }
    }
  };
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  const tick = async () => { engine.entropyAgentTick(); await settle(); };

  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  for (const s of sockets) if (s.readyState === 0) s.open();
  await engine.refreshAccounts(() => new AbortController().signal);

  // 1) 真实 xyz|entropy parallel_ioc 双 Hyperliquid 批量开仓：单次 /exchange 请求、单次 agentProofs 核对、单次平仓
  pushBbo(180.50, 180.00);
  await engine.live()!.idle();
  assert.equal(exchangeBatches.length, 1, 'parallel_ioc 同所双腿合并为 1 次 /exchange batch order action');
  assert.equal(exchangeBatches[0]!.orders.length, 2, 'batch action 内同时含 xyz 与 io 两笔子单');
  assert.equal(exchangeReqs.length, 2);
  assert.equal(userRoleCalls, 1, 'parallel_ioc 并发双腿复用同一份 agentProofs 核对，只查 1 次 userRole');
  assert.equal(engine.live()!.active().length, 1);
  assert.equal(engine.live()!.active()[0]!.state, 'open');

  const p1Id = engine.live()!.active()[0]!.id;
  engine.views.liveClose({ id: p1Id });
  await engine.live()!.idle();
  assert.equal(exchangeBatches.length, 2, '同所双腿平仓同样合并为 1 次 /exchange batch order action');
  assert.equal(exchangeBatches[1]!.orders.length, 2);
  assert.equal(exchangeBatches[1]!.orders.every(o => o.r), true);
  assert.equal(engine.live()!.active().length, 0);

  // 2) 真实 xyz|entropy 顺序模式开仓（60s 内命中同一 agentProofs；过期后也只核对 1 次，顺序两腿仍分两次请求 + 严格递增 nonce）
  await engine.views.arbConfig({ enabled: false });
  engine.views.settings({
    revision: 1,
    symbols: { 'xyz:NVDA|entropy:NVDA': { enabled: true, entryBps: 5, exitBps: -2, stopBps: 80, notionalUsd: 200, maxHoldMinutes: 60, cooldownMinutes: 0 } },
  });
  exchangeReqs.length = 0;
  exchangeBatches.length = 0;
  clock += 11 * 60_000;
  await engine.refreshAccounts(() => new AbortController().signal);
  pushBbo(180.52, 180.00);
  await engine.live()!.idle();
  assert.equal(exchangeBatches.length, 2, '顺序模式 xyz|entropy 仍分两次独立 /exchange 请求逐腿下单');
  assert.equal(exchangeReqs.length, 2, '顺序模式 xyz|entropy 不因代理核对自相取代');
  assert.ok(exchangeReqs[0]!.nonce !== exchangeReqs[1]!.nonce, '顺序两笔单共享单调唯一 nonce');
  assert.equal(userRoleCalls, 2, '缓存过期后顺序两腿也仅核对 1 次');
  assert.equal(engine.live()!.active()[0]?.state, 'open');

  engine.views.liveClose({ id: engine.live()!.active()[0]!.id });
  await engine.live()!.idle();
  assert.equal(exchangeBatches.length, 3, '顺序开仓后的双腿平仓也合并为 1 次 batch action');
  assert.equal(engine.live()!.active().length, 0);

  // 3a) arbConfig + xyz 后台保活（liveSettings.pairs 为空，仅 arbConfig 含 lighter|xyz 时，满 30s 触发补核；关闭则停止）
  await engine.views.liveSettings({ on: true, pairs: [] });
  await engine.views.arbConfig({ enabled: true, pairs: ['lighter:NVDA|xyz:NVDA'] });
  const beforeTick = userRoleCalls;
  clock += 29_999; await tick();
  assert.equal(userRoleCalls, beforeTick, '未满 30 秒不触发后台补核');
  clock += 1; await tick();
  assert.equal(userRoleCalls, beforeTick + 1, 'entropyOrdersExpected 覆盖 arbConfig 与 xyz，满 30 秒自动补核');
  await engine.views.arbConfig({ enabled: false });
  clock += 30_000; await tick();
  assert.equal(userRoleCalls, beforeTick + 1, '关闭自适应套利且无 liveSettings HL 配对后停止后台补核');

  // 3b) liveSettings 启用纯 xyz 配对（lighter:NVDA|xyz:NVDA）须走 pairUsesEntropy 校验；启用 arbConfig 时若满 30s 立即预热
  roleMode = 'missing';
  const xyzEnableErr = await Promise.resolve().then(() => engine.views.liveSettings({ on: true, pairs: ['lighter:NVDA|xyz:NVDA'] })).catch(err => err);
  assert.equal((xyzEnableErr as { status?: number })?.status, 400, 'liveSettings 开启 lighter|xyz 触发 Entropy 授权核对并按拒单拦截');
  roleMode = 'agent';
  clock += 61_000;
  await engine.views.liveSettings({ on: true, pairs: ['xyz:NVDA|entropy:NVDA'] });
  const beforeWarm = userRoleCalls;
  clock += 30_000;
  await engine.views.arbConfig({ enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'] });
  await settle();
  assert.equal(userRoleCalls, beforeWarm + 1, '保存启用含 HL 的 arbConfig 且缓存满 30s 时立即触发预热补核');

  // 3c) 冷缓存拒单 + 被取代的滞后授权成功（R4 P3 + L209）隔离（推进超过 5 分钟 MIN_COOLDOWN_MS 与 60s 缓存时限）
  clock += 6 * 60_000;
  await engine.refreshAccounts(() => new AbortController().signal);
  roleMode = 'missing';
  exchangeReqs.length = 0;
  // 前两笔按 IOC 限价成交将 ewmaSlippageBps 推高、使自适应 costFloor 抬至 ~64 bps，用 ~88 bps 跨过入场门槛以触发开仓前冷缓存授权核对
  pushBbo(181.60, 180.00);
  await engine.live()!.idle();
  assert.equal(exchangeReqs.length, 0, '冷缓存授权限流/拒绝后不发任何下单请求');
  const entropyProb = engine.views.orderBench().venues.find(v => v.venue === 'entropy')?.venueProblem ?? '';
  assert.match(entropyProb, /未确认该 API 钱包/, '冷缓存核对拒绝写入 agentFailure 并经 venueProblem 暴露');
  await assert.rejects(engine.entropyAgentGuard(), /未确认该 API 钱包|未能核实/, '拒单后 agentProofs 不可用');

  // 恢复后验证：较早慢请求（发起时 roleAtStart = agent）被较新的拒绝取代，延迟返回 agent 后返 409 且不清除拒绝或写入 agentProofs
  clock += 61_000;
  roleMode = 'agent';
  await engine.views.liveSettings({ on: true, pairs: ['xyz:NVDA|entropy:NVDA'] });
  holdNextRole = true;
  const slowSettings = Promise.resolve()
    .then(() => engine.views.liveSettings({ on: true, pairs: ['xyz:NVDA|entropy:NVDA'] }))
    .catch(err => err);
  await new Promise(r => setImmediate(r));
  roleMode = 'missing';
  const deniedErr = await Promise.resolve().then(() => engine.views.liveSettings({ on: true, pairs: ['xyz:NVDA|entropy:NVDA'] })).catch(err => err);
  assert.equal((deniedErr as { status?: number })?.status, 400);
  holdRoleGate();
  const slowResult = await slowSettings;
  assert.equal((slowResult as { status?: number })?.status, 409, '更早发起但返回 agent 的请求已被取代返 409');
  assert.match(engine.views.orderBench().venues.find(v => v.venue === 'entropy')?.venueProblem ?? '', /未确认该 API 钱包/, '迟到成功不能清除已记录的拒绝状态');
  await assert.rejects(engine.entropyAgentGuard());
});

test('P1 回归：createEntropyTrader 在 requireAgent 过期抛错时先于 order.beforeSend 拦截，不污染 parallel_ioc 兄弟腿', async t => {
  const dir = makeTempDir('dex-arb-p1-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });

  let clock = T0;
  let hlNonce = 0;
  let entropyHttp = 0;
  let lighterHttp = 0;
  const ltKey = { accountIndex: 101, apiKeyIndex: 4, privateKey: 'aa'.repeat(40) };
  const keys: LiveKeys = { entropy: { address: MAIN_ADDR, privateKey: AGENT_PK }, lighter: ltKey };
  const xyzLeg = spec('xyz', 'NVDA', { id: 0 });
  const ltLeg = spec('lighter', 'NVDA', { id: 110, takerFeeBps: 0 });
  const pair: PairInfo = {
    key: 'xyz:NVDA|lighter:NVDA', a: { venue: 'xyz', symbol: 'NVDA', market: xyzLeg }, b: { venue: 'lighter', symbol: 'NVDA', market: ltLeg },
    ratio: 1, symbol: 'NVDA', name: 'NVIDIA', kind: 'equity', identity: 'verified', gapBps: 0, custom: false, note: '',
  };

  let xyzReady!: () => void;
  const waitXyz = new Promise<void>(resolve => { xyzReady = resolve; });

  const xyzTrader = createEntropyTrader({
    key: keys.entropy!, dex: 'xyz',
    // 签名/nonce 在 verifyAgent (L127 passed at T0 < T0+50) 之后执行：令 clock 跨越 validUntil(T0+50)，但仍在 openSignalMaxLagMs(200) 内
    nextNonce: () => { clock += 100; xyzReady(); return ++hlNonce; },
    now: () => clock,
    verifyAgent: (key, signal) => verifyEntropyAgent(key, async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (req.type === 'userRole') return Response.json({ role: 'agent', data: { user: MAIN_ADDR } });
      return Response.json([{ address: AGENT_ADDR, name: 'test', validUntil: T0 + 50 }]);
    }, signal, () => clock),
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (req.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
      entropyHttp++;
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [] } } });
    },
  });
  const lighterTrader = createLighterTrader({
    venue: 'lighter', key: ltKey, now: () => clock,
    signer: async () => ({ signCreateOrder() { return { txType: 14, txInfo: '{}', txHash: '0x1' }; }, createAuthToken: () => 't' }),
    fetchImpl: async url => {
      if (String(url).includes('/nextNonce?')) { await waitXyz; clock += 150; return Response.json({ code: 200, nonce: 1 }); }
      lighterHttp++;
      return Response.json({ code: 200 });
    },
  });

  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  const live = createLiveTrader({
    store, now: () => clock, log: () => {},
    keys: { read: () => ({ keys, problem: null }), view: () => ({ lighter: true, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: v => (v === 'xyz' ? xyzTrader : lighterTrader),
    venueProblem: () => null,
    pairOf: k => (k === pair.key ? pair : undefined),
    quote: info => ({ bid: info.venue === 'xyz' ? 180.50 : 179.99, ask: info.venue === 'xyz' ? 180.52 : 180.01, at: clock, changedAt: clock - 1_000 }),
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  live.update({ exec: { confirmMs: 0, openQuoteMaxAgeMs: 5_000, openSignalMaxLagMs: 200, volatilityPauseBps: 0 } }, () => true);

  const fn = live.prepare(pair, {
    direction: 'a_rich', notionalUsd: 200, signalAt: T0, openMode: 'parallel_ioc', iocSlippageBps: 15,
    check: { entryBps: 5, exitBps: -2, stopBps: 80, slippageBps: 1, minNetBps: 1 },
    strategy: { entrySpread: 28, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0, estimated: false, rules: { exitBps: -2, stopBps: 80, maxHoldMinutes: 60 } },
  }, sampleAt(T0, 180.51, 180.0, { symbol: pair.key })) as () => void;
  fn();
  await live.idle();
  assert.equal(entropyHttp, 0, 'orders.ts:204 requireAgent 先于 beforeSend 抛错，Entropy/XYZ 未发送');
  assert.equal(lighterHttp, 0, 'anyPassedBeforeSend 未被污染，Lighter 兄弟腿同样被 signalLagProblem 拦截，0 单到达交易所');
  assert.equal(live.active().length, 0);
  assert.equal(store.liveClosed(10)[0]?.closeReason, 'not_filled');
});

test('P1 回归：allStats 回退保留请求时段 regime 语义、防止缓存穿透与平滑步频错配', () => {
  const pair = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const sparseRth = { regime: 'rth' as const, samples: 10, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 5, p95: 13, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 6, deviation90: 15, deviation95: 19 };
  const allBase = { regime: 'all' as const, samples: 200, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 5, p95: 13, costMedian: 2, halfLifeMin: 25, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 6, deviation90: 15, deviation95: 19 };

  // 缺盘口成本失败场景同样保留目标时段 regime 与 fallback
  const noCostFail = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: sparseRth, allStats: { ...allBase, costMedian: null }, minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(noCostFail.ready, false);
  assert.equal(noCostFail.fallback, true);
  assert.equal(noCostFail.regime, 'rth');

  // 1) 回退 allStats 时 snapshot.regime 保持请求时段 'rth' 且 fallback 为 true
  const s1 = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: sparseRth, allStats: allBase, minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(s1.ready, true);
  assert.equal(s1.fallback, true);
  assert.equal(s1.regime, 'rth');

  // 2) 同回退状态与同时段延续平滑（受 ±2.5 bps 步长约束）
  const wideAll = { ...allBase, sigma: 18, deviation90: 36, deviation95: 42 };
  const s2 = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: sparseRth, allStats: wideAll, minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: s1, now: T0 + 300_000,
  });
  assert.equal(s2.fallback, true);
  assert.equal(s2.regime, 'rth');
  assert.ok(s2.entryBpsRich - s1.entryBpsRich <= 2.5 + 1e-9, '同回退状态下延续 EMA 平滑步长');

  // 3) 专时段达标切回 fallback=false 或切换时段时不拖滞旧回退平滑值
  const fullRth = { ...wideAll, regime: 'rth' as const, samples: 120 };
  const s3 = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: fullRth, allStats: wideAll, minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: s2, now: T0 + 600_000,
  });
  assert.equal(s3.fallback, false);
  assert.equal(s3.regime, 'rth');
  assert.ok(s3.entryBpsRich - s2.entryBpsRich > 2.5, '切回专时段不再被旧回退值限制步长');

  const s4 = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'ext', stats: { ...wideAll, regime: 'ext', samples: 10 }, allStats: wideAll, minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: s2, now: T0 + 600_000,
  });
  assert.equal(s4.regime, 'ext');
  assert.ok(s4.entryBpsRich - s2.entryBpsRich > 2.5, '跨时段回退不继承另一时段的平滑状态');
});

test('P1/P2 引擎回归：allStats 回退命中 300s 缓存、updateSettings 计入 arbConfig 10 腿上限', async t => {
  const dir = makeTempDir('dex-arb-quota-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  let clock = T0; // NY 10:00 -> rth
  const names = Array.from({ length: 11 }, (_, i) => `SYM${i}`);
  const pairKeys = names.map(sym => `xyz:${sym}|entropy:${sym}`);

  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        { universe: names.map(sym => ({ name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' })), collateralToken: 0 },
        names.map(() => ({ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' })),
      ]);
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, windowHours: 24, minSamples: 40, slippageBps: 1, minNetBps: 1 },
    symbols: {},
    confirmed: pairKeys,
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: pairKeys.slice(0, 10), refreshSec: 300 }, clock);

  // overnight 30 条 + rth 15 条 = 45 >= minSamples(40)，但 rth 仅 15 < 40，触发 allStats 回退
  store.addSamples([
    ...Array.from({ length: 30 }, (_, i) => sampleAt(T0 - 10 * 3_600_000 + i * 60_000, 180, 180, { symbol: pairKeys[0]!, regime: 'overnight' })),
    ...Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180, 180, { symbol: pairKeys[0]!, regime: 'rth' })),
  ]);

  const engine = createVarLighterEngine({ store, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  // P1：300s 缓存周期内多次读取不重复扫库（11 个候选首次各读 1 次）
  const spaced = t.mock.method(store, 'liveRecommendationSamples');
  const first = engine.views.arb().candidates.find(c => c.key === pairKeys[0])!.adaptive!;
  assert.equal(first.ready, true);
  assert.equal(first.fallback, true);
  assert.equal(first.regime, 'rth');
  const afterFirst = spaced.mock.callCount();
  assert.equal(afterFirst, pairKeys.length, '首次计算每个候选配对各读 1 次历史样本');
  clock += 30_000;
  engine.views.arb();
  clock += 30_000;
  engine.views.arb();
  assert.equal(spaced.mock.callCount(), afterFirst, '回退窗口在 300s 缓存期内命中 arbSnapshots，不重复扫库');
  clock += 240_000;
  engine.views.arb();
  assert.equal(spaced.mock.callCount(), afterFirst + pairKeys.length, '超过 refreshSec 后才按候选数重新计算');

  // P2：arbConfig 已占 10 条腿后，updateSettings 新启用第 11 条腿必须按 too_many 拦截
  assert.throws(
    () => engine.views.settings({ revision: 1, symbols: { [pairKeys[10]!]: { ...DEFAULT_SYMBOL, enabled: true } } }),
    error => (error as { code?: string; status?: number }).code === 'too_many' && (error as { status?: number }).status === 400,
    'updateSettings 计入 arbConfig.pairs 后阻止超出 MAX_DEPTH_MARKETS(10)',
  );
  // 未增新腿的全局参数修改照旧放行
  const updated = engine.views.settings({ revision: 1, global: { slippageBps: 2 } }) as { revision: number; global: { slippageBps: number } };
  assert.equal(updated.global.slippageBps, 2);
});

test('v0.142.0 去冗余收口：computeSyncedLivePairs、syncLivePairs 联动鉴权、单一风控基准、arbView 纯化统计与 readiness', async t => {
  // 1) 纯函数 computeSyncedLivePairs 行为
  assert.deepEqual(
    computeSyncedLivePairs(['lighter:BTC|entropy:BTC', 'xyz:GOLD|entropy:GOLD'], ['xyz:GOLD|entropy:GOLD'], ['xyz:NVDA|entropy:NVDA'], true, () => false),
    ['lighter:BTC|entropy:BTC', 'xyz:NVDA|entropy:NVDA'],
    '启用自适应时同步新增配对，未开普通策略的移除配对一起移出实盘白名单',
  );
  assert.deepEqual(
    computeSyncedLivePairs(['xyz:GOLD|entropy:GOLD'], ['xyz:GOLD|entropy:GOLD'], [], true, key => key === 'xyz:GOLD|entropy:GOLD'),
    ['xyz:GOLD|entropy:GOLD'],
    '普通策略仍启用的配对，在自适应取消勾选时不误删实盘白名单',
  );
  assert.deepEqual(
    computeSyncedLivePairs(['lighter:BTC|entropy:BTC'], [], ['xyz:NVDA|entropy:NVDA'], false, () => false),
    ['lighter:BTC|entropy:BTC'],
    '自适应模块关闭时，选入新配对不提前写入实盘白名单',
  );

  const dir = makeTempDir('dex-arb-dedup-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  keys.set('lighter', ALL_KEYS.lighter!);

  let clock = T0;
  let roleMode: 'agent' | 'missing' = 'agent';
  let holdRoleGate = () => {};
  let holdNextRole = false;
  let holdingRole = false;
  let roleCalls = 0;
  const sockets: IntegrationFakeSocket[] = [];

  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: [
            { name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
            { name: `${dex}:AAPL`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
          ],
          collateralToken: 0,
        },
        [
          { markPx: '180.0', oraclePx: '180.0', funding: '0.00001' },
          { markPx: '228.0', oraclePx: '228.0', funding: '0.00001' },
        ],
      ]);
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'userRole') {
      roleCalls++;
      const snapshotRole = roleMode;
      if (holdNextRole) {
        holdNextRole = false;
        holdingRole = true;
        await new Promise<void>(resolve => { holdRoleGate = () => { holdingRole = false; resolve(); }; });
      }
      return Response.json(snapshotRole === 'agent' ? { role: 'agent', data: { user: MAIN_ADDR } } : { role: 'missing' });
    }
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, name: 'test', validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '2000.0', hold: '0' }] });
    if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '2000.0', totalMarginUsed: '0' }, withdrawable: '2000.0', assetPositions: [] });
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') {
      return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    }
    return Response.json({});
  };

  // 全局参数刻意设置极小风控限额（1 笔 / 100 美元 / 1 美元亏损），验证实盘路径改为唯一由 liveSettings.limits 决定
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, slippageBps: 1, minNetBps: 1, maxOpenPositions: 1, maxTotalNotionalUsd: 100, dailyLossLimitUsd: 1, paused: false },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA', 'xyz:AAPL|entropy:AAPL'],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: false,
    pairs: [],
    limits: { perTradeUsd: 500, maxOpen: 3, dailyLossUsd: 50, slippageBps: 30 },
  }, clock);

  const nvdaSamples = Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0, 180.0));
  const aaplSamples = Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 228.0, 228.0, { symbol: 'xyz:AAPL|entropy:AAPL' }));
  store.addSamples([...nvdaSamples, ...aaplSamples]);

  // 写入 1 笔非自适应亏损单（-5 美元，已超 global.dailyLossLimitUsd=1，但未超 live.dailyLossUsd=50）与 1 笔自适应盈利单（+12.5 美元）
  const legClosed = (venue: LiveVenue, sym: string, side: 'buy' | 'sell'): LivePosition['a'] => ({
    venue, symbol: hyperliquidCoinOf(venue as 'entropy' | 'xyz', sym), side, qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 185, feesUsd: 0.1, estimated: false,
  });
  store.saveLive({
    id: 'non-arb-loss', symbol: 'xyz:AAPL|entropy:AAPL', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: T0 - 50_000, updatedAt: T0 - 40_000, closedAt: T0 - 40_000,
    a: legClosed('xyz', 'AAPL', 'sell'), b: legClosed('entropy', 'AAPL', 'buy'),
    plan: { qty: 1, limit: 228 }, pending: null, tries: 1, retryAt: 0, closeReason: 'stop', singleLeg: false, netUsd: -5, note: '',
    strategy: { notionalUsd: 228, entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false },
  });
  // 同配对再写入 1 笔带 orders 与 singleLeg=true 的非自适应亏损单（-4 美元），验证 arbSnapshotFor 与 candidates.telemetry 同样彻底隔离
  store.saveLive({
    id: 'non-arb-nvda-loss', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: T0 - 45_000, updatedAt: T0 - 35_000, closedAt: T0 - 35_000,
    a: legClosed('xyz', 'NVDA', 'sell'), b: legClosed('entropy', 'NVDA', 'buy'),
    plan: { qty: 1, limit: 180 }, pending: null, tries: 1, retryAt: 0, closeReason: 'single_leg', singleLeg: true, netUsd: -4, note: '',
    orders: [{
      role: 'openA', leg: 'a', venue: 'xyz', side: 'sell', clientId: 1, qty: 1, filledQty: 1,
      expectedPrice: 180, limitPrice: 180, avgPrice: 180.4, slippageBps: 22,
      signalAt: T0 - 45_000, sentAt: T0 - 44_900, ackAt: T0 - 44_800, confirmAt: T0 - 44_700, confirmSource: 'ws', status: 'filled',
    }],
    strategy: { notionalUsd: 180, entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false },
  });
  store.saveLive({
    id: 'arb-win-1', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: T0 - 30_000, updatedAt: T0 - 20_000, closedAt: T0 - 20_000,
    a: legClosed('xyz', 'NVDA', 'sell'), b: legClosed('entropy', 'NVDA', 'buy'),
    plan: { qty: 1, limit: 180 }, pending: null, tries: 1, retryAt: 0, closeReason: 'revert', singleLeg: false, netUsd: 12.5, note: '',
    strategy: { notionalUsd: 180, entrySpread: 15, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true },
  });

  const engine = createVarLighterEngine({
    store,
    fetchImpl: fetchImpl as typeof fetch,
    now: () => clock,
    signerProblem: () => null,
    liveKeys: keys,
    connect: () => { const s = new IntegrationFakeSocket(); sockets.push(s); return s; },
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const pushBbo = (xyzMid: number, ioMid: number) => {
    for (const sock of sockets) {
      const coins = sock.sent
        .map(m => (m as { subscription?: { coin?: string } }).subscription?.coin)
        .filter((c): c is string => typeof c === 'string');
      if (coins.includes('xyz:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: String(xyzMid - 0.01), sz: '50', n: 1 }, { px: String(xyzMid + 0.01), sz: '50', n: 1 }] } });
      }
      if (coins.includes('io:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: String(ioMid - 0.01), sz: '50', n: 1 }, { px: String(ioMid + 0.01), sz: '50', n: 1 }] } });
      }
    }
  };
  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  for (const s of sockets) if (s.readyState === 0) s.open();
  await engine.refreshAccounts(() => new AbortController().signal);
  pushBbo(180.50, 180.00);
  engine.sampleLive();
  const views = varLighterViews(
    { engine, error: null },
  );

  // 2) arbView 纯化统计：仅统计 strategy.arb === true，不混入 AAPL(-5) 与同配对 NVDA 非自适应单腿单(-4, 22 bps)
  const v0 = engine.views.arb();
  assert.equal(v0.summary.trades, 1);
  assert.equal(v0.summary.wins, 1);
  assert.equal(v0.summary.totalNetUsd, 12.5);
  assert.equal(v0.summary.todayNetUsd, 12.5);
  assert.equal(v0.summary.singleLegRate, null);
  assert.equal(v0.summary.ewmaSlippageBps, null);
  const nvdaCand = v0.candidates.find(c => c.key === 'xyz:NVDA|entropy:NVDA')!;
  assert.equal(nvdaCand.telemetry.sentCount, 0, '候选行遥测不混入同配对非自适应下单样本');
  assert.equal(nvdaCand.telemetry.singleLegCount, 0, '候选行遥测不混入同配对非自适应单腿记录');
  assert.equal(nvdaCand.telemetry.trades, 1, '候选行仅计入本配对自适应成交，不计入非自适应 -4 单');
  assert.equal(nvdaCand.adaptive?.breakdown?.telemetryAdjBps, 0, '自适应阈值快照不被非自适应单腿遥测污染');
  assert.equal(v0.liveMaxOpen, 3);
  assert.equal(v0.liveDailyLossUsd, 50);
  assert.equal(v0.liveOpenLegASlippageBps, 2);

  // 3) 非布尔 syncLivePairs 返回 400
  const badSyncRes = await routePage(views, { method: 'POST', path: 'arb/config', query: [], body: { syncLivePairs: 'yes' } }, () => {});
  assert.equal(badSyncRes.status, 400);

  // 4) 实盘关闭时 syncLivePairs 同步写入 liveSettings.pairs 且不把 syncLivePairs 落盘
  const syncOffRes = await routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: { enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'], clipUsd: 250, syncLivePairs: true },
  }, () => {});
  assert.equal(syncOffRes.status, 200);
  assert.deepEqual(engine.live()!.settings().pairs, ['xyz:NVDA|entropy:NVDA']);
  const savedRaw = store.state<Record<string, unknown>>(ARB_CONFIG_KEY)!;
  assert.equal('syncLivePairs' in savedRaw, false, 'syncLivePairs 不落盘到 arbConfig');
  assert.equal(engine.views.state().rows.find(r => r.key === 'xyz:NVDA|entropy:NVDA')?.arb, true);
  assert.equal(engine.views.live().candidates.find(c => c.key === 'xyz:NVDA|entropy:NVDA')?.arb, true);

  // 5) readiness 计入纯 arbConfig 配对且 limits 显示实盘限额
  const readyView = engine.views.readiness();
  assert.match(readyView.items.find(i => i.key === 'enabled')!.detail, /NVDA/);
  assert.match(readyView.items.find(i => i.key === 'limits')!.detail, /同时最多 3 笔，当日亏损 ≤ 50 美元/);

  // 6) 单一风控来源验证：打开实盘后（此时今日真实汇总 +12.5 - 5 = +7.5，且先测试加一笔历史亏损让今日净亏到 -5，超过旧 global.dailyLossLimitUsd=1）
  store.saveLive({
    id: 'non-arb-loss-2', symbol: 'xyz:AAPL|entropy:AAPL', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: T0 - 15_000, updatedAt: T0 - 10_000, closedAt: T0 - 10_000,
    a: legClosed('xyz', 'AAPL', 'sell'), b: legClosed('entropy', 'AAPL', 'buy'),
    plan: { qty: 1, limit: 228 }, pending: null, tries: 1, retryAt: 0, closeReason: 'stop', singleLeg: false, netUsd: -20, note: '',
    strategy: { notionalUsd: 228, entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false },
  });
  await engine.views.liveSettings({ on: true });
  const gateOpen = engine.views.state().rows.find(r => r.key === 'xyz:NVDA|entropy:NVDA')!.gate!;
  assert.equal(gateOpen.blocker, null, '全局旧 dailyLossLimitUsd=1 与 maxTotalNotionalUsd=100 不再越权拦截实盘开仓');

  // 历史 global.paused = true 兜底仍立即生效
  const s1 = engine.views.settings({ revision: 1, global: { paused: true } }) as { revision: number };
  assert.equal(engine.views.state().rows.find(r => r.key === 'xyz:NVDA|entropy:NVDA')!.gate?.blocker, '已暂停');
  engine.views.settings({ revision: s1.revision, global: { paused: false } });

  // 7) 实盘开启时 syncLivePairs 触发 HL 代理授权核验：失败时拒绝且不写 arbConfig；并发乱序返回 409
  roleMode = 'missing';
  const deniedSyncRes = await routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: { enabled: true, pairs: ['xyz:NVDA|entropy:NVDA', 'xyz:AAPL|entropy:AAPL'], syncLivePairs: true },
  }, () => {});
  assert.equal(deniedSyncRes.status, 400);
  assert.equal(engine.live()!.settings().on, false, '同步触发代理核验被拒时联动关闭实盘总开关');
  assert.deepEqual(engine.views.arb().config.pairs, ['xyz:NVDA|entropy:NVDA'], '代理核验失败时不提交新 arbConfig');

  roleMode = 'agent';
  await engine.views.liveSettings({ on: true });
  holdNextRole = true;
  const pendingReq = routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: { enabled: true, pairs: ['xyz:NVDA|entropy:NVDA', 'xyz:AAPL|entropy:AAPL'], syncLivePairs: true },
  }, () => {});
  while (!holdingRole) await new Promise(resolve => setTimeout(resolve, 1));
  // 异步核验在途时并发保存另一次不同步改动，应让在途的旧保存返回 409 superseded
  const racingRes = await routePage(views, { method: 'POST', path: 'arb/config', query: [], body: { clipUsd: 333 } }, () => {});
  assert.equal(racingRes.status, 200);
  holdRoleGate();
  const supersededRes = await pendingReq;
  assert.equal(supersededRes.status, 409);
  assert.deepEqual(engine.live()!.settings().pairs, ['xyz:NVDA|entropy:NVDA'], '被取代的异步同步不得污染实盘白名单');
  assert.equal(engine.views.arb().config.clipUsd, 333);

  // 正常异步联动成功
  const okSyncRes = await routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: { enabled: true, pairs: ['xyz:NVDA|entropy:NVDA', 'xyz:AAPL|entropy:AAPL'], syncLivePairs: true },
  }, () => {});
  assert.equal(okSyncRes.status, 200);
  assert.deepEqual(engine.live()!.settings().pairs, ['xyz:AAPL|entropy:AAPL', 'xyz:NVDA|entropy:NVDA']);
  assert.deepEqual(engine.views.arb().config.pairs, ['xyz:AAPL|entropy:AAPL', 'xyz:NVDA|entropy:NVDA']);
});

test('v0.143.0 自适应参数因果演化：replayArbHistory 因果性、capArbHistory 边界、Worker/缓存失效与 host/read-token 端点', async t => {
  const pair = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const cfg = readArbConfig({
    enabled: true,
    pairs: [pair.key],
    clipUsd: 600,
    minEntryBps: 6,
    maxEntryBps: 80,
    fundingWeight: 0.8,
    maxFundingTiltBps: 3,
    refreshSec: 300,
  });

  // 1) 构造跨时段、资金费反转、1k 盘口冲击飙升与数据缺口的严格因果样本流
  const baseStart = Date.parse('2026-11-30T14:00:00Z');
  const samples: Sample[] = [];
  for (let i = 0; i < 120; i++) {
    const t = baseStart + i * 60_000 + (i >= 90 ? 180_000 : 0); // i=90 制造 3 分钟采样断点
    const regime = i < 40 ? 'ext' : 'rth';
    const swing = ((i % 7) - 3) * 0.04;
    const fundingShift = i >= 60 ? 0.00012 : -0.00012; // 前负后正，资金费倾斜应翻转方向
    const spike1k = i >= 75 && i < 85 ? 0.12 : 0.015; // i=75..84 制造 1k 高盘口冲击
    samples.push(sampleAt(t, 180 + swing, 180, {
      regime,
      aFunding: fundingShift,
      bFunding: 0,
      aBid1k: 180 + swing - spike1k,
      aAsk1k: 180 + swing + spike1k,
      bBid1k: 180 - spike1k,
      bAsk1k: 180 + spike1k,
    }));
  }

  // 一笔发生在末段的未来已平仓单腿赔钱记录：前段历史点不得提前吸收其 telemetryAdjBps
  const futureClosedAt = baseStart + 100 * 60_000;
  const closedPositions: ArbTelemetryPosition[] = [1, 2, 3, 4].map(n => ({
    symbol: pair.key,
    openedAt: futureClosedAt - 30_000 + n * 1_000,
    updatedAt: futureClosedAt + n * 1_000,
    closedAt: futureClosedAt + n * 1_000,
    closeReason: 'single_leg',
    singleLeg: n <= 2,
    netUsd: -8,
    a: { qty: 1, entryQuote: 180, exitQty: 1 },
    b: { qty: 1, exitQty: 1 },
    plan: { qty: 1, limit: 180 },
    strategy: { notionalUsd: 180 },
  }));

  const replayed = replayArbHistory({
    pair: toArbReplayPair(pair),
    samples,
    from: baseStart + 25 * 60_000,
    to: samples.at(-1)!.t,
    baselineWindowMs: 72 * 3_600_000,
    autoWindowMs: 72 * 3_600_000,
    minSamples: 15,
    gapMs: 55_000,
    gapBeforeMs: 90_000,
    maxPoints: 240,
    config: cfg,
    globalCosts: { slippageBps: 1, minNetBps: 2 },
    liveLimitsSlippageBps: 30,
    livePerTradeUsd: 600,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 },
    refEntryBps: 8,
    closedPositions,
  });

  assert.ok(replayed.points.length >= 6);
  assert.ok(replayed.summary.regimeTransitions >= 1, '应记录时段切换');
  const earlyPoint = replayed.points.find(p => p.t < futureClosedAt && p.ready)!;
  const latePoint = replayed.points.find(p => p.t > futureClosedAt + 10_000 && p.ready)!;
  assert.equal(earlyPoint.telemetryAdjBps, 0, '未平仓前的历史点不得泄漏未来单腿惩罚');
  assert.ok((latePoint.telemetryAdjBps ?? 0) > 0, '平仓之后的点应吸收 24h 遥测惩罚');
  assert.ok(replayed.points.some(p => p.fundingTiltRichBps !== null && p.fundingTiltRichBps > 0), '前段负费差推高卖A倾斜');
  assert.ok(replayed.points.some(p => p.fundingTiltRichBps !== null && p.fundingTiltRichBps < 0), '后段正费差反转倾斜');
  assert.ok(replayed.points.some(p => p.clipUsd !== null && p.clipUsd < 600), '高盘口冲击时段自动缩量切片');
  assert.ok(replayed.points.some(p => p.gapBefore === true), '3 分钟缺口之后应保留 gapBefore 标记');
  assert.ok(
    earlyPoint.minNetBps === 2 && typeof earlyPoint.devBlendBps === 'number' && typeof earlyPoint.sigmaBps === 'number' && typeof earlyPoint.fastReversion === 'boolean',
    '就绪历史点应携带轻量拆解诊断字段以支持悬停还原',
  );

  // points=360 满配完整 ArbHistoryView 响应体积应远低于 READ_TOKEN_MAX_BYTES（512 KiB）
  const dense360 = Array.from({ length: 360 }, (_, idx) => ({ ...earlyPoint, t: earlyPoint.t + idx * 60_000 }));
  const fullViewEnvelope = {
    symbol: pair.key,
    name: pair.name,
    now: replayed.points.at(-1)!.t,
    hours: 24,
    from: baseStart,
    to: samples.at(-1)!.t,
    refreshSec: cfg.refreshSec,
    evalStepMs: replayed.evalStepMs,
    openMode: cfg.openMode,
    windowHours: 72,
    sampleCount: replayed.sampleCount,
    telemetryTrades24h: 3,
    note: '按当时已到达样本与已平仓自适应成交因果重放；1k 盘口冲击取自历史样本，合约费率与 growthMode 状态按当前目录口径评估。',
    current: {
      ready: earlyPoint.ready,
      blockedReason: earlyPoint.blockedReason,
      at: earlyPoint.t,
      regime: earlyPoint.regime,
      fallback: earlyPoint.fallback,
      samples: earlyPoint.samples,
      entryBpsRich: earlyPoint.entryBpsRich!,
      entryBpsCheap: earlyPoint.entryBpsCheap!,
      exitBpsRich: earlyPoint.exitBpsRich!,
      exitBpsCheap: earlyPoint.exitBpsCheap!,
      stopBps: earlyPoint.stopBps!,
      maxHoldMinutesRich: earlyPoint.maxHoldMinutesRich!,
      maxHoldMinutesCheap: earlyPoint.maxHoldMinutesCheap!,
      iocSlippageBps: earlyPoint.iocSlippageBps!,
      clipUsd: earlyPoint.clipUsd!,
      breakdown: {
        costFloorBps: earlyPoint.costFloorBps!,
        bookCostBps: earlyPoint.bookCostBps!,
        feeRoundTripBps: earlyPoint.feeRoundTripBps!,
        statTargetBps: earlyPoint.statTargetBps!,
        telemetryAdjBps: earlyPoint.telemetryAdjBps!,
        effSlippageBps: earlyPoint.effSlippageBps!,
        hourlyCarryRichBps: earlyPoint.hourlyCarryRichBps!,
        fundingTiltRichBps: earlyPoint.fundingTiltRichBps!,
        fundingTiltCheapBps: earlyPoint.fundingTiltCheapBps!,
        impact1kBps: earlyPoint.impact1kBps,
        minNetBps: earlyPoint.minNetBps,
        devBlendBps: earlyPoint.devBlendBps,
        sigmaBps: earlyPoint.sigmaBps,
        halfLifeMin: earlyPoint.halfLifeMin,
        fastReversion: earlyPoint.fastReversion,
      },
      reasons: formatAdaptiveReasons({
        costFloorBps: earlyPoint.costFloorBps!,
        halfBookBps: Math.round((earlyPoint.bookCostBps ?? 0) / 2 * 10) / 10,
        feeRoundTripBps: earlyPoint.feeRoundTripBps ?? 0,
        slip4xBps: Math.round(4 * (earlyPoint.effSlippageBps ?? 0) * 10) / 10,
        minNetBps: earlyPoint.minNetBps ?? 2,
        statTargetBps: earlyPoint.statTargetBps!,
        devBlendBps: earlyPoint.devBlendBps,
        sigmaBps: earlyPoint.sigmaBps,
        halfLifeMin: earlyPoint.halfLifeMin,
        fastReversion: earlyPoint.fastReversion,
        samples: earlyPoint.samples,
        hourlyCarryRichBps: earlyPoint.hourlyCarryRichBps ?? 0,
        fundingTiltRichBps: earlyPoint.fundingTiltRichBps ?? 0,
        fundingTiltCheapBps: earlyPoint.fundingTiltCheapBps ?? 0,
        telemetryAdjBps: earlyPoint.telemetryAdjBps ?? 0,
        impact1kBps: earlyPoint.impact1kBps,
        clipUsd: earlyPoint.clipUsd,
        iocSlippageBps: earlyPoint.iocSlippageBps,
        smoothed: Boolean(earlyPoint.smoothed),
      }),
    },
    configBounds: {
      minEntryBps: cfg.minEntryBps, maxEntryBps: cfg.maxEntryBps, minExitBps: cfg.minExitBps, maxExitBps: cfg.maxExitBps,
      minIocSlippageBps: cfg.minIocSlippageBps, maxIocSlippageBps: cfg.maxIocSlippageBps,
      clipUsd: cfg.clipUsd, livePerTradeUsd: 600, liveSlippageBps: 30,
      maxPairNotionalUsd: cfg.maxPairNotionalUsd, maxClipsPerPair: cfg.maxClipsPerPair,
      clipStepBps: cfg.clipStepBps, maxFundingTiltBps: cfg.maxFundingTiltBps, minFloorUsd: 15, openMode: cfg.openMode,
    },
    summary: replayed.summary,
    points: dense360,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(fullViewEnvelope), 'utf8') < READ_TOKEN_MAX_BYTES * 0.55);

  // growthMode=disabled、样本不足、fees=null 受阻时不返回 failSnapshot 占位假数；clipUsd < minFloorUsd 时保留真实 breakdown
  const disabledPair = makePair(spec('xyz', 'NVDA', { growthMode: 'disabled' }), spec('entropy', 'NVDA'));
  for (const args of [
    { pair: toArbReplayPair(disabledPair), minSamples: 15, fees: { aFeeBps: 0.2, bFeeBps: 0.2 } },
    { pair: toArbReplayPair(pair), minSamples: 999, fees: { aFeeBps: 0.2, bFeeBps: 0.2 } },
    { pair: toArbReplayPair(pair), minSamples: 15, fees: null },
  ]) {
    const blockedReplay = replayArbHistory({
      pair: args.pair,
      samples,
      from: baseStart + 25 * 60_000,
      to: samples.at(-1)!.t,
      baselineWindowMs: 72 * 3_600_000,
      autoWindowMs: 72 * 3_600_000,
      minSamples: args.minSamples,
      gapMs: 55_000,
      gapBeforeMs: 90_000,
      maxPoints: 240,
      config: cfg,
      globalCosts: { slippageBps: 1, minNetBps: 2 },
      liveLimitsSlippageBps: 30,
      livePerTradeUsd: 600,
      fees: args.fees,
      refEntryBps: 8,
      closedPositions: [],
    });
    assert.ok(blockedReplay.points.every(p => !p.ready && p.entryBpsRich === null && p.clipUsd === null && p.costFloorBps === null && p.minNetBps === undefined && p.devBlendBps === undefined && p.fastReversion === undefined));
  }
  const minFloorPair = makePair(spec('xyz', 'NVDA', { minQuote: 200 }), spec('entropy', 'NVDA', { minQuote: 200 }));
  const floorReplay = replayArbHistory({
    pair: toArbReplayPair(minFloorPair),
    samples,
    from: baseStart + 25 * 60_000,
    to: samples.at(-1)!.t,
    baselineWindowMs: 72 * 3_600_000,
    autoWindowMs: 72 * 3_600_000,
    minSamples: 15,
    gapMs: 55_000,
    gapBeforeMs: 90_000,
    maxPoints: 240,
    config: readArbConfig({ ...cfg, clipUsd: 50 }),
    globalCosts: { slippageBps: 1, minNetBps: 2 },
    liveLimitsSlippageBps: 30,
    livePerTradeUsd: 50,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 },
    refEntryBps: 8,
    closedPositions: [],
  });
  const floorPt = floorReplay.points.find(p => p.costFloorBps !== null)!;
  assert.equal(floorPt.ready, false);
  assert.ok(floorPt.entryBpsRich !== null && floorPt.clipUsd === 50);

  // 2) capArbHistory 边界（limit=0 / limit=1 / 多切换迫使中间 gapBefore 点被丢弃并向后传播）
  assert.deepEqual(capArbHistory(replayed.points, 0), []);
  assert.equal(capArbHistory(replayed.points, 1).length, 1);
  assert.equal(capArbHistory(replayed.points, 1)[0]!.t, replayed.points.at(-1)!.t);
  const gapSynthetic: ArbHistoryPoint[] = Array.from({ length: 12 }, (_, idx) => ({
    ...replayed.points[0]!,
    t: baseStart + idx * 60_000,
    entryBpsRich: 10 + idx,
    regime: idx % 2 === 0 ? 'rth' : 'ext',
    ready: true,
    ...(idx === 5 ? { gapBefore: true as const } : {}),
  }));
  const capped = capArbHistory(gapSynthetic, 4);
  assert.equal(capped.length, 4);
  assert.equal(capped.some(p => p.t === baseStart + 5 * 60_000), false, '索引 5 在多切换下应被抽稀丢弃');
  assert.ok(capped.some(p => p.t > baseStart + 5 * 60_000 && p.gapBefore === true), '被丢弃中间点的 gapBefore 须传播到下一个保留点');
  const sumCheck = summarizeArbHistory(gapSynthetic);
  assert.equal(sumCheck.deltaEntryRich, 11);

  // 3) 真实临时库 Worker、points=0、400 参数校验、目录变更缓存失效、host 路由与 read-token 权限
  const dir = makeTempDir('tp-arb-hist-worker-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { removeTempDir(dir); });
  let clock = samples.at(-1)!.t + 5_000;
  let xyzGrowthMode: 'enabled' | 'disabled' = 'enabled';
  let xyzFeeRate = 0.00045;
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 2 },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['xyz|entropy', 'var|rh'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...cfg }, clock);
  store.addSamples(samples);

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.includes('variational.io')) {
      return Response.json({ listings: [{ ticker: 'NVDA', name: 'NVIDIA', mark_price: '180' }] });
    }
    if (url.includes('/orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [{ symbol: 'NVDA', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', taker_fee: '0', mark_price: '180' }],
      });
    }
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: dex === 'xyz' ? xyzGrowthMode : 'enabled' }],
          collateralToken: 0,
        },
        [{ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' }],
      ]);
    }
    if (body.type === 'userFees') return Response.json({ userCrossRate: String(xyzFeeRate) });
    return Response.json({});
  };
  const fakeSock = (): SocketLike => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} });
  const engine = createVarLighterEngine({
    store,
    now: () => clock,
    fetchImpl: fetchImpl as typeof fetch,
    connect: () => fakeSock(),
  });
  await engine.pollVar(new AbortController().signal);
  await engine.refreshCatalog(new AbortController().signal, 'rh');
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  // arbView().candidates[].spark 随快照累积填充
  const view0 = engine.views.arb();
  assert.ok((view0.candidates.find(c => c.key === pair.key)?.spark?.length ?? 0) >= 1);

  let stopped = false;
  const loopPromise = engine.loop({
    stopped: () => stopped,
    pause: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 20))),
  });
  await new Promise(resolve => setTimeout(resolve, 35));

  try {
    const [w1, w2] = await Promise.all([
      engine.views.arbHistory(pair.key, '4', '120'),
      engine.views.arbHistory(pair.key, '4', '120'),
    ]);
    assert.deepEqual(w2, w1, '并发同窗口 arbHistory 应去重且完全一致');
    assert.ok(w1.points.length >= 2);
    assert.equal(w1.symbol, pair.key);

    const zeroPts = await engine.views.arbHistory(pair.key, '4', '0');
    assert.deepEqual(zeroPts.points, []);
    assert.ok(zeroPts.summary.totalPoints >= 2, 'points=0 时仍保留 summary 统计');

    // 目录切换 growthMode 后缓存应立刻失效
    xyzGrowthMode = 'disabled';
    await engine.refreshCatalog(new AbortController().signal, 'xyz');
    const afterDisabled = await engine.views.arbHistory(pair.key, '4', '120');
    assert.equal(afterDisabled.current.ready, false);
    assert.ok(afterDisabled.points.every(p => p.entryBpsRich === null));

    xyzGrowthMode = 'enabled';
    await engine.refreshCatalog(new AbortController().signal, 'xyz');

    // P1 回归：arbHistoryViewAsync await worker 期间目录切换为 disabled，返回后不得把旧 enabled 快照回写污染 arbSnapshots
    const pendingHist = engine.views.arbHistory(pair.key, '4', '120');
    xyzGrowthMode = 'disabled';
    await engine.refreshCatalog(new AbortController().signal, 'xyz');
    await pendingHist;
    assert.equal(engine.views.arb().candidates.find(c => c.key === pair.key)?.adaptive?.ready, false, 'await 完成后实时快照仍保持最新 disabled 拦截状态');
    xyzGrowthMode = 'enabled';
    await engine.refreshCatalog(new AbortController().signal, 'xyz');

    // host.ts 路由与参数校验（未知配对 / 已知 Var 腿拒绝 / hours & points 边界）
    const holder = { engine, error: null };
    const views = varLighterViews(holder);
    const okRes = await routePage(views, { method: 'GET', path: 'arb/history', query: [['symbol', pair.key], ['hours', '4'], ['points', '60']], body: undefined }, () => {});
    assert.equal(okRes.status, 200);
    const badExtra = await routePage(views, { method: 'GET', path: 'arb/history', query: [['symbol', pair.key], ['foo', '1']], body: undefined }, () => {});
    assert.equal(badExtra.status, 400);
    for (const badH of ['0', '1.5', '169']) {
      const res = await routePage(views, { method: 'GET', path: 'arb/history', query: [['symbol', pair.key], ['hours', badH]], body: undefined }, () => {});
      assert.equal(res.status, 400, `hours=${badH} 应返回 400`);
    }
    for (const badP of ['-1', '1.5', '361']) {
      const res = await routePage(views, { method: 'GET', path: 'arb/history', query: [['symbol', pair.key], ['points', badP]], body: undefined }, () => {});
      assert.equal(res.status, 400, `points=${badP} 应返回 400`);
    }
    await assert.rejects(
      () => engine.views.arbHistory('var:NVDA|rh:NVDA', '4'),
      (err: unknown) => err instanceof VarLighterError && err.code === 'invalid_params',
      '已知含 Var 腿配对须以 invalid_params 拒绝',
    );
    await assert.rejects(
      () => engine.views.arbHistory('xyz:UNKNOWN|entropy:UNKNOWN', '4'),
      (err: unknown) => err instanceof VarLighterError && err.code === 'unknown_symbol',
    );
    assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/arb/history?symbol=a&hours=24&points=120')), 'portfolio');
    assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/arb/history?symbol=a&hours=24&points=120')), true);
    assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/arb/history?symbol=a&extra=1')), false);
  } finally {
    stopped = true;
    await loopPromise;
    engine.close();
  }
});

test('实盘状态机：Hyperliquid placeBatch 同所合并、部分 unknown 重启按 cloid 恢复与跨所/异账号不合并', async t => {
  const dir = makeTempDir('dex-arb-batch-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });

  let clock = T0;
  const pairHl = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const pairCross = makePair(spec('xyz', 'NVDA'), spec('lighter', 'NVDA'));
  const quotes = new Map<string, { bid: number; ask: number }>([
    ['xyz:NVDA', { bid: 180.50, ask: 180.52 }],
    ['entropy:NVDA', { bid: 179.99, ask: 180.01 }],
    ['lighter:NVDA', { bid: 179.99, ask: 180.01 }],
  ]);
  const book = new Map<string, number>();
  const batchQueue: ((orders: readonly BatchVenueOrder[]) => OrderOutcome[])[] = [];
  const batchCalls: { dexes: (string | undefined)[]; clientIds: number[]; reduceOnly: boolean[] }[] = [];
  const singleCalls: { venue: LiveVenue; clientId: number; side: 'buy' | 'sell'; reduceOnly: boolean }[] = [];
  const resolveQueue: Record<LiveVenue, ResolveOutcome[]> = { lighter: [], rh: [], entropy: [], xyz: [] };
  const sentLinks: string[] = [];

  const makeLive = () => createLiveTrader({
    store, now: () => clock, log: () => {},
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: venue => ({
      async place(order) {
        order.beforeSend?.();
        singleCalls.push({ venue, clientId: order.clientId, side: order.side, reduceOnly: order.reduceOnly });
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'single', confirmSource: 'sync', confirmAt: clock };
      },
      async placeBatch(orders, _sig, beforeSend) {
        beforeSend?.();
        batchCalls.push({ dexes: orders.map(o => o.dex), clientIds: orders.map(o => o.clientId), reduceOnly: orders.map(o => o.reduceOnly) });
        const fn = batchQueue.shift();
        const outcomes = fn ? fn(orders) : orders.map(o => ({ kind: 'done' as const, filledQty: o.qty, avgPrice: o.limit, note: 'batch', confirmSource: 'sync' as const, confirmAt: clock }));
        for (const [idx, o] of orders.entries()) {
          const r = outcomes[idx]!;
          if (r.kind === 'done' && r.filledQty > 0) {
            const key = `${o.dex ?? 'io'}:${o.market.coin!}`;
            book.set(key, Math.round(((book.get(key) ?? 0) + (o.side === 'buy' ? 1 : -1) * r.filledQty) * 1e8) / 1e8);
          }
        }
        return outcomes;
      },
      async resolve() {
        return resolveQueue[venue].shift() ?? { kind: 'absent', reason: '查无' };
      },
    }),
    venueProblem: () => null,
    pairOf: key => key === pairHl.key ? pairHl : key === pairCross.key ? pairCross : undefined,
    quote: info => { const q = quotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
    takerFeeBps: () => 0.2,
    account: () => ({ at: clock, snapshot: { collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
    onOrderSent: info => { sentLinks.push(info.cloid); },
  });

  store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, hedgeWaitSec: 2, hedgeRetryMs: 200, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0 }, clock);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairHl.key, pairCross.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  let live = makeLive();

  // 1) 同所双腿（xyz + entropy）开仓走 1 次 placeBatch，其中 xyz 成 1、entropy 返回 unknown -> 重启按 cloid 查到成交转 open
  batchQueue.push(orders => [
    { kind: 'done', filledQty: orders[0]!.qty, avgPrice: 180.5, note: 'xyz ok', confirmSource: 'sync', confirmAt: clock },
    { kind: 'unknown', reason: 'ws timeout' },
  ]);
  const sigHl: LiveSignal = {
    direction: 'a_rich', notionalUsd: 180, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 15,
    check: { entryBps: 5, exitBps: -2, stopBps: 80, slippageBps: 1, minNetBps: 1 },
    strategy: { entrySpread: 28, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, rules: { exitBps: -2, stopBps: 80, maxHoldMinutes: 60 } },
  };
  (live.prepare(pairHl, sigHl, sampleAt(clock, 180.51, 180.0)) as () => void)();
  await live.idle();
  assert.equal(batchCalls.length, 1);
  assert.deepEqual(batchCalls[0]!.dexes, ['xyz', 'io']);
  assert.equal(sentLinks.length, 1, 'entropy 腿已登记 onOrderSent cloid 关联');
  assert.equal(sentLinks[0], cloidOf(batchCalls[0]!.clientIds[1]!));
  const pendingPos = live.active()[0]!;
  assert.equal(pendingPos.pending, null);
  assert.equal(pendingPos.pendingB?.clientId, batchCalls[0]!.clientIds[1]);
  assert.equal(pendingPos.a.qty, 1);

  live = makeLive();
  resolveQueue.entropy.push({ kind: 'done', filledQty: 1, avgPrice: 180.01, note: 'rest filled', confirmSource: 'rest', confirmAt: clock + 2_100 });
  clock += 2_500;
  live.tick();
  await live.idle();
  assert.equal(live.active()[0]!.state, 'open', '重启后仅按 cloid 核实第 2 腿即转入持有');
  assert.equal(singleCalls.length, 0);

  // 平仓同样合并为 1 次 placeBatch
  quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
  live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
  await live.idle();
  assert.equal(batchCalls.length, 2);
  assert.deepEqual(batchCalls[1]!.reduceOnly, [true, true]);
  assert.equal(live.active().length, 0);

  // 2) 跨所配对（xyz|lighter）不合并 placeBatch，走双腿并发 place
  quotes.set('xyz:NVDA', { bid: 180.50, ask: 180.52 });
  const crossPos = live.prepare(pairCross, { ...sigHl, signalAt: clock }, sampleAt(clock, 180.51, 180.0, { symbol: pairCross.key })) as () => void;
  crossPos();
  await live.idle();
  assert.equal(batchCalls.length, 2, '跨所配对不调用 placeBatch');
  assert.deepEqual(singleCalls.map(c => c.venue), ['xyz', 'lighter']);
  assert.equal(live.active()[0]!.state, 'open');
  live.signalClosePosition(live.active()[0]!.id, 'stop', clock);
  await live.idle();
  assert.equal(live.active().length, 0);

  // 3) placeBatch 异常与长度不匹配留双 pending 重启按 cloid 恢复；closing 半成半 unknown 恢复；batchBeforeSend 拦截
  {
    const prevBatches = batchCalls.length;
    batchQueue.push(() => { throw new Error('network reset'); });
    (live.prepare(pairHl, { ...sigHl, signalAt: clock }, sampleAt(clock, 180.51, 180.0)) as () => void)();
    await live.idle();
    const bothPending = live.active()[0]!;
    assert.ok(bothPending.pending && bothPending.pendingB, 'placeBatch 抛异常保留双 pending 等重启核清');
    live = makeLive();
    resolveQueue.xyz.push({ kind: 'done', filledQty: 1, avgPrice: 180.5, note: 'xyz rest', confirmSource: 'rest', confirmAt: clock + 2_100 });
    resolveQueue.entropy.push({ kind: 'done', filledQty: 1, avgPrice: 180.0, note: 'io rest', confirmSource: 'rest', confirmAt: clock + 2_100 });
    clock += 2_500;
    live.tick();
    await live.idle();
    assert.equal(live.active()[0]!.state, 'open');

    // closing 合批半成（a 平掉）+ 半 unknown（b 保留 pendingB），重启查单平清
    quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
    batchQueue.push(orders => [
      { kind: 'done', filledQty: orders[0]!.qty, avgPrice: 180.2, note: 'close a ok', confirmSource: 'sync', confirmAt: clock },
      { kind: 'unknown', reason: 'close b lost' },
    ]);
    live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
    await live.idle();
    const closingPos = live.active()[0]!;
    assert.equal(closingPos.state, 'closing');
    assert.equal(closingPos.pending, null);
    assert.ok(closingPos.pendingB);
    live = makeLive();
    resolveQueue.entropy.push({ kind: 'done', filledQty: 1, avgPrice: 180.2, note: 'close b rest', confirmSource: 'rest', confirmAt: clock + 2_100 });
    clock += 2_500;
    live.tick();
    await live.idle();
    assert.equal(live.active().length, 0);
    assert.equal(batchCalls.length, prevBatches + 2);

    // placeBatch 返回长度不匹配（2 单只回 1 条）：不记部分成交，保留双 pending/pendingB，重启按 cloid 核清
    quotes.set('xyz:NVDA', { bid: 180.50, ask: 180.52 });
    batchQueue.push(orders => [{ kind: 'done', filledQty: orders[0]!.qty, avgPrice: 180.5, note: 'only 1', confirmSource: 'sync', confirmAt: clock }]);
    clock += 4_000;
    (live.prepare(pairHl, { ...sigHl, signalAt: clock }, sampleAt(clock, 180.51, 180.0)) as () => void)();
    await live.idle();
    const mismatchPos = live.active()[0]!;
    assert.equal(mismatchPos.a.qty, 0);
    assert.equal(mismatchPos.b.qty, 0);
    assert.ok(mismatchPos.pending && mismatchPos.pendingB, '返回长度不匹配保留双 pending');
    live = makeLive();
    resolveQueue.xyz.push({ kind: 'done', filledQty: 1, avgPrice: 180.5, note: 'xyz mismatch rest', confirmSource: 'rest', confirmAt: clock + 2_100 });
    resolveQueue.entropy.push({ kind: 'done', filledQty: 1, avgPrice: 180.0, note: 'io mismatch rest', confirmSource: 'rest', confirmAt: clock + 2_100 });
    clock += 2_500;
    live.tick();
    await live.idle();
    assert.equal(live.active()[0]!.state, 'open');
    quotes.set('xyz:NVDA', { bid: 179.50, ask: 179.52 });
    live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
    await live.idle();
    assert.equal(live.active().length, 0);
  }

  // batchBeforeSend 拦截（超 openSignalMaxLagMs）：placeBatch 被拒返回 notSent，无成交且结束为 not_filled
  {
    quotes.set('xyz:NVDA', { bid: 180.50, ask: 180.52 });
    const dirLag = makeTempDir('dex-arb-lag-');
    const storeLag = openVarLighterStore(path.join(dirLag, 'varlighter.sqlite'));
    t.after(() => { storeLag.close(); removeTempDir(dirLag); });
    let lagClock = T0;
    let passedToExchange = 0;
    storeLag.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 100 }, lagClock);
    storeLag.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairHl.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, lagClock);
    const liveLag = createLiveTrader({
      store: storeLag, now: () => lagClock, log: () => {},
      keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
      trader: () => ({
        async place() { throw new Error('不应走单腿 place'); },
        async placeBatch(orders, _sig, beforeSend) {
          lagClock += 200;
          try { beforeSend?.(); } catch (err) {
            return orders.map(() => ({ kind: 'done' as const, filledQty: 0, avgPrice: null, note: `没有发出：${err instanceof Error ? err.message : String(err)}` }));
          }
          passedToExchange++;
          return orders.map(o => ({ kind: 'done' as const, filledQty: o.qty, avgPrice: o.limit, note: 'ok' }));
        },
        async resolve() { return { kind: 'absent', reason: '查无' }; },
      }),
      venueProblem: () => null,
      pairOf: k => k === pairHl.key ? pairHl : undefined,
      quote: info => { const q = quotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: lagClock, changedAt: lagClock - 1_000 } : null; },
      takerFeeBps: () => 0.2,
      account: () => ({ at: lagClock, snapshot: { collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ collateral: 2000, available: 2000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    (liveLag.prepare(pairHl, { ...sigHl, signalAt: lagClock }, sampleAt(lagClock, 180.51, 180.0)) as () => void)();
    await liveLag.idle();
    assert.equal(passedToExchange, 0, 'batchBeforeSend 超限后整批 0 发送');
    assert.equal(liveLag.active().length, 0);
    assert.equal(storeLag.liveClosed(5)[0]?.closeReason, 'not_filled');
  }

  // 4) 历史遗留异账号（accountHash 不一致）即使同为 HL 也不走 placeBatch（触发 bindingProblem/不合批）
  store.saveLive({
    id: 'l-diff-acct', symbol: pairHl.key, paperId: 'l-diff-acct', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: clock, updatedAt: clock, closedAt: null,
    a: { venue: 'xyz', accountHash: accountHashOf('xyz', ALL_KEYS)!, symbol: 'xyz:NVDA', side: 'sell', qty: 1, entryQuote: 180.5, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: pairHl.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: 'other_account_hash', symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: pairHl.b.market, code: 'NVDA' },
    plan: { qty: 1, limit: 180, bLimit: 180.2 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
  });
  live = makeLive();
  live.signalClosePosition('l-diff-acct', 'manual', clock);
  await live.idle();
  assert.equal(live.active()[0]!.state, 'stuck');
});

test('实盘状态机：parallel_ioc 瘸腿硬上限 parallelHedgeLimit（META 追高阻断、优于平第一腿才追、部分成交与估算价兜底）', async t => {
  const dir = makeTempDir('dex-arb-cap-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });

  let clock = T0;
  const metaA = spec('xyz', 'META', { id: 8, sizeDecimals: 3, priceDecimals: 2, mark: 650, index: 650, takerFeeBps: 0.9 });
  const metaB = spec('entropy', 'META', { id: 20, sizeDecimals: 3, priceDecimals: 2, mark: 650, index: 650, takerFeeBps: 0.2 });
  const metaPair = makePair(metaA, metaB);
  const quotes = new Map<string, { bid: number; ask: number }>();
  const placeQueue: Record<LiveVenue, ((o: VenueOrder) => OrderOutcome)[]> = { lighter: [], rh: [], entropy: [], xyz: [] };
  const sent: { venue: LiveVenue; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }[] = [];
  const traderOf = (venue: LiveVenue) => ({
    async place(order: VenueOrder): Promise<OrderOutcome> {
      order.beforeSend?.();
      sent.push({ venue, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly });
      const fn = placeQueue[venue].shift();
      return fn ? fn(order) : { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled', confirmSource: 'sync', confirmAt: clock };
    },
    async resolve(): Promise<ResolveOutcome> { return { kind: 'absent', reason: '查无' }; },
  });

  store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0 }, clock);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [metaPair.key], limits: { perTradeUsd: 1000, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  const live = createLiveTrader({
    store, now: () => clock, log: () => {},
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: venue => traderOf(venue),
    venueProblem: () => null,
    pairOf: key => key === metaPair.key ? metaPair : undefined,
    quote: info => { const q = quotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
    takerFeeBps: info => info.market.takerFeeBps ?? 0,
    account: () => ({ at: clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
  });

  // 1) 复现 META 案例：xyz 卖 0.769 @ 651.01，entropy 未成交且卖一跳到 651.46（越过经济边界 651.02）→ 0 笔追单，直接买回 xyz
  quotes.set('xyz:META', { bid: 650.36, ask: 650.41 });
  quotes.set('entropy:META', { bid: 649.53, ask: 649.65 });
  placeQueue.xyz.push(() => {
    quotes.set('xyz:META', { bid: 650.98, ask: 651.03 });
    quotes.set('entropy:META', { bid: 651.35, ask: 651.46 });
    return { kind: 'done', filledQty: 0.769, avgPrice: 651.01, note: 'xyz sold', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc miss', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.xyz.push(() => ({ kind: 'done', filledQty: 0.769, avgPrice: 651.03, note: 'flattened', confirmSource: 'sync', confirmAt: clock }));

  const metaSig: LiveSignal = {
    direction: 'a_rich', notionalUsd: 500, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 21,
    check: { entryBps: 12.8, exitBps: -1.5, stopBps: 45.6, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: 8.74, entryBaseline: -6.19, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -1.5, stopBps: 45.6, maxHoldMinutes: 30 } },
  };
  (live.prepare(metaPair, metaSig, sampleAt(clock, 650.385, 649.59, { symbol: metaPair.key, aBid0: 650.36, aAsk0: 650.41, bBid0: 649.53, bAsk0: 649.65 })) as () => void)();
  await live.idle();
  assert.deepEqual(sent.map(s => `${s.venue} ${s.side} ${s.qty}${s.reduceOnly ? ' R' : ''}`), [
    'xyz sell 0.769',
    'entropy buy 0.769',
    'xyz buy 0.769 R',
  ]);
  const closed1 = store.liveClosed(5)[0]!;
  assert.equal(closed1.closeReason, 'single_leg');
  assert.ok((closed1.netUsd ?? -9) > -0.2, '直接平第一腿净亏控制在约 -$0.13 以内，而非 -$1.20');

  // 2) 追单代价 > 直接平第一腿（即使 top 仍在 hedgeEdgeBps=5 经济边界内，但直接平第一腿获利更多 → 不追单，直接平仓）
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 650.50, ask: 650.55 });
  quotes.set('entropy:META', { bid: 649.50, ask: 649.55 });
  placeQueue.xyz.push(o => {
    // 第一腿卖在 650.50，随后 xyz 急跌至 648.50（直接买回平仓毛利 +30.7 bps），entropy 在 649.60（仍在 hedgeEdgeBps=5 边界 650.57 内，但不如平 xyz！）
    quotes.set('xyz:META', { bid: 648.45, ask: 648.50 });
    quotes.set('entropy:META', { bid: 649.50, ask: 649.60 });
    return { kind: 'done', filledQty: o.qty, avgPrice: 650.50, note: 'xyz sold', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc miss', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 648.50, note: 'take profit flatten', confirmSource: 'sync', confirmAt: clock }));

  (live.prepare(metaPair, { ...metaSig, signalAt: clock, strategy: { ...metaSig.strategy, entryBaseline: 0 } }, sampleAt(clock, 650.525, 649.525, { symbol: metaPair.key, aBid0: 650.50, aAsk0: 650.55, bBid0: 649.50, bAsk0: 649.55 })) as () => void)();
  await live.idle();
  assert.deepEqual(sent.map(s => `${s.venue} ${s.side}${s.reduceOnly ? ' R' : ''}`), ['xyz sell', 'entropy buy', 'xyz buy R']);
  assert.ok((store.liveClosed(5)[0]!.netUsd ?? 0) > 1.4, '直接平第一腿锁定高额盈利而非硬追 B');

  // 3) top 在硬上限内：允许补单，且限价严格被经济边界封顶（不按 650.85 + 30bps = 652.80 放行）
  live.resume();
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
  quotes.set('entropy:META', { bid: 649.80, ask: 649.90 });
  placeQueue.xyz.push(() => {
    quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
    quotes.set('entropy:META', { bid: 650.70, ask: 650.85 });
    return { kind: 'done', filledQty: 0.769, avgPrice: 651.01, note: 'xyz sold', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(
    () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc miss', confirmSource: 'sync', confirmAt: clock }),
    o => ({ kind: 'done', filledQty: o.qty, avgPrice: 650.85, note: 'hedged', confirmSource: 'sync', confirmAt: clock }),
  );
  (live.prepare(metaPair, { ...metaSig, signalAt: clock }, sampleAt(clock, 651.025, 649.85, { symbol: metaPair.key, aBid0: 651.00, aAsk0: 651.05, bBid0: 649.80, bAsk0: 649.90 })) as () => void)();
  await live.idle();
  assert.equal(live.active().length, 1);
  assert.equal(live.active()[0]!.state, 'open');
  assert.ok(sent[2]!.venue === 'entropy' && sent[2]!.limit <= 651.08, `补单限价 ${sent[2]!.limit} 须严格被经济边界封顶`);
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 651.05, note: 'closed', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 650.70, note: 'closed', confirmSource: 'sync', confirmAt: clock }));
  live.signalClosePosition(live.active()[0]!.id, 'stop', clock);
  await live.idle();

  // 4) 对称 leadName='b' 部分成交 + 对手越界：只平多余 B，保留已配对 0.4/0.4 为 open
  live.resume();
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
  quotes.set('entropy:META', { bid: 649.80, ask: 649.90 });
  placeQueue.xyz.push(() => {
    // A 只成交 0.4，同时 xyz 买一大幅跌破经济边界（650.10 < 650.20）
    quotes.set('xyz:META', { bid: 648.00, ask: 648.10 });
    return { kind: 'done', filledQty: 0.4, avgPrice: 651.00, note: 'partial a', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0.769, avgPrice: 649.90, note: 'full b', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0.369, avgPrice: 649.85, note: 'flatten excess b', confirmSource: 'sync', confirmAt: clock }));
  (live.prepare(metaPair, { ...metaSig, signalAt: clock }, sampleAt(clock, 651.025, 649.85, { symbol: metaPair.key, aBid0: 651.00, aAsk0: 651.05, bBid0: 649.80, bAsk0: 649.90 })) as () => void)();
  await live.idle();
  assert.equal(live.active().length, 1);
  assert.deepEqual([live.active()[0]!.state, live.active()[0]!.singleLeg, live.active()[0]!.a.qty, live.active()[0]!.b.qty - live.active()[0]!.b.exitQty], ['open', true, 0.4, 0.4]);
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 648.10, note: 'closed', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 649.80, note: 'closed', confirmSource: 'sync', confirmAt: clock }));
  live.signalClosePosition(live.active()[0]!.id, 'stop', clock);
  await live.idle();

  // 5) 第一腿估算价（avgPrice=null）退回 plan.bLimit 封顶，以及极端暴利导致 hedgeBound=null 时 fail-closed 直接平第一腿
  live.resume();
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
  quotes.set('entropy:META', { bid: 649.80, ask: 649.90 });
  placeQueue.xyz.push(() => {
    quotes.set('entropy:META', { bid: 652.00, ask: 652.10 }); // 越过开仓计划 bLimit
    return { kind: 'done', filledQty: 0.769, avgPrice: null, note: 'est', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'miss', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 651.05, note: 'flattened', confirmSource: 'sync', confirmAt: clock }));
  (live.prepare(metaPair, { ...metaSig, signalAt: clock }, sampleAt(clock, 651.025, 649.85, { symbol: metaPair.key, aBid0: 651.00, aAsk0: 651.05, bBid0: 649.80, bAsk0: 649.90 })) as () => void)();
  await live.idle();
  assert.deepEqual(sent.map(s => `${s.venue} ${s.side}${s.reduceOnly ? ' R' : ''}`), ['xyz sell', 'entropy buy', 'xyz buy R']);

  // a_cheap 下 xyz 买在 100 但 xyz 暴涨到 300（flattenGrossBps = +20000 > 10000，hedgeBound 返回 null → fail-closed 立刻平 xyz）
  live.resume();
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 100.00, ask: 100.05 });
  quotes.set('entropy:META', { bid: 100.60, ask: 100.65 });
  placeQueue.xyz.push(o => {
    quotes.set('xyz:META', { bid: 300.00, ask: 300.10 });
    return { kind: 'done', filledQty: o.qty, avgPrice: 100.05, note: 'xyz bought', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(() => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'miss', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 300.00, note: 'tp flatten', confirmSource: 'sync', confirmAt: clock }));
  const cheapSig: LiveSignal = {
    direction: 'a_cheap', notionalUsd: 100, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 20,
    check: { entryBps: 10, exitBps: -1.5, stopBps: 50, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: -60, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -1.5, stopBps: 50, maxHoldMinutes: 30 } },
  };
  (live.prepare(metaPair, cheapSig, sampleAt(clock, 100.025, 100.625, { symbol: metaPair.key, aBid0: 100.00, aAsk0: 100.05, bBid0: 100.60, bAsk0: 100.65 })) as () => void)();
  await live.idle();
  assert.deepEqual(sent.map(s => `${s.venue} ${s.side}${s.reduceOnly ? ' R' : ''}`), ['xyz buy', 'entropy sell', 'xyz sell R']);

  // 6) 连续两拍由 window.limit (prevLimit) 仅收紧不放宽 + a_cheap + leadName='b' + ratio=2 象限验证
  live.resume();
  sent.length = 0;
  clock += 6 * 60_000;
  quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
  quotes.set('entropy:META', { bid: 649.80, ask: 649.90 });
  placeQueue.xyz.push(o => {
    // 第一轮 xyz 卖在 651.00，entropy 在 650.00 -> window.limit 由 slip 650.00+30bps=651.95 与 economic(651.02) 收紧为 651.02；不对！若第一轮 entropy 卖一 649.00，slip = 649.00+30bps = 650.95 < economic(651.02)，于是 window.limit 锁在 650.95!
    quotes.set('xyz:META', { bid: 651.00, ask: 651.05 });
    quotes.set('entropy:META', { bid: 648.95, ask: 649.00 });
    return { kind: 'done', filledQty: o.qty, avgPrice: 651.00, note: 'xyz sold', confirmSource: 'sync', confirmAt: clock };
  });
  placeQueue.entropy.push(
    () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'open miss', confirmSource: 'sync', confirmAt: clock }),
    () => ({ kind: 'done', filledQty: 0.4, avgPrice: 649.00, note: 'partial retry 1', confirmSource: 'sync', confirmAt: clock }),
  );
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 651.05, note: 'flatten rem', confirmSource: 'sync', confirmAt: clock }));
  (live.prepare(metaPair, { ...metaSig, signalAt: clock }, sampleAt(clock, 651.025, 649.85, { symbol: metaPair.key, aBid0: 651.00, aAsk0: 651.05, bBid0: 649.80, bAsk0: 649.90 })) as () => void)();
  await live.idle();
  assert.ok(sent[2]!.venue === 'entropy' && sent[2]!.limit <= 650.95, `第 1 轮收紧后的 window.limit 为 ${sent[2]!.limit}`);
  // 第 2 拍：entropy 卖一跳到 651.00（虽低于经济边界 651.02，但已超过上轮锁定的 prevLimit 650.95 → 不追单，直接平多余 0.369 xyz）
  quotes.set('entropy:META', { bid: 650.95, ask: 651.00 });
  clock += 500;
  live.tick();
  await live.idle();
  assert.deepEqual([live.active()[0]!.state, live.active()[0]!.a.qty - live.active()[0]!.a.exitQty, live.active()[0]!.b.qty], ['open', 0.4, 0.4]);
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 651.05, note: 'close', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 650.95, note: 'close', confirmSource: 'sync', confirmAt: clock }));
  live.signalClosePosition(live.active()[0]!.id, 'stop', clock);
  await live.idle();

  // ratio=2 + a_cheap + leadName='b'：B 卖出 1 份，A 买一跳越过折算上限 → 不追 A，立刻平 B
  const dirRatio = makeTempDir('dex-arb-ratio-');
  const storeRatio = openVarLighterStore(path.join(dirRatio, 'varlighter.sqlite'));
  t.after(() => { storeRatio.close(); removeTempDir(dirRatio); });
  let rClock = T0;
  const rPair = makePair(spec('xyz', 'XAU2', { id: 31, sizeDecimals: 2, priceDecimals: 2, takerFeeBps: 0.9 }), spec('entropy', 'PAXG2', { id: 32, sizeDecimals: 2, priceDecimals: 2, takerFeeBps: 0.2 }), 2);
  const rQuotes = new Map<string, { bid: number; ask: number }>([
    ['xyz:XAU2', { bid: 200.00, ask: 200.04 }],
    ['entropy:PAXG2', { bid: 100.50, ask: 100.52 }],
  ]);
  const rSent: string[] = [];
  const rPlace: Record<LiveVenue, ((o: VenueOrder) => OrderOutcome)[]> = { lighter: [], rh: [], entropy: [], xyz: [] };
  storeRatio.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeEdgeBps: 5, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0 }, rClock);
  storeRatio.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [rPair.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, rClock);
  const rLive = createLiveTrader({
    store: storeRatio, now: () => rClock, log: () => {},
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: venue => ({
      async place(order) {
        order.beforeSend?.();
        rSent.push(`${venue} ${order.side} ${order.qty}${order.reduceOnly ? ' R' : ''}`);
        const fn = rPlace[venue].shift();
        return fn ? fn(order) : { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok', confirmSource: 'sync', confirmAt: rClock };
      },
      async resolve() { return { kind: 'absent', reason: '查无' }; },
    }),
    venueProblem: () => null,
    pairOf: k => k === rPair.key ? rPair : undefined,
    quote: info => { const q = rQuotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: rClock, changedAt: rClock - 1_000 } : null; },
    takerFeeBps: info => info.market.takerFeeBps ?? 0,
    account: () => ({ at: rClock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  // A=0, B 卖出在 100.50（entryBaseline=0, hedgeEdgeBps=5 → A 买入上限 = 100.50*2*(1 - 5/10000) = 200.899），此时 A 买一飙升到 201.20（越界）→ 不追 A，直接买回平掉 B！
  rPlace.xyz.push(() => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'a miss', confirmSource: 'sync', confirmAt: rClock }));
  rPlace.entropy.push(
    o => { rQuotes.set('xyz:XAU2', { bid: 201.10, ask: 201.20 }); return { kind: 'done', filledQty: o.qty, avgPrice: 100.50, note: 'b sold', confirmSource: 'sync', confirmAt: rClock }; },
    o => ({ kind: 'done', filledQty: o.qty, avgPrice: 100.52, note: 'b flattened', confirmSource: 'sync', confirmAt: rClock }),
  );
  const rSig: LiveSignal = {
    direction: 'a_cheap', notionalUsd: 200, signalAt: rClock, openMode: 'parallel_ioc', iocSlippageBps: 15,
    check: { entryBps: 10, exitBps: -2, stopBps: 50, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: -48, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -2, stopBps: 50, maxHoldMinutes: 30 } },
  };
  (rLive.prepare(rPair, rSig, sampleAt(rClock, 200.02, 100.51, { symbol: rPair.key, ratio: 2, aBid0: 200.00, aAsk0: 200.04, bBid0: 100.50, bAsk0: 100.52 })) as () => void)();
  await rLive.idle();
  assert.deepEqual(rSent, ['xyz buy 0.99', 'entropy sell 1.98', 'entropy buy 1.98 R']);
  assert.equal(storeRatio.liveClosed(5)[0]?.closeReason, 'single_leg');

  // 第一腿估算价且缺少 plan.bLimit 时 fail-closed 返回 null，直接平第一腿不追单
  storeRatio.saveLive({
    id: 'l-no-blimit', symbol: rPair.key, paperId: 'l-no-blimit', direction: 'a_rich', ratio: 2, state: 'opening', step: 'settle', openMode: 'parallel_ioc',
    openedAt: rClock, updatedAt: rClock, closedAt: null,
    a: { venue: 'xyz', accountHash: accountHashOf('xyz', ALL_KEYS)!, symbol: 'xyz:XAU2', side: 'sell', qty: 1, entryQuote: 200, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: true, market: rPair.a.market, code: 'XAU2' },
    b: { venue: 'entropy', accountHash: accountHashOf('entropy', ALL_KEYS)!, symbol: 'io:PAXG2', side: 'buy', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: rPair.b.market, code: 'PAXG2' },
    plan: { qty: 1, limit: 200 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
  });
  const rLiveNoPlan = createLiveTrader({
    store: storeRatio, now: () => rClock, log: () => {},
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: venue => ({
      async place(order) {
        rSent.push(`${venue} ${order.side} ${order.qty}${order.reduceOnly ? ' R' : ''}`);
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok', confirmSource: 'sync', confirmAt: rClock };
      },
      async resolve() { return { kind: 'absent', reason: '查无' }; },
    }),
    venueProblem: () => null,
    pairOf: k => k === rPair.key ? rPair : undefined,
    quote: info => { const q = rQuotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: rClock, changedAt: rClock - 1_000 } : null; },
    takerFeeBps: info => info.market.takerFeeBps ?? 0,
    account: () => ({ at: rClock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
  });
  rSent.length = 0;
  rQuotes.set('xyz:XAU2', { bid: 200.00, ask: 200.04 });
  rQuotes.set('entropy:PAXG2', { bid: 100.10, ask: 100.12 });
  await rLiveNoPlan.drive();
  assert.deepEqual(rSent, ['xyz buy 1 R']);
});

test('v0.146.0 统一策略模式接口 pair-mode：互斥切换、联动实盘白名单、规格原子确认、存量保护、减险绕过代理、并发隔离与状态视图边界', async t => {
  const dir = makeTempDir('dex-pair-mode-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  keys.set('lighter', ALL_KEYS.lighter!);

  let clock = T0;
  let roleMode: 'agent' | 'missing' = 'agent';
  let holdNextRole = false;
  let holdingRole = false;
  let holdRoleGate = () => {};
  const sockets: IntegrationFakeSocket[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.includes('variational.io')) {
      return Response.json({
        listings: [{
          ticker: 'AAPL', name: 'Apple', mark_price: '228',
          quotes: { size_1k: { bid: '227.9', ask: '228.1' } },
        }],
      });
    }
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: [
            { name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
            { name: `${dex}:AAPL`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
            { name: `${dex}:TSLA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
          ],
          collateralToken: 0,
        },
        [
          { markPx: '180.0', oraclePx: '180.0', funding: '0.00001' },
          { markPx: '228.0', oraclePx: '228.0', funding: '0.00001' },
          { markPx: '345.0', oraclePx: '345.0', funding: '0.00001' },
        ],
      ]);
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'userRole') {
      const snapshotRole = roleMode;
      if (holdNextRole) {
        holdNextRole = false;
        holdingRole = true;
        await new Promise<void>(resolve => { holdRoleGate = () => { holdingRole = false; resolve(); }; });
      }
      return Response.json(snapshotRole === 'agent' ? { role: 'agent', data: { user: MAIN_ADDR } } : { role: 'missing' });
    }
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, name: 'test', validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '2000.0', hold: '0' }] });
    if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '2000.0', totalMarginUsed: '0' }, withdrawable: '2000.0', assetPositions: [] });
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') {
      return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    }
    return Response.json({});
  };

  const nvdaKey = 'xyz:NVDA|entropy:NVDA';
  const aaplKey = 'xyz:AAPL|entropy:AAPL';
  const tslaKey = 'xyz:TSLA|entropy:TSLA';
  const varAaplKey = 'var:AAPL|entropy:AAPL';

  // 预置存量配置：
  // 1) aaplKey 处于待确认规格（未进 confirmed）；
  // 2) tslaKey 已启用普通策略但故意未进 liveSettings.pairs（模拟存量仅观察配置，不得被切换别的配对顺带拉入实盘）；
  // 3) arbConfig.enabled = false 但 pairs 里残留 ['xyz:TSLA|entropy:TSLA']（不得在切换 NVDA 时被唤醒）。
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, slippageBps: 1, minNetBps: 1 },
    symbols: {
      [tslaKey]: { ...DEFAULT_SYMBOL, enabled: true },
    },
    confirmed: [nvdaKey, varAaplKey],
    combos: ['var|entropy', 'xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: false,
    pairs: [tslaKey],
  }, clock);
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: false,
    pairs: [],
  }, clock);
  store.addSamples([
    ...Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0, 180.0, { symbol: nvdaKey })),
    ...Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 228.0, 228.0, { symbol: aaplKey })),
  ]);

  const engine = createVarLighterEngine({
    store,
    fetchImpl: fetchImpl as typeof fetch,
    now: () => clock,
    signerProblem: () => null,
    liveKeys: keys,
    connect: () => { const s = new IntegrationFakeSocket(); sockets.push(s); return s; },
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  await engine.pollVar(new AbortController().signal);
  for (const s of sockets) if (s.readyState === 0) s.open();
  await engine.refreshAccounts(() => new AbortController().signal);
  for (const sock of sockets) {
    const coins = sock.sent.map(m => (m as { subscription?: { coin?: string } }).subscription?.coin).filter((c): c is string => typeof c === 'string');
    if (coins.includes('xyz:NVDA')) sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: '179.99', sz: '50', n: 1 }, { px: '180.01', sz: '50', n: 1 }] } });
    if (coins.includes('io:NVDA')) sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '179.99', sz: '50', n: 1 }, { px: '180.01', sz: '50', n: 1 }] } });
    if (coins.includes('xyz:AAPL')) sock.push({ channel: 'bbo', data: { coin: 'xyz:AAPL', time: clock, bbo: [{ px: '227.99', sz: '50', n: 1 }, { px: '228.01', sz: '50', n: 1 }] } });
    if (coins.includes('io:AAPL')) sock.push({ channel: 'bbo', data: { coin: 'io:AAPL', time: clock, bbo: [{ px: '227.99', sz: '50', n: 1 }, { px: '228.01', sz: '50', n: 1 }] } });
  }
  engine.sampleLive();

  const views = varLighterViews({ engine, error: null });

  // 1) 写接口不得放进只读令牌白名单
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/pair-mode')), false);

  // 2) 参数校验与拒绝路径（Var 腿拒自适应、未知字段拒、待确认规格缺 confirmSpec 拒、过期 revision 409）
  const badField = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'adaptive', extra: 1 } }, () => {});
  assert.equal(badField.status, 400);
  const badVarArb = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: varAaplKey, mode: 'adaptive' } }, () => {});
  assert.equal(badVarArb.status, 400);
  const unconfirmedRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: aaplKey, mode: 'adaptive' } }, () => {});
  assert.equal(unconfirmedRes.status, 400);
  const staleRevRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'adaptive', revision: 99 } }, () => {});
  assert.equal(staleRevRes.status, 409);

  // 2b) arbConfig.enabled = false 时切换无关 Var 配对不得覆盖或唤醒历史休眠 arbConfig.pairs；且 arbView 统计与 gate 受 enabled 门控（P2-3）
  const varPreRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: varAaplKey, mode: 'normal' } }, () => {});
  assert.equal(varPreRes.status, 200);
  assert.deepEqual(engine.views.arb().config, { ...DEFAULT_ARB_CONFIG, enabled: false, pairs: [tslaKey] }, '非自适应切换不修改休眠中的 arbConfig');
  const dormantArbView = engine.views.arb();
  assert.equal(dormantArbView.summary.selectedPairs, 0, '未启用自适应模块时 selectedPairs 计为 0');
  assert.equal(dormantArbView.candidates.find(c => c.key === tslaKey)?.gate, null, '未启用自适应模块时休眠配对不触发 gate');
  await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: varAaplKey, mode: 'off' } }, () => {});

  // 3) 切换 NVDA 为自适应：自动入实盘白名单；且不唤醒休眠 tslaKey，也不顺带把 tslaKey 拉入实盘白名单
  const nvdaArbRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'adaptive', revision: engine.views.state().settings.revision } }, () => {});
  assert.equal(nvdaArbRes.status, 200);
  assert.deepEqual(engine.views.arb().config.pairs, [nvdaKey], '不唤醒历史休眠列表里的 tslaKey');
  assert.deepEqual(engine.live()!.settings().pairs, [nvdaKey], '仅将当前操作的 nvdaKey 加入实盘白名单，不顺带拉入存量 tslaKey');
  const nvdaRow = engine.views.state().rows.find(r => r.key === nvdaKey)!;
  assert.equal(nvdaRow.arb, true);
  assert.equal(nvdaRow.arbReady, true);
  assert.equal(typeof nvdaRow.entryBpsRich, 'number');
  assert.equal(typeof nvdaRow.entryBpsCheap, 'number');

  // 4) 切为 normal（普通）：自动从自适应列表移除（且零配对时 arb.enabled 降为 false），自动加入默认自动配置且保留在实盘白名单
  const nvdaNormRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'normal' } }, () => {});
  assert.equal(nvdaNormRes.status, 200);
  assert.equal(engine.views.arb().config.enabled, false);
  assert.deepEqual(engine.views.arb().config.pairs, []);
  assert.equal(engine.views.state().settings.symbols[nvdaKey]?.enabled, true);
  assert.equal(engine.views.state().settings.auto.includes(nvdaKey), true);
  assert.deepEqual(engine.live()!.settings().pairs, [nvdaKey]);

  // 5) 切 Var 配对为 normal：仅启用采集，绝不加入实盘白名单
  const varNormRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: varAaplKey, mode: 'normal' } }, () => {});
  assert.equal(varNormRes.status, 200);
  assert.equal(engine.views.state().settings.symbols[varAaplKey]?.enabled, true);
  assert.equal(engine.live()!.settings().pairs.includes(varAaplKey), false, 'Var 腿配对绝不加入实盘白名单');

  // 6) 实盘总开关开启时：带 confirmSpec 的 AAPL 启用会先核验 HL 代理；失败时三者（confirmed / arbConfig / liveSettings）全原子不落盘
  await engine.views.liveSettings({ on: true });
  roleMode = 'missing';
  const deniedAaplRes = await routePage(views, {
    method: 'POST', path: 'pair-mode', query: [],
    body: { symbol: aaplKey, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  assert.equal(deniedAaplRes.status, 400);
  assert.equal(engine.views.state().settings.confirmed.includes(aaplKey), false, '代理失败时规格确认也原子回滚');
  assert.equal(engine.views.arb().config.pairs.includes(aaplKey), false);
  assert.equal(engine.live()!.settings().pairs.includes(aaplKey), false);

  // 7) 减险路径（mode: 'off'）：即使实盘总开关开启且 HL 代理失效（missing）也必须允许立即停用并移出实盘白名单
  roleMode = 'agent';
  await engine.views.liveSettings({ on: true });
  roleMode = 'missing';
  const offDuringOutage = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'off' } }, () => {});
  assert.equal(offDuringOutage.status, 200);
  assert.equal(engine.views.state().settings.symbols[nvdaKey]?.enabled, false);
  assert.equal(engine.live()!.settings().pairs.includes(nvdaKey), false);

  // 8) 并发乱序防护：异步 HL 核验期间有更新的操作介入，旧请求返回 409 superseded 且不得污染状态
  roleMode = 'agent';
  await engine.views.liveSettings({ on: true });
  holdNextRole = true;
  const pendingModeReq = routePage(views, {
    method: 'POST', path: 'pair-mode', query: [],
    body: { symbol: aaplKey, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  while (!holdingRole) await new Promise(resolve => setTimeout(resolve, 1));
  const racingModeReq = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: nvdaKey, mode: 'adaptive' } }, () => {});
  assert.equal(racingModeReq.status, 200);
  holdRoleGate();
  const supersededModeRes = await pendingModeReq;
  assert.equal(supersededModeRes.status, 409);
  assert.equal(engine.views.state().settings.confirmed.includes(aaplKey), false, '被取代的请求不得写入 confirmed');
  assert.deepEqual(engine.views.arb().config.pairs, [nvdaKey]);
  assert.deepEqual(engine.live()!.settings().pairs, [nvdaKey]);

  // 9) 成功确认并启用 AAPL 为自适应，验证 orphans() 支持失联自适应配对停用
  const okAaplRes = await routePage(views, {
    method: 'POST', path: 'pair-mode', query: [],
    body: { symbol: aaplKey, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  assert.equal(okAaplRes.status, 200);
  assert.equal(engine.views.state().settings.confirmed.includes(aaplKey), true);
  assert.deepEqual(engine.views.arb().config.pairs, [aaplKey, nvdaKey]);
  assert.deepEqual(engine.live()!.settings().pairs, [aaplKey, nvdaKey]);

  // 9b) arbReady === false 的自适应配对在 StateRow 中不暴露占位 maxEntryBps
  const unreadyTslaRes = await routePage(views, { method: 'POST', path: 'pair-mode', query: [], body: { symbol: tslaKey, mode: 'adaptive', confirmSpec: true } }, () => {});
  assert.equal(unreadyTslaRes.status, 200);
  const tslaStateRow = engine.views.state().rows.find(r => r.key === tslaKey)!;
  assert.equal(tslaStateRow.arb, true);
  assert.equal(tslaStateRow.arbReady, false);
  assert.equal(tslaStateRow.entryBpsRich, null);
  assert.equal(tslaStateRow.entryBpsCheap, null);
  assert.equal(tslaStateRow.entryBps, DEFAULT_SYMBOL.entryBps);

  // 模拟失联配对停用：将一条不存在于目录中的旧自适应配对塞进状态库并验证 mode: 'off' 可清理
  const goneKey = 'xyz:GONE|entropy:GONE';
  const dir2 = makeTempDir('dex-pair-orphan-');
  const store2 = openVarLighterStore(path.join(dir2, 'varlighter.sqlite'));
  store2.setState(SETTINGS_KEY, engine.views.state().settings, clock);
  store2.setState(ARB_CONFIG_KEY, { ...engine.views.arb().config, enabled: true, pairs: [aaplKey, nvdaKey, goneKey] }, clock);
  const sockets2: IntegrationFakeSocket[] = [];
  const engine2 = createVarLighterEngine({ store: store2, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null, liveKeys: keys, connect: () => { const s = new IntegrationFakeSocket(); sockets2.push(s); return s; } });
  t.after(() => { engine2.close(); removeTempDir(dir2); });
  engine2.startStreams();
  await engine2.refreshCatalog(new AbortController().signal, 'entropy');
  await engine2.refreshCatalog(new AbortController().signal, 'xyz');
  for (const s of sockets2) if (s.readyState === 0) s.open();
  for (const sock of sockets2) {
    const coins = sock.sent.map(m => (m as { subscription?: { coin?: string } }).subscription?.coin).filter((c): c is string => typeof c === 'string');
    if (coins.includes('xyz:NVDA')) sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: '179.99', sz: '50', n: 1 }, { px: '180.01', sz: '50', n: 1 }] } });
    if (coins.includes('io:NVDA')) sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '179.99', sz: '50', n: 1 }, { px: '180.01', sz: '50', n: 1 }] } });
  }
  const orphanRow = engine2.views.state().orphans.find(o => o.key === goneKey);
  assert.ok(orphanRow, '失联自适应配对进入 orphans 列表');
  assert.equal(orphanRow.enabled, true);
  assert.equal(orphanRow.arb, true);
  const cleanGoneRes = await routePage(varLighterViews({ engine: engine2, error: null }), { method: 'POST', path: 'pair-mode', query: [], body: { symbol: goneKey, mode: 'off' } }, () => {});
  assert.equal(cleanGoneRes.status, 200);
  assert.equal(engine2.views.arb().config.pairs.includes(goneKey), false);
});

test('pair-mode 达单场所 10 腿上限时原子拒绝且不污染三组配置', async t => {
  const dir = makeTempDir('dex-pair-limit-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const names = Array.from({ length: 11 }, (_, i) => `LIM${i}`);
  const pairKeys = names.map(sym => `xyz:${sym}|entropy:${sym}`);
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        { universe: names.map(sym => ({ name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' })), collateralToken: 0 },
        names.map(() => ({ markPx: '100.0', oraclePx: '100.0', funding: '0.00001' })),
      ]);
    }
    return Response.json({});
  };
  store.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: pairKeys.slice(0, 10), combos: ['xyz|entropy'], pairs: [], auto: [] }, T0);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: pairKeys.slice(0, 10) }, T0);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: false, pairs: pairKeys.slice(0, 10) }, T0);
  const engine = createVarLighterEngine({ store, fetchImpl: fetchImpl as typeof fetch, now: () => T0, signerProblem: () => null, liveKeys: keys, connect: () => new IntegrationFakeSocket() });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  const views = varLighterViews({ engine, error: null });
  const revBefore = engine.views.state().settings.revision;
  const res = await routePage(views, {
    method: 'POST', path: 'pair-mode', query: [],
    body: { symbol: pairKeys[10]!, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  assert.equal(res.status, 400);
  assert.equal(engine.views.state().settings.revision, revBefore, '被 10 腿上限拒绝时 settings.revision 不变');
  assert.equal(engine.views.state().settings.confirmed.includes(pairKeys[10]!), false, '规格确认也不落盘');
  assert.deepEqual(engine.views.arb().config.pairs, pairKeys.slice(0, 10));
  assert.deepEqual(engine.live()!.settings().pairs, pairKeys.slice(0, 10));
});

test('P1-1 回归：pair-mode 外层事务 COMMIT 失败回滚时，engine 与 liveTrader 内存及 SQLite 三方保持严格一致', async t => {
  const dir = makeTempDir('dex-pair-txfail-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const nvdaKey = 'xyz:NVDA|entropy:NVDA';
  const aaplKey = 'xyz:AAPL|entropy:AAPL';
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: [
            { name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
            { name: `${dex}:AAPL`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' },
          ],
          collateralToken: 0,
        },
        [
          { markPx: '180.0', oraclePx: '180.0', funding: '0.00001' },
          { markPx: '228.0', oraclePx: '228.0', funding: '0.00001' },
        ],
      ]);
    }
    return Response.json({});
  };
  store.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [nvdaKey], combos: ['xyz|entropy'], pairs: [], auto: [] }, T0);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [nvdaKey] }, T0);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: false, pairs: [nvdaKey] }, T0);
  const engine = createVarLighterEngine({ store, fetchImpl: fetchImpl as typeof fetch, now: () => T0, signerProblem: () => null, liveKeys: keys, connect: () => new IntegrationFakeSocket() });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  const views = varLighterViews({ engine, error: null });

  const settingsBefore = structuredClone(engine.views.state().settings);
  const arbBefore = structuredClone(engine.views.arb().config);
  const livePairsBefore = [...engine.live()!.settings().pairs];

  const origTx = store.writeLiveTransaction;
  let failCommitOnce = true;
  store.writeLiveTransaction = (work: () => void) => {
    if (!failCommitOnce) {
      origTx(work);
      return;
    }
    failCommitOnce = false;
    origTx(() => {
      work();
      throw new Error('simulated COMMIT failure');
    });
  };

  const failRes = await routePage(views, {
    method: 'POST',
    path: 'pair-mode',
    query: [],
    body: { symbol: aaplKey, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  assert.equal(failRes.status, 500);
  assert.deepEqual(engine.views.state().settings, settingsBefore, 'COMMIT 失败后 engine.settings 内存不变');
  assert.deepEqual(engine.views.arb().config, arbBefore, 'COMMIT 失败后 arbConfig 内存不变');
  assert.deepEqual(engine.live()!.settings().pairs, livePairsBefore, 'COMMIT 失败后 liveTrader 内存白名单不被提前污染');
  assert.deepEqual(store.state<typeof settingsBefore>(SETTINGS_KEY), settingsBefore, 'SQLite settings 已回滚');
  assert.deepEqual(store.state<typeof arbBefore>(ARB_CONFIG_KEY), arbBefore, 'SQLite arbConfig 已回滚');
  assert.deepEqual(store.state<LiveSettings>(LIVE_SETTINGS_KEY)?.pairs, livePairsBefore, 'SQLite liveSettings 已回滚');

  const retryRes = await routePage(views, {
    method: 'POST',
    path: 'pair-mode',
    query: [],
    body: { symbol: aaplKey, mode: 'adaptive', confirmSpec: true },
  }, () => {});
  assert.equal(retryRes.status, 200);
  assert.deepEqual(engine.live()!.settings().pairs, [aaplKey, nvdaKey], '回滚恢复后再次切换可正常提交');
});

test('实时盘口深度计算（bookDepthNotional / mergeBookSideLevels / effectiveBookDepth / 实时 bidSz 透传）', () => {
  // 1) depthSnapshot 保留前 20 档（超出截断）
  const manyBids: [number, number][] = Array.from({ length: 25 }, (_, i) => [100 - i * 0.1, 1]);
  const manyAsks: [number, number][] = Array.from({ length: 25 }, (_, i) => [100.1 + i * 0.1, 2]);
  const snap20 = depthSnapshot({ bids: manyBids, asks: manyAsks }, T0);
  assert.equal(snap20.bids?.length, 20);
  assert.equal(snap20.asks?.length, 20);
  assert.deepEqual(snap20.bids?.[0], [100, 1]);
  assert.deepEqual(snap20.asks?.[19], [102, 2]);

  // 2) bookDepthNotional：3 bps 带宽边界与 L208 离散档位过滤
  assert.equal(bookDepthNotional(undefined, 'buy', 3), null);
  assert.equal(bookDepthNotional([[730, 1]], 'buy', -1), null);
  const askLevels: [number, number][] = [
    [730.00, 0.2],      // 0 bps: $146.00
    [730.219, 0.3],     // +3.00 bps exact boundary (730 * 1.0003 = 730.219): $219.0657
    [730.220, 10],      // 超出 3 bps，不计入
  ];
  const buyDepth = bookDepthNotional(askLevels, 'buy', 3, 730.00)!;
  assert.ok(Math.abs(buyDepth.baseQty - 0.5) < 1e-12);
  assert.ok(Math.abs(buyDepth.notionalUsd - (730 * 0.2 + 730.219 * 0.3)) < 1e-9);
  const bidLevels: [number, number][] = [
    [731.00, 0.1],
    [730.781, 0.4],     // 731 * (1 - 3/10000) = 730.7807 → 在边界内
    [730.780, 10],      // 低于 3 bps 下界，不计入
  ];
  const sellDepth = bookDepthNotional(bidLevels, 'sell', 3, 731.00)!;
  assert.ok(Math.abs(sellDepth.baseQty - 0.5) < 1e-12);

  // 3) mergeBookSideLevels & effectiveBookDepth：更鲜 BBO 吃穿旧 L2 幻影单 + 同价替换 + 过期/回退
  const staleSnap = depthSnapshot({ bids: [[729.90, 10]], asks: [[730.00, 5], [730.10, 0.5], [730.50, 20]] }, T0);
  // BBO 更新为 ask=730.10, askSz=0.1（原 730.00 已被吃穿，730.10 上只剩 0.1）
  const effMerged = effectiveBookDepth('buy', { bid: 730.00, ask: 730.10, at: T0 + 200, bidSz: 1, askSz: 0.1 }, staleSnap, T0 + 300, 15_000, 3);
  assert.equal(effMerged.status, 'ok');
  if (effMerged.status === 'ok') {
    assert.equal(effMerged.source, 'l2');
    assert.ok(Math.abs(effMerged.baseQty - 0.1) < 1e-12, '已剔除被吃穿的 730.00 并用新 BBO 数量 0.1 覆盖');
  }
  // BBO 比 L2 新且出现更优新挂单（ask=729.95, askSz=0.25）→ 前置插入，与 730.00（+0.68 bps）、730.10（+2.05 bps <= 3 bps）合计 5.75
  const effBetter = effectiveBookDepth('buy', { bid: 729.90, ask: 729.95, at: T0 + 200, askSz: 0.25 }, staleSnap, T0 + 300, 15_000, 3);
  assert.equal(effBetter.status, 'ok');
  if (effBetter.status === 'ok') assert.ok(Math.abs(effBetter.baseQty - 5.75) < 1e-12);

  // L2 缺失或过期：有新鲜 askSz 回退 bbo 一档，没有时判 stale 或 unavailable
  const effBbo = effectiveBookDepth('buy', { bid: 730, ask: 730.5, at: T0 + 20_000, askSz: 0.014 }, staleSnap, T0 + 20_100, 15_000, 3);
  assert.equal(effBbo.status, 'ok');
  if (effBbo.status === 'ok') {
    assert.equal(effBbo.source, 'bbo');
    assert.ok(Math.abs(effBbo.baseQty - 0.014) < 1e-12);
  }
  assert.equal(effectiveBookDepth('buy', { bid: 730, ask: 730.5, at: T0 + 20_000 }, staleSnap, T0 + 20_100, 15_000, 3).status, 'stale');
  assert.equal(effectiveBookDepth('buy', { bid: 730, ask: 730.5, at: T0, askSz: 0.5 }, null, T0 + 20_100, 15_000, 3).status, 'stale');
  // 新鲜 L2 全部档位被更鲜缺量 BBO 吃穿且无 topSz：必须返回 stale（fail-closed），不得退化为 unavailable 放行
  assert.equal(effectiveBookDepth('buy', { bid: 730.9, ask: 731.0, at: T0 + 200 }, staleSnap, T0 + 300, 15_000, 3).status, 'stale');
  assert.equal(effectiveBookDepth('buy', { bid: 730, ask: 730.5, at: T0 }, null, T0 + 100, 15_000, 3).status, 'unavailable');
  assert.deepEqual(mergeBookSideLevels([[100, 1], [100.2, 2]], 'buy', 100.1, 0.3), [[100.1, 0.3], [100.2, 2]]);

  // 4) HyperliquidStream 与 LighterStream 实时 bidSz/askSz 透传且不误触发 onTop/topChangedAt
  let clock = T0;
  const hlTops: number[] = [];
  let hlSock!: IntegrationFakeSocket;
  const hl = new HyperliquidStream({ connect: () => { hlSock = new IntegrationFakeSocket(); return hlSock; }, now: () => clock, onTop: id => hlTops.push(id) });
  hl.setMarkets(new Map([[1, 'io:MU']]));
  hl.setDepthMarkets(new Map([[1, 'io:MU']]));
  hl.start();
  hlSock.open();
  hlSock.push({ channel: 'bbo', data: { coin: 'io:MU', time: clock, bbo: [{ px: '730.45', sz: '0.014', n: 1 }, { px: '730.90', sz: '0.5', n: 1 }] } });
  assert.equal(hl.topAt(1, clock)?.bidSz, 0.014);
  assert.equal(hl.topAt(1, clock)?.askSz, 0.5);
  assert.deepEqual(hlTops, [1]);
  clock += 500;
  // 同价只改挂单量（l2Book）：实时 topAt(1, clock) 更新挂单量，但不触发 onTop 也不改 topChangedAt
  hlSock.push({ channel: 'l2Book', data: { coin: 'io:MU', time: clock, levels: [[{ px: '730.45', sz: '0.8', n: 1 }], [{ px: '730.90', sz: '1.2', n: 1 }]] } });
  assert.equal(hl.topAt(1, clock)?.bidSz, 0.8);
  assert.equal(hl.topAt(1, clock)?.askSz, 1.2);
  assert.deepEqual(hlTops, [1], '同价挂单量变化不误触发 onTop');
  assert.equal(hl.topChangedAt(1, clock), T0, '同价挂单量变化不重置静默期');
  assert.equal(hl.topAt(1, T0 + 100)?.bidSz, undefined, '回看过去时刻不串用未来实时挂单量');
  hl.close();

  const lTops: number[] = [];
  let lSock!: IntegrationFakeSocket;
  const ls = new LighterStream({ venue: 'rh', connect: () => { lSock = new IntegrationFakeSocket(); return lSock; }, now: () => clock, onTop: id => lTops.push(id) });
  ls.setDepthMarkets(new Map([[1, '1']]));
  ls.start();
  lSock.open();
  lSock.push({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: '99.9', best_ask_price: '100.1' } } });
  lSock.push({ type: 'subscribed/order_book', channel: 'order_book:1', order_book: { code: 0, bids: [{ price: '100', size: '3.5' }], asks: [{ price: '100.2', size: '4.5' }], nonce: 1 } });
  assert.equal(ls.topAt(1, clock)?.bidSz, 3.5);
  assert.equal(ls.topAt(1, clock)?.askSz, 4.5);
  // 退订盘口退回 market_stats 时清掉旧盘口挂单量
  ls.setDepthMarkets(new Map());
  assert.equal(ls.topAt(1, clock)?.bidSz, undefined);
  ls.close();
});

test('自适应套利默认 IOC 滑点 25/50 bps、波动率漂移缓冲与成交率/单腿率自适应', () => {
  assert.equal(DEFAULT_ARB_CONFIG.minIocSlippageBps, 25);
  assert.equal(DEFAULT_ARB_CONFIG.maxIocSlippageBps, 50);
  const pair = makePair(spec('xyz', 'MU'), spec('entropy', 'MU'));
  const baseStats = {
    regime: 'rth' as const, samples: 300, median: 0, mean: 0, sigma: 3, std: 3.5, p05: -5, p25: -2, p75: 2, p95: 5,
    costMedian: 4, halfLifeMin: 20, crossingsPerDay: 8, opportunityShare: 0.2, deviation75: 4, deviation90: 8, deviation95: 10,
  };
  // 1) parallel_ioc 正常质量下带入 22 + 2.5 * sigma (=29.5) + 1.5*4 + 2*1 = 37.5 bps，高 sigma/低成交率/高单腿率推至 50 bps 并受 liveLimitsSlippageBps 封顶
  const normalParallel = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: baseStats, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(normalParallel.iocSlippageBps, 37.5);
  assert.equal(normalParallel.breakdown?.fillRatePct, undefined);

  const highDriftSnap = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: { ...baseStats, sigma: 8 }, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 60, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: { ...EMPTY_ARB_TELEMETRY, fillRate: 0.8, singleLegRate: 0.08 }, previous: null, now: T0,
  });
  assert.equal(highDriftSnap.iocSlippageBps, 50, '最高被 DEFAULT_ARB_CONFIG.maxIocSlippageBps=50 封顶');
  assert.equal(highDriftSnap.breakdown?.fillRatePct, 80, 'fillRate < 0.85 时同步记录 fillRatePct');
  assert.ok(highDriftSnap.reasons.some(line => line.includes('近期成交率 80%')), '说明文案与 85% 阈值单源一致');

  const cappedByLive = computeAdaptiveParams({
    config: DEFAULT_ARB_CONFIG, pair, regime: 'rth', stats: { ...baseStats, sigma: 8 }, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(cappedByLive.iocSlippageBps, 30, '仍严格受 liveLimitsSlippageBps 封顶');

  // 2) sequential 模式不加 22 + 2.5 * sigma 漂移缓冲，按旧 8 bps 基准计算（受 minIocSlippageBps=10 钳位时为 16）
  const seqSnap = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, openMode: 'sequential', minIocSlippageBps: 10, maxIocSlippageBps: 35 }, pair, regime: 'rth',
    stats: baseStats, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.equal(seqSnap.iocSlippageBps, 16, 'sequential 模式下保持 cost*1.5 + 2*effSlip + 8 = 16 bps');
});

test('实盘状态机：parallel_ioc 实时盘口深度缩量、未就绪/过薄拦截、未核验 30bps 兜底与平仓宽滑点修复', async t => {
  const dir = makeTempDir('dex-arb-depth-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });

  let clock = T0;
  const muA = spec('xyz', 'MU', { id: 15, sizeDecimals: 3, priceDecimals: 2, minQuote: 10, takerFeeBps: 0.9 });
  const muB = spec('entropy', 'MU', { id: 19, sizeDecimals: 3, priceDecimals: 2, minQuote: 10, takerFeeBps: 0.2 });
  const muPair = makePair(muA, muB);
  const antA = spec('xyz', 'ANT', { id: 16, sizeDecimals: 2, priceDecimals: 2, minQuote: 10, takerFeeBps: 0.9 });
  const antB = spec('entropy', 'ANTH', { id: 20, sizeDecimals: 3, priceDecimals: 1, minQuote: 10, takerFeeBps: 0.2 });
  const antPair = makePair(antA, antB, 0.05); // 1 ANT = 0.05 ANTH (A=100, B=2000)

  const quotes = new Map<string, { bid: number; ask: number; bidSz?: number | null; askSz?: number | null }>();
  const depths = new Map<string, ReturnType<typeof depthSnapshot> | { pending: string } | null>();
  const sent: { venue: LiveVenue; symbol: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }[] = [];
  const placeQueue: Record<LiveVenue, ((o: VenueOrder) => OrderOutcome)[]> = { lighter: [], rh: [], entropy: [], xyz: [] };

  store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0 }, clock);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [muPair.key, antPair.key], limits: { perTradeUsd: 1000, maxOpen: 5, dailyLossUsd: 50, slippageBps: 50 } }, clock);

  const live = createLiveTrader({
    store, now: () => clock, log: () => {},
    keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    trader: venue => ({
      async place(order: VenueOrder): Promise<OrderOutcome> {
        order.beforeSend?.();
        sent.push({ venue, symbol: order.market.symbol, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly });
        const fn = placeQueue[venue].shift();
        return fn ? fn(order) : { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled', confirmSource: 'sync', confirmAt: clock };
      },
      async resolve(): Promise<ResolveOutcome> { return { kind: 'absent', reason: '查无' }; },
    }),
    venueProblem: () => null,
    pairOf: key => key === muPair.key ? muPair : key === antPair.key ? antPair : undefined,
    quote: info => { const q = quotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
    depth: info => depths.get(`${info.venue}:${info.symbol}`) ?? null,
    takerFeeBps: info => info.market.takerFeeBps ?? 0,
    account: () => ({ at: clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
    readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
    signalFor: () => new AbortController().signal,
  });

  const makeMuSignal = (overrides?: Partial<LiveSignal>): LiveSignal => ({
    direction: 'a_cheap', notionalUsd: 500, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 50,
    check: { entryBps: 13.8, exitBps: -1.5, stopBps: 50.6, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: -12.7, entryBaseline: 1.67, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -1.5, stopBps: 50.6, maxHoldMinutes: 30 } },
    ...overrides,
  });
  const muSample = () => sampleAt(clock, 730.715, 731.84, { symbol: muPair.key, aBid0: 730.65, aAsk0: 730.78, bBid0: 731.76, bAsk0: 731.92 });

  // 1) 复现 lmx54orhf-1：Entropy 买一只有 0.014（$10.24，80%=$8.19 < minQuote $10）→ 直接拦下不开仓
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78, bidSz: 2, askSz: 2 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: 0.014, askSz: 1 });
  depths.set('xyz:MU', depthSnapshot({ bids: [[730.65, 2]], asks: [[730.78, 2]] }, clock));
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 0.014], [730.45, 5]], asks: [[731.92, 1]] }, clock)); // 730.45 在 -17.9 bps 远超 3 bps 带宽
  const blockedThin = live.prepare(muPair, makeMuSignal(), muSample());
  assert.equal(typeof blockedThin, 'string');
  assert.match(String(blockedThin), /实时盘口深度不足/);
  assert.equal(sent.length, 0);

  // 2) pending/吃穿无量/过期且无 BBO 挂单量时均 fail-closed 拦截；L2 pending 但有新鲜 BBO 挂单量时可回退放行；minQuote=0 配对 80%<$10 亦被 $10 底线拦截
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  depths.set('entropy:MU', { pending: '等待盘口推送' });
  const blockedPending = live.prepare(muPair, makeMuSignal(), muSample());
  assert.match(String(blockedPending), /实时盘口深度未就绪/);
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: 2, askSz: 2 });
  const bboFallbackPending = live.prepare(muPair, makeMuSignal(), muSample());
  assert.equal(typeof bboFallbackPending, 'function', 'L2 pending 但新鲜 BBO 挂单量充足时可按 L1 深度继续');
  // 新鲜 L2（731.76）被更鲜但缺量 BBO（bid=731.70）吃穿时 fail-closed 拦截
  quotes.set('entropy:MU', { bid: 731.70, ask: 731.92 });
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 2]], asks: [[731.92, 2]] }, clock - 100));
  const blockedSwept = live.prepare(muPair, makeMuSignal(), muSample());
  assert.match(String(blockedSwept), /实时盘口深度已过期|实时盘口深度失效/);
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 2]], asks: [[731.92, 2]] }, clock - 20_000));
  const blockedStale = live.prepare(muPair, makeMuSignal(), muSample());
  assert.match(String(blockedStale), /实时盘口深度已过期/);

  // minQuote=0 时仍对齐 checkOpen 的 $10 兜底
  const zeroMinA = spec('lighter', 'ZEROQ', { id: 41, sizeDecimals: 2, priceDecimals: 2, minQuote: 0, takerFeeBps: 0 });
  const zeroMinB = spec('entropy', 'ZEROQ', { id: 42, sizeDecimals: 2, priceDecimals: 2, minQuote: 0, takerFeeBps: 0.2 });
  const zeroMinPair = makePair(zeroMinA, zeroMinB);
  const zeroPairQuotes = new Map<string, { bid: number; ask: number; bidSz?: number | null; askSz?: number | null }>([
    ['lighter:ZEROQ', { bid: 100, ask: 100.1, bidSz: 5, askSz: 5 }],
    ['entropy:ZEROQ', { bid: 100.4, ask: 100.5, bidSz: 0.11, askSz: 5 }], // $11.044 × 80% = $8.835 < $10
  ]);
  const zeroStore = openVarLighterStore(path.join(dir, 'zero-min.sqlite'));
  try {
    zeroStore.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [zeroMinPair.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 50 } }, clock);
    const zeroLive = createLiveTrader({
      store: zeroStore, now: () => clock, log: () => {},
      keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
      trader: () => ({ async place() { throw new Error('should not place'); }, async resolve() { return { kind: 'absent', reason: '查无' }; } }),
      venueProblem: () => null, pairOf: k => k === zeroMinPair.key ? zeroMinPair : undefined,
      quote: info => { const q = zeroPairQuotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
      takerFeeBps: info => info.market.takerFeeBps ?? 0,
      account: () => ({ at: clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    const blockedZeroMin = zeroLive.prepare(zeroMinPair, makeMuSignal(), sampleAt(clock, 100.05, 100.45, { symbol: zeroMinPair.key, aBid0: 100, aAsk0: 100.1, bBid0: 100.4, bAsk0: 100.5 }));
    assert.match(String(blockedZeroMin), /实时盘口深度不足/);
  } finally {
    zeroStore.close();
  }

  // 3) 较薄一腿 3 bps 深度仅 $150（~0.205 @ 731.76）：目标 $500 自动缩量至 $120（$150 × 80%）且放行 50 bps 滑点
  clock += 60_000;
  const thinBQty = 150 / 731.76; // 0.204985... -> 80% = 0.163988... -> orderPlan 向下取整 0.163 @ $119.28
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78, bidSz: 2, askSz: 2 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: thinBQty, askSz: 2 });
  depths.set('xyz:MU', depthSnapshot({ bids: [[730.65, 2]], asks: [[730.78, 2]] }, clock));
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, thinBQty]], asks: [[731.92, 2]] }, clock));
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 730.78, note: 'openA', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 731.76, note: 'openB', confirmSource: 'sync', confirmAt: clock }));
  const commitShrunk = live.prepare(muPair, makeMuSignal(), muSample());
  assert.equal(typeof commitShrunk, 'function');
  (commitShrunk as () => void)();
  await live.idle();
  assert.equal(sent.length, 2);
  assert.ok(sent[0]!.qty <= thinBQty * 0.8 + 1e-12 && sent[0]!.qty >= 0.16, `缩量后数量 ${sent[0]!.qty} <= 80% 深度`);
  // 50 bps 滑点已生效（730.78 * 1.005 = 734.43 -> 有效数字取整）
  assert.ok(sent[0]!.limit > 734, `双腿核验深度后放行 50 bps 限价 ${sent[0]!.limit}`);
  assert.ok((live.active()[0]!.strategy?.notionalUsd ?? 999) <= 120.01, 'strategy.notionalUsd 同步记为缩量后金额');
  const events = store.events(10).map(e => e.message);
  assert.ok(events.some(m => m.includes('实时盘口缩量')), '记录缩量说明事件');

  // 4) parallel_ioc 持仓触发 revert 平仓时跳过 5 bps 保利紧滑点，使用 >= 50 bps 宽滑点一次全平
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 730.90, note: 'closeA', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 731.70, note: 'closeB', confirmSource: 'sync', confirmAt: clock }));
  sent.length = 0;
  quotes.set('xyz:MU', { bid: 730.90, ask: 731.00 });
  quotes.set('entropy:MU', { bid: 731.60, ask: 731.70 });
  live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
  await live.idle();
  assert.equal(sent.length, 2);
  // 买平 Entropy 卖一 731.70，若被 5 bps 钳位则是 732.07，放宽至 >=50 bps 则 >= 735.35
  assert.ok(sent[1]!.venue === 'entropy' && sent[1]!.limit >= 735, `parallel_ioc revert 平仓跳过 5 bps 紧滑点（limit=${sent[1]!.limit}）`);

  // 5) sequential 且未发生 singleLeg 的盈利 revert 仍保留保利紧滑点，发生过 singleLeg 或亏损 revert 不放行/跳过紧滑点
  clock += 6 * 60_000;
  sent.length = 0;
  depths.delete('xyz:MU');
  depths.delete('entropy:MU');
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  placeQueue.entropy.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 731.76, note: 'open seq b', confirmSource: 'sync', confirmAt: clock }));
  placeQueue.xyz.push(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 730.78, note: 'open seq a', confirmSource: 'sync', confirmAt: clock }));
  // sequential a_cheap 且 firstLeg='entropy'：先卖 entropy 再买 xyz
  const commitSeq = live.prepare(muPair, makeMuSignal({ openMode: 'sequential', notionalUsd: 500, iocSlippageBps: undefined }), muSample());
  assert.equal(typeof commitSeq, 'function');
  (commitSeq as () => void)();
  await live.idle();
  assert.equal(live.active().length, 1);
  assert.equal(sent[0]!.qty, 0.683, 'sequential 模式不触发并发深度缩量');
  sent.length = 0;
  quotes.set('xyz:MU', { bid: 731.40, ask: 731.50 });
  quotes.set('entropy:MU', { bid: 731.10, ask: 731.20 });
  live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
  await live.idle();
  assert.ok(sent[1]!.limit < 735, `顺序未单腿盈利 revert 仍按保利紧滑点（limit=${sent[1]!.limit}）`);

  // 已发生 singleLeg=true 的持仓（即使非 parallel_ioc）在 revert 平仓时也跳过 5 bps 紧滑点
  clock += 6 * 60_000;
  sent.length = 0;
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  placeQueue.xyz.push(
    o => ({ kind: 'done', filledQty: o.qty, avgPrice: 730.78, note: 'open first', confirmSource: 'sync', confirmAt: clock }),
    () => ({ kind: 'done', filledQty: 0.583, avgPrice: 730.71, note: 'flatten excess', confirmSource: 'sync', confirmAt: clock }),
  );
  placeQueue.entropy.push(
    () => ({ kind: 'done', filledQty: 0.1, avgPrice: 731.76, note: 'partial', confirmSource: 'sync', confirmAt: clock }),
  );
  const commitSingle = live.prepare(muPair, makeMuSignal({ openMode: 'sequential', notionalUsd: 500, iocSlippageBps: undefined }), muSample());
  (commitSingle as () => void)();
  await live.idle();
  // 等 3s 等待窗结束再推一轮 tick 完成单腿回补
  clock += 3_500;
  live.tick();
  await live.idle();
  assert.equal(live.active()[0]!.singleLeg, true);
  sent.length = 0;
  live.signalClosePosition(live.active()[0]!.id, 'revert', clock);
  await live.idle();
  assert.ok(sent[1]!.limit >= 735, `singleLeg=true 持仓 revert 平仓跳过 5 bps 紧滑点（limit=${sent[1]!.limit}）`);
  assert.equal(live.active().length, 0);

  // 6) prepare() 与提交闭包之间深度骤降或由双腿退化为单腿证据时拦截放弃；无深度证据 unverified 时并发 IOC 受 30 bps 兜底限制
  clock += 6 * 60_000;
  sent.length = 0;
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78, bidSz: 2, askSz: 2 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: 2, askSz: 2 });
  depths.set('xyz:MU', depthSnapshot({ bids: [[730.65, 2]], asks: [[730.78, 2]] }, clock));
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 2]], asks: [[731.92, 2]] }, clock));
  const latePrepared = live.prepare(muPair, makeMuSignal(), muSample()) as () => void;
  assert.equal(typeof latePrepared, 'function');
  // 提交前盘口深度突然塌缩
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: 0.01, askSz: 2 });
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 0.01]], asks: [[731.92, 2]] }, clock));
  latePrepared();
  await live.idle();
  assert.equal(sent.length, 0, '提交前深度骤降应直接跳过，0 发单');

  // prepare 时双腿均有深度（verifiedBoth=true，按 50 bps 预演），提交前其中一腿丢失深度退化为仅单边深度也应放弃
  clock += 1_000;
  sent.length = 0;
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92, bidSz: 2, askSz: 2 });
  depths.set('entropy:MU', depthSnapshot({ bids: [[731.76, 2]], asks: [[731.92, 2]] }, clock));
  const degradedPrepared = live.prepare(muPair, makeMuSignal(), muSample()) as () => void;
  assert.equal(typeof degradedPrepared, 'function');
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  depths.delete('entropy:MU');
  degradedPrepared();
  await live.idle();
  assert.equal(sent.length, 0, '提交前由双腿深度证据退化为单边深度应放弃，避免 50 bps 滑点裸奔');

  // 无深度证据（unverified）时即使信号给 50 bps 滑点，仍被 UNVERIFIED_PARALLEL_IOC_SLIP_CAP_BPS=30 收紧
  clock += 6 * 60_000;
  sent.length = 0;
  depths.delete('xyz:MU');
  depths.delete('entropy:MU');
  quotes.set('xyz:MU', { bid: 730.65, ask: 730.78 });
  quotes.set('entropy:MU', { bid: 731.76, ask: 731.92 });
  const unverifiedCommit = live.prepare(muPair, makeMuSignal(), muSample()) as () => void;
  unverifiedCommit();
  await live.idle();
  assert.equal(sent.length, 2);
  // 730.78 * 1.003 = 732.97 < 733.5（若放行 50 bps 则 730.78 * 1.005 = 734.43）
  assert.ok(sent[0]!.limit < 733.2, `无深度证据时限制为 30 bps 兜底上限（limit=${sent[0]!.limit}）`);
  live.signalClosePosition(live.active()[0]!.id, 'manual', clock);
  await live.idle();

  // 7) ratio !== 1 (xyz:ANT|entropy:ANTH, ratio=0.05) + L208 离散步长二次紧缩收敛验证 + 异步 verifyEntropy 等待期间深度骤降拦截
  clock += 6 * 60_000;
  sent.length = 0;
  // bMid=1999.5 (bBid0=1999.0, bAsk0=2000.0), B 卖盘 0.2512 ANTH（$502.40, 80%=0.20096 ANTH, depthCapUsd=$401.92）：
  // 第一遍 orderPlan 401.92 / 1999.5 = 0.20101 -> floorTo = 0.201 > 0.20096 (明确触发 overB=true)，二次按 stepFloor(0.20096,3)=0.200 收紧至 $399.9 → 0.200 ANTH 一次放行！
  quotes.set('xyz:ANT', { bid: 100.2, ask: 100.3, bidSz: 20, askSz: 20 });
  quotes.set('entropy:ANTH', { bid: 1999.0, ask: 2000.0, bidSz: 1, askSz: 0.2512 });
  depths.set('xyz:ANT', depthSnapshot({ bids: [[100.2, 20]], asks: [[100.3, 20]] }, clock));
  depths.set('entropy:ANTH', depthSnapshot({ bids: [[1999.0, 1]], asks: [[2000.0, 0.2512]] }, clock));
  const antSig: LiveSignal = {
    direction: 'a_rich', notionalUsd: 500, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 50,
    check: { entryBps: 10, exitBps: -1.5, stopBps: 50, slippageBps: 1, minNetBps: 3 },
    strategy: { entrySpread: 20, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -1.5, stopBps: 50, maxHoldMinutes: 30 } },
  };
  const antSample = sampleAt(clock, 100.25, 1999.5, { symbol: antPair.key, ratio: 0.05, aBid0: 100.2, aAsk0: 100.3, bBid0: 1999.0, bAsk0: 2000.0 });
  const commitAnt = live.prepare(antPair, antSig, antSample) as () => void;
  assert.equal(typeof commitAnt, 'function');
  commitAnt();
  await live.idle();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.qty, 0.2, `ratio!=1 且 overB 时经 stepFloor 收敛到 0.200 ANTH（实测 ${sent[1]!.qty}）`);
  live.signalClosePosition(live.active()[0]!.id, 'manual', clock);
  await live.idle();

  // P2-1 粗步长收敛验证（sizeDecimals=0, a_rich: bMid=10.0, aBid=11.0, aBids=2.4 -> depthCapUsd=21.12, aBaseCap=1.92 -> 第一遍 qty=2 触发 overA，第二遍收敛至 1；aBids=1.0 时 <1 步正确拒单）
  clock += 6 * 60_000;
  const coarseA = spec('xyz', 'CRS', { id: 51, sizeDecimals: 0, priceDecimals: 2, minQuote: 10, takerFeeBps: 0.9 });
  const coarseB = spec('entropy', 'CRS', { id: 52, sizeDecimals: 0, priceDecimals: 2, minQuote: 10, takerFeeBps: 0.2 });
  const coarsePair = makePair(coarseA, coarseB);
  const cQuotes = new Map<string, { bid: number; ask: number; bidSz?: number | null; askSz?: number | null }>();
  const cDepths = new Map<string, ReturnType<typeof depthSnapshot> | null>();
  const cSent: { side: 'buy' | 'sell'; qty: number }[] = [];
  const cStore = openVarLighterStore(path.join(dir, 'coarse.sqlite'));
  try {
    cStore.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, confirmMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0 }, clock);
    cStore.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [coarsePair.key], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 50 } }, clock);
    const cLive = createLiveTrader({
      store: cStore, now: () => clock, log: () => {},
      keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
      verifyEntropy: async () => () => {},
      trader: () => ({
        async place(o) { o.beforeSend?.(); cSent.push({ side: o.side, qty: o.qty }); return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok', confirmSource: 'sync', confirmAt: clock }; },
        async resolve() { return { kind: 'absent', reason: '查无' }; },
      }),
      venueProblem: () => null, pairOf: k => k === coarsePair.key ? coarsePair : undefined,
      quote: info => { const q = cQuotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
      depth: info => cDepths.get(`${info.venue}:${info.symbol}`) ?? null,
      takerFeeBps: info => info.market.takerFeeBps ?? 0,
      account: () => ({ at: clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    cQuotes.set('xyz:CRS', { bid: 11.0, ask: 11.05, bidSz: 2.4, askSz: 10 });
    cQuotes.set('entropy:CRS', { bid: 9.99, ask: 10.01, bidSz: 10, askSz: 10 });
    cDepths.set('xyz:CRS', depthSnapshot({ bids: [[11.0, 2.4]], asks: [[11.05, 10]] }, clock));
    cDepths.set('entropy:CRS', depthSnapshot({ bids: [[9.99, 10]], asks: [[10.01, 10]] }, clock));
    const cSample = sampleAt(clock, 11.025, 10.0, { symbol: coarsePair.key, aBid0: 11.0, aAsk0: 11.05, bBid0: 9.99, bAsk0: 10.01 });
    const cSig: LiveSignal = {
      direction: 'a_rich', notionalUsd: 50, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 50,
      check: { entryBps: 10, exitBps: -1.5, stopBps: 1500, slippageBps: 1, minNetBps: 3 },
      strategy: { entrySpread: 990, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, rules: { exitBps: -1.5, stopBps: 1500, maxHoldMinutes: 30 } },
    };
    (cLive.prepare(coarsePair, cSig, cSample) as () => void)();
    await cLive.idle();
    assert.equal(cSent.length, 2);
    assert.equal(cSent[0]!.qty, 1, 'sizeDecimals=0 且 aBaseCap=1.92 时从 qty=2 收敛为合法步长 1');
    cLive.signalClosePosition(cLive.active()[0]!.id, 'manual', clock);
    await cLive.idle();

    // aBids=1.0 @ 15.0 ($15, 80%=$12 >= $10 minQuote), aBaseCap=0.8 < min step 1 → 通过深度金额校验后在 L208 离散步长校验处拒绝开仓
    clock += 6 * 60_000;
    cSent.length = 0;
    cQuotes.set('xyz:CRS', { bid: 15.0, ask: 15.05, bidSz: 1.0, askSz: 10 });
    cDepths.set('xyz:CRS', depthSnapshot({ bids: [[15.0, 1.0]], asks: [[15.05, 10]] }, clock));
    assert.match(String(cLive.prepare(coarsePair, { ...cSig, signalAt: clock }, sampleAt(clock, 15.025, 10.0, { symbol: coarsePair.key, aBid0: 15.0, aAsk0: 15.05, bBid0: 9.99, bAsk0: 10.01 }))), /数量不足/);

    // P1-2：commit() 之后、异步 verifyEntropy 等待期间同价撤单导致深度坍塌（价格未变，quoteProblem 放行），firstLegProblem 仍必须在发送前拦截
    clock += 6 * 60_000;
    cSent.length = 0;
    cQuotes.set('xyz:CRS', { bid: 11.0, ask: 11.05, bidSz: 10, askSz: 10 });
    cDepths.set('xyz:CRS', depthSnapshot({ bids: [[11.0, 10]], asks: [[11.05, 10]] }, clock));
    cDepths.set('entropy:CRS', depthSnapshot({ bids: [[9.99, 10]], asks: [[10.01, 10]] }, clock));
    let unhold!: () => void;
    const paused = new Promise<void>(resolve => { unhold = resolve; });
    const cLive2 = createLiveTrader({
      store: cStore, now: () => clock, log: () => {},
      keys: { read: () => ({ keys: ALL_KEYS, problem: null }), view: () => ({ lighter: true, rh: true, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
      verifyEntropy: async () => { await paused; return () => {}; },
      trader: () => ({
        async place(o) { o.beforeSend?.(); cSent.push({ side: o.side, qty: o.qty }); return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok', confirmSource: 'sync', confirmAt: clock }; },
        async resolve() { return { kind: 'absent', reason: '查无' }; },
      }),
      venueProblem: () => null, pairOf: k => k === coarsePair.key ? coarsePair : undefined,
      quote: info => { const q = cQuotes.get(`${info.venue}:${info.symbol}`); return q ? { ...q, at: clock, changedAt: clock - 1_000 } : null; },
      depth: info => cDepths.get(`${info.venue}:${info.symbol}`) ?? null,
      takerFeeBps: info => info.market.takerFeeBps ?? 0,
      account: () => ({ at: clock, snapshot: { collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ collateral: 5000, available: 5000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    (cLive2.prepare(coarsePair, makeMuSignal({ ...cSig, signalAt: clock, notionalUsd: 50 }), sampleAt(clock, 11.025, 10.0, { symbol: coarsePair.key, aBid0: 11.0, aAsk0: 11.05, bBid0: 9.99, bAsk0: 10.01 })) as () => void)();
    await new Promise(r => setImmediate(r));
    // 报价价格不变（11.0 / 11.05 / 9.99 / 10.01），仅卖盘所依赖买一挂单量塌缩至 0.5
    cQuotes.set('xyz:CRS', { bid: 11.0, ask: 11.05, bidSz: 0.5, askSz: 10 });
    cDepths.set('xyz:CRS', depthSnapshot({ bids: [[11.0, 0.5]], asks: [[11.05, 10]] }, clock));
    unhold();
    await cLive2.idle();
    assert.equal(cSent.length, 0, 'verifyEntropy 异步等待期间同价撤单导致深度不足，必须在发包前拦截');
    assert.equal(cLive2.active().length, 0);
  } finally {
    cStore.close();
  }
});

test('v0.156.0 修复回归（规则与引擎端到端）：effSlip 封顶防自锁、防倒亏 revert、sequential closing(revert) 升级 stop 与防插针恢复', async t => {
  const { decide } = await import('../src/varlighter/strategy.ts');
  const pair = makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA'));
  const stats = { regime: 'rth' as const, samples: 200, median: 0, mean: 0, sigma: 4, std: 5, p05: -7, p25: -3, p75: 3, p95: 7, costMedian: 2, halfLifeMin: 30, crossingsPerDay: 6, opportunityShare: 0.2, deviation75: 4, deviation90: 8, deviation95: 10 };

  // 1) effSlip 封顶 + slipSamples >= 6 + round1Within + 非有限值防呆 + 保留 v0.147.0 25-50 与 driftBuffer
  assert.equal(DEFAULT_ARB_CONFIG.minIocSlippageBps, 25);
  assert.equal(DEFAULT_ARB_CONFIG.maxIocSlippageBps, 50);
  const makePos = (id: number, slip: number, fillCount = 1): ArbTelemetryPosition => ({
    symbol: pair.key, openedAt: T0 - 60_000 + id * 1000, updatedAt: T0 - 30_000 + id * 1000, closedAt: T0 - 30_000 + id * 1000,
    closeReason: 'revert', singleLeg: false, netUsd: -1.5,
    a: { qty: 1, entryQuote: 180, exitQty: 1 }, b: { qty: 1, exitQty: 1 }, plan: { qty: 1, limit: 180 },
    orders: Array.from({ length: fillCount }, () => ({ role: 'openA', filledQty: 1, slippageBps: slip, confirmAt: T0 - 40_000 })),
    strategy: { notionalUsd: 500 },
  });
  assert.equal(summarizeArbTelemetry([makePos(1, 12, 4)], pair.key, T0 - 86_400_000, T0).ewmaSlippageBps, null, '4 笔不足 6 笔门槛');
  const highSlipTel = summarizeArbTelemetry([1, 2, 3, 4, 5, 6].map(i => makePos(i, 12, 1)), pair.key, T0 - 86_400_000, T0);
  assert.ok(Math.abs((highSlipTel.ewmaSlippageBps ?? 0) - 12) < 1e-9);
  const cappedSnap = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 50, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: highSlipTel, previous: null, now: T0,
  });
  assert.equal(cappedSnap.breakdown!.effSlippageBps, 1.8);
  assert.ok(cappedSnap.breakdown!.costFloorBps <= 1 + 2.2 + 4 * 1.75 + 3 + 0.1, 'effSlip 封顶避免 4× 放大锁死入场阈值');

  const fracUpper = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 1.56, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.ok(fracUpper.iocSlippageBps <= 1.56, `round1Within 不越界：${fracUpper.iocSlippageBps}`);
  const nanSafe = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats: { ...stats, deviation90: NaN, sigma: NaN }, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: Number.NaN, minNetBps: Number.NaN },
    liveLimitsSlippageBps: Number.POSITIVE_INFINITY, livePerTradeUsd: Number.NaN, funding: { aHourly: Number.NaN, bHourly: 0 }, latestSample: null,
    telemetry: { ...EMPTY_ARB_TELEMETRY, fillRate: Number.NaN, ewmaSlippageBps: Number.NaN, ewmaNetBps: Number.NaN }, previous: null, now: T0,
  });
  assert.ok(Number.isFinite(nanSafe.entryBpsRich) && Number.isFinite(nanSafe.iocSlippageBps) && Number.isFinite(nanSafe.clipUsd));

  // fees 非有限/负值 fail-closed；previous 含 NaN 时跳过 smooth 仍输出有限参数
  const negFee = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats, allStats: null, minSamples: 60,
    fees: { aFeeBps: -0.5, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  const nanFee = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats, allStats: null, minSamples: 60,
    fees: { aFeeBps: Number.NaN, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: T0,
  });
  assert.deepEqual([negFee.ready, nanFee.ready], [false, false]);
  const badPrev = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG }, pair, regime: 'rth', stats, allStats: null, minSamples: 60,
    fees: { aFeeBps: 0.9, bFeeBps: 0.2 }, globalCosts: { slippageBps: 1, minNetBps: 3 },
    liveLimitsSlippageBps: 30, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 }, latestSample: null,
    telemetry: EMPTY_ARB_TELEMETRY, previous: { ...fracUpper, entryBpsRich: Number.NaN }, now: T0,
  });
  assert.equal(badPrev.ready, true);
  assert.ok(Number.isFinite(badPrev.entryBpsRich) && Number.isFinite(badPrev.exitBpsRich) && Number.isFinite(badPrev.iocSlippageBps));

  // 2) strategy.decide：开仓大滑点未回本不发 revert，回本后放行，stop/timeout 不拦
  const basePos = {
    id: 'p1', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_rich' as const, openedAt: T0, ratio: 1,
    qty: 1, notionalUsd: 180, entrySpread: 4, entryBaseline: 0, entryRegime: 'rth' as const,
    aEntry: 180.072, bEntry: 180.0, estimated: false, aFeeBps: 0.9, bFeeBps: 0.9,
  };
  const base = { median: 0, sigma: 2, samples: 120, since: T0 - 3_600_000, regime: 'rth' as const, fallback: false };
  const rules = { ...DEFAULT_SYMBOL, exitBps: 0, stopBps: 40, maxHoldMinutes: 30 };
  assert.equal(decide(sampleAt(T0 + 60_000, 179.98, 180.0), base, rules, basePos, undefined, { revertMinNetBps: 0, revertSlippageBps: 1 }).kind, 'hold');
  const revOk = decide(sampleAt(T0 + 60_000, 179.94, 180.0), base, rules, basePos, undefined, { revertMinNetBps: 0, revertSlippageBps: 1 });
  assert.deepEqual([revOk.kind, revOk.kind === 'close' && revOk.reason], ['close', 'revert']);
  assert.equal(decide(sampleAt(T0 + 60_000, 180.90, 180.0), base, rules, basePos, undefined, { revertMinNetBps: 0, revertSlippageBps: 1 }).kind, 'close');

  // 3) 引擎端到端：a) 大滑点开仓拦倒亏 revert 直至 timeout；b) sequential closing(revert) 经引擎升级 stop；c) 冷却期内被拒 revert 抑制刷样本/事件且恢复 pendingStops 防单笔插针
  const dir = makeTempDir('dex-arb-v156-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  let clock = T0;
  let slipMode: 'adverse' | 'good' = 'good';
  let rejectTightClose = true;
  class E2ESocket implements SocketLike {
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.({}); }
    push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }
  const sockets: E2ESocket[] = [];
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([{ universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 }, [{ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' }]]);
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'userRole') return Response.json({ role: 'agent', data: { user: MAIN_ADDR } });
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '5000.0', hold: '0' }] });
    if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '2000.0', totalMarginUsed: '0' }, withdrawable: '2000.0', assetPositions: [] });
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    if (body.action && typeof body.action === 'object') {
      const orders = (body.action as { orders?: { s: string; p: string; r: boolean; b?: boolean }[] }).orders ?? [];
      if (!orders[0]?.r) {
        if (slipMode === 'adverse') {
          return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: orders[0]!.s, avgPx: '180.02' } }, { filled: { totalSz: orders[1]!.s, avgPx: '180.00' } }] } } });
        }
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.b ? '180.00' : '180.40' } })) } } });
      }
      const anyStopSlip = orders.some(o => Math.abs(Number(o.p) - 180) > 0.25);
      if (rejectTightClose && !anyStopSlip) {
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: orders.map(() => ({ error: 'Order could not immediately match' })) } } });
      }
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.p } })) } } });
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, { revision: 1, global: { ...DEFAULT_GLOBAL, windowHours: 72, minSamples: 10, slippageBps: 1, minNetBps: 1 }, symbols: {}, confirmed: ['xyz:NVDA|entropy:NVDA'], combos: ['xyz|entropy'], pairs: [], auto: [] }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'], clipUsd: 200, maxClipsPerPair: 1, minEntryBps: 5, maxEntryBps: 60 }, clock);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: ['xyz:NVDA|entropy:NVDA'], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  store.addSamples(Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0, 180.0)));
  const engine = createVarLighterEngine({
    store, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null, liveKeys: keys, entropyExecWs: false,
    connect: () => { const s = new E2ESocket(); sockets.push(s); return s; },
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.views.liveSettings({ exec: { confirmMs: 0, hedgeQuietMs: 0, openQuoteMaxAgeMs: 60_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, revertMinNetBps: 0, stopConfirmMs: 500 } });

  const pushBoth = (xyzMid: number, ioMid: number) => {
    for (const sock of sockets) {
      const coins = sock.sent.map(m => (m as { subscription?: { coin?: string } }).subscription?.coin).filter((c): c is string => typeof c === 'string');
      if (coins.includes('xyz:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: String(xyzMid - 0.01), sz: '50', n: 1 }, { px: String(xyzMid + 0.01), sz: '50', n: 1 }] } });
        sock.push({ channel: 'l2Book', data: { coin: 'xyz:NVDA', time: clock, levels: [[{ px: String(xyzMid - 0.01), sz: '50', n: 1 }], [{ px: String(xyzMid + 0.01), sz: '50', n: 1 }]] } });
      }
      if (coins.includes('io:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: String(ioMid - 0.01), sz: '50', n: 1 }, { px: String(ioMid + 0.01), sz: '50', n: 1 }] } });
        sock.push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: String(ioMid - 0.01), sz: '50', n: 1 }], [{ px: String(ioMid + 0.01), sz: '50', n: 1 }]] } });
      }
    }
  };
  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  for (const s of sockets) if (s.readyState === 0) s.open();
  await engine.refreshAccounts(() => new AbortController().signal);

  // a) 顺序模式验证 closing(revert) 经引擎 stopConfirmMs 升级 stop + 退回冷却期抑制样本/事件刷屏与恢复 pendingStops
  await engine.views.arbConfig({ openMode: 'sequential' });
  pushBoth(180.40, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 1);
  // 顺序保利 revert 第1次未成，停留 closing(revert)
  clock += 1_000;
  pushBoth(179.90, 180.00);
  await engine.live()!.idle();
  assert.deepEqual([engine.live()!.active()[0]!.state, engine.live()!.active()[0]!.closeReason], ['closing', 'revert']);
  // 触发 stop 需持续 stopConfirmMs=500ms 才从 closing(revert) 升级为 stop
  clock += 1_000;
  pushBoth(181.20, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active()[0]!.closeReason, 'revert');
  clock += 600;
  pushBoth(181.25, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 0);
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'stop');

  // b) 冷却期内被拒 revert 不刷样本与事件 + pendingStops 在 suppressedRevert 下正常恢复防止单笔插针绕过 stopConfirmMs
  clock += 16 * 60_000;
  await engine.refreshAccounts(() => new AbortController().signal);
  pushBoth(180.40, 180.00);
  await engine.live()!.idle();
  clock += 1_000;
  pushBoth(179.90, 180.00);
  await engine.live()!.idle();
  clock += 5_500;
  pushBoth(179.90, 180.00);
  await engine.live()!.drive();
  await engine.live()!.idle();
  assert.equal(engine.live()!.active()[0]!.state, 'open', '2 次保利未成退回 open 并进入冷却');

  const samplesBefore = store.samples('xyz:NVDA|entropy:NVDA', 0, clock + 100_000).length;
  const eventsBefore = store.events(200).filter(e => e.message.includes('平仓信号（回归平仓）')).length;
  for (let i = 0; i < 4; i++) {
    clock += 200;
    pushBoth(179.90 - i * 0.001, 180.00);
    await engine.live()!.idle();
  }
  assert.equal(store.samples('xyz:NVDA|entropy:NVDA', 0, clock + 100_000).length, samplesBefore);
  assert.equal(store.events(200).filter(e => e.message.includes('平仓信号（回归平仓）')).length, eventsBefore);

  // 单笔插针命中 stop -> 回到 suppressedRevert 超过 stopConfirmMs（并越过 3×capAt=1500ms）-> 再遇单笔插针不平仓，持续满 500ms 才平仓
  clock += 500;
  pushBoth(181.20, 180.00);
  clock += 100;
  pushBoth(179.90, 180.00);
  clock += 1_500;
  pushBoth(181.20, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 1, 'suppressedRevert 期间 pendingStops 正常恢复，单笔插针不绕过防抖');
  clock += 600;
  pushBoth(181.25, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 0);
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'stop');

  // c) parallel_ioc 开仓大滑点后 BBO 回到 -2 bps（含费必亏）不触发 revert，超时 timeout 平仓
  slipMode = 'adverse';
  rejectTightClose = false;
  clock += 16 * 60_000;
  await engine.refreshAccounts(() => new AbortController().signal);
  await engine.views.arbConfig({ openMode: 'parallel_ioc' });
  pushBoth(180.40, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 1);
  clock += 5_000;
  pushBoth(179.96, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 1, 'parallel_ioc 大滑点未回本时不倒亏触发 revert');
  clock += 720 * 60_000 + 1_000;
  pushBoth(179.96, 180.00);
  engine.sampleLive();
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 0);
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'timeout');
});

test('自适应持仓出场线演化：快照单向收紧、停用/未就绪回退与时间衰减平仓、回测满仓刷新同步', async t => {
  const dir = makeTempDir('dex-arb-exit-evol-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  let clock = T0;
  class EvolSocket implements SocketLike {
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.({}); }
    push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }
  const sockets: EvolSocket[] = [];
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([{ universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 }, [{ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' }]]);
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'userRole') return Response.json({ role: 'agent', data: { user: MAIN_ADDR } });
    if (body.type === 'extraAgents') return Response.json([{ address: AGENT_ADDR, validUntil: 4_102_444_800_000 }]);
    if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '5000.0', hold: '0' }] });
    if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '2000.0', totalMarginUsed: '0' }, withdrawable: '2000.0', assetPositions: [] });
    if (body.type === 'userFillsByTime' || body.type === 'userFunding' || body.type === 'userFees') return Response.json(body.type === 'userFees' ? { userCrossRate: '0.00045' } : []);
    if (body.action && typeof body.action === 'object') {
      const orders = (body.action as { orders?: { s: string; p: string; r: boolean; b?: boolean }[] }).orders ?? [];
      if (!orders[0]?.r) {
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.b ? '180.00' : '180.40' } })) } } });
      }
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.p } })) } } });
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, { revision: 1, global: { ...DEFAULT_GLOBAL, windowHours: 72, minSamples: 10, slippageBps: 1, minNetBps: 1 }, symbols: {}, confirmed: ['xyz:NVDA|entropy:NVDA'], combos: ['xyz|entropy'], pairs: [], auto: [] }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'], clipUsd: 200, maxClipsPerPair: 1, minEntryBps: 5, maxEntryBps: 60, minExitBps: -6, maxExitBps: 2, refreshSec: 60 }, clock);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: ['xyz:NVDA|entropy:NVDA'], limits: { perTradeUsd: 500, maxOpen: 5, dailyLossUsd: 50, slippageBps: 30 } }, clock);
  const warmSamples = Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180.0 + (i % 2 === 0 ? 0.04 : -0.04), 180.0));
  store.addSamples(warmSamples);

  const engine = createVarLighterEngine({
    store, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null, liveKeys: keys, entropyExecWs: false,
    connect: () => { const s = new EvolSocket(); sockets.push(s); return s; },
    accounts: () => ({ accounts: { entropy: { address: MAIN_ADDR } }, problem: null }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.views.liveSettings({ exec: { confirmMs: 0, hedgeQuietMs: 0, openQuoteMaxAgeMs: 60_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, revertMinNetBps: 0, stopConfirmMs: 0 } });

  const pushBoth = (xyzMid: number, ioMid: number) => {
    for (const sock of sockets) {
      const coins = sock.sent.map(m => (m as { subscription?: { coin?: string } }).subscription?.coin).filter((c): c is string => typeof c === 'string');
      if (coins.includes('xyz:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: clock, bbo: [{ px: String(xyzMid - 0.01), sz: '50', n: 1 }, { px: String(xyzMid + 0.01), sz: '50', n: 1 }] } });
        sock.push({ channel: 'l2Book', data: { coin: 'xyz:NVDA', time: clock, levels: [[{ px: String(xyzMid - 0.01), sz: '50', n: 1 }], [{ px: String(xyzMid + 0.01), sz: '50', n: 1 }]] } });
      }
      if (coins.includes('io:NVDA')) {
        sock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: String(ioMid - 0.01), sz: '50', n: 1 }, { px: String(ioMid + 0.01), sz: '50', n: 1 }] } });
        sock.push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: clock, levels: [[{ px: String(ioMid - 0.01), sz: '50', n: 1 }], [{ px: String(ioMid + 0.01), sz: '50', n: 1 }]] } });
      }
    }
  };

  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  for (const s of sockets) if (s.readyState === 0) s.open();
  await engine.refreshAccounts(() => new AbortController().signal);

  pushBoth(180.40, 180.00);
  await engine.live()!.idle();
  const opened = engine.live()!.active()[0]!;
  assert.ok(opened && opened.strategy?.rules);
  const openRules = opened.strategy!.rules!;
  const mark0 = engine.views.live().marks![opened.id]!;
  assert.equal(mark0.baseExitBps, openRules.exitBps);

  // 快照演化的新 exitBps 若更负，不得拉深既有仓位的基础出场线；同时 stopBps/maxHoldMinutes 保持锁定。
  await engine.views.arbConfig({ minExitBps: -10, maxExitBps: -4 });
  const markDeep = engine.views.live().marks![opened.id]!;
  assert.equal(markDeep.exitBps, openRules.exitBps, '更负的新快照不得拉深老仓出场线');
  assert.deepEqual([markDeep.stopBps, markDeep.maxHoldMinutes], [openRules.stopBps, openRules.maxHoldMinutes]);

  // 快照抬高 exitBps 时单向收紧，且 stopBps 与 maxHoldMinutes 维持开仓值。
  await engine.views.arbConfig({ minExitBps: 1, maxExitBps: 2 });
  const markTight = engine.views.live().marks![opened.id]!;
  assert.ok(markTight.exitBps > openRules.exitBps && markTight.baseExitBps === openRules.exitBps);
  assert.deepEqual([markTight.stopBps, markTight.maxHoldMinutes], [openRules.stopBps, openRules.maxHoldMinutes]);

  // 自适应开启但 snap.ready === false（切片低于最小下单额）时，holdParams 须回退开仓 rules.exitBps。
  await engine.views.arbConfig({ clipUsd: 10, minExitBps: 1, maxExitBps: 2 });
  const markNotReady = engine.views.live().marks![opened.id]!;
  assert.equal(markNotReady.exitBps, openRules.exitBps, 'snap 未就绪时不得使用未就绪阈值');

  // 恢复 clipUsd 并由快照把出场线收紧到 4~5 bps：在 30% 时间衰减前（只过了 5 秒），偏离 +3.3 bps 直接触发实盘 revert 平仓。
  await engine.views.arbConfig({ clipUsd: 200, minExitBps: 4, maxExitBps: 5 });
  clock += 5_000;
  pushBoth(180.06, 180.00);
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 0, '单向收紧后的出场线应在时间衰减前直接驱动 revert 平仓');
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'revert');

  // 停用自适应时立即回退开仓 rules.exitBps，并验证超 30% 持有时间后靠时间衰减正常回归平仓（不会等超时）。
  clock += 5_000;
  await engine.views.arbConfig({ enabled: true, minExitBps: -6, maxExitBps: 2 });
  await engine.refreshAccounts(() => new AbortController().signal);
  pushBoth(180.40, 180.00);
  await engine.live()!.idle();
  const opened2 = engine.live()!.active()[0]!;
  assert.ok(opened2 && opened2.strategy?.rules);
  await engine.views.arbConfig({ enabled: false });
  clock += Math.floor(opened2.strategy!.rules!.maxHoldMinutes * 0.65) * 60_000;
  pushBoth(180.06, 180.00); // 偏离约 +3.3 bps，在原负数规则之上，但已被衰减线覆盖且净利 > 0
  await engine.live()!.idle();
  assert.equal(engine.live()!.active().length, 0, '回退基础规则并叠加时间衰减后应正常 revert 平仓');
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'revert');

  // 自适应回测：满仓期间仍刷新 adaptiveTrace，且单向收紧与时间衰减能在回测中实际触发 revert 成交。
  const btSamples: Sample[] = [...warmSamples];
  btSamples.push(sampleAt(T0 + 60_000, 180.40, 180.00)); // 触发开仓并占满 1 个切片
  for (let m = 2; m <= 25; m++) {
    btSamples.push(sampleAt(T0 + m * 60_000, m >= 20 ? 180.04 : 180.12, 180.00));
  }
  const btCfg = readArbConfig({ enabled: true, clipUsd: 200, maxClipsPerPair: 1, maxPairNotionalUsd: 500, minEntryBps: 5, maxEntryBps: 60, refreshSec: 60 });
  const bt = runBacktest('xyz:NVDA|entropy:NVDA', 'equity', btSamples, T0, T0 + 25 * 60_000, DEFAULT_SYMBOL, { ...DEFAULT_GLOBAL, minSamples: 10, slippageBps: 1, minNetBps: 1 }, { aFeeBps: 0.9, bFeeBps: 0.2 }, btCfg);
  assert.ok((bt.adaptiveTrace?.length ?? 0) >= 6, `满仓期间也应继续刷新 adaptiveTrace，实际 ${bt.adaptiveTrace?.length}`);
  assert.ok(bt.trades.length >= 1 && bt.trades[0]!.reason === 'revert', '回测应随时间衰减在回落点完成 revert 平仓');
});

test('阶段 1：rh|xyz 组合与 RWA 标的归类、thin_edge 档位与 48h 上限、maxClipsPerPair=1..30 与 Guardian 参数 400 校验', async t => {
  assert.equal(COMBOS.includes('rh|xyz'), true);
  assert.equal(DEFAULT_COMBOS.includes('rh|xyz'), false);
  for (const sym of ['SPY', 'US500', 'US100', 'SP500', 'XYZ100'] as const) {
    assert.equal(REVIEW_KINDS[sym], 'etf');
    assert.equal(kindOf(sym), 'etf');
    assert.equal(regimeOf('etf', Date.parse('2026-12-01T15:00:00Z')), 'rth');
  }
  for (const sym of ['SKHYNIX', 'SKHYNIXUSD'] as const) assert.equal(kindOf(sym), 'equity');
  for (const sym of ['CL', 'WTI'] as const) assert.equal(kindOf(sym), 'commodity');
  for (const sym of ['SILVER', 'GOLD'] as const) assert.equal(kindOf(sym), 'metal');

  const dir = makeTempDir('dex-p1-cfg-');
  const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
  const keys = createLiveKeysStore(dir);
  const rhXyzKey = pairKey({ venue: 'rh', symbol: 'NVDA' }, { venue: 'xyz', symbol: 'NVDA' });
  const xyzPair: PairInfo = {
    key: rhXyzKey,
    a: { venue: 'rh', symbol: 'NVDA', market: { venue: 'rh', symbol: 'NVDA', name: 'NVDA', id: 1, mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2 } },
    b: { venue: 'xyz', symbol: 'NVDA', market: { venue: 'xyz', symbol: 'NVDA', name: 'NVDA', id: 1, coin: 'xyz:NVDA', growthMode: 'enabled', deployerFeeScale: 1, mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.9 } },
    ratio: 1, symbol: 'NVDA', name: 'NVDA', kind: 'equity', identity: 'review', gapBps: 0, custom: false, note: '',
  };
  const baseStats = {
    regime: 'rth' as const, samples: 200, median: 0, mean: 0, sigma: 7, std: 8, p05: -10, p25: -4, p75: 4, p95: 13,
    costMedian: 2.0, halfLifeMin: 500, crossingsPerDay: 2, opportunityShare: 0.2, deviation75: 6.5, deviation90: 9.0, deviation95: 13.0,
  };
  const stdSnap = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'standard', minEntryBps: 4, maxEntryBps: 80 },
    pair: xyzPair, regime: 'rth', stats: baseStats, allStats: baseStats, minSamples: 20,
    fees: { aFeeBps: 0.2, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
    liveLimitsSlippageBps: 25, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 },
    latestSample: null, telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: Date.parse('2026-12-01T15:00:00Z'),
  });
  const thinSnap = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'thin_edge', inventoryMode: 'rolling', minEntryBps: 4, maxEntryBps: 80 },
    pair: xyzPair, regime: 'rth', stats: baseStats, allStats: baseStats, minSamples: 20,
    fees: { aFeeBps: 0.2, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
    liveLimitsSlippageBps: 25, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 },
    latestSample: null, telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: Date.parse('2026-12-01T15:00:00Z'),
  });
  assert.equal(stdSnap.ready && thinSnap.ready, true);
  assert.ok(thinSnap.entryBpsRich < stdSnap.entryBpsRich, 'thin_edge 使用温和入场目标且仍受 costFloor 保护');
  assert.ok(thinSnap.entryBpsRich >= (thinSnap.breakdown?.costFloorBps ?? 0));
  assert.equal(stdSnap.maxHoldMinutesRich, 720);
  assert.equal(thinSnap.maxHoldMinutesRich, 2880, 'thin_edge 支持 48h (2880m) 持仓上限');
  assert.ok(thinSnap.reasons.some(r => r.includes('thin_edge') && r.includes('48h')));
  assert.ok(thinSnap.reasons.some(r => r.includes('rolling')));

  const gmBlocked = computeAdaptiveParams({
    config: { ...DEFAULT_ARB_CONFIG, profile: 'thin_edge', requireGrowthMode: true },
    pair: { ...xyzPair, b: { ...xyzPair.b, market: { ...xyzPair.b.market, growthMode: 'disabled' } } },
    regime: 'rth', stats: baseStats, allStats: baseStats, minSamples: 20,
    fees: { aFeeBps: 0.2, bFeeBps: 0.9 }, globalCosts: { slippageBps: 1, minNetBps: 1 },
    liveLimitsSlippageBps: 25, livePerTradeUsd: 500, funding: { aHourly: 0, bHourly: 0 },
    latestSample: null, telemetry: EMPTY_ARB_TELEMETRY, previous: null, now: Date.parse('2026-12-01T15:00:00Z'),
  });
  assert.equal(gmBlocked.ready, false);

  store.setState(SETTINGS_KEY, {
    revision: 1, global: { ...DEFAULT_GLOBAL, slippageBps: 1, minNetBps: 1 },
    symbols: {}, confirmed: [rhXyzKey], combos: ['rh|xyz'], pairs: [], auto: [],
  }, 1000);
  const engine = createVarLighterEngine({
    store, liveKeys: keys, now: () => 2000, signerProblem: () => null,
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const views = varLighterViews({ engine, error: null });

  const goodRes = await routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: { maxClipsPerPair: 30, profile: 'thin_edge', inventoryMode: 'rolling', guardianEnabled: true, guardianTriggerPct: 80, guardianRecoverPct: 60, guardianIntervalSec: 45 },
  }, () => {});
  assert.equal(goodRes.status, 200);
  const savedBeforeInvalid = store.state(ARB_CONFIG_KEY);
  assert.equal((savedBeforeInvalid as { maxClipsPerPair: number }).maxClipsPerPair, 30);

  for (const badBody of [
    { maxClipsPerPair: 31 },
    { profile: 'invalid_profile' },
    { inventoryMode: 'invalid_mode' },
    { guardianTriggerPct: 70, guardianRecoverPct: 70 },
    { guardianTriggerPct: 39 },
    { guardianIntervalSec: 9 },
  ]) {
    const res = await routePage(views, { method: 'POST', path: 'arb/config', query: [], body: badBody }, () => {});
    assert.equal(res.status, 400, JSON.stringify(badBody));
    assert.deepEqual(store.state(ARB_CONFIG_KEY), savedBeforeInvalid, '400 校验失败绝不改写数据库');
  }
  const arbState = engine.views.arb();
  assert.equal(arbState.xyzComboEnabled, true, '开启 rh|xyz 后 xyzComboEnabled 应为 true');
});

test('arb/config syncLive atomically syncs Kuange live limits & exec while enforcing whitelist and preserving safety bounds', async t => {
  const dir = makeTempDir('arb-kuange-sync-');
  const dbFile = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(dbFile);
  const keys = createLiveKeysStore(dir);
  store.setState(LIVE_SETTINGS_KEY, {
    on: false,
    pairs: ['xyz:NVDA|entropy:NVDA'],
    limits: { perTradeUsd: 100, maxOpen: 3, dailyLossUsd: 25, slippageBps: 30 },
  }, 1000);
  store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, openLegASlippageBps: 5, confirmMs: 250, autoSizeByBalance: false, maxLeverage: 4 }, 1000);
  const engine = createVarLighterEngine({
    store, liveKeys: keys, now: () => 2000, signerProblem: () => null,
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  const views = varLighterViews({ engine, error: null });

  // 1) arbView 返回 liveExec 摘要
  const before = engine.views.arb();
  assert.deepEqual(before.liveExec, {
    firstLeg: 'entropy',
    openLegASlippageBps: 5,
    confirmMs: 250,
    hedgeQuietMs: 300,
    autoSizeByBalance: false,
  });

  // 2) 白名单与非法值拦截（绝不改写数据库）
  const arbSnap = store.state(ARB_CONFIG_KEY);
  const liveSnap = store.state(LIVE_SETTINGS_KEY);
  for (const badBody of [
    { syncLive: null },
    { syncLive: [] },
    { syncLive: {} },
    { syncLive: { on: true } },
    { syncLive: { pairs: ['xyz:DRAM|entropy:DRAM'] } },
    { syncLive: { limits: {} } },
    { syncLive: { limits: { dailyLossUsd: 999 } } },
    { syncLive: { limits: { perTradeUsd: 5 } } },
    { syncLive: { limits: { maxOpen: 2.5 } } },
    { syncLive: { exec: {} } },
    { syncLive: { exec: { maxLeverage: 5 } } },
    { syncLive: { exec: { firstLeg: 'b' } } },
    { syncLive: { exec: { hedgeQuietMs: -1 } } },
  ]) {
    const res = await routePage(views, { method: 'POST', path: 'arb/config', query: [], body: badBody }, () => {});
    assert.equal(res.status, 400, JSON.stringify(badBody));
    assert.deepEqual(store.state(ARB_CONFIG_KEY), arbSnap);
    assert.deepEqual(store.state(LIVE_SETTINGS_KEY), liveSnap);
  }

  // 3) 正常原子同步：arbConfig + limits + exec 同事务落盘，不改 on/pairs/dailyLossUsd/maxLeverage，不落盘 syncLive
  const okRes = await routePage(views, {
    method: 'POST', path: 'arb/config', query: [],
    body: {
      profile: 'l2_band', inventoryMode: 'rolling', openMode: 'sequential', l2HedgeMode: 'wide_ioc',
      requireGrowthMode: true, clipUsd: 300, maxPairNotionalUsd: 2000, maxClipsPerPair: 8, clipCooldownSec: 1,
      clipStepBps: 0, minIocSlippageBps: 25, maxIocSlippageBps: 50,
      l2TakeFraction: 0.5, l2MinOrderUsd: 10, l2InvFloorFrac: 0.25, l2InvScaleBps: 10, l2UpperBps: null, l2LowerBps: null,
      syncLive: {
        limits: { perTradeUsd: 300, maxOpen: 8, slippageBps: 50 },
        exec: { firstLeg: 'entropy', openLegASlippageBps: 2, confirmMs: 0, hedgeQuietMs: 0, autoSizeByBalance: true },
      },
    },
  }, () => {});
  assert.equal(okRes.status, 200);

  const afterArb = engine.views.arb();
  assert.equal(afterArb.config.profile, 'l2_band');
  assert.equal(afterArb.config.openMode, 'sequential');
  assert.equal(afterArb.livePerTradeUsd, 300);
  assert.equal(afterArb.liveMaxOpen, 8);
  assert.equal(afterArb.liveSlippageBps, 50);
  assert.equal(afterArb.liveDailyLossUsd, 25, '不得修改 dailyLossUsd');
  assert.deepEqual(afterArb.liveExec, {
    firstLeg: 'entropy', openLegASlippageBps: 2, confirmMs: 0, hedgeQuietMs: 0, autoSizeByBalance: true,
  });
  const afterLive = engine.views.live();
  assert.equal(afterLive.settings.on, false, '不得修改总开关 on');
  assert.deepEqual(afterLive.settings.pairs, ['xyz:NVDA|entropy:NVDA'], '不得修改白名单 pairs');
  assert.equal(afterLive.exec.maxLeverage, 4, '不得修改 maxLeverage');
  assert.equal('syncLive' in (store.state(ARB_CONFIG_KEY) as Record<string, unknown>), false, 'syncLive 绝不落入 arbConfig');

  // 4) 重启重读持久化一致
  engine.close();
  const reopenedStore = openVarLighterStore(dbFile);
  const reopened = createVarLighterEngine({
    store: reopenedStore, liveKeys: keys, now: () => 3000, signerProblem: () => null,
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  t.after(() => { reopened.close(); removeTempDir(dir); });
  const reloadedArb = reopened.views.arb();
  assert.equal(reloadedArb.config.openMode, 'sequential');
  assert.equal(reloadedArb.livePerTradeUsd, 300);
  assert.equal(reloadedArb.liveMaxOpen, 8);
  assert.equal(reloadedArb.liveSlippageBps, 50);
  assert.equal(reloadedArb.liveDailyLossUsd, 25);
  assert.deepEqual(reloadedArb.liveExec, {
    firstLeg: 'entropy', openLegASlippageBps: 2, confirmMs: 0, hedgeQuietMs: 0, autoSizeByBalance: true,
  });
  assert.equal(reopened.views.live().exec.maxLeverage, 4);

  // 5) 后端只升不降保护（并发/直接调用传入更低 limits 不调低现有限额，非法值仍返回 400）
  const keepHigherRes = await routePage(varLighterViews({ engine: reopened, error: null }), {
    method: 'POST', path: 'arb/config', query: [],
    body: {
      openMode: 'sequential',
      syncLive: { limits: { perTradeUsd: 150, maxOpen: 2, slippageBps: 25 } },
    },
  }, () => {});
  assert.equal(keepHigherRes.status, 200);
  assert.equal(reopened.views.arb().livePerTradeUsd, 300, '后端不得经 syncLive 调低 perTradeUsd');
  assert.equal(reopened.views.arb().liveMaxOpen, 8, '后端不得经 syncLive 调低 maxOpen');
  assert.equal(reopened.views.arb().liveSlippageBps, 50, '后端不得经 syncLive 调低 slippageBps');
  assert.equal(reopened.views.arb().liveDailyLossUsd, 25);

  for (const invalidEdge of [
    { syncLive: undefined },
    { syncLive: { guardianEnabled: false } },
    JSON.parse('{"syncLive":{"__proto__":{"polluted":true}}}'),
    { syncLive: { limits: { perTradeUsd: -10 } } },
    { syncLive: { limits: { perTradeUsd: Number.NaN } } },
    { syncLive: { limits: { maxOpen: 1.5 } } },
  ]) {
    const res = await routePage(varLighterViews({ engine: reopened, error: null }), {
      method: 'POST', path: 'arb/config', query: [], body: invalidEdge,
    }, () => {});
    assert.equal(res.status, 400, JSON.stringify(invalidEdge));
  }

  // 6) syncLive + syncLivePairs 联动仍在同一事务保持 dailyLossUsd
  const bothRes = await routePage(varLighterViews({ engine: reopened, error: null }), {
    method: 'POST', path: 'arb/config', query: [],
    body: {
      enabled: true,
      pairs: ['xyz:NVDA|entropy:NVDA', 'xyz:DRAM|entropy:DRAM'],
      syncLivePairs: true,
      syncLive: { limits: { perTradeUsd: 1500 } },
    },
  }, () => {});
  assert.equal(bothRes.status, 200);
  assert.equal(reopened.views.arb().livePerTradeUsd, 1500);
  assert.equal(reopened.views.arb().liveDailyLossUsd, 25);
  assert.ok(reopened.views.live().settings.pairs.includes('xyz:DRAM|entropy:DRAM'));

  // 7) 经 commands/v1/arb-config 命令通道：原子提交与相同 requestId 幂等重放不覆盖后续修改
  const cmdViews = varLighterViews({ engine: reopened, error: null });
  const cmdInput = {
    openMode: 'sequential',
    clipUsd: 300,
    maxPairNotionalUsd: 2000,
    syncLive: { limits: { perTradeUsd: 2000, maxOpen: 10, slippageBps: 60 }, exec: { confirmMs: 0, hedgeQuietMs: 0 } },
  };
  const reqId = dexCommandFixtureId('arb-config', cmdInput);
  const tradeSubj = 'k'.repeat(43);
  const firstCmd = await routeDexTrade(cmdViews, {
    method: 'POST', path: `${DEX_COMMAND_PATH}arb-config`, query: [], tradeSubject: tradeSubj,
    body: { requestId: reqId, input: cmdInput },
  }, () => {});
  assert.equal(firstCmd.status, 200);
  assert.equal(reopened.views.arb().livePerTradeUsd, 2000);
  assert.equal(reopened.views.arb().liveMaxOpen, 10);
  // 后续单独修改 clipUsd，再重放旧 requestId 必须直接返回原回执且不覆盖后续改动
  const laterRes = await routePage(cmdViews, {
    method: 'POST', path: 'arb/config', query: [],
    body: { clipUsd: 500 },
  }, () => {});
  assert.equal(laterRes.status, 200);
  assert.equal(reopened.views.arb().config.clipUsd, 500);
  const replayCmd = await routeDexTrade(cmdViews, {
    method: 'POST', path: `${DEX_COMMAND_PATH}arb-config`, query: [], tradeSubject: tradeSubj,
    body: { requestId: reqId, input: cmdInput },
  }, () => {});
  assert.equal(replayCmd.status, 200);
  assert.equal(reopened.views.arb().config.clipUsd, 500, '旧 requestId 幂等重放不得覆盖后续配置');
});

test('arb/config syncLive returns 503 when live trading is unavailable and rolls back atomically on write failure', async t => {
  const dir = makeTempDir('arb-kuange-fail-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const noLiveEngine = createVarLighterEngine({
    store, now: () => 2000, signerProblem: () => null,
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  t.after(() => { noLiveEngine.close(); removeTempDir(dir); });
  assert.equal(noLiveEngine.views.arb().liveExec, undefined);
  const res503 = await routePage(varLighterViews({ engine: noLiveEngine, error: null }), {
    method: 'POST', path: 'arb/config', query: [],
    body: { openMode: 'sequential', syncLive: { limits: { perTradeUsd: 300 } } },
  }, () => {});
  assert.equal(res503.status, 503);
  assert.equal(store.state(ARB_CONFIG_KEY), null);

  // 模拟事务内写入 arbConfig 失败时，stagedLive 写库一起回滚
  const dir2 = makeTempDir('arb-kuange-tx-');
  const rawStore = openVarLighterStore(path.join(dir2, 'varlighter.sqlite'));
  rawStore.setState(LIVE_SETTINGS_KEY, {
    on: false, pairs: [], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 },
  }, 1000);
  let failArbKey = false;
  const flakyStore = {
    ...rawStore,
    setState(key: string, value: unknown, at: number) {
      if (failArbKey && key === ARB_CONFIG_KEY) throw new Error('disk full simulated');
      return rawStore.setState(key, value, at);
    },
  };
  const keys = createLiveKeysStore(dir2);
  const txEngine = createVarLighterEngine({
    store: flakyStore, liveKeys: keys, now: () => 2000, signerProblem: () => null,
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  t.after(() => { txEngine.close(); removeTempDir(dir2); });
  failArbKey = true;
  const failRes = await routePage(varLighterViews({ engine: txEngine, error: null }), {
    method: 'POST', path: 'arb/config', query: [],
    body: { openMode: 'sequential', syncLive: { limits: { perTradeUsd: 300, maxOpen: 8, slippageBps: 50 }, exec: { hedgeQuietMs: 0 } } },
  }, () => {});
  assert.equal(failRes.status, 500);
  // 事务整体回滚：DB 中的 liveSettings 与 arbConfig、以及内存中的 liveTrader 均未改变
  assert.equal((rawStore.state(LIVE_SETTINGS_KEY) as LiveSettings).limits.perTradeUsd, 100);
  assert.equal(rawStore.state(ARB_CONFIG_KEY), null);
  assert.equal(txEngine.views.arb().livePerTradeUsd, 100);
  assert.equal(txEngine.views.arb().liveExec?.hedgeQuietMs, 300);

  // 经 commands/v1/arb-config 走 DexCommandStore 事务回滚时，命令核对结果保持 unknown 且 DB/内存干净
  const txCmdViews = varLighterViews({ engine: txEngine, error: null });
  const failInput = {
    openMode: 'sequential',
    syncLive: { limits: { perTradeUsd: 400, maxOpen: 8, slippageBps: 50 }, exec: { hedgeQuietMs: 0 } },
  };
  const failReqId = dexCommandFixtureId('arb-config', failInput);
  const txSubj = 't'.repeat(43);
  const failCmdRes = await routeDexTrade(txCmdViews, {
    method: 'POST', path: `${DEX_COMMAND_PATH}arb-config`, query: [], tradeSubject: txSubj,
    body: { requestId: failReqId, input: failInput },
  }, () => {});
  assert.equal(failCmdRes.status, 200);
  assert.equal((failCmdRes.body as { state?: string }).state, 'unknown');
  const statusRes = await routeDexTrade(txCmdViews, {
    method: 'GET', path: DEX_COMMAND_STATUS, query: [['operation', 'arb-config'], ['requestId', failReqId]], tradeSubject: txSubj,
  }, () => {});
  assert.equal(statusRes.status, 200);
  assert.equal((statusRes.body as { state?: string }).state, 'unknown');
  assert.equal((rawStore.state(LIVE_SETTINGS_KEY) as LiveSettings).limits.perTradeUsd, 100);
  assert.equal(rawStore.state(ARB_CONFIG_KEY), null);
  assert.equal(txEngine.views.arb().livePerTradeUsd, 100);
  assert.equal(txEngine.views.arb().liveExec?.hedgeQuietMs, 300);
});

test('第 78 节：rebuildPairs 细粒度缓存失效与 pollVar 免清非 Var 配对', async t => {
  const dir = makeTempDir('dex-arb-fine-inval-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  let clock = T0;
  const symbols = ['NVDA', 'AAPL', 'TSLA'];
  const pairKeys = symbols.map(sym => `xyz:${sym}|entropy:${sym}`);
  const growthBySym: Record<string, 'enabled' | 'disabled'> = { NVDA: 'enabled', AAPL: 'enabled', TSLA: 'enabled' };
  let markPx = '180.0';

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('variational') || url.includes('stats')) {
      return Response.json({
        listings: [{
          ticker: 'NVDA', name: 'NVIDIA', mark_price: '180.0', funding_rate: '0.05', funding_interval_s: 28800,
          quotes: {
            updated_at: new Date(clock).toISOString(),
            size_1k: { bid: '179.9', ask: '180.1' },
            size_100k: { bid: '179.8', ask: '180.2' },
          },
        }],
      });
    }
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: symbols.map(sym => ({
            name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1',
            growthMode: dex === 'xyz' ? growthBySym[sym] : 'enabled',
          })),
          collateralToken: 0,
        },
        symbols.map(() => ({ markPx, oraclePx: markPx, funding: '0.00001' })),
      ]);
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, {
    revision: 7,
    global: { ...DEFAULT_GLOBAL, windowHours: 24, minSamples: 10, slippageBps: 1, minNetBps: 1 },
    symbols: {},
    confirmed: pairKeys,
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [pairKeys[0]!], refreshSec: 300 }, clock);
  store.addSamples(pairKeys.flatMap(symbol =>
    Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180, 180, { symbol, regime: 'rth' })),
  ));

  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const engine = createVarLighterEngine({ store, liveKeys: keys, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signerProblem: () => null });
  t.after(() => { engine.close(); removeTempDir(dir); });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  const spaced = t.mock.method(store, 'liveRecommendationSamples');
  const firstView = engine.views.arb();
  assert.equal(firstView.settingsRevision, 7, 'ArbView 携带 settingsRevision 供并发加载切模式');
  assert.equal(spaced.mock.callCount(), 3);
  const nvdaBefore = firstView.candidates.find(c => c.key === pairKeys[0])!.adaptive!;
  assert.equal(nvdaBefore.ready, true);

  // 1) Var 未启用时，pollVar() 不触发 rebuildPairs 也不清空非 Var 自适应缓存
  clock += 10_000;
  await engine.pollVar(new AbortController().signal);
  engine.views.arb();
  assert.equal(spaced.mock.callCount(), 3, 'pollVar 后非 Var 自适应缓存完整命中');

  // 2) 目录刷新仅价格变动（规格/费率/growthMode 不变），0 次失效
  markPx = '181.5';
  clock += 10_000;
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  engine.views.arb();
  assert.equal(spaced.mock.callCount(), 3, '无实质规格变更的目录刷新不清空任何自适应缓存');

  // 3) 仅 AAPL 的 growthMode 变更，只失效 AAPL 1 个配对，NVDA / TSLA 继续命中缓存
  growthBySym.AAPL = 'disabled';
  clock += 10_000;
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  const afterFlip = engine.views.arb();
  assert.equal(spaced.mock.callCount(), 4, '仅 growthMode 变更的 AAPL 触发重算，其余 2 对命中缓存');
  assert.equal(afterFlip.candidates.find(c => c.key === pairKeys[1])!.adaptive?.ready, false);
  assert.equal(afterFlip.candidates.find(c => c.key === pairKeys[0])!.adaptive?.ready, true);
  assert.equal(afterFlip.candidates.find(c => c.key === pairKeys[2])!.adaptive?.ready, true);

  // 4) 开启 var|entropy 后 pollVar 会 rebuildPairs，但仍不得清空非 Var 的 xyz|entropy 缓存
  engine.views.settings({ revision: 7, combos: ['var|entropy', 'xyz|entropy'] });
  engine.views.arb();
  const afterSettings = spaced.mock.callCount();
  clock += 10_000;
  await engine.pollVar(new AbortController().signal);
  engine.views.arb();
  assert.equal(spaced.mock.callCount(), afterSettings, 'Var 组合启用时 pollVar 重建配对也不误清非 Var 缓存');

  // 5) 实盘 limits（perTradeUsd / slippageBps）变更通过 liveSettings 即时失效自适应缓存
  const beforeLimits = spaced.mock.callCount();
  await engine.views.liveSettings({ limits: { perTradeUsd: 250, maxOpen: 3, dailyLossUsd: 50, slippageBps: 18 } });
  const afterLimitsView = engine.views.arb();
  assert.ok(spaced.mock.callCount() > beforeLimits, 'liveSettings 变更实盘 limits 后即时失效并重算自适应缓存');
  assert.equal(afterLimitsView.livePerTradeUsd, 250);
  assert.equal(afterLimitsView.liveSlippageBps, 18);
});

test('第 78 节：looping 模式冷候选非阻塞返回 null、后台串行预热、元数据失效不展示旧值与临期预刷新', async t => {
  const dir = makeTempDir('dex-arb-loop-warm-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  let clock = T0;
  const symbols = ['NVDA', 'AAPL', 'TSLA'];
  const pairKeys = symbols.map(sym => `xyz:${sym}|entropy:${sym}`);
  const growthBySym: Record<string, 'enabled' | 'disabled'> = { NVDA: 'enabled', AAPL: 'enabled', TSLA: 'enabled' };

  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        {
          universe: symbols.map(sym => ({
            name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1',
            growthMode: dex === 'xyz' ? growthBySym[sym] : 'enabled',
          })),
          collateralToken: 0,
        },
        symbols.map(() => ({ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' })),
      ]);
    }
    return Response.json({});
  };

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, windowHours: 24, minSamples: 10, slippageBps: 1, minNetBps: 1 },
    symbols: {},
    confirmed: pairKeys,
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [pairKeys[0]!], refreshSec: 300 }, clock);
  store.addSamples(pairKeys.flatMap(symbol =>
    Array.from({ length: 15 }, (_, i) => sampleAt(T0 - (20 - i) * 60_000, 180, 180, { symbol, regime: 'rth' })),
  ));

  const engine = createVarLighterEngine({
    store,
    fetchImpl: fetchImpl as typeof fetch,
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    now: () => clock,
    signerProblem: () => null,
  });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  let stopped = false;
  const waiters: Array<() => void> = [];
  const pause = () => new Promise<void>(resolve => { if (stopped) resolve(); else waiters.push(resolve); });
  const tick = () => { for (const release of waiters.splice(0)) release(); };
  const waitUntil = async (pred: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`waitUntil 超时：${label}`);
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  };
  const stop = () => { stopped = true; tick(); };

  const loopPromise = engine.loop({ stopped: () => stopped, pause });
  t.after(async () => { stop(); await loopPromise; engine.close(); removeTempDir(dir); });
  // 文件库 + looping 下后台预热已迁入 warm-worker.ts，主线程 store.liveRecommendationSamples 恒为 0；
  // 通过 warmArbSnapshotAsync 落地时调用的 liveArbClosedForSymbolSince 等待活跃配对 NVDA 预热完成（避免调用 arbView 提前把冷候选入队）。
  const spaced = t.mock.method(store, 'liveRecommendationSamples');
  const telemetry = t.mock.method(store, 'liveArbClosedForSymbolSince');
  await waitUntil(() => telemetry.mock.callCount() >= 1, '启动期活跃配对 NVDA 预热');
  assert.equal(spaced.mock.callCount(), 0, 'looping + 文件库下主线程不调用 liveRecommendationSamples');

  // 1) 首次 arbView：活跃配对 NVDA 已热命中（0 次同步扫库），冷候选 AAPL/TSLA 非阻塞返回 null 并入队
  const coldView = engine.views.arb();
  assert.equal(spaced.mock.callCount(), 0, 'looping 模式下冷候选不阻塞 arbView 同步扫库');
  assert.equal(coldView.candidates.find(c => c.key === pairKeys[0])!.adaptive?.ready, true);
  assert.equal(coldView.candidates.find(c => c.key === pairKeys[1])!.adaptive, null);
  assert.equal(coldView.candidates.find(c => c.key === pairKeys[2])!.adaptive, null);

  // 2) 推进一轮循环后，后台串行预热队列完成 AAPL & TSLA，后续 arbView 全量命中
  tick();
  await waitUntil(() => {
    const view = engine.views.arb();
    return view.candidates.find(c => c.key === pairKeys[1])!.adaptive?.ready === true
      && view.candidates.find(c => c.key === pairKeys[2])!.adaptive?.ready === true;
  }, '冷候选 AAPL/TSLA 后台预热');
  const warmView = engine.views.arb();
  assert.equal(spaced.mock.callCount(), 0, 'Worker 预热完成后 arbView 与主线程均 0 次同步扫库');
  assert.equal(warmView.candidates.find(c => c.key === pairKeys[1])!.adaptive?.ready, true);
  assert.equal(warmView.candidates.find(c => c.key === pairKeys[2])!.adaptive?.ready, true);

  // 3) 元数据变更（AAPL growthMode 翻转为 disabled）时，冷候选不得返回旧 ready=true 快照，须返回 null 待重热
  growthBySym.AAPL = 'disabled';
  await engine.refreshCatalog(new AbortController().signal, 'xyz');
  const afterMetaFlip = engine.views.arb();
  assert.equal(afterMetaFlip.candidates.find(c => c.key === pairKeys[1])!.adaptive, null, 'growthMode 变更后冷候选不展示旧快照');
  assert.equal(afterMetaFlip.candidates.find(c => c.key === pairKeys[2])!.adaptive?.ready, true, '未变更的冷候选 TSLA 仍保持命中');
  tick();
  await waitUntil(() => engine.views.arb().candidates.find(c => c.key === pairKeys[1])!.adaptive?.ready === false, 'AAPL 翻转后后台重热');
  const rewarmed = engine.views.arb();
  assert.equal(rewarmed.candidates.find(c => c.key === pairKeys[1])!.adaptive?.ready, false, '后台重热后 AAPL 正确显示受阻');
  assert.equal(spaced.mock.callCount(), 0, '元数据重热仍由 Worker 线程执行');

  // 4) 活跃配对临期主动预刷新：在到期前推进时钟并 tick，NVDA 在后台提前刷新，不拖慢随后 arbView
  const nvdaInitialAt = rewarmed.candidates.find(c => c.key === pairKeys[0])!.adaptive!.at;
  for (let step = 0; step < 14 && engine.views.arb().candidates.find(c => c.key === pairKeys[0])!.adaptive!.at === nvdaInitialAt; step++) {
    clock += 20_000;
    tick();
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  await waitUntil(() => engine.views.arb().candidates.find(c => c.key === pairKeys[0])!.adaptive!.at > nvdaInitialAt, '活跃配对临期主动预刷新');
  // 此时 clock 仍在 300s 基准之内，但已跨过任意 [240s, 300s] TTL 的 30s 预刷新窗口
  const proactiveView = engine.views.arb();
  assert.equal(spaced.mock.callCount(), 0, '临期预刷新后活跃配对读取 0 次同步扫库');
  const nvdaRefreshedAt = proactiveView.candidates.find(c => c.key === pairKeys[0])!.adaptive!.at;
  assert.ok(nvdaRefreshedAt > nvdaInitialAt, '活跃配对在后台完成临期主动预刷新');

  // 5) 纯 TTL 过期（无元数据变更）的冷候选 TSLA：arbView 沿用同口径旧快照并入队刷新，tick 后更新为新时间戳
  clock += 310_000;
  const tslaBeforeExpire = warmView.candidates.find(c => c.key === pairKeys[2])!.adaptive!.at;
  const staleColdView = engine.views.arb();
  const tslaDuringExpire = staleColdView.candidates.find(c => c.key === pairKeys[2])!.adaptive;
  assert.ok(tslaDuringExpire !== null && tslaDuringExpire.at === tslaBeforeExpire, '纯 TTL 过期的冷候选暂用同口径旧快照，不闪烁 null');
  tick();
  await waitUntil(() => engine.views.arb().candidates.find(c => c.key === pairKeys[2])!.adaptive?.at === clock, '冷候选 TSLA TTL 过期后后台刷新');
  const tslaRefreshed = engine.views.arb().candidates.find(c => c.key === pairKeys[2])!.adaptive!;
  assert.equal(tslaRefreshed.at, clock, '后台刷新后冷候选更新为最新时间戳');

  // 6) 时钟回拨保护：活跃配对立即重算且不复用未来快照，冷候选也不返回未来时间戳旧快照
  const futureAt = engine.views.arb().candidates.find(c => c.key === pairKeys[0])!.adaptive!.at;
  clock = futureAt - 5_000;
  const rolledBackView = engine.views.arb();
  const rolledBackActive = rolledBackView.candidates.find(c => c.key === pairKeys[0])!.adaptive!;
  assert.equal(rolledBackActive.at, clock, '时钟回拨时活跃配对立即重算，不复用未来时间戳快照');
  assert.equal(rolledBackView.candidates.find(c => c.key === pairKeys[2])!.adaptive, null, '时钟回拨时冷候选不展示未来时间戳旧快照');
});

test('standard 档位下 telemetryAdjBps 同样叠在 entryFloor 之上而不被 minEntryBps 吞没', () => {
  const calmStats = {
    regime: 'rth' as const, samples: 200, median: 0, mean: 0, sigma: 2.0, std: 2.2,
    p05: -3, p25: -1, p75: 1, p95: 3, costMedian: 2.0, halfLifeMin: 20, crossingsPerDay: 8,
    opportunityShare: 0.2, deviation75: 1.5, deviation90: 2.5, deviation95: 3.2,
  };
  const baseInput = {
    config: { ...DEFAULT_ARB_CONFIG, minEntryBps: 10, maxEntryBps: 80 },
    pair: makePair(spec('xyz', 'NVDA'), spec('entropy', 'NVDA')),
    regime: 'rth' as const,
    stats: calmStats,
    allStats: calmStats,
    minSamples: 60,
    fees: { aFeeBps: 0.2, bFeeBps: 0.2 },
    globalCosts: { slippageBps: 1, minNetBps: 2 },
    liveLimitsSlippageBps: 50,
    livePerTradeUsd: 500,
    funding: { aHourly: 0, bHourly: 0 },
    latestSample: null,
    previous: null,
    now: T0,
  };
  const cleanSnap = computeAdaptiveParams({ ...baseInput, telemetry: EMPTY_ARB_TELEMETRY });
  const penalizedSnap = computeAdaptiveParams({
    ...baseInput,
    telemetry: { ...EMPTY_ARB_TELEMETRY, filledCount: 5, singleLegCount: 2, singleLegRate: 0.4, trades: 6, ewmaNetBps: -3.0 },
  });
  assert.equal(cleanSnap.entryBpsRich, 10);
  assert.equal(penalizedSnap.breakdown?.telemetryAdjBps, 5);
  assert.equal(penalizedSnap.entryBpsRich, 15, 'minEntryBps=10 应保留 +5 bps 遥测抬轨而不是被吞没回 10');
});
