import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateFundingReadiness, qualityHistoryIdentity } from '../../../src/vendor/perpetual-quality.ts';
import {
  buildTruthPreset, countActiveTruthGuards, CROSSEX_ALL_VENUES, CROSSEX_CORE_VENUES,
  DEFAULT_TARGET_NOTIONAL, evaluateRowTruthState, parsePerpetualTruthPreferences,
  PERPETUAL_TRUTH_PREFS_KEY, summarizeDepthEntry,
} from '../../src/monitor-perpetual/perpetual-truth.ts';
import { parseScannerPreferences } from '../../src/monitor-perpetual/perpetual-scanner.ts';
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

test('summarizeDepthEntry and evaluateFundingReadiness surface break-even, spike warnings and risks', () => {
  const row = makeRow('SOL');
  const verifiedEntry = {
    key: 'k', base: 'SOL', longKey: 'binance:SOLUSDT', shortKey: 'bybit:SOLUSDT', notional: 20_000,
    status: 'verified', checkedAt: NOW, expiresAt: NOW + 60_000, cooldownUntil: null, identity: 'id', reason: null,
    estimate: {
      estimatedSpreadPct: 0.28,
      roundTrip: { complete: true, exitComplete: true, totalCostPct: 0.24, bookCostPct: 0.04, roundTripFeePct: 0.20, fundingBreakEvenHours: 9.2, net24hAfterRoundTripPct: 0.36, reasons: [] },
    },
  };

  const fundingView = summarizeDepthEntry(verifiedEntry, row, 20_000, true, NOW);
  assert.equal(fundingView.tone, 'positive');
  assert.match(fundingView.label, /回本 9\.2h/);
  assert.match(fundingView.sublabel, /24h净 \+0\.36%/);

  const staleView = summarizeDepthEntry(verifiedEntry, row, 20_000, true, NOW + 61_000);
  assert.equal(staleView.tone, 'muted');
  assert.match(staleView.sublabel, /刷新中/);

  const insuffView = summarizeDepthEntry({ ...verifiedEntry, status: 'insufficient', estimate: null }, row, 20_000, true, NOW);
  assert.equal(insuffView.tone, 'negative');
  assert.equal(insuffView.label, '深度不足');

  const idleView = summarizeDepthEntry(undefined, row, 20_000, true, NOW);
  assert.match(idleView.label, /一档 \$8\.00k/);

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
  // 1. v3 -> v4 auto-inserts depth column once.
  const v3 = parseScannerPreferences(JSON.stringify({ version: 3, categories: ['crypto'], columns: ['pair', 'fundingSpread', 'spread'], groupByBase: true }));
  assert.equal(v3.version, 4);
  assert.ok(v3.columns.includes('depth'));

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
  const sortedDepth = sortScannerRows([a, c, b], { column: 'depth', direction: 'desc' }, baseSortData);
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
