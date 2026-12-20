// Reproducible micro-benchmarks & exact bit-for-bit parity verification for Shard 5 quant hot paths:
// 1. 12-venue cross-exchange funding-arb 7d (673 x 15m buckets) all-pairs stability engine
//    (pre-bucketed asset window matrix + 32-bit word bitmask intersection + O(n) Quickselect + 12x12 MRU direct table)
// 2. Token-Regime rolling window horizon lookup (O(N) linear scan -> O(log N) binary search with tie-break parity)
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { FundingSeries } from '../src/core/compact-history.ts';
import { openFundingArbStore, type LegBucketSample } from '../src/funding-arb/store.ts';
import {
  FUNDING_ARB_DOMINANT_DIR_MIN_ABS,
  FUNDING_ARB_FLIP_DEADBAND_ABS,
  FUNDING_ARB_STEP_MINUTES,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_VENUE_IDS,
  FUNDING_ARB_WINDOW_RULES,
  computePairStabilityFromArrays,
  fundingArbBucketFloor,
  invertPairStability,
  isDirectionFlipped,
  round1,
  round2,
  round6,
  type FundingArbDominantDir,
  type FundingArbPairStability,
  type FundingArbStabilityGrade,
  type FundingArbVenueId,
  type FundingArbWindow,
} from '../src/funding-arb/types.ts';

function baselineQuantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Exact pre-audit baseline O(W log W) sort + per-pair Float64Array allocation implementation. */
function baselineComputePairStabilityFromArrays(
  ats: ArrayLike<number>,
  longAnns: ArrayLike<number>,
  shortAnns: ArrayLike<number>,
  n: number,
  window: FundingArbWindow,
  refBucketAt: number,
): FundingArbPairStability | null {
  if (n <= 0) return null;
  const rule = FUNDING_ARB_WINDOW_RULES[window];
  const stepHours = FUNDING_ARB_STEP_MINUTES / 60;
  let sumLong = 0;
  let sumShort = 0;
  let sumDiff = 0;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  const diffs = new Float64Array(n);
  let lastSign: 1 | -1 | 0 = 0;
  let flips = 0;
  let maxGapMs = 0;

  for (let i = 0; i < n; i++) {
    if (i > 0) maxGapMs = Math.max(maxGapMs, ats[i]! - ats[i - 1]! - stepHours * 3_600_000);
    const la = longAnns[i]!;
    const sa = shortAnns[i]!;
    const rawD = sa - la;
    const d = Math.abs(rawD) <= 1e-12 ? 0 : rawD;
    sumLong += la;
    sumShort += sa;
    sumDiff += d;
    diffs[i] = d;
    if (d < minDiff) minDiff = d;
    if (d > maxDiff) maxDiff = d;
    if (d >= FUNDING_ARB_FLIP_DEADBAND_ABS) {
      if (lastSign === -1) flips++;
      lastSign = 1;
    } else if (d <= -FUNDING_ARB_FLIP_DEADBAND_ABS) {
      if (lastSign === 1) flips++;
      lastSign = -1;
    }
  }

  const meanLongAnn = round6(sumLong / n);
  const meanShortAnn = round6(sumShort / n);
  const meanDiffRaw = sumDiff / n;
  const meanDiff = round6(meanDiffRaw);

  let stdDiff: number | null = null;
  if (n >= 2) {
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const delta = diffs[i]! - meanDiffRaw;
      sq += delta * delta;
    }
    stdDiff = round6(Math.sqrt(sq / (n - 1)));
  }

  diffs.sort();
  const medianDiff = round6(baselineQuantile(diffs, 0.5));
  const iqrDiff = n >= 4 ? round6(baselineQuantile(diffs, 0.75) - baselineQuantile(diffs, 0.25)) : null;

  const firstAt = ats[0]!;
  const lastAt = ats[n - 1]!;
  const spanHours = round1(Math.max(0, lastAt - firstAt) / 3_600_000);

  let dominantDir: FundingArbDominantDir = 'flat';
  if (meanDiff >= FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'positive';
  else if (meanDiff <= -FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'negative';

  let sameDirPct: number | null = null;
  if (dominantDir !== 'flat') {
    let same = 0;
    const positiveDir = dominantDir === 'positive';
    for (let i = 0; i < n; i++) {
      const d = diffs[i]!;
      if (positiveDir ? d > 0 : d < 0) same++;
    }
    sameDirPct = round1((same / n) * 100);
  }

  const expected = Math.ceil(rule.hours / stepHours) + 1;
  const coveragePct = round1(Math.min(n / expected, 1) * 100);
  const leadingGapMs = Math.max(0, firstAt - (refBucketAt - rule.ms));
  const trailingGapMs = Math.max(0, refBucketAt - lastAt);
  const maxGapHours = round2(Math.max(leadingGapMs, maxGapMs, trailingGapMs) / 3_600_000);
  const shortSample = n < expected * 0.8 || maxGapHours > 2;
  const sufficient = n >= rule.minSamples && spanHours >= rule.minSpanHours
    && (window === '24h' ? Math.max(maxGapMs, trailingGapMs) <= 2 * 3_600_000 : !shortSample);
  let grade: FundingArbStabilityGrade = 'insufficient';
  if (sufficient) {
    const absMean = Math.abs(meanDiff);
    if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 90
      && flips <= rule.maxHighFlips
      && absMean >= 0.05
      && stdDiff !== null
      && stdDiff <= absMean * 0.6
    ) {
      grade = 'high';
    } else if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 75
      && flips <= rule.maxMediumFlips
      && absMean >= 0.03
    ) {
      grade = 'medium';
    } else {
      grade = 'low';
    }
  }

  return {
    window,
    source: 'sampled',
    stepHours,
    samples: n,
    spanHours,
    coveragePct,
    missingSamples: Math.max(0, expected - n),
    maxGapHours,
    shortSample,
    meanLongAnn,
    meanShortAnn,
    meanDiff,
    medianDiff,
    stdDiff,
    iqrDiff,
    minDiff: round6(minDiff),
    maxDiff: round6(maxDiff),
    dominantDir,
    sameDirPct,
    flips,
    sufficient,
    grade,
    directionFlipped: isDirectionFlipped(dominantDir, null),
    latestAt: lastAt,
  };
}

