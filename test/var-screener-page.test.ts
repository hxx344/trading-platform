// Var 标的筛选前端逻辑层测试（web/src/var-screener.ts，docs/var-screener.md）：
// 覆盖应答解析、全市场双低评分与筛选、点差档位与 24h 中位口径切换、开休市/陈旧过滤、Watchlist 抽取以及路由侧栏。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VarScreenerItem, VarScreenerView } from '../src/var-screener/model.ts';
import {
  DEFAULT_VAR_SCREENER_FILTERS,
  advancedFilterCount,
  comparePaybackAsc,
  computeBestFundingGap,
  computePairPayback,
  externalFundingStatusText,
  filterAndRankVarScreener,
  formatBps,
  formatFunding,
  formatFundingGap,
  formatIntervalRate,
  formatPayback,
  formatPrice,
  formatUsd,
  fundingGapDirectionText,
  fundingHistoryStatusText,
  needsFundingStatsImmediately,
  parseVarFundingHistory,
  parseVarFundingStats,
  parseVarScreener,
  resolveActiveFundingStats,
  resolveHistoryPanelState,
  sanitizeFilters,
  selectWatchSymbols,
  stabilityGradeLabel,
  summarizeScreenerHealth,
  varFundingStatsRetention,
  varScreenerRetention,
} from '../web/src/var-screener/var-screener.ts';
import { createResourceStore } from '../web/src/live-resource.ts';
import { parseRoute } from '../web/src/route-parse.ts';
import { breadcrumbOf, workspaceGroups } from '../web/src/workspace-nav.ts';

const T0 = Date.parse('2026-12-02T07:00:00Z');

function makeItem(ticker: string, overrides: Partial<VarScreenerItem> = {}): VarScreenerItem {
  const symbol = ticker.replace(/-(?:PERP|SWAP)$/, '');
  return {
    ticker,
    symbol,
    name: symbol,
    contractType: ticker.endsWith('-SWAP') ? 'swap' : 'perpetual',
    category: 'crypto',
    markPrice: 100,
    volume24hUsd: 50_000,
    longOiUsd: 10_000,
    shortOiUsd: 10_000,
    totalOiUsd: 20_000,
    fundingAnnualized: 0.05,
    fundingIntervalS: 28800,
    spreadBaseBps: 4,
    spread1kBps: 5,
    spread100kBps: 15,
    quoteUpdatedAt: T0 - 15_000,
    marketStatus: 'open',
    quoteStale: false,
    oiMedian24h: 22_000,
    spreadBaseMedian24h: 4.5,
    spread1kMedian24h: 5.5,
    spread100kMedian24h: 16,
    historySamples: 30,
    watched: false,
    livePrice: { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
    externalFunding: [],
    ...overrides,
  };
}

function makeView(items: VarScreenerItem[], overrides: Partial<VarScreenerView> = {}): VarScreenerView {
  return {
    rest: { at: T0, error: null, staleAfterMs: 90_000, stale: false },
    marketStatusWs: {
      state: 'open',
      since: T0 - 60_000,
      lastMessageAt: T0,
      reconnects: 0,
      knownCount: items.length,
      openCount: items.filter(x => x.marketStatus === 'open').length,
      closedCount: items.filter(x => x.marketStatus === 'closed').length,
    },
    pricesWs: {
      active: true,
      state: 'open',
      since: T0 - 30_000,
      lastTickAt: T0,
      reconnects: 0,
      watching: [],
      confirmedCount: 0,
      unsupportedCount: 0,
      limit: 20,
    },
    history: { windowHours: 2.5, totalSnapshots: 30, oldestAt: T0 - 9_000_000 },
    externalFunding: { source: 'idle', updatedAt: null, matchedSymbols: 0, venues: [] },
    platform: { totalVolume24hUsd: 1_000_000, cumulativeVolumeUsd: 50_000_000, tvlUsd: 10_000_000, totalOpenInterestUsd: 5_000_000, numMarkets: items.length },
    items,
    ...overrides,
  };
}

test('解析：过滤脏行并在缺少核心字段时抛错', () => {
  const raw = makeView([makeItem('MCD-PERP')]);
  const withDirty = { ...raw, items: [...raw.items, { ticker: 'BAD', markPrice: -1 }, 'oops'] };
  const parsed = parseVarScreener(withDirty);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]!.ticker, 'MCD-PERP');
  assert.throws(() => parseVarScreener({ items: [] }), /格式不正确/);
});

