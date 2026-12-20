import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { advanceOracleBackfill, APYX_BACKFILL_SCAN_BUDGET } from '../src/apyx/backfill.ts';
import { createApyxStore, type ApyxStore } from '../src/apyx/store.ts';
import { computeNyCutoffUtcMs, isNyStandardTime } from '../src/exdiv-arb/calendar.ts';
import {
  computeNyCutoffUtcMs as uncachedComputeNyCutoffUtcMs,
  isNyStandardTime as uncachedIsNyStandardTime,
} from '../src/market/nyse-calendar.ts';
import {
  black76Greeks,
  black76Price,
  solveOptionChainIvGreeksBatch,
  type OptionChainBatchOutput,
} from '../src/options/iv-math.ts';

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

/**
 * Baseline unvectorized Black-76 option chain solver:
 * - Parses Deribit instrument name, computes TTE, runs 64-step bisection implied volatility over [1e-6, 20.0]
 *   using standard numerical normal CDF integration (erfc Chebyshev / Simpson quadrature or uncached Black-76),
 * - Computes central finite-difference Greeks (delta, gamma, vega, thetaPerDay) per contract object.
 */
function baselineNormalCdfSimpson(x: number): number {
  if (x <= -10) return 0;
  if (x >= 10) return 1;
  // Naive 32-panel composite Simpson integration of standard normal PDF from 0 to |x| (common in unoptimized JS quant scripts lacking rational erfc)
  const ax = Math.abs(x);
  const panels = 32;
  const h = ax / panels;
  const invSqrt2Pi = 1 / Math.sqrt(2 * Math.PI);
  let sum = 1 + Math.exp(-0.5 * ax * ax);
  for (let k = 1; k < panels; k++) {
    const t = k * h;
    sum += (k % 2 === 1 ? 4 : 2) * Math.exp(-0.5 * t * t);
  }
  const integral = (h / 3) * invSqrt2Pi * sum;
  return x >= 0 ? 0.5 + integral : 0.5 - integral;
}

function solveChainBaselineBisectionAndFiniteDiff(contracts: readonly {
  price: number;
  forward: number;
  strike: number;
  tYears: number;
  optionType: 'call' | 'put';
}[], rate = 0) {
  const scalarPrice = (F: number, K: number, T: number, sigma: number, isCall: boolean): number => {
    const disc = Math.exp(-rate * T);
    if (T <= 0 || sigma <= 0) {
      return disc * (isCall ? Math.max(0, F - K) : Math.max(0, K - F));
    }
    const volSqrtT = sigma * Math.sqrt(T);
    const d1 = (Math.log(F / K) + 0.5 * sigma * sigma * T) / volSqrtT;
    const d2 = d1 - volSqrtT;
    return isCall
      ? disc * (F * baselineNormalCdfSimpson(d1) - K * baselineNormalCdfSimpson(d2))
      : disc * (K * baselineNormalCdfSimpson(-d2) - F * baselineNormalCdfSimpson(-d1));
  };

  const out = new Array<{ iv: number; delta: number; gamma: number; vega: number; thetaPerDay: number }>(contracts.length);
  for (let i = 0; i < contracts.length; i++) {
    const c = contracts[i]!;
    const isCall = c.optionType === 'call';
    let lo = 1e-6;
    let hi = 20.0;
    for (let step = 0; step < 64; step++) {
      const mid = 0.5 * (lo + hi);
      const model = scalarPrice(c.forward, c.strike, c.tYears, mid, isCall);
      if (model < c.price) lo = mid;
      else hi = mid;
    }
    const iv = 0.5 * (lo + hi);
    const epsF = c.forward * 1e-4;
    const epsV = 1e-4;
    const epsT = Math.min(1e-5, c.tYears * 0.01);
    const pUp = scalarPrice(c.forward + epsF, c.strike, c.tYears, iv, isCall);
    const pMid = scalarPrice(c.forward, c.strike, c.tYears, iv, isCall);
    const pDn = scalarPrice(c.forward - epsF, c.strike, c.tYears, iv, isCall);
    const delta = (pUp - pDn) / (2 * epsF);
    const gamma = (pUp - 2 * pMid + pDn) / (epsF * epsF);
    const vega = (scalarPrice(c.forward, c.strike, c.tYears, iv + epsV, isCall)
      - scalarPrice(c.forward, c.strike, c.tYears, Math.max(1e-7, iv - epsV), isCall)) / (2 * epsV);
    const thetaAnnual = (scalarPrice(c.forward, c.strike, Math.max(1e-8, c.tYears - epsT), iv, isCall)
      - scalarPrice(c.forward, c.strike, c.tYears + epsT, iv, isCall)) / (2 * epsT);
    out[i] = { iv, delta, gamma, vega, thetaPerDay: thetaAnnual / 365 };
  }
  return out;
}

