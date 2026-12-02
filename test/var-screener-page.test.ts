// Var 标的筛选前端逻辑层测试（web/src/var-screener.ts，docs/var-screener.md）：
// 覆盖应答解析、全市场双低评分与筛选、点差档位与 24h 中位口径切换、开休市/陈旧过滤、Watchlist 抽取以及路由侧栏。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VarScreenerItem, VarScreenerView } from '../src/var-screener/model.ts';
import {
  DEFAULT_VAR_SCREENER_FILTERS,
  computeBestFundingGap,
  externalFundingStatusText,
  filterAndRankVarScreener,
  formatBps,
  formatFunding,
  formatFundingGap,
  formatIntervalRate,
  formatPrice,
  formatUsd,
  fundingGapDirectionText,
  parseVarScreener,
  sanitizeFilters,
  selectWatchSymbols,
} from '../web/src/var-screener.ts';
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
  const market = workspaceGroups(new Set(['monitor', 'news', 'var-screener', 'pairs'])).find(g => g.id === 'market');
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
