// 自适应套利演化可视化（#/varlighter/arb）的无 DOM 纯计算与格式化函数：
// - HUD 状态解析（严格单一源：hover 锁定唯一历史点，live 仅展示完整当前快照，绝不跨时刻混拼）
// - 三轨示波器坐标域、断点插空、时段背景条带
// - 220° 发光弧形仪表几何、公式拆解能量条、行内迷你火花线几何
import { formatAdaptiveReasons, type AdaptiveBreakdown, type AdaptiveSnapshot } from '../../../src/varlighter/arb-adaptive.ts';
import type { Regime } from '../../../src/varlighter/model.ts';
import type { ArbHistoryPoint, ArbSparkPoint } from '../../../src/varlighter/views.ts';
import { niceAxis } from '../svg-plot-geometry.ts';

export interface ArbPlotRow {
  time: number;
  entryBpsRich: number | null;
  entryBpsCheap: number | null;
  exitBpsRich: number | null;
  exitBpsCheap: number | null;
  stopBps: number | null;
  costFloorBps: number | null;
  statTargetBps: number | null;
  telemetryAdjBps: number | null;
  effSlippageBps: number | null;
  bookCostBps: number | null;
  impact1kBps: number | null;
  fundingTiltRichBps: number | null;
  fundingTiltCheapBps: number | null;
  iocSlippageBps: number | null;
  clipUsd: number | null;
  richDeviation: number | null;
  cheapDeviation: number | null;
}

export interface ArbHudState {
  mode: 'live' | 'hover';
  at: number | null;
  regime: Regime | null;
  ready: boolean;
  fallback: boolean;
  samples: number;
  blockedReason: string | null;
  smoothed: boolean;
  entryBpsRich: number | null;
  entryBpsCheap: number | null;
  exitBpsRich: number | null;
  exitBpsCheap: number | null;
  stopBps: number | null;
  maxHoldMinutesRich: number | null;
  maxHoldMinutesCheap: number | null;
  iocSlippageBps: number | null;
  clipUsd: number | null;
  breakdown: AdaptiveBreakdown | null;
  reasons: readonly string[];
}

const NULL_ROW: Omit<ArbPlotRow, 'time'> = {
  entryBpsRich: null,
  entryBpsCheap: null,
  exitBpsRich: null,
  exitBpsCheap: null,
  stopBps: null,
  costFloorBps: null,
  statTargetBps: null,
  telemetryAdjBps: null,
  effSlippageBps: null,
  bookCostBps: null,
  impact1kBps: null,
  fundingTiltRichBps: null,
  fundingTiltCheapBps: null,
  iocSlippageBps: null,
  clipUsd: null,
  richDeviation: null,
  cheapDeviation: null,
};

export function pointToPlotRow(pt: ArbHistoryPoint): ArbPlotRow {
  return {
    time: pt.t,
    entryBpsRich: pt.entryBpsRich,
    entryBpsCheap: pt.entryBpsCheap,
    exitBpsRich: pt.exitBpsRich,
    exitBpsCheap: pt.exitBpsCheap,
    stopBps: pt.stopBps,
    costFloorBps: pt.costFloorBps,
    statTargetBps: pt.statTargetBps,
    telemetryAdjBps: pt.telemetryAdjBps,
    effSlippageBps: pt.effSlippageBps,
    bookCostBps: pt.bookCostBps,
    impact1kBps: pt.impact1kBps,
    fundingTiltRichBps: pt.fundingTiltRichBps,
    fundingTiltCheapBps: pt.fundingTiltCheapBps,
    iocSlippageBps: pt.iocSlippageBps,
    clipUsd: pt.clipUsd,
    richDeviation: pt.richDeviation,
    cheapDeviation: pt.cheapDeviation,
  };
}

/**
 * 构建供 SvgPlot 绘制的 `rows` 与供十字准星检索的 `hoverRows`：
 * 在 `gapBefore === true` 之前插入全 null 分隔点以折断缺口连线，但 `hoverRows` 不包含分隔点。
 */