test('筛选与双低评分：低 OI + 低点差排名最高，支持档位与 24h 中位口径切换', () => {
  const view = makeView([
    makeItem('LOW-BOTH-PERP', { category: 'etf', totalOiUsd: 5_000, spreadBaseBps: 2, spread1kBps: 3, spread100kBps: 8, oiMedian24h: 4_000, spread1kMedian24h: 2.5, livePrice: { state: 'live', markPrice: 100.1, indexPrice: 100, at: T0, receivedAt: T0, driftBps: 10 } }),
    makeItem('HIGH-OI-PERP', { totalOiUsd: 5_000_000, spreadBaseBps: 1, spread1kBps: 1.5, spread100kBps: 2, oiMedian24h: 4_500_000, spread1kMedian24h: 2 }),
    makeItem('HIGH-SPREAD-PERP', { totalOiUsd: 8_000, spreadBaseBps: 25, spread1kBps: 45, spread100kBps: null, oiMedian24h: 9_000, spread1kMedian24h: 40 }),
    makeItem('CLOSED-PERP', { category: 'equity', marketStatus: 'closed', totalOiUsd: 3_000, spread1kBps: 2 }),
    makeItem('STALE-PERP', { totalOiUsd: 12_000, spread1kBps: 9, quoteUpdatedAt: T0 - 20 * 60_000, quoteStale: true }),
  ]);

  const res = filterAndRankVarScreener(view, DEFAULT_VAR_SCREENER_FILTERS, T0);
  assert.deepEqual(res.rows.map(r => r.item.symbol), ['LOW-BOTH']);
  // 有效开市基准池 4 条：OI 为 5k(P0)/8k(P33)/12k(P67)/5M(P100)，1k点差为 1.5(P0)/3(P33)/9(P67)/45(P100)；LOW-BOTH = 100 - (0 + 33.3)/2 = 83
  assert.equal(res.rows[0]!.score, 83, 'OI 与 1k 点差均低位时双低分最高');

  // 取消门槛限制后验证双低综合分排序与休市/陈旧开关。
  const allOpen = filterAndRankVarScreener(view, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    onlyOpen: false,
    hideStale: false,
  }, T0);
  assert.equal(allOpen.rows.length, 5);
  assert.equal(allOpen.rows[0]!.item.symbol, 'LOW-BOTH');

  // 切换到 100k 档 + 24h 中位口径 + 仅看 WS 实时价。
  const live100k = filterAndRankVarScreener(view, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    spreadTier: '100k',
    basis: 'median24h',
    maxSpreadBps: 20,
    onlyLive: true,
  }, T0);
  assert.deepEqual(live100k.rows.map(r => r.item.symbol), ['LOW-BOTH']);
  assert.equal(live100k.rows[0]!.spread, 16);

  // 终端本地时钟比服务端快 2 小时时，仍以服务端 rest.at 与 quoteStale 为准，不误清空表。
  const skewed = filterAndRankVarScreener(view, DEFAULT_VAR_SCREENER_FILTERS, T0 + 2 * 3_600_000);
  assert.deepEqual(skewed.rows.map(r => r.item.symbol), ['LOW-BOTH']);

  // WS /market_status 尚未收到数据时不应因 unknown 把标的过滤空。
  const unknownStatusView = makeView(
    [makeItem('A-PERP', { marketStatus: 'unknown', totalOiUsd: 10_000, spread1kBps: 4 })],
    { marketStatusWs: { state: 'connecting', since: T0, lastMessageAt: null, reconnects: 0, knownCount: 0, openCount: 0, closedCount: 0 } },
  );
  assert.equal(filterAndRankVarScreener(unknownStatusView, DEFAULT_VAR_SCREENER_FILTERS, T0).rows.length, 1);
});

test('排序、平均秩平局处理与数值格式化函数', () => {
  const tied = makeView([
    makeItem('A-PERP', { totalOiUsd: 10_000, spread1kBps: 5, volume24hUsd: 200_000, fundingAnnualized: -0.25 }),
    makeItem('B-PERP', { totalOiUsd: 10_000, spread1kBps: 5, volume24hUsd: 500_000, fundingAnnualized: 0.1 }),
    makeItem('C-PERP', { totalOiUsd: 50_000, spread1kBps: 8, volume24hUsd: 50_000, fundingAnnualized: 0.4 }),
  ]);
  const byScore = filterAndRankVarScreener(tied, { ...DEFAULT_VAR_SCREENER_FILTERS, maxSpreadBps: null, maxOiUsd: null }, T0);
  // A 与 B 同为最小 OI 和最小点差，平均秩 (0 + 1)/2 / 2 = 25% -> score = 75。
  assert.equal(byScore.rows[0]!.score, 75);
  assert.equal(byScore.rows[1]!.score, 75);

  const bySpread = filterAndRankVarScreener(tied, { ...DEFAULT_VAR_SCREENER_FILTERS, maxSpreadBps: null, maxOiUsd: null, sort: 'spreadAsc' }, T0);
  assert.deepEqual(bySpread.rows.map(r => r.item.symbol), ['A', 'B', 'C']);

  const byOi = filterAndRankVarScreener(tied, { ...DEFAULT_VAR_SCREENER_FILTERS, maxSpreadBps: null, maxOiUsd: null, sort: 'oiAsc' }, T0);
  assert.deepEqual(byOi.rows.map(r => r.item.symbol), ['A', 'B', 'C']);

  const byVol = filterAndRankVarScreener(tied, { ...DEFAULT_VAR_SCREENER_FILTERS, maxSpreadBps: null, maxOiUsd: null, sort: 'volumeDesc' }, T0);
  assert.deepEqual(byVol.rows.map(r => r.item.symbol), ['B', 'A', 'C']);

  const byFund = filterAndRankVarScreener(tied, { ...DEFAULT_VAR_SCREENER_FILTERS, maxSpreadBps: null, maxOiUsd: null, sort: 'fundingAbsDesc' }, T0);
  assert.deepEqual(byFund.rows.map(r => r.item.symbol), ['C', 'A', 'B']);

  assert.equal(formatUsd(null), '—');
  assert.equal(formatUsd(1_500_000_000), '$1.5B');
  assert.equal(formatUsd(2_500_000), '$2.5M');
  assert.equal(formatUsd(45_200), '$45.2k');
  assert.equal(formatUsd(850), '$850');
  assert.equal(formatBps(3.471), '3.47 bp');
  assert.equal(formatBps(12.34), '12.3 bp');
  assert.equal(formatBps(120.6), '121 bp');
  assert.equal(formatPrice(2345.678), '$2,345.68');
  assert.equal(formatPrice(0.004625), '$0.004625');
  assert.equal(formatFunding(0.1096), '+11.0%');
  assert.equal(formatFunding(-0.05), '-5.0%');
});

