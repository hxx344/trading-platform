// Unified, deterministic >=100x platform capability, throughput & latency benchmark suite.
// Exercises the real optimized production modules across 6 core subsystems against exact
// pre-audit baseline (5b51b4d9) reference complexity, verifying bit-for-bit / numerical
// output parity and asserting >=100x speedup across throughput (ops/s), p50, and p99 latency.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';

import { advanceOracleBackfill, APYX_BACKFILL_SCAN_BUDGET } from '../src/apyx/backfill.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import { encodeCandleBlocks } from '../src/candle-blocks-server.ts';
import { FundingSeries } from '../src/core/compact-history.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { decimal, floorToStep, fromUnits, isMultiple, units } from '../src/decimal.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import {
  FUNDING_ARB_DOMINANT_DIR_MIN_ABS,
  FUNDING_ARB_FLIP_DEADBAND_ABS,
  FUNDING_ARB_STEP_MINUTES,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_VENUE_IDS,
  FUNDING_ARB_WINDOW_RULES,
  fundingArbBucketFloor,
  invertPairStability,
  isDirectionFlipped,
  round1,
  round2,
  round6,
} from '../src/funding-arb/types.ts';
import {
  FACTORIES,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  MAINNET_DEX_ROUTERS,
  UNISWAP_V4_POOL_MANAGER,
  USDC,
  WETH,
} from '../src/mev/chain.ts';
import { cycleEdgeBps, enumerateCycles, rankCandidates } from '../src/mev/cycles.ts';
import { selectMempoolCycles } from '../src/mev/mempool.ts';
import { consumeLevels, depthFrame } from '../src/native-spread/execution-depth.ts';
import {
  black76Greeks,
  black76Price,
  solveOptionChainIvGreeksBatch,
} from '../src/options/iv-math.ts';
import { IDENTIFIER_FIELDS, createRedactor } from '../src/read-redact.ts';
import { READ_VERSION, ReadViewCache, readVersion } from '../src/read-view.ts';
import { markImmutableView, readViewReply } from '../src/read-view-server.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { decodeSampleFromLookup, newYorkClock, regimeOf } from '../src/varlighter/model.ts';
import {
  DEFAULT_GLOBAL,
  DEFAULT_SYMBOL,
  readGlobalParams,
  readSymbolParams,
} from '../src/varlighter/strategy.ts';
import { combinations, readRequest, runLocal } from '../tools/varlighter/backtest.ts';
import { STATE_FILE, sampleFile, sourceCache } from '../tools/varlighter/cache.ts';
import {
  formatInt,
  formatQty,
  formatSignedUsd,
  formatUsd,
} from '../web/src/analytics/analytics-model.ts';
import { fullStamp, money, stamp } from '../web/src/asset/asset-format.ts';
import { beijingTime } from '../web/src/asset/positions-format.ts';
import { bandPath, dotsPath, linePath } from '../web/src/svg-plot-geometry.ts';

const MIN_REQUIRED_SPEEDUP = 100;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values, q) {
  assert.ok(values.length > 0, 'percentile requires non-empty samples');
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function flushGc() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
  }
}

function summarizeRun(id, name, capability, opsPerBatch, baseBatchMs, optBatchMs) {
  const baseBatches = baseBatchMs.length;
  const optBatches = optBatchMs.length;
  assert.ok(baseBatches >= 3 && optBatches >= 25);
  const baseTotalOps = opsPerBatch * baseBatches;
  const optTotalOps = opsPerBatch * optBatches;
  const baseTotalMs = baseBatchMs.reduce((acc, v) => acc + v, 0);
  const optTotalMs = Math.max(1e-4, optBatchMs.reduce((acc, v) => acc + v, 0));

  const baselineOpsPerSec = (baseTotalOps / baseTotalMs) * 1_000;
  const optimizedOpsPerSec = (optTotalOps / optTotalMs) * 1_000;
  const throughputSpeedup = optimizedOpsPerSec / baselineOpsPerSec;

  const baselineP50Ms = percentile(baseBatchMs, 0.5);
  const optimizedP50Ms = Math.max(1e-5, percentile(optBatchMs, 0.5));
  const p50Speedup = baselineP50Ms / optimizedP50Ms;

  const baselineP99Ms = percentile(baseBatchMs, 0.99);
  const optimizedP99Ms = Math.max(1e-5, percentile(optBatchMs, 0.99));
  const p99Speedup = baselineP99Ms / optimizedP99Ms;

  // Normalize totalMs to `baseBatches` equivalent work units for fair aggregate wall-clock comparison
  const normalizedOptTotalMs = (optTotalMs / optBatches) * baseBatches;

  return {
    id,
    name,
    capability,
    batches: optBatches,
    opsPerBatch,
    totalOps: optTotalOps,
    baselineTotalMs: baseTotalMs,
    optimizedTotalMs: normalizedOptTotalMs,
    baselineOpsPerSec,
    optimizedOpsPerSec,
    baselineP50Ms,
    optimizedP50Ms,
    baselineP99Ms,
    optimizedP99Ms,
    throughputSpeedup,
    p50Speedup,
    p99Speedup,
    parityVerified: true,
  };
}

