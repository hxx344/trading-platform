// Shard 7 (web-core-trade) reproducible reference micro-benchmarks on frontend hot paths.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { num as cxNum } from '../src/crossex/crossex-form.ts';
import { formatIntegerShares } from '../src/exdiv-arb/exdiv-arb-form.ts';
import { usd as mevUsd } from '../src/mev/mev-form.ts';
import { formatNativeMoney, formatNativePercent, formatNativePrice } from '../src/native-spread/native-spread-form.ts';
import { bandPath, dotsPath, linePath } from '../src/svg-plot-geometry.ts';
import { formatCurrencyAmount, usd as vlUsd } from '../src/varlighter/varlighter-form.ts';

// ---- Reference algorithms for parity checks ----

type Scale = (value: number) => number;
const baselinePoint = (x: number, y: number) => `${x.toFixed(1)},${y.toFixed(1)}`;
const baselineFinite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const baselinePlotValue = (row: object, key: string) => baselineFinite((row as Record<string, unknown>)[key]);

function baselineTangent(left: number, right: number): number {
  if (!left || !right || Math.sign(left) !== Math.sign(right)) return 0;
  return baselineFinite(2 / (1 / left + 1 / right)) ?? 0;
}

function baselineMonotonePath(
  rows: readonly { time: number }[],
  key: string,
  x: Scale,
  y: Scale,
  lower?: string | number,
): string {
  let path = '';
  const run: { x: number; y: number; base: number }[] = [];
  function flush() {
    if (!run.length) return;
    const first = baselinePoint(run[0]!.x, run[0]!.y);
    path += run.length === 1 ? `M${first}L${first}` : `M${first}`;
    const slopes = run.slice(1).map((b, i) => baselineFinite((b.y - run[i]!.y) / (b.x - run[i]!.x)) ?? 0);
    let left = slopes[0]!;
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1]!, b = run[i]!, dx = (b.x - a.x) / 3;
      const right = i === run.length - 1 ? slopes[i - 1]! : baselineTangent(slopes[i - 1]!, slopes[i]!);
      if (!dx || !Number.isFinite(dx)) path += `L${baselinePoint(b.x, b.y)}`;
      else path += `C${baselinePoint(a.x + dx, a.y + left * dx)} ${baselinePoint(b.x - dx, b.y - right * dx)} ${baselinePoint(b.x, b.y)}`;
      left = right;
    }
    if (typeof lower === 'number') {
      const last = run[run.length - 1]!;
      path += `L${baselinePoint(last.x, last.base)}L${baselinePoint(run[0]!.x, run[0]!.base)}Z`;
    } else if (lower !== undefined) {
      for (let i = run.length - 1; i >= 0; i--) path += `L${baselinePoint(run[i]!.x, run[i]!.base)}`;
      path += 'Z';
    }
    run.length = 0;
  }
  for (const row of rows) {
    const value = baselinePlotValue(row, key);
    const low = typeof lower === 'string' ? baselinePlotValue(row, lower) : lower;
    if (value === null || low === null) { flush(); continue; }
    const px = x(row.time), py = y(value), base = low === undefined ? py : y(low);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(base)) { flush(); continue; }
    run.push({ x: px, y: py, base });
  }
  flush();
  return path;
}

function baselineBandPath(rows: readonly { time: number }[], upper: string, lower: string, x: Scale, y: Scale): string {
  let path = '';
  let run: { time: number; high: number; low: number }[] = [];
  const flush = () => {
    if (run.length) {
      const lowerPts: string[] = [];
      for (let index = run.length - 1; index >= 0; index--) {
        lowerPts.push(baselinePoint(x(run[index]!.time), y(run[index]!.low)));
      }
      path += `M${run.map(item => baselinePoint(x(item.time), y(item.high))).join('L')}L${lowerPts.join('L')}Z`;
    }
    run = [];
  };
  for (const row of rows) {
    const high = baselinePlotValue(row, upper), low = baselinePlotValue(row, lower);
    if (high === null || low === null) flush();
    else run.push({ time: row.time, high, low });
  }
  flush();
  return path;
}

function baselineDotsPath(rows: readonly { time: number }[], key: string, x: Scale, y: Scale): string {
  let path = '';
  for (const row of rows) {
    const value = baselinePlotValue(row, key);
    if (value !== null) {
      const at = baselinePoint(x(row.time), y(value));
      path += `M${at}L${at}`;
    }
  }
  return path;
}