test('关注名单提取上限 20 去重且跳过休市标的；筛选持久还原安全校验', () => {
  const items = Array.from({ length: 25 }, (_, i) => makeItem(`SYM${i}-PERP`, { totalOiUsd: 1_000 + i * 100, spread1kBps: 2 }));
  items.unshift(makeItem('CLOSED-PERP', { marketStatus: 'closed', totalOiUsd: 500, spread1kBps: 1 }));
  const res = filterAndRankVarScreener(makeView(items), { ...DEFAULT_VAR_SCREENER_FILTERS, onlyOpen: false }, T0);
  const watch = selectWatchSymbols(res.rows, 20);
  assert.equal(watch.length, 20);
  assert.ok(!watch.includes('CLOSED'));

  const sanitized = sanitizeFilters({ maxOiUsd: -5, maxSpreadBps: null, spreadTier: 'bad', onlyLive: true, sort: 'oiAsc' });
  assert.equal(sanitized.maxOiUsd, DEFAULT_VAR_SCREENER_FILTERS.maxOiUsd);
  assert.equal(sanitized.maxSpreadBps, null);
  assert.equal(sanitized.spreadTier, DEFAULT_VAR_SCREENER_FILTERS.spreadTier);
  assert.equal(sanitized.onlyLive, true);
  assert.equal(sanitized.sort, 'oiAsc');
});

test('路由与侧栏：#/var-screener 在「市场与机会」快讯之后', () => {
  assert.deepEqual(parseRoute('#/var-screener'), { page: 'var-screener' });
  assert.deepEqual(breadcrumbOf({ page: 'var-screener' }), { workspace: '市场与机会', page: 'Var 标的筛选' });
  const market = workspaceGroups(new Set(['monitor', 'news', 'var-screener', 'status'] as const)).find(g => g.id === 'market');
  assert.deepEqual(market?.entries, ['monitor', 'news', 'var-screener']);
});