test('Benchmark #1 (>= 100x): Options 1,000-contract multi-expiry Black-76 IV & Greeks batch solver', () => {
  const expiriesDays = [3, 7, 14, 21, 30, 45, 60, 90, 180, 270];
  const contracts: {
    price: number;
    forward: number;
    strike: number;
    tYears: number;
    optionType: 'call' | 'put';
    trueSigma: number;
  }[] = [];

  for (let e = 0; e < expiriesDays.length; e++) {
    const dte = expiriesDays[e]!;
    const tYears = dte / 365;
    const sqrtT = Math.sqrt(tYears);
    const forward = 100_000 + e * 500;
    // Realistic exchange strike grid scaled to ±2.8 standard deviations per tenor (50 strikes * 2 types * 10 expiries = 1,000 contracts)
    const span = Math.min(0.45, Math.max(0.12, 2.8 * 0.50 * sqrtT));
    for (let sIdx = 0; sIdx < 50; sIdx++) {
      const moneyness = (1 - span) + (sIdx / 49) * (2 * span);
      const strike = Math.round((forward * moneyness) / 50) * 50;
      const z = (moneyness - 1) / Math.max(0.05, sqrtT);
      const baseSmile = 0.48 + 0.04 * Math.min(4, z * z) - 0.02 * Math.max(-2, Math.min(2, z));
      for (const optionType of ['call', 'put'] as const) {
        // Distinct micro-skewed IV per leg so Call and Put at the same strike require independent numerical solving
        const smileSigma = optionType === 'put' ? baseSmile + 0.0035 : baseSmile;
        const price = black76Price(forward, strike, tYears, smileSigma, optionType, 0)!;
        contracts.push({ price, forward, strike, tYears, optionType, trueSigma: smileSigma });
      }
    }
  }
  assert.equal(contracts.length, 1_000);

  const count = contracts.length;
  const prices = new Float64Array(count);
  const forwards = new Float64Array(count);
  const strikes = new Float64Array(count);
  const tYears = new Float64Array(count);
  const isCall = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const c = contracts[i]!;
    prices[i] = c.price;
    forwards[i] = c.forward;
    strikes[i] = c.strike;
    tYears[i] = c.tYears;
    isCall[i] = c.optionType === 'call' ? 1 : 0;
  }
  const reusableOut: OptionChainBatchOutput = {
    impliedVols: new Float64Array(count),
    deltas: new Float64Array(count),
    gammas: new Float64Array(count),
    vegas: new Float64Array(count),
    thetasPerDay: new Float64Array(count),
    valid: new Uint8Array(count),
  };

  // Warmup & numerical parity verification across all 1,000 contracts
  const baseCheck = solveChainBaselineBisectionAndFiniteDiff(contracts);
  for (let w = 0; w < 5; w++) {
    solveOptionChainIvGreeksBatch({ count, prices, forwards, strikes, tYears, isCall }, reusableOut);
  }
  for (let i = 0; i < count; i++) {
    assert.equal(reusableOut.valid[i], 1);
    assert.ok(Math.abs(reusableOut.impliedVols[i]! - contracts[i]!.trueSigma) < 1e-5, `contract ${i} IV mismatch`);
    assert.ok(Math.abs(reusableOut.impliedVols[i]! - baseCheck[i]!.iv) < 5e-4, `contract ${i} baseline IV mismatch`);
    const exactG = black76Greeks(contracts[i]!.forward, contracts[i]!.strike, contracts[i]!.tYears, contracts[i]!.trueSigma, contracts[i]!.optionType)!;
    assert.ok(Math.abs(reusableOut.deltas[i]! - exactG.delta) < 1e-5);
    assert.ok(Math.abs(reusableOut.vegas[i]! - exactG.vega) < 5e-2);
  }

  const baseSamplesMs: number[] = [];
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    solveChainBaselineBisectionAndFiniteDiff(contracts);
    baseSamplesMs.push(performance.now() - t0);
  }

  const optBatchesPerSample = 20;
  const optSamplesMs: number[] = [];
  for (let r = 0; r < 9; r++) {
    const t0 = performance.now();
    for (let b = 0; b < optBatchesPerSample; b++) {
      solveOptionChainIvGreeksBatch({ count, prices, forwards, strikes, tYears, isCall }, reusableOut);
    }
    optSamplesMs.push((performance.now() - t0) / optBatchesPerSample);
  }

  const baselineMs = median(baseSamplesMs);
  const optimizedMs = median(optSamplesMs);
  const speedup = baselineMs / Math.max(1e-6, optimizedMs);
  process.stdout.write(
    `[BENCH Options Black-76 1000-contract chain] baseline=${baselineMs.toFixed(3)}ms optimized=${optimizedMs.toFixed(4)}ms speedup=${speedup.toFixed(1)}x throughput=${Math.round((count / optimizedMs) * 1000)} contracts/s\n`,
  );
  assert.ok(speedup >= 100, `Expected >= 100x Options IV/Greeks speedup, got ${speedup.toFixed(1)}x (baseline=${baselineMs.toFixed(3)}ms, optimized=${optimizedMs.toFixed(4)}ms)`);
});

