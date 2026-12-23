import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertAllowedDirection,
  commonCoarserStep,
  computeCapitalPlan,
  computeDividendTermsHash,
  computeExposureView,
  computeExternalSignedQty,
  computeLagGuard,
  computeTieredMargin,
  detectFundingTrap,
  evaluateDividendTermsGate,
  planAlignedFourLegShares,
  planRepairOrders,
} from '../src/exdiv-arb/bitget-koru/pricing.ts';
import {
  BITGET_KORU_CL_ORD_ID_RE,
  BitgetKoruError,
  KORU_SYMBOL,
  SKHYNIX_SYMBOL,
  SKHY_SYMBOL,
  VERIFIED_FALLBACK_TIERS,
  defaultBitgetKoruConfig,
  formatBitgetKoruClOrdId,
  type BitgetKoruLegQuote,
  type BitgetKoruMarketView,
} from '../src/exdiv-arb/bitget-koru/types.ts';

function mockLeg(
  venue: 'bitget' | 'binance' | 'okx',
  symbol: 'KORUUSDT' | 'SKHYNIXUSDT' | 'SKHYUSDT',
  price: string,
  step = '0.01',
  fundingRate = 0.0001,
  nextFundingTime = Date.parse('2026-12-24T00:00:00Z'),
): BitgetKoruLegQuote {
  return {
    venue,
    symbol,
    venueSymbol: venue === 'okx' ? `${symbol.replace(/USDT$/, '')}-USDT-SWAP` : symbol,
    bids: [{ price, size: '1000' }],
    asks: [{ price: String(Number(price) + 0.05), size: '1000' }],
    bestBid: price,
    bestAsk: String(Number(price) + 0.05),
    mid: price,
    spreadBps: 5,
    markPrice: price,
    indexPrice: price,
    fundingRate,
    fundingIntervalHours: 8,
    nextFundingTime,
    spec: {
      venue,
      symbol,
      venueSymbol: symbol,
      tickSize: '0.01',
      quantityStep: step,
      minQuantity: step,
      maxQuantity: '100000',
      contractMultiplier: '1',
      minNotionalUsd: '5',
    },
    tiers: [...VERIFIED_FALLBACK_TIERS[venue][symbol]],
    tierSource: 'fallback',
    bookSourceTs: Date.parse('2026-12-23T23:59:59Z'),
    bookReceivedAt: Date.parse('2026-12-23T23:59:59Z'),
    effectiveBookAt: Date.parse('2026-12-23T23:59:59Z'),
    error: null,
  };
}

function mockMarket(fundingRateOverride?: { ctKoru?: number; nextTs?: number }): BitgetKoruMarketView {
  const nextTs = fundingRateOverride?.nextTs ?? Date.parse('2026-12-24T00:00:00Z');
  const legs = [
    mockLeg('bitget', KORU_SYMBOL, '100', '0.01', 0.0001, nextTs),
    mockLeg('bitget', SKHYNIX_SYMBOL, '150', '0.1', 0.0001, nextTs),
    mockLeg('bitget', SKHY_SYMBOL, '50', '0.01', 0.0001, nextTs),
    mockLeg('binance', KORU_SYMBOL, '100', '0.05', fundingRateOverride?.ctKoru ?? 0.0001, nextTs),
    mockLeg('binance', SKHYNIX_SYMBOL, '150', '0.2', 0.0001, nextTs),
    mockLeg('binance', SKHY_SYMBOL, '50', '0.05', 0.0001, nextTs),
    mockLeg('okx', KORU_SYMBOL, '100', '0.01', fundingRateOverride?.ctKoru ?? 0.0001, nextTs),
    mockLeg('okx', SKHYNIX_SYMBOL, '150', '0.1', 0.0001, nextTs),
    mockLeg('okx', SKHY_SYMBOL, '50', '0.01', 0.0001, nextTs),
  ];
  return {
    refreshedAt: Date.parse('2026-12-23T23:59:59Z'),
    stale: false,
    koruDiscountRealizedPct: 0,
    fundingTrap: { active: false, severity: 'none', reason: null, nextSettlementUtc8: null, netCycleBps: null, netDailyBps: null, trappedSymbols: [] },
    legs,
    errors: [],
  };
}

test('clOrdId format matches strict 23-char regex', () => {
  const id = formatBitgetKoruClOrdId('a1b2c3d4e5f6', 'bk', 42, 3);
  assert.equal(id.length, 23);
  assert.match(id, BITGET_KORU_CL_ORD_ID_RE);
  assert.equal(id, 'bk1a1b2c3d4e5f6bk002a03');
  assert.throws(() => formatBitgetKoruClOrdId('short', 'bk', 0, 0));
});

