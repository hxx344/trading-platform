import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import {
  buildSeedEvents, computeNyCutoffUtcMs, isNyseTradingDay, NYSE_EARLY_CLOSES,
  nyDateYmd, nyseMarketCloseInfo,
} from '../src/exdiv-arb/calendar.ts';
import { createExDivReplay as createExDivEngine, type ExDivEngine } from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import {
  computeKoruMonitorView, createKoruHoldingsFetcher, evaluateKoruMonitorAlerts,
  EWY_EXDIV_PER_SHARE_USD, KORU_ALERT_THRESHOLDS, KORU_BASELINE_EWY_SHARES,
  KORU_BASELINE_SHARES, KORU_EVENT_ID, KORU_EXPENSE_DEFICIT_BP, KORU_LOCKED_DIVIDEND_POOL_USD,
  KORU_PESSIMISTIC_DEFICIT_BP, MAX_KORU_CSV_BYTES, parseKoruHoldingsCsv,
} from '../src/exdiv-arb/koru-monitor.ts';
import { createExDivMarketFeed, type ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { createExDivScheduler } from '../src/exdiv-arb/scheduler.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivLegQuote, ExDivPosition, KoruHoldingsSnapshot, KoruRebalanceConfig } from '../src/exdiv-arb/types.ts';
import { createNotifier } from '../src/service/feishu.ts';

const SAMPLE_CSV = [
  '\uFEFFAccount,KORU',
  'Fund Name,"Direxion Daily South Korea Bull 3X Shares"',
  'Shares Outstanding:119,148,482',
  '',
  'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
  '12/16/2026 12:00:00 AM,KORU,EWY,EWY SWAP ASSET LEG,"4,820,000",120.80,"582,256,000.00",,85.08',
  '12/16/2026,KORU,EWY,"EWY SWAP ASSET LEG 2",2410000,120.80,291128000.00,,42.54',
  '12/16/2026,KORU,EWY,"ISHARES MSCI SOUTH KOREA ETF","3,122,750",120.80,"$377,228,200.00",464286772,55.12%',
  '12/16/2026,KORU,CASH,US DOLLAR,307100000,1.00,307100000.00,,44.88',
].join('\r\n');

function makeQuote(overrides: Partial<ExDivLegQuote> & { symbol: string; mid: number }): ExDivLegQuote {
  const bid = overrides.bid ?? overrides.mid * 0.9998;
  const ask = overrides.ask ?? overrides.mid * 1.0002;
  return {
    venue: 'binance',
    symbol: overrides.symbol,
    bid,
    ask,
    mid: overrides.mid,
    markPrice: overrides.markPrice ?? overrides.mid,
    indexPrice: 'indexPrice' in overrides ? overrides.indexPrice : overrides.mid,
    fundingRate: overrides.fundingRate ?? 0,
    fundingIntervalHours: overrides.fundingIntervalHours ?? 8,
    nextFundingTimeMs: null,
    volume24hUsd: 50_000_000,
    openInterestUsd: null,
    bids: [{ price: bid, size: 1000 }],
    asks: [{ price: ask, size: 1000 }],
    stepSize: '0.1',
    tickSize: '0.001',
    minQty: '0.1',
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt: overrides.receivedAt ?? Date.UTC(2026, 11, 16, 18, 0, 0),
  };
}

function makeKoruPosition(overrides: Partial<ExDivPosition> = {}): ExDivPosition {
  return {
    id: overrides.id ?? 'pos-koru-1',
    eventId: KORU_EVENT_ID,
    eventName: 'KORU',
    path: 'A',
    mode: overrides.mode ?? 'live',
    status: overrides.status ?? 'open',
    leg1Venue: 'binance',
    leg1Symbol: overrides.leg1Symbol ?? 'KORUUSDT',
    leg1Side: overrides.leg1Side ?? 'short',
    leg1Qty: overrides.leg1Qty ?? '1000',
    leg1EntryPrice: 5.8,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: overrides.leg2Symbol ?? 'EWYUSDT',
    leg2Side: overrides.leg2Side ?? 'long',
    leg2Qty: overrides.leg2Qty ?? '145',
    leg2EntryPrice: 120.8,
    leg2ClosePrice: null,
    notionalLeg1Usd: 5800,
    estimatedPnlUsd: null,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: Date.UTC(2026, 11, 16, 10, 0, 0),
    closedAt: null,
    updatedAt: Date.UTC(2026, 11, 16, 10, 0, 0),
  };
}

test('parseKoruHoldingsCsv 精确解析实物 EWY 行并排除 SWAP、兼容引号与 ISO/美式日期', () => {
  const fetchedAt = Date.UTC(2026, 11, 16, 18, 0, 0);
  const snap = parseKoruHoldingsCsv(SAMPLE_CSV, fetchedAt);
  assert.equal(snap.tradeDate, '2026-12-16');
  assert.equal(snap.sharesOutstanding, 119_148_482);
  assert.equal(snap.physicalEwyShares, 3_122_750);
  assert.equal(snap.physicalEwyMarketValueUsd, 377_228_200);
  assert.equal(snap.physicalEwyWeightPct, 55.12);
  assert.equal(snap.fetchedAt, fetchedAt);

  // ISO 日期 + 两行实物累加 + 大小写混合 SWAP 排除
  const isoCsv = [
    '"Shares Outstanding:","120,000,000"',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent',
    '2026-12-17,KORU,EWY,ewy swap leg,9999999,999999999,90',
    '2026-12-17,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,2000000,240000000,35.5',
    '2026-12-17,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF LOT 2,1000000,120000000,19.5',
  ].join('\n');
  const snap2 = parseKoruHoldingsCsv(isoCsv, fetchedAt);
  assert.equal(snap2.tradeDate, '2026-12-17');
  assert.equal(snap2.sharesOutstanding, 120_000_000);
  assert.equal(snap2.physicalEwyShares, 3_000_000);
  assert.equal(snap2.physicalEwyMarketValueUsd, 360_000_000);
  assert.equal(snap2.physicalEwyWeightPct, 55);
});

test('parseKoruHoldingsCsv 严格拒绝空文本、超限体积、HTML 拦截页、无实物行与非法日期/数值', () => {
  const now = Date.UTC(2026, 11, 16, 18, 0, 0);
  assert.throws(() => parseKoruHoldingsCsv('', now), /为空/);
  assert.throws(() => parseKoruHoldingsCsv('<!DOCTYPE html><html><body>blocked</body></html>', now), /非 CSV/);
  assert.throws(() => parseKoruHoldingsCsv('{"error":"blocked"}', now), /非 CSV/);
  assert.throws(() => parseKoruHoldingsCsv('a'.repeat(MAX_KORU_CSV_BYTES + 1), now), /超过上限/);
  assert.throws(() => parseKoruHoldingsCsv('TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent\n12/16/2026,KORU,EWY,ETF,100,1000,50', now), /Shares Outstanding/);
  assert.throws(() => parseKoruHoldingsCsv('Shares Outstanding:0\nTradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent\n12/16/2026,KORU,EWY,ETF,100,1000,50', now), /无效/);
  assert.throws(() => parseKoruHoldingsCsv('Shares Outstanding:1000000\nfoo,bar\n1,2', now), /缺少必需持仓表头/);
  // 全是 SWAP 行必须失败
  const swapOnly = [
    'Shares Outstanding:119148482',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent',
    '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,5000000,600000000,85',
  ].join('\n');
  assert.throws(() => parseKoruHoldingsCsv(swapOnly, now), /未找到实物 EWY/);
  // 非法日历日期 02/30/2026
  const badDate = [
    'Shares Outstanding:119148482',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent',
    '02/30/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3000000,360000000,55',
  ].join('\n');
  assert.throws(() => parseKoruHoldingsCsv(badDate, now), /交易日无效/);
});

test('parseKoruHoldingsCsv Shares Outstanding 严格按单元格与千分位格式解析并防跨列拼接', () => {
  const now = Date.UTC(2026, 11, 16, 18, 0, 0);
  const body = [
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,MarketValue,HoldingsPercent',
    '12/16/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3122750,377228200.00,55.12',
  ].join('\n');

  // 1. 多列未加引号：绝不可跨逗号吞并日期首位 "12" 变成 11914848212
  const s1 = parseKoruHoldingsCsv(`Shares Outstanding,119148482,12/16/2026\n${body}`, now);
  assert.equal(s1.sharesOutstanding, 119_148_482);

  // 2. 多列带引号合法千分位
  const s2 = parseKoruHoldingsCsv(`Shares Outstanding,"119,148,482",12/16/2026\n${body}`, now);
  assert.equal(s2.sharesOutstanding, 119_148_482);

  // 3. 冒号同行未加引号千分位且后跟日期列
  const s3 = parseKoruHoldingsCsv(`Shares Outstanding:119,148,482,12/16/2026\n${body}`, now);
  assert.equal(s3.sharesOutstanding, 119_148_482);

  // 4. 非法逗号分组必须拒绝并抛错
  assert.throws(
    () => parseKoruHoldingsCsv(`Shares Outstanding,"119148482,12"\n${body}`, now),
    /Shares Outstanding 数值无效/,
  );
  assert.throws(
    () => parseKoruHoldingsCsv(`Shares Outstanding:119,148,48\n${body}`, now),
    /Shares Outstanding 数值无效/,
  );
});

test('NYSE 收盘日历精确区分常规日、12/24 提前收盘、12/25 圣诞休市、周末与夏令时', () => {
  assert.equal(NYSE_EARLY_CLOSES.get('2026-12-24'), 13);
  assert.equal(isNyseTradingDay('2026-12-16'), true);
  assert.equal(isNyseTradingDay('2026-12-24'), true);
  assert.equal(isNyseTradingDay('2026-12-25'), false);
  assert.equal(isNyseTradingDay('2026-12-26'), false);
  assert.equal(isNyseTradingDay('2026-12-27'), false);
  assert.equal(isNyseTradingDay('2026-12-28'), true);

  // 常规冬令时交易日 2026-12-16 15:30 ET = 20:30 UTC → 16:00 ET = 21:00 UTC
  const reg = nyseMarketCloseInfo(Date.UTC(2026, 11, 16, 20, 30, 0));
  assert.equal(reg.nyDate, '2026-12-16');
  assert.equal(reg.isTradingDay, true);
  assert.equal(reg.isEarlyClose, false);
  assert.equal(reg.closeUtcMs, Date.UTC(2026, 11, 16, 21, 0, 0));
  assert.equal(reg.nextCloseUtcMs, Date.UTC(2026, 11, 16, 21, 0, 0));

  // 平安夜提前收盘 2026-12-24 12:30 ET = 17:30 UTC → 13:00 ET = 18:00 UTC
  const eveBefore = nyseMarketCloseInfo(Date.UTC(2026, 11, 24, 17, 30, 0));
  assert.equal(eveBefore.nyDate, '2026-12-24');
  assert.equal(eveBefore.isTradingDay, true);
  assert.equal(eveBefore.isEarlyClose, true);
  assert.equal(eveBefore.closeUtcMs, Date.UTC(2026, 11, 24, 18, 0, 0));
  assert.equal(eveBefore.nextCloseUtcMs, Date.UTC(2026, 11, 24, 18, 0, 0));

  // 平安夜收盘 5 分钟后 → 下一次收盘跳过 12/25、12/26、12/27 指向 12/28 21:00 UTC
  const eveAfter = nyseMarketCloseInfo(Date.UTC(2026, 11, 24, 18, 5, 0));
  assert.equal(eveAfter.closeUtcMs, Date.UTC(2026, 11, 24, 18, 0, 0));
  assert.equal(eveAfter.nextCloseUtcMs, Date.UTC(2026, 11, 28, 21, 0, 0));

  // 圣诞节休市
  const xmas = nyseMarketCloseInfo(Date.UTC(2026, 11, 25, 16, 0, 0));
  assert.equal(xmas.nyDate, '2026-12-25');
  assert.equal(xmas.isTradingDay, false);
  assert.equal(xmas.isEarlyClose, false);
  assert.equal(xmas.closeUtcMs, null);
  assert.equal(xmas.nextCloseUtcMs, Date.UTC(2026, 11, 28, 21, 0, 0));

  // 夏令时 EDT（UTC-4）：2026-06-15 16:00 EDT = 20:00 UTC
  const summer = nyseMarketCloseInfo(Date.UTC(2026, 5, 15, 19, 0, 0));
  assert.equal(nyDateYmd(Date.UTC(2026, 5, 15, 19, 0, 0)), '2026-06-15');
  assert.equal(summer.closeUtcMs, Date.UTC(2026, 5, 15, 20, 0, 0));
});

test('computeKoruMonitorView 准确计算穿透估值、CSV 隐含净值回退、贴水兑现与异周期合成资金费', () => {
  const nowMs = Date.UTC(2026, 11, 16, 18, 0, 0);
  const holdings = parseKoruHoldingsCsv(SAMPLE_CSV, nowMs - 60_000);
  const koruQuote = makeQuote({
    symbol: 'KORUUSDT',
    mid: 5.80,
    indexPrice: 5.84,
    fundingRate: -0.0005, // -5 bp/4h → 空 KORU 付 5 bp/期，日化 30 bp
    fundingIntervalHours: 4,
    receivedAt: nowMs - 2_000,
  });
  const ewyQuote = makeQuote({
    symbol: 'EWYUSDT',
    mid: 120.80,
    indexPrice: 120.78,
    fundingRate: 0.0002, // +2 bp/8h → 多 3x EWY 付 6 bp/期，日化 18 bp
    fundingIntervalHours: 8,
    receivedAt: nowMs - 3_000,
  });

  const view = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs - 60_000,
    lastError: null,
    koruQuote,
    ewyQuote,
    positions: [],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });

  assert.equal(view.eventId, KORU_EVENT_ID);
  assert.equal(view.cutoffUtcMs, computeNyCutoffUtcMs('2026-12-29'));
  assert.ok(view.valuation);
  assert.equal(view.valuation.baselineShares, KORU_BASELINE_SHARES);
  assert.equal(view.valuation.baselineEwyShares, KORU_BASELINE_EWY_SHARES);
  assert.equal(view.valuation.ewyExDivPerShareUsd, EWY_EXDIV_PER_SHARE_USD);
  assert.ok(Math.abs(view.valuation.lockedDividendPoolUsd - KORU_LOCKED_DIVIDEND_POOL_USD) < 1e-4);
  assert.equal(view.valuation.dilutionPct, 7.05);
  assert.equal(view.valuation.priceSource, 'binance_index');
  assert.equal(view.valuation.referencePriceUsd, 5.84);

  const expectedGross = KORU_LOCKED_DIVIDEND_POOL_USD / 119_148_482;
  const expectedGrossBp = (expectedGross / 5.84) * 10_000;
  assert.ok(Math.abs(view.valuation.grossPerShareUsd - expectedGross) < 1e-5);
  assert.ok(Math.abs(view.valuation.grossYieldBp - expectedGrossBp) < 0.02);
  assert.ok(Math.abs(view.valuation.conservativeYieldBp - (expectedGrossBp - KORU_EXPENSE_DEFICIT_BP)) < 0.02);
  assert.ok(Math.abs(view.valuation.conservativeLowYieldBp - (expectedGrossBp - KORU_PESSIMISTIC_DEFICIT_BP)) < 0.02);

  assert.equal(view.market.quoteFresh, true);
  assert.equal(view.market.koruBasisBp, -68.49);
  assert.ok(view.market.discountRealizedPct! > 11.4 && view.market.discountRealizedPct! < 11.6);
  assert.equal(view.market.syntheticFundingCostBp, 11); // +5 + 3*2 = +11 bp/期
  assert.equal(view.market.dailySyntheticFundingCostBp, 48); // 5*6 + 6*3 = 48 bp/日
  assert.equal(view.market.quoteReceivedAt, nowMs - 3_000);
  assert.equal(view.rebalance.action, 'no_position');

  // 缺币安行情时回退 CSV 隐含净值：377,228,200 / 0.5512 / 119,148,482 ≈ $5.7439
  const noQuoteView = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs - 60_000,
    lastError: null,
    koruQuote: null,
    ewyQuote: null,
    positions: [],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(noQuoteView.valuation?.priceSource, 'csv_implied_nav');
  assert.ok(Math.abs(noQuoteView.valuation!.referencePriceUsd - (377_228_200 / 0.5512 / 119_148_482)) < 1e-4);
  assert.equal(noQuoteView.market.quoteFresh, false);
});

