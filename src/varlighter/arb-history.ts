// 自适应套利每配对参数演化只读因果回放（docs/dexspread.md 第 39 节）：
// 无 I/O 纯计算，严格仅用历史各时刻已到达样本与已平仓遥测推进 BaselineTracker + symbolStats + computeAdaptiveParams，
// 与 arbSnapshotFor、runBacktest 共享同一套参数计算引擎，不读取未来数据、不写数据库。
import {
  computeAdaptiveParams, summarizeSortedArbTelemetry,
  type AdaptiveSnapshot, type ArbConfig, type ArbInventoryMode, type ArbL2HedgeMode, type ArbOpenMode, type ArbProfile, type ArbTelemetryPosition,
} from './arb-adaptive.ts';
import {
  spreadOf, type AssetKind, type MarketSpec, type PairInfo, type Regime, type Sample, type SizeBucket, type VenueId,
} from './model.ts';
import { BaselineTracker, LIVE_BASELINE_GAP_MS, targetRegimeStats } from './stats.ts';
import type { GlobalParams, LegFees } from './strategy.ts';

export interface ArbReplayLeg {
  venue: VenueId;
  symbol: string;
  market: {
    minQuote: number;
    fundingHourly: number | null;
    growthMode?: 'enabled' | 'disabled' | null;
  };
}

export interface ArbReplayPair {
  key: string;
  symbol: string;
  name: string;
  kind: AssetKind;
  ratio: number;
  a: ArbReplayLeg;
  b: ArbReplayLeg;
}

export interface ArbSparkPoint {
  t: number;
  ready: boolean;
  regime: Regime;
  entryBpsRich: number | null;
  entryBpsCheap: number | null;
  exitBpsRich: number | null;
  exitBpsCheap: number | null;
  iocSlippageBps: number | null;
  clipUsd: number | null;
}

export interface ArbHistoryPoint {
  t: number;
  regime: Regime;
  ready: boolean;
  fallback: boolean;
  samples: number;
  blockedReason: string | null;
  smoothed?: boolean;
  gapBefore?: true;
  // 自适应输出参数（当 breakdown === null 即缺少统计与拆解时全部置 null，不用占位假数）
  entryBpsRich: number | null;
  entryBpsCheap: number | null;
  exitBpsRich: number | null;
  exitBpsCheap: number | null;
  stopBps: number | null;
  maxHoldMinutesRich: number | null;
  maxHoldMinutesCheap: number | null;
  iocSlippageBps: number | null;
  clipUsd: number | null;
  // 构成拆解
  costFloorBps: number | null;
  bookCostBps: number | null;
  feeRoundTripBps: number | null;
  statTargetBps: number | null;
  telemetryAdjBps: number | null;
  effSlippageBps: number | null;
  hourlyCarryRichBps: number | null;
  fundingTiltRichBps: number | null;
  fundingTiltCheapBps: number | null;
  impact1kBps: number | null;
  minNetBps?: number;
  devBlendBps?: number;
  sigmaBps?: number;
  halfLifeMin?: number;
  fastReversion?: boolean;
  singleLegPenaltyBps?: number;
  slipPenaltyBps?: number;
  fillRatePct?: number;
  profile?: ArbProfile;
  inventoryMode?: ArbInventoryMode;
  openMode?: ArbOpenMode;
  l2HedgeMode?: ArbL2HedgeMode;
  l2BandRichBps?: number;
  l2BandCheapBps?: number;
  l2ManualBand?: boolean;
  l2FlipBlocked?: boolean;
  // 同刻可观测价差偏离对照
  medianBps: number | null;
  richDeviation: number | null;
  cheapDeviation: number | null;
}

export interface ArbHistorySummary {
  totalPoints: number;
  readyPoints: number;
  blockedPoints: number;
  regimeTransitions: number;
  smoothedPoints: number;
  entryRichRange: [number, number] | null;
  entryCheapRange: [number, number] | null;
  exitRichRange: [number, number] | null;
  exitCheapRange: [number, number] | null;
  iocSlippageRange: [number, number] | null;
  clipUsdRange: [number, number] | null;
  deltaEntryRich: number | null;
  deltaEntryCheap: number | null;
  deltaIocSlippage: number | null;
  deltaClipUsd: number | null;
}

