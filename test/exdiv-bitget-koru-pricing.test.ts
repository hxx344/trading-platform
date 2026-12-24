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
  executionRule,
  evaluateDividendTermsGate,
  openingTiers,
  pairOrderType,
  planAlignedFourLegShares,
  planRepairOrders,
  validateOrderAgainstSpec,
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
  type BitgetKoruPreviewLeg,
} from '../src/exdiv-arb/bitget-koru/types.ts';
import { checkSendQuote, depthBudget, marginDelta, openingBudgetPrice, withinSlippage } from '../src/exdiv-arb/bitget-koru/execution.ts';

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
      ...(venue === 'okx' ? {} : { marketQuantityStep: step, marketMinQuantity: step, marketMaxQuantity: '100000' }),
      contractMultiplier: '1',
      minNotionalUsd: '5',
    },
    tiers: [...VERIFIED_FALLBACK_TIERS[venue][symbol]],
    tierSource: 'fallback',
    bookSourceTs: Date.parse('2026-12-23T23:59:59Z'),
    bookReceivedAt: Date.parse('2026-12-23T23:59:59Z'),
    tradingState: { bitget: 'normal', binance: 'TRADING', okx: 'live' }[venue],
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

function bgLeg(side: 'buy' | 'sell', shares = '2'): BitgetKoruPreviewLeg {
  return {
    venue: 'bitget', accountId: 'bg', symbol: KORU_SYMBOL, side, reduceOnly: side === 'sell',
    orderType: 'market', limitPrice: '104', budgetPrice: '104.26', shares,
    notionalUsd: 104 * Number(shares), estimatedFeeUsd: 0, uidMasked: null, role: 'bk',
  };
}

