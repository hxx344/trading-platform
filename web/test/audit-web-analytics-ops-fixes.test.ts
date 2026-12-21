// Shard 8 (web-analytics-ops) defect regression tests covering pure view-model, refresh-loop, staleness,
// chart domain/sorting, zero-denominator, L089/unmount & security validation fixes across owned modules.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { Asset, FxStatus } from '../../src/asset/types.ts';
import type { TokenRegimeDetailView } from '../../src/token-regime/types.ts';
import {
  formatDrawdownRecoveryTag,
  formatInt,
  formatQty,
  formatSignedQty,
  formatSignedUsd,
  formatUsd,
  shortDayLabel,
} from '../src/analytics/analytics-model.ts';
import {
  badge,
  dayTick,
  EVM_STALE_MS,
  evmWalletSyncState,
  fullStamp,
  fxView,
  isTimestampStale,
  money,
  staleRow,
  stamp,
  statusTone,
  stepAssetTrendTime,
  zhMoney,
} from '../src/asset/asset-format.ts';
import { startRefreshLoop } from '../src/asset/asset-refresh-loop.ts';
import { amount as fmtPositionAmount, beijingTime } from '../src/asset/positions-format.ts';
import { buildCapYtPlotData } from '../src/cap-yt/cap-yt-form.ts';
import { formatChinaDateTime, formatUsd as formatDailyUsd } from '../src/daily-report/daily-report-form.ts';
import { parseFundingArbNumberFilter } from '../src/funding-arb/funding-arb-form.ts';
import {
  annualizedProfitRate,
  capitalRequiredShareText,
  newAccount,
  settingsForm,
} from '../src/fundingbook/fundingbook-form.ts';
import { DEFAULT_SETTINGS } from '../../src/fundingbook/model.ts';
import { goldOilPoints, goldOilStatistics, type GoldOilHistory } from '../src/monitor/monitor-goldoil.ts';
import { money as optMoney, quantityText as optQtyText, signedMoney as optSignedMoney, utcDate, utcMinute, utcTime } from '../src/options/options-form.ts';
import { ivUtcTime } from '../src/options/options-iv-form.ts';
import { pickWorstDefiPosition, type OverviewDefiHealthItem } from '../src/overview/overview-model.ts';
import { askHelper, type HelperAnswer } from '../src/settings/import-request.ts';
import { normalizeTotpConfirmCode } from '../src/settings/security-audit-form.ts';
import { buildTokenRegimeOverlayData } from '../src/token-regime/token-regime-form.ts';
import {
  buildVarFundingPlotSeries,
  estimateVarScreenerServerNow,
  isVarScreenerRestStale,
} from '../src/var-screener/var-screener.ts';

class FakePageTarget extends EventTarget {
  hidden = false;
}

test('L049 startRefreshLoop: deducts elapsed async sync duration, coalesces overlaps, resets on focus, and halts on stop', async () => {
  const page = new FakePageTarget();
  const view = new EventTarget();
  let active = true;
  let nowMs = 1_000;
  const activityLog: boolean[] = [];
  let refreshCount = 0;
  const resolvers: Array<() => void> = [];

  const loop = startRefreshLoop({
    page,
    view,
    enabled: () => active,
    onActivity: state => { activityLog.push(state); },
    intervalMs: 120,
    minDelayMs: 25,
    now: () => nowMs,
    refresh: () => {
      refreshCount += 1;
      return new Promise<void>(resolve => {
        resolvers.push(resolve);
      });
    },
  });

  // Initial synchronize triggers 1st refresh immediately.
  assert.equal(refreshCount, 1);
  assert.equal(activityLog.at(-1), true);

  // Triggering focus while refresh #1 is still in flight must coalesce (no overlapping call).
  view.dispatchEvent(new Event('focus'));
  assert.equal(refreshCount, 1);

  // Simulate slow sync taking 150ms (> intervalMs = 120ms): finishes and schedules prompt minDelayMs beat (25ms).
  nowMs += 150;
  resolvers.shift()?.();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(refreshCount, 1);

  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(refreshCount, 2, 'slow sync exceeding intervalMs must not skip an entire beat');

  // Hide and re-show tab while refresh #2 is still in flight -> pendingReconnect must fire after #2 settles.
  page.hidden = true;
  active = false;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(activityLog.at(-1), false);

  page.hidden = false;
  active = true;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(refreshCount, 2, 'still coalesced while #2 is in flight');

  nowMs += 10;
  resolvers.shift()?.();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(refreshCount, 3, 'reconnect during in-flight refresh schedules immediate follow-up');

  // Stop while #3 is in flight: resolving #3 afterwards must never schedule a 4th refresh.
  loop.stop();
  assert.equal(activityLog.at(-1), false);
  resolvers.shift()?.();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(refreshCount, 3);
});