test('收盘 EWY 调仓严格按双腿新鲜指数价计算、抗永续深贴水干扰、缺指数价返回 index_unavailable', () => {
  // 2026-12-16 15:30 ET = 20:30 UTC（距 16:00 ET 收盘 30 分钟，处于 45m–2m 窗口内）
  const nowMs = Date.UTC(2026, 11, 16, 20, 30, 0);
  const holdings = parseKoruHoldingsCsv(SAMPLE_CSV, nowMs - 60_000);

  // 场景 1：KORU 永续深贴水至 5.40（-10%），但指数价仍为 6.00；1000 股 KORU 目标 3x = $18,000，当前 145 股 EWY × 120 = $17,400 → 应加多 +$600 (+5 股)
  const deepDiscountKoru = makeQuote({ symbol: 'KORUUSDT', mid: 5.40, markPrice: 5.41, indexPrice: 6.00, receivedAt: nowMs - 1_000 });
  const ewyQ = makeQuote({ symbol: 'EWYUSDT', mid: 120.50, markPrice: 120.40, indexPrice: 120.00, receivedAt: nowMs - 1_000 });
  const livePos = makeKoruPosition({ id: 'live-1', mode: 'live', leg1Qty: '1000', leg2Qty: '145' });
  const shadowPos = makeKoruPosition({ id: 'shadow-1', mode: 'shadow', leg1Qty: '500', leg2Qty: '100' });

  const v1 = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: deepDiscountKoru,
    ewyQuote: ewyQ,
    positions: [livePos, shadowPos], // live 优先，不与 shadow 混算
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(v1.rebalance.inCloseWindow, true);
  assert.equal(v1.rebalance.positionMode, 'live');
  assert.equal(v1.rebalance.positionCount, 1);
  assert.equal(v1.rebalance.targetEwyIndexNotionalUsd, 18_000);
  assert.equal(v1.rebalance.currentEwyIndexNotionalUsd, 17_400);
  assert.equal(v1.rebalance.deltaEwyUsd, 600);
  assert.equal(v1.rebalance.deltaEwyShares, 5);
  assert.equal(v1.rebalance.driftPct, 3.33);
  assert.equal(v1.rebalance.action, 'add_long_ewy');

  // 场景 2：缺任一腿 indexPrice → 严格返回 index_unavailable，绝不回退 mid/markPrice
  const missingIdx = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.80, markPrice: 5.80, indexPrice: null, receivedAt: nowMs - 1_000 }),
    ewyQuote: ewyQ,
    positions: [livePos],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(missingIdx.rebalance.action, 'index_unavailable');
  assert.equal(missingIdx.rebalance.deltaEwyUsd, null);
  assert.equal(missingIdx.rebalance.deltaEwyShares, null);
  assert.equal(missingIdx.rebalance.targetEwyIndexNotionalUsd, null);

  // 场景 3：行情过期 → index_unavailable
  const staleIdx = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 6.00, indexPrice: 6.00, receivedAt: nowMs - 30_000 }),
    ewyQuote: ewyQ,
    positions: [livePos],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(staleIdx.rebalance.action, 'index_unavailable');

  // 场景 4：大仓位偏移 1.2%（<2%）但绝对差额 -$600（>= $500 强制阈值）→ reduce_long_ewy
  const bigPos = makeKoruPosition({ id: 'live-big', mode: 'live', leg1Qty: '2800', leg2Qty: '425' }); // target 50400, cur 51000, delta -600 (-1.19%)
  const vBig = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: deepDiscountKoru,
    ewyQuote: ewyQ,
    positions: [bigPos],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(vBig.rebalance.action, 'reduce_long_ewy');
  assert.equal(vBig.rebalance.deltaEwyUsd, -600);
  assert.equal(vBig.rebalance.deltaEwyShares, -5);

  // 场景 5：小仓位偏离 <2% 且 <$500 → hold
  const balancedPos = makeKoruPosition({ id: 'live-bal', mode: 'live', leg1Qty: '1000', leg2Qty: '149' }); // target 18000, cur 17880, delta +120 (+0.67%)
  const vHold = computeKoruMonitorView({
    holdings,
    holdingsStale: false,
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: deepDiscountKoru,
    ewyQuote: ewyQ,
    positions: [balancedPos],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(vHold.rebalance.action, 'hold');

  // 收盘窗口边界：距收盘 46 分钟与 1 分钟均在窗口外
  const beforeWin = computeKoruMonitorView({
    holdings, holdingsStale: false, lastAttemptAt: nowMs, lastError: null,
    koruQuote: deepDiscountKoru, ewyQuote: ewyQ, positions: [livePos], maxQuoteAgeMs: 25_000,
    nowMs: Date.UTC(2026, 11, 16, 20, 14, 0),
  });
  assert.equal(beforeWin.rebalance.inCloseWindow, false);
  const afterWin = computeKoruMonitorView({
    holdings, holdingsStale: false, lastAttemptAt: nowMs, lastError: null,
    koruQuote: deepDiscountKoru, ewyQuote: ewyQ, positions: [livePos], maxQuoteAgeMs: 25_000,
    nowMs: Date.UTC(2026, 11, 16, 20, 59, 0),
  });
  assert.equal(afterWin.rebalance.inCloseWindow, false);
});