test('他所资金费：应答解析、跨所费差方向计算、按交易所筛选排序与状态文案', () => {
  const gap1 = computeBestFundingGap(-0.12, [
    { venue: 'binance', symbol: 'ALT1USDT', annualized: 0.219, rate: 0.0002, intervalHours: 8, nextAt: T0 + 3600_000 },
    { venue: 'okx', symbol: 'ALT1-USDT-SWAP', annualized: -0.05, rate: -0.00005, intervalHours: 8, nextAt: T0 + 3600_000 },
  ]);
  assert.ok(gap1);
  assert.equal(gap1.venue, 'binance');
  assert.ok(Math.abs(gap1.absGapAnnualized - 0.339) < 1e-6);
  assert.equal(gap1.direction, 'long_var_short_ext');
  assert.equal(fundingGapDirectionText(gap1.direction, gap1.venue, true), '多Var/空BN');

  const gap2 = computeBestFundingGap(0.25, [
    { venue: 'okx', symbol: 'OK-USDT-SWAP', annualized: 0.05, rate: 0.00005, intervalHours: 8, nextAt: null },
  ]);
  assert.equal(gap2?.direction, 'short_var_long_ext');
  assert.equal(fundingGapDirectionText(gap2!.direction, 'okx', false), '空Var/多OKX');
  assert.equal(computeBestFundingGap(null, [{ venue: 'binance', symbol: 'X', annualized: 0.1, rate: 0.0001, intervalHours: 8, nextAt: null }]), null);

  const view = makeView([
    makeItem('ALT1-PERP', {
      fundingAnnualized: -0.12,
      externalFunding: [
        { venue: 'binance', symbol: 'ALT1USDT', annualized: 0.219, rate: 0.0002, intervalHours: 8, nextAt: T0 + 3600_000 },
        { venue: 'bybit', symbol: 'ALT1USDT', annualized: 0.15, rate: 0.00014, intervalHours: 8, nextAt: T0 + 3600_000 },
      ],
    }),
    makeItem('MCD-PERP', {
      fundingAnnualized: 0.02,
      externalFunding: [
        { venue: 'bybit', symbol: 'MCDUSDT', annualized: 0.1095, rate: 0.0001, intervalHours: 8, nextAt: T0 + 3600_000 },
      ],
    }),
    makeItem('NONE-PERP', { fundingAnnualized: 0.05, externalFunding: [] }),
  ], {
    externalFunding: {
      source: 'public_rest',
      updatedAt: T0,
      matchedSymbols: 2,
      venues: [
        { id: 'binance', name: 'Binance', ok: true, count: 100, updatedAt: T0, error: null },
        { id: 'bybit', name: 'Bybit', ok: true, count: 120, updatedAt: T0, error: null },
        { id: 'gate', name: 'Gate', ok: false, count: 0, updatedAt: null, error: 'Gate 429' },
        { id: 'hyperliquid', name: 'Hyperliquid', ok: false, count: 0, updatedAt: null, error: null },
      ],
    },
  });

  // 向后兼容缺少 externalFunding 的旧格式及完整解析。
  const parsed = parseVarScreener(view);
  assert.equal(parsed.externalFunding.source, 'public_rest');
  assert.equal(parsed.items[0]!.externalFunding.length, 2);

  const onlyMatched = filterAndRankVarScreener(parsed, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    externalVenue: 'any',
    sort: 'fundingGapDesc',
  }, T0);
  assert.deepEqual(onlyMatched.rows.map(r => r.item.symbol), ['ALT1', 'MCD']);
  assert.equal(onlyMatched.matchedExternalCount, 2);
  assert.equal(onlyMatched.topFundingGap?.symbol, 'ALT1');

  const onlyBinance = filterAndRankVarScreener(parsed, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    externalVenue: 'binance',
  }, T0);
  assert.deepEqual(onlyBinance.rows.map(r => r.item.symbol), ['ALT1']);

  const okSan = sanitizeFilters({ externalVenue: 'binance', sort: 'fundingGapDesc' });
  assert.equal(okSan.externalVenue, 'binance');
  assert.equal(okSan.sort, 'fundingGapDesc');
  const badSan = sanitizeFilters({ externalVenue: 'unknown-dex', sort: 'bad' });
  assert.equal(badSan.externalVenue, 'all');
  assert.equal(badSan.sort, DEFAULT_VAR_SCREENER_FILTERS.sort);

  assert.equal(formatFundingGap(0.339), '33.9%');
  assert.equal(formatIntervalRate(0.0001, 8), '+0.0100% / 8h');
  assert.equal(externalFundingStatusText(parsed).tone, 'warn');
  assert.match(externalFundingStatusText(parsed).text, /公开REST 2\/4 · 异常 1/);
});

