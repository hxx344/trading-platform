// 原生跨所 4/6/8 腿资金费率套利求解器（#/funding-arb「多腿求解」页签）真实无头 Chrome 双视口（1280×800 & 390×844）与严格 CSP 验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createFundingArbFeed } from '../../src/funding-arb/feed.ts';
import { fundingArbHttp, fundingArbViews } from '../../src/funding-arb/http.ts';
import {
  EMPTY_MULTI_LEG_HISTORY_META,
  MULTI_LEG_SCORE_WEIGHTS,
  multiLegPositive,
  multiLegWatchReason,
  normalizeMultiLegQuery,
  parseMultiLegSearchParams,
} from '../../src/funding-arb/multi-leg-types.ts';
import { openFundingArbStore } from '../../src/funding-arb/store.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor } from '../../src/funding-arb/types.ts';
import { legIdentity } from '../../src/funding-arb/tracking.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { hidden, json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close().catch(() => {});
});

function buildFixtureCandidates(query) {
  const capScale = query.capitalUsd / 10_000;
  const row4Dual = {
    id: 'ml-4-dual-btc-eth',
    legCount: 4,
    pairCount: 2,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '4腿·双所对冲',
    category: 'crypto',
    venues: ['hyperliquid', 'binance'],
    symbols: ['BTC', 'ETH'],
    hasAnchor: query.anchorSymbol.includes('BTC') || query.anchorSymbol.includes('ETH'),
    costComplete: true,
    score: {
      total: 86.4,
      capacity: 94,
      utilization: 90,
      yield: 85,
      wear: 82,
      stability: 87,
      weights: MULTI_LEG_SCORE_WEIGHTS,
    },
    quality: {
      assetTier: 'bluechip',
      isBlueChip: true,
      minFdvUsd: 350_000_000_000,
      weightedFdvUsd: 805_000_000_000,
      fdvComplete: true,
      bottleneckOiUsd: 2_800_000_000,
      minAssetTotalOiUsd: 11_000_000_000,
      bottleneckVolume24hUsd: 6_200_000_000,
      liquidityComplete: true,
      maxNotionalToOiPct: 0.001,
      maxLegSpreadBps: 1.4,
      maxAbsLegAnn: 0.17,
      antiAdlScore: 93,
      adlRiskLevel: 'low',
    },
    utilization: {
      capitalBudgetUsd: query.capitalUsd,
      requiredMarginUsd: Math.round(8_200 * capScale),
      baselineMarginUsd: Math.round(14_600 * capScale),
      marginSavedUsd: Math.round(6_400 * capScale),
      marginSavedPct: 43.8,
      singleSideNotionalUsd: Math.round(45_000 * capScale),
      grossNotionalUsd: Math.round(90_000 * capScale),
      effectiveSingleSideLeverage: 5.49,
      effectiveGrossLeverage: 10.98,
      worstVenueVolReductionPct: 62.4,
      avgVenueVolReductionPct: 64.1,
      minVenueSafetySigma: 3.4,
      maxVenueStress3SigmaPct: 48.2,
      crossExMode: 'full',
      crossExCoveragePct: 100,
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 1.28,
      belowCrossEx: false,
      crossExSource: 'live_catalog',
    },
    yield: {
      basisUsed: query.paybackBasis === 'current' ? 'current' : 'settled',
      grossCurrentAnn: 0.19,
      grossHistoryAnn: 0.18,
      grossConservativeAnn: 0.18,
      effectiveGrossAnn: query.paybackBasis === 'current' ? 0.19 : 0.18,
      grossRoeAnn: 0.988,
      netRoeAnn: 0.742,
      holdingHours: query.holdingHours,
      grossFundingUsd: 66.58 * capScale,
      expectedNetUsd: 48.58 * capScale,
      conservativeNetUsd: 48.58 * capScale,
      holdingReturnPct: 0.59,
    },
    wear: {
      execMode: query.execMode,
      varTier: query.varTier,
      slippageBps: query.slippageBps,
      costComplete: true,
      missingCostNote: null,
      totalSpreadBps: query.execMode === 'maker' ? 0 : 1.4,
      totalFeeBps: query.execMode === 'maker' ? 0 : 1.8,
      totalSlippageBps: query.execMode === 'maker' ? 0 : 0.8,
      totalWearBps: query.execMode === 'maker' ? 0 : 4.0,
      totalWearUsd: query.execMode === 'maker' ? 0 : 18.0 * capScale,
      paybackDays: query.execMode === 'maker' ? 0 : 0.81,
      paybackHours: query.execMode === 'maker' ? 0 : 19.4,
    },
    stability: {
      window: query.window,
      source: 'settled',
      grade: 'high',
      sufficient: true,
      samples: 96,
      spanHours: 72,
      meanNetAnn: 0.18,
      stdNetAnn: 0.032,
      iqrNetAnn: 0.04,
      p10NetAnn: 0.14,
      maxPairStdAnn: 0.032,
      sharpeRatio: 5.62,
      sameDirPct: 98,
      flips: 0,
      directionFlipped: false,
      minIntraVenueCorr: 0.87,
      avgIntraVenueCorr: 0.87,
      returnSamples: 95,
    },
    venueBreakdown: [
      {
        venue: 'hyperliquid',
        venueName: 'Hyperliquid',
        longLegs: [{
          assetKey: 'crypto:BTC', symbol: 'BTC', contractSymbol: 'BTC', quoteCurrency: 'USDC',
          side: 'long', notionalUsd: Math.round(25_000 * capScale), pairWeightPct: 55.6,
          annualized: -0.04, carryContributionAnn: 0.04, dailyVol: 0.031, effectiveMaxLeverage: query.maxLeverage, mmr: 0.01,
        }],
        shortLegs: [{
          assetKey: 'crypto:ETH', symbol: 'ETH', contractSymbol: 'ETH', quoteCurrency: 'USDC',
          side: 'short', notionalUsd: Math.round(20_000 * capScale), pairWeightPct: 44.4,
          annualized: 0.16, carryContributionAnn: 0.16, dailyVol: 0.038, effectiveMaxLeverage: query.maxLeverage, mmr: 0.01,
        }],
        longGrossUsd: Math.round(25_000 * capScale),
        shortGrossUsd: Math.round(20_000 * capScale),
        netExposureUsd: Math.round(5_000 * capScale),
        grossNotionalUsd: Math.round(45_000 * capScale),
        rawDailyVolUsd: Math.round(1_535 * capScale),
        hedgedDailyVolUsd: Math.round(577 * capScale),
        volReductionPct: 62.4,
        maintenanceMarginUsd: Math.round(450 * capScale),
        initialMarginUsd: Math.round(4_500 * capScale),
        requiredMarginUsd: Math.round(4_100 * capScale),
        baselineMarginUsd: Math.round(7_300 * capScale),
        recommendedMarginUsd: Math.round(4_100 * capScale),
        marginSharePct: 50.0,
        venueEffectiveLeverage: 10.98,
        safetySigmaMultiple: 3.4,
        stress3SigmaUsd: Math.round(1_731 * capScale),
        stress3SigmaPctOfMargin: 42.2,
        minIntraVenueCorr: 0.87,
      },
      {
        venue: 'binance',
        venueName: 'Binance',
        longLegs: [{
          assetKey: 'crypto:ETH', symbol: 'ETH', contractSymbol: 'ETHUSDT', quoteCurrency: 'USDT',
          side: 'long', notionalUsd: Math.round(20_000 * capScale), pairWeightPct: 44.4,
          annualized: 0.02, carryContributionAnn: -0.02, dailyVol: 0.038, effectiveMaxLeverage: query.maxLeverage, mmr: 0.01,
        }],
        shortLegs: [{
          assetKey: 'crypto:BTC', symbol: 'BTC', contractSymbol: 'BTCUSDT', quoteCurrency: 'USDT',
          side: 'short', notionalUsd: Math.round(25_000 * capScale), pairWeightPct: 55.6,
          annualized: 0.17, carryContributionAnn: 0.17, dailyVol: 0.031, effectiveMaxLeverage: query.maxLeverage, mmr: 0.01,
        }],
        longGrossUsd: Math.round(20_000 * capScale),
        shortGrossUsd: Math.round(25_000 * capScale),
        netExposureUsd: Math.round(-5_000 * capScale),
        grossNotionalUsd: Math.round(45_000 * capScale),
        rawDailyVolUsd: Math.round(1_535 * capScale),
        hedgedDailyVolUsd: Math.round(525 * capScale),
        volReductionPct: 65.8,
        maintenanceMarginUsd: Math.round(450 * capScale),
        initialMarginUsd: Math.round(4_500 * capScale),
        requiredMarginUsd: Math.round(4_100 * capScale),
        baselineMarginUsd: Math.round(7_300 * capScale),
        recommendedMarginUsd: Math.round(4_100 * capScale),
        marginSharePct: 50.0,
        venueEffectiveLeverage: 10.98,
        safetySigmaMultiple: 3.5,
        stress3SigmaUsd: Math.round(1_575 * capScale),
        stress3SigmaPctOfMargin: 38.4,
        minIntraVenueCorr: 0.87,
      },
    ],
    pairs: [
      {
        assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto',
        isAnchor: query.anchorSymbol.includes('BTC'),
        role: 'dual_positive', roleLabel: '双向收息',
        longVenue: 'hyperliquid', longVenueName: 'Hyperliquid',
        shortVenue: 'binance', shortVenueName: 'Binance',
        longSymbol: 'BTC', shortSymbol: 'BTCUSDT',
        longQuoteCurrency: 'USDC', shortQuoteCurrency: 'USDT',
        longScaled: false, shortScaled: false,
        notionalUsd: Math.round(25_000 * capScale), weightSharePct: 55.6,
        longAnn: -0.04, shortAnn: 0.17, netAnn: 0.21, historyMeanAnn: 0.20, historySource: 'settled', effectiveAnn: 0.20,
        openSpreadBps: 1.2, closeSpreadBps: -1.4,
        longSpreadBps: 0.6, shortSpreadBps: 0.5, longFeeBps: 1.5, shortFeeBps: 2.0,
        wearBps: 3.8, wearUsd: 9.5 * capScale, costComplete: true, missingCostNote: null, dailyVol: 0.031,
        fdvUsd: 1_850_000_000_000, marketCapUsd: 1_800_000_000_000, totalOiUsd: 24_000_000_000,
        minLegOiUsd: 3_600_000_000, minLegVolume24hUsd: 8_200_000_000, pairStdAnn: 0.028,
        crossExAvailable: true, crossExEffectiveLeverage: 4.3, crossExSupportCross: true,
      },
      {
        assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto',
        isAnchor: query.anchorSymbol.includes('ETH'),
        role: 'margin_shield', roleLabel: '保证金护盾',
        longVenue: 'binance', longVenueName: 'Binance',
        shortVenue: 'hyperliquid', shortVenueName: 'Hyperliquid',
        longSymbol: 'ETHUSDT', shortSymbol: 'ETH',
        longQuoteCurrency: 'USDT', shortQuoteCurrency: 'USDC',
        longScaled: false, shortScaled: false,
        notionalUsd: Math.round(20_000 * capScale), weightSharePct: 44.4,
        longAnn: 0.02, shortAnn: 0.16, netAnn: 0.14, historyMeanAnn: 0.15, historySource: 'settled', effectiveAnn: 0.15,
        openSpreadBps: 0.8, closeSpreadBps: -1.1,
        longSpreadBps: 0.5, shortSpreadBps: 0.7, longFeeBps: 2.0, shortFeeBps: 1.5,
        wearBps: 4.2, wearUsd: 8.5 * capScale, costComplete: true, missingCostNote: null, dailyVol: 0.038,
        fdvUsd: 350_000_000_000, marketCapUsd: 350_000_000_000, totalOiUsd: 11_000_000_000,
        minLegOiUsd: 2_800_000_000, minLegVolume24hUsd: 6_200_000_000, pairStdAnn: 0.032,
        crossExAvailable: true, crossExEffectiveLeverage: 4.3, crossExSupportCross: true,
      },
    ],
    notes: ['双所内部 BTC/ETH 高相关性对冲，单所日波动减震 >62%'],
  };

  const row6Cycle = {
    ...row4Dual,
    id: 'ml-6-cycle-init-jelly-eden',
    legCount: 6,
    pairCount: 3,
    venueCount: 3,
    topology: 'multi_venue',
    topologyLabel: '6腿·3所环路',
    venues: ['hyperliquid', 'binance', 'lighter'],
    symbols: ['INIT', 'JELLYJELLY', 'EDEN'],
    hasAnchor: ['INIT', 'JELLYJELLY', 'EDEN'].some(s => query.anchorSymbol.includes(s)),
    score: { total: 52.4, capacity: 18, utilization: 33, yield: 96, wear: 73, stability: 44, weights: MULTI_LEG_SCORE_WEIGHTS },
    quality: {
      ...row4Dual.quality,
      assetTier: 'small',
      isBlueChip: false,
      minFdvUsd: 85_000_000,
      weightedFdvUsd: 110_000_000,
      bottleneckOiUsd: 1_900_000,
      minAssetTotalOiUsd: 5_200_000,
      maxAbsLegAnn: 6.4,
      antiAdlScore: 28,
      adlRiskLevel: 'high',
    },
    utilization: {
      ...row4Dual.utilization,
      effectiveSingleSideLeverage: 1.52,
      effectiveGrossLeverage: 3.04,
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 0.35,
      belowCrossEx: true,
    },
    venueBreakdown: [
      ...row4Dual.venueBreakdown,
      {
        ...row4Dual.venueBreakdown[0],
        venue: 'lighter',
        venueName: 'Lighter',
        longLegs: [{
          assetKey: 'crypto:SOL', symbol: 'SOL', contractSymbol: 'SOL', quoteCurrency: 'USDC',
          side: 'long', notionalUsd: Math.round(15_000 * capScale), pairWeightPct: 33.3,
          annualized: -0.02, carryContributionAnn: 0.02, dailyVol: 0.044, effectiveMaxLeverage: query.maxLeverage, mmr: 0.015,
        }],
        shortLegs: [{
          assetKey: 'crypto:BTC', symbol: 'BTC', contractSymbol: 'BTC', quoteCurrency: 'USDC',
          side: 'short', notionalUsd: Math.round(15_000 * capScale), pairWeightPct: 33.3,
          annualized: 0.14, carryContributionAnn: 0.14, dailyVol: 0.031, effectiveMaxLeverage: query.maxLeverage, mmr: 0.01,
        }],
        volReductionPct: 54.6,
        marginSharePct: 33.3,
      },
    ],
    pairs: [
      ...row4Dual.pairs,
      {
        ...row4Dual.pairs[0],
        assetKey: 'crypto:SOL', symbol: 'SOL',
        isAnchor: query.anchorSymbol.includes('SOL'),
        role: 'primary_carry', roleLabel: '主力收息',
        longVenue: 'lighter', longVenueName: 'Lighter',
        shortVenue: 'binance', shortVenueName: 'Binance',
        longSymbol: 'SOL', shortSymbol: 'SOLUSDT',
        longQuoteCurrency: 'USDC', shortQuoteCurrency: 'USDT',
        notionalUsd: Math.round(15_000 * capScale), weightSharePct: 33.3,
      },
    ],
  };

  const row8DualIncomplete = {
    ...row4Dual,
    id: 'ml-8-dual-incomplete-kraken',
    legCount: 8,
    pairCount: 4,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '8腿·双所对冲',
    venues: ['kraken', 'binance'],
    symbols: ['BTC', 'ETH', 'SOL', 'CAP'],
    hasAnchor: ['BTC', 'ETH', 'SOL', 'CAP'].some(s => query.anchorSymbol.includes(s)),
    costComplete: false,
    score: { total: 48.5, capacity: 64, utilization: 78, yield: 72, wear: 25, stability: 70, weights: MULTI_LEG_SCORE_WEIGHTS },
    yield: {
      ...row4Dual.yield,
      netRoeAnn: null,
      expectedNetUsd: null,
      conservativeNetUsd: null,
      holdingReturnPct: null,
    },
    wear: {
      ...row4Dual.wear,
      costComplete: false,
      missingCostNote: 'Kraken PF_XBTUSD 缺少公开 Taker 费率，磨损未按 0 计入',
      totalSpreadBps: null,
      totalFeeBps: null,
      totalSlippageBps: null,
      totalWearBps: null,
      totalWearUsd: null,
      paybackDays: null,
      paybackHours: null,
    },
    pairs: [
      {
        ...row4Dual.pairs[0],
        longVenue: 'kraken',
        longVenueName: 'Kraken',
        longSymbol: 'PF_XBTUSD',
        longQuoteCurrency: 'USD',
        costComplete: false,
        wearBps: null,
        wearUsd: null,
        missingCostNote: 'Kraken 缺少公开 Taker 费率',
      },
      row4Dual.pairs[1],
    ],
  };

  const row4EquityAnchor = {
    ...row4Dual,
    id: 'ml-4-equity-koru-aapl',
    legCount: 4,
    pairCount: 2,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '4腿·双所对冲',
    category: 'equity',
    venues: ['variational', 'rh-lighter'],
    symbols: ['KORU', 'AAPL'],
    hasAnchor: query.anchorSymbol.includes('KORU') || query.anchorSymbol.includes('AAPL'),
    utilization: {
      ...row4Dual.utilization,
      crossExMode: 'none',
      crossExCoveragePct: 0,
      crossExEffectiveLeverage: null,
      vsCrossExRatio: null,
      belowCrossEx: false,
    },
    venueBreakdown: [
      {
        ...row4Dual.venueBreakdown[0],
        venue: 'variational',
        venueName: 'Variational',
        longLegs: [{
          assetKey: 'equity:KORU', symbol: 'KORU', contractSymbol: 'KORU', quoteCurrency: 'USDC',
          side: 'long', notionalUsd: Math.round(25_000 * capScale), pairWeightPct: 55.6,
          annualized: 0.0, carryContributionAnn: 0.0, dailyVol: 0.042, effectiveMaxLeverage: 5, mmr: 0.05,
        }],
        shortLegs: [{
          assetKey: 'equity:AAPL', symbol: 'AAPL', contractSymbol: 'AAPL', quoteCurrency: 'USDC',
          side: 'short', notionalUsd: Math.round(20_000 * capScale), pairWeightPct: 44.4,
          annualized: 0.12, carryContributionAnn: 0.12, dailyVol: 0.022, effectiveMaxLeverage: 5, mmr: 0.05,
        }],
      },
      {
        ...row4Dual.venueBreakdown[1],
        venue: 'rh-lighter',
        venueName: 'rh-Lighter',
        longLegs: [{
          assetKey: 'equity:AAPL', symbol: 'AAPL', contractSymbol: 'AAPL', quoteCurrency: 'USDG',
          side: 'long', notionalUsd: Math.round(20_000 * capScale), pairWeightPct: 44.4,
          annualized: 0.01, carryContributionAnn: -0.01, dailyVol: 0.022, effectiveMaxLeverage: 5, mmr: 0.05,
        }],
        shortLegs: [{
          assetKey: 'equity:KORU', symbol: 'KORU', contractSymbol: 'KORU', quoteCurrency: 'USDG',
          side: 'short', notionalUsd: Math.round(25_000 * capScale), pairWeightPct: 55.6,
          annualized: 0.24, carryContributionAnn: 0.24, dailyVol: 0.042, effectiveMaxLeverage: 5, mmr: 0.05,
        }],
      },
    ],
    pairs: [
      {
        ...row4Dual.pairs[0],
        assetKey: 'equity:KORU', symbol: 'KORU', category: 'equity',
        isAnchor: query.anchorSymbol.includes('KORU'),
        role: 'primary_carry', roleLabel: '主力收息',
        longVenue: 'variational', longVenueName: 'Variational',
        shortVenue: 'rh-lighter', shortVenueName: 'rh-Lighter',
        longSymbol: 'KORU', shortSymbol: 'KORU',
        longQuoteCurrency: 'USDC', shortQuoteCurrency: 'USDG',
      },
      {
        ...row4Dual.pairs[1],
        assetKey: 'equity:AAPL', symbol: 'AAPL', category: 'equity',
        isAnchor: query.anchorSymbol.includes('AAPL'),
        role: 'margin_shield', roleLabel: '保证金护盾',
        longVenue: 'rh-lighter', longVenueName: 'rh-Lighter',
        shortVenue: 'variational', shortVenueName: 'Variational',
        longSymbol: 'AAPL', shortSymbol: 'AAPL',
        longQuoteCurrency: 'USDG', shortQuoteCurrency: 'USDC',
      },
    ],
  };

  const all = [row4Dual, row6Cycle, row8DualIncomplete, row4EquityAnchor];
  return all.filter(r => {
    if (query.legCount !== 'all' && r.legCount !== query.legCount) return false;
    if (query.topology !== 'all' && r.topology !== query.topology) return false;
    if (query.category !== 'all' && r.category !== query.category) return false;
    if (query.venue !== 'all' && !r.venues.includes(query.venue)) return false;
    if (query.anchorSymbol) {
      const sym = query.anchorSymbol.includes(':') ? query.anchorSymbol.split(':')[1] : query.anchorSymbol;
      if (!r.symbols.includes(sym)) return false;
    }
    if (r.utilization.worstVenueVolReductionPct < query.minVolReductionPct) return false;
    return true;
  });
}

