import test from 'node:test';
import assert from 'node:assert/strict';
import {
  arbAxisBounds, arbFormulaSegments, arbGaugeArc, arbMiniSparkGeometry, arbRegimeBands,
  buildArbPlotSeries, resolveArbHudState,
} from '../src/varlighter/varlighter-arb-viz.ts';

function sampleHistoryPoint(t, overrides = {}) {
  return {
    t,
    regime: 'rth',
    ready: true,
    fallback: false,
    samples: 120,
    blockedReason: null,
    entryBpsRich: 18.5,
    entryBpsCheap: 21.0,
    exitBpsRich: -2.0,
    exitBpsCheap: -1.5,
    stopBps: 56,
    maxHoldMinutesRich: 240,
    maxHoldMinutesCheap: 180,
    iocSlippageBps: 14.0,
    clipUsd: 500,
    costFloorBps: 8.5,
    bookCostBps: 2.0,
    feeRoundTripBps: 1.5,
    statTargetBps: 18.5,
    telemetryAdjBps: 1.0,
    effSlippageBps: 1.0,
    hourlyCarryRichBps: 0.4,
    fundingTiltRichBps: -0.8,
    fundingTiltCheapBps: 0.8,
    impact1kBps: 1.2,
    medianBps: 2.0,
    richDeviation: 6.4,
    cheapDeviation: 4.1,
    ...overrides,
  };
}

test('resolveArbHudState P1 integrity: hover single-point snap and never stitching expired/blocked values', () => {
  const t1 = Date.UTC(2026, 10, 30, 14, 0);
  const t2 = t1 + 300_000;
  const t3 = t2 + 300_000;
  const pts = [
    sampleHistoryPoint(t1, { entryBpsRich: 15.0, entryBpsCheap: 19.0, costFloorBps: 8.0, smoothed: false }),
    sampleHistoryPoint(t2, { entryBpsRich: 22.0, entryBpsCheap: 17.5, costFloorBps: 9.2, telemetryAdjBps: 3.0, smoothed: true, regime: 'ext' }),
    sampleHistoryPoint(t3, {
      ready: false,
      blockedReason: 'growthMode 拦截',
      entryBpsRich: null,
      entryBpsCheap: null,
      exitBpsRich: null,
      exitBpsCheap: null,
      stopBps: null,
      maxHoldMinutesRich: null,
      maxHoldMinutesCheap: null,
      iocSlippageBps: null,
      clipUsd: null,
      costFloorBps: null,
      bookCostBps: null,
      feeRoundTripBps: null,
      statTargetBps: null,
      telemetryAdjBps: null,
      effSlippageBps: null,
      hourlyCarryRichBps: null,
      fundingTiltRichBps: null,
      fundingTiltCheapBps: null,
      impact1kBps: null,
    }),
  ];

  // Blocked live snapshot with breakdown === null MUST blank all computed params instead of showing stale/placeholder numbers
  const blockedCurrent = {
    ready: false,
    blockedReason: '近期样本不足（5 / 60）',
    at: t3 + 60_000,
    regime: 'rth',
    fallback: false,
    samples: 5,
    entryBpsRich: 80,
    entryBpsCheap: 80,
    exitBpsRich: 0,
    exitBpsCheap: 0,
    stopBps: 60,
    maxHoldMinutesRich: 360,
    maxHoldMinutesCheap: 360,
    iocSlippageBps: 10,
    clipUsd: 500,
    breakdown: null,
    reasons: ['近期样本不足（5 / 60）'],
  };
  const liveBlocked = resolveArbHudState(blockedCurrent, pts, null);
  assert.equal(liveBlocked.mode, 'live');
  assert.equal(liveBlocked.ready, false);
  assert.equal(liveBlocked.entryBpsRich, null);
  assert.equal(liveBlocked.clipUsd, null);
  assert.equal(liveBlocked.breakdown, null);
  assert.equal(liveBlocked.at, blockedCurrent.at);

  // When breakdown !== null and ready === false (e.g. clipUsd < minFloor), real calculated numbers remain intact
  const realBlocked = {
    ...blockedCurrent,
    ready: false,
    blockedReason: '自适应切片 12 USD 低于两腿最小下单额 15 USD',
    entryBpsRich: 16.2,
    clipUsd: 12,
    breakdown: {
      costFloorBps: 9.0, bookCostBps: 2.0, feeRoundTripBps: 1.0, statTargetBps: 16.2,
      telemetryAdjBps: 0, effSlippageBps: 1.0, hourlyCarryRichBps: 0, fundingTiltRichBps: 0, fundingTiltCheapBps: 0, impact1kBps: 5.5,
    },
    reasons: ['已应用 EMA 平滑滞后防抖动'],
  };
  const liveWithBd = resolveArbHudState(realBlocked, pts, null);
  assert.equal(liveWithBd.ready, false);
  assert.equal(liveWithBd.entryBpsRich, 16.2);
  assert.equal(liveWithBd.clipUsd, 12);
  assert.equal(liveWithBd.smoothed, true);

  // Hover snaps cleanly to nearest single point without cross-point mixing
  const hovered = resolveArbHudState(blockedCurrent, pts, t2 + 30_000);
  assert.equal(hovered.mode, 'hover');
  assert.equal(hovered.at, t2);
  assert.equal(hovered.regime, 'ext');
  assert.equal(hovered.entryBpsRich, 22.0);
  assert.equal(hovered.breakdown?.telemetryAdjBps, 3.0);
  assert.equal(hovered.smoothed, true);

  // Hover onto blocked historical point with null breakdown keeps null values and emits empty reasons
  const hoverBlocked = resolveArbHudState(realBlocked, pts, t3);
  assert.equal(hoverBlocked.mode, 'hover');
  assert.equal(hoverBlocked.at, t3);
  assert.equal(hoverBlocked.entryBpsRich, null);
  assert.equal(hoverBlocked.breakdown, null);
  assert.deepEqual(hoverBlocked.reasons, []);

  // Null current + empty points
  const emptyHud = resolveArbHudState(null, [], null);
  assert.equal(emptyHud.at, null);
  assert.equal(emptyHud.entryBpsRich, null);
});