test('createKoruHoldingsFetcher 单飞去重、成败冷却、失败保留旧快照、陈旧判定与取消信号隔离', async () => {
  let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
  let calls = 0;
  let mode: 'ok' | 'fail' | 'oversize' = 'ok';
  let releasePending!: () => void;
  const firstPending = new Promise<void>(resolve => { releasePending = resolve; });
  let firstStarted = false;
  const saved: KoruHoldingsSnapshot[] = [];

  const fetcher = createKoruHoldingsFetcher({
    now: () => clock,
    successCooldownMs: 30 * 60_000,
    failureCooldownMs: 5 * 60_000,
    onSnapshot: snap => saved.push(snap),
    fetchImpl: async (_url, init) => {
      calls++;
      if (calls === 1) {
        firstStarted = true;
        await firstPending;
      }
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (mode === 'fail') return new Response('upstream down', { status: 503 });
      if (mode === 'oversize') {
        return new Response('x'.repeat(MAX_KORU_CSV_BYTES + 100), { status: 200 });
      }
      return new Response(SAMPLE_CSV, { status: 200 });
    },
  });

  // 1. 并发两次 refresh 合并为一次单飞请求
  const ac = new AbortController();
  const p1 = fetcher.refresh(ac.signal);
  const p2 = fetcher.refresh(ac.signal);
  while (!firstStarted) await new Promise(r => setImmediate(r));
  releasePending();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(r1?.sharesOutstanding, 119_148_482);
  assert.equal(r2?.sharesOutstanding, 119_148_482);
  assert.equal(saved.length, 1);
  assert.equal(fetcher.state().isStale(clock), false);

  // 2. 成功冷却 30m 内不重复请求
  clock += 10 * 60_000;
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 1);

  // 3. 超过 30m 后请求失败：保留旧快照并记录 lastError，5m 内不重复重试
  clock += 21 * 60_000; // 距首次成功 31m
  mode = 'fail';
  const rFail = await fetcher.refresh(ac.signal);
  assert.equal(calls, 2);
  assert.equal(rFail?.sharesOutstanding, 119_148_482);
  assert.match(fetcher.state().lastError ?? '', /HTTP 503/);
  assert.equal(fetcher.state().isStale(clock), false); // 31m < 2h

  clock += 2 * 60_000; // 仅过 2m，在 5m 失败冷却内
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 2);

  // 4. 失败超过 2h 后判定陈旧
  assert.equal(fetcher.state().isStale(Date.UTC(2026, 11, 16, 14, 5, 0)), true);

  // 5. 超大包被拦截，继续保留旧快照
  clock += 5 * 60_000;
  mode = 'oversize';
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 3);
  assert.match(fetcher.state().lastError ?? '', /超过上限/);
  assert.equal(fetcher.state().snapshot?.sharesOutstanding, 119_148_482);

  // 6. 恢复成功，清除 lastError；超过 36h 无新快照则判定陈旧
  clock += 6 * 60_000;
  mode = 'ok';
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 4);
  assert.equal(fetcher.state().lastError, null);
  assert.equal(fetcher.state().isStale(clock + 36 * 3_600_000 + 1), true);

  // 7. 已中止信号不发起请求且不污染 lastError
  const aborted = new AbortController();
  aborted.abort();
  await fetcher.refresh(aborted.signal, { force: true });
  assert.equal(calls, 4);
  assert.equal(fetcher.state().lastError, null);
});