function baselineFormatRow(v: number, strVal: string): string {
  const n = Number(strVal);
  const a = Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 4 });
  const b = `${n > 0 ? '+' : ''}${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)}`;
  const c = `${n > 0 ? '+' : ''}${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(n)}%`;
  const d = new Intl.NumberFormat('en-US', Math.abs(n) >= 1000 ? { maximumFractionDigits: 2 } : { maximumFractionDigits: 4 }).format(n);
  const e = `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const f = Math.round(v).toLocaleString('en-US');
  const g = `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const h = `${v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
  return `${a}|${b}|${c}|${d}|${e}|${f}|${g}|${h}`;
}

function optimizedFormatRow(v: number, strVal: string): string {
  const a = cxNum(v, 4);
  const b = formatNativeMoney(strVal, true);
  const c = formatNativePercent(strVal, true);
  const d = formatNativePrice(strVal);
  const e = mevUsd(v, 2);
  const f = formatIntegerShares(v);
  const g = vlUsd(v, 2);
  const h = formatCurrencyAmount(v, 'USDC', 2);
  return `${a}|${b}|${c}|${d}|${e}|${f}|${g}|${h}`;
}

function medianMs(runs: number, fn: () => unknown): number {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const out = fn();
    const dt = performance.now() - t0;
    if (out === undefined) throw new Error('unreachable');
    samples.push(dt);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

test('Benchmark 1: Cached Intl.NumberFormat pools across trading table & orderbook row projection', () => {
  const count = 2_000;
  const nums = Array.from({ length: count }, (_, i) => (i % 2 === 0 ? 1 : -1) * (12.3456 + (i % 997) * 1.17));
  const strs = nums.map(n => n.toFixed(4));

  // Warm up both paths with every row and validate the exact values.
  for (let i = 0; i < count; i++) {
    assert.equal(optimizedFormatRow(nums[i]!, strs[i]!), baselineFormatRow(nums[i]!, strs[i]!));
  }

  const beforeMs = medianMs(5, () => {
    let acc = 0;
    for (let i = 0; i < count; i++) acc += baselineFormatRow(nums[i]!, strs[i]!).length;
    return acc;
  });

  const afterMs = medianMs(5, () => {
    let acc = 0;
    for (let i = 0; i < count; i++) acc += optimizedFormatRow(nums[i]!, strs[i]!).length;
    return acc;
  });

  process.stderr.write(
    `[bench:intl-format-pool] 2000 rows (16k cells): reference=${beforeMs.toFixed(2)}ms current=${afterMs.toFixed(3)}ms\n`,
  );
  assert.ok(beforeMs > 0 && afterMs > 0, 'invalid reference timing');
});

test('Benchmark 2 (50,000-point SvgPlot geometry): M4 pixel-column envelope decimation + SVG path & DOM payload', () => {
  const pointCount = 50_000;
  const t0 = 1_700_000_000_000;
  const span = pointCount * 1_000;
  const rows = Array.from({ length: pointCount }, (_, i) => {
    const spike = i === 17_777 ? 45 : i === 33_333 ? -42 : 0;
    const mid = 100 + Math.sin(i * 0.013) * 8 + spike;
    return {
      time: t0 + i * 1_000,
      mid,
      upper: mid + 2.5,
      lower: mid - 2.5,
    };
  });
  const x: Scale = time => ((time - t0) / span) * 744;
  const y: Scale = val => 12 + ((160 - val) / 120) * 220;

  // Warmup
  baselineMonotonePath(rows, 'mid', x, y);
  baselineBandPath(rows, 'upper', 'lower', x, y);
  baselineDotsPath(rows, 'mid', x, y);
  linePath(rows, 'mid', x, y, false, 'monotone');
  bandPath(rows, 'upper', 'lower', x, y, false);
  dotsPath(rows, 'mid', x, y);

  const beforeMs = medianMs(5, () => {
    const p1 = baselineMonotonePath(rows, 'mid', x, y);
    const p2 = baselineBandPath(rows, 'upper', 'lower', x, y);
    const p3 = baselineDotsPath(rows, 'mid', x, y);
    return p1.length + p2.length + p3.length;
  });

  let afterChars = 0;
  let monoOut = '';
  const afterMs = medianMs(5, () => {
    const p1 = linePath(rows, 'mid', x, y, false, 'monotone');
    const p2 = bandPath(rows, 'upper', 'lower', x, y, false);
    const p3 = dotsPath(rows, 'mid', x, y);
    monoOut = p1;
    afterChars = p1.length + p2.length + p3.length;
    return afterChars;
  });

  // Cold-array measurement (fresh `rows` object identity without WeakMap hit)
  const coldRows = rows.slice();
  const coldStart = performance.now();
  const coldP1 = linePath(coldRows, 'mid', x, y, false, 'monotone');
  const coldP2 = bandPath(coldRows, 'upper', 'lower', x, y, false);
  const coldP3 = dotsPath(coldRows, 'mid', x, y);
  const coldMs = performance.now() - coldStart;
  assert.equal(coldP1.length + coldP2.length + coldP3.length, afterChars);

  const beforeChars =
    baselineMonotonePath(rows, 'mid', x, y).length
    + baselineBandPath(rows, 'upper', 'lower', x, y).length
    + baselineDotsPath(rows, 'mid', x, y).length;

  // Verify global positive & negative single-tick spikes (i=17777 -> y=222.8, i=33333 -> y=382.3) are preserved in decimated path!
  const spikeHighY = y(rows[17_777]!.mid).toFixed(1);
  const spikeLowY = y(rows[33_333]!.mid).toFixed(1);
  assert.ok(monoOut.includes(`,${spikeHighY}`), `M4 envelope must preserve positive spike y=${spikeHighY}`);
  assert.ok(monoOut.includes(`,${spikeLowY}`), `M4 envelope must preserve negative spike y=${spikeLowY}`);
  assert.equal(/NaN|Infinity/.test(monoOut), false);

  assert.equal(coldP1, monoOut);
  assert.equal(coldP2, bandPath(rows, 'upper', 'lower', x, y, false));
  assert.equal(coldP3, dotsPath(rows, 'mid', x, y));
  const domCompression = beforeChars / Math.max(afterChars, 1);
  process.stderr.write(
    `[bench:svg-plot-50k] 50k pts x 3 layers: full geometry=${beforeMs.toFixed(2)}ms (${beforeChars} chars) after(warm)=${afterMs.toFixed(3)}ms after(cold)=${coldMs.toFixed(3)}ms domPayload=${afterChars} chars (${domCompression.toFixed(1)}x reduction)\n`,
  );
  assert.ok(domCompression >= 40, `Expected >=40x SVG DOM path payload compression, got ${domCompression.toFixed(1)}x`);
});