function buildMultiLegResponse(rawQuery, clock) {
  const q = normalizeMultiLegQuery(rawQuery);
  const all = buildFixtureCandidates(q);
  const qualified = all.filter(row => multiLegWatchReason(row) === null);
  const positive = all.filter(multiLegPositive);
  const filtered = q.screen === 'all' ? all : q.screen === 'qualified' ? qualified : positive;
  return {
    generatedAt: clock,
    capturedAt: clock - 1_500,
    solveElapsedMs: 4.2,
    monitorSource: 'monitor',
    varSource: 'var_directory',
    venues: [],
    historyMeta: { ...EMPTY_MULTI_LEG_HISTORY_META, persisted: true, legSeriesCount: 16 },
    query: q,
    kpi: {
      totalCandidates: all.length,
      qualifiedCount: qualified.length,
      positiveCount: positive.length,
      bestConservativeNetUsd: qualified[0]?.yield.conservativeNetUsd ?? null,
      bestConservativeLabel: qualified[0]?.symbols.join(' + ') ?? null,
      count4Leg: all.filter(r => r.legCount === 4).length,
      count6Leg: all.filter(r => r.legCount === 6).length,
      count8Leg: all.filter(r => r.legCount === 8).length,
      bestNetRoeAnn: filtered.find(r => r.yield.netRoeAnn !== null)?.yield.netRoeAnn ?? null,
      bestNetRoeLabel: 'BTC + ETH · Hyperliquid ↔ Binance',
      bestVolReductionPct: filtered[0]?.utilization.worstVenueVolReductionPct ?? null,
      bestEffectiveLeverage: filtered[0]?.utilization.effectiveSingleSideLeverage ?? null,
      bestUtilizationLabel: '4腿·双所对冲（单所减震 62.4%）',
      fastestPaybackDays: filtered.find(r => r.wear.paybackDays !== null)?.wear.paybackDays ?? null,
      fastestPaybackLabel: 'BTC + ETH · 0.8 天回本',
    },
    totalFiltered: filtered.length,
    totalPages: Math.max(1, Math.ceil(filtered.length / q.pageSize)),
    rows: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
    diagnostics: {
      eligibleAssets: 6,
      returnReadyAssets: 6,
      commonReturnSamplesCrypto: 95,
      commonReturnSamplesEquity: 95,
      evaluatedTopologies: 18,
      budgetLimited: true,
      prunedByCorrelation: 4,
      prunedByVolReduction: 2,
      degradedReason: null,
    },
    storageAvailable: true,
    storageError: null,
  };
}