test('点差回本公式（完整/缺失≥标注/挂单0费/双口径/∞）、稳定度排序筛选与方向反转检测', () => {
  const fullExt = {
    venue: 'binance', symbol: 'ALT1USDT', annualized: 0.22, rate: 0.0002, intervalHours: 8,
    nextAt: T0 + 3_600_000, spreadBps: 2, takerFeeBps: 5,
  };
  const highStab = {
    symbol: 'ALT1', venue: 'binance', samples: 40, spanHours: 10,
    meanVar: -0.12, meanExt: 0.22, meanDiff: 0.34, medianDiff: 0.34, stdDiff: 0.02,
    dominantDir: 'long_var_short_ext' as const, sameDirPct: 100, flips: 0,
    sufficient: true, grade: 'high' as const, latestAt: T0,
  };
  // 完整吃单：Var 5bp + 外所 2bp + 2*5bp = 17bp；年化差 34% -> 17 * 0.876 / 0.34 = 43.8h。
  const pbFull = computePairPayback(5, -0.12, fullExt, highStab, 'current', 'taker')!;
  assert.equal(pbFull.complete, true);
  assert.equal(pbFull.totalCostBps, 17);
  assert.equal(pbFull.missingNote, null);
  assert.ok(Math.abs(pbFull.hours! - 43.8) < 0.05);
  assert.equal(formatPayback(pbFull, 'current'), '43.8h');

  // 挂单 0 费模式仅含 Var 点差 5bp -> 5 * 0.876 / 0.34 = 12.88h。
  const pbMaker = computePairPayback(5, -0.12, fullExt, highStab, 'current', 'maker')!;
  assert.equal(pbMaker.complete, true);
  assert.equal(pbMaker.totalCostBps, 5);
  assert.equal(formatPayback(pbMaker, 'current'), '12.9h');

  // 缺外所点差 / 缺外所费率 / 双缺均标 complete=false 并带 ≥ 前缀与准确说明。
  const pbNoSpread = computePairPayback(5, -0.12, { ...fullExt, spreadBps: null }, highStab, 'current', 'taker')!;
  assert.equal(pbNoSpread.complete, false);
  assert.equal(pbNoSpread.missingNote, '未含外所点差');
  assert.match(formatPayback(pbNoSpread, 'current'), /^≥/);

  const pbNoFee = computePairPayback(5, -0.12, { ...fullExt, takerFeeBps: null }, highStab, 'current', 'taker')!;
  assert.equal(pbNoFee.missingNote, '未含外所费率');
  assert.match(formatPayback(pbNoFee, 'current'), /^≥/);

  const pbNeither = computePairPayback(5, -0.12, { ...fullExt, spreadBps: null, takerFeeBps: null }, highStab, 'current', 'taker')!;
  assert.equal(pbNeither.missingNote, '仅含Var点差');
  assert.equal(pbNeither.totalCostBps, 5);

  // 历史口径下样本不足不计算伪回本时间；费差 ≤ 0.01% 返回 ∞。
  const coldStab = { ...highStab, samples: 6, spanHours: 1.5, sufficient: false, grade: 'insufficient' as const };
  const pbCold = computePairPayback(5, -0.12, fullExt, coldStab, 'history', 'taker')!;
  assert.equal(pbCold.hours, null);
  assert.equal(formatPayback(pbCold, 'history'), '样本不足');

  const pbFlat = computePairPayback(5, 0.1, { ...fullExt, annualized: 0.1 }, highStab, 'current', 'taker')!;
  assert.equal(pbFlat.hours, Infinity);
  assert.equal(formatPayback(pbFlat, 'current'), '∞');

  // 解析 /funding-stats 与 /history，含非法格式拒绝。
  const statsView = parseVarFundingStats({
    window: '24h', windowHours: 24, generatedAt: T0, persisted: true, stepMinutes: 15, minSamples: 16, minSpanHours: 4, error: null,
    pairs: [
      highStab,
      // BTC 历史为负费差（空Var/多BN），而当前实时为正，应检测为方向反转。
      {
        symbol: 'BTC', venue: 'binance', samples: 40, spanHours: 10,
        meanVar: 0.15, meanExt: -0.05, meanDiff: -0.20, medianDiff: -0.20, stdDiff: 0.02,
        dominantDir: 'short_var_long_ext', sameDirPct: 95, flips: 0,
        sufficient: true, grade: 'high', latestAt: T0,
      },
      { ...coldStab, symbol: 'MCD', venue: 'bybit' },
    ],
  });
  assert.equal(statsView.pairs.length, 3);
  assert.throws(() => parseVarFundingStats({ window: '99d', pairs: [] }), /窗口无效/);
  const histView = parseVarFundingHistory({
    symbol: 'ALT1', venue: 'binance', hours: 24, generatedAt: T0, persisted: true, stepMinutes: 15, minSamples: 16, minSpanHours: 4, error: null,
    stats: { ...highStab, iqrDiff: 0.01, minDiff: 0.31, maxDiff: 0.37 },
    points: [{ at: T0, varAnn: -0.12, extAnn: 0.22, diffAnn: 0.34, varSpreadBaseBps: 4, varSpread1kBps: 5, varSpread100kBps: 15, extSpreadBps: 2, extTakerFeeBps: 5 }],
  });
  assert.equal(histView.points.length, 1);
  assert.equal(histView.stats?.iqrDiff, 0.01);
  assert.throws(() => parseVarFundingHistory({ symbol: 'ALT1', venue: 'binance', hours: 99, points: [] }), /窗口无效/);

  // 排序、稳定度筛选、回本上限筛选与方向反转标记。
  const screenerView = makeView([
    makeItem('ALT1-PERP', { fundingAnnualized: -0.12, spread1kBps: 5, externalFunding: [fullExt] }),
    makeItem('BTC-PERP', { fundingAnnualized: 0.05, spread1kBps: 2, externalFunding: [{ ...fullExt, symbol: 'BTCUSDT', annualized: 0.20 }] }),
    makeItem('MCD-PERP', { fundingAnnualized: 0, spread1kBps: 4, externalFunding: [{ ...fullExt, venue: 'bybit', symbol: 'MCDUSDT', annualized: 0.05 }] }),
  ]);
  const rankedByPayback = filterAndRankVarScreener(screenerView, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    sort: 'paybackAsc',
  }, T0, statsView);
  assert.equal(rankedByPayback.rows[0]!.item.symbol, 'ALT1', 'ALT1 回本最快排第一');
  assert.equal(rankedByPayback.rows.find(r => r.item.symbol === 'BTC')?.directionFlipped, true, 'BTC 当前方向与历史主导方向相反标反转');
  assert.equal(rankedByPayback.rows.find(r => r.item.symbol === 'ALT1')?.directionFlipped, false);

  const highOnly = filterAndRankVarScreener(screenerView, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    stabilityFilter: 'high',
    maxPaybackDays: 3,
  }, T0, statsView);
  assert.deepEqual(highOnly.rows.map(r => r.item.symbol), ['ALT1']);

  // 旧 localStorage 存档向后兼容自动补默认值。
  const legacySan = sanitizeFilters({ spreadTier: '1k', sort: 'score' });
  assert.equal(legacySan.historyWindow, '24h');
  assert.equal(legacySan.paybackBasis, 'current');
  assert.equal(legacySan.extExecMode, 'taker');
  assert.equal(legacySan.stabilityFilter, 'all');
  assert.equal(legacySan.maxPaybackDays, null);

  assert.equal(stabilityGradeLabel('high'), '高稳');
  assert.equal(stabilityGradeLabel('insufficient'), '样本不足');
  assert.equal(fundingHistoryStatusText(undefined, null, true).tone, 'warn');

  // 回归（P1-3 & P2-3）：多所标的下筛选与排序正交，且完整成本在排序和 KPI 中优先于缺项「≥」下界。
  const multiView = makeView([
    // ALT1：OKX 即时费差更大（+38%）但历史为 low（易翻），Binance 费差 +34% 且为 high（高稳、完整成本 17bp）
    makeItem('ALT1-PERP', {
      fundingAnnualized: -0.12,
      spread1kBps: 5,
      externalFunding: [
        { venue: 'okx', symbol: 'ALT1-USDT-SWAP', annualized: 0.26, rate: 0.00024, intervalHours: 8, nextAt: T0 + 3_600_000, spreadBps: 2, takerFeeBps: 5 },
        { venue: 'binance', symbol: 'ALT1USDT', annualized: 0.22, rate: 0.0002, intervalHours: 8, nextAt: T0 + 3_600_000, spreadBps: 2, takerFeeBps: 5 },
      ],
    }),
    // PARTIAL：费差 34%、缺外所费率导致下界回本极短（仅 5bp -> 12.9h，但 complete=false），不应在 paybackAsc 压过完整成本对 ALT1
    makeItem('PARTIAL-PERP', {
      fundingAnnualized: -0.12,
      spread1kBps: 5,
      externalFunding: [
        { venue: 'bybit', symbol: 'PARTIALUSDT', annualized: 0.22, rate: 0.0002, intervalHours: 8, nextAt: T0 + 3_600_000, spreadBps: null, takerFeeBps: null },
      ],
    }),
  ]);
  const multiStats = parseVarFundingStats({
    window: '24h', windowHours: 24, generatedAt: T0, persisted: true, stepMinutes: 15, minSamples: 16, minSpanHours: 4, error: null,
    pairs: [
      highStab,
      { ...highStab, venue: 'okx', grade: 'low', flips: 12, sameDirPct: 55, meanDiff: 0.02 },
      { ...highStab, symbol: 'PARTIAL', venue: 'bybit' },
    ],
  });
  const byScoreHigh = filterAndRankVarScreener(multiView, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    stabilityFilter: 'high',
    sort: 'score',
  }, T0, multiStats);
  const byStabHigh = filterAndRankVarScreener(multiView, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    stabilityFilter: 'high',
    sort: 'stabilityDesc',
  }, T0, multiStats);
  assert.deepEqual(
    byScoreHigh.rows.map(r => r.item.symbol).sort(),
    byStabHigh.rows.map(r => r.item.symbol).sort(),
    '切换排序方式不得改变高稳筛选命中集',
  );
  assert.equal(byScoreHigh.rows.find(r => r.item.symbol === 'ALT1')?.focusVenue, 'binance', 'ALT1 自动将焦点落到合格的 Binance');

  const byPayback = filterAndRankVarScreener(multiView, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    sort: 'paybackAsc',
  }, T0, multiStats);
  assert.equal(byPayback.rows[0]!.item.symbol, 'ALT1', '完整成本 ALT1 排在缺失费率下界 PARTIAL 之前');
  assert.equal(byPayback.fastestPayback?.symbol, 'ALT1', '顶部最快回本 KPI 优先完整成本对');
  assert.ok(comparePaybackAsc(pbFull, pbNoFee) < 0);

  // 回归（P1-2 & P1-4）：展开面板切外所/切窗在途不串用旧数据、本地空窗不误用顶部其他窗口统计；501 时清掉旧 statsData。
  const mismatch = resolveHistoryPanelState({
    history: histView, // ALT1 / binance / 24h
    symbol: 'ALT1',
    selectedVenue: 'okx',
    hours: 24,
    chartWindow: '24h',
    pageWindow: '24h',
    loading: true,
    fallbackStability: highStab,
  });
  assert.equal(mismatch.matchedHistory, null, '切到 OKX 在途时不沿用 Binance 历史曲线');
  assert.equal(mismatch.detailStats, null);

  const emptyLocal24h = resolveHistoryPanelState({
    history: { ...histView, points: [], stats: null, hours: 24 },
    symbol: 'ALT1',
    selectedVenue: 'binance',
    hours: 24,
    chartWindow: '24h',
    pageWindow: '7d',
    loading: false,
    fallbackStability: highStab,
  });
  assert.equal(emptyLocal24h.selectedStats, null, '本地 24h 无数据时不回退显示顶部 7d 统计');

  assert.equal(resolveActiveFundingStats(statsView, '24h', false), statsView);
  assert.equal(resolveActiveFundingStats(statsView, '24h', true), null, 'market 回退 501 时清除旧稳定度缓存');
});