test('createKoruHoldingsFetcher force 模式突破 1ms 冷却边界并保留单飞去重，默认调用仍受冷却保护', async () => {
  let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
  let calls = 0;
  let holdSecond = false;
  let secondStarted = false;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });

  const fetcher = createKoruHoldingsFetcher({
    now: () => clock,
    successCooldownMs: 30 * 60_000,
    failureCooldownMs: 5 * 60_000,
    fetchImpl: async () => {
      calls++;
      if (holdSecond && calls === 2) {
        secondStarted = true;
        await secondGate;
      }
      return new Response(SAMPLE_CSV, { status: 200 });
    },
  });

  const ac = new AbortController();
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 1);

  // 距冷却期满差 1ms：默认 refresh 必须受冷却保护跳过
  clock += 30 * 60_000 - 1;
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 1);

  // 同一 1ms 冷却边界内，调度侧 force: true 必须触发拉取，且并发调用仍单飞合并
  holdSecond = true;
  const pForce1 = fetcher.refresh(ac.signal, { force: true });
  const pForce2 = fetcher.refresh(ac.signal, { force: true });
  const pNormal = fetcher.refresh(ac.signal);
  while (!secondStarted) await new Promise(r => setImmediate(r));
  releaseSecond();
  const [r1, r2, r3] = await Promise.all([pForce1, pForce2, pNormal]);
  assert.equal(calls, 2);
  assert.equal(r1?.sharesOutstanding, 119_148_482);
  assert.equal(r2?.sharesOutstanding, 119_148_482);
  assert.equal(r3?.sharesOutstanding, 119_148_482);

  // 强刷完成后，默认非 force 调用仍受新一轮 30m 冷却保护
  clock += 10 * 60_000;
  await fetcher.refresh(ac.signal);
  assert.equal(calls, 2);
});

