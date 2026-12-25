// Offline microbenchmarks. Use a trusted, clean checkout of v0.345.1 with
// dependencies installed. --read-view-only also accepts v0.346.1 for gzip hits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';
import { FUNDING_ARB_STEP_MS, FUNDING_ARB_VENUE_IDS, fundingArbBucketFloor, round6 } from '../src/funding-arb/types.ts';
import { FACTORIES, KIND_V2, KIND_V3, KIND_V4, MAINNET_DEX_ROUTERS, UNISWAP_V4_POOL_MANAGER, USDC, WETH } from '../src/mev/chain.ts';
import { black76Greeks, black76Price, solveOptionChainIvGreeksBatch } from '../src/options/iv-math.ts';
import { newYorkClock, regimeOf } from '../src/varlighter/model.ts';
import { DEFAULT_GLOBAL } from '../src/varlighter/strategy.ts';
import { readRequest } from '../tools/varlighter/backtest.ts';
import { STATE_FILE, sampleFile, sourceCache } from '../tools/varlighter/cache.ts';

const auditBaseline = 'ad9a472061cf3b80eff54d8d42ad6ad0a13610ae';
const readViewBaseline = '524e52257fcef04ea1f3110758a1a8ac2da67927';
const root = resolve(import.meta.dirname, '..');
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);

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

export function summarize(samplesMs, opsPerBatch) {
  assert.ok(samplesMs.length > 0 && samplesMs.every(ms => Number.isFinite(ms) && ms > 0));
  const totalMs = samplesMs.reduce((sum, ms) => sum + ms, 0);
  return {
    samplesMs, totalMs, opsPerSecond: samplesMs.length * opsPerBatch * 1000 / totalMs,
    p50Ms: percentile(samplesMs, 0.5),
    p99Ms: samplesMs.length >= 100 ? percentile(samplesMs, 0.99) : null,
  };
}

// Setup, input resets and validation are outside the timers. Warm up both versions
// equally. Alternate AB/BA, never select the fastest sample or discard slow ones.
export async function measure({ id, ops, setup, verify, scope = 'module' }, dirs, batches) {
  const runs = [], samples = dirs.map(() => []);
  try {
    for (const dir of dirs) runs.push(await setup(dir));
    const expected = [];
    for (let batch = -2; batch < batches; batch++) {
      const order = [...runs.keys()];
      if (batch % 2) order.reverse();
      for (const index of order) {
        const run = runs[index];
        run.prepare?.();
        const start = performance.now();
        const result = await run.execute();
        const elapsed = performance.now() - start;
        if (batch >= 0) samples[index].push(elapsed);
        if (batch === -2) {
          verify(result);
          expected[index] = structuredClone(result);
        } else assert.deepEqual(result, expected[index], id + ' output changed between iterations');
      }
      if (batch === -2 && runs.length === 2 && scope !== 'lossy-svg') {
        assert.deepEqual(expected[0], expected[1], id + ' differs across checkouts');
      }
    }
    const current = summarize(samples[0], ops);
    const baseline = samples.length === 2 ? summarize(samples[1], ops) : null;
    const comparable = baseline !== null && scope !== 'lossy-svg';
    return {
      id, scope, opsPerBatch: ops, current, baseline,
      validation: scope === 'lossy-svg' ? 'geometry-invariants' : comparable ? 'deep-equal' : 'fixture-and-repeatability',
      medianSpeedup: comparable ? baseline.p50Ms / current.p50Ms : null,
    };
  } finally {
    for (const run of runs) run.close?.();
  }
}

