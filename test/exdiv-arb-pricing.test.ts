import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BINANCE_VERIFIED_EXEMPT_ETFS, buildSeedEvents, computeNyCutoffUtcMs,
  inferExemptionStatus, isNyStandardTime, parseEventInput, previousNyseTradingDay,
} from '../src/exdiv-arb/calendar.ts';
import {
  computeEventPricing, countBinanceFundingSettlements, countHyperliquidFundingSettlements,
  estimateBookSlippageBp, binanceDividendWindow, countDividendFundingSettlements, openBlockReason,
} from '../src/exdiv-arb/pricing.ts';
import type { ExDivEventQuote, ExDivLegQuote } from '../src/exdiv-arb/types.ts';

function makeLegQuote(overrides: Partial<ExDivLegQuote> & { symbol: string; mid: number }): ExDivLegQuote {
  const bid = overrides.bid ?? overrides.mid * 0.9998;
  const ask = overrides.ask ?? overrides.mid * 1.0002;
  return {
    venue: overrides.venue ?? 'binance',
    symbol: overrides.symbol,
    bid,
    ask,
    mid: overrides.mid,
    markPrice: overrides.markPrice ?? overrides.mid,
    ...(overrides.indexPrice !== undefined ? { indexPrice: overrides.indexPrice } : {}),
    fundingRate: overrides.fundingRate ?? 0,
    fundingIntervalHours: overrides.fundingIntervalHours ?? 8,
    nextFundingTimeMs: null,
    volume24hUsd: overrides.volume24hUsd ?? 50_000_000,
    openInterestUsd: null,
    bids: overrides.bids ?? [{ price: bid, size: 100_000 / bid }],
    asks: overrides.asks ?? [{ price: ask, size: 100_000 / ask }],
    stepSize: '0.01',
    tickSize: '0.01',
    minQty: '0.01',
    minNotional: 5,
    szDecimals: overrides.venue === 'hyperliquid-xyz' ? 2 : null,
    hlAssetId: overrides.venue === 'hyperliquid-xyz' ? 110_001 : null,
    receivedAt: overrides.receivedAt ?? 1_000_000,
  };
}

test('美东夜盘除息切价时刻精确区分 EST（冬令时）与 EDT（夏令时）并区分旧交易日算法', () => {
  // 冬令时 EST (UTC-5)：2026-12-29 的前一交易日是 2026-12-28，20:00 EST = 2026-12-29T01:00:00Z (09:00 UTC+8)
  const dec29 = computeNyCutoffUtcMs('2026-12-29');
  assert.equal(new Date(dec29).toISOString(), '2026-12-29T01:00:00.000Z');
  assert.equal(isNyStandardTime(dec29), true);

  // 夏令时 EDT (UTC-4)：2026-09-22 的前一交易日是 2026-09-21，20:00 EDT = 2026-09-22T00:00:00Z (08:00 UTC+8)
  const sep22 = computeNyCutoffUtcMs('2026-09-22');
  assert.equal(new Date(sep22).toISOString(), '2026-09-22T00:00:00.000Z');
  assert.equal(isNyStandardTime(sep22), false);

  // 周一 2026-12-28：2026-12-25 为圣诞休市，前一交易日应退回 2026-12-24
  assert.equal(previousNyseTradingDay('2026-12-28'), '2026-12-24');
});

test('资金费结算次数统计覆盖 Binance 8h/4h 与 Hyperliquid 1h', () => {
  const t0 = Date.UTC(2026, 11, 28, 22, 0, 0); // 22:00 UTC
  const t1 = Date.UTC(2026, 11, 29, 1, 15, 0); // 次日 01:15 UTC（跨越 00:00 UTC）
  assert.equal(countBinanceFundingSettlements(t0, t1, 8), 1);
  assert.equal(countBinanceFundingSettlements(t0, t1, 4), 1);
  assert.equal(countHyperliquidFundingSettlements(t0, t1), 3); // 23:00, 00:00, 01:00
});

test('L2 深度滑点估算正确处理正常深度与深度不足惩罚', () => {
  const deep = estimateBookSlippageBp([{ price: 10, size: 1000 }], 10, 500);
  assert.ok(deep);
  assert.equal(deep.depthInsufficient, false);
  assert.equal(deep.slippageBp, 0);

  const thin = estimateBookSlippageBp([{ price: 10, size: 10 }], 10, 500);
  assert.ok(thin);
  assert.equal(thin.depthInsufficient, true);
  assert.ok(thin.slippageBp > 30);
});