test('evaluateKoruMonitorAlerts 覆盖 5 类提醒、去重冷却、稀释防回退、平安夜调仓与切价后静默', () => {
  const sentMap = new Map<string, number>();
  const alerts: { category: string; text: string }[] = [];
  const evalWith = (view: ReturnType<typeof computeKoruMonitorView>, nowMs: number, enabled = true, mode: 'monitor' | 'shadow' | 'live' = 'monitor') =>
    evaluateKoruMonitorAlerts({
      view,
      alertOpportunityEnabled: enabled,
      settingsMode: mode,
      nowMs,
      wasAlertSentRecently: (key, cd, t) => {
        const prev = sentMap.get(key);
        return prev !== undefined && t - prev < cd;
      },
      markAlertSent: (key, t) => sentMap.set(key, t),
      notify: (category, text) => alerts.push({ category, text }),
    });

  // 1. 2026-12-16 样本（稀释 7.05% < 10%）：贴水 -68.5 bp（在 -50 到 -250 之间）→ 仅触发贴水起跑建仓，不误报稀释
  const t1 = Date.UTC(2026, 11, 16, 18, 0, 0);
  const snapBase = parseKoruHoldingsCsv(SAMPLE_CSV, t1 - 60_000);
  const vEntry = computeKoruMonitorView({
    holdings: snapBase, holdingsStale: false, lastAttemptAt: t1, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.80, indexPrice: 5.84, fundingRate: 0.00003, receivedAt: t1 - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, fundingRate: 0, receivedAt: t1 - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t1,
  });
  const e1 = evalWith(vEntry, t1);
  assert.equal(e1.length, 1);
  assert.equal(e1[0]?.key, 'koru:entry-frontrun:2026-12-29');
  assert.equal(e1[0]?.category, 'exdiv-arb-progress');
  // 4h 冷却内不重复发
  assert.equal(evalWith(vEntry, t1 + 3_600_000).length, 0);

  // 总开关关闭时全局静默
  const t2 = t1 + 5 * 3_600_000;
  assert.equal(evalWith(vEntry, t2, false).length, 0);

  // 2. 贴水吃满止盈（贴水兑现 >= 85%）
  // conservativeYieldBp ≈ 594.65 bp → 贴水 5.2% (520 bp) → realized ≈ 87.4% >= 85%
  const vTp = computeKoruMonitorView({
    holdings: snapBase, holdingsStale: false, lastAttemptAt: t2, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.535, indexPrice: 5.84, fundingRate: 0, receivedAt: t2 - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, fundingRate: 0, receivedAt: t2 - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t2,
  });
  assert.ok((vTp.market.discountRealizedPct ?? 0) >= KORU_ALERT_THRESHOLDS.takeProfitRealizedPct);
  const eTp = evalWith(vTp, t2);
  assert.equal(eTp.length, 1);
  assert.equal(eTp[0]?.key, 'koru:take-profit:2026-12-29');

  // 3. 合成资金费飙升（单期 15 bp 但 4h 调频 → 日化 90 bp >= 75 bp；即便 holdingsStale=true 也必须告警！）
  const t3 = t2 + 1_000;
  const vFund = computeKoruMonitorView({
    holdings: snapBase, holdingsStale: true, lastAttemptAt: t3, lastError: 'timeout',
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.84, indexPrice: 5.84, fundingRate: -0.0015, fundingIntervalHours: 4, receivedAt: t3 - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, fundingRate: 0, fundingIntervalHours: 8, receivedAt: t3 - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t3,
  });
  const eFund = evalWith(vFund, t3);
  assert.equal(eFund.length, 1);
  assert.equal(eFund[0]?.category, 'exdiv-arb-fault');
  assert.equal(eFund[0]?.key, 'koru:funding-spike:2026-12-29');

  // 4. 份额显著稀释阶梯与防回退：直接跳到 +22% → 仅发 1 条 tier:20，同时封存 tier:10 和 tier:15
  const t4 = t3 + 1_000;
  const snap22: KoruHoldingsSnapshot = { ...snapBase, sharesOutstanding: Math.round(KORU_BASELINE_SHARES * 1.22), fetchedAt: t4 };
  const vDil22 = computeKoruMonitorView({
    holdings: snap22, holdingsStale: false, lastAttemptAt: t4, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.84, indexPrice: 5.84, receivedAt: t4 - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, receivedAt: t4 - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t4,
  });
  const eDil22 = evalWith(vDil22, t4);
  assert.equal(eDil22.length, 1);
  assert.equal(eDil22[0]?.key, 'koru:dilution:2026-12-29:tier:20');

  // 份额回落到 +12%：不能反向误报 10% 档
  const t4b = t4 + 86_400_000;
  const snap12: KoruHoldingsSnapshot = { ...snapBase, sharesOutstanding: Math.round(KORU_BASELINE_SHARES * 1.12), fetchedAt: t4b };
  const vDil12 = computeKoruMonitorView({
    holdings: snap12, holdingsStale: false, lastAttemptAt: t4b, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.84, indexPrice: 5.84, receivedAt: t4b - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, receivedAt: t4b - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t4b,
  });
  assert.equal(evalWith(vDil12, t4b).length, 0);

  // 再升至 +32%：正常触发 tier:30
  const t4c = t4b + 86_400_000;
  const snap32: KoruHoldingsSnapshot = { ...snapBase, sharesOutstanding: Math.round(KORU_BASELINE_SHARES * 1.32), fetchedAt: t4c };
  const vDil32 = computeKoruMonitorView({
    holdings: snap32, holdingsStale: false, lastAttemptAt: t4c, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.84, indexPrice: 5.84, receivedAt: t4c - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.80, indexPrice: 120.78, receivedAt: t4c - 1_000 }),
    positions: [], maxQuoteAgeMs: 25_000, nowMs: t4c,
  });
  const eDil32 = evalWith(vDil32, t4c);
  assert.equal(eDil32.length, 1);
  assert.equal(eDil32[0]?.key, 'koru:dilution:2026-12-29:tier:30');

  // 5. 平安夜提前收盘窗口（2026-12-24 12:30 ET = 17:30 UTC，距 13:00 ET 收盘 30m）EWY 调仓提醒
  const tEve = Date.UTC(2026, 11, 24, 17, 30, 0);
  const shadowPos = makeKoruPosition({ id: 'sh-1', mode: 'shadow', leg1Qty: '1000', leg2Qty: '145' });
  const vRebShadow = computeKoruMonitorView({
    holdings: snapBase, holdingsStale: false, lastAttemptAt: tEve, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 6.00, indexPrice: 6.00, receivedAt: tEve - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.00, indexPrice: 120.00, receivedAt: tEve - 1_000 }),
    positions: [shadowPos], maxQuoteAgeMs: 25_000, nowMs: tEve,
  });
  // monitor 模式下 shadow 仓不推调仓提醒
  assert.equal(evalWith(vRebShadow, tEve, true, 'monitor').length, 0);
  // shadow 模式下 shadow 仓推调仓提醒，且包含平安夜提前收盘提示
  const eReb = evalWith(vRebShadow, tEve, true, 'shadow');
  assert.equal(eReb.length, 1);
  assert.equal(eReb[0]?.key, 'koru:rebalance:2026-12-24');
  assert.match(eReb[0]!.text, /提前 13:00 ET 收盘/);
  assert.match(eReb[0]!.text, /Shadow 模拟盘/);
  assert.match(eReb[0]!.text, /加多 EWYUSDT \$600\.00/);

  // 6. 除息切价（2026-12-29 01:00 UTC）后全部静默
  const afterCutoff = computeNyCutoffUtcMs('2026-12-29');
  const vAfter = computeKoruMonitorView({
    holdings: snapBase, holdingsStale: false, lastAttemptAt: afterCutoff, lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.00, indexPrice: 6.00, fundingRate: -0.01, receivedAt: afterCutoff - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.00, indexPrice: 120.00, receivedAt: afterCutoff - 1_000 }),
    positions: [makeKoruPosition({ mode: 'live', leg1Qty: '1000', leg2Qty: '100' })],
    maxQuoteAgeMs: 25_000, nowMs: afterCutoff,
  });
  assert.equal(evalWith(vAfter, afterCutoff, true, 'live').length, 0);
});

test('MarketFeed 读取 Binance indexPrice 并支持 extraBinanceSymbols 独立缓存与单合约故障隔离', async () => {
  const nowMs = Date.UTC(2026, 11, 16, 18, 0, 0);
  const feed = createExDivMarketFeed({
    now: () => nowMs,
    fetchImpl: async url => {
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return json({
          symbols: ['KORUUSDT', 'EWYUSDT'].map(symbol => ({
            symbol,
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1' },
              { filterType: 'PRICE_FILTER', tickSize: '0.001' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          })),
        });
      }
      if (url.includes('/fapi/v1/fundingInfo')) return json([{ symbol: 'KORUUSDT', fundingIntervalHours: 4 }]);
      if (url.includes('symbol=BADUSDT')) return new Response('err', { status: 500 });
      const sym = new URL(url).searchParams.get('symbol') ?? '';
      if (url.includes('/fapi/v1/depth')) {
        const px = sym === 'KORUUSDT' ? 5.80 : 120.80;
        return json({ bids: [[String(px - 0.01), '500']], asks: [[String(px + 0.01), '500']] });
      }
      if (url.includes('/fapi/v1/premiumIndex')) {
        const idx = sym === 'KORUUSDT' ? '5.84' : '120.78';
        return json({ symbol: sym, markPrice: idx, indexPrice: idx, lastFundingRate: '0.00003', nextFundingTime: nowMs + 3_600_000 });
      }
      return json({ quoteVolume: '42000000' });
    },
  });

  // 即便传入空事件列表，extraBinanceSymbols 也会独立拉取并缓存；BADUSDT 失败不影响 KORUUSDT/EWYUSDT
  await feed.refreshEvents([], new AbortController().signal, ['KORUUSDT', 'EWYUSDT', 'BADUSDT']);
  const koru = feed.getCachedBinanceQuote?.('KORUUSDT');
  const ewy = feed.getCachedBinanceQuote?.('EWYUSDT');
  assert.ok(koru);
  assert.ok(ewy);
  assert.equal(koru.indexPrice, 5.84);
  assert.equal(koru.fundingIntervalHours, 4);
  assert.equal(ewy.indexPrice, 120.78);
  assert.equal(feed.getCachedBinanceQuote?.('BADUSDT'), null);
});