test('asset-format & positions-format: fail-closed on NaN/empty timestamps, detect stale EVM wallets, and match Asia/Shanghai ICU', () => {
  const now = Date.parse('2026-06-15T12:00:00.000Z');
  const baseAsset: Asset = {
    id: 'a1',
    project: 'Binance',
    kind: '合约',
    cell: 'B2',
    mode: 'binance',
    quantity: null,
    price: null,
    value: 10_000,
    status: '已同步',
    updatedAt: '',
    details: [],
  };

  // Failure path: empty or corrupt updatedAt must fail closed to expired label, never green live.
  const emptyBadge = badge(baseAsset, now);
  assert.equal(emptyBadge, '数据已过期 · 保留旧值');
  assert.equal(statusTone(baseAsset, emptyBadge), 'amber');
  assert.equal(staleRow(baseAsset, emptyBadge), true);

  const corruptMarket = badge({ ...baseAsset, mode: 'market', status: '实时行情', updatedAt: 'not-an-iso-date' }, now);
  assert.equal(corruptMarket, '行情已过期 · 保留旧值');

  // Failure path: corrupt FxStatus.fetchedAt must mark stale=true and avoid "Invalid Date".
  const badFx: FxStatus = {
    source: 'Coinbase',
    fetchedAt: 'invalid-date',
    rateDate: null,
    error: null,
  };
  const fx = fxView(badFx, now);
  assert.equal(fx.stale, true);
  assert.equal(fx.state, '待更新');
  assert.equal(fx.when, '获取时间 —');

  // EVM wallet per-card staleness check (45 min threshold).
  assert.equal(isTimestampStale(null, now, EVM_STALE_MS), true);
  assert.equal(
    evmWalletSyncState({ value: 1200, error: null, lastSync: new Date(now - 10 * 60_000).toISOString() }, true, now),
    '已同步',
  );
  assert.equal(
    evmWalletSyncState({ value: 1200, error: null, lastSync: new Date(now - 46 * 60_000).toISOString() }, true, now),
    '数据已过期 · 保留旧值',
  );
  assert.equal(
    evmWalletSyncState({ value: 1200, error: null, lastSync: 'corrupt' }, true, now),
    '数据已过期 · 保留旧值',
  );
  assert.equal(evmWalletSyncState({ value: null, error: null, lastSync: null }, false, now), '已断开 · 估值缺失');

  // Invalid date inputs never return "Invalid Date".
  assert.equal(stamp(''), '尚未同步');
  assert.equal(stamp('garbage-date'), '—');
  assert.equal(fullStamp('garbage-date'), '—');
  assert.equal(dayTick(Number.NaN), '—');
  assert.equal(beijingTime('garbage-date', '回退值', true), '回退值');

  // Exact Asia/Shanghai parity against ICU across year boundaries & leap days.
  const samples = [
    '2024-02-28T18:05:09.000Z', // Leap year -> 2024/02/29 02:05:09 UTC+8
    '2025-12-31T16:00:00.000Z', // New Year boundary -> 2026/01/01 00:00:00 UTC+8
    '2026-07-09T05:30:45.000Z',
  ];
  const refStamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const refFull = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const refBeijingShort = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const refBeijingFull = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  for (const iso of samples) {
    const d = new Date(iso);
    assert.equal(stamp(iso), refStamp.format(d));
    assert.equal(fullStamp(iso), refFull.format(d));
    assert.equal(beijingTime(iso, '—', false), refBeijingShort.format(d));
    assert.equal(beijingTime(iso, '—', true), refBeijingFull.format(d));
  }

  assert.equal(money(1234567.89, 2), '1,234,567.89');
  assert.equal(zhMoney(-12.345), '-12.35');
  assert.equal(fmtPositionAmount('-1234567.8900', true), '−1,234,567.89');
  assert.equal(fmtPositionAmount('0.000', true), '0');
  assert.equal(fmtPositionAmount('bad..1'), '—');
});