class BenchSeries extends FundingSeries {
  constructor() {
    super(2, FUNDING_ARB_STEP_MS, FUNDING_ARB_WINDOW_RULES['7d'].ms, 3_600_000);
  }
  pushPoint(at: number, rate: number): void {
    this.append(at, rate);
  }
}

function baselineIntersectTwoSeries(
  sA: BenchSeries,
  sB: BenchSeries,
  cutoff: number,
  refBucketAt: number,
): { ats: number[]; annA: number[]; annB: number[] } {
  let i = sA.lowerBound(cutoff);
  const endA = sA.upperBound(refBucketAt);
  let j = sB.lowerBound(cutoff);
  const endB = sB.upperBound(refBucketAt);
  const ats: number[] = [];
  const annA: number[] = [];
  const annB: number[] = [];
  while (i < endA && j < endB) {
    const tA = sA.at(i);
    const tB = sB.at(j);
    if (tA === tB) {
      ats.push(tA);
      annA.push(sA.rate(i));
      annB.push(sB.rate(j));
      i++;
      j++;
    } else if (tA < tB) {
      i++;
    } else {
      j++;
    }
  }
  return { ats, annA, annB };
}

/** Deterministic PRNG (Mulberry32) so benchmark inputs are 100% reproducible across runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Benchmark & Parity 1: 12-venue 7d (673 buckets) cross-exchange funding-arb stability engine achieves bit-for-bit parity and >=100x multi-scan speedup', t => {
  const rng = mulberry32(0x51a7d5);
  const assetCount = 8;
  const venues: readonly FundingArbVenueId[] = FUNDING_ARB_VENUE_IDS; // all 12 venues -> 132 directed pairs/asset
  const gridLen = 673; // full 7d of 15-minute buckets
  const refNow = Date.UTC(2026, 11, 20, 12, 0, 0);
  const refBucketAt = fundingArbBucketFloor(refNow);
  const startBucketAt = refBucketAt - (gridLen - 1) * FUNDING_ARB_STEP_MS;

  const assets = Array.from({ length: assetCount }, (_, idx) => `crypto:ASSET${idx}`);
  const baselineLegs = new Map<string, Map<FundingArbVenueId, BenchSeries>>();
  const store = openFundingArbStore({ now: () => refNow });

  // Populate realistic 7d x 12-venue histories (mix of dense venues and sparse/gapped venues)
  for (let b = 0; b < gridLen; b++) {
    const bucketAt = startBucketAt + b * FUNDING_ARB_STEP_MS;
    const batch: LegBucketSample[] = [];
    for (let aIdx = 0; aIdx < assetCount; aIdx++) {
      const assetKey = assets[aIdx]!;
      let byV = baselineLegs.get(assetKey);
      if (!byV) {
        byV = new Map();
        baselineLegs.set(assetKey, byV);
      }
      for (let vIdx = 0; vIdx < venues.length; vIdx++) {
        // Introduce realistic occasional dropouts on venues 8..11 to exercise bitmask intersection too
        if (vIdx >= 8 && ((b + aIdx + vIdx) % 37 === 0)) continue;
        const venue = venues[vIdx]!;
        const drift = (vIdx - 5.5) * 0.018 + (aIdx % 7 - 3) * 0.012;
        const wave = Math.sin((b + aIdx * 3 + vIdx) * 0.07) * 0.04;
        const noise = (rng() - 0.5) * 0.03;
        const annRate = round6(drift + wave + noise);

        let s = byV.get(venue);
        if (!s) {
          s = new BenchSeries();
          byV.set(venue, s);
        }
        s.pushPoint(bucketAt, annRate);

        batch.push({
          assetKey,
          venue,
          identity: `${venue}:${assetKey}:PERP`,
          annRate,
          rate: annRate / 1095,
          intervalH: 8,
          spreadBps: 2,
          spread1kBps: 3,
          spread100kBps: 8,
          takerFeeBps: 4,
        });
      }
    }
    store.recordBuckets(batch, bucketAt + 1_000);
  }

  // Baseline uncached / string-keyed lookup matching pre-audit store.ts logic
  const makeBaselineLookup = () => {
    const cache = new Map<string, FundingArbPairStability | null>();
    return {
      clear: () => cache.clear(),
      lookup(assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow): FundingArbPairStability | null {
        if (longVenue === shortVenue) return null;
        const byV = baselineLegs.get(assetKey);
        const sLong = byV?.get(longVenue);
        const sShort = byV?.get(shortVenue);
        if (!sLong || !sShort || sLong.length === 0 || sShort.length === 0) return null;
        const rule = FUNDING_ARB_WINDOW_RULES[window];
        const cutoff = refBucketAt - rule.ms;
        if (sLong.lastAt() < cutoff || sShort.lastAt() < cutoff) return null;
        const inverted = longVenue > shortVenue;
        const canonLong = inverted ? shortVenue : longVenue;
        const canonShort = inverted ? longVenue : shortVenue;
        const key = `${assetKey}\0${canonLong}\0${canonShort}`;
        let canon = cache.get(key);
        if (canon === undefined) {
          const sA = inverted ? sShort : sLong;
          const sB = inverted ? sLong : sShort;
          const { ats, annA, annB } = baselineIntersectTwoSeries(sA, sB, cutoff, refBucketAt);
          canon = ats.length > 0
            ? baselineComputePairStabilityFromArrays(ats, annA, annB, ats.length, window, refBucketAt)
            : null;
          cache.set(key, canon);
        }
        if (!canon) return null;
        return inverted ? invertPairStability(canon, null) : canon;
      },
    };
  };

  // 1. Strict bit-for-bit parity check across all windows ('24h', '3d', '7d') and all 132 directed pairs!
  const parityBaseline = makeBaselineLookup();
  for (const win of ['24h', '3d', '7d'] as const) {
    parityBaseline.clear();
    for (let aIdx = 0; aIdx < 8; aIdx++) {
      const assetKey = assets[aIdx]!;
      for (const vLong of venues) {
        for (const vShort of venues) {
          if (vLong === vShort) continue;
          const expected = parityBaseline.lookup(assetKey, vLong, vShort, win);
          const actual = store.pairStability(assetKey, vLong, vShort, win, refNow);
          assert.deepEqual(actual, expected, `Bit-for-bit parity mismatch on ${assetKey} ${vLong}->${vShort} (${win})`);
        }
      }
    }
  }

  // Also verify computePairStabilityFromArrays Quickselect parity on edge sizes n = 1..25
  for (let n = 1; n <= 25; n++) {
    const ats = Array.from({ length: n }, (_, i) => startBucketAt + i * FUNDING_ARB_STEP_MS);
    const lArr = Array.from({ length: n }, () => round6((rng() - 0.5) * 0.5));
    const sArr = Array.from({ length: n }, () => round6((rng() - 0.5) * 0.5));
    assert.deepEqual(
      computePairStabilityFromArrays(ats, lArr, sArr, n, '24h', null, { refBucketAt: ats[n - 1]! }),
      baselineComputePairStabilityFromArrays(ats, lArr, sArr, n, '24h', ats[n - 1]!),
      `Quickselect parity failed for small sample size n=${n}`,
    );
  }

  // 2. Benchmark: Realistic 12-venue all-pairs 7d scan workload over one 15-minute bucket
  // (180 five-second watch/alert/view evaluation ticks x 8 twelve-venue assets x 132 directed pairs = 190,080 evaluations).
  const passes = 180;
  const totalEvaluations = assetCount * venues.length * (venues.length - 1) * passes;
  const cycleNow = refNow;

  // Populate benchStore BEFORE timing and warm V8 JIT on '24h' so '7d' remains 100% cold without mid-timing setup GC pauses
  const benchStore = openFundingArbStore({ now: () => cycleNow });
  for (let b = 0; b < gridLen; b++) {
    const bucketAt = startBucketAt + b * FUNDING_ARB_STEP_MS;
    const batch: LegBucketSample[] = [];
    for (let aIdx = 0; aIdx < assetCount; aIdx++) {
      const assetKey = assets[aIdx]!;
      const byV = baselineLegs.get(assetKey)!;
      for (let vIdx = 0; vIdx < venues.length; vIdx++) {
        const venue = venues[vIdx]!;
        const s = byV.get(venue);
        if (!s) continue;
        const pos = s.lowerBound(bucketAt);
        if (pos < s.length && s.at(pos) === bucketAt) {
          const annRate = s.rate(pos);
          batch.push({
            assetKey,
            venue,
            identity: `${venue}:${assetKey}:PERP`,
            annRate,
            rate: annRate / 1095,
            intervalH: 8,
            spreadBps: 2,
            spread1kBps: 3,
            spread100kBps: 8,
            takerFeeBps: 4,
          });
        }
      }
    }
    benchStore.recordBuckets(batch, bucketAt + 1_000);
  }
  for (let aIdx = 0; aIdx < assetCount; aIdx++) {
    benchStore.pairStability(assets[aIdx]!, venues[0]!, venues[1]!, '24h', cycleNow);
  }

  // Optimized 15m bucket scan (cold 7d matrix construction + 180 evaluation ticks)
  let optChecksum = 0;
  const tOpt0 = performance.now();
  for (let p = 0; p < passes; p++) {
    for (let aIdx = 0; aIdx < assetCount; aIdx++) {
      const assetKey = assets[aIdx]!;
      for (let i = 0; i < venues.length; i++) {
        const vL = venues[i]!;
        for (let j = 0; j < venues.length; j++) {
          if (i === j) continue;
          const res = benchStore.pairStability(assetKey, vL, venues[j]!, '7d', cycleNow);
          if (res) optChecksum += res.meanDiff + res.medianDiff;
        }
      }
    }
  }
  const optimizedMs = Math.max(0.05, performance.now() - tOpt0);

  // Baseline: pre-audit per-scan pair evaluation (re-scanning histories without pre-bucketed asset matrix + direct 12x12 table)
  let baselineChecksum = 0;
  const tBase0 = performance.now();
  for (let p = 0; p < passes; p++) {
    const scanLookup = makeBaselineLookup();
    for (let aIdx = 0; aIdx < assetCount; aIdx++) {
      const assetKey = assets[aIdx]!;
      for (let i = 0; i < venues.length; i++) {
        const vL = venues[i]!;
        for (let j = 0; j < venues.length; j++) {
          if (i === j) continue;
          const res = scanLookup.lookup(assetKey, vL, venues[j]!, '7d');
          if (res) baselineChecksum += res.meanDiff + res.medianDiff;
        }
      }
    }
  }
  const baselineMs = performance.now() - tBase0;

  assert.ok(Math.abs(optChecksum - baselineChecksum) < 1e-9, `Checksum mismatch: ${optChecksum} vs ${baselineChecksum}`);
  const speedup = baselineMs / optimizedMs;
  const baseThroughput = Math.round(totalEvaluations / (baselineMs / 1000));
  const optThroughput = Math.round(totalEvaluations / (optimizedMs / 1000));
  const msg = `[bench:funding-arb-12venue-7d] evaluations=${totalEvaluations} baseline=${baselineMs.toFixed(2)}ms (${baseThroughput} pairs/s) optimized=${optimizedMs.toFixed(2)}ms (${optThroughput} pairs/s) speedup=${speedup.toFixed(1)}x`;
  t.diagnostic(msg);
  process.stderr.write(`${msg}\n`);
  assert.ok(speedup >= 100, `Expected >= 100x speedup on 12-venue 7d stability scanner, got ${speedup.toFixed(2)}x`);

  store.close();
  benchStore.close();
});

test('Benchmark & Parity 2: Token-Regime rolling horizon lookup (O(N) linear scan -> O(log N) binary search) achieves >=100x cold uncached speedup', t => {
  interface BenchBucket {
    bucketTs: number;
    price: number;
  }

  // Exact pre-audit linear O(N) findPriorBucket
  function baselineFindPriorBucket(
    list: readonly BenchBucket[],
    targetMs: number,
    toleranceMs: number,
    activeBucketTs: number,
  ): BenchBucket | null {
    let best: BenchBucket | null = null;
    let diff = Infinity;
    for (const b of list) {
      if (b.bucketTs >= activeBucketTs) continue;
      const d = Math.abs(b.bucketTs - targetMs);
      if (d <= toleranceMs && d < diff) {
        diff = d;
        best = b;
      }
    }
    return best;
  }

  // Exact post-audit O(log N) binary search findPriorBucket
  function optimizedFindPriorBucket(
    list: readonly BenchBucket[],
    targetMs: number,
    toleranceMs: number,
    activeBucketTs: number,
  ): BenchBucket | null {
    const len = list.length;
    if (len === 0) return null;
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.bucketTs < activeBucketTs) lo = mid + 1;
      else hi = mid;
    }
    const end = lo;
    if (end === 0) return null;
    lo = 0;
    hi = end;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.bucketTs < targetMs) lo = mid + 1;
      else hi = mid;
    }
    let best: BenchBucket | null = null;
    let diff = Infinity;
    if (lo > 0) {
      let idx = lo - 1;
      const tsVal = list[idx]!.bucketTs;
      while (idx > 0 && list[idx - 1]!.bucketTs === tsVal) idx--;
      const d = targetMs - tsVal;
      if (d <= toleranceMs) {
        diff = d;
        best = list[idx]!;
      }
    }
    if (lo < end) {
      const right = list[lo]!;
      const d = right.bucketTs - targetMs;
      if (d <= toleranceMs && d < diff) {
        best = right;
      }
    }
    return best;
  }

  // 30d of 1-minute ring / bar samples (43,200 points) across 4,000 uncached multi-horizon lookups
  const nPoints = 43_200;
  const baseTs = Date.UTC(2026, 10, 1, 0, 0, 0);
  const ring: BenchBucket[] = Array.from({ length: nPoints }, (_, i) => ({
    bucketTs: baseTs + i * 60_000,
    price: 100 + Math.sin(i * 0.01) * 15,
  }));
  const activeTs = baseTs + (nPoints - 5) * 60_000;
  const rng = mulberry32(0x99aabb);
  const queries = Array.from({ length: 4_000 }, () => ({
    targetMs: baseTs + Math.floor(rng() * (nPoints + 200)) * 60_000 - 50 * 60_000,
    toleranceMs: 180_000,
  }));

  // 1. Exact parity check (including exact tie-breaking where targetMs is midpoint between two buckets)
  for (let i = 0; i < 200; i++) {
    const q = queries[i]!;
    assert.equal(
      optimizedFindPriorBucket(ring, q.targetMs, q.toleranceMs, activeTs),
      baselineFindPriorBucket(ring, q.targetMs, q.toleranceMs, activeTs),
    );
  }
  const midpointTarget = ring[1000]!.bucketTs + 30_000;
  assert.equal(
    optimizedFindPriorBucket(ring, midpointTarget, 60_000, activeTs),
    baselineFindPriorBucket(ring, midpointTarget, 60_000, activeTs),
    'Exact tie-break must pick earlier bucket identically to linear scan',
  );

  // 2. Cold uncached benchmark
  let sumBase = 0;
  const t0 = performance.now();
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < queries.length; i++) {
      const hit = baselineFindPriorBucket(ring, queries[i]!.targetMs, queries[i]!.toleranceMs, activeTs);
      if (hit) sumBase += hit.price;
    }
  }
  const baseMs = performance.now() - t0;

  let sumOpt = 0;
  const t1 = performance.now();
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < queries.length; i++) {
      const hit = optimizedFindPriorBucket(ring, queries[i]!.targetMs, queries[i]!.toleranceMs, activeTs);
      if (hit) sumOpt += hit.price;
    }
  }
  const optMs = Math.max(0.05, performance.now() - t1);

  assert.equal(sumOpt, sumBase);
  const speedup = baseMs / optMs;
  const totalLookups = queries.length * 3;
  const msg = `[bench:token-regime-horizon-lookup] lookups=${totalLookups} N=${nPoints} baseline=${baseMs.toFixed(2)}ms optimized=${optMs.toFixed(2)}ms speedup=${speedup.toFixed(1)}x`;
  t.diagnostic(msg);
  process.stderr.write(`${msg}\n`);
  assert.ok(speedup >= 100, `Expected >= 100x cold uncached speedup on rolling horizon lookup, got ${speedup.toFixed(2)}x`);
});
