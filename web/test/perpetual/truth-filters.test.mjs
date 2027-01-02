import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePerpetualScreenMeta } from '../../../src/vendor/perpetual-curated.ts';
import { PERPETUAL_MARKET_METRICS_STALE_MS } from '../../../src/vendor/perpetual-market-metrics.ts';
import { depthEstimateExpired } from '../../../src/vendor/perpetual-execution.ts';
import { REST_DEPTH_EXCHANGES } from '../../../src/vendor/perpetual-depth.mjs';
import { evaluateFundingReadiness, isShortTermFresh, qualityHistoryIdentity } from '../../../src/vendor/perpetual-quality.ts';
import {
  AUTO_DEPTH_VERIFY_EXCHANGES, buildTruthPreset, countActiveStabilityRules, countActiveTruthGuards,
  CROSSEX_ALL_VENUES, CROSSEX_CORE_VENUES, DEFAULT_TARGET_NOTIONAL, defaultCuratedFundingStabilityFilter,
  defaultStrictFundingStabilityFilter, evaluateCuratedLiquidity, evaluateCuratedPreFilter,
  evaluateFundingStabilityFilter, evaluateRowTruthState, isCuratedPresetActive, parsePerpetualTruthPreferences,
  PERPETUAL_TRUTH_PREFS_KEY, selectDepthVerifyPairs, selectQualityPairs, summarizeDepthEntry,
} from '../../src/monitor-perpetual/perpetual-truth.ts';
import { createPerpetualQualityCache } from '../../src/monitor-perpetual/perpetual-quality-cache.ts';
import { startPerpetualQualityFeed } from '../../src/monitor-perpetual/perpetual-quality-feed.ts';
import { mergeDepthVerifyReport } from '../../src/monitor-perpetual/use-perpetual-depth-verify.ts';
import { parseScannerPreferences } from '../../src/monitor-perpetual/perpetual-scanner.ts';
import { estimateFundingPayback } from '../../src/monitor-perpetual/perpetual-funding-payback.ts';
import { sortScannerRows } from '../../src/monitor-perpetual/perpetual-scanner-sort.ts';
import { exportPreferences, importPreferences, previewPreferences } from '../../src/monitor-perpetual/perpetual-preferences-transfer.ts';
import { shortlistOpportunities } from '../../src/monitor-perpetual/perpetual-shortlist.ts';

const NOW = 1_800_000_000_000;

function makeRow(base, extra = {}) {
  const long = {
    exchange: 'binance',
    symbol: `${base}USDT`,
    base,
    quoteCurrency: 'USDT',
    bid: 100,
    ask: 100.05,
    mark: 100.02,
    receivedAt: NOW,
    bidAskAt: NOW,
    markAt: NOW,
    fundingAt: NOW,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    nextFundingAt: NOW + 3_600_000,
    historyIdentity: `binance:${base}USDT:v1`,
    ...(extra.long ?? {}),
  };
  const short = {
    exchange: 'bybit',
    symbol: `${base}USDT`,
    base,
    quoteCurrency: 'USDT',
    bid: 100.4,
    ask: 100.45,
    mark: 100.42,
    receivedAt: NOW,
    bidAskAt: NOW,
    markAt: NOW,
    fundingAt: NOW,
    fundingRate: 0.0008,
    fundingIntervalHours: 8,
    nextFundingAt: NOW + 3_600_000,
    takerFeeSource: 'bybit-standard',
    takerFeeRate: 0.00055,
    takerFeeAt: NOW,
    historyIdentity: `bybit:${base}USDT:v1`,
    ...(extra.short ?? {}),
  };
  return {
    base,
    long,
    short,
    spreadPercent: 0.35,
    netSpreadPercent: 0.15,
    roundTripFeePercent: 0.2,
    fundingSpread8h: short.fundingRate - long.fundingRate,
    updatedAt: NOW,
    crossCurrency: false,
    longSpreadPct: 0.05,
    shortSpreadPct: 0.05,
    longMarkDevPct: 0.03,
    shortMarkDevPct: 0.03,
    longTopNotionalUsd: 8_000,
    shortTopNotionalUsd: 12_000,
    ...extra,
    long,
    short,
  };
}

test('parsePerpetualTruthPreferences defaults to 20,000 USDT with guards off and clamps/sanitizes bad inputs', () => {
  const def = parsePerpetualTruthPreferences(null);
  assert.equal(def.targetNotional, DEFAULT_TARGET_NOTIONAL);
  assert.equal(countActiveTruthGuards(def), 0);
  assert.equal(def.excludeDelisting, false);
  assert.equal(def.onlyDepthVerified, false);

  const clamped = parsePerpetualTruthPreferences(JSON.stringify({
    targetNotional: 50,
    activePreset: 'unknown',
    includeHyperliquidInCrossEx: true,
    excludeDelisting: true,
    maxLegSpreadPercent: 0.25,
    maxMarkDeviationPercent: 99, // out of [0, 50] -> null
    minTopBookUsd: 5000,
    minPersistenceSec: 30,
    onlyDepthVerified: true,
  }));
  assert.equal(clamped.targetNotional, 100);
  assert.equal(clamped.activePreset, null);
  assert.equal(clamped.includeHyperliquidInCrossEx, true);
  assert.equal(clamped.maxMarkDeviationPercent, null);
  assert.equal(countActiveTruthGuards(clamped), 5);
});

test('buildTruthPreset builds CrossEx 4-venue, 5-venue (+Hyperliquid/crossCurrency), and global funding presets', () => {
  const core = buildTruthPreset('crossex-funding-20k', { targetNotional: 30_000, includeHyperliquid: false });
  assert.deepEqual(core.filtersPatch.exchanges, [...CROSSEX_CORE_VENUES]);
  assert.equal(core.filtersPatch.crossCurrency, false);
  assert.equal(core.filtersPatch.sortBy, 'funding');
  assert.equal(core.truthPatch.targetNotional, 30_000);
  assert.equal(core.truthPatch.minPersistenceSec, 30);
  assert.equal(core.truthPatch.excludeDelisting, true);

  const withHl = buildTruthPreset('crossex-funding-20k', { includeHyperliquid: true });
  assert.deepEqual(withHl.filtersPatch.exchanges, [...CROSSEX_ALL_VENUES]);
  assert.equal(withHl.filtersPatch.crossCurrency, true);
  assert.equal(withHl.truthPatch.includeHyperliquidInCrossEx, true);

  const spread = buildTruthPreset('crossex-spread-20k', { includeHyperliquid: false });
  assert.equal(spread.filtersPatch.sortBy, 'net');
  assert.equal(spread.rangeInputs.spread.min, '0.05');

  const all = buildTruthPreset('funding-20k');
  assert.equal(all.filtersPatch.exchanges, null);
  assert.equal(all.filtersPatch.sortBy, 'funding');
});