test('buildArbPlotSeries gap breaks, arbRegimeBands, arbAxisBounds, formula, gauge and mini spark geometry', () => {
  const t0 = Date.UTC(2026, 10, 30, 12, 0);
  const pts = [
    sampleHistoryPoint(t0, { regime: 'rth', ready: true }),
    sampleHistoryPoint(t0 + 300_000, { regime: 'rth', ready: false, gapBefore: true }),
    sampleHistoryPoint(t0 + 600_000, { regime: 'ext', ready: false }),
    sampleHistoryPoint(t0 + 900_000, { regime: 'ext', ready: true }),
  ];

  const series = buildArbPlotSeries(pts);
  assert.equal(series.hoverRows.length, 4, 'hoverRows 不含合成断点行');
  assert.equal(series.rows.length, 5, 'rows 在 gapBefore 前插入全 null 断线分隔行');
  assert.equal(series.rows[1].entryBpsRich, null);
  assert.equal(series.rows[2].time, t0 + 300_000);

  const bands = arbRegimeBands(pts, [t0, t0 + 900_000]);
  assert.equal(bands.regimes.length, 2);
  assert.equal(bands.regimes[0].regime, 'rth');
  assert.equal(bands.regimes[1].regime, 'ext');
  assert.equal(bands.blocked.length, 1);
  assert.equal(bands.blocked[0].from, t0 + 150_000);
  assert.equal(bands.blocked[0].to, t0 + 750_000);

  // Axis bounds edge cases
  assert.equal(arbAxisBounds([null, undefined, NaN]), null);
  const flatAxis = arbAxisBounds([12, 12], { minSpan: 10, floor: 0 });
  assert.ok(flatAxis && flatAxis.domain[1] - flatAxis.domain[0] >= 10 && flatAxis.domain[0] >= 0);

  // Formula breakdown fractions
  const seg = arbFormulaSegments({
    costFloorBps: 10,
    bookCostBps: 2,
    feeRoundTripBps: 2,
    statTargetBps: 18,
    telemetryAdjBps: 2,
    effSlippageBps: 1.5,
    hourlyCarryRichBps: 1.2,
    fundingTiltRichBps: -2.0,
    fundingTiltCheapBps: 2.0,
    impact1kBps: 3.1,
  }, 2.5);
  assert.equal(seg.dominantSource, 'stat');
  assert.equal(seg.halfBookBps, 1);
  assert.equal(seg.slip4xBps, 6);
  assert.equal(seg.minNetBps, 1);
  const sumShares = seg.floorShares.halfBook + seg.floorShares.feeRt + seg.floorShares.slip4x + seg.floorShares.minNet;
  assert.ok(Math.abs(sumShares - 1) < 1e-6);
  assert.ok(seg.tiltRichRatio < 0 && seg.tiltCheapRatio > 0);
  assert.equal(arbFormulaSegments(null).dominantSource, 'none');

  // Gauge arc geometry and clamping (including negative same-sign range & zero-pivot bipolar)
  const g0 = arbGaugeArc(100, 0, 50);
  assert.equal(g0.ratio, 1);
  assert.ok(g0.trackPath.startsWith('M') && g0.valuePath.startsWith('M') && g0.needle !== null);
  const gNeg = arbGaugeArc(-10, -20, -2);
  assert.ok(gNeg.ratio > 0.5 && gNeg.ratio < 0.6 && gNeg.valuePath.startsWith('M'));
  const gBipolar = arbGaugeArc(-3, -6, 2, { bipolar: true, pivot: 0 });
  assert.ok(gBipolar.trackPath.startsWith('M') && gBipolar.valuePath.startsWith('M') && gBipolar.pivotMark !== null && gBipolar.needle !== null);
  const gNull = arbGaugeArc(null, 0, 50);
  assert.equal(gNull.valuePath, '');
  assert.equal(gNull.needle, null);

  // Single-point regime band & single-valid-point mini spark edge cases
  const singleBand = arbRegimeBands([pts[0]], [t0 - 60_000, t0 + 60_000]);
  assert.equal(singleBand.regimes.length, 1);
  assert.equal(singleBand.regimes[0].from, t0 - 60_000);
  assert.equal(singleBand.regimes[0].to, t0 + 60_000);

  // Mini spark geometry
  assert.equal(arbMiniSparkGeometry(undefined), null);
  assert.equal(arbMiniSparkGeometry([{ t: t0, ready: true, regime: 'rth', entryBpsRich: 10, entryBpsCheap: 12, exitBpsRich: 0, exitBpsCheap: 0, iocSlippageBps: 10, clipUsd: 500 }]), null);
  assert.equal(arbMiniSparkGeometry([
    { t: t0, ready: false, regime: 'rth', entryBpsRich: null, entryBpsCheap: null, exitBpsRich: null, exitBpsCheap: null, iocSlippageBps: null, clipUsd: null },
    { t: t0 + 300_000, ready: true, regime: 'rth', entryBpsRich: 12, entryBpsCheap: null, exitBpsRich: 0, exitBpsCheap: 0, iocSlippageBps: 10, clipUsd: 500 },
    { t: t0 + 600_000, ready: false, regime: 'rth', entryBpsRich: null, entryBpsCheap: null, exitBpsRich: null, exitBpsCheap: null, iocSlippageBps: null, clipUsd: null },
  ]), null);
  const blockedSeries = buildArbPlotSeries([sampleHistoryPoint(t0, { ready: false, entryBpsRich: null, entryBpsCheap: null, costFloorBps: null })]);
  assert.equal(blockedSeries.rows.length, 1);
  assert.equal(blockedSeries.rows[0].entryBpsRich, null);
  const spark = arbMiniSparkGeometry([
    { t: t0, ready: true, regime: 'rth', entryBpsRich: 10, entryBpsCheap: 12, exitBpsRich: -1, exitBpsCheap: -1, iocSlippageBps: 10, clipUsd: 500 },
    { t: t0 + 300_000, ready: true, regime: 'rth', entryBpsRich: 14.5, entryBpsCheap: 11.2, exitBpsRich: -2, exitBpsCheap: -1, iocSlippageBps: 12, clipUsd: 350 },
  ]);
  assert.ok(spark);
  assert.equal(spark.deltaRich, 4.5);
  assert.equal(spark.deltaCheap, -0.8);
  assert.ok(spark.richPath.includes(' ') && spark.cheapPath.includes(' '));
});