export function buildArbPlotSeries(points: readonly ArbHistoryPoint[]): {
  rows: ArbPlotRow[];
  hoverRows: ArbPlotRow[];
  pointByTime: Map<number, ArbHistoryPoint>;
} {
  const rows: ArbPlotRow[] = [];
  const hoverRows: ArbPlotRow[] = [];
  const pointByTime = new Map<number, ArbHistoryPoint>();
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    if (i > 0 && pt.gapBefore) {
      rows.push({ time: Math.floor((points[i - 1]!.t + pt.t) / 2), ...NULL_ROW });
    }
    const row = pointToPlotRow(pt);
    rows.push(row);
    hoverRows.push(row);
    pointByTime.set(pt.t, pt);
  }
  return { rows, hoverRows, pointByTime };
}

function nearestPointIndex(points: readonly ArbHistoryPoint[], target: number): number {
  if (!points.length || !Number.isFinite(target)) return -1;
  let low = 0, high = points.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (points[mid]!.t < target) low = mid + 1;
    else high = mid;
  }
  if (!low) return 0;
  if (low === points.length) return points.length - 1;
  return target - points[low - 1]!.t <= points[low]!.t - target ? low - 1 : low;
}

/**
 * 解析顶部 HUD 仪表显示状态（P1 修复）：
 * - hover 时严格命中唯一历史点并原样呈现其数值与拆解；
 * - live 时严格读取 `current`，当 `current.breakdown === null` 时所有计算数值置 null，绝不拼接旧历史点数值或跨点拆解。
 */