test('evaluateRowTruthState separates persistence warmup pending vs reject vs match and depth verification expiry', () => {
  const row = makeRow('ETH');
  const key = JSON.stringify(['ETH', 'binance:ETHUSDT', 'bybit:ETHUSDT']);
  const identity = qualityHistoryIdentity(row.long, row.short);
  const truth = { ...parsePerpetualTruthPreferences(null), minPersistenceSec: 30, onlyDepthVerified: true };

  const mkQuality = shortTerm => ({
    generatedAt: NOW,
    pairs: { [key]: { identity, shortTerm } },
  });
  const mkDepth = (status, expiresAt = NOW + 60_000) => ({
    schemaVersion: 1,
    generatedAt: NOW,
    notional: 20_000,
    ttlMs: 90_000,
    deferred: false,
    available: true,
    unavailableReason: null,
    items: { [key]: { key, base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT', notional: 20_000, status, checkedAt: NOW, expiresAt, cooldownUntil: null, identity, estimate: null, reason: null } },
  });

  // No shortTerm yet + pending depth -> pending (never prematurely hides candidate during warmup).
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: null, depthReport: mkDepth('pending'), now: NOW }), 'pending');

  // Warming up with 12s all-positive samples -> pending.
  assert.equal(evaluateRowTruthState(row, {
    truth,
    fundingMode: true,
    qualityReport: mkQuality({ windowSec: 180, samples: 12, continuousPositiveSpreadSec: 12, continuousPositiveFundingSec: 12, positiveSpreadRatio: 1, positiveFundingRatio: 1, minSpreadPct: 0.1, medianSpreadPct: 0.2, minFundingSpread8hPct: 0.05, medianFundingSpread8hPct: 0.05, lastAt: NOW }),
    depthReport: mkDepth('verified'),
    now: NOW,
  }), 'pending');

  // Flipped sample during warmup -> reject immediately.
  assert.equal(evaluateRowTruthState(row, {
    truth,
    fundingMode: true,
    qualityReport: mkQuality({ windowSec: 180, samples: 12, continuousPositiveSpreadSec: 5, continuousPositiveFundingSec: 5, positiveSpreadRatio: 0.8, positiveFundingRatio: 0.8, minSpreadPct: -0.1, medianSpreadPct: 0.2, minFundingSpread8hPct: -0.01, medianFundingSpread8hPct: 0.05, lastAt: NOW }),
    depthReport: mkDepth('verified'),
    now: NOW,
  }), 'reject');

  // Sustained >=30s + verified unexpired depth -> match.
  const sustainedQuality = mkQuality({ windowSec: 180, samples: 40, continuousPositiveSpreadSec: 40, continuousPositiveFundingSec: 35, positiveSpreadRatio: 1, positiveFundingRatio: 1, minSpreadPct: 0.1, medianSpreadPct: 0.2, minFundingSpread8hPct: 0.05, medianFundingSpread8hPct: 0.05, lastAt: NOW });
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: sustainedQuality, depthReport: mkDepth('verified'), now: NOW }), 'match');

  // Expired or insufficient depth -> reject.
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: sustainedQuality, depthReport: mkDepth('verified', NOW - 1), now: NOW }), 'reject');
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: sustainedQuality, depthReport: mkDepth('insufficient'), now: NOW }), 'reject');
});

const paybackInput = { now: NOW, staleAfterMs: 30_000, priceMode: 'book' };

test('分批一挂一吃用同一挂单腿开平，计两次各自费用与吃单一档，不计整笔滑点和挂单点差收益', () => {
  const row = makeRow('SOL', {
    long: { bid: 99, ask: 101, fundingIntervalHours: 4 },
    short: { bid: 99.99, ask: 100.01, fundingRate: 0.0012 },
  });
  const budget = { makerOverrides: { binance: 0.01, bybit: 0 }, takerOverrides: { binance: 0.04, bybit: 0.03 }, slippagePercent: 5 };
  const { best, alternative, spread8hPct } = estimateFundingPayback(row, { ...paybackInput, budget });
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-9, `${value} vs ${expected}`);
  assert.equal(best.maker, 'long');
  near(spread8hPct, 0.1);
  near(best.feePct, 0.08);
  near(best.bookCostPct, 0.02);
  near(best.totalCostPct, 0.1);
  near(best.breakEvenHours, 8);
  near(best.net24hPct, 0.2);
  assert.equal(alternative.maker, 'short');
  near(alternative.feePct, 0.08);
  near(alternative.bookCostPct, 2);
  near(alternative.net24hPct, -1.78);
  const changed = estimateFundingPayback(row, { ...paybackInput, budget: { ...budget, makerOverrides: { binance: 1.1, bybit: 0 } } });
  assert.deepEqual(changed.best, alternative);
  for (const rate of [0.0002, -0.0001]) {
    const nonpositive = estimateFundingPayback({ ...row, short: { ...row.short, fundingRate: rate } }, paybackInput);
    assert.equal(nonpositive.best.breakEvenHours, null);
    assert.ok(nonpositive.best.net24hPct < 0);
  }
});

test('分批回本拒绝过期、不同步、标记价、缺费率和无效盘口，跨币额外核对双向汇率', () => {
  const calc = (extra, inputs = {}) => estimateFundingPayback(makeRow('SOL', extra), { ...paybackInput, ...inputs });
  for (const long of [{ bid: null }, { bid: 0 }, { ask: NaN }, { bid: 105 }, { bidAskAt: NOW - 5001 },
    { receivedAt: NOW - 30_001 }, { fundingAt: NOW - 300_001 }, { fundingIntervalHours: 0 }, { fundingRate: null }]) {
    assert.equal(calc({ long }).best, null, JSON.stringify(long));
  }
  assert.equal(calc({}, { priceMode: 'mark' }).best, null);
  assert.equal(calc({ short: { takerFeeAt: NOW - 900_001 } }).best, null);
  const cross = { long: { quoteCurrency: 'USDC' }, crossCurrency: true, fxAdjusted: true, fxAt: NOW };
  const fx = { baseCurrency: 'USDT', staleAfterMs: 10_000, rates: { USDC: { bid: 0.999, ask: 1.001, at: NOW } } };
  assert.equal(calc(cross).best, null);
  const value = calc(cross, { fx });
  assert.equal(value.best.maker, 'short');
  assert.ok(Math.abs(value.best.bookCostPct - (0.2 + 5 / 100.025)) < 1e-9);
  fx.rates.USDC.at -= 10_001;
  assert.equal(calc(cross, { fx }).best, null);
});

test('整笔可吃、整笔不足、过期与未核验使用相同分批回本，核验状态独立保留', () => {
  const row = makeRow('SOL');
  const verifiedEntry = {
    key: 'k', base: 'SOL', longKey: 'binance:SOLUSDT', shortKey: 'bybit:SOLUSDT', notional: 20_000,
    status: 'verified', checkedAt: NOW, expiresAt: NOW + 60_000, cooldownUntil: null, identity: 'id', reason: null,
    estimate: {
      generatedAt: NOW, staleAfterMs: 10_000, estimatedSpreadPct: 0.28,
      roundTrip: { complete: true, exitComplete: true, totalCostPct: 0.24, bookCostPct: 0.04, roundTripFeePct: 0.20, fundingBreakEvenHours: 9.2, net24hAfterRoundTripPct: 0.36, reasons: [] },
    },
  };

  const payback = estimateFundingPayback(row, paybackInput);
  assert.equal(payback.best.maker, 'short');
  assert.equal(payback.best.makerPercent, 0.02);
  const fundingView = summarizeDepthEntry(verifiedEntry, row, 20_000, payback, NOW);
  assert.equal(fundingView.tone, 'positive');
  assert.equal(fundingView.label, '回本 22h');
  assert.equal(fundingView.sublabel, '24h净 +0.02%');
  assert.match(fundingView.title, /空挂多吃/);
  assert.equal(fundingView.depthNote, '2万U 后台通过');
  assert.equal(depthEstimateExpired(verifiedEntry.estimate, NOW + 11_000), true);
  assert.equal(summarizeDepthEntry(verifiedEntry, row, 20_000, payback, NOW + 11_000).depthNote, '2万U 后台通过');
  assert.match(fundingView.title, /详情另查盘口快照时效/);
  for (const [entry, notional, expected] of [
    [{ ...verifiedEntry, expiresAt: NOW }, 20_000, '2万U 已过期'],
    [{ ...verifiedEntry, status: 'insufficient', estimate: null }, 20_000, '不足 2万U'],
    [{ ...verifiedEntry, status: 'pending', estimate: null }, 20_000, '2万U 核验中'],
    [undefined, 100_000, '10万U 点查'],
  ]) {
    const view = summarizeDepthEntry(entry, row, notional, payback, NOW);
    assert.equal(view.label, fundingView.label);
    assert.equal(view.sublabel, fundingView.sublabel);
    assert.equal(view.depthNote, expected);
    assert.notEqual(view.status, 'verified');
  }
  const staleRow = estimateFundingPayback(row, { ...paybackInput, now: NOW + 31_000 });
  assert.equal(summarizeDepthEntry(verifiedEntry, row, 20_000, staleRow, NOW + 31_000).label, '回本 —');
  assert.equal(summarizeDepthEntry(verifiedEntry, row, 20_000, undefined, NOW).label, '开仓 +0.280%');
  assert.equal(summarizeDepthEntry(undefined, row, 20_000, undefined, NOW).label, '一档 $8.00k');
});

