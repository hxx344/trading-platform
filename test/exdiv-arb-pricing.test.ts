import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BINANCE_VERIFIED_EXEMPT_ETFS, buildSeedEvents, computeNyCutoffUtcMs,
  inferExemptionStatus, isNyStandardTime, parseEventInput, previousNyseTradingDay,
} from '../src/exdiv-arb/calendar.ts';
import {
  computeEventPricing, countBinanceFundingSettlements, countHyperliquidFundingSettlements,
  estimateBookSlippageBp,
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

test('美东夜盘除息切价时刻精确区分 EST（冬令时）与 EDT（夏令时）并跳过周末与休市日', () => {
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
    leg1: makeLegQuote({ symbol: 'SOXSUSDT', mid: 6.85, fundingRate: 0, receivedAt: nowMs }),
    leg2: makeLegQuote({ symbol: 'SOXLUSDT', mid: 34.2, fundingRate: 0, receivedAt: nowMs }),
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
  // 毛除息 = (0.085/6.85 + 1 * 0.02/34.2) * 10000 ≈ 124.09 + 5.85 = 129.9 bp
  assert.ok(pB.grossDividendLeg1Bp > 125 && pB.grossDividendLeg1Bp < 135);
  assert.equal(pB.feeCostLeg1Bp, 16); // 2 * (4 + 4)
  assert.equal(pB.binanceFundingSettlements, 1);
  assert.ok(pB.netYieldLeg1Bp > 95);
  assert.ok(pB.warnings.includes('winter_est_funding_trap'));
  assert.equal(pB.executable, true);

  // Path C: URNM (HL xyz:URNM short + BN URNMUSDT long)
  const urnm = seeds.find(e => e.id === 'seed-c-urnm-2026-12-17')!;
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
  // 毛除息 1.75/48 ≈ 365 bp，基差 (48.12-48)/48 = +25 bp，扣除手续费/滑点后仍大幅为正
  assert.ok(pC.grossDividendLeg1Bp > 360 && pC.grossDividendLeg1Bp < 370);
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