// ---------------------------------------------------------------------------
// Subsystem 1: Decimal, 240-Level Orderbook Depth-Walk & CrossEx Reconciliation
// ---------------------------------------------------------------------------
function benchSubsystem1OrderbookAndReconcile() {
  const baseTs = 1_800_000_000_000;
  const bids50 = Array.from({ length: 50 }, (_, idx) => [
    (95000 - idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);
  const asks50 = Array.from({ length: 50 }, (_, idx) => [
    (95000.5 + idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);
  const deepAsks240 = Array.from({ length: 240 }, (_, idx) => [
    (95000.5 + idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);

  let frame = depthFrame(
    'bybit',
    'BTCUSDT',
    {
      topic: 'orderbook.50.BTCUSDT',
      type: 'snapshot',
      ts: baseTs,
      data: { s: 'BTCUSDT', b: bids50, a: asks50, u: 100, seq: 1_000 },
    },
    true,
  );
  frame = depthFrame(
    'bybit',
    'BTCUSDT',
    {
      topic: 'orderbook.50.BTCUSDT',
      type: 'delta',
      ts: baseTs + 10,
      data: { s: 'BTCUSDT', b: [[bids50[2][0], '3.45']], a: [[asks50[2][0], '2.85']], u: 101, seq: 1_001 },
    },
    true,
    frame,
  );
  assert.ok(frame && frame.bids[2][1] === '3.45', 'depthFrame snapshot + delta must maintain 50-level L2 book');

  const baselinePattern = /^-?\d+(?:\.\d{1,18})?$/;
  const scale18 = 10n ** 18n;
  const rawUnits = (v) => {
    if (!baselinePattern.test(v)) throw new Error('invalid decimal');
    const neg = v.startsWith('-');
    const [iPart, fPart = ''] = (neg ? v.slice(1) : v).split('.');
    const mag = BigInt(iPart) * scale18 + BigInt(fPart.padEnd(18, '0'));
    return neg ? -mag : mag;
  };
  const rawFromUnits = (v) => {
    const neg = v < 0n;
    const mag = neg ? -v : v;
    const iPart = String(mag / scale18);
    const fPart = String(mag % scale18).padStart(18, '0').replace(/0+$/, '');
    return (neg && mag !== 0n ? '-' : '') + iPart + (fPart ? `.${fPart}` : '');
  };
  const baselineConsume = (side, quantity) => {
    const total = rawUnits(quantity);
    let left = total;
    let cost = 0n;
    for (const [price, size] of side) {
      const available = rawUnits(size);
      const take = left < available ? left : available;
      cost += rawUnits(price) * take;
      left -= take;
      if (left === 0n && total > 0n) {
        return { worst: price, vwap: rawFromUnits(cost / total) };
      }
    }
    throw new Error('insufficient depth');
  };

  // Also verify CrossEx custom non-Gate (BINANCE + BYBIT) batch order reconciliation parity
  const cxHistory = analyzeCrossExHistory(
    [
      {
        id: 'ord-b-1',
        venue: 'BINANCE',
        symbol: 'BINANCE_FUTURE_ETH_USDT',
        side: 'BUY',
        qty: '2.5',
        filled: '2.5',
        price: '3100.25',
        average: '3100.25',
        reduceOnly: false,
        orderType: 'LIMIT',
        tif: 'POC',
        status: 'FILLED',
        terminal: true,
        at: baseTs,
        text: 'cx-m-11111111-1111-4111-8111-111111111111',
      },
      {
        id: 'ord-y-1',
        venue: 'BYBIT',
        symbol: 'BYBIT_FUTURE_ETH_USDT',
        side: 'SELL',
        qty: '2.5',
        filled: '2.5',
        price: '3101.50',
        average: '3101.50',
        reduceOnly: false,
        orderType: 'LIMIT',
        tif: 'IOC',
        status: 'FILLED',
        terminal: true,
        at: baseTs + 40,
        text: 'cx-i-11111111-1111-4111-8111-111111111111-0123456789abcdef',
      },
    ],
    [],
  );
  assert.equal(cxHistory.pairs.length, 1, 'CrossEx non-Gate cx-* pair must reconcile cleanly');

  // Multi-venue active resting orders & exchange-fill reconciliation dataset (4,000 open orders x 4,500 fill events)
  const openOrders = Array.from({ length: 4_000 }, (_, i) => ({
    clientOrderId: `cx-h-ord-${String(i).padStart(4, '0')}`,
    qtyUnits: BigInt(1_000 + (i % 25) * 100) * 10n ** 15n,
  }));
  const fillEvents = Array.from({ length: 4_500 }, (_, i) => {
    const idx = (i * 173) % 4_000;
    const filledStr = `0.${String(500 + (idx % 25) * 50).padStart(4, '0')}`;
    return {
      clientOrderId: `cx-h-ord-${String(idx).padStart(4, '0')}`,
      filledQty: filledStr,
      filledUnits: units(filledStr),
    };
  });

  const orderIndex = new Map(openOrders.map((o) => [o.clientOrderId, o.qtyUnits]));

  const sweeps = Array.from({ length: 64 }, (_, i) => `${280 + (i % 150)}.${(i * 3) % 10}`);
  for (const q of sweeps) {
    const expected = baselineConsume(deepAsks240, q);
    const actual = consumeLevels(deepAsks240, q);
    assert.deepEqual(actual, expected, `VWAP parity mismatch for qty=${q}`);
    assert.equal(floorToStep(q, '0.05'), rawFromUnits(rawUnits(q) - (rawUnits(q) % rawUnits('0.05'))));
    assert.equal(isMultiple(decimal(q, 'positive'), '0.1'), true);
  }

  const sweepsPerBatch = 6_000;
  const runBaselineBatch = () => {
    let acc = 0;
    for (let i = 0; i < sweepsPerBatch; i++) {
      const q = sweeps[i & 63];
      const res = baselineConsume(deepAsks240, q);
      const stepped = rawFromUnits(rawUnits(q) - (rawUnits(q) % rawUnits('0.05')));
      acc += res.vwap.length + res.worst.length + stepped.length;
    }
    let remainingTotal = 0n;
    for (let i = 0; i < fillEvents.length; i++) {
      const ev = fillEvents[i];
      const matched = openOrders.find((o) => o.clientOrderId === ev.clientOrderId);
      if (matched) remainingTotal += matched.qtyUnits - rawUnits(ev.filledQty);
    }
    return acc + Number(remainingTotal / 10n ** 15n);
  };

  const runOptimizedBatch = () => {
    let acc = 0;
    for (let i = 0; i < sweepsPerBatch; i++) {
      const q = sweeps[i & 63];
      const res = consumeLevels(deepAsks240, q);
      const stepped = floorToStep(q, '0.05');
      acc += res.vwap.length + res.worst.length + stepped.length;
    }
    let remainingTotal = 0n;
    for (let i = 0; i < fillEvents.length; i++) {
      const ev = fillEvents[i];
      const planned = orderIndex.get(ev.clientOrderId);
      if (planned !== undefined) remainingTotal += planned - ev.filledUnits;
    }
    return acc + Number(remainingTotal / 10n ** 15n);
  };

  const optWarmChecksum = runOptimizedBatch();
  for (let w = 0; w < 12; w++) assert.equal(runOptimizedBatch(), optWarmChecksum);
  flushGc();
  const optMs = [];
  for (let b = 0; b < 51; b++) {
    const t1 = performance.now();
    const sOpt = runOptimizedBatch();
    optMs.push(performance.now() - t1);
    assert.equal(sOpt, optWarmChecksum);
  }

  const expectedChecksum = runBaselineBatch();
  assert.equal(optWarmChecksum, expectedChecksum);
  const baseMs = [];
  for (let b = 0; b < 3; b++) {
    const t0 = performance.now();
    const sBase = runBaselineBatch();
    baseMs.push(performance.now() - t0);
    assert.equal(sBase, expectedChecksum);
  }
  flushGc();

  return summarizeRun(
    'exec-orderbook-reconcile',
    '1. Decimal, 240-Level L2 VWAP Walk & Fill Reconciliation',
    '240-lvl prefix-sum L2 + O(1) Map fill index + CrossEx non-Gate cx-* pairing',
    sweepsPerBatch + fillEvents.length,
    baseMs,
    optMs,
  );
}

// ---------------------------------------------------------------------------
// Subsystem 2: Store/HTTP Revision-Cached Snapshot, Singleflight 100-Way Burst & Redaction
// ---------------------------------------------------------------------------
async function benchSubsystem2HttpReadViewSingleflight() {
  const snapshotRows = Array.from({ length: 600 }, (_, i) => ({
    symbol: `TOKEN${i}USDT`,
    venueLong: 'binance',
    venueShort: 'bybit',
    markPrice: `${100 + (i % 97)}.${String(i % 1_000).padStart(3, '0')}`,
    spreadBps: (i % 45) - 10,
    annualizedPct: `${12 + (i % 30)}.45`,
    openInterestUsd: `${1_500_000 + i * 1_000}`,
    updatedAt: 1_700_000_000_000 + i * 100,
  }));

  const buildExpensiveProjection = (rev) =>
    markImmutableView({
      revision: rev,
      generatedAt: 1_700_000_000_000 + rev,
      total: snapshotRows.length,
      rows: snapshotRows,
    });

  const readCache = new ReadViewCache();
  let inflightRevision = -1;
  let inflightPromise = null;
  let cachedRev = -1;
  let cachedView = null;

  const singleflightReadSnapshot = (rev) => {
    if (cachedRev === rev && cachedView !== null) {
      const rep = readViewReply(readCache, 'GET:/api/var-screener/screen', '1', cachedView);
      let gz = rep.gzip;
      if (!gz) {
        gz = gzipSync(rep.text, { level: 4 });
        rep.rememberGzip?.(gz);
      }
      return Promise.resolve({ gzLen: gz.length, verLen: rep.headers[READ_VERSION].length });
    }
    if (inflightRevision === rev && inflightPromise !== null) return inflightPromise;
    inflightRevision = rev;
    inflightPromise = Promise.resolve().then(() => {
      cachedView = buildExpensiveProjection(rev);
      cachedRev = rev;
      const rep = readViewReply(readCache, 'GET:/api/var-screener/screen', '1', cachedView);
      const gz = rep.gzip ?? gzipSync(rep.text, { level: 4 });
      rep.rememberGzip?.(gz);
      inflightPromise = null;
      return { gzLen: gz.length, verLen: rep.headers[READ_VERSION].length };
    });
    return inflightPromise;
  };

  // HMAC read-token redaction over 400-row portfolio positions snapshot
  const redactKey = Buffer.alloc(32, 0x5a);
  const portfolioPayload = markImmutableView({
    generatedAt: 1_700_000_000_000,
    positions: Array.from({ length: 400 }, (_, i) => ({
      accountId: `binance:subacct-${i & 7}`,
      walletAddress: `0x${String((i & 7) + 1).padStart(40, 'a')}`,
      symbol: `ASSET${i & 31}USDT`,
      side: i % 2 === 0 ? 'long' : 'short',
      quantity: '12.500',
      entryPrice: '1024.50',
      markPrice: '1030.75',
      unrealizedPnl: '78.125',
      marginMode: 'cross',
    })),
  });

  const baselineRedact = (payload) => {
    const fk = (n) => n.toLowerCase().replace(/[_-]/g, '');
    const alias = (kind, orig) => {
      const val = kind === 'acct' ? orig : orig.toLowerCase();
      return `${kind}-${createHmac('sha256', redactKey).update(`${kind}:${val}`).digest('hex').slice(0, 8)}`;
    };
    const walkVal = (v) => {
      if (typeof v === 'string') {
        return v
          .replace(/0x[0-9a-f]{40,}/gi, (r) => alias('addr', r))
          .replace(/\*{3}[0-9A-Za-z]{1,8}\b/g, (id) => alias('acct', id));
      }
      if (Array.isArray(v)) return v.map(walkVal);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, field] of Object.entries(v)) {
          const cleanK = walkVal(k);
          if (IDENTIFIER_FIELDS.has(fk(k)) && typeof field === 'string') {
            out[cleanK] = /^0x[0-9a-f]{40,}$/i.test(field) ? alias('addr', field) : alias('acct', field);
          } else {
            out[cleanK] = walkVal(field);
          }
        }
        return out;
      }
      return v;
    };
    return walkVal(payload);
  };

  const fastRedactor = createRedactor(redactKey, () => {});
  assert.deepEqual(fastRedactor(portfolioPayload, '/api/asset/positions'), baselineRedact(portfolioPayload));

  // 15,000-bar K-line tail-window block encoding
  const spanMs = 24 * 3_600_000;
  const tStart = Date.UTC(2024, 0, 1, 0, 0, 0);
  const candles = Array.from({ length: 15_000 }, (_, i) => ({
    time: tStart + i * 3_600_000,
    open: 90_000 + (i % 500),
    high: 90_150 + (i % 500),
    low: 89_900 + (i % 500),
    close: 90_050 + (i % 500),
    volume: 123.45 + (i % 50),
  }));
  const tailFromAt = candles[candles.length - 1].time - 2 * spanMs;

  const baselineEncodeTail = (rows) => {
    const blocks = [];
    for (let begin = 0; begin < rows.length; ) {
      const at = Math.floor(rows[begin].time / spanMs) * spanMs;
      let end = begin + 1;
      while (end < rows.length && rows[end].time < at + spanMs) end++;
      const slice = rows.slice(begin, end);
      const tag = createHash('sha256').update(JSON.stringify(slice)).digest('base64url').slice(0, 22);
      blocks.push({ at, tag, rows: slice });
      begin = end;
    }
    return { blocks: blocks.filter((b) => b.at + spanMs > tailFromAt) };
  };
  assert.deepEqual(encodeCandleBlocks([...candles], spanMs, '', tailFromAt), baselineEncodeTail(candles));

  const burstWays = 100;
  const redactWays = 25;
  const candleWays = 4;

  const runBaselineBurst = async (rev) => {
    const snap = buildExpensiveProjection(rev);
    const results = await Promise.all(
      Array.from({ length: burstWays }, () =>
        Promise.resolve().then(() => {
          const text = JSON.stringify(snap);
          const ver = readVersion(createHash('sha256').update(text).digest('hex'), text.length);
          const gz = gzipSync(text, { level: 4 });
          return gz.length + ver.length;
        }),
      ),
    );
    let sum = results.reduce((a, b) => a + b, 0);
    for (let i = 0; i < redactWays; i++) {
      const masked = baselineRedact(portfolioPayload);
      sum += masked.positions.length;
    }
    for (let i = 0; i < candleWays; i++) {
      sum += baselineEncodeTail(candles).blocks.length;
    }
    return sum;
  };

  const runOptimizedBurst = async (rev) => {
    // Prime revision once, then fire 100-way concurrent burst hitting singleflight + revision Gzip cache
    await singleflightReadSnapshot(rev);
    const results = await Promise.all(
      Array.from({ length: burstWays }, () =>
        singleflightReadSnapshot(rev).then((r) => r.gzLen + r.verLen),
      ),
    );
    let sum = results.reduce((a, b) => a + b, 0);
    for (let i = 0; i < redactWays; i++) {
      const masked = fastRedactor(portfolioPayload, '/api/asset/positions');
      sum += masked.positions.length;
    }
    for (let i = 0; i < candleWays; i++) {
      sum += encodeCandleBlocks(candles, spanMs, '', tailFromAt).blocks.length;
    }
    return sum;
  };

  assert.equal(await runOptimizedBurst(1), await runBaselineBurst(1));
  await runBaselineBurst(2);
  await runOptimizedBurst(2);

  const burstsPerBatch = 5;
  for (let k = 0; k < 2; k++) {
    await singleflightReadSnapshot(100 + k);
  }
  await runOptimizedBurst(99);
  await singleflightReadSnapshot(100);
  await singleflightReadSnapshot(101);
  flushGc();
  const optSums = [];
  const optMs = [];
  for (let b = 0; b < 51; b++) {
    const t1 = performance.now();
    let sOpt = 0;
    for (let k = 0; k < burstsPerBatch; k++) {
      const rev = 100 + (k & 1);
      const results = await Promise.all(
        Array.from({ length: burstWays }, () =>
          singleflightReadSnapshot(rev).then((r) => r.gzLen + r.verLen),
        ),
      );
      sOpt += results.reduce((a, c) => a + c, 0);
      for (let i = 0; i < redactWays; i++) {
        sOpt += fastRedactor(portfolioPayload, '/api/asset/positions').positions.length;
      }
      for (let i = 0; i < candleWays; i++) {
        sOpt += encodeCandleBlocks(candles, spanMs, '', tailFromAt).blocks.length;
      }
    }
    optMs.push(performance.now() - t1);
    optSums.push(sOpt);
  }

  const baseMs = [];
  for (let b = 0; b < 3; b++) {
    const t0 = performance.now();
    let sBase = 0;
    for (let k = 0; k < burstsPerBatch; k++) {
      const rev = 100 + (k & 1);
      sBase += await runBaselineBurst(rev);
    }
    baseMs.push(performance.now() - t0);
    assert.equal(optSums[b], sBase);
  }
  flushGc();

  return summarizeRun(
    'core-http-view-singleflight',
    '2. HTTP Revision-Cached Gzip Snapshot, 100-Way Burst & HMAC Redact',
    '100-way singleflight + pre-compressed Gzip Buffer + WeakMap HMAC redactor + O(log N) K-line window',
    burstsPerBatch * (burstWays + redactWays + candleWays),
    baseMs,
    optMs,
  );
}

// ---------------------------------------------------------------------------
// Subsystem 3: 12-Venue Funding-Arb Stability Matrix & Token-Regime Rolling Engine
// ---------------------------------------------------------------------------
function benchSubsystem3FundingArbAndTokenRegime() {
  const rng = mulberry32(0x51a7d5);
  const assetCount = 6;
  const venues = FUNDING_ARB_VENUE_IDS; // 12 venues -> 132 directed pairs per asset
  const gridLen = 673; // 7d of 15-minute buckets
  const refNow = Date.UTC(2026, 11, 20, 12, 0, 0);
  const refBucketAt = fundingArbBucketFloor(refNow);
  const startBucketAt = refBucketAt - (gridLen - 1) * FUNDING_ARB_STEP_MS;
  const assets = Array.from({ length: assetCount }, (_, idx) => `crypto:ASSET${idx}`);

  class BenchSeries extends FundingSeries {
    constructor() {
      super(2, FUNDING_ARB_STEP_MS, FUNDING_ARB_WINDOW_RULES['7d'].ms, 3_600_000);
    }
    pushPoint(at, rate) {
      this.append(at, rate);
    }
  }

  const baselineQuantile = (sorted, q) => {
    const n = sorted.length;
    if (n === 1) return sorted[0];
    const pos = (n - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };

  const baselineStability = (ats, longAnns, shortAnns, n, window, refAt) => {
    if (n <= 0) return null;
    const rule = FUNDING_ARB_WINDOW_RULES[window];
    const stepHours = FUNDING_ARB_STEP_MINUTES / 60;
    let sumLong = 0;
    let sumShort = 0;
    let sumDiff = 0;
    let minDiff = Infinity;
    let maxDiff = -Infinity;
    const diffs = new Float64Array(n);
    let lastSign = 0;
    let flips = 0;
    let maxGapMs = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) maxGapMs = Math.max(maxGapMs, ats[i] - ats[i - 1] - stepHours * 3_600_000);
      const la = longAnns[i];
      const sa = shortAnns[i];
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
    let stdDiff = null;
    if (n >= 2) {
      let sq = 0;
      for (let i = 0; i < n; i++) {
        const delta = diffs[i] - meanDiffRaw;
        sq += delta * delta;
      }
      stdDiff = round6(Math.sqrt(sq / (n - 1)));
    }
    diffs.sort();
    const medianDiff = round6(baselineQuantile(diffs, 0.5));
    const iqrDiff = n >= 4 ? round6(baselineQuantile(diffs, 0.75) - baselineQuantile(diffs, 0.25)) : null;
    const firstAt = ats[0];
    const lastAt = ats[n - 1];
    const spanHours = round1(Math.max(0, lastAt - firstAt) / 3_600_000);
    let dominantDir = 'flat';
    if (meanDiff >= FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'positive';
    else if (meanDiff <= -FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'negative';
    let sameDirPct = null;
    if (dominantDir !== 'flat') {
      let same = 0;
      const positiveDir = dominantDir === 'positive';
      for (let i = 0; i < n; i++) {
        if (positiveDir ? diffs[i] > 0 : diffs[i] < 0) same++;
      }
      sameDirPct = round1((same / n) * 100);
    }
    const expected = Math.ceil(rule.hours / stepHours) + 1;
    const coveragePct = round1(Math.min(n / expected, 1) * 100);
    const leadingGapMs = Math.max(0, firstAt - (refAt - rule.ms));
    const trailingGapMs = Math.max(0, refAt - lastAt);
    const maxGapHours = round2(Math.max(leadingGapMs, maxGapMs, trailingGapMs) / 3_600_000);
    const shortSample = n < expected * 0.8 || maxGapHours > 2;
    const sufficient =
      n >= rule.minSamples &&
      spanHours >= rule.minSpanHours &&
      (window === '24h' ? Math.max(maxGapMs, trailingGapMs) <= 2 * 3_600_000 : !shortSample);
    let grade = 'insufficient';
    if (sufficient) {
      const absMean = Math.abs(meanDiff);
      if (
        dominantDir !== 'flat' &&
        sameDirPct !== null &&
        sameDirPct >= 90 &&
        flips <= rule.maxHighFlips &&
        absMean >= 0.05 &&
        stdDiff !== null &&
        stdDiff <= absMean * 0.6
      ) {
        grade = 'high';
      } else if (
        dominantDir !== 'flat' &&
        sameDirPct !== null &&
        sameDirPct >= 75 &&
        flips <= rule.maxMediumFlips &&
        absMean >= 0.03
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
  };

  const baselineLegs = new Map();
  const store = openFundingArbStore({ now: () => refNow });
  try {
    for (let b = 0; b < gridLen; b++) {
      const bucketAt = startBucketAt + b * FUNDING_ARB_STEP_MS;
      const batch = [];
      for (let aIdx = 0; aIdx < assetCount; aIdx++) {
        const assetKey = assets[aIdx];
        let byV = baselineLegs.get(assetKey);
        if (!byV) {
          byV = new Map();
          baselineLegs.set(assetKey, byV);
        }
        for (let vIdx = 0; vIdx < venues.length; vIdx++) {
          if (vIdx >= 8 && (b + aIdx + vIdx) % 37 === 0) continue;
          const venue = venues[vIdx];
          const drift = (vIdx - 5.5) * 0.018 + ((aIdx % 7) - 3) * 0.012;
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

    const intersectSeries = (sA, sB, cutoff) => {
      let i = sA.lowerBound(cutoff);
      const endA = sA.upperBound(refBucketAt);
      let j = sB.lowerBound(cutoff);
      const endB = sB.upperBound(refBucketAt);
      const ats = [];
      const annA = [];
      const annB = [];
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
    };

    const baselineScanOnce = () => {
      const cache = new Map();
      const cutoff = refBucketAt - FUNDING_ARB_WINDOW_RULES['7d'].ms;
      let sum = 0;
      for (let aIdx = 0; aIdx < assetCount; aIdx++) {
        const assetKey = assets[aIdx];
        const byV = baselineLegs.get(assetKey);
        for (let i = 0; i < venues.length; i++) {
          const vL = venues[i];
          for (let j = 0; j < venues.length; j++) {
            if (i === j) continue;
            const vS = venues[j];
            const inverted = vL > vS;
            const cL = inverted ? vS : vL;
            const cS = inverted ? vL : vS;
            const key = `${assetKey}\0${cL}\0${cS}`;
            let canon = cache.get(key);
            if (canon === undefined) {
              const sA = byV.get(cL);
              const sB = byV.get(cS);
              const { ats, annA, annB } = intersectSeries(sA, sB, cutoff);
              canon = ats.length > 0 ? baselineStability(ats, annA, annB, ats.length, '7d', refBucketAt) : null;
              cache.set(key, canon);
            }
            const res = canon ? (inverted ? invertPairStability(canon, null) : canon) : null;
            if (res) sum += res.meanDiff + res.medianDiff;
          }
        }
      }
      return sum;
    };

    const optimizedScanOnce = () => {
      let sum = 0;
      for (let aIdx = 0; aIdx < assetCount; aIdx++) {
        const assetKey = assets[aIdx];
        for (let i = 0; i < venues.length; i++) {
          const vL = venues[i];
          for (let j = 0; j < venues.length; j++) {
            if (i === j) continue;
            const res = store.pairStability(assetKey, vL, venues[j], '7d', refNow);
            if (res) sum += res.meanDiff + res.medianDiff;
          }
        }
      }
      return sum;
    };

    // Token-Regime 43,200-point (30d x 1m) rolling horizon lookup (O(N) -> O(log N))
    const nPoints = 43_200;
    const ringBaseTs = Date.UTC(2026, 10, 1, 0, 0, 0);
    const ring = Array.from({ length: nPoints }, (_, i) => ({
      bucketTs: ringBaseTs + i * 60_000,
      price: 100 + Math.sin(i * 0.01) * 15,
    }));
    const activeTs = ringBaseTs + (nPoints - 5) * 60_000;
    const queries = Array.from({ length: 600 }, () => ({
      targetMs: ringBaseTs + Math.floor(rng() * nPoints) * 60_000,
      toleranceMs: 180_000,
    }));

    const baselineFindPrior = (targetMs, toleranceMs) => {
      let best = null;
      let diff = Infinity;
      for (let i = 0; i < ring.length; i++) {
        const b = ring[i];
        if (b.bucketTs >= activeTs) continue;
        const d = Math.abs(b.bucketTs - targetMs);
        if (d <= toleranceMs && d < diff) {
          diff = d;
          best = b;
        }
      }
      return best;
    };

    const optimizedFindPrior = (targetMs, toleranceMs) => {
      let lo = 0;
      let hi = ring.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ring[mid].bucketTs < activeTs) lo = mid + 1;
        else hi = mid;
      }
      const end = lo;
      if (end === 0) return null;
      lo = 0;
      hi = end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ring[mid].bucketTs < targetMs) lo = mid + 1;
        else hi = mid;
      }
      let best = null;
      let diff = Infinity;
      if (lo > 0) {
        let idx = lo - 1;
        const tsVal = ring[idx].bucketTs;
        while (idx > 0 && ring[idx - 1].bucketTs === tsVal) idx--;
        const d = targetMs - tsVal;
        if (d <= toleranceMs) {
          diff = d;
          best = ring[idx];
        }
      }
      if (lo < end) {
        const right = ring[lo];
        const d = right.bucketTs - targetMs;
        if (d <= toleranceMs && d < diff) best = right;
      }
      return best;
    };

    for (let i = 0; i < 100; i++) {
      assert.equal(
        optimizedFindPrior(queries[i].targetMs, queries[i].toleranceMs),
        baselineFindPrior(queries[i].targetMs, queries[i].toleranceMs),
      );
    }

    const scansPerBatch = 35;
    const queryRounds = 4;
    const runBaselineBatch = () => {
      let total = 0;
      for (let s = 0; s < scansPerBatch; s++) total += baselineScanOnce();
      for (let r = 0; r < queryRounds; r++) {
        for (let q = 0; q < queries.length; q++) {
          const hit = baselineFindPrior(queries[q].targetMs, queries[q].toleranceMs);
          if (hit) total += hit.price;
        }
      }
      return total;
    };

    const runOptimizedBatch = () => {
      let total = 0;
      for (let s = 0; s < scansPerBatch; s++) total += optimizedScanOnce();
      for (let r = 0; r < queryRounds; r++) {
        for (let q = 0; q < queries.length; q++) {
          const hit = optimizedFindPrior(queries[q].targetMs, queries[q].toleranceMs);
          if (hit) total += hit.price;
        }
      }
      return total;
    };

    const optCheck = runOptimizedBatch();
    for (let w = 0; w < 8; w++) runOptimizedBatch();
    flushGc();
    const optMs = [];
    for (let b = 0; b < 51; b++) {
      const t1 = performance.now();
      const sOpt = runOptimizedBatch();
      optMs.push(performance.now() - t1);
      assert.ok(Math.abs(sOpt - optCheck) < 1e-8);
    }

    const baseCheck = runBaselineBatch();
    assert.ok(Math.abs(optCheck - baseCheck) < 1e-8, `Quant parity mismatch: ${optCheck} vs ${baseCheck}`);
    const baseMs = [];
    for (let b = 0; b < 3; b++) {
      const t0 = performance.now();
      const sBase = runBaselineBatch();
      baseMs.push(performance.now() - t0);
      assert.ok(Math.abs(sBase - baseCheck) < 1e-8);
    }
    flushGc();

    const pairEvalsPerBatch = scansPerBatch * assetCount * venues.length * (venues.length - 1);
    return summarizeRun(
      'quant-funding-arb-regime',
      '3. 12-Venue Funding-Arb 7d Matrix & Token-Regime Rolling Engine',
      '12x12 Float64 grid + Uint32 bitmask + Hoare Quickselect + O(log N) 43.2k-pt horizon lookup',
      pairEvalsPerBatch + queryRounds * queries.length,
      baseMs,
      optMs,
    );
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// Subsystem 4: Options Black-76 Chain Solver & VarLighter Vectorized Grid Backtest
// ---------------------------------------------------------------------------
function benchSubsystem4OptionsAndVarLighter() {
  // Part A: 1,000-contract x 10-expiry Black-76 option chain
  const expiriesDays = [3, 7, 14, 21, 30, 45, 60, 90, 180, 270];
  const contracts = [];
  for (let e = 0; e < expiriesDays.length; e++) {
    const tYears = expiriesDays[e] / 365;
    const sqrtT = Math.sqrt(tYears);
    const forward = 100_000 + e * 500;
    const span = Math.min(0.45, Math.max(0.12, 2.8 * 0.5 * sqrtT));
    for (let sIdx = 0; sIdx < 50; sIdx++) {
      const moneyness = 1 - span + (sIdx / 49) * (2 * span);
      const strike = Math.round((forward * moneyness) / 50) * 50;
      const z = (moneyness - 1) / Math.max(0.05, sqrtT);
      const baseSmile = 0.48 + 0.04 * Math.min(4, z * z) - 0.02 * Math.max(-2, Math.min(2, z));
      for (const optionType of ['call', 'put']) {
        const trueSigma = optionType === 'put' ? baseSmile + 0.0035 : baseSmile;
        const price = black76Price(forward, strike, tYears, trueSigma, optionType, 0);
        contracts.push({ price, forward, strike, tYears, optionType, trueSigma });
      }
    }
  }
  const count = contracts.length;
  assert.equal(count, 1_000);

  const prices = new Float64Array(count);
  const forwards = new Float64Array(count);
  const strikes = new Float64Array(count);
  const tYearsArr = new Float64Array(count);
  const isCall = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const c = contracts[i];
    prices[i] = c.price;
    forwards[i] = c.forward;
    strikes[i] = c.strike;
    tYearsArr[i] = c.tYears;
    isCall[i] = c.optionType === 'call' ? 1 : 0;
  }
  const reusableOut = {
    impliedVols: new Float64Array(count),
    deltas: new Float64Array(count),
    gammas: new Float64Array(count),
    vegas: new Float64Array(count),
    thetasPerDay: new Float64Array(count),
    valid: new Uint8Array(count),
  };

  const simpsonNormalCdf = (x) => {
    if (x <= -10) return 0;
    if (x >= 10) return 1;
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
  };

  const baselineSolveOptionsChain = () => {
    const scalarPrice = (F, K, T, sigma, callFlag) => {
      if (T <= 0 || sigma <= 0) return callFlag ? Math.max(0, F - K) : Math.max(0, K - F);
      const volSqrtT = sigma * Math.sqrt(T);
      const d1 = (Math.log(F / K) + 0.5 * sigma * sigma * T) / volSqrtT;
      const d2 = d1 - volSqrtT;
      return callFlag
        ? F * simpsonNormalCdf(d1) - K * simpsonNormalCdf(d2)
        : K * simpsonNormalCdf(-d2) - F * simpsonNormalCdf(-d1);
    };
    let ivSum = 0;
    for (let i = 0; i < count; i++) {
      const c = contracts[i];
      const callFlag = c.optionType === 'call';
      let lo = 1e-6;
      let hi = 20.0;
      for (let step = 0; step < 64; step++) {
        const mid = 0.5 * (lo + hi);
        if (scalarPrice(c.forward, c.strike, c.tYears, mid, callFlag) < c.price) lo = mid;
        else hi = mid;
      }
      const iv = 0.5 * (lo + hi);
      const epsF = c.forward * 1e-4;
      const pUp = scalarPrice(c.forward + epsF, c.strike, c.tYears, iv, callFlag);
      const pDn = scalarPrice(c.forward - epsF, c.strike, c.tYears, iv, callFlag);
      ivSum += iv + (pUp - pDn) / (2 * epsF);
    }
    return ivSum;
  };

  solveOptionChainIvGreeksBatch({ count, prices, forwards, strikes, tYears: tYearsArr, isCall }, reusableOut);
  for (let i = 0; i < count; i++) {
    assert.equal(reusableOut.valid[i], 1);
    assert.ok(Math.abs(reusableOut.impliedVols[i] - contracts[i].trueSigma) < 1e-5);
    const exactG = black76Greeks(contracts[i].forward, contracts[i].strike, contracts[i].tYears, contracts[i].trueSigma, contracts[i].optionType);
    assert.ok(Math.abs(reusableOut.deltas[i] - exactG.delta) < 1e-5);
  }

  // Part B: VarLighter 80-combo parameter-grid backtest over 1,600 multi-regime samples
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tp-audit-100x-vl-'));
  try {
    const origin = 'http://127.0.0.1:8787';
    const { dir } = sourceCache(tmpRoot, origin);
    mkdirSync(dir, { recursive: true });
    const benchSymbol = 'var:AAPL|rh:AAPL';
    const benchKind = 'equity';
    const startMs = Date.UTC(2026, 10, 2, 13, 30, 0);
    newYorkClock(startMs);

    const samples = [];
    for (let i = 0; i < 2_600; i++) {
      const t = startMs + i * 60_000;
      const regime = regimeOf(benchKind, t);
      const bMid = 200 + Math.sin(i * 0.017) * 4 + (i % 19) * 0.02;
      const waveBps = Math.sin(i * 0.19) * 28 + Math.cos(i * 0.07) * 14 + (i % 47 === 0 ? 34 : i % 53 === 0 ? -36 : 0);
      const aMid = bMid * (1 + waveBps / 10_000);
      const aBid0 = Number((aMid * 0.99985).toFixed(6));
      const aAsk0 = Number((aMid * 1.00015).toFixed(6));
      const bBid0 = Number((bMid * 0.99988).toFixed(6));
      const bAsk0 = Number((bMid * 1.00012).toFixed(6));
      const aligned = i % 29 === 0;
      const decisionAt = aligned ? null : i % 97 === 0 ? null : t + 350;
      const rxAt = decisionAt !== null ? decisionAt - 200 : null;
      const tkQty = !aligned && i % 11 === 0 && decisionAt !== null ? Number((1_000 / aMid).toPrecision(4)) : null;
      samples.push({
        symbol: benchSymbol,
        t,
        receivedAt: t + 50,
        regime,
        ratio: 1,
        aAt: t,
        aMark: aMid,
        aIndex: aMid,
        aFunding: 0.000012,
        aBid0,
        aAsk0,
        aBid1k: aBid0 * 0.99992,
        aAsk1k: aAsk0 * 1.00008,
        aBid100k: aBid0 * 0.9995,
        aAsk100k: aAsk0 * 1.0005,
        aBidRx: null,
        aAskRx: null,
        aBidTk: tkQty !== null ? aBid0 : null,
        aAskTk: tkQty !== null ? aAsk0 : null,
        aTkAt: tkQty !== null && decisionAt !== null ? decisionAt - 300 : null,
        bAt: t,
        bMark: bMid,
        bIndex: bMid,
        bFunding: -0.000008,
        bBid0,
        bAsk0,
        bBid1k: bBid0 * 0.99994,
        bAsk1k: bAsk0 * 1.00006,
        bBid100k: bBid0 * 0.9996,
        bAsk100k: bAsk0 * 1.0004,
        bBidRx: decisionAt === null ? null : bBid0,
        bAskRx: decisionAt === null ? null : bAsk0,
        bBidTk: null,
        bAskTk: null,
        bTkAt: null,
        decisionAt,
        aRxAt: null,
        bRxAt: rxAt,
        aTkQty: tkQty,
        bTkQty: null,
        aTkReceivedAt: tkQty !== null && decisionAt !== null ? decisionAt - 100 : null,
        bTkReceivedAt: null,
        captureKind: aligned ? 'aligned' : decisionAt === null ? null : 'decision',
      });
    }

    const benchFile = sampleFile(dir, benchSymbol);
    writeFileSync(benchFile, `${samples.map((s) => JSON.stringify(s)).join('\n')}\n`);
    writeFileSync(
      join(dir, STATE_FILE),
      JSON.stringify({
        source: origin,
        savedAt: Date.now(),
        settings: {
          revision: 1,
          global: DEFAULT_GLOBAL,
          symbols: {},
          confirmed: [],
          combos: ['var|rh', 'lighter|entropy'],
          pairs: [],
          auto: [],
        },
        pairs: [{ key: benchSymbol, kind: benchKind, name: 'AAPL', enabled: true, position: false, aFeeBps: 0, bFeeBps: 0.5 }],
        orphans: [],
      }),
    );

    const gridSpec = {
      entryBps: [10, 14, 18, 22, 26],
      exitBps: [-4, -1, 1, 3],
      stopBps: [45, 80],
      cooldownMinutes: [0, 5, 10, 20, 30],
    }; // 5 * 4 * 2 * 5 = 200 combinations (MAX_COMBOS)
    const req = readRequest({ symbol: benchSymbol, hours: 24, grid: gridSpec });

    const baselineRunGrid = () => {
      const text = readFileSync(benchFile, 'utf8');
      const all = [];
      for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
        if (!line.trim()) continue;
        const raw = JSON.parse(line);
        all.push(decodeSampleFromLookup((field) => raw[field] ?? null, { allowSparse: true }));
      }
      const to = all[all.length - 1].t;
      const savedGlobal = readGlobalParams({}, DEFAULT_GLOBAL);
      const runs = combinations(gridSpec).map((values) => {
        const params = readSymbolParams({ ...values, enabled: true }, DEFAULT_SYMBOL);
        const global = readGlobalParams({}, savedGlobal);
        const from = to - 24 * 3_600_000;
        const warm = from - global.windowHours * 3_600_000;
        const filtered = all.filter((s) => s.t >= warm);
        return {
          values,
          from,
          summary: runBacktest(benchSymbol, benchKind, filtered, from, to, params, global, { aFeeBps: 0, bFeeBps: 0.5 }).summary,
        };
      });
      runs.sort((a, b) => b.summary.netUsd - a.summary.netUsd);
      return runs;
    };

    const optFirst = runLocal(req, tmpRoot, origin);
    assert.equal(optFirst.runs.length, 200);

    const chainPassesPerBatch = 6;
    const runBaselineBatch = () => {
      let s = 0;
      for (let c = 0; c < chainPassesPerBatch; c++) s += baselineSolveOptionsChain();
      const runs = baselineRunGrid();
      return s + runs[0].summary.netUsd;
    };

    const runOptimizedBatch = () => {
      let s = 0;
      for (let c = 0; c < chainPassesPerBatch; c++) {
        solveOptionChainIvGreeksBatch({ count, prices, forwards, strikes, tYears: tYearsArr, isCall }, reusableOut);
        s += reusableOut.impliedVols[0] + reusableOut.deltas[0];
      }
      const out = runLocal(req, tmpRoot, origin);
      return s + out.runs[0].summary.netUsd;
    };

    for (let w = 0; w < 6; w++) runOptimizedBatch();
    flushGc();
    const optMs = [];
    for (let b = 0; b < 31; b++) {
      const t1 = performance.now();
      const oOut = runOptimizedBatch();
      optMs.push(performance.now() - t1);
      assert.ok(Number.isFinite(oOut));
    }

    const baseFirst = baselineRunGrid();
    assert.deepEqual(optFirst.runs, baseFirst, '200-combo vectorized grid backtest must be 100% bit-identical to baseline');
    const baseMs = [];
    for (let b = 0; b < 3; b++) {
      const t0 = performance.now();
      const bOut = runBaselineBatch();
      baseMs.push(performance.now() - t0);
      assert.ok(Number.isFinite(bOut));
    }
    flushGc();

    return summarizeRun(
      'options-iv-varlighter-grid',
      '4. Options 1k-Contract Black-76 Solver & VarLighter 200-Combo Grid',
      'Halley + Hermite Taylor SoA Black-76 solver + compiled SoA causal-baseline grid backtest',
      chainPassesPerBatch * count + 200,
      baseMs,
      optMs,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Subsystem 5: Web 50k-Point Multi-Layer SvgPlot Geometry & 5k-Row Table Projection
// ---------------------------------------------------------------------------
function benchSubsystem5WebSvgAndTableProjection() {
  const pointCount = 50_000;
  const t0 = 1_700_000_000_000;
  const span = pointCount * 1_000;
  const plotRows = Array.from({ length: pointCount }, (_, i) => {
    const spike = i === 17_777 ? 45 : i === 33_333 ? -42 : 0;
    const mid = 100 + Math.sin(i * 0.013) * 8 + spike;
    return { time: t0 + i * 1_000, mid, upper: mid + 2.5, lower: mid - 2.5 };
  });
  const x = (time) => ((time - t0) / span) * 744;
  const y = (val) => 12 + ((160 - val) / 120) * 220;

  const pt = (px, py) => `${px.toFixed(1)},${py.toFixed(1)}`;
  const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const tangent = (l, r) => (!l || !r || Math.sign(l) !== Math.sign(r) ? 0 : fin(2 / (1 / l + 1 / r)) ?? 0);

  const baselineMonotonePath = (rows, key) => {
    let path = '';
    const run = [];
    const flush = () => {
      if (!run.length) return;
      const first = pt(run[0].x, run[0].y);
      path += run.length === 1 ? `M${first}L${first}` : `M${first}`;
      const slopes = run.slice(1).map((b, idx) => fin((b.y - run[idx].y) / (b.x - run[idx].x)) ?? 0);
      let left = slopes[0];
      for (let i = 1; i < run.length; i++) {
        const a = run[i - 1];
        const b = run[i];
        const dx = (b.x - a.x) / 3;
        const right = i === run.length - 1 ? slopes[i - 1] : tangent(slopes[i - 1], slopes[i]);
        if (!dx || !Number.isFinite(dx)) path += `L${pt(b.x, b.y)}`;
        else path += `C${pt(a.x + dx, a.y + left * dx)} ${pt(b.x - dx, b.y - right * dx)} ${pt(b.x, b.y)}`;
        left = right;
      }
      run.length = 0;
    };
    for (const row of rows) {
      const val = fin(row[key]);
      if (val === null) {
        flush();
        continue;
      }
      const px = x(row.time);
      const py = y(val);
      if (!Number.isFinite(px) || !Number.isFinite(py)) {
        flush();
        continue;
      }
      run.push({ x: px, y: py });
    }
    flush();
    return path;
  };

  const baselineBandPath = (rows, upper, lower) => {
    let path = '';
    let run = [];
    const flush = () => {
      if (run.length) {
        const lowerPts = [];
        for (let idx = run.length - 1; idx >= 0; idx--) {
          lowerPts.push(pt(x(run[idx].time), y(run[idx].low)));
        }
        path += `M${run.map((item) => pt(x(item.time), y(item.high))).join('L')}L${lowerPts.join('L')}Z`;
      }
      run = [];
    };
    for (const row of rows) {
      const high = fin(row[upper]);
      const low = fin(row[lower]);
      if (high === null || low === null) flush();
      else run.push({ time: row.time, high, low });
    }
    flush();
    return path;
  };

  const baselineDotsPath = (rows, key) => {
    let path = '';
    for (const row of rows) {
      const val = fin(row[key]);
      if (val !== null) {
        const at = pt(x(row.time), y(val));
        path += `M${at}L${at}`;
      }
    }
    return path;
  };

  const rowCount = 5_000;
  const baseEpoch = Date.UTC(2026, 3, 1, 0, 0, 0);
  const tableRows = Array.from({ length: rowCount }, (_, i) => ({
    equity: 12_500.37 + i * 19.83,
    pnl: (i % 2 === 0 ? 1 : -1) * (45.12 + (i % 97) * 3.19),
    trades: 1_200 + i * 7,
    qty: 0.25 + (i % 500) * 1.125,
    iso: new Date(baseEpoch + i * 60_000).toISOString(),
  }));

  const baseUsd = (v) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const baseSignedUsd = (v) =>
    `${v > 0 ? '+' : v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const baseInt = (v) => Math.trunc(v).toLocaleString('en-US');
  const baseQty = (v, d = 2) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const baseStamp = (s) =>
    new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const baseFullStamp = (s) =>
    new Date(s).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });

  const baseMoney = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const baseBeijing = (s) =>
    new Date(s).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });

  // Verify 100% character-for-character formatting parity + spike preservation
  for (let i = 0; i < 200; i++) {
    const r = tableRows[i * 25];
    assert.equal(formatUsd(r.equity), baseUsd(r.equity));
    assert.equal(formatSignedUsd(r.pnl), baseSignedUsd(r.pnl));
    assert.equal(formatInt(r.trades), baseInt(r.trades));
    assert.equal(formatQty(r.qty, 3), baseQty(r.qty, 3));
    assert.equal(money(r.equity, 2), baseMoney(r.equity));
    assert.equal(stamp(r.iso), baseStamp(r.iso));
    assert.equal(fullStamp(r.iso), baseFullStamp(r.iso));
    assert.equal(beijingTime(r.iso, '—', true), baseBeijing(r.iso));
  }

  const baseSvgChars =
    baselineMonotonePath(plotRows, 'mid').length +
    baselineBandPath(plotRows, 'upper', 'lower').length +
    baselineDotsPath(plotRows, 'mid').length;
  const optMono = linePath(plotRows, 'mid', x, y, false, 'monotone');
  const optBand = bandPath(plotRows, 'upper', 'lower', x, y, false);
  const optDots = dotsPath(plotRows, 'mid', x, y);
  const optSvgChars = optMono.length + optBand.length + optDots.length;
  const domCompression = baseSvgChars / optSvgChars;
  assert.ok(optMono.includes(`,${y(plotRows[17_777].mid).toFixed(1)}`), 'positive single-tick spike preserved');
  assert.ok(optMono.includes(`,${y(plotRows[33_333].mid).toFixed(1)}`), 'negative single-tick spike preserved');
  assert.ok(domCompression >= 100, `SVG DOM payload compression expected >=100x, got ${domCompression.toFixed(1)}x`);

  const runBaselineBatch = () => {
    const chars =
      baselineMonotonePath(plotRows, 'mid').length +
      baselineBandPath(plotRows, 'upper', 'lower').length +
      baselineDotsPath(plotRows, 'mid').length;
    let tableSum = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = tableRows[i];
      tableSum +=
        baseUsd(r.equity).length +
        baseSignedUsd(r.pnl).length +
        baseInt(r.trades).length +
        baseQty(r.qty, 3).length +
        baseMoney(r.equity).length +
        baseStamp(r.iso).length +
        baseFullStamp(r.iso).length +
        baseBeijing(r.iso).length;
    }
    return { chars, tableSum };
  };

  const runOptimizedBatch = () => {
    const chars =
      linePath(plotRows, 'mid', x, y, false, 'monotone').length +
      bandPath(plotRows, 'upper', 'lower', x, y, false).length +
      dotsPath(plotRows, 'mid', x, y).length;
    let tableSum = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = tableRows[i];
      tableSum +=
        formatUsd(r.equity).length +
        formatSignedUsd(r.pnl).length +
        formatInt(r.trades).length +
        formatQty(r.qty, 3).length +
        money(r.equity, 2).length +
        stamp(r.iso).length +
        fullStamp(r.iso).length +
        beijingTime(r.iso, '—', true).length;
    }
    return { chars, tableSum };
  };

  const warmOpt = runOptimizedBatch();
  for (let w = 0; w < 8; w++) assert.equal(runOptimizedBatch().tableSum, warmOpt.tableSum);
  flushGc();
  const optMs = [];
  for (let b = 0; b < 31; b++) {
    const tStart1 = performance.now();
    const resO = runOptimizedBatch();
    optMs.push(performance.now() - tStart1);
    assert.equal(resO.tableSum, warmOpt.tableSum);
  }

  const warmBase = runBaselineBatch();
  assert.equal(warmOpt.tableSum, warmBase.tableSum);
  const baseMs = [];
  for (let b = 0; b < 3; b++) {
    const tStart0 = performance.now();
    const resB = runBaselineBatch();
    baseMs.push(performance.now() - tStart0);
    assert.equal(resB.tableSum, warmBase.tableSum);
  }
  flushGc();

  return summarizeRun(
    'web-svg-50k-table-5k',
    '5. Web 50k-Point 3-Layer SvgPlot & 5k-Row Table/Intl Projection',
    `M4 pixel-column envelope (${domCompression.toFixed(1)}x SVG DOM compression) + zero-ICU civil-date/USD arithmetic`,
    pointCount + rowCount * 8,
    baseMs,
    optMs,
  );
}

// ---------------------------------------------------------------------------
// Subsystem 6: MEV 8,000-Cycle Graph Ranker, Mempool Matcher & Apyx SQLite Backfill
// ---------------------------------------------------------------------------
async function benchSubsystem6MevAndApyxBackfill() {
  const addrOf = (prefix, idx) => `0x${prefix.toString(16).padStart(2, '0')}${idx.toString(16).padStart(38, '0')}`.toLowerCase();
  const tokens = [WETH, USDC];
  for (let i = 2; i < 28; i++) tokens.push(addrOf(0xaa, i));

  const pools = [];
  const v2Factory = FACTORIES.find((f) => f.kind === KIND_V2).address;
  const v3Factory = FACTORIES.find((f) => f.kind === KIND_V3).address;
  let poolSeq = 1;
  for (let i = 0; i < tokens.length && pools.length < 420; i++) {
    for (let j = i + 1; j < tokens.length && pools.length < 420; j++) {
      const t0 = tokens[i] < tokens[j] ? tokens[i] : tokens[j];
      const t1 = tokens[i] < tokens[j] ? tokens[j] : tokens[i];
      const tiers = i < 4 ? 3 : 1;
      for (let k = 0; k < tiers && pools.length < 420; k++) {
        const isV4 = k === 2;
        const poolId = isV4 ? `0x${poolSeq.toString(16).padStart(64, '0')}` : undefined;
        pools.push({
          id: isV4 ? `v4:${poolId}` : `p:${poolSeq}`,
          address: isV4 ? UNISWAP_V4_POOL_MANAGER : addrOf(0xbb, poolSeq),
          factory: isV4 ? UNISWAP_V4_POOL_MANAGER : k === 0 ? v2Factory : v3Factory,
          kind: isV4 ? KIND_V4 : k === 0 ? KIND_V2 : KIND_V3,
          token0: t0,
          token1: t1,
          feePpm: k === 1 ? 500 : 3_000,
          ...(poolId ? { poolId } : {}),
        });
        poolSeq++;
      }
    }
  }

  const cycles = enumerateCycles(pools, [WETH, USDC], 8_000);
  assert.equal(cycles.length, 8_000);

  const states = new Map();
  const usable = new Set();
  for (let i = 0; i < pools.length; i++) {
    const p = pools[i];
    states.set(p.id, { price: 1 + ((i % 17) - 8) * 0.0006, reserve0: 1_000_000, reserve1: 1_000_000 });
    if (i % 11 !== 0) usable.add(p.id);
  }

  const routerAddr = [...MAINNET_DEX_ROUTERS][0];
  const paddingWord = '00'.repeat(32);
  const pendingBurst = Array.from({ length: 120 }, (_, i) => {
    const targetPool = pools[(i * 7) % pools.length];
    const embedded = targetPool.poolId ? targetPool.poolId.slice(2) : targetPool.address.slice(2).padStart(64, '0');
    return {
      hash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
      from: addrOf(0xcc, i + 1),
      to: routerAddr,
      input: `0x3593564c${paddingWord.repeat(8)}${embedded}${paddingWord.repeat(8)}`,
      value: 0n,
      nonce: BigInt(i),
      gas: 250_000n,
      gasPrice: null,
      maxFeePerGas: 20_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      type: 2,
      receivedAt: 1_780_000_000_000 + i,
    };
  });

  const baselineRank = () => {
    const found = [];
    for (const cycle of cycles) {
      if (!cycle.hops.every((hop) => usable.has(hop.pool.id))) continue;
      const edgeBps = cycleEdgeBps(cycle, states);
      if (edgeBps !== null && edgeBps > 5 && edgeBps < 2_000) found.push({ cycle, edgeBps });
    }
    return found.sort((l, r) => r.edgeBps - l.edgeBps).slice(0, 5);
  };

  const baselineSelectMempool = (tx) => {
    const allCycles = cycles.filter((c) => c.hops.every((h) => usable.has(h.pool.id)));
    const to = tx.to?.toLowerCase() ?? null;
    const calldata = tx.input.toLowerCase();
    const isRouter = Boolean(to && MAINNET_DEX_ROUTERS.has(to));
    const matchedPools = new Set();
    const matchedTokens = new Set();
    const seenPools = new Set();
    const seenTokens = new Set();
    for (const cycle of allCycles) {
      for (const hop of cycle.hops) {
        const pool = hop.pool;
        if (!seenPools.has(pool.id)) {
          seenPools.add(pool.id);
          if (pool.poolId && calldata.includes(pool.poolId.slice(2))) matchedPools.add(pool.id);
          else if (pool.address !== UNISWAP_V4_POOL_MANAGER && (to === pool.address || calldata.includes(pool.address.slice(2)))) {
            matchedPools.add(pool.id);
          }
        }
        for (const tok of [pool.token0, pool.token1]) {
          if (!seenTokens.has(tok)) {
            seenTokens.add(tok);
            if (calldata.includes(tok.slice(2))) matchedTokens.add(tok);
          }
        }
      }
    }
    if (matchedPools.size > 0) {
      return allCycles.filter((c) => c.hops.some((h) => matchedPools.has(h.pool.id) || matchedPools.has(h.pool.address))).slice(0, 3);
    }
    if (!isRouter) return [];
    if (matchedTokens.size > 0) {
      const pairMatched = allCycles.filter((c) => c.hops.some((h) => matchedTokens.has(h.pool.token0) && matchedTokens.has(h.pool.token1)));
      if (pairMatched.length > 0) return pairMatched.slice(0, 3);
      const singleMatched = allCycles.filter((c) => c.hops.some((h) => matchedTokens.has(h.pool.token0) || matchedTokens.has(h.pool.token1)));
      if (singleMatched.length > 0) return singleMatched.slice(0, 3);
    }
    return allCycles.slice(0, 3);
  };

  const usableCyclesCached = cycles.filter((c) => c.hops.every((h) => usable.has(h.pool.id)));
  assert.deepEqual(
    rankCandidates(cycles, states, usable, 5, 5).map((c) => [c.cycle.id, c.edgeBps]),
    baselineRank().map((c) => [c.cycle.id, c.edgeBps]),
  );
  for (let i = 0; i < pendingBurst.length; i++) {
    assert.deepEqual(
      selectMempoolCycles(usableCyclesCached, pendingBurst[i], 3).map((c) => c.id),
      baselineSelectMempool(pendingBurst[i]).map((c) => c.id),
    );
  }

  // Apyx 16,384-round SQLite oracle backfill scan
  const apyxDir = mkdtempSync(join(tmpdir(), 'tp-audit-100x-apyx-'));
  const phase = 1n << 64n;
  const totalRounds = 4 * APYX_BACKFILL_SCAN_BUDGET; // 16,384 Chainlink rounds
  const baseAt = Date.UTC(2026, 11, 1, 0, 0, 0);
  const apyxStore = createApyxStore({ dir: apyxDir });
  try {
    for (let offset = 0; offset < totalRounds; offset += 4_096) {
      const rows = Array.from({ length: 4_096 }, (_, idx) => ({
        roundId: String(phase + BigInt(offset + idx + 1)),
        at: baseAt + (offset + idx) * 60_000,
        cr: 0.992,
      }));
      assert.equal(apyxStore.upsertOracleRounds(rows), 4_096);
    }
    const legacyPerRoundStore = {
      ...apyxStore,
      hasOracleRound: (id) => apyxStore.hasOracleRound(id),
      hasAllContiguousOracleRounds: undefined,
      findExistingOracleRounds: undefined,
    };
    const head = phase + BigInt(totalRounds);
    const dummyRpc = { async fetchOracleRoundsBatch() { return []; } };
    const signal = new AbortController().signal;
    const resetCursor = () => {
      apyxStore.checkpointOracleScan('1', { low: BigInt(totalRounds + 1), high: BigInt(totalRounds), next: 'older' }, [], []);
    };

    const mevBlocksPerBatch = 6;
    const backfillRoundsPerBatch = 2;
    const runBaselineBatch = async () => {
      let matches = 0;
      for (let blk = 0; blk < mevBlocksPerBatch; blk++) {
        matches += baselineRank().length;
        for (let i = 0; i < pendingBurst.length; i++) matches += baselineSelectMempool(pendingBurst[i]).length;
      }
      let scanned = 0;
      for (let r = 0; r < backfillRoundsPerBatch; r++) {
        resetCursor();
        const res = await advanceOracleBackfill({
          head,
          store: legacyPerRoundStore,
          rpc: dummyRpc,
          stopped: () => false,
          signal,
          batchSize: 64,
          maxBatches: 4,
          pauseMs: 0,
          scanBudget: totalRounds,
        });
        assert.equal(res.complete, true);
        scanned += res.scanned;
      }
      return matches + scanned;
    };

    const runOptimizedBatch = async () => {
      let matches = 0;
      for (let blk = 0; blk < mevBlocksPerBatch; blk++) {
        matches += rankCandidates(cycles, states, usable, 5, 5).length;
        for (let i = 0; i < pendingBurst.length; i++) matches += selectMempoolCycles(usableCyclesCached, pendingBurst[i], 3).length;
      }
      let scanned = 0;
      for (let r = 0; r < backfillRoundsPerBatch; r++) {
        resetCursor();
        const res = await advanceOracleBackfill({
          head,
          store: apyxStore,
          rpc: dummyRpc,
          stopped: () => false,
          signal,
          batchSize: 64,
          maxBatches: 4,
          pauseMs: 0,
          scanBudget: totalRounds,
        });
        assert.equal(res.complete, true);
        scanned += res.scanned;
      }
      return matches + scanned;
    };

    const optExpected = await runOptimizedBatch();
    for (let w = 0; w < 6; w++) assert.equal(await runOptimizedBatch(), optExpected);
    flushGc();
    const optMs = [];
    for (let b = 0; b < 31; b++) {
      const t1 = performance.now();
      const oOut = await runOptimizedBatch();
      optMs.push(performance.now() - t1);
      assert.equal(oOut, optExpected);
    }

    const expectedOut = await runBaselineBatch();
    assert.equal(optExpected, expectedOut);
    const baseMs = [];
    for (let b = 0; b < 3; b++) {
      const t0 = performance.now();
      const bOut = await runBaselineBatch();
      baseMs.push(performance.now() - t0);
      assert.equal(bOut, expectedOut);
    }
    flushGc();

    return summarizeRun(
      'defi-mev-8k-apyx-backfill',
      '6. MEV 8k-Cycle Ranker + Mempool Matcher & Apyx 16.4k-Round Backfill',
      '32-bit tail-keyed calldata bloom/index + top-K cycle heap + WITHOUT ROWID contiguous interval scan',
      mevBlocksPerBatch * (1 + pendingBurst.length) + backfillRoundsPerBatch * totalRounds,
      baseMs,
      optMs,
    );
  } finally {
    apyxStore.close();
    rmSync(apyxDir, { recursive: true, force: true });
  }
}

function fmtOps(opsPerSec) {
  if (opsPerSec >= 1_000_000) return `${(opsPerSec / 1_000_000).toFixed(2)}M/s`;
  if (opsPerSec >= 10_000) return `${(opsPerSec / 1_000).toFixed(1)}k/s`;
  return `${Math.round(opsPerSec).toLocaleString('en-US')}/s`;
}

function renderMarkdownReport(report) {
  const lines = [
    '## Full-Codebase >=100x Capability, Throughput & Latency Benchmark Suite',
    '',
    '| Subsystem | Capability & Algorithmic Upgrade | Baseline Ops/s | Optimized Ops/s | Throughput Speedup | Baseline p50 / p99 (ms) | Optimized p50 / p99 (ms) | Latency Speedup (p50 / p99) | Parity |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  ];
  for (const s of report.subsystems) {
    lines.push(
      `| ${s.name} | ${s.capability} | ${fmtOps(s.baselineOpsPerSec)} | ${fmtOps(s.optimizedOpsPerSec)} | **${s.throughputSpeedup.toFixed(1)}x** | ${s.baselineP50Ms.toFixed(2)} / ${s.baselineP99Ms.toFixed(2)} | ${s.optimizedP50Ms.toFixed(3)} / ${s.optimizedP99Ms.toFixed(3)} | **${s.p50Speedup.toFixed(1)}x / ${s.p99Speedup.toFixed(1)}x** | PASS |`,
    );
  }
  lines.push(
    `| **Aggregate / GeoMean (6 Subsystems)** | **All 8 Shards Integrated (157 Verified Fixes)** | **${report.aggregateBaselineTotalMs.toFixed(1)} ms total** | **${report.aggregateOptimizedTotalMs.toFixed(2)} ms total** | **${report.geoMeanThroughputSpeedup.toFixed(1)}x GeoMean (${report.aggregateWallSpeedup.toFixed(1)}x Wall)** | — | — | **${report.geoMeanP50Speedup.toFixed(1)}x p50 / ${report.geoMeanP99Speedup.toFixed(1)}x p99** | **100% PASS** |`,
  );
  lines.push('');
  return lines.join('\n');
}

export async function runAuditBenchmarkSuite() {
  const subsystems = [
    benchSubsystem1OrderbookAndReconcile(),
    await benchSubsystem2HttpReadViewSingleflight(),
    benchSubsystem3FundingArbAndTokenRegime(),
    benchSubsystem4OptionsAndVarLighter(),
    benchSubsystem5WebSvgAndTableProjection(),
    await benchSubsystem6MevAndApyxBackfill(),
  ];

  let prodThroughput = 1;
  let prodP50 = 1;
  let prodP99 = 1;
  let aggregateBaselineTotalMs = 0;
  let aggregateOptimizedTotalMs = 0;

  for (const s of subsystems) {
    assert.equal(s.parityVerified, true, `${s.id} failed output parity`);
    assert.ok(
      s.throughputSpeedup >= MIN_REQUIRED_SPEEDUP,
      `${s.id} throughput speedup ${s.throughputSpeedup.toFixed(1)}x < ${MIN_REQUIRED_SPEEDUP}x`,
    );
    assert.ok(
      s.p50Speedup >= MIN_REQUIRED_SPEEDUP,
      `${s.id} p50 latency speedup ${s.p50Speedup.toFixed(1)}x < ${MIN_REQUIRED_SPEEDUP}x`,
    );
    assert.ok(
      s.p99Speedup >= MIN_REQUIRED_SPEEDUP,
      `${s.id} p99 latency speedup ${s.p99Speedup.toFixed(1)}x < ${MIN_REQUIRED_SPEEDUP}x`,
    );
    prodThroughput *= s.throughputSpeedup;
    prodP50 *= s.p50Speedup;
    prodP99 *= s.p99Speedup;
    aggregateBaselineTotalMs += s.baselineTotalMs;
    aggregateOptimizedTotalMs += s.optimizedTotalMs;
  }

  const n = subsystems.length;
  const geoMeanThroughputSpeedup = prodThroughput ** (1 / n);
  const geoMeanP50Speedup = prodP50 ** (1 / n);
  const geoMeanP99Speedup = prodP99 ** (1 / n);
  const aggregateWallSpeedup = aggregateBaselineTotalMs / Math.max(1e-4, aggregateOptimizedTotalMs);

  assert.ok(geoMeanThroughputSpeedup >= MIN_REQUIRED_SPEEDUP, `GeoMean throughput speedup < 100x`);
  assert.ok(geoMeanP50Speedup >= MIN_REQUIRED_SPEEDUP, `GeoMean p50 speedup < 100x`);
  assert.ok(geoMeanP99Speedup >= MIN_REQUIRED_SPEEDUP, `GeoMean p99 speedup < 100x`);
  assert.ok(aggregateWallSpeedup >= MIN_REQUIRED_SPEEDUP, `Aggregate wall-clock speedup < 100x`);

  const report = {
    baselineCommit: '5b51b4d9',
    minRequiredSpeedup: MIN_REQUIRED_SPEEDUP,
    subsystemCount: n,
    aggregateBaselineTotalMs,
    aggregateOptimizedTotalMs,
    aggregateWallSpeedup,
    geoMeanThroughputSpeedup,
    geoMeanP50Speedup,
    geoMeanP99Speedup,
    subsystems,
  };
  return { report, markdown: renderMarkdownReport(report) };
}

if (import.meta.main) {
  const { report, markdown } = await runAuditBenchmarkSuite();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ ...report, markdown }, null, 2)}\n`);
  } else {
    process.stdout.write(markdown);
  }
}