test('evaluateFundingReadiness retains depth, spike and reduce-only gates', () => {
  const row = makeRow('SOL');
  // evaluateFundingReadiness: ready, verifying, spike warning, reduceOnly risk, insufficient risk.
  const goodHistory = {
    shortTerm: { windowSec: 180, samples: 40, continuousPositiveSpreadSec: 40, continuousPositiveFundingSec: 40, positiveSpreadRatio: 1, positiveFundingRatio: 1, minSpreadPct: 0.1, medianSpreadPct: 0.2, minFundingSpread8hPct: 0.05, medianFundingSpread8hPct: 0.05, lastAt: NOW },
    funding: { samples: 24, mean: 0.06, positiveRatio: 0.95, signChanges: 0 },
  };
  const ready = evaluateFundingReadiness({
    row, history: goodHistory, depthStatus: 'verified', depthBreakEvenHours: 9.2, depthNet24hPct: 0.36,
    funding24hNetPct: 0.18, funding7dNetPct: 1.1, now: NOW,
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.spikeWarning, null);

  const spike = evaluateFundingReadiness({
    row, history: goodHistory, depthStatus: 'verified', depthBreakEvenHours: 9.2, depthNet24hPct: 0.36,
    funding24hNetPct: -0.02, funding7dNetPct: 0.5, now: NOW,
  });
  assert.ok(spike.spikeWarning && spike.spikeWarning.includes('脉冲'));
  assert.notEqual(spike.status, 'ready');

  const verifying = evaluateFundingReadiness({
    row, history: goodHistory, depthStatus: 'pending', depthBreakEvenHours: null, depthNet24hPct: null,
    funding24hNetPct: 0.18, funding7dNetPct: 1.1, now: NOW,
  });
  assert.equal(verifying.status, 'verifying');

  const reduceOnlyRisk = evaluateFundingReadiness({
    row: makeRow('SOL', { short: { reduceOnly: true } }),
    history: goodHistory, depthStatus: 'verified', depthBreakEvenHours: 5, depthNet24hPct: 0.5,
    funding24hNetPct: 0.2, funding7dNetPct: 1.0, now: NOW,
  });
  assert.equal(reduceOnlyRisk.status, 'risk');
  assert.equal(reduceOnlyRisk.label, '下架/只减仓');

  const insuffRisk = evaluateFundingReadiness({
    row, history: goodHistory, depthStatus: 'insufficient', depthBreakEvenHours: null, depthNet24hPct: null,
    funding24hNetPct: 0.2, funding7dNetPct: 1.0, now: NOW,
  });
  assert.equal(insuffRisk.status, 'risk');
  assert.equal(insuffRisk.label, '深度不足');
});

test('scanner v3->v4 depth column migration, depth/quality sorting, 9-key preference transfer and shortlist filtering', () => {
  // 1. v3 -> v6 auto-inserts depth, fdv and fundingStability30d columns once.
  const v3 = parseScannerPreferences(JSON.stringify({ version: 3, categories: ['crypto'], columns: ['pair', 'fundingSpread', 'spread'], groupByBase: true }));
  assert.equal(v3.version, 6);
  assert.ok(v3.columns.includes('depth'));
  assert.ok(v3.columns.includes('fdv'));
  assert.ok(v3.columns.includes('fundingStability30d'));
  const v4 = parseScannerPreferences(JSON.stringify({ version: 4, categories: ['crypto'], columns: ['pair', 'fundingSpread'], groupByBase: true }));
  assert.equal(v4.version, 6);
  assert.ok(v4.columns.includes('fdv'));
  assert.ok(v4.columns.includes('fundingStability30d'));
  assert.equal(v4.columns.includes('depth'), false);

  // 2. sortScannerRows on depth & quality.
  const a = makeRow('AAA'), b = makeRow('BBB'), c = makeRow('CCC');
  const kA = JSON.stringify(['AAA', 'binance:AAAUSDT', 'bybit:AAAUSDT']);
  const kB = JSON.stringify(['BBB', 'binance:BBBUSDT', 'bybit:BBBUSDT']);
  const kC = JSON.stringify(['CCC', 'binance:CCCUSDT', 'bybit:CCCUSDT']);
  const depthReport = {
    schemaVersion: 1, generatedAt: NOW, notional: 20_000, ttlMs: 90_000, deferred: false, available: true, unavailableReason: null,
    items: {
      [kA]: { key: kA, base: 'AAA', longKey: 'binance:AAAUSDT', shortKey: 'bybit:AAAUSDT', notional: 20_000, status: 'insufficient', checkedAt: NOW, expiresAt: NOW + 60_000, cooldownUntil: NOW + 60_000, identity: 'a', estimate: null, reason: 'thin' },
      [kB]: { key: kB, base: 'BBB', longKey: 'binance:BBBUSDT', shortKey: 'bybit:BBBUSDT', notional: 20_000, status: 'verified', checkedAt: NOW, expiresAt: NOW + 60_000, cooldownUntil: null, identity: 'b', estimate: { estimatedSpreadPct: 0.3, roundTrip: { complete: true, exitComplete: true, totalCostPct: 0.22, fundingBreakEvenHours: 8, net24hAfterRoundTripPct: 0.45, reasons: [] } }, reason: null },
      [kC]: { key: kC, base: 'CCC', longKey: 'binance:CCCUSDT', shortKey: 'bybit:CCCUSDT', notional: 20_000, status: 'verified', checkedAt: NOW, expiresAt: NOW + 60_000, cooldownUntil: null, identity: 'c', estimate: { estimatedSpreadPct: 0.2, roundTrip: { complete: true, exitComplete: true, totalCostPct: 0.25, fundingBreakEvenHours: 14, net24hAfterRoundTripPct: 0.20, reasons: [] } }, reason: null },
    },
  };
  const baseSortData = { now: NOW, net: true, fundingMode: true, priceMode: 'book', staleAfterMs: 30_000, metrics: {}, history: {}, fx: null, depthReport };
  // Funding ranks by sliced 24h net even when the single-order book is thin.
  const richer = makeRow('AAA', { short: { fundingRate: 0.002 } });
  const narrow = makeRow('CCC', { long: { ask: 100.001 } });
  const stale = makeRow('DDD', { long: { fundingAt: NOW - 300_001 } });
  for (const direction of ['asc', 'desc']) {
    const sorted = sortScannerRows([stale, richer, narrow, b], { column: 'depth', direction }, baseSortData);
    assert.deepEqual(sorted.map(r => r.base), direction === 'desc' ? ['AAA', 'CCC', 'BBB', 'DDD'] : ['BBB', 'CCC', 'AAA', 'DDD']);
  }
  const sortedDepth = sortScannerRows([a, c, b], { column: 'depth', direction: 'desc' }, { ...baseSortData, fundingMode: false });
  assert.deepEqual(sortedDepth.map(r => r.base), ['BBB', 'CCC', 'AAA']);

  const qualities = new Map([
    [kA, { grade: 'C', label: '偏弱', score: 45, reasons: [], dimensions: [] }],
    [kB, { grade: 'A', label: '优', score: 88, reasons: [], dimensions: [] }],
    [kC, { grade: 'B', label: '良', score: 70, reasons: [], dimensions: [] }],
  ]);
  const sortedQuality = sortScannerRows([a, c, b], { column: 'quality', direction: 'desc' }, { ...baseSortData, qualities });
  assert.deepEqual(sortedQuality.map(r => r.base), ['BBB', 'CCC', 'AAA']);

  // 3. 9-key preference transfer exports and imports perpetual-truth:v1 safely.
  const storage = (entries = {}) => {
    const map = new Map(Object.entries(entries));
    return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  };
  const src = storage({
    [PERPETUAL_TRUTH_PREFS_KEY]: JSON.stringify({ version: 1, targetNotional: 50_000, activePreset: 'crossex-funding-20k', excludeDelisting: true, maxLegSpreadPercent: 0.25, minPersistenceSec: 30 }),
  });
  const backup = exportPreferences(src);
  const dst = storage();
  const preview = previewPreferences(backup, dst);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].key, PERPETUAL_TRUTH_PREFS_KEY);
  importPreferences(preview, false, dst);
  assert.equal(JSON.parse(dst.map.get(PERPETUAL_TRUTH_PREFS_KEY)).targetNotional, 50_000);

  // 4. shortlistOpportunities excludes reduceOnly and insufficient-depth rows.
  const budget = { takerOverrides: {}, slippagePercent: 0.1 };
  const okRow = makeRow('BBB', { short: { fundingRate: 0.004 } });
  const thinRow = makeRow('AAA', { short: { fundingRate: 0.006 } });
  const reduceRow = makeRow('DDD', { short: { fundingRate: 0.008, reduceOnly: true } });
  const picked = shortlistOpportunities([thinRow, reduceRow, okRow], true, budget, NOW, 30_000, { depthReport });
  assert.deepEqual(picked.leaders.map(x => x.row.base), ['BBB']);
  assert.equal(picked.leaders[0].depthEntry?.status, 'verified');
});