async function startMultiLegSite(t, size, options = {}) {
  const clock = Date.UTC(2026, 11, 20, 10, 0, 0);
  const latestBucket = fundingArbBucketFloor(clock);
  const multiLegRequests = [];

  const site = await serve(t, async h => {
    const seed = openFundingArbStore({ dir: h.dir, now: () => clock, asyncHydrate: false, log: () => {} });
    for (let i = 95; i >= 1; i--) {
      const bt = latestBucket - i * FUNDING_ARB_STEP_MS;
      const wave = Math.sin(i / 5) * 0.012;
      seed.recordBuckets([
        { assetKey: 'crypto:BTC', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'binance', contractSymbol: 'BTCUSDT', quoteCurrency: 'USDT', scaled: false }), bid: 95_000 * (1 + wave), ask: 95_010 * (1 + wave), bidAskAt: bt, annRate: 0.17, rate: 0.17 / 1095, intervalH: 8, spreadBps: 1.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 2 },
        { assetKey: 'crypto:BTC', venue: 'hyperliquid', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'hyperliquid', contractSymbol: 'BTC', quoteCurrency: 'USDC', scaled: false }), bid: 94_995 * (1 + wave), ask: 95_005 * (1 + wave), bidAskAt: bt, annRate: -0.04, rate: -0.04 / 8760, intervalH: 1, spreadBps: 1.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 1.5 },
        { assetKey: 'crypto:ETH', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:ETH', venue: 'binance', contractSymbol: 'ETHUSDT', quoteCurrency: 'USDT', scaled: false }), bid: 3_400 * (1 + wave * 1.1), ask: 3_401 * (1 + wave * 1.1), bidAskAt: bt, annRate: 0.02, rate: 0.02 / 1095, intervalH: 8, spreadBps: 1.2, spread1kBps: null, spread100kBps: null, takerFeeBps: 2 },
        { assetKey: 'crypto:ETH', venue: 'hyperliquid', identity: legIdentity({ assetKey: 'crypto:ETH', venue: 'hyperliquid', contractSymbol: 'ETH', quoteCurrency: 'USDC', scaled: false }), bid: 3_400.5 * (1 + wave * 1.1), ask: 3_401.5 * (1 + wave * 1.1), bidAskAt: bt, annRate: 0.16, rate: 0.16 / 8760, intervalH: 1, spreadBps: 1.2, spread1kBps: null, spread100kBps: null, takerFeeBps: 1.5 },
      ], bt);
    }
    seed.close();

    const feed = createFundingArbFeed({
      dir: h.dir,
      now: () => clock,
      asyncHydrate: false,
      perpetual: () => ({
        running: () => true,
        venueOnline: () => true,
        liveQuotes: () => [
          { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.17 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 95_000, ask: 95_010, mark: 95_005, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: -0.04 / 8760, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 94_995, ask: 95_005, mark: 95_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.02 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 3_400, ask: 3_401, mark: 3_400.5, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'hyperliquid', symbol: 'ETH', base: 'ETH', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: 0.16 / 8760, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 3_400.5, ask: 3_401.5, mark: 3_401, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        ],
      }),
      enableExternalFallback: false,
      log: () => {},
    });
    t.after(() => feed.close());
    await feed.sampleOnce();

    const multiLegHandler = q => {
      multiLegRequests.push(q);
      const base = buildMultiLegResponse(q, clock);
      return options.transformMultiLeg ? options.transformMultiLeg(base, q) : base;
    };

    const viewsTarget = {
      fundingIssues: query => feed.fundingIssues(query),
      retryFunding: body => feed.retryFunding(body),
      state: (q, opts) => feed.stateView(q, opts),
      detail: (k, opts) => feed.detailView(k, opts),
      refresh: s => feed.refreshNow(s),
      saveWatchlist: i => feed.saveWatchlist(i),
      deleteWatchlist: id => feed.deleteWatchlist(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: b => feed.saveAlerts(b),
      testAlert: () => feed.testAlert(),
      multiLeg: multiLegHandler,
      multiLegView: multiLegHandler,
    };
    const baseHttp = fundingArbHttp(new Proxy(viewsTarget, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        if (typeof prop === 'string' && prop.toLowerCase().includes('multileg')) return multiLegHandler;
        return undefined;
      },
    }));

    const modules = [baseHttp];
    if (!baseHttp.routes.some(r => r.path === '/api/funding-arb/multi-leg')) {
      modules.push({
        key: 'fundingArbMultiLegFixture',
        enabled: () => true,
        routes: [{
          method: 'GET',
          path: '/api/funding-arb/multi-leg',
          handle(request) {
            const parsed = parseMultiLegSearchParams(request.url.searchParams, { rejectUnknownKeys: true });
            if (!parsed.ok) {
              return { status: 400, body: { code: 'invalid_input', message: parsed.error } };
            }
            return { status: 200, body: multiLegHandler(parsed.value) };
          },
        }],
      });
    }

    return {
      moduleHttp: registerModuleHttp(modules),
      shell: () => ({ modules: { fundingArb: true, nativeSpread: true }, monitor: {} }),
    };
  });

  const page = await openPage(t, browser, site, size);
  if (options.installClock) {
    await page.clock.install({ time: new Date(clock) });
  } else {
    await page.clock.setFixedTime(new Date(clock));
  }
  return { site, page, multiLegRequests, clock };
}