export function resolveArbHudState(
  current: AdaptiveSnapshot | null,
  points: readonly ArbHistoryPoint[],
  hoverTime: number | null,
): ArbHudState {
  if (hoverTime !== null && Number.isFinite(hoverTime) && points.length > 0) {
    const idx = nearestPointIndex(points, hoverTime);
    if (idx < 0) return resolveArbHudState(current, points, null);
    const pt = points[idx]!;
    const valid = pt.costFloorBps !== null;
    const round1 = (v: number) => Math.round(v * 10) / 10;
    const breakdown: AdaptiveBreakdown | null = valid
      ? {
          costFloorBps: pt.costFloorBps!,
          bookCostBps: pt.bookCostBps ?? 0,
          feeRoundTripBps: pt.feeRoundTripBps ?? 0,
          statTargetBps: pt.statTargetBps ?? 0,
          telemetryAdjBps: pt.telemetryAdjBps ?? 0,
          effSlippageBps: pt.effSlippageBps ?? 0,
          hourlyCarryRichBps: pt.hourlyCarryRichBps ?? 0,
          fundingTiltRichBps: pt.fundingTiltRichBps ?? 0,
          fundingTiltCheapBps: pt.fundingTiltCheapBps ?? 0,
          impact1kBps: pt.impact1kBps,
          ...(pt.minNetBps !== undefined ? { minNetBps: pt.minNetBps } : {}),
          ...(pt.devBlendBps !== undefined ? { devBlendBps: pt.devBlendBps } : {}),
          ...(pt.sigmaBps !== undefined ? { sigmaBps: pt.sigmaBps } : {}),
          ...(pt.halfLifeMin !== undefined ? { halfLifeMin: pt.halfLifeMin } : {}),
          ...(pt.fastReversion !== undefined ? { fastReversion: pt.fastReversion } : {}),
          ...(pt.singleLegPenaltyBps !== undefined ? { singleLegPenaltyBps: pt.singleLegPenaltyBps } : {}),
          ...(pt.slipPenaltyBps !== undefined ? { slipPenaltyBps: pt.slipPenaltyBps } : {}),
          ...(pt.fillRatePct !== undefined ? { fillRatePct: pt.fillRatePct } : {}),
          ...(pt.profile !== undefined ? { profile: pt.profile } : {}),
          ...(pt.inventoryMode !== undefined ? { inventoryMode: pt.inventoryMode } : {}),
          ...(pt.openMode !== undefined ? { openMode: pt.openMode } : {}),
          ...(pt.l2HedgeMode !== undefined ? { l2HedgeMode: pt.l2HedgeMode } : {}),
          ...(pt.l2BandRichBps !== undefined ? { l2BandRichBps: pt.l2BandRichBps } : {}),
          ...(pt.l2BandCheapBps !== undefined ? { l2BandCheapBps: pt.l2BandCheapBps } : {}),
          ...(pt.l2ManualBand !== undefined ? { l2ManualBand: pt.l2ManualBand } : {}),
          ...(pt.l2FlipBlocked !== undefined ? { l2FlipBlocked: pt.l2FlipBlocked } : {}),
        }
      : null;
    const reasons = breakdown
      ? formatAdaptiveReasons({
          costFloorBps: breakdown.costFloorBps,
          halfBookBps: round1(breakdown.bookCostBps / 2),
          feeRoundTripBps: breakdown.feeRoundTripBps,
          slip4xBps: round1(4 * breakdown.effSlippageBps),
          minNetBps: breakdown.minNetBps ?? Math.max(
            0,
            breakdown.profile === 'l2_band'
              ? round1(breakdown.costFloorBps - round1(breakdown.feeRoundTripBps / 2))
              : round1(breakdown.costFloorBps - round1(breakdown.bookCostBps / 2) - round1(breakdown.feeRoundTripBps) - round1(4 * breakdown.effSlippageBps)),
          ),
          statTargetBps: breakdown.statTargetBps,
          devBlendBps: breakdown.devBlendBps,
          sigmaBps: breakdown.sigmaBps,
          halfLifeMin: breakdown.halfLifeMin,
          fastReversion: breakdown.fastReversion,
          samples: pt.samples,
          hourlyCarryRichBps: breakdown.hourlyCarryRichBps,
          fundingTiltRichBps: breakdown.fundingTiltRichBps,
          fundingTiltCheapBps: breakdown.fundingTiltCheapBps,
          telemetryAdjBps: breakdown.telemetryAdjBps,
          singleLegPenaltyBps: breakdown.singleLegPenaltyBps,
          slipPenaltyBps: breakdown.slipPenaltyBps,
          impact1kBps: breakdown.impact1kBps,
          clipUsd: valid ? pt.clipUsd : null,
          fillRatePct: breakdown.fillRatePct,
          iocSlippageBps: valid ? pt.iocSlippageBps : null,
          smoothed: Boolean(pt.smoothed),
          profile: breakdown.profile,
          inventoryMode: breakdown.inventoryMode,
          openMode: breakdown.openMode,
          l2HedgeMode: breakdown.l2HedgeMode,
          l2BandRichBps: breakdown.l2BandRichBps,
          l2BandCheapBps: breakdown.l2BandCheapBps,
          l2ManualBand: breakdown.l2ManualBand,
          l2FlipBlocked: breakdown.l2FlipBlocked,
        })
      : [];
    return {
      mode: 'hover',
      at: pt.t,
      regime: pt.regime,
      ready: pt.ready,
      fallback: pt.fallback,
      samples: pt.samples,
      blockedReason: pt.blockedReason,
      smoothed: Boolean(pt.smoothed),
      entryBpsRich: valid ? pt.entryBpsRich : null,
      entryBpsCheap: valid ? pt.entryBpsCheap : null,
      exitBpsRich: valid ? pt.exitBpsRich : null,
      exitBpsCheap: valid ? pt.exitBpsCheap : null,
      stopBps: valid ? pt.stopBps : null,
      maxHoldMinutesRich: valid ? pt.maxHoldMinutesRich : null,
      maxHoldMinutesCheap: valid ? pt.maxHoldMinutesCheap : null,
      iocSlippageBps: valid ? pt.iocSlippageBps : null,
      clipUsd: valid ? pt.clipUsd : null,
      breakdown,
      reasons,
    };
  }

  if (!current) {
    return {
      mode: 'live',
      at: null,
      regime: null,
      ready: false,
      fallback: false,
      samples: 0,
      blockedReason: null,
      smoothed: false,
      entryBpsRich: null,
      entryBpsCheap: null,
      exitBpsRich: null,
      exitBpsCheap: null,
      stopBps: null,
      maxHoldMinutesRich: null,
      maxHoldMinutesCheap: null,
      iocSlippageBps: null,
      clipUsd: null,
      breakdown: null,
      reasons: [],
    };
  }

  const valid = current.breakdown !== null;
  const reasons = Array.isArray(current.reasons) ? current.reasons : [];
  return {
    mode: 'live',
    at: current.at,
    regime: current.regime,
    ready: current.ready,
    fallback: current.fallback,
    samples: current.samples,
    blockedReason: current.blockedReason,
    smoothed: reasons.some(r => r.includes('EMA')),
    entryBpsRich: valid ? current.entryBpsRich : null,
    entryBpsCheap: valid ? current.entryBpsCheap : null,
    exitBpsRich: valid ? current.exitBpsRich : null,
    exitBpsCheap: valid ? current.exitBpsCheap : null,
    stopBps: valid ? current.stopBps : null,
    maxHoldMinutesRich: valid ? current.maxHoldMinutesRich : null,
    maxHoldMinutesCheap: valid ? current.maxHoldMinutesCheap : null,
    iocSlippageBps: valid ? current.iocSlippageBps : null,
    clipUsd: valid ? current.clipUsd : null,
    breakdown: current.breakdown,
    reasons,
  };
}