export interface ArbConfigBounds {
  minEntryBps: number;
  maxEntryBps: number;
  minExitBps: number;
  maxExitBps: number;
  minIocSlippageBps: number;
  maxIocSlippageBps: number;
  clipUsd: number;
  livePerTradeUsd: number;
  liveSlippageBps: number;
  maxPairNotionalUsd: number;
  maxClipsPerPair: number;
  clipStepBps: number;
  maxFundingTiltBps: number;
  minFloorUsd: number;
  openMode: ArbOpenMode;
  profile?: ArbProfile;
  inventoryMode?: ArbInventoryMode;
}

export interface ReplayArbHistoryInput {
  pair: ArbReplayPair;
  samples: Iterable<Sample>;
  from: number;
  to: number;
  baselineWindowMs: number;
  autoWindowMs: number;
  minSamples: number;
  gapMs: number;
  gapBeforeMs: number;
  maxPoints: number;
  config: ArbConfig;
  globalCosts: Pick<GlobalParams, 'slippageBps' | 'minNetBps'>;
  liveLimitsSlippageBps: number;
  livePerTradeUsd: number;
  fees: LegFees | null;
  refEntryBps: number;
  closedPositions: readonly ArbTelemetryPosition[];
}

export interface ReplayArbHistoryResult {
  points: ArbHistoryPoint[];
  summary: ArbHistorySummary;
  sampleCount: number;
  firstSampleAt: number | null;
  firstInRangeAt: number | null;
  evalStepMs: number;
}

export function toArbReplayPair(pair: PairInfo): ArbReplayPair {
  return {
    key: pair.key,
    symbol: pair.symbol,
    name: pair.name,
    kind: pair.kind,
    ratio: pair.ratio,
    a: {
      venue: pair.a.venue,
      symbol: pair.a.symbol,
      market: {
        minQuote: pair.a.market.minQuote,
        fundingHourly: pair.a.market.fundingHourly,
        ...(pair.a.market.growthMode !== undefined ? { growthMode: pair.a.market.growthMode } : {}),
      },
    },
    b: {
      venue: pair.b.venue,
      symbol: pair.b.symbol,
      market: {
        minQuote: pair.b.market.minQuote,
        fundingHourly: pair.b.market.fundingHourly,
        ...(pair.b.market.growthMode !== undefined ? { growthMode: pair.b.market.growthMode } : {}),
      },
    },
  };
}

function asPairInfo(pair: ArbReplayPair): PairInfo {
  const mk = (leg: ArbReplayLeg): MarketSpec => ({
    venue: leg.venue,
    symbol: leg.symbol,
    name: leg.symbol,
    id: 0,
    mark: null,
    index: null,
    fundingHourly: leg.market.fundingHourly,
    sizeDecimals: 4,
    priceDecimals: 4,
    minBase: 0,
    minQuote: leg.market.minQuote,
    takerFeeBps: null,
    ...(leg.market.growthMode !== undefined ? { growthMode: leg.market.growthMode } : {}),
  });
  return {
    key: pair.key,
    a: { venue: pair.a.venue, symbol: pair.a.symbol, market: mk(pair.a) },
    b: { venue: pair.b.venue, symbol: pair.b.symbol, market: mk(pair.b) },
    ratio: pair.ratio,
    symbol: pair.symbol,
    name: pair.name,
    kind: pair.kind,
    identity: 'verified',
    gapBps: 0,
    custom: false,
    note: '',
  };
}

export function minOrderFloorUsd(pair: Pick<ArbReplayPair, 'a' | 'b'>, config?: { profile?: 'standard' | 'thin_edge' | 'l2_band'; l2MinOrderUsd?: number }): number {
  const minBase = config?.profile === 'l2_band' ? (config.l2MinOrderUsd ?? 10) : 15;
  return Math.max(minBase, Math.ceil(pair.a.market.minQuote * 1.2), Math.ceil(pair.b.market.minQuote * 1.2));
}