async function assertCleanMultiLegLayout(page, label) {
  const stats = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: [...document.querySelectorAll('.funding-arb-page [style]')].filter(el => !el.classList.contains('svg-plot-tooltip')).length,
  }));
  assert.equal(stats.overflowX, 0, `${label} 不得出现页面级横向溢出（overflowX=${stats.overflowX}）`);
  assert.equal(stats.inlineStyles, 0, `${label} 业务 DOM 不得出现内联 style=`);
}

describe('funding-arb multi-leg solver browser acceptance', { concurrency: 2 }, () => {
  for (const size of [viewport, mobile]) test(`机会榜与多腿输入后立即离开，首个请求恢复各自筛选 ${size.width}`, async t => {
    const { site, page } = await startMultiLegSite(t, size);
    await page.goto(site.origin + '/#/funding-arb');
    const toggle = page.locator('.funding-arb-filter-toggle');
    const search = page.getByLabel('搜索标的代码');
    const minGap = page.getByLabel('最低净年化百分比');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await minGap.fill('12.5');
    await search.fill('BTC');
    const [first] = await Promise.all([page.waitForRequest('**/api/funding-arb/state?*'), page.reload()]);
    const params = new URL(first.url()).searchParams;
    assert.equal(params.get('search'), 'BTC');
    assert.equal(params.get('minGap'), '12.5');
    assert.equal(params.get('page'), '1');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await search.inputValue(), 'BTC');
    assert.equal(await minGap.inputValue(), '12.5');
    await assertCleanMultiLegLayout(page, '机会榜恢复');
    await page.getByRole('button', { name: '重置筛选' }).click();
    const tabs = page.getByRole('navigation', { name: '资金费套利工作区' });
    await tabs.getByRole('button', { name: '多腿求解' }).click();
    const anchor = page.getByLabel('锚定标的代码');
    await page.getByRole('button', { name: '缓冲与滑点' }).click();
    await anchor.fill('sol');
    const [next] = await Promise.all([page.waitForRequest('**/api/funding-arb/multi-leg?*'), page.reload()]);
    assert.equal(new URL(next.url()).searchParams.get('anchorSymbol'), 'SOL');
    assert.equal(await anchor.inputValue(), 'SOL');
    await page.getByRole('button', { name: '收起进阶参数' }).waitFor();
    await assertCleanMultiLegLayout(page, '多腿恢复');
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/multi-' + size.width + '.png', caret: 'initial' });
    await page.getByRole('button', { name: '恢复精选参数' }).click();
    await page.reload();
    assert.equal(await anchor.inputValue(), '');
    await tabs.getByRole('button', { name: '机会榜' }).click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await minGap.inputValue(), '');
  });

  test('桌面 1280×800：按需轮询、4/6/8 腿切换、锚定 KORU、展开单所保证金与逐对原生跳转、磨损缺项与离线标陈旧', async t => {
    const { site, page, multiLegRequests } = await startMultiLegSite(t, viewport);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();

    // 默认停在「机会榜」，未激活「多腿求解」页签前零 multi-leg 请求
    const tabs = page.getByRole('navigation', { name: '资金费套利工作区' });
    const multiLegTab = tabs.getByRole('button', { name: '多腿求解' });
    assert.equal(multiLegRequests.length, 0);

    // 切入「多腿求解」页签：默认开启「精选：高FDV低波强流动」（仅加密类，过滤股票 KORU+AAPL）
    await multiLegTab.click();
    const region = page.getByRole('region', { name: '原生跨所 4/6/8 腿资金费率套利求解器' });
    await region.waitFor();
    assert.ok(multiLegRequests.length >= 1);
    const mlPreset = region.getByRole('group', { name: '多腿精选与全市场切换' });
    assert.equal(await mlPreset.getByRole('button', { name: '精选：高FDV低波强流动', exact: true }).getAttribute('aria-pressed'), 'true');
    const kpi = region.getByLabel('多腿求解 KPI 摘要');
    assert.match(await kpi.innerText(), /1 \/ 3[\s\S]*4腿 1 · 6腿 1 · 8腿 1/);

    // 一键切「全市场」后展示完整 4 组候选（含股票 KORU + AAPL）
    await mlPreset.getByRole('button', { name: '全市场', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-ml-table tbody tr').length === 4);
    assert.match(await kpi.innerText(), /2 \/ 4[\s\S]*4腿 2 · 6腿 1 · 8腿 1[\s\S]*最高保守净额[\s\S]*\+48\.58 U[\s\S]*62\.4% · 5\.49×/);
    await region.getByText('已限时截断').waitFor();

    // 8 腿磨损不完整行显式提示缺项原因（绝不静默显示 0 bp）
    const table = region.getByRole('table', { name: '多腿资金费套利组合排行榜' });
    const incompleteRow = table.locator('tbody tr', { hasText: '8腿·双所对冲' });
    await incompleteRow.waitFor();
    assert.match(await incompleteRow.innerText(), /观察 · 成本缺失[\s\S]*72h 净额 —[\s\S]*保守净额 —/);
    assert.match(await incompleteRow.innerText(), /磨损数据未齐[\s\S]*Kraken PF_XBTUSD 缺少公开 Taker 费率/);

    // 展开首行「4腿·双所对冲（BTC + ETH）」，核验五维评分拆解、CrossEx 利用率对比、低 ADL/高 FDV 标签、单所保证金压力表 + 逐对拆解原生跨所跳转链接 + 零内联 style=
    const firstRow = table.locator('tbody tr').first();
    assert.match(await firstRow.innerText(), /达标 · [\s\S]*72h 净额 \+48\.58 U[\s\S]*净 ROE \+74\.2%/);
    assert.match(await firstRow.innerText(), /低ADL[\s\S]*BTC \+ ETH[\s\S]*短板FDV \$350B[\s\S]*容 94 · 用 90 · 稳 87 · 益 85 · 磨 82[\s\S]*vs CrossEx 4\.30× \(1\.28×\)/);
    // 核验低于 CrossEx 资金利用率的高息小币组合显式标记「低于CrossEx」「高ADL」并排在 BTC + ETH 之后
    const belowCxRow = table.locator('tbody tr', { hasText: 'INIT + JELLYJELLY + EDEN' });
    assert.match(await belowCxRow.innerText(), /观察 · ADL 风险高/);
    assert.match(await belowCxRow.innerText(), /高ADL[\s\S]*INIT \+ JELLYJELLY \+ EDEN[\s\S]*低于CrossEx[\s\S]*单边 1\.52×[\s\S]*低于 CrossEx 4\.30×/);

    await firstRow.getByRole('button', { name: '保证金与拆解' }).click();
    const detailBox = region.getByRole('region', { name: /ml-4-dual-btc-eth 单所保证金护盾与逐腿拆解/ });
    await detailBox.waitFor();
    assert.match(await detailBox.innerText(), /五维综合评分拆解（86\.4 \/ 100）[\s\S]*大容量与抗ADL（权重 25%）[\s\S]*CrossEx 同口径基准 4\.30×/);

    const venueTable = detailBox.getByRole('table', { name: '单所保证金压力与配资建议表' });
    assert.match(await venueTable.innerText(), /Hyperliquid[\s\S]*多[\s\S]*BTC[\s\S]*空[\s\S]*ETH[\s\S]*减震 62\.4%/);
    assert.match(await venueTable.innerText(), /Binance[\s\S]*多[\s\S]*ETH[\s\S]*空[\s\S]*BTC[\s\S]*减震 65\.8%/);

    const pairTable = detailBox.getByRole('table', { name: '逐标的跨所对拆解表' });
    assert.match(await pairTable.innerText(), /双向收息[\s\S]*FDV \$1\.85T[\s\S]*CrossEx 4\.30×[\s\S]*保证金护盾/);
    assert.ok(await pairTable.locator('a[href="#/native-spread/BTCUSDT/hyperliquid/binance"]').isVisible());
    assert.ok(await pairTable.locator('a[href="#/native-spread/ETHUSDT/binance/hyperliquid"]').isVisible());
    await assertCleanMultiLegLayout(page, '桌面 1280 展开单所保证金详情');

    // 4 / 6 / 8 腿切换
    const legGroup = region.getByRole('group', { name: '多腿组合腿数' });
    await legGroup.getByRole('button', { name: '6腿' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-ml-table tbody tr').length === 1);
    assert.match(await table.innerText(), /6腿·3所环路/);
    await kpi.getByText('本轮没有达标组合').waitFor();
    assert.doesNotMatch(await kpi.innerText(), /最高保守净额|最快回本/);
    const screen = region.getByRole('group', { name: '多腿方案筛选' });
    await screen.getByRole('button', { name: '仅达标 0' }).click();
    await region.getByText(/当前筛选下没有匹配组合/).waitFor();
    assert.equal(multiLegRequests.at(-1).screen, 'qualified');
    await screen.getByRole('button', { name: '净额为正 1' }).click();
    await table.waitFor();
    assert.equal(multiLegRequests.at(-1).screen, 'positive');
    await screen.getByRole('button', { name: '全部 1' }).click();

    await legGroup.getByRole('button', { name: '全部' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-ml-table tbody tr').length >= 4);

    // 锚定标的类别冲突 -> 切换类别至「股票ETF」立即重验清除报错并生效；再提交参数表单
    const catGroup = region.getByRole('group', { name: '多腿资产类别' });
    await catGroup.getByRole('button', { name: '加密' }).click();
    await region.getByLabel('锚定标的代码').fill('equity:KORU');
    const alertBox = region.getByRole('alert');
    await alertBox.waitFor();
    assert.match(await alertBox.innerText(), /冲突/);
    await catGroup.getByRole('button', { name: '股票ETF' }).click();
    assert.equal(await alertBox.count(), 0, '切换到兼容类别后须立即重验并清除锚定冲突报错');
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-ml-table tbody tr').length === 1);
    assert.match(await table.innerText(), /含锚定[\s\S]*KORU \+ AAPL[\s\S]*Variational[\s\S]*rh-Lighter/);

    await region.getByLabel('多腿排序方式').selectOption('capacityDesc');
    await page.waitForFunction(() => true);
    await region.getByLabel('目标本金 ($)').fill('20000');
    await region.getByRole('button', { name: '重新求解' }).click();
    await region.getByText(/本金 \$20,000/).waitFor();
    assert.equal(multiLegRequests.at(-1).capitalUsd, 20_000);
    assert.equal(multiLegRequests.at(-1).sort, 'capacityDesc');

    // 离线保留旧快照并显著标陈旧
    await page.context().setOffline(true);
    await region.getByText(/网络离线：当前保留上次多腿求解快照/).waitFor();
    assert.match(await table.innerText(), /KORU \+ AAPL/);
    await page.context().setOffline(false);

    // 切走页签后重置停止轮询，原「机会榜」100% 正常工作
    await tabs.getByRole('button', { name: '机会榜' }).click();
    await page.getByRole('region', { name: '全市场跨所资金费机会榜' }).waitFor();
    const countAfterLeave = multiLegRequests.length;
    await page.route('**/api/funding-arb/multi-leg*', route => json(route, { code: 'unexpected_poll' }, 500));
    await assertCleanMultiLegLayout(page, '切回机会榜');
    assert.equal(multiLegRequests.length, countAfterLeave);
  });

  test('移动端 390×844：切换 4/6/8 腿并展开单所保证金与逐腿拆解表，零横向溢出、零内联 style=、零 CSP 报错', async t => {
    const { site, page } = await startMultiLegSite(t, mobile);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();
    await assertCleanMultiLegLayout(page, '移动端机会榜');

    await page.getByRole('navigation', { name: '资金费套利工作区' }).getByRole('button', { name: '多腿求解' }).click();
    const region = page.getByRole('region', { name: '原生跨所 4/6/8 腿资金费率套利求解器' });
    await region.waitFor();
    await assertCleanMultiLegLayout(page, '移动端多腿求解折叠态');

    // 展开首行详情（含两张宽表包裹在 .table-wrap 内），校验整页零横向溢出与零 style=
    const firstRow = region.locator('.funding-arb-ml-table tbody tr').first();
    await firstRow.getByRole('button', { name: '保证金与拆解' }).click();
    await region.getByRole('table', { name: '单所保证金压力与配资建议表' }).waitFor();
    await region.getByRole('table', { name: '逐标的跨所对拆解表' }).waitFor();
    await assertCleanMultiLegLayout(page, '移动端 390 展开单所保证金与逐腿拆解态');

    // 切换 8 腿并展开磨损缺项行核验
    await region.getByRole('group', { name: '多腿组合腿数' }).getByRole('button', { name: '8腿' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-ml-table tbody tr').length === 1);
    await region.locator('.funding-arb-ml-table tbody tr').first().getByRole('button', { name: '保证金与拆解' }).click();
    await region.getByText(/暂不支持直跳/).waitFor();
    await assertCleanMultiLegLayout(page, '移动端 390 展开 8 腿磨损缺项详情');
  });

  test('真实后端全链路联调（fundingArbHttp(fundingArbViews(feed)) -> solveMultiLegFundingArb）：4/6/8 腿、多所环路、锚定 SOL 与双视口零溢出', async t => {
    const STEP = FUNDING_ARB_STEP_MS;
    const BUCKETS = 64;
    const BASE = fundingArbBucketFloor(Date.UTC(2026, 11, 26, 18, 0, 0));
    let clock = BASE - (BUCKETS - 1) * STEP + 2_000;

    const assets = [
      { base: 'BTC', symbol: 'BTCUSDT', p0: 95_000, vol: 0.0045 },
      { base: 'ETH', symbol: 'ETHUSDT', p0: 3_400, vol: 0.0052 },
      { base: 'SOL', symbol: 'SOLUSDT', p0: 190, vol: 0.0060 },
      { base: 'ARB', symbol: 'ARBUSDT', p0: 1.10, vol: 0.0065 },
    ];
    const venues = ['binance', 'bybit', 'hyperliquid', 'lighter'];
    const annMatrix = {
      binance: { BTC: -0.08, ETH: 0.42, SOL: -0.06, ARB: 0.38 },
      bybit: { BTC: 0.40, ETH: -0.07, SOL: 0.35, ARB: -0.05 },
      hyperliquid: { BTC: 0.36, ETH: 0.34, SOL: -0.09, ARB: -0.08 },
      lighter: { BTC: -0.05, ETH: -0.06, SOL: 0.44, ARB: 0.41 },
    };

    const currentMids = { BTC: 95_000, ETH: 3_400, SOL: 190, ARB: 1.10 };
    let lcg = 20261226 >>> 0;
    const rand = () => {
      lcg = (Math.imul(1664525, lcg) + 1013904223) >>> 0;
      return lcg / 0x100000000;
    };

    let currentQuotes = [];
    const buildQuotesAt = ts => {
      const out = [];
      for (const a of assets) {
        const mid = currentMids[a.base];
        const halfSpread = mid * 0.0001;
        for (const v of venues) {
          const ann = annMatrix[v][a.base];
          out.push({
            exchange: v,
            symbol: a.symbol,
            base: a.base,
            quoteCurrency: 'USDT',
            assetClass: 'crypto',
            comparable: true,
            delisting: false,
            historyIdentity: `${v}-${a.base}-v1`,
            listedAt: Date.UTC(2025, 0, 1),
            fundingRate: ann / 1095,
            fundingIntervalHours: 8,
            nextFundingAt: ts + 4 * 3_600_000,
            fundingAt: ts - 1_000,
            bid: mid - halfSpread,
            ask: mid + halfSpread,
            mark: mid,
            bidAskAt: ts - 500,
            markAt: ts - 500,
            receivedAt: ts - 500,
          });
        }
      }
      return out;
    };

    const site = await serve(t, async h => {
      const feed = createFundingArbFeed({
        dir: h.dir,
        now: () => clock,
        asyncHydrate: false,
        enableExternalFallback: false,
        perpetual: () => ({ running: () => true, venueOnline: () => true, liveQuotes: () => currentQuotes }),
        log: () => {},
      });
      t.after(() => feed.close());

      for (let b = 0; b < BUCKETS; b++) {
        const bucketTs = BASE - (BUCKETS - 1 - b) * STEP + 2_000;
        clock = bucketTs;
        const marketShock = (rand() - 0.5) * 2.4;
        for (const a of assets) {
          const idio = (rand() - 0.5) * 0.35;
          const ret = a.vol * (0.92 * marketShock + 0.08 * idio);
          currentMids[a.base] = Math.max(0.05, currentMids[a.base] * Math.exp(ret));
        }
        currentQuotes = buildQuotesAt(bucketTs);
        await feed.sampleOnce();
      }

      // 直连真实 fundingArbHttp(fundingArbViews(feed))，零 mock 覆盖
      return {
        moduleHttp: registerModuleHttp([fundingArbHttp(fundingArbViews(feed))]),
        shell: () => ({ modules: { fundingArb: true, nativeSpread: true }, monitor: {} }),
      };
    });

    const page = await openPage(t, browser, site, viewport);
    await page.clock.setFixedTime(new Date(clock));
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('navigation', { name: '资金费套利工作区' }).getByRole('button', { name: '多腿求解' }).click();

    const region = page.getByRole('region', { name: '原生跨所 4/6/8 腿资金费率套利求解器' });
    await region.waitFor();
    await region.getByRole('group', { name: '多腿精选与全市场切换' }).getByRole('button', { name: '全市场', exact: true }).click();
    await region.getByRole('group', { name: '多腿统计窗口' }).getByRole('button', { name: '24h' }).click();

    const table = region.getByRole('table', { name: '多腿资金费套利组合排行榜' });
    await table.locator('tbody tr').first().waitFor();

    const kpiText = await region.getByLabel('多腿求解 KPI 摘要').innerText();
    assert.match(kpiText, /4腿 [1-9]\d* · 6腿 [1-9]\d* · 8腿 [1-9]\d*/);

    // 切换至「多所环路」验证真实求解器产出的 3~4 所环路/平衡图方案在前端渲染与展开
    await region.getByRole('group', { name: '多腿拓扑结构' }).getByRole('button', { name: '多所环路' }).click();
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll('.funding-arb-ml-table tbody tr')];
      return rows.length > 0 && rows.every(r => !r.textContent.includes('双所对冲') && (r.textContent.includes('环路') || r.textContent.includes('3所平衡')));
    });

    // 锚定 SOL 展开首行核验真实单所保证金减震与逐对拆解
    await region.getByLabel('锚定标的代码').fill('SOL');
    await region.locator('.funding-arb-ml-table tbody tr', { hasText: '含锚定' }).first().waitFor();
    const solRow = region.locator('.funding-arb-ml-table tbody tr').first();
    await solRow.getByRole('button', { name: '保证金与拆解' }).click();

    const venueTable = region.getByRole('table', { name: '单所保证金压力与配资建议表' });
    await venueTable.waitFor();
    assert.match(await venueTable.innerText(), /减震 \d+\.\d+%/);
    const pairTable = region.getByRole('table', { name: '逐标的跨所对拆解表' });
    assert.match(await pairTable.innerText(), /SOL[\s\S]*锚定标的/);
    await assertCleanMultiLegLayout(page, '真实后端联调 1280×800');

    await page.setViewportSize(mobile);
    await assertCleanMultiLegLayout(page, '真实后端联调 390×844');
  });

  test('展开详情防自动刷新冲刷：在途轮询晚到、8s 周期推进与切后台恢复均保留已展开拆解表，手动刷新原地更新，收起后恢复轮询', async t => {
    let phase = 'initial';
    const { site, page, multiLegRequests, clock: baseClock } = await startMultiLegSite(t, viewport, {
      installClock: true,
      transformMultiLeg(resp) {
        if (phase === 'churned') {
          const remaining = resp.rows.filter(r => r.id !== 'ml-4-dual-btc-eth');
          return { ...resp, rows: remaining, totalFiltered: remaining.length };
        }
        if (phase === 'manual_updated') {
          const updated = resp.rows.map(r => (r.id === 'ml-4-dual-btc-eth'
            ? { ...r, yield: { ...r.yield, netRoeAnn: 0.886 } }
            : r));
          return { ...resp, rows: updated };
        }
        return resp;
      },
    });
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('navigation', { name: '资金费套利工作区' }).getByRole('button', { name: '多腿求解' }).click();

    const region = page.getByRole('region', { name: '原生跨所 4/6/8 腿资金费率套利求解器' });
    await region.waitFor();
    const table = region.getByRole('table', { name: '多腿资金费套利组合排行榜' });
    const btcEthRow = table.locator('tbody tr', { hasText: 'BTC + ETH' }).first();
    await btcEthRow.waitFor();
    assert.equal(await region.getByText('自动刷新已暂停 · 收起恢复').count(), 0);

    // 1) 拦截下一次 8s 自动轮询使其处于在途状态，随后用户点开「保证金与拆解」，再放行不含该组合的晚到响应
    const inflight = await nextRequest(page, '**/api/funding-arb/multi-leg*');
    await page.clock.fastForward(8_200);
    const heldRoute = await inflight.taken;

    await btcEthRow.getByRole('button', { name: '保证金与拆解' }).click();
    const detailBox = region.getByRole('region', { name: /ml-4-dual-btc-eth 单所保证金护盾与逐腿拆解/ });
    await detailBox.waitFor();
    await region.getByText('自动刷新已暂停 · 收起恢复').waitFor();

    phase = 'churned';
    const churnedBody = buildMultiLegResponse(normalizeMultiLegQuery({}), baseClock);
    churnedBody.rows = churnedBody.rows.filter(r => r.id !== 'ml-4-dual-btc-eth');
    churnedBody.totalFiltered = churnedBody.rows.length;
    await lateReply(heldRoute, churnedBody);

    // 晚到在途响应不得刷掉已展开的详情拆解表
    assert.ok(await detailBox.isVisible(), '晚到在途轮询不得刷掉已展开的详情拆解');
    assert.ok(await btcEthRow.getByRole('button', { name: '收起详情' }).isVisible());

    // 2) 继续推进 20 秒（超过两个 8s 轮询周期），期间零新增自动轮询请求，且双视口零溢出
    const countWhilePaused = multiLegRequests.length;
    await page.clock.fastForward(20_000);
    assert.equal(multiLegRequests.length, countWhilePaused, '详情展开期间后台 8s 自动轮询须暂停');
    assert.ok(await detailBox.isVisible());

    // 3) 切到后台标签页再切回前台：展开项依然保留不被刷掉
    await hidden(page, true);
    await hidden(page, false);
    assert.ok(await detailBox.isVisible(), '切后台再切回前台后已展开详情仍须保留');
    await assertCleanMultiLegLayout(page, '桌面 1280 展开暂停态');
    await page.setViewportSize(mobile);
    await assertCleanMultiLegLayout(page, '移动 390 展开暂停态');
    await page.setViewportSize(viewport);

    // 4) 展开期间用户主动点击「刷新求解」：允许原地刷新该展开组合的最新数值并继续保持展开暂停态
    phase = 'manual_updated';
    await region.getByRole('button', { name: '刷新求解' }).click();
    await table.locator('tbody tr', { hasText: '+88.6%' }).first().waitFor();
    assert.ok(await detailBox.isVisible(), '主动点击刷新求解后仍存在的展开行须原地更新并保持展开');
    assert.ok(await region.getByText('自动刷新已暂停 · 收起恢复').isVisible());

    // 5) 用户点击「收起详情」：暂停徽章消失，自动轮询立即恢复并在下个周期刷新为最新列表
    phase = 'churned';
    await btcEthRow.getByRole('button', { name: '收起详情' }).click();
    assert.equal(await detailBox.count(), 0);
    assert.equal(await region.getByText('自动刷新已暂停 · 收起恢复').count(), 0);

    const beforeResumePoll = multiLegRequests.length;
    await page.clock.fastForward(8_500);
    await page.waitForFunction(() => {
      const tbl = document.querySelector('.funding-arb-ml-table');
      return Boolean(tbl) && !tbl.textContent?.includes('+88.6%') && tbl.querySelectorAll('tbody tr').length === 2;
    });
    assert.ok(multiLegRequests.length > beforeResumePoll, '收起详情后应恢复 8s 自动轮询并更新列表');
  });
});