/** 根据非 null 数值生成美观刻度，处理全空、零幅度或须包含零点的场景。 */
export function arbAxisBounds(
  values: readonly (number | null | undefined)[],
  options: { minSpan?: number; includeZero?: boolean; floor?: number; count?: number; fallback?: [number, number] } = {},
): { domain: [number, number]; ticks: number[] } | null {
  let low = Infinity;
  let high = -Infinity;
  let hasFinite = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (v < low) low = v;
      if (v > high) high = v;
      hasFinite = true;
    }
  }
  if (!hasFinite) {
    if (!options.fallback) return null;
    return niceAxis(options.fallback[0], options.fallback[1], options.count ?? 5);
  }
  if (options.includeZero) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  const minSpan = options.minSpan ?? 4;
  const span = high - low;
  if (span < minSpan) {
    const pad = (minSpan - span) / 2;
    low -= pad;
    high += pad;
  } else {
    const pad = span * 0.08;
    low -= pad;
    high += pad;
  }
  if (options.floor !== undefined && low < options.floor) low = options.floor;
  return niceAxis(low, high, options.count ?? 5);
}

export interface ArbRegimeBand {
  from: number;
  to: number;
  regime: Regime;
  index: number;
}

export interface ArbBlockedBand {
  from: number;
  to: number;
}

/** 合并相邻同一时段的背景条带与受阻区间，供 SvgPlot underlay 无缝平铺渲染。 */
export function arbRegimeBands(
  points: readonly ArbHistoryPoint[],
  xDomain: readonly [number, number],
): { regimes: ArbRegimeBand[]; blocked: ArbBlockedBand[] } {
  const [domStart, domEnd] = xDomain;
  if (!points.length || !(domEnd > domStart)) return { regimes: [], blocked: [] };

  const regimes: ArbRegimeBand[] = [];
  const blocked: ArbBlockedBand[] = [];
  const edges = (idx: number): [number, number] => {
    const prevMid = idx === 0 ? domStart : (points[idx - 1]!.t + points[idx]!.t) / 2;
    const nextMid = idx === points.length - 1 ? domEnd : (points[idx]!.t + points[idx + 1]!.t) / 2;
    return [Math.max(domStart, prevMid), Math.min(domEnd, nextMid)];
  };

  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const [from, to] = edges(i);
    if (!(to > from)) continue;

    const lastReg = regimes.at(-1);
    if (lastReg && lastReg.regime === pt.regime && Math.abs(lastReg.to - from) < 1) {
      lastReg.to = to;
    } else {
      regimes.push({ from, to, regime: pt.regime, index: regimes.length });
    }

    if (!pt.ready) {
      const lastBlk = blocked.at(-1);
      if (lastBlk && Math.abs(lastBlk.to - from) < 1) {
        lastBlk.to = to;
      } else {
        blocked.push({ from, to });
      }
    }
  }
  return { regimes, blocked };
}

export interface ArbFormulaSegments {
  halfBookBps: number;
  feeRtBps: number;
  slip4xBps: number;
  minNetBps: number;
  costFloorBps: number;
  statTargetBps: number;
  telemetryAdjBps: number;
  effectiveTargetBps: number;
  dominantSource: 'cost' | 'stat' | 'none';
  floorShares: { halfBook: number; feeRt: number; slip4x: number; minNet: number };
  floorRatio: number;
  statRatio: number;
  telemetryRatio: number;
  tiltRichRatio: number;
  tiltCheapRatio: number;
}