export function toArbSparkPoint(snap: AdaptiveSnapshot): ArbSparkPoint {
  const valid = snap.breakdown !== null;
  return {
    t: snap.at,
    ready: snap.ready,
    regime: snap.regime,
    entryBpsRich: valid ? snap.entryBpsRich : null,
    entryBpsCheap: valid ? snap.entryBpsCheap : null,
    exitBpsRich: valid ? snap.exitBpsRich : null,
    exitBpsCheap: valid ? snap.exitBpsCheap : null,
    iocSlippageBps: valid ? snap.iocSlippageBps : null,
    clipUsd: valid ? snap.clipUsd : null,
  };
}

export function adaptivePointFromSnapshot(input: {
  snap: AdaptiveSnapshot;
  medianBps?: number | null;
  richDeviation?: number | null;
  cheapDeviation?: number | null;
  smoothed?: boolean;
  gapBefore?: boolean;
}): ArbHistoryPoint {
  const { snap } = input;
  const bd = snap.breakdown;
  const valid = bd !== null;
  return {
    t: snap.at,
    regime: snap.regime,
    ready: snap.ready,
    fallback: snap.fallback,
    samples: snap.samples,
    blockedReason: snap.blockedReason,
    ...(input.smoothed ? { smoothed: true } : {}),
    ...(input.gapBefore ? { gapBefore: true } : {}),
    entryBpsRich: valid ? snap.entryBpsRich : null,
    entryBpsCheap: valid ? snap.entryBpsCheap : null,
    exitBpsRich: valid ? snap.exitBpsRich : null,
    exitBpsCheap: valid ? snap.exitBpsCheap : null,
    stopBps: valid ? snap.stopBps : null,
    maxHoldMinutesRich: valid ? snap.maxHoldMinutesRich : null,
    maxHoldMinutesCheap: valid ? snap.maxHoldMinutesCheap : null,
    iocSlippageBps: valid ? snap.iocSlippageBps : null,
    clipUsd: valid ? snap.clipUsd : null,
    costFloorBps: bd ? bd.costFloorBps : null,
    bookCostBps: bd ? bd.bookCostBps : null,
    feeRoundTripBps: bd ? bd.feeRoundTripBps : null,
    statTargetBps: bd ? bd.statTargetBps : null,
    telemetryAdjBps: bd ? bd.telemetryAdjBps : null,
    effSlippageBps: bd ? bd.effSlippageBps : null,
    hourlyCarryRichBps: bd ? bd.hourlyCarryRichBps : null,
    fundingTiltRichBps: bd ? bd.fundingTiltRichBps : null,
    fundingTiltCheapBps: bd ? bd.fundingTiltCheapBps : null,
    impact1kBps: bd ? bd.impact1kBps : null,
    ...(bd?.minNetBps !== undefined ? { minNetBps: bd.minNetBps } : {}),
    ...(bd?.devBlendBps !== undefined ? { devBlendBps: bd.devBlendBps } : {}),
    ...(bd?.sigmaBps !== undefined ? { sigmaBps: bd.sigmaBps } : {}),
    ...(bd?.halfLifeMin !== undefined && bd.halfLifeMin !== null ? { halfLifeMin: bd.halfLifeMin } : {}),
    ...(bd?.fastReversion !== undefined ? { fastReversion: bd.fastReversion } : {}),
    ...(bd?.singleLegPenaltyBps !== undefined ? { singleLegPenaltyBps: bd.singleLegPenaltyBps } : {}),
    ...(bd?.slipPenaltyBps !== undefined ? { slipPenaltyBps: bd.slipPenaltyBps } : {}),
    ...(bd?.fillRatePct !== undefined ? { fillRatePct: bd.fillRatePct } : {}),
    ...(bd?.profile !== undefined ? { profile: bd.profile } : {}),
    ...(bd?.inventoryMode !== undefined ? { inventoryMode: bd.inventoryMode } : {}),
    ...(bd?.openMode !== undefined ? { openMode: bd.openMode } : {}),
    ...(bd?.l2HedgeMode !== undefined ? { l2HedgeMode: bd.l2HedgeMode } : {}),
    ...(bd?.l2BandRichBps !== undefined ? { l2BandRichBps: bd.l2BandRichBps } : {}),
    ...(bd?.l2BandCheapBps !== undefined ? { l2BandCheapBps: bd.l2BandCheapBps } : {}),
    ...(bd?.l2ManualBand !== undefined ? { l2ManualBand: bd.l2ManualBand } : {}),
    ...(bd?.l2FlipBlocked !== undefined ? { l2FlipBlocked: bd.l2FlipBlocked } : {}),
    medianBps: input.medianBps ?? null,
    richDeviation: input.richDeviation ?? null,
    cheapDeviation: input.cheapDeviation ?? null,
  };
}