test('豁免名单校验禁止为非官方名单 A/B 合约伪造 verified 状态', () => {
  assert.equal(BINANCE_VERIFIED_EXEMPT_ETFS.size, 11);
  assert.equal(inferExemptionStatus('B', 'SOXSUSDT', 'SOXLUSDT'), 'verified');
  assert.equal(inferExemptionStatus('B', 'NVDUSDT', 'NVDLUSDT'), 'unverified');
  assert.equal(inferExemptionStatus('C', 'xyz:URNM', 'URNMUSDT'), 'not_applicable');

  const nvd = parseEventInput({
    path: 'B',
    name: 'NVD 测试',
    exDate: '2026-12-29',
    leg1Symbol: 'NVDUSDT',
    leg1DividendUsd: 1.15,
    leg2Symbol: 'NVDLUSDT',
    leg2DividendUsd: 0.1,
    hedgeRatio: 1,
    exemptionStatus: 'verified', // 试图伪造
  });
  assert.equal(nvd.exemptionStatus, 'unverified');
});

test('路径 B（站内双空）与路径 C（HL 空 + BN 多）净收益计算与告警标记准确', () => {
  const seeds = buildSeedEvents(1_000_000);
  const soxs = seeds.find(e => e.id === 'seed-b-soxs-soxl-2026-12-29')!;
  const nowMs = soxs.cutoffUtcMs - 3 * 3_600_000; // 距切价 3 小时（22:00 UTC -> 01:15 UTC，跨 00:00 UTC 结算）

  const quoteB: ExDivEventQuote = {
    eventId: soxs.id,
    leg1: makeLegQuote({ symbol: 'SOXSUSDT', mid: 52.08, fundingRate: 0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'SOXLUSDT', mid: 32.9, fundingRate: 0, receivedAt: nowMs }),
    fetchedAt: nowMs,
    stale: false,
    error: null,
  };
  const pB = computeEventPricing(soxs, quoteB, {
    nowMs,
    notionalLeg1Usd: 1000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  // 毛除息 = (0.436/52.08 + 1 * 0.093/32.9) * 10000 ≈ 83.72 + 28.27 = 112.0 bp
  assert.ok(pB.grossDividendLeg1Bp > 108 && pB.grossDividendLeg1Bp < 116);
  assert.equal(pB.feeCostLeg1Bp, 16); // 2 * (4 + 4)
  assert.equal(pB.binanceFundingSettlements, 1);
  assert.ok(pB.netYieldLeg1Bp > 80);
  assert.ok(pB.warnings.includes('winter_est_funding_trap'));
  assert.equal(pB.executable, true);

  // Path C: URNM (HL xyz:URNM short + BN URNMUSDT long)
  const urnm = { ...seeds.find(e => e.id === 'seed-c-urnm-2026-12-17')!, binanceDividendUsd: 1.75 };
  const nowC = urnm.cutoffUtcMs - 2 * 3_600_000;
  const quoteC: ExDivEventQuote = {
    eventId: urnm.id,
    leg1: makeLegQuote({ venue: 'hyperliquid-xyz', symbol: 'xyz:URNM', mid: 48.0, fundingRate: 0.00001, fundingIntervalHours: 1, receivedAt: nowC }),
    leg2: makeLegQuote({ venue: 'binance', symbol: 'URNMUSDT', mid: 48.12, fundingRate: 0.0001, fundingIntervalHours: 8, receivedAt: nowC }),
    fetchedAt: nowC,
    stale: false,
    error: null,
  };
  const pC = computeEventPricing(urnm, quoteC, {
    nowMs: nowC,
    notionalLeg1Usd: 1000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  // 假设币安公告 $1.75，以币安买入名义金额估算，持有两次普通整点，另收一次特殊分红。
  assert.equal(pC.grossDividendLeg1Bp, Number((1.75 / 48.12 * 10_000).toFixed(2)));
  assert.equal(pC.binanceFundingSettlements, 2);
  assert.equal(pC.fundingCostLeg1Bp, 1.8);
  assert.ok(Math.abs(pC.breakEvenDividendUsd! - (25 + 17 + 8 + 1.8) * 48.12 / 10_000) < 1e-8);
  assert.ok(Math.abs(pC.entryBasisBp - 25) < 0.2);
  assert.ok(pC.warnings.includes('cross_settlement_usdc_usdt'));
  assert.ok(pC.netYieldLeg1Bp > 290);
  assert.equal(pC.executable, true);

  // 过期行情被拦截
  const stalePricing = computeEventPricing(urnm, { ...quoteC, stale: true }, {
    nowMs: nowC,
    notionalLeg1Usd: 1000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  assert.equal(stalePricing.executable, false);
  assert.ok(stalePricing.warnings.includes('quote_stale'));
});

test('路径 A 反向杠杆 ETF（TZA + IWM）对冲腿方向为做空，资金费符号与显式输入校验准确', () => {
  const seeds = buildSeedEvents(1_000_000);
  const tza = seeds.find(e => e.id === 'seed-a-tza-iwm-2026-12-29')!;
  assert.equal(tza.leg1.openSide, 'short');
  assert.equal(tza.leg2.openSide, 'short');
  assert.equal(tza.leg2.notionalRatio, 3);

  const nowMs = tza.cutoffUtcMs - 3 * 3_600_000;
  // Leg 2 做空且资金费为负（-0.001 = -10bp/8h）→ 空头付息，总资金费成本应 > 0（3x 比例放大至 +30bp）
  const quoteNeg: ExDivEventQuote = {
    eventId: tza.id,
    leg1: makeLegQuote({ symbol: 'TZAUSDT', mid: 12.0, fundingRate: 0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'IWMUSDT', mid: 220.0, fundingRate: -0.001, receivedAt: nowMs }),
    fetchedAt: nowMs,
    stale: false,
    error: null,
  };
  const pNeg = computeEventPricing(tza, quoteNeg, {
    nowMs,
    notionalLeg1Usd: 1000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  assert.ok(pNeg.fundingCostLeg1Bp > 29 && pNeg.fundingCostLeg1Bp < 31);

  // parseEventInput 支持路径 A 显式指定 leg2OpenSide='short'
  const parsed = parseEventInput({
    path: 'A',
    name: 'TZA 反向测试',
    exDate: '2026-12-29',
    leg1Symbol: 'TZAUSDT',
    leg1DividendUsd: 0.14,
    leg2Symbol: 'IWMUSDT',
    leg2OpenSide: 'short',
    hedgeRatio: 3,
  });
  assert.equal(parsed.leg2.openSide, 'short');
});

test('远期事件按计划建仓窗口估算资金费（避免累加十几天几十期），立即预览仍按 nowMs 实时起算', () => {
  const seeds = buildSeedEvents(1_000_000);
  const nvd = seeds.find(e => e.id === 'seed-b-nvd-nvdl-2026-12-29')!;
  assert.equal(nvd.leg1.dividendUsd, 0.25);
  assert.equal(nvd.leg2.dividendUsd, 0);
  assert.equal(nvd.enabled, false);

  // 距除息切价 18 天（2026-12-11 01:00 UTC -> 2026-12-29 01:00 UTC，期间 54 次 Binance 8h 结算）
  const farNowMs = nvd.cutoffUtcMs - 18 * 24 * 3_600_000;
  const quote: ExDivEventQuote = {
    eventId: nvd.id,
    leg1: makeLegQuote({ symbol: 'NVDUSDT', mid: 6.21, fundingRate: -0.000538, receivedAt: farNowMs }),
    leg2: makeLegQuote({ symbol: 'NVDLUSDT', mid: 9.63, fundingRate: 0, receivedAt: farNowMs }),
    fetchedAt: farNowMs,
    stale: false,
    error: null,
  };

  // 榜单/计划视角：传入 entryLeadMinutes=180（切价前 3 小时），仅跨 00:00 UTC 这 1 期结算（约 5.38 bp）
  const planned = computeEventPricing(nvd, quote, {
    nowMs: farNowMs,
    notionalLeg1Usd: 500,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
    entryLeadMinutes: 180,
  });
  assert.equal(planned.binanceFundingSettlements, 1);
  assert.ok(Math.abs(planned.fundingCostLeg1Bp - 5.38) < 0.05);

  // 立即开仓预览视角：不传 entryLeadMinutes，真实反映现在立刻开仓需跨 54 期结算（约 290.5 bp）
  const immediate = computeEventPricing(nvd, quote, {
    nowMs: farNowMs,
    notionalLeg1Usd: 500,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  assert.equal(immediate.binanceFundingSettlements, 54);
  assert.ok(immediate.fundingCostLeg1Bp > 289 && immediate.fundingCostLeg1Bp < 292);

  // 进入建仓窗口之后（距切价 30 分钟，已过冬令时 00:00 UTC 结算），计划视角与实时视角均为 0 期
  const nearNowMs = nvd.cutoffUtcMs - 30 * 60_000;
  const nearQuote: ExDivEventQuote = {
    ...quote,
    leg1: { ...quote.leg1!, receivedAt: nearNowMs },
    leg2: { ...quote.leg2!, receivedAt: nearNowMs },
    fetchedAt: nearNowMs,
  };
  const nearPlanned = computeEventPricing(nvd, nearQuote, {
    nowMs: nearNowMs,
    notionalLeg1Usd: 500,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
    entryLeadMinutes: 180,
  });
  assert.equal(nearPlanned.binanceFundingSettlements, 0);
  assert.equal(nearPlanned.fundingCostLeg1Bp, 0);
});

test('周一、节后及夏令时均按美东前一自然日 20:00，特殊窗口覆盖普通整点且不重复', () => {
  const event = buildSeedEvents().find(e => e.leg2.symbol === 'XLEUSDT')!;
  assert.equal(event.cutoffUtcMs, Date.UTC(2026, 11, 21, 1));
  assert.equal(computeNyCutoffUtcMs('2026-12-28'), Date.UTC(2026, 11, 28, 1));
  assert.equal(computeNyCutoffUtcMs('2026-03-09'), Date.UTC(2026, 2, 9, 0));
  assert.equal(computeNyCutoffUtcMs('2026-11-02'), Date.UTC(2026, 10, 2, 1));
  for (const exDate of ['2026-12-21', '2026-06-15']) {
    const cutoffUtcMs = computeNyCutoffUtcMs(exDate);
    const e = { ...event, exDate, cutoffUtcMs, binanceDividendUsd: 0.45 };
    const w = binanceDividendWindow(e)!;
    assert.equal(w.settlement, cutoffUtcMs);
    assert.equal(w.reduceOnlyFrom, cutoffUtcMs - 1_800_000);
    assert.equal(w.entryDeadline, w.reduceOnlyFrom - 20_000);
    assert.equal(openBlockReason(e, w.entryDeadline - 1), null);
    assert.match(openBlockReason(e, w.entryDeadline)!, /只减仓/);
    assert.match(openBlockReason({ ...e, cutoffUtcMs: cutoffUtcMs + 86_400_000 }, w.reduceOnlyFrom)!, /只减仓/);
    assert.equal(countDividendFundingSettlements(w.hourlyFrom - 1, cutoffUtcMs, 8, w), 5);
    assert.equal(countDividendFundingSettlements(w.hourlyFrom, cutoffUtcMs, 8, w), 4);
    assert.equal(countDividendFundingSettlements(w.hourlyFrom, cutoffUtcMs - 1, 8, w), 3);
    assert.equal(countDividendFundingSettlements(cutoffUtcMs, cutoffUtcMs + 8 * 3_600_000, 1, w), 1);
    assert.equal(countDividendFundingSettlements(w.hourlyFrom - 6 * 3_600_000, cutoffUtcMs + 8 * 3_600_000, 8, w), 7);
  }
});

test('资本利得上下限仅作情景，币安金额、标的和豁免分别校验，观察事件不能开仓', () => {
  const events = buildSeedEvents();
  const e = events.find(e => e.leg2.symbol === 'EWYUSDT')!;
  const t = e.cutoffUtcMs - 7_200_000;
  const options = { nowMs: t, notionalLeg1Usd: 1000, binanceTakerFeeBp: 4, hlTakerFeeBp: 4.5, maxQuoteAgeMs: 1000, exitHoldMinutes: 10 };
  const q = {
    eventId: e.id, fetchedAt: t, stale: false, error: null,
    leg1: makeLegQuote({ symbol: e.leg1.symbol, venue: 'hyperliquid-xyz', mid: 100, receivedAt: t }),
    leg2: makeLegQuote({ symbol: e.leg2.symbol, mid: 100, receivedAt: t }),
  };
  const pending = computeEventPricing(e, q, options);
  assert.equal(pending.executable, false);
  assert.equal(pending.grossDividendLeg1Bp, 908);
  assert.equal(pending.netYieldHighBp! - pending.netYieldLeg1Bp, 202);
  const input = { name: 'EWY', path: 'C', leg1Symbol: 'EWY', leg2Symbol: 'EWY', hedgeRatio: 1.1, exDate: e.exDate, leg1DividendUsd: 9.08 };
  for (const invalid of [null, '', true, '1', -1, NaN, Infinity, 1001]) {
    assert.throws(() => parseEventInput({ ...input, binanceDividendUsd: invalid }), /币安公告/);
  }
  assert.throws(() => parseEventInput({ ...input, leg2Symbol: 'EWT' }), /同一标的/);
  const confirmed = parseEventInput({ ...input, binanceDividendUsd: 0.5 });
  const result = computeEventPricing(confirmed, q, options);
  assert.equal(result.grossDividendLeg1Bp, 55);
  assert.equal(result.netYieldHighBp, undefined);
  assert.equal(result.executable, true);
  assert.equal(computeEventPricing({ ...confirmed, binanceDividendUsd: 0 }, q, options).grossDividendLeg1Bp, 0);
  assert.match(openBlockReason({ ...confirmed, binanceDividendUsd: 0 }, t)!, /为零/);
  const exempt = parseEventInput({ ...input, binanceDividendUsd: 1 }, t, new Set(['EWYUSDT']));
  assert.equal(binanceDividendWindow(exempt), undefined);
  assert.match(openBlockReason(exempt, t)!, /豁免/);
  for (const symbol of ['TSLLUSDT', 'BITOUSDT']) {
    const watch = events.find(e => e.leg1.symbol === symbol)!;
    assert.equal(binanceDividendWindow(watch), undefined);
    assert.match(openBlockReason(watch, t)!, /仅观察/);
  }
});

test('路径 A 净收益扣减现货/指数贴水基差，升水不虚增收益，缺 indexPrice 保持兼容', () => {
  const seeds = buildSeedEvents(1_000_000);
  const koru = { ...seeds.find(e => e.id === 'seed-a-koru-ewy-2026-12-29')!, leg1: { ...seeds.find(e => e.id === 'seed-a-koru-ewy-2026-12-29')!.leg1, dividendUsd: 0.4 } };
  const nowMs = koru.cutoffUtcMs - 3 * 3_600_000;
  const opts = {
    nowMs, notionalLeg1Usd: 1000, binanceTakerFeeBp: 4, hlTakerFeeBp: 4.5, maxQuoteAgeMs: 25_000, exitHoldMinutes: 15,
  };

  // 1. 缺 indexPrice：保持 entryBasisBp = 0、notionalLeg2Usd = 3000 向后兼容
  const qNoIndex: ExDivEventQuote = {
    eventId: koru.id, fetchedAt: nowMs, stale: false, error: null,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.8, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'EWYUSDT', mid: 120.8, receivedAt: nowMs }),
  };
  const pNoIndex = computeEventPricing(koru, qNoIndex, opts);
  assert.equal(pNoIndex.entryBasisBp, 0);
  assert.equal(pNoIndex.notionalLeg2Usd, 3000);

  // 2. 永续相对指数贴水（indexPrice 6.00 > mid 5.80）：entryBasisBp ≈ 344.83 bp，二腿有效比例按指数价放大
  const qDiscount: ExDivEventQuote = {
    ...qNoIndex,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.8, indexPrice: 6.0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'EWYUSDT', mid: 120.8, indexPrice: 120.8, receivedAt: nowMs }),
  };
  const pDiscount = computeEventPricing(koru, qDiscount, opts);
  const expectedBasis = Number((((6.0 - 5.8) / 5.8) * 10_000).toFixed(2));
  const effRatioDiscount = 3 * (6.0 / 5.8);
  assert.equal(pDiscount.entryBasisBp, expectedBasis);
  assert.equal(pDiscount.notionalLeg2Usd, Math.round(1000 * effRatioDiscount * 100) / 100);
  assert.equal(pDiscount.feeCostLeg1Bp, Number((2 * 4 * (1 + effRatioDiscount)).toFixed(2)));
  assert.ok(pDiscount.feeCostLeg1Bp > pNoIndex.feeCostLeg1Bp);
  assert.ok(
    Math.abs(
      pDiscount.netYieldLeg1Bp
      - (pDiscount.grossDividendLeg1Bp - pDiscount.feeCostLeg1Bp - pDiscount.slippageCostLeg1Bp - pDiscount.fundingCostLeg1Bp - pDiscount.entryBasisBp),
    ) < 0.05,
  );

  // 3. 永续相对指数升水（indexPrice 5.70 < mid 5.80）：entryBasisBp 钳制为 0，不产生负贴水虚增；二腿有效名义按指数价同比微缩
  const qPremium: ExDivEventQuote = {
    ...qNoIndex,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.8, indexPrice: 5.7, receivedAt: nowMs }),
  };
  const pPremium = computeEventPricing(koru, qPremium, opts);
  const effRatioPremium = 3 * (5.7 / 5.8);
  assert.equal(pPremium.entryBasisBp, 0);
  assert.equal(pPremium.notionalLeg2Usd, Math.round(1000 * effRatioPremium * 100) / 100);
  assert.equal(pPremium.feeCostLeg1Bp, Number((2 * 4 * (1 + effRatioPremium)).toFixed(2)));
});

test('B-P2-3: 路径 A 深贴水下按双腿指数价换算二腿有效比例、手续费、滑点、资金费与基差', () => {
  const seeds = buildSeedEvents(1_000_000);
  const koruBase = seeds.find(e => e.id === 'seed-a-koru-ewy-2026-12-29')!;
  const koru = { ...koruBase, leg1: { ...koruBase.leg1, dividendUsd: 0.6 } };
  const nowMs = koru.cutoffUtcMs - 24 * 3_600_000;
  const opts = {
    nowMs, notionalLeg1Usd: 1000, binanceTakerFeeBp: 4, hlTakerFeeBp: 4.5, maxQuoteAgeMs: 25_000, exitHoldMinutes: 15,
  };

  // 无 indexPrice 对照组
  const qBase: ExDivEventQuote = {
    eventId: koru.id, fetchedAt: nowMs, stale: false, error: null,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.0, fundingRate: 0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'EWYUSDT', mid: 122.0, fundingRate: 0.0005, receivedAt: nowMs }),
  };
  const pBase = computeEventPricing(koru, qBase, opts);
  assert.equal(pBase.notionalLeg2Usd, 3000);
  assert.equal(pBase.totalNotionalUsd, 4000);
  assert.equal(pBase.feeCostLeg1Bp, 32);

  // 深贴水：KORU mid=5.0 / index=6.0（贴水 2000 bp），EWY mid=122.0 / index=120.0
  // effectiveRatio = 3 * (6.0 / 5.0) * (122.0 / 120.0) = 3.66
  const qDeep: ExDivEventQuote = {
    ...qBase,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.0, indexPrice: 6.0, fundingRate: 0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'EWYUSDT', mid: 122.0, indexPrice: 120.0, fundingRate: 0.0005, receivedAt: nowMs }),
  };
  const pDeep = computeEventPricing(koru, qDeep, opts);
  const effRatio = 3 * (6.0 / 5.0) * (122.0 / 120.0);
  assert.equal(pDeep.notionalLeg2Usd, Math.round(1000 * effRatio * 100) / 100);
  assert.equal(pDeep.totalNotionalUsd, Math.round(1000 * (1 + effRatio) * 100) / 100);
  assert.equal(pDeep.entryBasisBp, 2000);
  assert.equal(pDeep.feeCostLeg1Bp, Number((2 * 4 * (1 + effRatio)).toFixed(2)));
  assert.ok(pDeep.slippageCostLeg1Bp > pBase.slippageCostLeg1Bp);
  // 资金费：仅二腿有正资金费（多单付费），按 effectiveRatio / ratio = 3.66 / 3 精确放大
  assert.ok(Math.abs(pDeep.fundingCostLeg1Bp - pBase.fundingCostLeg1Bp * (effRatio / 3)) < 0.05);

  // 缺 leg2.indexPrice 时降级使用 ratio * (leg1.indexPrice / leg1Price) = 3.6
  const qLeg1IndexOnly: ExDivEventQuote = {
    ...qBase,
    leg1: makeLegQuote({ symbol: 'KORUUSDT', mid: 5.0, indexPrice: 6.0, fundingRate: 0, receivedAt: nowMs }),
  };
  const pLeg1Only = computeEventPricing(koru, qLeg1IndexOnly, opts);
  assert.equal(pLeg1Only.notionalLeg2Usd, 3600);
  assert.equal(pLeg1Only.feeCostLeg1Bp, Number((2 * 4 * (1 + 3.6)).toFixed(2)));
});