/** 计算公式能量拆解条中各项相对比例（[0, 1] 规范化，供纯 SVG 绘制）。 */
export function arbFormulaSegments(
  breakdown: AdaptiveBreakdown | null,
  maxFundingTiltBps = 2.5,
): ArbFormulaSegments {
  if (!breakdown) {
    return {
      halfBookBps: 0,
      feeRtBps: 0,
      slip4xBps: 0,
      minNetBps: 0,
      costFloorBps: 0,
      statTargetBps: 0,
      telemetryAdjBps: 0,
      effectiveTargetBps: 0,
      dominantSource: 'none',
      floorShares: { halfBook: 0, feeRt: 0, slip4x: 0, minNet: 0 },
      floorRatio: 0,
      statRatio: 0,
      telemetryRatio: 0,
      tiltRichRatio: 0,
      tiltCheapRatio: 0,
    };
  }
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const l2Band = breakdown.profile === 'l2_band';
  const halfBookBps = l2Band ? 0 : Math.max(0, round1(breakdown.bookCostBps / 2));
  const feeRtBps = l2Band
    ? Math.max(0, round1(breakdown.minNetBps !== undefined ? breakdown.costFloorBps - breakdown.minNetBps : breakdown.feeRoundTripBps / 2))
    : Math.max(0, round1(breakdown.feeRoundTripBps));
  const slip4xBps = l2Band ? 0 : Math.max(0, round1(4 * breakdown.effSlippageBps));
  const minNetBps = breakdown.minNetBps !== undefined
    ? Math.max(0, round1(breakdown.minNetBps))
    : Math.max(0, round1(breakdown.costFloorBps - (halfBookBps + feeRtBps + slip4xBps)));
  const floorSum = Math.max(1e-6, halfBookBps + feeRtBps + slip4xBps + minNetBps);
  const baseTarget = Math.max(breakdown.costFloorBps, breakdown.statTargetBps);
  const effectiveTargetBps = round1(baseTarget + Math.max(0, breakdown.telemetryAdjBps));
  const refMax = Math.max(1e-6, effectiveTargetBps);
  const tiltCap = Math.max(0.5, maxFundingTiltBps, Math.abs(breakdown.fundingTiltRichBps), Math.abs(breakdown.fundingTiltCheapBps));
  const clampUnit = (v: number) => Math.min(1, Math.max(-1, v));

  return {
    halfBookBps,
    feeRtBps,
    slip4xBps,
    minNetBps,
    costFloorBps: breakdown.costFloorBps,
    statTargetBps: breakdown.statTargetBps,
    telemetryAdjBps: breakdown.telemetryAdjBps,
    effectiveTargetBps,
    dominantSource: breakdown.costFloorBps >= breakdown.statTargetBps ? 'cost' : 'stat',
    floorShares: {
      halfBook: halfBookBps / floorSum,
      feeRt: feeRtBps / floorSum,
      slip4x: slip4xBps / floorSum,
      minNet: minNetBps / floorSum,
    },
    floorRatio: Math.min(1, Math.max(0, breakdown.costFloorBps / refMax)),
    statRatio: Math.min(1, Math.max(0, breakdown.statTargetBps / refMax)),
    telemetryRatio: Math.min(1, Math.max(0, breakdown.telemetryAdjBps / refMax)),
    tiltRichRatio: clampUnit(breakdown.fundingTiltRichBps / tiltCap),
    tiltCheapRatio: clampUnit(breakdown.fundingTiltCheapBps / tiltCap),
  };
}

function polarToCartesian(cx: number, cy: number, r: number, deg: number): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcSegment(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  if (Math.abs(endDeg - startDeg) < 0.1) return '';
  const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  const sweep = endDeg >= startDeg ? 1 : 0;
  const start = polarToCartesian(cx, cy, r, startDeg);
  const end = polarToCartesian(cx, cy, r, endDeg);
  return `M${start.x.toFixed(2)},${start.y.toFixed(2)} A${r},${r} 0 ${large} ${sweep} ${end.x.toFixed(2)},${end.y.toFixed(2)}`;
}

export interface ArbGaugeGeometry {
  trackPath: string;
  valuePath: string;
  ratio: number;
  needle: { x: number; y: number } | null;
  pivotMark: { x: number; y: number } | null;
}

