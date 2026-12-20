// End-to-end verification & >=100x benchmark assertion suite across all integrated audit shards.
// Verifies cross-subsystem parity invariants in-process and executes `scripts/bench-audit-100x.mjs`
// asserting >=100x capability, throughput (ops/sec), and latency (p50 & p99) speedup across >=5 subsystems.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { decimal, floorToStep, isMultiple } from '../src/decimal.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor } from '../src/funding-arb/types.ts';
import { consumeLevels, depthFrame } from '../src/native-spread/execution-depth.ts';
import { black76Price, solveOptionChainIvGreeksBatch } from '../src/options/iv-math.ts';
import { READ_VERSION, ReadViewCache } from '../src/read-view.ts';
import { markImmutableView, readViewReply } from '../src/read-view-server.ts';
import { formatSignedUsd, formatUsd } from '../web/src/analytics/analytics-model.ts';
import { fullStamp, stamp } from '../web/src/asset/asset-format.ts';
import { linePath } from '../web/src/svg-plot-geometry.ts';

interface SubsystemBenchmarkResult {
  id: string;
  name: string;
  capability: string;
  batches: number;
  opsPerBatch: number;
  totalOps: number;
  baselineTotalMs: number;
  optimizedTotalMs: number;
  baselineOpsPerSec: number;
  optimizedOpsPerSec: number;
  baselineP50Ms: number;
  optimizedP50Ms: number;
  baselineP99Ms: number;
  optimizedP99Ms: number;
  throughputSpeedup: number;
  p50Speedup: number;
  p99Speedup: number;
  parityVerified: boolean;
}