function orderbook() {
  const deepAsks240 = Array.from({ length: 240 }, (_, idx) => [
    (95000.5 + idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);
  const sweeps = Array.from({ length: 64 }, (_, i) => `${280 + (i % 150)}.${(i * 3) % 10}`);
  return {
    id: 'depth-vwap', ops: sweeps.length,
    async setup(dir) {
      const { consumeLevels } = await load(dir, 'src/native-spread/execution-depth.ts');
      const levels = structuredClone(deepAsks240);
      return { execute: () => sweeps.map(q => consumeLevels(levels, q)) };
    },
    verify(results) {
      assert.equal(results.length, sweeps.length);
      assert.ok(results.every(r => Number(r.vwap) > 95000 && Number(r.worst) >= Number(r.vwap)));
    },
  };
}

// Measure the negotiated module reply, excluding HTTP and compression. '1'
// requests a full body. Only a matching client version can receive a 204.
export function readView(mode, pairedGzip = false) {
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
  const ops = 100_000;
  const rotation = mode === '204-rotate';
  const unchanged = mode === '204' || rotation, zipped = mode === 'gzip';
  // Keep the gzip version separate even across repeated runs in one process.
  const body = zipped ? { rows: snapshotRows, compressed: true } : { rows: snapshotRows };
  const expected = JSON.stringify(body);
  return {
    id: 'read-view-' + mode, ops,
    scope: zipped && !pairedGzip ? 'standalone' : 'module',
    async setup(dir) {
      const { markImmutableView, readViewReply } = await load(dir, 'src/read-view-server.ts');
      const { ReadViewCache, READ_VERSION, READ_BASE } = await load(dir, 'src/read-view.ts');
      const cache = new ReadViewCache();
      const status = unchanged ? 204 : 200;
      // Rotate eight independent keys and versions as a control for the single-key LRU path.
      const cases = Array.from({ length: rotation ? 8 : 1 }, (_, index) => {
        const payload = rotation ? { ...body, page: index } : body;
        const view = markImmutableView(structuredClone(payload));
        const key = 'GET:/api/var-screener/screen?page=' + index;
        const first = readViewReply(cache, key, '1', view);
        assert.equal(first.status, 200);
        assert.equal(first.text, JSON.stringify(payload));
        const version = first.headers[READ_VERSION];
        assert.ok(version);
        const known = unchanged ? version : '1';
        const compressed = zipped ? gzipSync(first.text, { level: 4 }) : undefined;
        if (compressed) first.rememberGzip(compressed);
        return { view, key, version, known, compressed, text: unchanged ? '' : first.text };
      });
      const versions = cases.map(c => c.version);
      assert.equal(new Set(versions).size, cases.length);
      return { execute() {
        let reply;
        for (let i = 0; i < ops; i++) {
          const { view, key, version, known, compressed, text } = cases[i % cases.length];
          reply = readViewReply(cache, key, known, view);
          if (reply.status !== status || reply.text !== text || reply.headers[READ_VERSION] !== version
            || reply.headers[READ_BASE] !== undefined || reply.gzip !== compressed) {
            throw new Error('Unexpected negotiated read view at iteration ' + i);
          }
        }
        // Compare all negotiated versions across checkouts, including earlier keys in the rotation.
        return { versions, status: reply.status, text: reply.text, headers: reply.headers,
          gzip: reply.gzip && new Uint8Array(reply.gzip.buffer, reply.gzip.byteOffset, reply.gzip.length) };
      } };
    },
    verify(result) {
      assert.equal(result.status, unchanged ? 204 : 200);
      assert.equal(result.text, unchanged ? '' : expected);
      if (zipped) assert.equal(gunzipSync(result.gzip).toString(), expected);
      else assert.equal(result.gzip, undefined);
    },
  };
}

function candleWindow(cold) {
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
  return {
    id: cold ? 'candles-new-source' : 'candles-warm', ops: 1,
    async setup(dir) {
      const { encodeCandleBlocks } = await load(dir, 'src/candle-blocks-server.ts');
      let rows = structuredClone(candles);
      return {
        prepare() { if (cold) rows = candles.map(row => ({ ...row })); },
        execute: () => encodeCandleBlocks(rows, spanMs, '', tailFromAt),
      };
    },
    verify({ blocks }) {
      assert.deepEqual(blocks.flatMap(block => block.rows), candles.filter(c => c.time >= Math.floor(tailFromAt / spanMs) * spanMs));
    },
  };
}

function funding(cold) {
  const rng = mulberry32(0x51a7d5);
  const assetCount = 6;
  const venues = FUNDING_ARB_VENUE_IDS.slice(0, 12); // 12 core perp venues (v0.345.1 baseline) -> 132 directed pairs per asset
  const gridLen = 673; // 7d of 15-minute buckets
  const refNow = Date.UTC(2026, 11, 20, 12, 0, 0);
  const refBucketAt = fundingArbBucketFloor(refNow);
  const startBucketAt = refBucketAt - (gridLen - 1) * FUNDING_ARB_STEP_MS;
  const assets = Array.from({ length: assetCount }, (_, idx) => `crypto:ASSET${idx}`);
  const batches = [];
  for (let b = 0; b < gridLen; b++) {
    const batch = [];
    for (const [aIdx, assetKey] of assets.entries()) {
      for (const [vIdx, venue] of venues.entries()) {
        if (vIdx >= 8 && (b + aIdx + vIdx) % 37 === 0) continue;
        const drift = (vIdx - 5.5) * 0.018 + ((aIdx % 7) - 3) * 0.012;
        const wave = Math.sin((b + aIdx * 3 + vIdx) * 0.07) * 0.04;
        const annRate = round6(drift + wave + (rng() - 0.5) * 0.03);
        batch.push({ assetKey, venue, identity: venue + ':' + assetKey + ':PERP', annRate, rate: annRate / 1095,
          intervalH: 8, spreadBps: 2, spread1kBps: 3, spread100kBps: 8, takerFeeBps: 4 });
      }
    }
    batches.push(batch);
  }
  const pairs = [];
  for (const asset of assets) for (const a of venues) for (const b of venues) if (a !== b) pairs.push([asset, a, b]);
  return {
    id: cold ? 'funding-first-scan' : 'funding-warm', ops: pairs.length,
    async setup(dir) {
      const { openFundingArbStore } = await load(dir, 'src/funding-arb/store.ts');
      let store;
      return {
        prepare() {
          if (!cold && store) return;
          store?.close();
          store = openFundingArbStore({ now: () => refNow });
          for (const [b, batch] of batches.entries()) store.recordBuckets(batch, startBucketAt + b * FUNDING_ARB_STEP_MS + 1000);
        },
        execute: () => pairs.map(([asset, a, b]) => store.pairStability(asset, a, b, '7d', refNow)),
        close: () => store?.close(),
      };
    },
    verify(results) {
      assert.equal(results.length, 792);
      assert.ok(results.every(r => Number.isFinite(r?.meanDiff) && Number.isFinite(r?.medianDiff)));
    },
  };
}

function optionsKernel() {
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
  return {
    id: 'options-batch-kernel', scope: 'standalone', ops: count,
    setup: () => ({ execute() {
      solveOptionChainIvGreeksBatch({ count, prices, forwards, strikes, tYears: tYearsArr, isCall }, reusableOut);
      return reusableOut;
    } }),
    verify(out) {
      for (const [i, c] of contracts.entries()) {
        const g = black76Greeks(c.forward, c.strike, c.tYears, c.trueSigma, c.optionType);
        assert.equal(out.valid[i], 1);
        for (const [field, expected, tolerance] of [
          ['impliedVols', c.trueSigma, 1e-5], ['deltas', g.delta, 1e-5], ['gammas', g.gamma, 1e-8],
          ['vegas', g.vega, 0.05], ['thetasPerDay', g.thetaPerDay, 0.01],
        ]) assert.ok(Math.abs(out[field][i] - expected) < tolerance, field + ' contract ' + i);
      }
    },
  };
}

function webTable() {
  const rowCount = 5_000;
  const baseEpoch = Date.UTC(2026, 3, 1, 0, 0, 0);
  const tableRows = Array.from({ length: rowCount }, (_, i) => ({
    equity: 12_500.37 + i * 19.83,
    pnl: (i % 2 === 0 ? 1 : -1) * (45.12 + (i % 97) * 3.19),
    trades: 1_200 + i * 7,
    qty: 0.25 + (i % 500) * 1.125,
    iso: new Date(baseEpoch + i * 60_000).toISOString(),
  }));
  return {
    id: 'table-format', ops: rowCount,
    async setup(dir) {
      const { formatUsd, formatSignedUsd, formatInt, formatQty } = await load(dir, 'web/src/analytics/analytics-model.ts');
      const { money, stamp, fullStamp } = await load(dir, 'web/src/asset/asset-format.ts');
      const { beijingTime } = await load(dir, 'web/src/asset/positions-format.ts');
      return { execute: () => tableRows.map(r => [
        formatUsd(r.equity), formatSignedUsd(r.pnl), formatInt(r.trades), formatQty(r.qty, 3),
        money(r.equity, 2), stamp(r.iso), fullStamp(r.iso), beijingTime(r.iso, '—', true),
      ]) };
    },
    verify(rows) {
      assert.equal(rows.length, rowCount);
      assert.ok(rows.every(row => row.length === 8 && row.every(cell => typeof cell === 'string' && cell.length)));
    },
  };
}

function svg() {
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
  return {
    id: 'svg-projection', scope: 'lossy-svg', ops: 1,
    async setup(dir) {
      const { linePath, bandPath, dotsPath } = await load(dir, 'web/src/svg-plot-geometry.ts');
      const rows = structuredClone(plotRows);
      return { execute: () => [
        linePath(rows, 'mid', x, y, false, 'monotone'),
        bandPath(rows, 'upper', 'lower', x, y, false), dotsPath(rows, 'mid', x, y),
      ] };
    },
    verify(paths) {
      for (const path of paths) assert.ok(path.length && !/NaN|Infinity/.test(path));
      for (const i of [17777, 33333]) assert.ok(paths[0].includes(',' + y(plotRows[i].mid).toFixed(1)));
    },
  };
}

function mev() {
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

  return {
    id: 'mev-ranking', ops: 1,
    async setup(dir) {
      const { enumerateCycles, rankCandidates } = await load(dir, 'src/mev/cycles.ts');
      const cycles = enumerateCycles(pools, [WETH, USDC], 8_000);
      assert.equal(cycles.length, 8_000);

      const states = new Map();
      const usable = new Set();
      for (let i = 0; i < pools.length; i++) {
        const p = pools[i];
        states.set(p.id, { price: 1 + ((i % 17) - 8) * 0.0006, reserve0: 1_000_000, reserve1: 1_000_000 });
        if (i % 11 !== 0) usable.add(p.id);
      }
      return { execute: () => rankCandidates(cycles, states, usable, 5, 5) };
    },
    verify(ranked) {
      assert.ok(ranked.length > 0 && ranked.length <= 5);
      assert.ok(ranked.every((row, i) => row.edgeBps > 5 && (!i || row.edgeBps <= ranked[i - 1].edgeBps)));
    },
  };
}

async function grid(dir) {
  const { runLocal } = await load(dir, 'tools/varlighter/backtest.ts');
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
        savedAt: startMs + 2600 * 60000,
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

    return {
      execute: () => runLocal(req, tmpRoot, origin).runs,
      close: () => rmSync(tmpRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(tmpRoot, { recursive: true, force: true });
    throw error;
  }
}

async function backfill(dir) {
  const { advanceOracleBackfill } = await load(dir, 'src/apyx/backfill.ts');
  const { createApyxStore } = await load(dir, 'src/apyx/store.ts');
  // Apyx 16,384-round SQLite oracle backfill scan
  const apyxDir = mkdtempSync(join(tmpdir(), 'tp-audit-100x-apyx-'));
  const phase = 1n << 64n;
  const totalRounds = 16_384; // 16,384 Chainlink rounds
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
    const head = phase + BigInt(totalRounds);
    const dummyRpc = { async fetchOracleRoundsBatch() { return []; } };
    const signal = new AbortController().signal;
    const resetCursor = () => {
      apyxStore.checkpointOracleScan('1', { low: BigInt(totalRounds + 1), high: BigInt(totalRounds), next: 'older' }, [], []);
    };
    return {
      prepare: resetCursor,
      execute: () => advanceOracleBackfill({ head, store: apyxStore, rpc: dummyRpc, stopped: () => false,
        signal, batchSize: 64, maxBatches: 4, pauseMs: 0, scanBudget: totalRounds }),
      close() { apyxStore.close(); rmSync(apyxDir, { recursive: true, force: true }); },
    };
  } catch (error) {
    apyxStore.close();
    rmSync(apyxDir, { recursive: true, force: true });
    throw error;
  }
}

export async function runAuditBenchmarkSuite({ baselineDir, batches = 8, readViewOnly = false } = {}) {
  assert.ok(Number.isInteger(batches) && batches >= 2 && batches <= 1000);
  const dirs = [root];
  let baselineCommit = null;
  if (baselineDir) {
    const git = (...args) => execFileSync('git', ['-C', baselineDir, ...args], { encoding: 'utf8' }).trim();
    baselineCommit = git('rev-parse', 'HEAD');
    assert.ok(baselineCommit === auditBaseline || (readViewOnly && baselineCommit === readViewBaseline),
      'Expected v0.345.1, or v0.346.1 with --read-view-only');
    assert.equal(git('status', '--porcelain'), '', 'Baseline checkout must be clean');
    dirs.push(resolve(baselineDir));
  }
  const readScenarios = [
    readView('full'), readView('204'), readView('204-rotate'), readView('gzip', baselineCommit === readViewBaseline),
  ];
  const scenarios = readViewOnly ? readScenarios : [
    orderbook(), ...readScenarios, candleWindow(true), candleWindow(false), funding(true), funding(false),
    optionsKernel(), webTable(), svg(), mev(),
    { id: 'varlighter-grid', ops: 200, setup: grid, verify: rows => assert.equal(rows.length, 200) },
    { id: 'apyx-backfill', ops: 16384, setup: backfill, verify(result) {
      assert.equal(result.complete, true);
      assert.equal(result.scanned, 16384);
    } },
  ];
  const results = [];
  for (const scenario of scenarios) {
    results.push(await measure(scenario, scenario.scope === 'standalone' ? [root] : dirs, batches));
  }
  return { baselineCommit, batches, node: process.version, results };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean' }, 'baseline-dir': { type: 'string' }, 'read-view-only': { type: 'boolean' }, batches: { type: 'string' },
  } });
  const report = await runAuditBenchmarkSuite({ baselineDir: values['baseline-dir'], readViewOnly: values['read-view-only'], batches: Number(values.batches ?? 8) });
  if (values.json) console.log(JSON.stringify(report));
  else {
    console.log('离线微基准，耗时单位 ms/批。仅对等价输出报告中位数倍数。对照提交', report.baselineCommit ?? '无');
    console.table(report.results.map(r => ({
      id: r.id, ops: r.opsPerBatch, validation: r.validation, samples: report.batches,
      p50: r.current.p50Ms, p99: r.current.p99Ms, baselineP50: r.baseline?.p50Ms, speedup: r.medianSpeedup,
    })));
  }
}