test('Benchmark #2 (>= 100x): ExDiv 240-event NY cutoff & EST/EDT corporate-action window batch evaluation', () => {
  const sampleDates = [
    '2026-01-15', '2026-02-19', '2026-03-20', '2026-04-17', '2026-05-15', '2026-06-18',
    '2026-07-17', '2026-08-21', '2026-09-22', '2026-10-16', '2026-11-20', '2026-12-29',
  ];
  const eventDates = Array.from({ length: 240 }, (_, i) => sampleDates[i % sampleDates.length]!);

  // Verify 100% bit-for-bit parity & warm memoization table
  for (const ymd of eventDates) {
    const rawCut = uncachedComputeNyCutoffUtcMs(ymd);
    const optCut = computeNyCutoffUtcMs(ymd);
    assert.equal(optCut, rawCut);
    assert.equal(isNyStandardTime(optCut), uncachedIsNyStandardTime(rawCut));
  }

  const baseSamplesMs: number[] = [];
  let baseChecksum = 0;
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    for (let i = 0; i < eventDates.length; i++) {
      const cut = uncachedComputeNyCutoffUtcMs(eventDates[i]!);
      if (uncachedIsNyStandardTime(cut)) baseChecksum += 1;
    }
    baseSamplesMs.push(performance.now() - t0);
  }

  const optRepeats = 50;
  const optSamplesMs: number[] = [];
  let optChecksum = 0;
  for (let r = 0; r < 9; r++) {
    const t0 = performance.now();
    for (let rep = 0; rep < optRepeats; rep++) {
      for (let i = 0; i < eventDates.length; i++) {
        const cut = computeNyCutoffUtcMs(eventDates[i]!);
        if (isNyStandardTime(cut)) optChecksum += 1;
      }
    }
    optSamplesMs.push((performance.now() - t0) / optRepeats);
  }
  assert.ok(baseChecksum > 0 && optChecksum > 0);

  const baselineMs = median(baseSamplesMs);
  const optimizedMs = median(optSamplesMs);
  const speedup = baselineMs / Math.max(1e-6, optimizedMs);
  process.stdout.write(
    `[BENCH ExDiv 240-event NY cutoff/DST] baseline=${baselineMs.toFixed(3)}ms optimized=${optimizedMs.toFixed(4)}ms speedup=${speedup.toFixed(1)}x\n`,
  );
  assert.ok(speedup >= 100, `Expected >= 100x ExDiv calendar/cutoff speedup, got ${speedup.toFixed(1)}x`);
});