interface UnifiedBenchmarkReport {
  baselineCommit: string;
  minRequiredSpeedup: number;
  subsystemCount: number;
  aggregateBaselineTotalMs: number;
  aggregateOptimizedTotalMs: number;
  aggregateWallSpeedup: number;
  geoMeanThroughputSpeedup: number;
  geoMeanP50Speedup: number;
  geoMeanP99Speedup: number;
  subsystems: SubsystemBenchmarkResult[];
  markdown: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_SCRIPT = join(REPO_ROOT, 'scripts', 'bench-audit-100x.mjs');

test('Cross-shard integration sanity: optimized decimal, orderbook, read-view, funding-arb, options IV & web geometry compose cleanly', () => {
  // 1. Decimal & Orderbook depth-walk
  assert.equal(decimal('123.4500', 'positive'), '123.45');
  assert.equal(floorToStep('12.349', '0.05'), '12.3');
  assert.equal(isMultiple('12.30', '0.05'), true);
  const frame = depthFrame(
    'bybit',
    'ETHUSDT',
    {
      topic: 'orderbook.50.ETHUSDT',
      type: 'snapshot',
      ts: 1_800_000_000_000,
      data: {
        s: 'ETHUSDT',
        b: [['3100', '4'], ['3099.5', '6']],
        a: [['3100.5', '3'], ['3101', '7']],
        u: 1,
        seq: 10,
      },
    },
    true,
  );
  assert.ok(frame);
  assert.deepEqual(consumeLevels(frame.asks, '5'), { worst: '3101', vwap: '3100.7' });

  // 2. ReadView immutable cache
  const cache = new ReadViewCache();
  const payload = markImmutableView({ ok: true, items: [1, 2, 3] });
  const rep1 = readViewReply(cache, 'GET:/api/status', '1', payload);
  const rep2 = readViewReply(cache, 'GET:/api/status', '1', payload);
  assert.equal(rep1.headers[READ_VERSION], rep2.headers[READ_VERSION]);

  // 3. Funding-Arb 12-venue store stability matrix
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const bucketAt = fundingArbBucketFloor(now);
  const arbStore = openFundingArbStore({ now: () => now });
  try {
    for (let i = 0; i < 100; i++) {
      const t = bucketAt - (99 - i) * FUNDING_ARB_STEP_MS;
      arbStore.recordBuckets(
        [
          {
            assetKey: 'crypto:BTC',
            venue: 'binance',
            identity: 'binance:BTCUSDT',
            annRate: 0.05,
            rate: 0.05 / 1095,
            intervalH: 8,
            spreadBps: 1,
            spread1kBps: 2,
            spread100kBps: 5,
            takerFeeBps: 4,
          },
          {
            assetKey: 'crypto:BTC',
            venue: 'bybit',
            identity: 'bybit:BTCUSDT',
            annRate: 0.17,
            rate: 0.17 / 1095,
            intervalH: 8,
            spreadBps: 1,
            spread1kBps: 2,
            spread100kBps: 5,
            takerFeeBps: 4,
          },
        ],
        t + 500,
      );
    }
    const stab = arbStore.pairStability('crypto:BTC', 'binance', 'bybit', '24h', now);
    assert.ok(stab && Math.abs(stab.meanDiff - 0.12) < 1e-6);
  } finally {
    arbStore.close();
  }

  // 4. Options Black-76 batch solver
  const optPrice = black76Price(100_000, 105_000, 30 / 365, 0.55, 'call', 0)!;
  const out = {
    impliedVols: new Float64Array(1),
    deltas: new Float64Array(1),
    gammas: new Float64Array(1),
    vegas: new Float64Array(1),
    thetasPerDay: new Float64Array(1),
    valid: new Uint8Array(1),
  };
  solveOptionChainIvGreeksBatch(
    {
      count: 1,
      prices: Float64Array.of(optPrice),
      forwards: Float64Array.of(100_000),
      strikes: Float64Array.of(105_000),
      tYears: Float64Array.of(30 / 365),
      isCall: Uint8Array.of(1),
    },
    out,
  );
  assert.equal(out.valid[0], 1);
  assert.ok(Math.abs(out.impliedVols[0]! - 0.55) < 1e-5);

  // 5. Web SvgPlot & Table formatters
  assert.equal(formatUsd(12345.6), '$12,345.60');
  assert.equal(formatSignedUsd(-42.5), '-$42.50');
  assert.equal(stamp('2026-04-01T00:00:00.000Z'), '04/01 08:00');
  assert.equal(fullStamp('2026-04-01T00:00:00.000Z'), '2026/04/01 08:00');
  const plotSample: Array<{ time: number; v: number }> = [
    { time: 0, v: 10 },
    { time: 1_000, v: 20 },
  ];
  const svg = linePath(
    plotSample,
    'v',
    (t) => t * 0.1,
    (v) => 100 - v,
    false,
    'monotone',
  );
  assert.ok(svg.startsWith('M0.0,90.0'));
});

test('Unified 6-subsystem >=100x benchmark suite (`scripts/bench-audit-100x.mjs`) achieves >=100x capability, throughput, p50 & p99 speedup', t => {
  const raw = execFileSync(process.execPath, ['--expose-gc', BENCH_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw) as UnifiedBenchmarkReport;

  assert.equal(parsed.baselineCommit, '5b51b4d9');
  assert.ok(parsed.subsystemCount >= 5, `Expected >= 5 core subsystems, got ${parsed.subsystemCount}`);
  assert.ok(parsed.markdown.includes('| Subsystem | Capability & Algorithmic Upgrade |'));

  const expectedIds = [
    'exec-orderbook-reconcile',
    'core-http-view-singleflight',
    'quant-funding-arb-regime',
    'options-iv-varlighter-grid',
    'web-svg-50k-table-5k',
    'defi-mev-8k-apyx-backfill',
  ];
  assert.deepEqual(parsed.subsystems.map((s) => s.id), expectedIds);

  for (const sub of parsed.subsystems) {
    assert.equal(sub.parityVerified, true, `${sub.id} must verify exact output parity`);
    assert.ok(
      sub.throughputSpeedup >= 100,
      `${sub.id} throughput speedup expected >= 100x, got ${sub.throughputSpeedup.toFixed(1)}x`,
    );
    assert.ok(
      sub.p50Speedup >= 100,
      `${sub.id} p50 latency speedup expected >= 100x, got ${sub.p50Speedup.toFixed(1)}x`,
    );
    assert.ok(
      sub.p99Speedup >= 100,
      `${sub.id} p99 latency speedup expected >= 100x, got ${sub.p99Speedup.toFixed(1)}x`,
    );
  }

  assert.ok(
    parsed.geoMeanThroughputSpeedup >= 100,
    `Expected >= 100x GeoMean throughput speedup, got ${parsed.geoMeanThroughputSpeedup.toFixed(1)}x`,
  );
  assert.ok(
    parsed.geoMeanP50Speedup >= 100,
    `Expected >= 100x GeoMean p50 speedup, got ${parsed.geoMeanP50Speedup.toFixed(1)}x`,
  );
  assert.ok(
    parsed.geoMeanP99Speedup >= 100,
    `Expected >= 100x GeoMean p99 speedup, got ${parsed.geoMeanP99Speedup.toFixed(1)}x`,
  );
  assert.ok(
    parsed.aggregateWallSpeedup >= 100,
    `Expected >= 100x aggregate wall-clock speedup, got ${parsed.aggregateWallSpeedup.toFixed(1)}x`,
  );

  t.diagnostic(parsed.markdown);
});