test('P1-1: shortTerm freshness survives poll intervals without flash-reject, rejects server lag and supports fast 10s quality refresh', async () => {
  const row = makeRow('ETH');
  const key = JSON.stringify(['ETH', 'binance:ETHUSDT', 'bybit:ETHUSDT']);
  const identity = qualityHistoryIdentity(row.long, row.short);
  const truth = { ...parsePerpetualTruthPreferences(null), minPersistenceSec: 30 };
  const liveShortTerm = {
    windowSec: 180, samples: 40, continuousPositiveSpreadSec: 40, continuousPositiveFundingSec: 35,
    positiveSpreadRatio: 1, positiveFundingRatio: 1, minSpreadPct: 0.1, medianSpreadPct: 0.2,
    minFundingSpread8hPct: 0.05, medianFundingSpread8hPct: 0.05, lastAt: NOW - 500,
  };
  const report = { generatedAt: NOW, pairs: { [key]: { identity, shortTerm: liveShortTerm } } };

  // Clock advances 20s between polls (< 25s maxQualityAgeMs): stays match instead of flash-rejecting at 15s.
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: report, depthReport: null, now: NOW + 20_000 }), 'match');
  // Report ages past 25s without refresh: rejects fail-closed.
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: report, depthReport: null, now: NOW + 26_000 }), 'reject');
  // Server-side lag (> 10s before report.generatedAt): rejects immediately even at now === report.generatedAt.
  const laggedReport = { generatedAt: NOW, pairs: { [key]: { identity, shortTerm: { ...liveShortTerm, lastAt: NOW - 15_000 } } } };
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: laggedReport, depthReport: null, now: NOW }), 'reject');

  // evaluateFundingReadiness stays fresh across default 60s poll (50s elapsed <= 75s) and rejects server lag.
  const readinessOk = evaluateFundingReadiness({
    row, history: undefined, shortTerm: liveShortTerm, reportGeneratedAt: NOW,
    depthStatus: 'verified', depthBreakEvenHours: 8, depthNet24hPct: 0.3,
    funding24hNetPct: 0.2, funding7dNetPct: 1.0, now: NOW + 50_000,
  });
  assert.equal(readinessOk.status, 'ready');
  assert.equal(isShortTermFresh(liveShortTerm, NOW + 50_000, 75_000, NOW), true);
  assert.equal(isShortTermFresh({ ...liveShortTerm, lastAt: NOW - 15_000 }, NOW, 75_000, NOW), false);

  // Quality cache stamps reportAt per pair so Page 2 updates never falsify Page 1's server lag, and quarantines lagged shortTerm.
  const cache = createPerpetualQualityCache();
  const page1 = cache.accept({
    schemaVersion: 1, generatedAt: NOW, sampleIntervalMs: 60_000, priceWindowMs: 3_600_000, fundingWindowMs: 86_400_000,
    pairs: { [key]: { base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT', identity, spread: { samples: 0, expectedSamples: 60, coverage: 0, firstAt: null, lastAt: null, mean: null, stddev: null, positiveRatio: null, signChanges: 0 }, funding: { samples: 0, expectedSamples: 288, coverage: 0, firstAt: null, lastAt: null, mean: null, stddev: null, positiveRatio: null, signChanges: 0, longStddev: null, shortStddev: null }, shortTerm: liveShortTerm } },
    assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {}, positioningOverview: {},
  }, [{ base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT' }], NOW);
  const page2 = cache.accept({
    schemaVersion: 1, generatedAt: NOW + 15_000, sampleIntervalMs: 60_000, priceWindowMs: 3_600_000, fundingWindowMs: 86_400_000,
    pairs: {}, assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {}, positioningOverview: {},
  }, [{ base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }], NOW + 15_000);
  assert.equal(page1.pairs[key].shortTerm.reportAt, NOW);
  assert.equal(page2.pairs[key].shortTerm.reportAt, NOW);
  assert.equal(isShortTermFresh(page2.pairs[key].shortTerm, NOW + 18_000, 25_000, page2.generatedAt), true);

  // startPerpetualQualityFeed respects custom refreshIntervalMs (10s) and setRefreshInterval().
  const scheduled = [];
  let nextId = 1;
  const feed = startPerpetualQualityFeed({
    refreshIntervalMs: 10_000,
    load: async () => ({
      schemaVersion: 1, generatedAt: Date.now(), sampleIntervalMs: 60_000, priceWindowMs: 3_600_000, fundingWindowMs: 86_400_000,
      pairs: {}, assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {}, positioningOverview: {},
    }),
    onData: () => {}, onError: () => {}, onLoading: () => {},
    schedule: (cb, delay) => { const id = nextId++; scheduled.push({ id, delay, cb }); return id; },
    cancel: () => {},
  });
  feed.setPairs([{ base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT' }]);
  feed.setActive(true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(scheduled.some(item => item.delay === 10_000));
  feed.setRefreshInterval(60_000);
  assert.ok(scheduled.some(item => item.delay > 10_000 && item.delay <= 60_000));
  feed.stop();
});

test('P1-4: cross-currency (CrossEx + Hyperliquid) pairs match in funding mode and avoid permanent pending in spread mode', () => {
  const row = makeRow('HYPE', {
    crossCurrency: true,
    long: { exchange: 'binance', symbol: 'HYPEUSDT', quoteCurrency: 'USDT' },
    short: { exchange: 'hyperliquid', symbol: 'HYPE', quoteCurrency: 'USDC' },
  });
  const key = JSON.stringify(['HYPE', 'binance:HYPEUSDT', 'hyperliquid:HYPE']);
  const identity = qualityHistoryIdentity(row.long, row.short);
  const truth = { ...parsePerpetualTruthPreferences(null), minPersistenceSec: 30 };

  const fundingOnlyReport = {
    generatedAt: NOW,
    pairs: {
      [key]: {
        identity,
        shortTerm: {
          windowSec: 180, samples: 35, continuousPositiveSpreadSec: 0, continuousPositiveFundingSec: 35,
          positiveSpreadRatio: null, positiveFundingRatio: 1, minSpreadPct: null, medianSpreadPct: null,
          minFundingSpread8hPct: 0.04, medianFundingSpread8hPct: 0.05, lastAt: NOW,
        },
      },
    },
  };
  // Funding mode matches cleanly!
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: true, qualityReport: fundingOnlyReport, depthReport: null, now: NOW }), 'match');
  // Spread mode without FX rejects instead of looping forever in pending!
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: false, qualityReport: fundingOnlyReport, depthReport: null, now: NOW }), 'reject');

  // Spread mode WITH FX-adjusted shortTerm matches cleanly!
  const fxSpreadReport = {
    generatedAt: NOW,
    pairs: {
      [key]: {
        identity,
        shortTerm: {
          ...fundingOnlyReport.pairs[key].shortTerm,
          continuousPositiveSpreadSec: 35,
          positiveSpreadRatio: 1,
          minSpreadPct: 0.1,
          medianSpreadPct: 0.2,
        },
      },
    },
  };
  assert.equal(evaluateRowTruthState(row, { truth, fundingMode: false, qualityReport: fxSpreadReport, depthReport: null, now: NOW }), 'match');
});

test('P1-5: depthVerifyPairs and qualityPairs prevent head-of-line blocking, match REST_DEPTH_EXCHANGES and keep client cache stable', () => {
  assert.deepEqual([...AUTO_DEPTH_VERIFY_EXCHANGES].sort(), [...REST_DEPTH_EXCHANGES].sort());

  // Build 18 rows: #0 is WS-only (kraken), #1..#12 are REST but insufficient in cooldown, #13 is verified, #14..#17 are unobserved REST.
  const rows = [
    makeRow('WS0', { long: { exchange: 'kraken', symbol: 'PF_WS0USD', quoteCurrency: 'USD' } }),
    ...Array.from({ length: 17 }, (_, idx) => makeRow(`C${idx + 1}`)),
  ];
  const depthItems = {};
  for (let i = 1; i <= 12; i++) {
    const r = rows[i];
    const k = JSON.stringify([r.base, `${r.long.exchange}:${r.long.symbol}`, `${r.short.exchange}:${r.short.symbol}`]);
    depthItems[k] = { key: k, base: r.base, longKey: `${r.long.exchange}:${r.long.symbol}`, shortKey: `${r.short.exchange}:${r.short.symbol}`, notional: 20_000, status: 'insufficient', checkedAt: NOW, expiresAt: NOW + 120_000, cooldownUntil: NOW + 120_000, identity: 'id', estimate: null, reason: 'thin' };
  }
  const verifiedRow = rows[13];
  const verifiedKey = JSON.stringify([verifiedRow.base, `${verifiedRow.long.exchange}:${verifiedRow.long.symbol}`, `${verifiedRow.short.exchange}:${verifiedRow.short.symbol}`]);
  depthItems[verifiedKey] = { key: verifiedKey, base: verifiedRow.base, longKey: `${verifiedRow.long.exchange}:${verifiedRow.long.symbol}`, shortKey: `${verifiedRow.short.exchange}:${verifiedRow.short.symbol}`, notional: 20_000, status: 'verified', checkedAt: NOW, expiresAt: NOW + 90_000, cooldownUntil: null, identity: 'id', estimate: null, reason: null };

  const depthReport = {
    schemaVersion: 1, generatedAt: NOW, notional: 20_000, ttlMs: 90_000, deferred: false, available: true, unavailableReason: null,
    items: depthItems,
  };

  // selectDepthVerifyPairs skips WS0 and all 12 insufficient-in-cooldown rows, keeps verified C13, and backfills C14..C17!
  const selectedDepth = selectDepthVerifyPairs({
    leadRows: rows.slice(0, 3),
    pageRows: rows.slice(0, 12),
    allRows: rows,
    onlyDepthVerified: true,
    depthReport,
    now: NOW,
    limit: 12,
  });
  assert.deepEqual(selectedDepth.map(item => item.base), ['C13', 'C14', 'C15', 'C16', 'C17']);

  // WS-only row rejects immediately under onlyDepthVerified (never permanently pending).
  const onlyDepthTruth = { ...parsePerpetualTruthPreferences(null), onlyDepthVerified: true };
  assert.equal(evaluateRowTruthState(rows[0], { truth: onlyDepthTruth, fundingMode: true, qualityReport: null, depthReport, now: NOW }), 'reject');

  // mergeDepthVerifyReport retains rotated-out unexpired insufficient entries so selectDepthVerifyPairs never oscillates.
  const nextServerResponse = {
    schemaVersion: 1, generatedAt: NOW + 5_000, notional: 20_000, ttlMs: 90_000, deferred: false, available: true, unavailableReason: null,
    items: {
      [verifiedKey]: depthItems[verifiedKey],
      [JSON.stringify(['C14', 'binance:C14USDT', 'bybit:C14USDT'])]: { key: JSON.stringify(['C14', 'binance:C14USDT', 'bybit:C14USDT']), base: 'C14', longKey: 'binance:C14USDT', shortKey: 'bybit:C14USDT', notional: 20_000, status: 'pending', checkedAt: null, expiresAt: null, cooldownUntil: null, identity: 'id', estimate: null, reason: null },
    },
  };
  const merged = mergeDepthVerifyReport(depthReport, nextServerResponse, NOW + 5_000);
  const c1Key = JSON.stringify(['C1', 'binance:C1USDT', 'bybit:C1USDT']);
  assert.equal(merged.items[c1Key]?.status, 'insufficient');
  const stableAgain = selectDepthVerifyPairs({
    leadRows: rows.slice(0, 3),
    pageRows: rows.slice(0, 12),
    allRows: rows,
    onlyDepthVerified: true,
    depthReport: merged,
    now: NOW + 5_000,
    limit: 12,
  });
  assert.deepEqual(stableAgain.map(item => item.base), ['C13', 'C14', 'C15', 'C16', 'C17']);

  // selectQualityPairs rotates past rejected top-30 rows to feed #31+ under minPersistenceSec > 0 while keeping expanded row.
  const qRows = Array.from({ length: 35 }, (_, idx) => makeRow(`Q${idx}`));
  const qPairsMap = {};
  for (let i = 0; i < 30; i++) {
    const r = qRows[i];
    const k = JSON.stringify([r.base, `${r.long.exchange}:${r.long.symbol}`, `${r.short.exchange}:${r.short.symbol}`]);
    qPairsMap[k] = {
      identity: qualityHistoryIdentity(r.long, r.short),
      shortTerm: {
        windowSec: 180, samples: 20, continuousPositiveSpreadSec: 0, continuousPositiveFundingSec: 0,
        positiveSpreadRatio: 0.5, positiveFundingRatio: 0.5, minSpreadPct: -0.1, medianSpreadPct: 0.0,
        minFundingSpread8hPct: -0.01, medianFundingSpread8hPct: 0.0, lastAt: NOW,
      },
    };
  }
  const expandedKey = JSON.stringify(['Q2', 'binance:Q2USDT', 'bybit:Q2USDT']);
  const selectedQ = selectQualityPairs({
    leadRows: qRows.slice(0, 3),
    pageRows: qRows.slice(0, 30),
    allRows: qRows,
    truth: { ...parsePerpetualTruthPreferences(null), minPersistenceSec: 30 },
    fundingMode: true,
    qualityReport: { generatedAt: NOW, pairs: qPairsMap },
    depthReport: null,
    now: NOW,
    expanded: expandedKey,
    limit: 30,
  });
  const bases = selectedQ.map(item => item.base);
  assert.equal(bases[0], 'Q2');
  for (let i = 30; i < 35; i++) assert.ok(bases.includes(`Q${i}`), `missing backfilled Q${i}`);
});

test('30d funding stability filter enforces strict/curated defaults, CAP-like streak/drawdown boundaries, fail-closed missing states, and v1->v3 migration', () => {
  // Fresh user defaults to curated high-FDV low-vol preset + excludeDelisting; existing v1 migrates with curated/stability disabled.
  const fresh = parsePerpetualTruthPreferences(null, { freshUser: true });
  assert.equal(fresh.version, 3);
  assert.equal(fresh.activePreset, 'curated-high-fdv-low-vol');
  assert.equal(fresh.excludeDelisting, true);
  assert.equal(fresh.minFdvUsd, 1_000_000_000);
  assert.equal(fresh.maxMarketCapRank, 100);
  assert.equal(fresh.minWeakVolume24hUsd, 5_000_000);
  assert.equal(fresh.minWeakOiUsd, 5_000_000);
  assert.equal(fresh.allowUnsupportedOiByVolume, true);
  assert.equal(fresh.fundingStability.enabled, true);
  assert.equal(fresh.fundingStability.minPositiveRatio30d, 80);
  assert.equal(fresh.fundingStability.minPositiveRatio7d, 70);
  assert.equal(fresh.fundingStability.maxLongestNegativeDays30d, 2);
  assert.equal(fresh.fundingStability.maxDrawdown30dPercent, 0.15);
  assert.equal(fresh.fundingStability.maxStdAnnPercent, 10);
  assert.equal(fresh.fundingStability.allowVarSampled, true);
  assert.equal(isCuratedPresetActive(fresh, true), true);
  assert.equal(countActiveStabilityRules(fresh.fundingStability), 8);
  assert.equal(countActiveTruthGuards(fresh, true), 5);
  assert.equal(countActiveTruthGuards(fresh, false), 4);

  const migrated = parsePerpetualTruthPreferences(JSON.stringify({ version: 1, targetNotional: 30_000, excludeDelisting: true }));
  assert.equal(migrated.version, 3);
  assert.equal(migrated.targetNotional, 30_000);
  assert.equal(migrated.fundingStability.enabled, false);
  assert.equal(migrated.fundingStability.minPositiveRatio30d, 80);
  assert.equal(migrated.minFdvUsd, null);
  assert.equal(migrated.maxMarketCapRank, null);
  assert.equal(isCuratedPresetActive(migrated, true), false);

  const preset = buildTruthPreset('crossex-funding-20k');
  assert.equal(preset.truthPatch.fundingStability?.enabled, true);
  assert.equal(preset.rangeInputs.fundingSpread.min, '');

  const row = makeRow('CAP');
  const pairKey = JSON.stringify(['CAP', 'binance:CAPUSDT', 'bybit:CAPUSDT']);
  const makeScanner = (m30, m7, opt = {}) => ({
    history: {
      [pairKey]: {
        720: {
          hours: 720, asOf: opt.asOf ?? NOW, longPercent: 0, shortPercent: opt.net30 ?? 2.1437, netPercent: opt.net30 ?? 2.1437,
          longCount: 90, shortCount: 90, status: opt.status30 ?? 'ready', reason: opt.reason30 ?? '',
          stability: {
            days: 30, status: opt.status30 ?? 'ready', reason: opt.reason30 ?? '',
            validDays: opt.validDays30 ?? 30, totalDays: 30,
            forward: m30, reverse: m30,
          },
        },
        168: {
          hours: 168, asOf: opt.asOf ?? NOW, longPercent: 0, shortPercent: opt.net7 ?? 0.4655, netPercent: opt.net7 ?? 0.4655,
          longCount: 21, shortCount: 21, status: opt.status7 ?? 'ready', reason: opt.reason7 ?? '',
          stability: {
            days: 7, status: opt.status7 ?? 'ready', reason: opt.reason7 ?? '',
            validDays: opt.validDays7 ?? 7, totalDays: 7,
            forward: m7, reverse: m7,
          },
        },
      },
    },
  });
  const steady30 = { positiveDays: 26, positiveRatio: 26 / 30, worstDayPercent: -0.02, longestNegativeDays: 2, maxDrawdownPercent: 0.15, meanDayPercent: 0.0715 };
  const steady7 = { positiveDays: 6, positiveRatio: 6 / 7, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.02, meanDayPercent: 0.0665 };
  const strict = defaultStrictFundingStabilityFilter;

  // Steady row at exact 0.15% drawdown and 2d negative streak passes.
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(steady30, steady7), NOW), 'match');

  // CAP screenshot boundary: 3d consecutive negative rejected under <=2d strict default, passes when relaxed to <=3d.
  const cap3d = makeScanner({ ...steady30, longestNegativeDays: 3, maxDrawdownPercent: 0.07492 }, steady7);
  assert.equal(evaluateFundingStabilityFilter(row, strict, cap3d, NOW), 'reject');
  assert.equal(evaluateFundingStabilityFilter(row, { ...strict, maxLongestNegativeDays30d: 3 }, cap3d, NOW), 'match');

  // Drawdown 0.16% rejected under 0.15% cap.
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner({ ...steady30, maxDrawdownPercent: 0.16 }, steady7), NOW), 'reject');
  // 30d positive ratio 76.7% (23/30) rejected under 80%.
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner({ ...steady30, positiveDays: 23, positiveRatio: 23 / 30 }, steady7), NOW), 'reject');
  // 7d positive ratio 57% (4/7) rejected under 70%.
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(steady30, { ...steady7, positiveDays: 4, positiveRatio: 4 / 7 }), NOW), 'reject');
  // Negative 7d net rejected.
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(steady30, steady7, { net7: -0.01 }), NOW), 'reject');
  // Current 8h funding <= 0 rejected immediately without waiting for history.
  const neg8h = makeRow('CAP', { long: { fundingRate: 0.0008 }, short: { fundingRate: 0.0001 } });
  assert.equal(evaluateFundingStabilityFilter(neg8h, strict, null, NOW), 'reject');
  // Variational rejected immediately.
  const varRow = makeRow('CAP', { short: { exchange: 'variational' } });
  assert.equal(evaluateFundingStabilityFilter(varRow, strict, makeScanner(steady30, steady7), NOW), 'reject');

  // Backfilling / missing scannerData returns pending; <30d partial / gap / stale / error return missing.
  assert.equal(evaluateFundingStabilityFilter(row, strict, null, NOW), 'pending');
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(null, null, { status30: 'pending', validDays30: 12 }), NOW), 'pending');
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(null, null, { status30: 'partial', validDays30: 20, reason30: '上市未满30天' }), NOW), 'missing');
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(null, null, { status30: 'partial', validDays30: 29, reason30: '历史存在结算缺口' }), NOW), 'missing');
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(steady30, steady7, { status30: 'stale' }), NOW), 'missing');
  assert.equal(evaluateFundingStabilityFilter(row, strict, makeScanner(steady30, steady7, { status30: 'error' }), NOW), 'missing');

  // evaluateFundingReadiness integrates 30d/7d stability gate & 30d daily-mean spike warning.
  const goodHist = {
    shortTerm: { windowSec: 180, samples: 40, continuousPositiveSpreadSec: 40, continuousPositiveFundingSec: 40, positiveSpreadRatio: 1, positiveFundingRatio: 1, minSpreadPct: 0.1, medianSpreadPct: 0.2, minFundingSpread8hPct: 0.05, medianFundingSpread8hPct: 0.05, lastAt: NOW },
    funding: { samples: 24, mean: 0.06, positiveRatio: 0.95, signChanges: 0 },
  };
  const s30Ok = { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, asOf: NOW, netPercent: 2.14, metrics: steady30 };
  const s7Ok = { days: 7, status: 'ready', reason: '', validDays: 7, totalDays: 7, asOf: NOW, netPercent: 0.46, metrics: steady7 };
  const ready30 = evaluateFundingReadiness({
    row, history: goodHist, depthStatus: 'verified', depthBreakEvenHours: 10, depthNet24hPct: 0.3,
    funding24hNetPct: 0.2, funding7dNetPct: 0.46, stability30d: s30Ok, stability7d: s7Ok, now: NOW,
  });
  assert.equal(ready30.status, 'ready');
  const blocked30 = evaluateFundingReadiness({
    row, history: goodHist, depthStatus: 'verified', depthBreakEvenHours: 10, depthNet24hPct: 0.3,
    funding24hNetPct: 0.2, funding7dNetPct: 0.46,
    stability30d: { ...s30Ok, metrics: { ...steady30, positiveDays: 18, positiveRatio: 0.6, longestNegativeDays: 5 } },
    stability7d: s7Ok, now: NOW,
  });
  assert.notEqual(blocked30.status, 'ready');
  const spike30 = evaluateFundingReadiness({
    row: makeRow('CAP', { long: { fundingRate: 0 }, short: { fundingRate: 0.002 } }), // 0.6%/24h vs 0.05% 30d mean
    history: goodHist, depthStatus: 'verified', depthBreakEvenHours: 10, depthNet24hPct: 0.3,
    funding24hNetPct: null, funding7dNetPct: null,
    stability30d: { ...s30Ok, metrics: { ...steady30, meanDayPercent: 0.05 } },
    stability7d: s7Ok, now: NOW,
  });
  assert.ok(spike30.spikeWarning && spike30.spikeWarning.includes('30d 日均'));
  assert.notEqual(spike30.status, 'ready');
});