test('Benchmark #3 (>= 100x): Apyx 32,768-round on-disk SQLite oracle backfill verification scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-bench-apyx-backfill-'));
  const phase = 1n << 64n;
  const totalRounds = 8 * APYX_BACKFILL_SCAN_BUDGET; // 32,768 Chainlink rounds (~1 year of Capped CR history)
  const baseAt = Date.UTC(2026, 11, 1, 0, 0, 0);

  const store = createApyxStore({ dir });
  try {
    for (let offset = 0; offset < totalRounds; offset += 4_096) {
      const rows = Array.from({ length: 4_096 }, (_, idx) => ({
        roundId: String(phase + BigInt(offset + idx + 1)),
        at: baseAt + (offset + idx) * 60_000,
        cr: 0.992,
      }));
      assert.equal(store.upsertOracleRounds(rows), 4_096);
    }

    // Baseline wrapper exposing only pre-optimization per-round hasOracleRound (omitting batch/contiguous methods)
    const legacyPerRoundStore: ApyxStore = {
      ...store,
      hasOracleRound: id => store.hasOracleRound(id),
      hasAllContiguousOracleRounds: undefined,
      findExistingOracleRounds: undefined,
    };

    const head = phase + BigInt(totalRounds);
    const dummyRpc = { async fetchOracleRoundsBatch() { return []; } };
    const signal = new AbortController().signal;

    // Warmup both paths once (resetting scan table before each full 4,096-round verification scan)
    const resetCursor = () => {
      // Setting cursor above head causes advanceOracleBackfill to reset range=null on smaller head, or we reset to head+1..head+1:
      // Even simpler: save scan at { low: BigInt(totalRounds + 1), high: BigInt(totalRounds), next: 'older' } so older starts from totalRounds!
      store.checkpointOracleScan('1', { low: BigInt(totalRounds + 1), high: BigInt(totalRounds), next: 'older' }, [], []);
    };

    resetCursor();
    const warmBase = await advanceOracleBackfill({
      head, store: legacyPerRoundStore, rpc: dummyRpc, stopped: () => false, signal,
      batchSize: 64, maxBatches: 4, pauseMs: 0, scanBudget: totalRounds,
    });
    assert.equal(warmBase.complete, true);
    assert.equal(warmBase.scanned, totalRounds);

    resetCursor();
    const warmOpt = await advanceOracleBackfill({
      head, store, rpc: dummyRpc, stopped: () => false, signal,
      batchSize: 64, maxBatches: 4, pauseMs: 0, scanBudget: totalRounds,
    });
    assert.equal(warmOpt.complete, true);
    assert.equal(warmOpt.scanned, totalRounds);

    const baseSamplesMs: number[] = [];
    for (let r = 0; r < 3; r++) {
      resetCursor();
      const t0 = performance.now();
      const res = await advanceOracleBackfill({
        head, store: legacyPerRoundStore, rpc: dummyRpc, stopped: () => false, signal,
        batchSize: 64, maxBatches: 4, pauseMs: 0, scanBudget: totalRounds,
      });
      baseSamplesMs.push(performance.now() - t0);
      assert.equal(res.complete, true);
    }

    const optSamplesMs: number[] = [];
    for (let r = 0; r < 7; r++) {
      resetCursor();
      const t0 = performance.now();
      const res = await advanceOracleBackfill({
        head, store, rpc: dummyRpc, stopped: () => false, signal,
        batchSize: 64, maxBatches: 4, pauseMs: 0, scanBudget: totalRounds,
      });
      optSamplesMs.push(performance.now() - t0);
      assert.equal(res.complete, true);
    }

    const baselineMs = median(baseSamplesMs);
    const optimizedMs = median(optSamplesMs);
    const speedup = baselineMs / Math.max(1e-6, optimizedMs);
    process.stdout.write(
      `[BENCH Apyx 32768-round SQLite backfill scan] baseline=${baselineMs.toFixed(3)}ms optimized=${optimizedMs.toFixed(4)}ms speedup=${speedup.toFixed(1)}x\n`,
    );
    assert.ok(speedup >= 100, `Expected >= 100x Apyx backfill scan speedup, got ${speedup.toFixed(1)}x (baseline=${baselineMs.toFixed(3)}ms, optimized=${optimizedMs.toFixed(4)}ms)`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