test('commonCoarserStep and 50/50 split maintain strict 1:1 base share matching', () => {
  assert.equal(commonCoarserStep('0.1', '0.2'), '0.2');
  assert.equal(commonCoarserStep('0.01', '0.05'), '0.05');
  assert.equal(commonCoarserStep('0.2', '0.5'), '1');

  const aligned = planAlignedFourLegShares({
    targetKoruUsd: 10_000,
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    market: mockMarket(),
  });
  assert.ok(aligned);
  assert.equal(aligned.koruShares, '100');
  assert.equal(aligned.hynixLegs.length, 2);
  // $15,000 total Hynix -> $7,500 SKHYNIX (@$150 = 50 shares) + $7,500 SKHY (@$50 = 150 shares)
  assert.equal(aligned.hynixLegs[0]!.symbol, SKHYNIX_SYMBOL);
  assert.equal(aligned.hynixLegs[0]!.shares, '50');
  assert.equal(aligned.hynixLegs[1]!.symbol, SKHY_SYMBOL);
  assert.equal(aligned.hynixLegs[1]!.shares, '150');
});

test('direction guard strictly forbids shorting KORU on Bitget and longing KORU on counter venue', () => {
  assert.doesNotThrow(() => assertAllowedDirection('bitget', KORU_SYMBOL, 'buy', false));
  assert.throws(
    () => assertAllowedDirection('bitget', KORU_SYMBOL, 'sell', false),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'bitget_short_koru_forbidden',
  );
  assert.throws(
    () => assertAllowedDirection('binance', KORU_SYMBOL, 'buy', false),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'counter_long_koru_forbidden',
  );
  assert.throws(
    () => assertAllowedDirection('okx', KORU_SYMBOL, 'buy', false),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'counter_long_koru_forbidden',
  );
  assert.doesNotThrow(() => assertAllowedDirection('bitget', KORU_SYMBOL, 'sell', true));
  assert.doesNotThrow(() => assertAllowedDirection('bitget', SKHYNIX_SYMBOL, 'sell', false));
  assert.doesNotThrow(() => assertAllowedDirection('bitget', SKHYNIX_SYMBOL, 'buy', true));
});

test('tiered margin and -5% lag buffer guard enforce pre/post shock limits', () => {
  const bgTier1 = computeTieredMargin(150_000, 1500, VERIFIED_FALLBACK_TIERS.bitget.KORUUSDT);
  assert.equal(bgTier1.maxLeverage, 75);
  assert.equal(bgTier1.crossedSweetSpot, false);

  const bgTier2 = computeTieredMargin(250_000, 2500, VERIFIED_FALLBACK_TIERS.bitget.KORUUSDT);
  assert.equal(bgTier2.maxLeverage, 50);
  assert.equal(bgTier2.crossedSweetSpot, true);

  const okxKoru = computeTieredMargin(5_000_000, 49_000, VERIFIED_FALLBACK_TIERS.okx.KORUUSDT);
  assert.equal(okxKoru.maxLeverage, 20);
  const okxKoruTier2 = computeTieredMargin(6_000_000, 51_000, VERIFIED_FALLBACK_TIERS.okx.KORUUSDT);
  assert.equal(okxKoruTier2.maxLeverage, 10);

  // Healthy: (20k - 2k) / 200k = 9% preShock >= 7.5%, postShock = 4%
  const ok = computeLagGuard({
    bitgetEquityUsd: 20_000,
    bitgetMmUsd: 2_000,
    bitgetKoruNotionalUsd: 200_000,
    lagDropPct: 5,
    minBitgetLagBufferPct: 7.5,
  });
  assert.equal(ok.lagGuardStatus, 'ok');
  assert.equal(ok.preShockBufferPct, 9);
  assert.equal(ok.postShockBufferPct, 4);

  // Blocked below 7.5% floor: (14k - 2k) / 200k = 6%
  const low = computeLagGuard({
    bitgetEquityUsd: 14_000,
    bitgetMmUsd: 2_000,
    bitgetKoruNotionalUsd: 200_000,
    lagDropPct: 5,
    minBitgetLagBufferPct: 7.5,
  });
  assert.equal(low.lagGuardStatus, 'blocked');
  assert.equal(low.blocked, true);

  // Post-shock liquidation: (10k - 2k) / 200k = 4% preShock, -1% postShock
  const liq = computeLagGuard({
    bitgetEquityUsd: 10_000,
    bitgetMmUsd: 2_000,
    bitgetKoruNotionalUsd: 200_000,
    lagDropPct: 5,
    minBitgetLagBufferPct: 6,
  });
  assert.equal(liq.lagGuardStatus, 'blocked');
  assert.equal(liq.postShockBufferPct, -1);
});