test('curated two-stage pre-filter, OI-unsupported volume fallback, maxStdAnnPercent, staleness and Variational 7d sampled fallback', () => {
  const curatedTruth = parsePerpetualTruthPreferences(null, { freshUser: true });
  const ethRow = makeRow('ETH');
  const microRow = makeRow('MICRO');
  const lighterRow = makeRow('ETH', { short: { exchange: 'lighter', symbol: 'ETH', quoteCurrency: 'USDC' } });
  const lighterMissingOiRow = makeRow('ETH', { short: { exchange: 'lighter', symbol: 'ETH_NO_OI', quoteCurrency: 'USDC' } });
  const hlSpotRow = makeRow('ETH', { long: { exchange: 'hl-spot', symbol: 'UETH/USDC', quoteCurrency: 'USDC' } });
  const equityRow = makeRow('NVDA', { long: { assetClass: 'equity' }, short: { assetClass: 'equity' } });
  const rwaRow = makeRow('XAUT', { long: { assetClass: 'rwa' }, short: { assetClass: 'rwa' } });

  const screenMeta = parsePerpetualScreenMeta({
    schemaVersion: 1,
    generatedAt: NOW,
    fundamentalsStatus: { ready: true, count: 2, error: null },
    fundamentals: {
      ETH: { coinId: 'ethereum', name: 'Ethereum', marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: NOW },
      MICRO: { coinId: 'micro', name: 'Micro', marketCapRank: 450, fdvUsd: 80e6, marketCapUsd: 60e6, updatedAt: NOW },
    },
    metrics: {
      'binance:ETHUSDT': { volume24hUsd: 80e6, volume24hAt: NOW, openInterestUsd: 50e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'bybit:ETHUSDT': { volume24hUsd: 40e6, volume24hAt: NOW, openInterestUsd: 30e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'lighter:ETH': { volume24hUsd: 8e6, volume24hAt: NOW, openInterestUsd: 6e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'lighter:ETH_NO_OI': { volume24hUsd: 8e6, volume24hAt: NOW, openInterestUsd: null, openInterestAt: null, oiSupported: true, source: 'metrics' },
      'hl-spot:UETH/USDC': { volume24hUsd: 8e6, volume24hAt: NOW, openInterestUsd: null, openInterestAt: null, oiSupported: false, source: 'metrics' },
      'binance:NVDAUSDT': { volume24hUsd: 10e6, volume24hAt: NOW, openInterestUsd: 8e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'bybit:NVDAUSDT': { volume24hUsd: 9e6, volume24hAt: NOW, openInterestUsd: 7e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'binance:XAUTUSDT': { volume24hUsd: 12e6, volume24hAt: NOW, openInterestUsd: 10e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
      'bybit:XAUTUSDT': { volume24hUsd: 11e6, volume24hAt: NOW, openInterestUsd: 9e6, openInterestAt: NOW, oiSupported: true, source: 'metrics' },
    },
  });

  // Stage 1: High-FDV crypto passes without extra metrics fetch; micro-cap rejected immediately; equity & RWA skip crypto FDV check.
  assert.deepEqual(evaluateCuratedPreFilter(ethRow, curatedTruth, screenMeta, undefined, NOW), { state: 'match', needsMetricsFetch: false });
  assert.deepEqual(evaluateCuratedPreFilter(microRow, curatedTruth, screenMeta, undefined, NOW), { state: 'reject', needsMetricsFetch: false });
  assert.deepEqual(evaluateCuratedPreFilter(equityRow, curatedTruth, screenMeta, undefined, NOW), { state: 'match', needsMetricsFetch: false });
  assert.deepEqual(evaluateCuratedPreFilter(rwaRow, curatedTruth, screenMeta, undefined, NOW), { state: 'match', needsMetricsFetch: false });
  // Warming fundamentals stays pending (fail-closed) rather than passing tail coins.
  assert.equal(evaluateCuratedPreFilter(microRow, curatedTruth, parsePerpetualScreenMeta({ ...screenMeta, fundamentals: {}, fundamentalsStatus: { ready: false, count: 0, error: null } }), undefined, NOW).state, 'pending');

  // Stage 1 & 2 staleness: expired screenMeta metrics (> PERPETUAL_MARKET_METRICS_STALE_MS) or expired token-regime (> 5m) must NOT be trusted.
  const staleAt = NOW - PERPETUAL_MARKET_METRICS_STALE_MS - 1_000;
  const staleScreenMeta = parsePerpetualScreenMeta({
    ...screenMeta,
    metrics: {
      ...screenMeta.metrics,
      'binance:ETHUSDT': { volume24hUsd: 80e6, volume24hAt: staleAt, openInterestUsd: 50e6, openInterestAt: staleAt, oiSupported: true, source: 'metrics' },
    },
  });
  const staleLiveMetrics = {
    'binance:ETHUSDT': {
      key: 'binance:ETHUSDT', exchange: 'binance', symbol: 'ETHUSDT', identity: 'binance:ETHUSDT', status: 'ready', fetchedAt: staleAt, error: '',
      volume24h: { value: 80e6, currency: 'USDT', observedAt: staleAt, source: 'live', error: '' },
      openInterest: { value: 50e6, currency: 'USDT', observedAt: staleAt, source: 'live', error: '' },
    },
    'bybit:ETHUSDT': {
      key: 'bybit:ETHUSDT', exchange: 'bybit', symbol: 'ETHUSDT', identity: 'bybit:ETHUSDT', status: 'ready', fetchedAt: staleAt, error: '',
      volume24h: { value: 40e6, currency: 'USDT', observedAt: staleAt, source: 'live', error: '' },
      openInterest: { value: 30e6, currency: 'USDT', observedAt: staleAt, source: 'live', error: '' },
    },
  };
  assert.deepEqual(evaluateCuratedPreFilter(ethRow, curatedTruth, staleScreenMeta, undefined, NOW), { state: 'match', needsMetricsFetch: true });
  assert.equal(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta: staleScreenMeta, metrics: undefined, fx: null, now: NOW }).state, 'pending');
  assert.equal(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta: staleScreenMeta, metrics: staleLiveMetrics, fx: null, now: NOW }).state, 'missing');

  // Expired token-regime screenMeta (generatedAt > 5m) is rejected even when numeric values look high.
  const staleTrScreenMeta = parsePerpetualScreenMeta({
    ...screenMeta,
    generatedAt: NOW - 6 * 60_000,
    metrics: {
      'binance:ETHUSDT': { volume24hUsd: 90e6, volume24hAt: null, openInterestUsd: 60e6, openInterestAt: null, oiSupported: true, source: 'token-regime' },
      'bybit:ETHUSDT': { volume24hUsd: 90e6, volume24hAt: null, openInterestUsd: 60e6, openInterestAt: null, oiSupported: true, source: 'token-regime' },
    },
  });
  assert.deepEqual(evaluateCuratedPreFilter(ethRow, curatedTruth, staleTrScreenMeta, undefined, NOW), { state: 'match', needsMetricsFetch: true });
  assert.equal(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta: staleTrScreenMeta, metrics: undefined, fx: null, now: NOW }).state, 'pending');
  assert.equal(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta: staleTrScreenMeta, metrics: staleLiveMetrics, fx: null, now: NOW }).state, 'missing');

  // Fresh live scannerData metrics override both stale AND older screenMeta readings.
  const freshLiveThin = {
    'binance:ETHUSDT': {
      key: 'binance:ETHUSDT', exchange: 'binance', symbol: 'ETHUSDT', identity: 'binance:ETHUSDT', status: 'ready', fetchedAt: NOW, error: '',
      volume24h: { value: 1e6, currency: 'USDT', observedAt: NOW, source: 'live', error: '' },
      openInterest: { value: 1e6, currency: 'USDT', observedAt: NOW, source: 'live', error: '' },
    },
  };
  assert.equal(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta, metrics: freshLiveThin, fx: null, now: NOW }).state, 'reject');
  const freshLiveStrong = {
    'binance:ETHUSDT': {
      key: 'binance:ETHUSDT', exchange: 'binance', symbol: 'ETHUSDT', identity: 'binance:ETHUSDT', status: 'ready', fetchedAt: NOW, error: '',
      volume24h: { value: 25e6, currency: 'USDT', observedAt: NOW, source: 'live', error: '' },
      openInterest: { value: 15e6, currency: 'USDT', observedAt: NOW, source: 'live', error: '' },
    },
  };
  assert.deepEqual(evaluateCuratedLiquidity(ethRow, curatedTruth, { screenMeta: staleScreenMeta, metrics: freshLiveStrong, fx: null, now: NOW }), { state: 'match', oiFallback: false });

  // Stale Variational metrics (> PERPETUAL_MARKET_METRICS_STALE_MS) are treated as unknown rather than passing/rejecting on stale readings.
  const varRow = makeRow('ETH', { short: { exchange: 'variational', symbol: 'ETH', quoteCurrency: 'USDC' } });
  const staleVarMetrics = {
    'variational:ETH': {
      key: 'variational:ETH', exchange: 'variational', symbol: 'ETH', identity: 'variational:ETH', status: 'ready', fetchedAt: staleAt, error: '',
      volume24h: { value: 1e5, currency: 'USDC', observedAt: staleAt, source: 'var', error: '' },
      openInterest: { value: 1e5, currency: 'USDC', observedAt: staleAt, source: 'var', error: '' },
    },
  };
  assert.deepEqual(evaluateCuratedPreFilter(varRow, curatedTruth, screenMeta, staleVarMetrics, NOW), { state: 'match', needsMetricsFetch: false });
  assert.equal(evaluateCuratedLiquidity(varRow, curatedTruth, { screenMeta, metrics: staleVarMetrics, fx: null, now: NOW }).state, 'missing');
  // Partial-fresh Variational metrics (fresh volume, stale OI) stay unknown in Stage 1 so Stage 2 uniformly classifies as missing instead of silent reject.
  const partialVarMetrics = {
    'variational:ETH': {
      key: 'variational:ETH', exchange: 'variational', symbol: 'ETH', identity: 'variational:ETH', status: 'ready', fetchedAt: NOW, error: '',
      volume24h: { value: 12e6, currency: 'USDC', observedAt: NOW, source: 'var', error: '' },
      openInterest: { value: 10e6, currency: 'USDC', observedAt: staleAt, source: 'var', error: '' },
    },
  };
  const fxUsdc = { baseCurrency: 'USDT', generatedAt: NOW, staleAfterMs: 180_000, rates: { USDC: { bid: 1, ask: 1, at: NOW, source: 'fixture' } } };
  assert.deepEqual(evaluateCuratedPreFilter(varRow, curatedTruth, screenMeta, partialVarMetrics, NOW), { state: 'match', needsMetricsFetch: false });
  assert.equal(evaluateCuratedLiquidity(varRow, curatedTruth, { screenMeta, metrics: partialVarMetrics, fx: fxUsdc, now: NOW }).state, 'missing');

  // Stage 2: Lighter now reports real OI (no volume fallback); missing OI on Lighter fails closed; only synthetic spot (hl-spot) uses OI-unsupported volume fallback.
  const lighterPass = evaluateCuratedLiquidity(lighterRow, curatedTruth, { screenMeta, metrics: undefined, fx: null, now: NOW });
  assert.deepEqual(lighterPass, { state: 'match', oiFallback: false });
  const lighterMissing = evaluateCuratedLiquidity(lighterMissingOiRow, curatedTruth, { screenMeta, metrics: undefined, fx: null, now: NOW });
  assert.equal(lighterMissing.state, 'pending');
  const hlSpotPass = evaluateCuratedLiquidity(hlSpotRow, curatedTruth, { screenMeta, metrics: undefined, fx: null, now: NOW });
  assert.deepEqual(hlSpotPass, { state: 'match', oiFallback: true });
  const hlSpotStrict = evaluateCuratedLiquidity(hlSpotRow, { ...curatedTruth, allowUnsupportedOiByVolume: false }, { screenMeta, metrics: undefined, fx: null, now: NOW });
  assert.equal(hlSpotStrict.state, 'reject');

  // maxStdAnnPercent enforces <= 10% annualized volatility ceiling on 30d settled stability.
  const pairKey = JSON.stringify(['ETH', 'binance:ETHUSDT', 'bybit:ETHUSDT']);
  const makeStdScanner = stdAnnPercent => ({
    history: {
      [pairKey]: {
        720: {
          hours: 720, asOf: NOW, longPercent: 0, shortPercent: 1.5, netPercent: 1.5, longCount: 90, shortCount: 90, status: 'ready', reason: '',
          stability: { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: { positiveDays: 27, positiveRatio: 0.9, worstDayPercent: -0.02, longestNegativeDays: 1, maxDrawdownPercent: 0.03, meanDayPercent: 0.05, stdAnnPercent }, reverse: { positiveDays: 27, positiveRatio: 0.9, worstDayPercent: -0.02, longestNegativeDays: 1, maxDrawdownPercent: 0.03, meanDayPercent: 0.05, stdAnnPercent } },
        },
        168: {
          hours: 168, asOf: NOW, longPercent: 0, shortPercent: 0.35, netPercent: 0.35, longCount: 21, shortCount: 21, status: 'ready', reason: '',
          stability: { days: 7, status: 'ready', reason: '', validDays: 7, totalDays: 7, forward: { positiveDays: 6, positiveRatio: 6 / 7, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.01, meanDayPercent: 0.05 }, reverse: { positiveDays: 6, positiveRatio: 6 / 7, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.01, meanDayPercent: 0.05 } },
        },
      },
    },
  });
  assert.equal(evaluateFundingStabilityFilter(ethRow, defaultCuratedFundingStabilityFilter, makeStdScanner(8.5), NOW), 'match');
  assert.equal(evaluateFundingStabilityFilter(ethRow, defaultCuratedFundingStabilityFilter, makeStdScanner(12.4), NOW), 'reject');

  // Variational 7d sampled fallback: requires actual varStatsWindow === '7d' (fails closed on 24h/3d), sufficient, medium/high, non-flipped, non-reversed, positive mean and stdDiff <= 10%.
  const goodVarMeta = {
    stability: { sufficient: true, grade: 'high', stdDiff: 0.06, sameDirPct: 92, flips: 0, meanDiff: 0.14 },
    reversedAgainstRow: false, flipped: false, orientedMeanDiffAnn: 0.14,
  };
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: goodVarMeta, varStatsLoaded: true, varStatsWindow: '7d' }), 'match');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: goodVarMeta, varStatsLoaded: true, varStatsWindow: '24h' }), 'missing');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: goodVarMeta, varStatsLoaded: true, varStatsWindow: '3d' }), 'missing');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: { ...goodVarMeta, flipped: true }, varStatsLoaded: true, varStatsWindow: '7d' }), 'reject');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: { ...goodVarMeta, stability: { ...goodVarMeta.stability, stdDiff: 0.15 } }, varStatsLoaded: true, varStatsWindow: '7d' }), 'reject');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: undefined, varStatsLoaded: false, varStatsWindow: null }), 'pending');
  assert.equal(evaluateFundingStabilityFilter(varRow, defaultCuratedFundingStabilityFilter, null, NOW, { varMeta: undefined, varStatsLoaded: true, varStatsWindow: '7d' }), 'missing');

  // 30d stability sorting ignores Variational rows when varStatsWindow !== '7d'.
  const varMetaMap = new Map([[JSON.stringify(['ETH', 'binance:ETHUSDT', 'variational:ETH']), goodVarMeta]]);
  const sorted7d = sortScannerRows([ethRow, varRow], { column: 'fundingStability30d', direction: 'desc' }, {
    now: NOW, net: false, fundingMode: true, priceMode: 'book', staleAfterMs: 30_000,
    varMetaByKey: varMetaMap, varStatsWindow: '7d', history: makeStdScanner(8.5).history,
  });
  const sorted24h = sortScannerRows([varRow, ethRow], { column: 'fundingStability30d', direction: 'desc' }, {
    now: NOW, net: false, fundingMode: true, priceMode: 'book', staleAfterMs: 30_000,
    varMetaByKey: varMetaMap, varStatsWindow: '24h', history: makeStdScanner(8.5).history,
  });
  assert.equal(sorted7d.length, 2);
  assert.equal(sorted24h[0].short.exchange, 'bybit', '24h Var window must sort after real 30d settled row');
});