test('stepAssetTrendTime: prevents TypeError crash when stepping left/right from hatched gap or half-day bar padding', () => {
  const trend = [{ time: 1_000 }, { time: 3_000 }, { time: 6_000 }];
  // Left of first snapshot (DailyBars half-day padding): clamps to first snapshot instead of trend[-1].
  assert.equal(stepAssetTrendTime(trend, 500, 'ArrowLeft'), 1_000);
  assert.equal(stepAssetTrendTime(trend, 500, 'ArrowRight'), 1_000);
  // Right of last snapshot (DailyBars half-day padding): clamps to last snapshot instead of trend[trend.length].
  assert.equal(stepAssetTrendTime(trend, 6_500, 'ArrowRight'), 6_000);
  assert.equal(stepAssetTrendTime(trend, 6_500, 'ArrowLeft'), 6_000);
  // Inside hatched gap between 1_000 and 3_000.
  assert.equal(stepAssetTrendTime(trend, 2_000, 'ArrowLeft'), 1_000);
  assert.equal(stepAssetTrendTime(trend, 2_000, 'ArrowRight'), 3_000);
  // Exact snapshot returns null so SvgPlot handles native stepping.
  assert.equal(stepAssetTrendTime(trend, 3_000, 'ArrowLeft'), null);
  assert.equal(stepAssetTrendTime([], 1_000, 'ArrowLeft'), null);
  assert.equal(stepAssetTrendTime(trend, Number.NaN, 'ArrowRight'), null);
});

test('analytics-model: formatDrawdownRecoveryTag distinguishes 0% / null drawdown from unrecovered drawdown & matches US formatters', () => {
  assert.equal(formatDrawdownRecoveryTag({ maxDrawdownPct: 0, maxDrawdownRecoveredDate: null }), '无回撤');
  assert.equal(formatDrawdownRecoveryTag({ maxDrawdownPct: null, maxDrawdownRecoveredDate: null }), '—');
  assert.equal(formatDrawdownRecoveryTag({ maxDrawdownPct: -3.8, maxDrawdownRecoveredDate: null }), '尚未修复');
  assert.equal(formatDrawdownRecoveryTag({ maxDrawdownPct: -3.8, maxDrawdownRecoveredDate: '2026-08-19' }), '已修复 08-19');

  assert.equal(formatUsd(123456.789), '$123,456.79');
  assert.equal(formatUsd(-12.345), '-$12.35');
  assert.equal(formatSignedUsd(42.5), '+$42.50');
  assert.equal(formatSignedUsd(0), '$0.00');
  assert.equal(formatInt(-9876543.9), '-9,876,543');
  assert.equal(formatQty(-0.00001, 2), '0.00');
  assert.equal(formatSignedQty(-1250.5, 1), '-1,250.5');
  assert.equal(shortDayLabel(Date.UTC(2026, 0, 5, 1, 0, 0)), '01/05');
  assert.equal(shortDayLabel(Number.NaN), '—');
});

test('var-screener: estimateVarScreenerServerNow & isVarScreenerRestStale advance clock on stalled feed; buildVarFundingPlotSeries sorts & filters NaN', () => {
  const t0 = 1_780_000_000_000;
  // Upstream REST stalled at t0 while local HTTP just responded at t0 + 20 min: serverNow must advance to t0 + 20m.
  const localNow = t0 + 20 * 60_000;
  assert.equal(estimateVarScreenerServerNow(t0, localNow, localNow), localNow);
  assert.equal(
    isVarScreenerRestStale({ rest: { at: t0, error: null, staleAfterMs: 90_000, stale: false } }, localNow, localNow),
    true,
  );
  assert.equal(
    isVarScreenerRestStale({ rest: { at: t0, error: null, staleAfterMs: 90_000, stale: false } }, t0 + 3_000, t0 + 10_000),
    false,
  );

  // Descending points with a 45-min gap and NaN values must sort ascending, insert gap break, and keep yDomain finite.
  const plot = buildVarFundingPlotSeries([
    { at: t0 + 45 * 60_000, varAnn: 0.12, extAnn: Number.NaN, diffAnn: 0.15, varSpreadBaseBps: 2, varSpread1kBps: 5, varSpread100kBps: 12, extSpreadBps: 4, extTakerFeeBps: 5 },
    { at: t0, varAnn: -0.08, extAnn: 0.05, diffAnn: 0.13, varSpreadBaseBps: 2, varSpread1kBps: 5, varSpread100kBps: 12, extSpreadBps: 4, extTakerFeeBps: 5 },
  ], -1);
  assert.ok(plot);
  assert.deepEqual(plot.xDomain, [t0, t0 + 45 * 60_000]);
  assert.equal(plot.hoverRows.length, 2);
  assert.equal(plot.rows.length, 3, 'gap break row inserted between sorted points');
  assert.equal(plot.hoverRows[1]!.extPct, null);
  assert.ok(Number.isFinite(plot.yDomain[0]) && Number.isFinite(plot.yDomain[1]));
});