test('capital plan solves optimal split, fee tiers, and ROI', () => {
  const cfg = defaultBitgetKoruConfig();
  cfg.totalCapitalUsd = 60_000;
  cfg.dividendTerms.expectedDividendPct = 8;
  const plan = computeCapitalPlan({ config: cfg, market: mockMarket() });
  assert.ok(plan.safeMaxKoruUsd > 0);
  assert.equal(Math.round((plan.recommendedBitgetUsd + plan.recommendedCounterUsd) * 100) / 100, 60_000);
  assert.ok(plan.roundTripMakerFeeUsd < plan.roundTripMakerTakerFeeUsd);
  assert.ok(plan.roundTripMakerTakerFeeUsd < plan.roundTripTakerFeeUsd);
  assert.ok(plan.expectedGrossDividendUsd > 0);
  assert.equal(plan.legsBreakdown.length, 6); // KORU + 50/50 Hynix on both venues
});

test('winter DST 08:00 UTC+8 (00:00 UTC) negative funding trap triggers critical alert', () => {
  const mkt = mockMarket({ ctKoru: -0.0025, nextTs: Date.parse('2026-12-24T00:00:00Z') }); // -25bp on short KORU = +25bp cost
  const trap = detectFundingTrap(mkt.legs, 'binance', 1.5, 'split_50_50', 25, Date.parse('2026-12-23T23:00:00Z'));
  assert.equal(trap.active, true);
  assert.equal(trap.severity, 'critical');
  assert.ok(trap.reason?.includes('08:00 UTC+8'));
  assert.ok(trap.trappedSymbols.some(s => s.includes('KORUUSDT')));
});

test('dividend terms gate checks hash match and reduce-only window', () => {
  const terms = defaultBitgetKoruConfig().dividendTerms;
  assert.equal(evaluateDividendTermsGate(terms, Date.parse('2026-12-24T01:00:00Z')).ok, false);

  terms.inSettlementQueue = true;
  terms.snapshotTimeUtc8 = '2026-12-29 05:00';
  terms.reduceOnlyWindowStartUtc8 = '2026-12-29 04:00';
  terms.reduceOnlyWindowEndUtc8 = '2026-12-29 06:00';
  terms.confirmed = true;
  terms.confirmedTermsHash = computeDividendTermsHash(terms);

  assert.equal(evaluateDividendTermsGate(terms, Date.parse('2026-12-28T18:00:00Z')).ok, true);
  const inWin = evaluateDividendTermsGate(terms, Date.parse('2026-12-28T21:00:00Z')); // 2026-12-29 05:00 UTC+8
  assert.equal(inWin.ok, false);
  assert.equal(inWin.inReduceOnlyWindow, true);
});

test('external signed qty math, exposure drift, and repair planning work cleanly', () => {
  assert.equal(computeExternalSignedQty('-150.5', '-100'), '-50.5');
  assert.equal(computeExternalSignedQty('120', '100'), '20');

  const exposure = computeExposureView({
    bitgetLongKoru: '100',
    counterShortKoru: '80',
    bitgetShortSkhynix: '50',
    counterLongSkhynix: '50',
    bitgetShortSkhy: '120',
    counterLongSkhy: '100',
    market: mockMarket(),
    counterVenue: 'binance',
  });
  assert.equal(exposure.koruNetShares, '20');
  assert.equal(exposure.skhyNetShares, '-20');
  assert.equal(exposure.balanced, false);
  assert.ok(exposure.totalNotionalDriftUsd > 0);

  const reducePlan = planRepairOrders(exposure, 'binance', 'reduce_residual', () => '0.01');
  assert.equal(reducePlan.length, 2);
  assert.ok(reducePlan.every(p => p.reduceOnly === true));
  const koruReduce = reducePlan.find(p => p.symbol === KORU_SYMBOL)!;
  assert.equal(koruReduce.venue, 'bitget');
  assert.equal(koruReduce.side, 'sell');
  assert.equal(koruReduce.shares, '20');

  const hedgePlan = planRepairOrders(exposure, 'binance', 'hedge_missing', () => '0.01');
  assert.equal(hedgePlan.length, 2);
  assert.ok(hedgePlan.every(p => p.reduceOnly === false));
});