function spacedWindow(samples: readonly Sample[], head: number, gapMs: number): Sample[] {
  if (gapMs <= 0) return samples.slice(head);
  const out: Sample[] = [];
  let last = -Infinity;
  for (let i = head; i < samples.length; i++) {
    const s = samples[i]!;
    if (s.t - last >= gapMs) {
      out.push(s);
      last = s.t;
    }
  }
  return out;
}

/**
 * 将高密演化序列抽稀至不超过 limit 点：
 * - limit <= 0 返回 []；limit === 1 返回最后一个点；
 * - 优先保留首尾点、regime 切换、ready 翻转及桶内极值点；
 * - 严守 gapBefore 传播：若被跳过的任意中间点携带 gapBefore，传播至下一个被保留的点。
 */
export function capArbHistory(points: readonly ArbHistoryPoint[], limit: number): ArbHistoryPoint[] {
  if (limit <= 0 || points.length === 0) return [];
  if (limit === 1) return [{ ...points.at(-1)! }];
  if (points.length <= limit) return points.map(p => ({ ...p }));

  const n = points.length;
  const keep = new Set<number>([0, n - 1]);
  const transitions: number[] = [];
  for (let i = 1; i < n - 1; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    if (curr.regime !== prev.regime || curr.ready !== prev.ready || curr.gapBefore) {
      transitions.push(i);
    }
  }
  if (transitions.length + 2 <= limit) {
    for (const idx of transitions) keep.add(idx);
  } else if (limit > 2) {
    const step = transitions.length / (limit - 2);
    for (let k = 0; k < limit - 2; k++) {
      keep.add(transitions[Math.floor(k * step)]!);
    }
  }

  const remaining = limit - keep.size;
  if (remaining > 0) {
    const buckets = Math.max(1, Math.floor(remaining / 2));
    const span = Math.max(1, n - 2);
    for (let b = 0; b < buckets && keep.size < limit; b++) {
      const start = 1 + Math.floor((b * span) / buckets);
      const end = Math.min(n - 1, 1 + Math.floor(((b + 1) * span) / buckets));
      if (start >= end) continue;
      let lowIdx = -1, highIdx = -1, lowVal = Infinity, highVal = -Infinity;
      let clipLowIdx = -1, clipLow = Infinity;
      for (let i = start; i < end; i++) {
        const pt = points[i]!;
        const v = pt.entryBpsRich ?? pt.entryBpsCheap;
        if (v !== null) {
          if (v < lowVal) { lowVal = v; lowIdx = i; }
          if (v > highVal) { highVal = v; highIdx = i; }
        }
        if (pt.clipUsd !== null && pt.clipUsd < clipLow) {
          clipLow = pt.clipUsd;
          clipLowIdx = i;
        }
      }
      for (const candidate of [lowIdx, highIdx, clipLowIdx, Math.floor((start + end - 1) / 2)]) {
        if (candidate > 0 && candidate < n - 1 && !keep.has(candidate) && keep.size < limit) {
          keep.add(candidate);
        }
      }
    }
  }

  const sorted = [...keep].sort((a, b) => a - b);
  const out: ArbHistoryPoint[] = [];
  for (let pos = 0; pos < sorted.length; pos++) {
    const idx = sorted[pos]!;
    const prevIdx = pos === 0 ? -1 : sorted[pos - 1]!;
    let sawGap = false;
    if (pos > 0) {
      for (let j = prevIdx + 1; j <= idx; j++) {
        if (points[j]!.gapBefore) { sawGap = true; break; }
      }
    } else if (points[idx]!.gapBefore) {
      sawGap = true;
    }
    const copy: ArbHistoryPoint = { ...points[idx]! };
    if (sawGap) copy.gapBefore = true;
    else delete copy.gapBefore;
    out.push(copy);
  }
  return out;
}