test('调度器双循环并发隔离：慢 KORU.csv 拉取绝不阻塞主行情循环，且中止信号同步退出', async () => {
  let releaseKoru!: () => void;
  let koruStarted = false;
  let quoteCalls = 0;
  let koruAlertCalls = 0;
  const ctrl = new AbortController();

  const fakeEngine = {
    async refreshQuotes() {
      quoteCalls++;
      if (quoteCalls >= 2) ctrl.abort();
      return {} as ReturnType<ExDivEngine['stateView']>;
    },
    async refreshKoruHoldings(signal: AbortSignal) {
      koruStarted = true;
      await new Promise<void>(resolve => {
        releaseKoru = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async evaluateAutoRules() {},
    evaluateOpportunityAlerts() {},
    evaluateKoruAlerts() { koruAlertCalls++; },
    stateView: () => ({ koruMonitor: { lastError: null, holdings: null } }) as ReturnType<ExDivEngine['stateView']>,
  } as unknown as ExDivEngine;

  const scheduler = createExDivScheduler({
    engine: fakeEngine,
    intervalMs: 10,
    koruIntervalMs: 1_000,
  });

  const ctx = {
    stopped: () => ctrl.signal.aborted,
    pause: (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, Math.min(ms, 15));
      ctrl.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
  };

  await scheduler.run(ctx as Parameters<typeof scheduler.run>[0], ctrl.signal);
  assert.equal(koruStarted, true);
  assert.ok(quoteCalls >= 2, '主行情循环须在 KORU 挂起期间独立完成多轮');
  assert.ok(koruAlertCalls >= 1);
  releaseKoru?.();
});

test('调度器 koruLoop 失败退避按 koruFailureIntervalMs 触发并传 force，stop 后干净退出', async () => {
  const ctrl = new AbortController();
  let stopped = false;
  const stop = () => {
    stopped = true;
    ctrl.abort();
  };

  const snap = parseKoruHoldingsCsv(SAMPLE_CSV, Date.UTC(2026, 11, 16, 18, 0, 0));
  const koruCalls: Array<{ at: number; force: boolean | undefined }> = [];
  let monState: { lastError: string | null; holdings: KoruHoldingsSnapshot | null } = {
    lastError: 'HTTP 503',
    holdings: snap,
  };

  const fakeEngine = {
    async refreshQuotes() {
      return {} as ReturnType<ExDivEngine['stateView']>;
    },
    async refreshKoruHoldings(_signal: AbortSignal, opts?: { force?: boolean }) {
      koruCalls.push({ at: Date.now(), force: opts?.force });
      if (koruCalls.length === 1) {
        // 第 1 轮：保留旧快照但 lastError !== null → 触发失败退避
        monState = { lastError: 'HTTP 503', holdings: snap };
      } else if (koruCalls.length === 2) {
        // 第 2 轮：无快照 holdings === null → 仍触发失败退避
        monState = { lastError: null, holdings: null };
      } else {
        // 第 3 轮触发后停止调度
        stop();
      }
    },
    async evaluateAutoRules() {},
    evaluateOpportunityAlerts() {},
    evaluateKoruAlerts() {},
    stateView: () => ({ koruMonitor: monState }) as ReturnType<ExDivEngine['stateView']>,
  } as unknown as ExDivEngine;

  const scheduler = createExDivScheduler({
    engine: fakeEngine,
    intervalMs: 5_000,
    koruIntervalMs: 5_000,
    koruFailureIntervalMs: 25,
  });

  const ctx = {
    stopped: () => stopped || ctrl.signal.aborted,
    pause: (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      ctrl.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
  };

  const startedAt = Date.now();
  await scheduler.run(ctx as Parameters<typeof scheduler.run>[0], ctrl.signal);
  const totalElapsedMs = Date.now() - startedAt;

  assert.equal(koruCalls.length, 3);
  assert.deepEqual(koruCalls.map(c => c.force), [true, true, true]);
  assert.ok(totalElapsedMs < 1_500, `失败退避应按 ~25ms 而非 5000ms 触发，实际耗时 ${totalElapsedMs}ms`);

  // stop() 后等待超过退避周期，绝不再产生额外调用
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(koruCalls.length, 3);
});

test('内置种子事件包含 KORU 观察事件且 leg1.dividendUsd 严格为 0、豁免状态为 verified', () => {
  const seeds = buildSeedEvents(Date.UTC(2026, 11, 16, 0, 0, 0));
  const koru = seeds.find(s => s.id === KORU_EVENT_ID);
  assert.ok(koru);
  assert.equal(koru.path, 'A');
  assert.equal(koru.exDate, '2026-12-29');
  assert.equal(koru.leg1.symbol, 'KORUUSDT');
  assert.equal(koru.leg1.dividendUsd, 0);
  assert.equal(koru.leg2.symbol, 'EWYUSDT');
  assert.equal(koru.leg2.openSide, 'long');
  assert.equal(koru.leg2.notionalRatio, 3);
  assert.equal(koru.exemptionStatus, 'verified');
});

test('computeKoruMonitorView 传入 rebalanceConfig 覆写收盘窗口与死区阈值', () => {
  // 2026-12-16 15:10 ET = 20:10 UTC（距 16:00 ET 收盘 50 分钟：默认 45m..2m 窗外，自定义 55m..10m 窗内）
  const nowMs = Date.UTC(2026, 11, 16, 20, 10, 0);
  const pos: ExDivPosition = {
    id: 'exp-koru-cfg-1',
    eventId: KORU_EVENT_ID,
    eventName: 'KORU 3x 多韩国 / EWY 对冲',
    path: 'A',
    mode: 'live',
    status: 'open',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '1000',
    leg1EntryPrice: 5.8,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '147.5', // 147.5 * 120 = 17,700 vs target 1000 * 6 * 3 = 18,000 → delta = +$300, drift = +1.67%
    leg2EntryPrice: 120,
    leg2ClosePrice: null,
    notionalLeg1Usd: 6000,
    estimatedPnlUsd: 0,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: nowMs - 3_600_000,
    closedAt: null,
    updatedAt: nowMs - 3_600_000,
  };
  const common = {
    holdings: null,
    holdingsStale: true,
    lastAttemptAt: null,
    lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.9, indexPrice: 6.0, receivedAt: nowMs - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.0, indexPrice: 120.0, receivedAt: nowMs - 1_000 }),
    positions: [pos],
    maxQuoteAgeMs: 25_000,
    nowMs,
  };

  // 默认阈值（窗口 45..2m，minDriftPct=2%，forceDeltaUsd=500）：距收盘 50m 在窗外，且死区内 hold
  const defView = computeKoruMonitorView(common);
  assert.equal(defView.rebalance.inCloseWindow, false);
  assert.equal(defView.rebalance.action, 'hold');

  // 自定义配置（窗口 55..10m，minDriftPct=1%，minDeltaUsd=50，forceDeltaUsd=500）：窗内且触发 add_long_ewy
  const customCfg: KoruRebalanceConfig = {
    enabled: true,
    windowStartBeforeCloseMin: 55,
    windowEndBeforeCloseMin: 10,
    minDriftPct: 1,
    minDeltaUsd: 50,
    forceDeltaUsd: 500,
    maxOrderNotionalUsd: 2_000,
    maxSlicesPerRound: 5,
    maxEwyNotionalUsd: 0,
    maxEwyMultiplierOfBase: 1.5,
    minAvailableMarginUsd: 1_000,
    pauseAddAboveDiscountRealizedPct: 85,
    pauseAddAboveDailyFundingBp: 75,
    positionMismatchTolerancePct: 2,
    revision: 1,
    updatedAt: nowMs,
  };
  const customView = computeKoruMonitorView({ ...common, rebalanceConfig: customCfg });
  assert.equal(customView.rebalance.inCloseWindow, true);
  assert.equal(customView.rebalance.action, 'add_long_ewy');

  // 默认自动调仓窗口（30..5m）覆写观察常量（45..2m）：距收盘 40m 时默认常量为 true，传入 30..5m 配置为 false
  const at40Min = Date.UTC(2026, 11, 16, 20, 20, 0);
  const at40Common = {
    ...common,
    nowMs: at40Min,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 5.9, indexPrice: 6.0, receivedAt: at40Min - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.0, indexPrice: 120.0, receivedAt: at40Min - 1_000 }),
  };
  assert.equal(computeKoruMonitorView(at40Common).rebalance.inCloseWindow, true);
  assert.equal(
    computeKoruMonitorView({ ...at40Common, rebalanceConfig: { ...customCfg, windowStartBeforeCloseMin: 30, windowEndBeforeCloseMin: 5 } }).rebalance.inCloseWindow,
    false,
  );

  // 提高 minDeltaUsd 至 400（高于 delta $300）：即使 drift 1.67% > 1% 也保持 hold
  const highMinView = computeKoruMonitorView({ ...common, rebalanceConfig: { ...customCfg, minDeltaUsd: 400 } });
  assert.equal(highMinView.rebalance.action, 'hold');

  // 触发 forceDeltaUsd 突破 minDriftPct（minDriftPct=10%, forceDeltaUsd=250 < $300）
  const forceView = computeKoruMonitorView({ ...common, rebalanceConfig: { ...customCfg, minDriftPct: 10, forceDeltaUsd: 250 } });
  assert.equal(forceView.rebalance.action, 'add_long_ewy');
});