test('市价深度与预览偏离按十进制核对，两向恰好 25bp 可用，越界一档即拦截', async () => {
  const { sweep } = await import('../src/exdiv-arb/bitget-koru/economics.ts');
  assert.equal(openingBudgetPrice('104', '0.01', 25), '104.26');
  assert.equal(withinSlippage('104.260000000000000001', '104', 25), false);
  assert.equal(withinSlippage('103.739999999999999999', '104', 25), false);
  assert.equal(withinSlippage('104.0013', '104', 0.125), true);
  assert.equal(withinSlippage('104.0013001', '104', 0.125), false);
  for (const side of ['buy', 'sell'] as const) {
    const leg = bgLeg(side);
    const buy = side === 'buy';
    const q = mockLeg('bitget', KORU_SYMBOL, buy ? '103.95' : '104');
    const edge = buy ? '104.26' : '103.74';
    const beyond = buy ? '104.27' : '103.73';
    const depth = buy ? q.asks : q.bids;
    depth[0].size = '1';
    depth.push({ price: edge, size: '1' });
    const send = (px: string) => checkSendQuote(leg, '2', px, q, q.effectiveBookAt!, 1000, 80, 25);
    const budget = () => depthBudget(q, side, '2', '104', 25);
    assert.equal(budget().complete, true);
    assert.equal(sweep(q, buy ? 2 : -2, 25), 104 + Number(edge));
    assert.doesNotThrow(() => send(edge));
    assert.throws(() => send(beyond), /偏离预览/);
    depth[1].price = beyond;
    assert.equal(budget().complete, false);
    assert.equal(sweep(q, buy ? 2 : -2, 25), null);
    assert.throws(() => send('104'), /深度不足/);
  }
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

test('开平共同步长仅替换市价一侧，限价、旧规格与 OKX 保持隔离', () => {
  const cfg = defaultBitgetKoruConfig(), market = mockMarket();
  const bg = market.legs[0].spec!, bn = market.legs[3].spec!;
  Object.assign(bg, { quantityStep: '0.1', marketQuantityStep: '0.3', marketMinQuantity: '0.6', marketMaxQuantity: '9' });
  Object.assign(bn, { quantityStep: '0.2', marketQuantityStep: '0.5' });
  const rule = executionRule(bg, 'market');
  assert.equal(validateOrderAgainstSpec('0.6', '100', rule), null);
  assert.match(validateOrderAgainstSpec('0.3', '100', rule)!, /最小/);
  assert.match(validateOrderAgainstSpec('0.7', '100', rule)!, /步长/);
  assert.match(validateOrderAgainstSpec('9.3', '100', rule)!, /最大/);
  for (const type of ['post_only', 'ioc'] as const) assert.equal(executionRule(bg, type).quantityStep, '0.1');
  const old = market.legs[6].spec!;
  assert.deepEqual(executionRule(old, 'market'), old);
  const plan = () => planAlignedFourLegShares({ ...cfg, market, targetKoruUsd: 1199 });
  assert.equal(pairOrderType({ counterVenue: 'binance' }, 'binance'), 'post_only');
  assert.equal(pairOrderType(cfg, 'binance'), 'post_only');
  assert.equal(plan()?.koruShares, '11.4');
  cfg.makerVenue = 'bitget';
  assert.equal(pairOrderType(cfg, 'binance'), 'market');
  assert.equal(plan()?.koruShares, '11.5');
  cfg.counterVenue = 'okx';
  assert.equal(pairOrderType(cfg, 'bitget'), null);
  assert.equal(plan()?.koruShares, '11.9');
});

test('两种挂单方向按开平实际盘口及费率测算，切换不改变方向、派息及全吃单对照', async () => {
  const { entryQuote } = await import('../src/exdiv-arb/bitget-koru/economics.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  Object.assign(cfg.dividendTerms, { inSettlementQueue: true, confirmed: true, perShareUsd: 2, snapshotTimeUtc8: '2026-12-24 08:10' });
  market.legs[0].asks = [{ price: '100.05', size: '10' }, { price: '100.15', size: '90' }];
  const quote = () => entryQuote(cfg, market, 5000, now, now + 3_600_000).quote!;
  const bnMaker = quote();
  assert.deepEqual(bnMaker.prices.map(row => [row.buy, row.open, row.close]), [
    [true, 100.13, 100], [false, 100.05, 100],
    [false, 150, 150.05], [true, 150, 150.05],
    [false, 50, 50.05], [true, 50, 50.05],
  ]);
  assert.equal(bnMaker.entry, 4);
  assert.equal(bnMaker.fees, 15.01);
  assert.equal(bnMaker.net, 80.99);
  assert.equal(bnMaker.conservative, 53.49);
  cfg.makerVenue = 'bitget';
  const bgMaker = quote();
  assert.deepEqual(bgMaker.prices.map(row => [row.buy, row.open, row.close]), [
    [true, 100, 100.05], [false, 100, 100.05],
    [false, 150.05, 150], [true, 150.05, 150],
    [false, 50.05, 50], [true, 50.05, 50],
  ]);
  assert.equal(bgMaker.gross, bnMaker.gross);
  assert.equal(bgMaker.fees, 17.51);
  assert.equal(bgMaker.net, 82.49);
  assert.equal(bgMaker.conservative, bnMaker.conservative);
  assert.equal(bgMaker.takerFees, bnMaker.takerFees);
  cfg.counterVenue = 'okx';
  const okx = quote();
  cfg.makerVenue = 'binance';
  assert.deepEqual(quote(), okx);
  assert.equal(okx.prices[0].open, 100.13);
});

test('市价步长、两所各自名义与所选费率进入本金上限，按实际 Bitget 股数估算派息', () => {
  const market = mockMarket(), cfg = defaultBitgetKoruConfig();
  cfg.hynixRatio = 0;
  cfg.dividendTerms.perShareUsd = 2;
  cfg.caps.binanceKoruUsd = 2400;
  market.legs[0].spec!.marketQuantityStep = '0.3';
  market.legs[3] = mockLeg('binance', KORU_SYMBOL, '120', '0.2');
  market.legs[3].spec!.marketQuantityStep = '0.5';
  const plan = () => computeCapitalPlan({ config: cfg, market });
  const normal = plan();
  // 两腿分别按 100.05、120.05 确认，一档上方 25bp 以内预留至 100.30、120.35。
  assert.deepEqual(normal.legsBreakdown.map(l => [l.shares, l.notionalUsd]), [['19.8', 1985.94], ['19.8', 2382.93]]);
  assert.equal(normal.safeMaxKoruUsd, 2178);
  assert.equal(normal.expectedGrossDividendUsd, 39.6);
  assert.equal(normal.roundTripMakerTakerFeeUsd, 2.38);
  cfg.makerVenue = 'bitget';
  const reverse = plan();
  // 反向的共同步长为 0.5。20 股按 120.30 预留会超过 2400 硬帽。
  assert.equal(reverse.safeMaxKoruShares, '19.5');
  assert.equal(reverse.roundTripMakerTakerFeeUsd, 3.13);
  cfg.maxSlippageBps = 0;
  assert.equal(plan().safeMaxKoruShares, '20');
  assert.equal(plan().roundTripMakerTakerFeeUsd, 3.2);
  delete market.legs[3].spec!.marketMaxQuantity;
  assert.equal(plan().safeMaxKoruUsd, 0);
});

test('KORU 最大单笔量和两种护盾最小量共用批数，理论上限回退到可拆数量', async () => {
  const { entryQuote } = await import('../src/exdiv-arb/bitget-koru/economics.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  cfg.caps.bitgetPerContractUsd = 1000;
  market.legs[0].spec!.marketMaxQuantity = '6';
  market.legs[1].spec!.marketMinQuantity = '3';
  const trial = (amount: number) => entryQuote(cfg, market, amount, now, now + 3_600_000);
  assert.match(trial(1000).issue!, /拆分/);
  assert.equal(trial(1200).quote?.shares, 12);
  const capital = computeCapitalPlan({ config: cfg, market });
  assert.equal(capital.safeMaxKoruShares, '6');
  assert.equal(trial(capital.safeMaxKoruUsd).quote?.shares, 6);
});

test('UTA 外仓 400 加新增预算 702.10，实际 25× 不能跨入 5× 档，实际 5× 时资本、压力与增仓复核一致', async () => {
  const { stressPlan } = await import('../src/exdiv-arb/bitget-koru/stress.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  cfg.hynixRatio = 0;
  const bg = market.legs[0];
  bg.utaTiers = true;
  bg.tierSource = 'venue';
  bg.tiers = [
    { maxNotionalUsd: 500, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.005 },
    { maxNotionalUsd: 1200, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.04 },
  ];
  bg.spec!.marketQuantityStep = '1';
  market.legs[3].spec!.quantityStep = '1';
  const utaLeverage = { KORUUSDT: 25 };
  const held = { KORUUSDT: '4', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
  const capital = () => computeCapitalPlan({ config: cfg, market, utaLeverage, existingBitgetNotionalBySymbol: { KORUUSDT: 400 } });
  const order = { ...bgLeg('buy', '7'), limitPrice: '100.05', budgetPrice: '100.30' };
  const a = { at: now, label: 'mock', equity: 20000, available: 20000, mm: 100,
    qty: { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 }, cap: { KORUUSDT: 1e6, SKHYNIXUSDT: 1e6, SKHYUSDT: 1e6 } };
  const stress = (q: number, available = 20000) => stressPlan(cfg, market, now, q, null, 30000,
    { ...a, venue: 'bitget', qty: { ...a.qty, KORUUSDT: 4 }, utaLeverage, available }, { ...a, venue: 'binance' });
  const blocked = capital();
  assert.equal(blocked.safeMaxKoruShares, '0');
  assert.equal(blocked.bindingConstraint, 'bitget_uta_tier');
  assert.equal(computeCapitalPlan({ config: cfg, market, utaLeverage }).safeMaxKoruShares, '4');
  const blockedStress = stress(700);
  assert.equal(blockedStress.maximum, 0);
  assert.equal(blockedStress.stress.length, 0);
  assert.match(blockedStress.stressIssue!, /当前杠杆可开上限 500 USD/);
  assert.throws(() => marginDelta(market, 'bitget', held, [order], utaLeverage), /当前杠杆可开上限 500 USD/);
  // 首档边界可开，多计入一档滑点预算就应禁止增仓。
  const one = { ...order, shares: '1', limitPrice: '100', budgetPrice: '100' };
  assert.equal(marginDelta(market, 'bitget', held, [one], utaLeverage).im, 4);
  assert.throws(() => marginDelta(market, 'bitget', held, [{ ...one, budgetPrice: '100.01' }], utaLeverage), /当前杠杆可开上限 500 USD/);
  utaLeverage.KORUUSDT = 5;
  const plan = capital();
  assert.equal(plan.safeMaxKoruShares, '7');
  assert.equal(plan.bindingConstraint, 'bitget_uta_tier');
  const change = marginDelta(market, 'bitget', held, [order], utaLeverage);
  assert.equal(change.notional.KORUUSDT, 1102.1);
  assert.equal(plan.legsBreakdown[0].maxLeverage, 5);
  assert.equal(plan.legsBreakdown[0].imUsd, 140.42);
  assert.equal(plan.legsBreakdown[0].mmUsd, 42.08);
  assert.equal(plan.legsBreakdown[0].imUsd, change.im);
  assert.equal(plan.legsBreakdown[0].mmUsd, change.mm);
  assert.throws(() => marginDelta(market, 'bitget', held, [{ ...order, shares: '8' }], utaLeverage), /超出统一账户已核实档位/);
  assert.equal(stress(700).maximum, 700);
  assert.equal(stress(700, 130).maximum, 600);
  assert.match(stress(800).stressIssue!, /超出统一账户已核实档位/);
  assert.equal(stress(800).stress.length, 0);
  utaLeverage.KORUUSDT = 2;
  assert.equal(capital().legsBreakdown[0].maxLeverage, 2);
  assert.equal(capital().legsBreakdown[0].imUsd, 351.05);
  assert.equal(stress(700, 200).maximum, 300);
  cfg.totalCapitalUsd = 450;
  const low = capital().safeMaxKoruUsd;
  utaLeverage.KORUUSDT = 5;
  assert.ok(capital().safeMaxKoruUsd > low);
});

test('UTA 只认从首档开始支持当前杠杆的连续档位，后续同杠杆档不能跳过断点', () => {
  const market = mockMarket(), bg = market.legs[0];
  bg.utaTiers = true;
  bg.tierSource = 'venue';
  bg.tiers = [50, 5, 50].map((maxLeverage, i) => ({
    maxNotionalUsd: 500 * (i + 1), maxShares: null, maxLeverage, imr: 1 / maxLeverage, mmr: 0.005,
  }));
  const limit = (leverage: number) => openingTiers(market, 'bitget', KORU_SYMBOL, { KORUUSDT: leverage })?.maxUsd;
  assert.equal(limit(51), 0);
  assert.equal(limit(50), 500);
  assert.equal(limit(5), 1500);
  const held = { KORUUSDT: '12', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
  assert.throws(() => marginDelta(market, 'bitget', held, [bgLeg('buy')], { KORUUSDT: 50 }), /当前杠杆可开上限 500 USD/);
  assert.equal(marginDelta(market, 'bitget', held, [bgLeg('sell')], { KORUUSDT: 51 }).im, 0);
});

test('UTA 增仓缺合约杠杆、报价档位或 V3 证据时不沿用经典上限，纯只减不受该门禁限制', async () => {
  const { stressPlan } = await import('../src/exdiv-arb/bitget-koru/stress.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  cfg.hynixRatio = 0;
  const bg = market.legs[0];
  const utaLeverage: Record<string, number> = { KORUUSDT: 10 };
  const held = { KORUUSDT: '2', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
  const a = { at: now, label: 'mock', equity: 20000, available: 20000, mm: 100,
    qty: { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 }, cap: { KORUUSDT: 1e6, SKHYNIXUSDT: 1e6, SKHYUSDT: 1e6 } };
  const unavailable = () => {
    const capital = computeCapitalPlan({ config: cfg, market, utaLeverage });
    assert.equal(capital.safeMaxKoruUsd, 0);
    assert.equal(capital.bindingConstraint, 'bitget_uta_unavailable');
    const stress = stressPlan(cfg, market, now, 200, null, 3000, { ...a, venue: 'bitget', utaLeverage }, { ...a, venue: 'binance' });
    assert.equal(stress.maximum, null);
    assert.match(stress.stressIssue!, /统一账户杠杆或分档未核实/);
    assert.throws(() => marginDelta(market, 'bitget', held, [bgLeg('buy')], utaLeverage), /统一账户杠杆或分档未核实/);
    const close = marginDelta(market, 'bitget', held, [bgLeg('sell')], utaLeverage);
    assert.deepEqual([close.im, close.mm], [0, 0]);
  };
  unavailable();
  bg.utaTiers = true;
  unavailable();
  bg.tierSource = 'venue';
  bg.tiers = [{ maxNotionalUsd: 200000, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.005 }];
  delete utaLeverage.KORUUSDT;
  unavailable();
  assert.ok(computeCapitalPlan({ config: cfg, market }).safeMaxKoruUsd > 0);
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
  assert.ok(basePlan.roundTripMakerTakerFeeUsd > 0);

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

test('决策使用双边实际股数和逐档成本，跨所贴水、周期、过期与深度缺口可见', async () => {
  const { entryQuote, carry, sweep } = await import('../src/exdiv-arb/bitget-koru/economics.ts');
  const market = mockMarket();
  const now = market.refreshedAt!;
  const cfg = defaultBitgetKoruConfig(now);
  Object.assign(cfg.dividendTerms, { inSettlementQueue: true, confirmed: true, perShareUsd: 2, snapshotTimeUtc8: '2026-12-24 08:10' });
  const until = now + 9 * 3_600_000;
  const plan = () => entryQuote(cfg, market, 5000, now, until).quote!;
  const a = plan();
  assert.equal(a.gross, 100);
  assert.equal(a.periods.length, 2);
  assert.equal(a.periods[1].projected, true);
  assert.equal(a.periods[0].cost, 0);
  const bg = market.legs[0];
  bg.asks = [{ price: '100.05', size: '10' }, { price: '100.15', size: '30' }];
  assert.equal(sweep(bg, 20), 2002);
  assert.equal(plan(), null);
  bg.asks[1].size = '100';
  const ct = market.legs[3];
  ct.mid = ct.bestBid = ct.bids[0].price = '96';
  ct.bestAsk = ct.asks[0].price = '96.05';
  assert.ok(plan().entry > a.entry + 180);
  assert.ok(plan().net! < a.net!);
  ct.fundingRate = -0.001;
  ct.nextFundingTime = now + 3_600_000;
  assert.ok(plan().funding! > 0);
  assert.equal(plan().periods.length, 4);
  ct.fundingIntervalHours = null;
  assert.equal(plan().net, null);
  assert.equal(carry([{ leg: ct, signed: -1 }], now, now + 1000)?.length, 0);
  bg.effectiveBookAt = now - cfg.maxBookAgeMs;
  assert.equal(plan(), null);
});

test('同一事件按真实流水号去重，资金费不充作股息，错币、同号冲突和满页缺游标不报到账', async () => {
  const { readCashPages } = await import('../src/exdiv-arb/bitget-koru/clients.ts');
  const { statement } = await import('../src/exdiv-arb/bitget-koru/portfolio.ts');
  const time = Date.parse('2026-12-24T00:00:00Z');
  const row = { cTime: String(time), symbol: KORU_SYMBOL, coin: 'USDT', amount: '12', businessType: 'contract_settle_fee', billId: '1' };
  const paid = { ...row, billId: '2', businessType: 'cash_dividend' };
  const read = (rows: unknown[]) => readCashPages('bitget', time - 1, time + 1, async () => ({ rows }));
  const get = async (rows: unknown[]) => statement(time, time + 1, 3, 4, await Promise.allSettled([read(rows)]));
  assert.equal((await get([row])).received, null);
  assert.equal((await get([row, paid, paid])).received, 12);
  assert.equal((await get([row, paid])).funding, 12);
  for (const rows of [[paid, { ...paid, amount: '10' }], [{ ...paid, coin: 'USDC' }], Array(100).fill(paid)]) {
    await assert.rejects(read(rows));
    assert.equal((await get(rows)).received, null);
  }
});

test('结算时点无效撤下净额但保留高费告警，标记价不能倒置支出，流水跳过整页无关合约', async () => {
  const { carry } = await import('../src/exdiv-arb/bitget-koru/economics.ts');
  const { readCashPages } = await import('../src/exdiv-arb/bitget-koru/clients.ts');
  const m = mockMarket(), now = m.refreshedAt!, leg = m.legs[0];
  leg.fundingRate = 0.003;
  for (const time of [null, now - 1000]) {
    leg.nextFundingTime = time;
    const alarm = detectFundingTrap(m.legs, 'binance', 0, 'split_50_50', 25, now);
    assert.equal(alarm.active, true);
    assert.equal(alarm.nextSettlementUtc8, null);
    assert.equal(alarm.netCycleBps, null);
  }
  leg.nextFundingTime = now + 1000;
  leg.markPrice = '-100';
  assert.equal(carry([{ leg, signed: 1 }], now, now + 5000), null);
  const pages = await readCashPages('binance', now - 1, now + 1, async (_, n) => ({
    rows: n < 3 ? Array.from({length: 100}, (_, i) => ({ symbol: 'ETHUSDT', tranId: String(n * 1000 + i) }))
      : [{ symbol: KORU_SYMBOL, tranId: '3', time: now, asset: 'USDT', income: '1', incomeType: 'FUNDING_FEE' }],
  }));
  assert.equal(pages.length, 1);
});

test('实盘口步长上限使用对齐名义，超深度撤下压力值，结算和派息到时分别失效', async () => {
  const { stressPlan } = await import('../src/exdiv-arb/bitget-koru/stress.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  cfg.hynixRatio = 0;
  cfg.dividendTerms.snapshotTimeUtc8 = '2026-12-24 08:00';
  for (const leg of market.legs) {
    leg.spec!.quantityStep = '1';
    leg.asks[0].size = leg.bids[0].size = '20';
    leg.nextFundingTime = now + 500;
  }
  const a = { at: now, label: 'mock', equity: 20000, available: 20000, mm: 100,
    qty: { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 }, cap: { KORUUSDT: 1e6, SKHYNIXUSDT: 1e6, SKHYUSDT: 1e6 } };
  const plan = (q: number) => stressPlan(cfg, market, now, q, null, 30000, { ...a, venue: 'bitget' }, { ...a, venue: 'binance' });
  assert.equal(plan(3000).maximum, 2000);
  assert.equal(plan(3000).worst, null);
  assert.equal(plan(3000).stress.length, 0);
  assert.equal(plan(1500).expiresAt, now + 500);
  for (const leg of market.legs) leg.nextFundingTime = now + 60000;
  assert.equal(plan(1500).expiresAt, Date.parse('2026-12-24T00:00:00Z'));
  const { portfolio } = await import('../src/exdiv-arb/bitget-koru/portfolio.ts');
  const { defaultAccountPositionRecord } = await import('../src/exdiv-arb/bitget-koru/store.ts');
  const old = defaultAccountPositionRecord('okx', '1', 'old', 'dedicated', now);
  old.ownedQtyBySymbol.KORUUSDT = '5';
  old.avgPxBySymbol.KORUUSDT = '101';
  const oldQuote = market.legs.find(l => l.venue === 'okx' && l.symbol === KORU_SYMBOL)!;
  const value = (ttl: number) => portfolio(cfg, market, [old], now, false, now + ttl);
  assert.equal(value(700).expiresAt, now + 700);
  assert.equal(value(2000).expiresAt, now + 1000);
  oldQuote.nextFundingTime = now + 600;
  assert.equal(value(700).expiresAt, now + 600);
  oldQuote.effectiveBookAt = now - cfg.maxBookAgeMs + 250;
  assert.equal(value(700).expiresAt, now + 250);
  assert.equal(plan(1500).expiresAt, now + 1000);
});

test('市价双向滑点深度、最小数量和可拆尾批约束联合上限，挂单侧缺吃单深度仅撤下对照', async () => {
  const { stressPlan } = await import('../src/exdiv-arb/bitget-koru/stress.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  cfg.hynixRatio = 0;
  Object.assign(cfg.dividendTerms, { inSettlementQueue: true, confirmed: true, perShareUsd: 2, snapshotTimeUtc8: '2026-12-24 08:10' });
  const a = { at: now, label: 'mock', equity: 20000, available: 20000, mm: 100,
    qty: { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 }, cap: { KORUUSDT: 1e6, SKHYNIXUSDT: 1e6, SKHYUSDT: 1e6 } };
  const plan = (q: number, limit = 3000) => stressPlan(cfg, market, now, q, null, limit, { ...a, venue: 'bitget' }, { ...a, venue: 'binance' });
  const bn = market.legs[3];
  bn.asks = [{ price: '100.05', size: '1' }];
  const normal = plan(2000);
  assert.equal(normal.makerVenue, 'binance');
  assert.equal(normal.quote?.conservative, null);
  assert.equal(normal.quote?.takerFees, null);
  assert.ok(normal.quote?.net);
  assert.equal(normal.maximum, 3000);
  cfg.makerVenue = 'bitget';
  bn.asks.push({ price: '100.31', size: '100' });
  assert.equal(plan(2000).maximum, 100);
  assert.equal(plan(2000).quote, null);
  bn.asks[1].price = '100.15';
  Object.assign(bn.spec!, { marketMinQuantity: '3', marketMaxQuantity: '4', marketQuantityStep: '1' });
  assert.match(plan(200).issue!, /最小/);
  assert.match(plan(500).issue!, /拆分/);
  assert.equal(plan(500, 500).maximum, 400);
  cfg.caps.binanceKoruUsd = 500;
  assert.equal(computeCapitalPlan({ config: cfg, market }).safeMaxKoruShares, '4');
  assert.equal(plan(600, 600).maximum, 600);
  assert.equal(plan(600).quote?.shares, 6);
  delete bn.spec!.marketMaxQuantity;
  assert.match(plan(600).issue!, /缺少市价/);
  assert.equal(plan(600).maximum, 0);
  cfg.makerVenue = 'binance';
  bn.spreadBps = cfg.maxSpreadBps + 1;
  assert.equal(plan(600).quote, null);
  assert.equal(plan(600).maximum, 0);
});

test('退出依模块归属和角色消耗反向深度，未配平或对手所切换不套用 Binance 估值', async () => {
  const { portfolio } = await import('../src/exdiv-arb/bitget-koru/portfolio.ts');
  const { defaultAccountPositionRecord } = await import('../src/exdiv-arb/bitget-koru/store.ts');
  const market = mockMarket(), now = market.refreshedAt!, cfg = defaultBitgetKoruConfig(now);
  const bg = defaultAccountPositionRecord('bitget', '1', 'bg', 'dedicated', now);
  const bn = defaultAccountPositionRecord('binance', '2', 'bn', 'dedicated', now);
  bg.ownedQtyBySymbol.KORUUSDT = bn.ownedQtyBySymbol.KORUUSDT = '50';
  bg.avgPxBySymbol.KORUUSDT = bn.avgPxBySymbol.KORUUSDT = '100';
  market.legs[0].bids = [{ price: '100', size: '20' }, { price: '99.90', size: '30' }];
  const value = () => portfolio(cfg, market, [bg, bn], now, false);
  assert.equal(value().makerVenue, 'binance');
  assert.equal(value().exit, -6);
  assert.equal(value().exitFees, 3);
  cfg.makerVenue = 'bitget';
  assert.equal(value().exit, -3.5);
  market.legs[3].asks[0].size = '10';
  assert.equal(value().exit, null);
  assert.match(value().issue!, /深度/);
  bn.ownedQtyBySymbol.KORUUSDT = '49.99';
  assert.match(value().issue!, /未配平/);
  assert.equal(value().floating, 0);
  assert.equal(value().exit, null);
  bn.ownedQtyBySymbol.KORUUSDT = '50';
  assert.match(portfolio(cfg, market, [bg], now, false).issue!, /未配平/);
  assert.match(portfolio(cfg, market, [bg, bn, bn], now, false).issue!, /未配平/);
  cfg.hynixRatio = 0;
  bg.ownedQtyBySymbol.SKHYUSDT = bn.ownedQtyBySymbol.SKHYUSDT = '1';
  bg.avgPxBySymbol.SKHYUSDT = bn.avgPxBySymbol.SKHYUSDT = '50';
  assert.match(value().issue!, /倍数/);
  cfg.counterVenue = 'okx';
  assert.equal(value().exit, null);
  assert.match(value().issue!, /对手所/);
});
