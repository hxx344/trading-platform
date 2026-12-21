// Offline module checks and reproducible timing statistics.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

interface Timing {
  samplesMs: number[];
  totalMs: number;
  opsPerSecond: number;
  p50Ms: number;
  p99Ms: number | null;
}
interface BenchmarkRow {
  id: string;
  opsPerBatch: number;
  current: Timing;
  baseline: Timing | null;
  medianSpeedup: number | null;
  validation: string;
  scope: string;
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

test('独立运行覆盖各模块，统计可由原始样本重算，未指定旧版时不虚报倍数或 P99', () => {
  const raw = execFileSync(process.execPath, [BENCH_SCRIPT, '--json', '--batches', '4'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  });
  const report = JSON.parse(raw) as { baselineCommit: string | null; results: BenchmarkRow[] };
  assert.equal(report.baselineCommit, null);
  assert.deepEqual(report.results.map(r => r.id), [
    'depth-vwap', 'read-view-full', 'read-view-204', 'read-view-204-rotate', 'read-view-gzip', 'candles-new-source', 'candles-warm', 'funding-first-scan',
    'funding-warm', 'options-batch-kernel', 'table-format', 'svg-projection', 'mev-ranking',
    'varlighter-grid', 'apyx-backfill',
  ]);
  for (const row of report.results) {
    assert.equal(row.baseline, null);
    assert.equal(row.medianSpeedup, null);
    assert.equal(row.validation, row.id === 'svg-projection' ? 'geometry-invariants' : 'fixture-and-repeatability');
    if (row.id.startsWith('read-view-')) assert.equal(row.opsPerBatch, 100_000);
    if (row.id === 'options-batch-kernel' || row.id === 'read-view-gzip') assert.equal(row.scope, 'standalone');
    const { samplesMs, totalMs, opsPerSecond, p50Ms, p99Ms } = row.current;
    assert.equal(samplesMs.length, 4);
    assert.equal(totalMs, samplesMs.reduce((sum, n) => sum + n, 0));
    assert.equal(opsPerSecond, 4000 * row.opsPerBatch / totalMs);
    assert.equal(p99Ms, null);
    const sorted = [...samplesMs].sort((a, b) => a - b);
    assert.ok(Math.abs(p50Ms - (sorted[1] + sorted[2]) / 2) <= Number.EPSILON * p50Ms);
  }
});

test('读视图专项仅测全量、未变化与已压缩命中，未提供对照不计算倍数', async () => {
  const { runAuditBenchmarkSuite } = await import(pathToFileURL(BENCH_SCRIPT).href);
  const { results }: { results: BenchmarkRow[] } = await runAuditBenchmarkSuite({ readViewOnly: true, batches: 2 });
  assert.deepEqual(results.map(row => [row.id, row.scope, row.medianSpeedup]), [
    ['read-view-full', 'module', null],
    ['read-view-204', 'module', null],
    ['read-view-204-rotate', 'module', null],
    ['read-view-gzip', 'standalone', null],
  ]);
});

test('轮询对照仅首键版本不同、末键相同时也拒绝报告倍数', async t => {
  const { measure, readView } = await import(pathToFileURL(BENCH_SCRIPT).href);
  const dir = mkdtempSync(join(tmpdir(), 'read-view-rotate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const shared = JSON.stringify(pathToFileURL(join(REPO_ROOT, 'src/read-view.ts')).href);
  const server = JSON.stringify(pathToFileURL(join(REPO_ROOT, 'src/read-view-server.ts')).href);
  writeFileSync(join(dir, 'src/read-view.ts'), `export * from ${shared};`);
  writeFileSync(join(dir, 'src/read-view-server.ts'), `
    import { READ_VERSION } from ${shared};
    import { readViewReply as reply } from ${server};
    export { markImmutableView } from ${server};
    let version;
    export function readViewReply(cache, key, known, body) {
      if (body.page !== 0) return reply(cache, key, known, body);
      const text = known === '1' ? JSON.stringify(body) : '';
      if (known === '1') version = 'v1-' + '0'.repeat(32) + '.' + text.length.toString(36);
      return { status: known === version ? 204 : 200, text: known === version ? '' : text,
        headers: { [READ_VERSION]: version } };
    }
  `);
  await assert.rejects(measure(readView('204-rotate'), [REPO_ROOT, dir], 2), /read-view-204-rotate differs across checkouts/);
});

test('对照测量按 AB/BA 等量执行，结果差异、无效样本与稀疏 P99 均不可放行', async () => {
  const { measure, summarize } = await import(pathToFileURL(BENCH_SCRIPT).href);
  const calls: string[] = [], closed: string[] = [];
  const scenario = {
    id: 'test', ops: 1,
    setup: (dir: string) => ({
      execute() { calls.push(dir); return { result: Array.from({ length: 128 }, (_, i) => i) }; },
      close() { closed.push(dir); },
    }),
    verify: (out: { result: number[] }) => assert.equal(out.result.length, 128),
  };
  const paired: BenchmarkRow = await measure(scenario, ['A', 'B'], 4);
  assert.deepEqual(calls.join(''), 'ABBAABBAABBA');
  assert.equal(paired.baseline!.samplesMs.length, 4);
  assert.equal(paired.current.samplesMs.length, 4);
  assert.equal(paired.medianSpeedup, paired.baseline!.p50Ms / paired.current.p50Ms);
  assert.deepEqual(closed, ['A', 'B']);
  await assert.rejects(measure({
    ...scenario, verify() {}, setup: (dir: string) => ({ execute: () => dir === 'A' ? [1, 2] : [2, 1] }),
  }, ['A', 'B'], 2), /differs across checkouts/);
  assert.throws(() => summarize([0, 1], 1));
  assert.throws(() => summarize([NaN, 1], 1));
  assert.equal(summarize(Array(99).fill(3), 1).p99Ms, null);
  assert.equal(summarize(Array(100).fill(3), 1).p99Ms, 3);
});