test('#240: 双真实 SQLite（exdiv-arb.sqlite + notify.sqlite）可靠告警交接覆盖入队失败、跨重启补发、冷却落盘失败幂等与停用/结束策略', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-240-'));
  const notifyFile = join(dataDir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 16, 18, 0, 0);
  const now = () => clock;

  const makeCsvForDilutionPct = (pct: number) => {
    const shares = Math.round(KORU_BASELINE_SHARES * (1 + pct / 100));
    return [
      'Account,KORU',
      `Shares Outstanding,${shares}`,
      'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
      '12/16/2026,KORU,EWY,"ISHARES MSCI SOUTH KOREA ETF","3,122,750",120.80,"$377,228,200.00",464286772,55.12%',
    ].join('\n');
  };

  let currentDilutionPct = 22; // 跨越 10/15/20 档
  const fakeHl: HlXyzClient = {
    async info() { return {}; },
    async placeIocOrder() { return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'unused' }; },
    async reconcileOrder() { return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'unused' }; },
    async cancelByCloid() { return false; },
    async readClearinghouse() { return { accountValueUsd: 0, withdrawableUsd: 0, positions: [] }; },
  };
  const makeFeed = (): ExDivMarketFeed => ({
    getCachedQuote: () => null,
    getCachedBinanceQuote: sym => makeQuote({ symbol: sym, mid: sym === 'KORUUSDT' ? 5.84 : 120.80, indexPrice: sym === 'KORUUSDT' ? 5.84 : 120.80, receivedAt: clock - 1_000 }),
    fetchEventQuote: async ev => ({ eventId: ev.id, leg1: null, leg2: null, fetchedAt: clock, stale: true, error: null }),
    refreshEvents: async () => new Map(),
    resolveHlXyzAsset: async () => ({ assetId: 110_001, szDecimals: 2 }),
    resolveBinanceRule: async () => ({ stepSize: '0.1', tickSize: '0.001', minQty: '0.1', minNotional: 5 }),
  });

  const openPair = (opts: { feishu?: { webhook: string; secret: string } | null; alertEnabled?: (cat: string) => boolean } = {}) => {
    const store = openExDivStore(dataDir, now);
    const notifier = createNotifier({
      file: notifyFile,
      events: () => [],
      latestSeq: () => 0,
      job: () => null,
      feishu: opts.feishu === undefined ? { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/offline-240', secret: 'offline-240-secret' } : opts.feishu,
      ...(opts.alertEnabled ? { alertEnabled: opts.alertEnabled } : {}),
      now,
      log: () => {},
    });
    const accounts = createExDivAccounts({ dataDir, hlClient: fakeHl });
    const engine = createExDivEngine({
      store,
      feed: makeFeed(),
      accounts,
      hlClient: fakeHl,
      now,
      fetchImpl: async () => new Response(makeCsvForDilutionPct(currentDilutionPct), { status: 200 }),
      notify: (cat, text) => notifier.notify(text, cat),
      notifyOnce: (key, cat, text) => notifier.notifyOnce(key, text, cat),
      log: () => {},
    });
    return {
      store,
      notifier,
      engine,
      close() {
        try { store.close(); } catch { /* closed */ }
        try { notifier.close(); } catch { /* closed */ }
      },
    };
  };

  const inspectNotifyDb = () => {
    const db = new DatabaseSync(notifyFile);
    try {
      const rows = db.prepare('SELECT id, text FROM outbox ORDER BY id ASC').all() as { id: number; text: string }[];
      const onceCount = (db.prepare('SELECT COUNT(*) AS n FROM once').get() as { n: number }).n;
      return { rows, onceCount };
    } finally {
      db.close();
    }
  };
  const execNotifySql = (sql: string) => {
    const db = new DatabaseSync(notifyFile);
    try { db.exec(sql); } finally { db.close(); }
  };

  let pair = openPair();
  t.after(() => {
    pair.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 写入 22% 稀释快照到缓存并重开引擎，确保 koruFetcher 装载最新快照
  const seedHoldings = (pct: number) => {
    const snap = parseKoruHoldingsCsv(makeCsvForDilutionPct(pct), clock);
    pair.store.setMeta('koru_holdings_cache', JSON.stringify(snap));
  };
  seedHoldings(22);
  pair.close();
  pair = openPair();

  // 1. 注入 outbox INSERT 失败：不得持久化 alert_dedup 冷却，保留 pending_alert_handoffs，不漏报
  execNotifySql(`CREATE TRIGGER fail_outbox_240 BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'injected_outbox_fail'); END;`);
  pair.engine.evaluateKoruAlerts();
  assert.equal(inspectNotifyDb().rows.length, 0);
  assert.equal(inspectNotifyDb().onceCount, 0, 'notifyOnce 事务必须回滚 once 与 outbox');
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:20', 30 * 86_400_000, clock), false);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:15', 30 * 86_400_000, clock), false);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:10', 30 * 86_400_000, clock), false);
  assert.equal(pair.store.listPendingAlertHandoffs().length, 1);

  // 连续再次失败也不得膨胀 pending 列表
  clock += 5_000;
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 1);
  assert.equal(inspectNotifyDb().rows.length, 0);

  // 2. 跨进程重启后解除 outbox 故障：恢复补发且严格入队 1 条，并封存 10/15/20 档冷却
  pair.close();
  execNotifySql('DROP TRIGGER fail_outbox_240;');
  clock += 10_000;
  pair = openPair();
  pair.engine.evaluateKoruAlerts();
  const afterRecover = inspectNotifyDb();
  assert.equal(afterRecover.rows.length, 1);
  assert.match(afterRecover.rows[0]!.text, /稀释预警 ≥20%/);
  assert.equal(pair.store.listPendingAlertHandoffs().length, 0);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:20', 30 * 86_400_000, clock), true);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:15', 30 * 86_400_000, clock), true);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:10', 30 * 86_400_000, clock), true);

  // 回落至 15% 不得误报
  clock += 60_000;
  seedHoldings(16);
  pair.close();
  pair = openPair();
  pair.engine.evaluateKoruAlerts();
  assert.equal(inspectNotifyDb().rows.length, 1);

  // 3. outbox 入队成功但 alert_dedup 落盘失败（模拟两阶段间崩溃）：重启恢复重放同一 deliveryKey，outbox 严格只新增 1 条（总计 2 条）
  clock += 60_000;
  currentDilutionPct = 32; // 触发 tier:30
  seedHoldings(32);
  pair.close();
  pair = openPair();
  pair.store.db.exec(`CREATE TRIGGER fail_dedup_240 BEFORE INSERT ON alert_dedup BEGIN SELECT RAISE(ABORT, 'injected_dedup_fail'); END;`);
  pair.engine.evaluateKoruAlerts();
  assert.equal(inspectNotifyDb().rows.length, 2, 'outbox 必须已收到 tier:30');
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:30', 30 * 86_400_000, clock), false);
  assert.equal(pair.store.listPendingAlertHandoffs().length, 1, '冷却未落盘时必须保留原 deliveryKey 待确认');

  // 模拟进程重启并移除 alert_dedup 故障：重放同一 deliveryKey，notify.sqlite once 表幂等去重 → outbox 仍为 2 条，且补齐 tier:30 冷却
  pair.store.db.exec('DROP TRIGGER fail_dedup_240;');
  pair.close();
  clock += 10_000;
  pair = openPair();
  pair.engine.evaluateKoruAlerts();
  assert.equal(inspectNotifyDb().rows.length, 2, '崩溃重启重放同一 deliveryKey 严禁重复写入 outbox');
  assert.equal(pair.store.listPendingAlertHandoffs().length, 0);
  assert.equal(pair.store.wasAlertSentRecently('koru:dilution:2026-12-29:tier:30', 30 * 86_400_000, clock), true);

  // 4. 明确停用（alertOpportunityEnabled = false）丢弃待交接机会提醒且不写 outbox
  clock += 60_000;
  currentDilutionPct = 55; // 触发 tier:50
  seedHoldings(55);
  pair.close();
  pair = openPair();
  execNotifySql(`CREATE TRIGGER fail_outbox_240b BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'injected_outbox_fail'); END;`);
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 1);
  execNotifySql('DROP TRIGGER fail_outbox_240b;');
  pair.engine.saveSettings(
    { expectedRevision: pair.store.getSettings().revision, settings: { alertOpportunityEnabled: false } },
    'disable-alerts-240', 's1',
  );
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 0, '停用机会提醒后必须清理待交接，不再补发');
  assert.equal(inspectNotifyDb().rows.length, 2);

  // 5. 活动结束（now >= cutoffUtcMs）丢弃待交接提醒且不写 outbox
  pair.engine.saveSettings(
    { expectedRevision: pair.store.getSettings().revision, settings: { alertOpportunityEnabled: true } },
    'reenable-alerts-240', 's1',
  );
  execNotifySql(`CREATE TRIGGER fail_outbox_240c BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'injected_outbox_fail'); END;`);
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 1);
  execNotifySql('DROP TRIGGER fail_outbox_240c;');
  clock = computeNyCutoffUtcMs('2026-12-29') + 1_000;
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 0, '活动结束后必须丢弃过期提醒');
  assert.equal(inspectNotifyDb().rows.length, 2);

  // 6. 飞书分类开关关闭与无机器人（feishu: null）场景：按策略静默并收口，不死循环、不多写 outbox
  clock = Date.UTC(2026, 11, 17, 18, 0, 0);
  seedHoldings(55);
  pair.close();
  pair = openPair({ alertEnabled: () => false });
  pair.engine.evaluateKoruAlerts();
  assert.equal(pair.store.listPendingAlertHandoffs().length, 0);
  assert.equal(inspectNotifyDb().rows.length, 2);

  // 无机器人（feishu: null）：触发一条新告警（如 funding-spike），不死循环且 outbox 零新增
  pair.close();
  const noBotDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-240-nobot-'));
  t.after(() => rmSync(noBotDir, { recursive: true, force: true }));
  const noBotNotify = join(noBotDir, 'notify.sqlite');
  const noBotStore = openExDivStore(noBotDir, now);
  const noBotNotifier = createNotifier({
    file: noBotNotify,
    events: () => [],
    latestSeq: () => 0,
    job: () => null,
    feishu: null,
    now,
    log: () => {},
  });
  noBotStore.setMeta('koru_holdings_cache', JSON.stringify(parseKoruHoldingsCsv(makeCsvForDilutionPct(22), clock)));
  const noBotEngine = createExDivEngine({
    store: noBotStore,
    feed: makeFeed(),
    accounts: createExDivAccounts({ dataDir: noBotDir, hlClient: fakeHl }),
    hlClient: fakeHl,
    now,
    notify: (cat, text) => noBotNotifier.notify(text, cat),
    notifyOnce: (key, cat, text) => noBotNotifier.notifyOnce(key, text, cat),
    log: () => {},
  });
  noBotEngine.evaluateKoruAlerts();
  assert.equal(noBotStore.listPendingAlertHandoffs().length, 0);
  assert.equal(noBotStore.wasAlertSentRecently('koru:dilution:2026-12-29:tier:20', 30 * 86_400_000, clock), true);
  noBotStore.close();
  noBotNotifier.close();
  const noBotDb = new DatabaseSync(noBotNotify);
  try {
    const count = (noBotDb.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;
    assert.equal(count, 0, '无机器人时不得写入 outbox');
  } finally {
    noBotDb.close();
  }
});