test('token-regime: buildTokenRegimeOverlayData handles 60,000 points without stack overflow and attributes cex_outflow MM/treasury tags', () => {
  const t0 = 1_780_000_000_000;
  const count = 60_000;
  const series = new Array<TokenRegimeDetailView['series'][number]>(count);
  for (let i = 0; i < count; i++) {
    series[i] = {
      time: t0 + i * 60_000,
      price: 1.5 + (i % 100) * 0.001,
      oiCoinSameSet: 1_000_000 + (i % 500) * 100,
      oiByVenue: { binance: 600_000, okx: 400_000 },
      fundingRate8h: 0.0001,
      fundingByVenue: { binance: 0.0001, okx: 0.00012 },
      regime: i < 30_000 ? 'accumulation_squeeze' : 'controlled_markup',
    };
  }
  // Also inject one unrecognized legacy/future regime tag at the end to verify crash-safe band skipping.
  series[count - 1] = {
    ...series[count - 1]!,
    regime: 'unknown_future_phase' as TokenRegimeDetailView['series'][number]['regime'],
  };
  const detail = {
    generatedAt: t0 + count * 60_000,
    token: { id: 'cap', symbol: 'CAP' },
    range: '30d',
    interval: '1h',
    oiVenues: ['binance', 'okx'],
    series,
    regimeHistory: [],
    perpQuotes: [],
    perpVenueCoverage: [],
    onchain: {
      holders: [],
      transfers: [
        {
          chainId: 1,
          tokenId: 'cap',
          tokenAddress: '0x1',
          txHash: '0xoutflow_mm',
          logIndex: 0,
          blockNumber: 100,
          timestamp: t0 + 120_000,
          fromAddress: '0xcex',
          toAddress: '0xmm',
          amountTokens: 250_000,
          usdValue: 375_000,
          flowType: 'cex_outflow',
          fromTagType: 'cex_hot',
          fromLabel: 'Binance Hot',
          toTagType: 'market_maker',
          toLabel: 'Wintermute',
          exchangeName: 'Binance',
        },
        {
          chainId: 1,
          tokenId: 'cap',
          tokenAddress: '0x1',
          txHash: '0xoutflow_retail',
          logIndex: 1,
          blockNumber: 101,
          timestamp: t0 + 180_000,
          fromAddress: '0xcex',
          toAddress: '0xuser',
          amountTokens: 50_000,
          usdValue: 75_000,
          flowType: 'cex_outflow',
          fromTagType: 'cex_hot',
          fromLabel: 'Binance Hot',
          toTagType: null,
          toLabel: null,
          exchangeName: 'Binance',
        },
      ],
      internalRebalanceCount24h: 0,
      cexInflow1hUsd: 0,
      cexNetInflow24hUsd: -450_000,
      tags: [],
      cursors: [],
    },
    dex: null,
    valuation: {
      latest: null,
      unlocks: [],
      realUnlock7dTokens: 0,
      realUnlock30dTokens: 0,
      realUnlock7dPct: null,
      realUnlock30dPct: null,
      nominalUnlock7dTokens: 0,
      nominalUnlock30dTokens: 0,
    },
  } as unknown as TokenRegimeDetailView;

  const proj = buildTokenRegimeOverlayData(detail, 'per_venue');
  assert.ok(proj);
  assert.equal(proj.rows.length, count);
  assert.equal(proj.regimeBands.length, 2);
  assert.equal(proj.transferMarkers.length, 2);
  assert.equal(proj.transferMarkers[0]!.isMmOrTreasury, true, 'cex_outflow to market_maker must flag isMmOrTreasury');
  assert.equal(proj.transferMarkers[1]!.isMmOrTreasury, false);
});