test('页面资源保留策略：有效期内切回免重读、超期保留旧快照并后台刷新、停用或 401 立即清除', async () => {
  const view = makeView([makeItem('BTC-PERP')]);
  assert.equal(varScreenerRetention.history, true);
  assert.equal(varScreenerRetention.fresh(view, T0 + 10_000), true);
  assert.equal(varScreenerRetention.fresh(view, T0 + 90_000), false, '到达 staleAfterMs 即视为过期');
  assert.equal(varScreenerRetention.fresh({ ...view, rest: { ...view.rest, stale: true } }, T0 + 1_000), false);
  assert.equal(varScreenerRetention.fresh({ ...view, rest: { ...view.rest, error: 'timeout' } }, T0 + 1_000), false);
  assert.equal(varScreenerRetention.fresh(view, T0 - 1_000), false, '本机时钟落后于快照时不免检复用');

  const stats = parseVarFundingStats({
    window: '24h', windowHours: 24, generatedAt: T0, persisted: true, stepMinutes: 15, minSamples: 16, minSpanHours: 4, error: null, pairs: [],
  });
  assert.equal(varFundingStatsRetention.history, true);
  assert.equal(varFundingStatsRetention.fresh(stats, T0 + 10_000), true);
  assert.equal(varFundingStatsRetention.fresh({ ...stats, generatedAt: null }, T0 + 10_000), true);
  assert.equal(varFundingStatsRetention.fresh(stats, T0 - 1_000), false, '本机时钟落后于统计快照时不免检复用');
  assert.equal(varFundingStatsRetention.fresh({ ...stats, error: 'db err' }, T0 + 10_000), false);

  let clockNow = T0 + 1_000;
  let timerId = 0;
  const timers = new Map<number, () => void>();
  const store = createResourceStore({
    now: () => clockNow,
    hidden: () => false,
    online: () => true,
    setTimer: cb => { const id = ++timerId; timers.set(id, cb); return id; },
    clearTimer: id => { timers.delete(id as number); },
    listen: () => () => {},
  });

  let viewReads = 0;
  const viewSource = {
    intervalMs: 3_000,
    retain: varScreenerRetention,
    read: async () => {
      viewReads++;
      return makeView([makeItem('BTC-PERP', { markPrice: 100 + viewReads })], {
        rest: { at: clockNow, error: null, staleAfterMs: 90_000, stale: false },
      });
    },
  };
  let lastView: { data: VarScreenerView | null; status: string; cached?: boolean } | null = null;
  const leave1 = store.subscribe('/api/var-screener', viewSource, snap => { lastView = snap; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(viewReads, 1);
  assert.equal(lastView!.status, 'ready');
  leave1();

  // 1.5s 内切回：复用缓存且不立即发起重复读取
  clockNow += 1_500;
  const leave2 = store.subscribe('/api/var-screener', viewSource, snap => { lastView = snap; });
  assert.equal(viewReads, 1, '3s 有效期内切回不重复发请求');
  assert.equal(lastView!.cached, true);
  assert.equal(lastView!.data?.items[0]?.markPrice, 101);
  leave2();

  // 10s 后切回：立刻呈现缓存快照（cached=true, status=loading）同时后台刷新
  clockNow += 10_000;
  const snapshots: { status: string; cached?: boolean; price: number | null }[] = [];
  const leave3 = store.subscribe('/api/var-screener', viewSource, snap => {
    snapshots.push({ status: snap.status, cached: snap.cached, price: snap.data?.items[0]?.markPrice ?? null });
  });
  assert.equal(snapshots[0]?.cached, true, '超期切回立现旧快照，不白屏转圈');
  assert.equal(snapshots[0]?.status, 'loading');
  assert.equal(snapshots[0]?.price, 101);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(viewReads, 2);
  assert.equal(snapshots.at(-1)?.status, 'ready');
  assert.equal(snapshots.at(-1)?.cached, false);
  assert.equal(snapshots.at(-1)?.price, 102);
  leave3();

  // 历史资金费统计（60s 刷新）：有效期内切回或切窗免重读
  let statsReads = 0;
  const statsSource = {
    intervalMs: 60_000,
    retain: varFundingStatsRetention,
    read: async () => {
      statsReads++;
      return { ...stats, generatedAt: clockNow };
    },
  };
  let lastStats: { data: unknown; status: string; cached?: boolean } | null = null;
  const leaveStats1 = store.subscribe('/api/var-screener/funding-stats?window=24h', statsSource, snap => { lastStats = snap; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(statsReads, 1);
  assert.equal(lastStats!.status, 'ready');
  leaveStats1();

  clockNow += 20_000;
  const leaveStats2 = store.subscribe('/api/var-screener/funding-stats?window=24h', statsSource, snap => { lastStats = snap; });
  assert.equal(statsReads, 1, '60s 有效期内切回历史统计不重复发请求');
  assert.equal(lastStats!.cached, true);
  leaveStats2();

  // 模块停用失效（与 invalidateVarScreenerDisplay 同谓词）：主视图与带查询串的统计缓存一并清除
  const matchVarScreener = (k: string) => k === '/api/var-screener' || k.startsWith('/api/var-screener/') || k.startsWith('/api/var-screener?');
  store.invalidate(matchVarScreener, new Error('模块已关闭'));
  const afterDisable: { status: string; data: VarScreenerView | null }[] = [];
  const leave4 = store.subscribe('/api/var-screener', viewSource, snap => {
    afterDisable.push({ status: snap.status, data: snap.data });
  });
  assert.equal(afterDisable[0]?.data, null, '模块停用清除保留缓存，切回不再显示旧快照');
  const afterDisableStats: { data: unknown }[] = [];
  const leaveStats3 = store.subscribe('/api/var-screener/funding-stats?window=24h', statsSource, snap => {
    afterDisableStats.push({ data: snap.data });
  });
  assert.equal(afterDisableStats[0]?.data, null, '模块停用同步清除 /funding-stats?window=24h 保留缓存');
  leave4();
  leaveStats3();

  // 401 会话过期：立即清空数据并停止自动重试
  let expiredReads = 0;
  const expiredSource = {
    intervalMs: 3_000,
    retain: varScreenerRetention,
    read: async () => {
      expiredReads++;
      throw Object.assign(new Error('会话无效'), { status: 401 });
    },
  };
  let expiredSnap: { status: string; data: VarScreenerView | null } | null = null;
  const leave5 = store.subscribe('/api/var-screener?expired=1', expiredSource, snap => { expiredSnap = snap; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(expiredReads, 1);
  assert.equal(expiredSnap!.status, 'error');
  assert.equal(expiredSnap!.data, null);
  assert.equal(timers.size, 0, '401 后不排下一次自动重试定时器');
  leave5();

  // 冷启动主表优先策略：默认口径及纯实时排序无需与主表争抢首屏带宽；依赖历史统计的排序/筛选立即并发拉取。
  assert.equal(needsFundingStatsImmediately(DEFAULT_VAR_SCREENER_FILTERS), false);
  assert.equal(needsFundingStatsImmediately({ sort: 'fundingGapDesc', paybackBasis: 'current', stabilityFilter: 'all' }), false);
  assert.equal(needsFundingStatsImmediately({ sort: 'paybackAsc', paybackBasis: 'current', stabilityFilter: 'all' }), false);
  assert.equal(needsFundingStatsImmediately({ sort: 'stabilityDesc', paybackBasis: 'current', stabilityFilter: 'all' }), true);
  assert.equal(needsFundingStatsImmediately({ sort: 'histGapDesc', paybackBasis: 'current', stabilityFilter: 'all' }), true);
  assert.equal(needsFundingStatsImmediately({ sort: 'score', paybackBasis: 'history', stabilityFilter: 'all' }), true);
  assert.equal(needsFundingStatsImmediately({ sort: 'score', paybackBasis: 'current', stabilityFilter: 'medium_plus' }), true);
});

test('页头汇总胶囊：按需数据源待机不算异常，必备数据源未就绪时不报正常，warn 点名', () => {
  assert.deepEqual(
    summarizeScreenerHealth([{ label: '统计', tone: 'ok', core: true }, { label: '实时价', tone: 'muted' }]),
    { text: '数据正常', tone: 'ok' },
  );
  assert.deepEqual(
    summarizeScreenerHealth([{ label: '统计', tone: 'muted', core: true }, { label: '开休市', tone: 'ok', core: true }, { label: '实时价', tone: 'muted' }]),
    { text: '等待数据', tone: 'muted' },
  );
  assert.deepEqual(
    summarizeScreenerHealth([
      { label: '统计', tone: 'ok' },
      { label: '他所费率', tone: 'warn' },
      { label: '历史资金费', tone: 'warn' },
    ]),
    { text: '异常：他所费率、历史资金费', tone: 'warn' },
  );
});

test('更多筛选计数：只数折叠区内偏离默认值的条件', () => {
  assert.equal(advancedFilterCount(DEFAULT_VAR_SCREENER_FILTERS), 0);
  assert.equal(advancedFilterCount({
    ...DEFAULT_VAR_SCREENER_FILTERS,
    query: 'btc', sort: 'paybackAsc', category: 'crypto', externalVenue: 'binance', maxOiUsd: null, maxSpreadBps: 3, onlyOpen: false,
  }), 0);
  assert.equal(advancedFilterCount({
    ...DEFAULT_VAR_SCREENER_FILTERS,
    spreadTier: 'base', hideStale: false, maxPaybackDays: 3, minVolume24hUsd: 1000,
  }), 4);
});