test('#87 P3: koru:rebalance 调仓建议告警 expiresAt 收窄至 min(cutoffUtcMs, closeUtcMs)', () => {
  const closeWinMs = Date.UTC(2026, 11, 16, 20, 40, 0); // 15:40 ET，收盘 21:00 UTC
  const view = computeKoruMonitorView({
    holdings: null,
    holdingsStale: true,
    lastAttemptAt: closeWinMs,
    lastError: null,
    koruQuote: makeQuote({ symbol: 'KORUUSDT', mid: 7.0, indexPrice: 7.0, fundingRate: 0, receivedAt: closeWinMs - 1_000 }),
    ewyQuote: makeQuote({ symbol: 'EWYUSDT', mid: 120.0, indexPrice: 120.0, fundingRate: 0, receivedAt: closeWinMs - 1_000 }),
    positions: [makeKoruPosition({ mode: 'live', leg1Qty: '1000', leg2Qty: '150' })],
    maxQuoteAgeMs: 25_000,
    nowMs: closeWinMs,
  });
  const candidates: Array<{ key: string; expiresAt: number }> = [];
  evaluateKoruMonitorAlerts({
    view,
    alertOpportunityEnabled: true,
    settingsMode: 'live',
    nowMs: closeWinMs,
    wasAlertSentRecently: () => false,
    markAlertSent: () => {},
    notify: () => {},
    emitAlert: alert => {
      candidates.push({ key: alert.key, expiresAt: alert.expiresAt });
      return true;
    },
  });
  const reb = candidates.find(c => c.key === 'koru:rebalance:2026-12-16');
  assert.ok(reb, '收盘窗口内应生成 koru:rebalance:2026-12-16 告警');
  assert.equal(reb.expiresAt, Date.UTC(2026, 11, 16, 21, 0, 0));
  assert.ok(reb.expiresAt < view.cutoffUtcMs);
});