function rangeOf(values: (number | null)[]): [number, number] | null {
  let min = Infinity, max = -Infinity;
  for (const v of values) {
    if (v === null || !Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min <= max ? [min, max] : null;
}

function deltaOf(values: (number | null)[]): number | null {
  let first: number | null = null;
  let last: number | null = null;
  for (const v of values) {
    if (v === null || !Number.isFinite(v)) continue;
    if (first === null) first = v;
    last = v;
  }
  return first !== null && last !== null ? Math.round((last - first) * 10) / 10 : null;
}

export function summarizeArbHistory(points: readonly ArbHistoryPoint[]): ArbHistorySummary {
  let readyPoints = 0;
  let blockedPoints = 0;
  let regimeTransitions = 0;
  let smoothedPoints = 0;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    if (pt.ready) readyPoints++;
    else blockedPoints++;
    if (pt.smoothed) smoothedPoints++;
    if (i > 0 && pt.regime !== points[i - 1]!.regime) regimeTransitions++;
  }
  const entryRich = points.map(p => p.entryBpsRich);
  const entryCheap = points.map(p => p.entryBpsCheap);
  const exitRich = points.map(p => p.exitBpsRich);
  const exitCheap = points.map(p => p.exitBpsCheap);
  const iocSlip = points.map(p => p.iocSlippageBps);
  const clipUsd = points.map(p => p.clipUsd);
  return {
    totalPoints: points.length,
    readyPoints,
    blockedPoints,
    regimeTransitions,
    smoothedPoints,
    entryRichRange: rangeOf(entryRich),
    entryCheapRange: rangeOf(entryCheap),
    exitRichRange: rangeOf(exitRich),
    exitCheapRange: rangeOf(exitCheap),
    iocSlippageRange: rangeOf(iocSlip),
    clipUsdRange: rangeOf(clipUsd),
    deltaEntryRich: deltaOf(entryRich),
    deltaEntryCheap: deltaOf(entryCheap),
    deltaIocSlippage: deltaOf(iocSlip),
    deltaClipUsd: deltaOf(clipUsd),
  };
}

export function replayArbHistory(input: ReplayArbHistoryInput): ReplayArbHistoryResult {
  const {
    pair: replayPair, samples, from, to, baselineWindowMs, autoWindowMs,
    minSamples, gapMs, gapBeforeMs, maxPoints, config, globalCosts,
    liveLimitsSlippageBps, livePerTradeUsd, fees, refEntryBps, closedPositions,
  } = input;
  const pairInfo = asPairInfo(replayPair);
  const bucket: SizeBucket = config.clipUsd <= 1_000 ? '1k' : '100k';
  const tracker = new BaselineTracker(pairInfo.kind, baselineWindowMs, minSamples, gapMs);
  const historyWindow: Sample[] = [];
  let historyHead = 0;

  const evalCap = Math.max(60, Math.min(maxPoints || 240, 280));
  const evalStepMs = Math.max(
    config.refreshSec * 1_000,
    Math.ceil(Math.max(1, to - from) / evalCap),
  );

  // 只保留当前配对的自适应已平仓遥测并按平仓时刻升序
  const pairClosed = closedPositions
    .filter(p => p.symbol === pairInfo.key && p.closedAt !== null)
    .sort((x, y) => (x.closedAt ?? x.updatedAt) - (y.closedAt ?? y.updatedAt));
  let closedStart = 0;
  let closedEnd = 0;

  let firstSampleAt: number | null = null;
  let firstInRangeAt: number | null = null;
  let sampleCount = 0;
  let prevInRangeSampleAt: number | null = null;
  let pendingGap = false;
  let lastEvalAt = -Infinity;
  let prevSnap: AdaptiveSnapshot | null = null;
  let prevRegime: Regime | null = null;
  const rawPoints: ArbHistoryPoint[] = [];

  const processSample = (sample: Sample, isLastInRange: boolean) => {
    const cutoff = sample.t - autoWindowMs;
    while (historyHead < historyWindow.length && historyWindow[historyHead]!.t < cutoff) historyHead++;
    if (historyHead > 2048 && historyHead * 2 > historyWindow.length) {
      historyWindow.splice(0, historyHead);
      historyHead = 0;
    }

    if (sample.t >= from) {
      if (firstInRangeAt === null) firstInRangeAt = sample.t;
      sampleCount++;
      if (prevInRangeSampleAt !== null && sample.t - prevInRangeSampleAt > gapBeforeMs) {
        pendingGap = true;
      }
      prevInRangeSampleAt = sample.t;

      const shouldEval =
        lastEvalAt === -Infinity
        || sample.t - lastEvalAt >= evalStepMs
        || prevRegime !== sample.regime
        || (isLastInRange && sample.t > lastEvalAt);

      if (shouldEval) {
        const past = gapMs > 0 ? spacedWindow(historyWindow, historyHead, gapMs) : historyWindow;
        const startIdx = gapMs > 0 ? 0 : historyHead;
        let { regimeStats, allStats } = targetRegimeStats(pairInfo.kind, past, refEntryBps, bucket, sample.regime, startIdx);
        if (bucket !== '1k' && allStats.costMedian === null) {
          ({ regimeStats, allStats } = targetRegimeStats(pairInfo.kind, past, refEntryBps, '1k', sample.regime, startIdx));
        }
        const telCutoff = sample.t - 86_400_000;
        while (closedEnd < pairClosed.length && (pairClosed[closedEnd]!.closedAt ?? pairClosed[closedEnd]!.updatedAt) <= sample.t) closedEnd++;
        while (closedStart < closedEnd && (pairClosed[closedStart]!.closedAt ?? pairClosed[closedStart]!.updatedAt) < telCutoff) closedStart++;
        const telemetry = summarizeSortedArbTelemetry(pairClosed, closedStart, closedEnd, sample.t);
        const snap = computeAdaptiveParams({
          config,
          pair: pairInfo,
          regime: sample.regime,
          stats: regimeStats,
          allStats,
          minSamples,
          fees,
          globalCosts,
          liveLimitsSlippageBps,
          livePerTradeUsd,
          funding: {
            aHourly: sample.aFunding ?? pairInfo.a.market.fundingHourly,
            bHourly: sample.bFunding ?? pairInfo.b.market.fundingHourly,
          },
          latestSample: sample,
          telemetry,
          previous: prevSnap,
          now: sample.t,
        });
        const smoothed = Boolean(
          prevSnap?.ready
          && snap.breakdown !== null
          && (config.profile === 'l2_band'
            ? (prevSnap.breakdown?.profile ?? 'standard') === 'l2_band'
            : prevSnap.regime === sample.regime && prevSnap.fallback === snap.fallback),
        );
        const baseline = config.profile === 'l2_band'
          ? tracker.valueForL2(sample.t)
          : tracker.value(sample.regime, sample.t);
        const spread = spreadOf(sample, bucket);
        rawPoints.push(adaptivePointFromSnapshot({
          snap,
          medianBps: baseline?.median ?? null,
          richDeviation: baseline && spread ? Math.round((spread.sellA - baseline.median) * 100) / 100 : null,
          cheapDeviation: baseline && spread ? Math.round((baseline.median - spread.buyA) * 100) / 100 : null,
          smoothed,
          gapBefore: pendingGap && rawPoints.length > 0,
        }));
        pendingGap = false;
        lastEvalAt = sample.t;
        prevSnap = snap;
        prevRegime = sample.regime;
      }
    }

    tracker.push(sample);
    historyWindow.push(sample);
  };

  let prevBuffered: Sample | null = null;
  for (const next of samples) {
    if (next.t > to) break;
    if (firstSampleAt === null) firstSampleAt = next.t;
    if (prevBuffered !== null) processSample(prevBuffered, false);
    prevBuffered = next;
  }
  if (prevBuffered !== null) processSample(prevBuffered, true);

  const summary = summarizeArbHistory(rawPoints);
  const points = capArbHistory(rawPoints, maxPoints);
  return { points, summary, sampleCount, firstSampleAt, firstInRangeAt, evalStepMs };
}

export { LIVE_BASELINE_GAP_MS };