/** 计算 HUD 220° 发光弧形仪表几何（SVG viewBox `0 0 124 74`，圆心 `(62, 54)` 半径 `44`；支持从 `0` 值起跳的双向模式）。 */
export function arbGaugeArc(
  value: number | null,
  min: number,
  max: number,
  options: { startDeg?: number; sweepDeg?: number; cx?: number; cy?: number; r?: number; bipolar?: boolean; pivot?: number } = {},
): ArbGaugeGeometry {
  const startDeg = options.startDeg ?? -200;
  const sweepDeg = options.sweepDeg ?? 220;
  const cx = options.cx ?? 62;
  const cy = options.cy ?? 54;
  const r = options.r ?? 44;
  const trackPath = arcSegment(cx, cy, r, startDeg, startDeg + sweepDeg);
  if (value === null || !Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) {
    return { trackPath, valuePath: '', ratio: 0, needle: null, pivotMark: null };
  }
  const span = max - min;
  const clampRatio = (v: number) => (span > 0 ? Math.min(1, Math.max(0, (v - min) / span)) : (v >= max ? 1 : 0));
  const ratio = clampRatio(value);
  if (options.bipolar) {
    const pivot = options.pivot ?? 0;
    const pivotRatio = clampRatio(pivot);
    const pivotDeg = startDeg + sweepDeg * pivotRatio;
    const valDeg = startDeg + sweepDeg * ratio;
    const deltaDeg = valDeg - pivotDeg;
    const adjustedEnd = Math.abs(deltaDeg) < 2 ? pivotDeg + (deltaDeg >= 0 ? 2 : -2) : valDeg;
    return {
      trackPath,
      valuePath: arcSegment(cx, cy, r, pivotDeg, adjustedEnd),
      ratio,
      needle: polarToCartesian(cx, cy, r, valDeg),
      pivotMark: polarToCartesian(cx, cy, r, pivotDeg),
    };
  }
  const endDeg = startDeg + sweepDeg * Math.max(0.015, ratio);
  return {
    trackPath,
    valuePath: arcSegment(cx, cy, r, startDeg, endDeg),
    ratio,
    needle: polarToCartesian(cx, cy, r, startDeg + sweepDeg * ratio),
    pivotMark: null,
  };
}

export interface ArbMiniSparkGeometry {
  richPath: string;
  cheapPath: string;
  min: number;
  max: number;
  deltaRich: number | null;
  deltaCheap: number | null;
}

/** 计算候选行内迷你入场阈值变化曲线（`polyline` 点串）。 */
export function arbMiniSparkGeometry(
  spark: readonly ArbSparkPoint[] | undefined,
  width = 88,
  height = 22,
): ArbMiniSparkGeometry | null {
  if (!spark || spark.length < 2) return null;
  const validRich: number[] = [];
  const validCheap: number[] = [];
  let min = Infinity;
  let max = -Infinity;
  let validCount = 0;
  for (const pt of spark) {
    if (pt.entryBpsRich !== null && Number.isFinite(pt.entryBpsRich)) {
      validRich.push(pt.entryBpsRich);
      if (pt.entryBpsRich < min) min = pt.entryBpsRich;
      if (pt.entryBpsRich > max) max = pt.entryBpsRich;
      validCount++;
    }
    if (pt.entryBpsCheap !== null && Number.isFinite(pt.entryBpsCheap)) {
      validCheap.push(pt.entryBpsCheap);
      if (pt.entryBpsCheap < min) min = pt.entryBpsCheap;
      if (pt.entryBpsCheap > max) max = pt.entryBpsCheap;
      validCount++;
    }
  }
  if (validCount < 2) return null;
  const padY = 2.5;
  const innerH = Math.max(2, height - padY * 2);
  const innerW = Math.max(2, width - 2);
  const span = Math.max(1, max - min);
  const yOf = (val: number) => (padY + (1 - (val - min) / span) * innerH).toFixed(1);
  const xOf = (idx: number) => (1 + (idx / Math.max(1, spark.length - 1)) * innerW).toFixed(1);

  const richPts: string[] = [];
  const cheapPts: string[] = [];
  for (let i = 0; i < spark.length; i++) {
    const pt = spark[i]!;
    if (pt.entryBpsRich !== null && Number.isFinite(pt.entryBpsRich)) {
      richPts.push(`${xOf(i)},${yOf(pt.entryBpsRich)}`);
    }
    if (pt.entryBpsCheap !== null && Number.isFinite(pt.entryBpsCheap)) {
      cheapPts.push(`${xOf(i)},${yOf(pt.entryBpsCheap)}`);
    }
  }
  if (richPts.length < 2 && cheapPts.length < 2) return null;
  return {
    richPath: richPts.join(' '),
    cheapPath: cheapPts.join(' '),
    min,
    max,
    deltaRich: validRich.length >= 2 ? Math.round((validRich.at(-1)! - validRich[0]!) * 10) / 10 : null,
    deltaCheap: validCheap.length >= 2 ? Math.round((validCheap.at(-1)! - validCheap[0]!) * 10) / 10 : null,
  };
}