test('funding-arb & fundingbook: out-of-range filter resets stale query, zero-capital avoids NaN/Infinity, empty venues throws cleanly', () => {
  assert.deepEqual(parseFundingArbNumberFilter('', -500, 1000, '最低净年化'), { value: null, error: null });
  assert.deepEqual(parseFundingArbNumberFilter(' 35.5 ', -500, 1000, '最低净年化'), { value: 35.5, error: null });
  const outOfRange = parseFundingArbNumberFilter('1500', -500, 1000, '最低净年化');
  assert.equal(outOfRange.value, null);
  assert.match(outOfRange.error ?? '', /最低净年化须在 -500 ~ 1000 之间/);

  const negPayback = parseFundingArbNumberFilter('-1', 0, 365, '最大回本天数');
  assert.equal(negPayback.value, null);
  assert.match(negPayback.error ?? '', /最大回本天数须在 0 ~ 365 之间/);

  assert.equal(capitalRequiredShareText(500, 0), '—');
  assert.equal(capitalRequiredShareText(500, -100), '—');
  assert.equal(capitalRequiredShareText(2500, 10_000, 1), '25.0%');
  assert.equal(annualizedProfitRate(120, 0, 10), null);
  assert.equal(annualizedProfitRate(120, 10_000, 0.5), null);
  assert.ok(Math.abs((annualizedProfitRate(100, 10_000, 10) ?? 0) - 0.365) < 1e-12);

  const form = settingsForm(DEFAULT_SETTINGS);
  assert.throws(() => newAccount(form, []), /暂无可用场所配置/);
});