test('R3 fixes: date rollover, fail-closed reduceOnly window, missing interval/spec, capitalPlan extBg & maker-taker, lagGuard negative equity, remote MM', async () => {
  const { isInReduceOnlyWindow, parseUtc8TimestampMs, computeRiskView } = await import('../src/exdiv-arb/bitget-koru/pricing.ts');

  // 02-31 date rollover rejected
  assert.equal(parseUtc8TimestampMs('2026-02-31 10:00'), null);
  assert.equal(parseUtc8TimestampMs('2026-02-28 10:00') !== null, true);

  // Invalid format or inverted window fails closed (true = block opening)
  assert.equal(isInReduceOnlyWindow(Date.parse('2026-12-24T00:00:00Z'), 'bad-date', ''), true);
  assert.equal(isInReduceOnlyWindow(Date.parse('2026-12-24T00:00:00Z'), '2026-12-30 05:00', '2026-12-29 05:00'), true);
  assert.equal(isInReduceOnlyWindow(Date.parse('2026-12-24T00:00:00Z'), '', ''), false);

  // Missing fundingIntervalHours -> netDailyBps must be null
  const mktNullInterval = mockMarket();
  mktNullInterval.legs[0]!.fundingIntervalHours = null;
  const trap = detectFundingTrap(mktNullInterval.legs, 'binance', 1.5, 'split_50_50', 25, Date.parse('2026-12-23T23:00:00Z'));
  assert.equal(trap.netDailyBps, null);

  // Missing spec -> planAlignedFourLegShares returns null (never falls back to 0.01)
  const mktNoSpec = mockMarket();
  mktNoSpec.legs[0]!.spec = null;
  assert.equal(planAlignedFourLegShares({
    targetKoruUsd: 10_000,
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    market: mktNoSpec,
  }), null);

  // computeCapitalPlan without market prices returns safeMaxKoruUsd=0 & market_unavailable (no fake $100)
  const cfg = defaultBitgetKoruConfig();
  const emptyMkt = { ...mockMarket(), legs: [] };
  const emptyPlan = computeCapitalPlan({ config: cfg, market: emptyMkt });
  assert.equal(emptyPlan.safeMaxKoruUsd, 0);
  assert.equal(emptyPlan.bindingConstraint, 'market_unavailable');

  // computeCapitalPlan accounts for extBg notional and uses Maker-Taker fee
  cfg.totalCapitalUsd = 60_000;
  cfg.dividendTerms.expectedDividendPct = 8;
  const basePlan = computeCapitalPlan({ config: cfg, market: mockMarket() });
  const extPlan = computeCapitalPlan({
    config: cfg,
    market: mockMarket(),
    existingBitgetNotionalBySymbol: { KORUUSDT: 150_000 },
  });
  assert.ok(extPlan.safeMaxKoruUsd < basePlan.safeMaxKoruUsd);
  assert.equal(
    basePlan.expectedNetPnlUsd,
    Math.round((basePlan.expectedGrossDividendUsd - basePlan.roundTripMakerTakerFeeUsd - basePlan.expectedFundingDragUsd - basePlan.expectedBasisCostUsd) * 100) / 100,
  );

  // computeLagGuard blocks negative equity or equity <= mm even when koruNotional=0
  const negEq = computeLagGuard({ bitgetEquityUsd: -10, bitgetMmUsd: 0, bitgetKoruNotionalUsd: 0, lagDropPct: 5, minBitgetLagBufferPct: 7.5 });
  assert.equal(negEq.blocked, true);
  const underMm = computeLagGuard({ bitgetEquityUsd: 100, bitgetMmUsd: 200, bitgetKoruNotionalUsd: 0, lagDropPct: 5, minBitgetLagBufferPct: 7.5 });
  assert.equal(underMm.blocked, true);

  // computeRiskView takes max(computedMM, remoteTotalMM) and exposes reduceOnlyWindowActive
  const risk = computeRiskView({
    config: cfg,
    market: mockMarket(),
    bitgetEquityUsd: 20_000,
    counterEquityUsd: 20_000,
    bitgetRemoteMmUsd: 12_000,
    counterRemoteMmUsd: 9_000,
    bitgetTotalNotionalBySymbol: { KORUUSDT: 10_000 },
    bitgetTotalSharesBySymbol: { KORUUSDT: 100 },
    counterTotalNotionalBySymbol: { KORUUSDT: 10_000 },
    counterTotalSharesBySymbol: { KORUUSDT: 100 },
    externalPositionsDetected: [],
    reduceOnlyWindowActive: true,
  });
  assert.equal(risk.bitgetMmUsd, 12_000);
  assert.equal(risk.counterMmUsd, 9_000);
  assert.equal(risk.reduceOnlyWindowActive, true);
});