test('monitor-goldoil, cap-yt, options, overview, daily-report & settings: finite guards, descending sort, worstDefi priority & unmounted askHelper', async () => {
  // monitor-goldoil zero/NaN oil bars must become null ratio instead of Infinity/NaN.
  const history: GoldOilHistory = {
    status: 'live',
    windowDays: 7,
    fetchedAt: '2026-06-01T00:00:00.000Z',
    lastError: null,
    coverage: { firstObservation: '2026-06-01T00:00:00.000Z', lastObservation: '2026-06-01T00:30:00.000Z', observationRows: 3 },
    metadata: {
      source: 'Binance',
      currency: 'USDT',
      priceBasis: 'mark',
      interval: '15m',
      timezone: 'UTC',
      symbols: ['XAUUSDT', 'CLUSDT', 'BZUSDT'],
      listedAt: null,
      fetchedAt: '2026-06-01T00:00:00.000Z',
      firstObservation: '2026-06-01T00:00:00.000Z',
      lastObservation: '2026-06-01T00:30:00.000Z',
      observationRows: 3,
    },
    data: [
      { time: 1_000, xau: 2400, wti: 0, brent: 80 },
      { time: 2_000, xau: 2400, wti: 80, brent: 80 },
      { time: 3_000, xau: 2520, wti: 80, brent: 0 },
    ],
  };
  const clPts = goldOilPoints(history, 'cl');
  assert.equal(clPts[0]!.ratio, null);
  const stats = goldOilStatistics(clPts);
  assert.ok(stats);
  assert.equal(stats.count, 2);
  assert.equal(stats.first.ratio, 30);
  assert.equal(stats.last.ratio, 31.5);
  assert.ok(Math.abs(stats.percentChange - 5) < 1e-9);

  // cap-yt descending campaignPoints must sort ascending so xDomain spans [1_000, 9_000].
  const capPlot = buildCapYtPlotData({
    generatedAt: 10_000,
    range: '7d',
    from: 1_000,
    to: 9_000,
    campaignPoints: [
      { at: 9_000, ytTotal: 20_000_000, holders: 400, cumulativeCapAllocated: 2_000_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
      { at: 1_000, ytTotal: 10_000_000, holders: 200, cumulativeCapAllocated: 500_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
    ],
    localSamples: [],
    storage: { degraded: false, error: null },
  }, 'yt');
  assert.equal(capPlot.hasData, true);
  assert.deepEqual(capPlot.xDomain, [1_000, 9_000]);
  assert.deepEqual(capPlot.rows.map(r => r.time), [1_000, 9_000]);

  // options UTC formatters never throw RangeError on NaN / Infinity / huge numbers.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20]) {
    assert.equal(utcTime(bad), '--');
    assert.equal(utcDate(bad), '--');
    assert.equal(utcMinute(bad), '--');
    assert.equal(ivUtcTime(bad), '--');
  }
  assert.equal(optMoney(1234.567), '$1,234.57');
  assert.equal(optSignedMoney(-12.34567, 'USDT'), '−12.3457 USDT');
  assert.equal(optQtyText('0.12500000'), '0.125');

  // daily-report China time & USD formatting.
  assert.equal(formatChinaDateTime(Date.UTC(2026, 0, 5, 4, 0, 0)), '2026-01-05 12:00');
  assert.equal(formatDailyUsd(12345.6, true), '+12,345.60');

  // overview pickWorstDefiPosition prioritizes danger/warn severity even when healthFactor is null.
  const defiItems: OverviewDefiHealthItem[] = [
    { protocol: 'Morpho', market: 'SafePool', level: 'normal', healthFactor: 2.1, currentLtvPct: 45, projectedLtvPct: 45, lltvPct: 86, collateralUsd: 10_000, debtUsd: 4_500, oracleSkew: false, stale: false, note: null },
    { protocol: 'Morpho', market: 'OracleDownDanger', level: 'danger', healthFactor: null, currentLtvPct: 91, projectedLtvPct: 91, lltvPct: 91.5, collateralUsd: 50_000, debtUsd: 45_500, oracleSkew: false, stale: false, note: 'HF 缺失但 LTV 逼近清算' },
    { protocol: 'Morpho', market: 'WarnPool', level: 'warn', healthFactor: 1.18, currentLtvPct: 78, projectedLtvPct: 78, lltvPct: 86, collateralUsd: 20_000, debtUsd: 15_600, oracleSkew: false, stale: false, note: null },
  ];
  assert.equal(pickWorstDefiPosition(defiItems)?.market, 'OracleDownDanger');

  // security TOTP confirm code normalization.
  assert.equal(normalizeTotpConfirmCode(' 123 456 '), '123456');
  assert.equal(normalizeTotpConfirmCode('123-456'), '123456');
  assert.equal(normalizeTotpConfirmCode('12345'), null);
  assert.equal(normalizeTotpConfirmCode('12a456'), null);

  // settings/import-request askHelper must check wait.alive() immediately after POST /api/import resolves.
  const realFetch = globalThis.fetch;
  let alive = true;
  const progressCalls: string[] = [];
  globalThis.fetch = (async () => {
    alive = false;
    return new Response(JSON.stringify({ id: 'req-1', at: 1_000 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const result = await askHelper<HelperAnswer>({ action: 'check' }, '正在检查导入', {
      alive: () => alive,
      progress: text => { progressCalls.push(text); },
      recheck: '请稍后重试',
    });
    assert.equal(result, null);
    assert.deepEqual(progressCalls, [], 'unmounted panel must not receive post-await progress updates');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('金额快速格式化在大数半位和安全整数边界与 Intl 保持一致', async () => {
  const { money } = await import('../src/asset/asset-format.ts');
  const { formatUsd } = await import('../src/analytics/analytics-model.ts');
  const daily = await import('../src/daily-report/daily-report-form.ts');
  const { usd } = await import('../src/fundingbook/fundingbook-form.ts');
  const { signedMoney } = await import('../src/options/options-form.ts');
  const { num } = await import('../src/crossex/crossex-form.ts');
  const intl = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
  for (const n of [10000000.075, 1.005, 12.345, 99999999999.995, 999999999999.999, 70000.00355]) {
    assert.equal(money(n), intl.format(n));
    assert.equal(formatUsd(n), '$' + intl.format(n));
    assert.equal(daily.formatUsd(n), intl.format(n));
    assert.equal(usd(n, 2), '$' + intl.format(n));
  }
  const options = await import('../src/options/options-form.ts');
  assert.equal(options.money(999999999999.999), '$1,000,000,000,000');
  assert.equal(num('-0.00499999999999999999999999', 2), '0');
  assert.equal(signedMoney(70000.00355), '+70,000.0036 USD');
  assert.equal(num('100000000.00000001', 8), '100,000,000.00000001');
  assert.equal(num(100000000.00000001, 8), '100,000,000.00000001');
});

test('资产同步第 50 秒切回，等 55 秒请求结束后仍在第 60 秒刷新，失败后继续', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const page = new FakePageTarget(), view = new EventTarget();
  const starts: number[] = [];
  const loop = startRefreshLoop({
    page, view, enabled: () => true, onActivity() {},
    refresh: async () => {
      starts.push(Date.now());
      await new Promise<void>(resolve => setTimeout(resolve, 55_000));
      throw new Error('offline');
    },
  });
  try {
    t.mock.timers.tick(50_000);
    view.dispatchEvent(new Event('focus'));
    t.mock.timers.tick(5_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(4_999);
    assert.deepEqual(starts, [0]);
    t.mock.timers.tick(1);
    assert.deepEqual(starts, [0, 60_000]);
  } finally { loop.stop(); }
});
