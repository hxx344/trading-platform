// 策略 2A（dualPositive 双边同收、varZeroRwa 零补贴 RWA、外部 RWA is_market_open:false 休市冻结过滤）
// 与策略 5A（91/9 10x 期现合成腿 hl-spot/hl-staked、Spot USDC 热备盾净资本年化、HL+Lighter 50/50 双所抗 ADL 分仓）
// 全链路单测与边界/失败路径验证。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FUNDING_ARB_ALERT_CONFIG, evaluateFundingArbAlerts } from '../src/funding-arb/alerts.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import {
  fetchHlSpotQuotes,
  parseHlSpotMetaAndBooks,
  resolveHyperCoreSpotAsset,
  type HlSpotQuoteInput,
} from '../src/funding-arb/hl-spot.ts';
import { fundingArbHttp } from '../src/funding-arb/http.ts';
import { allocateFunding, buildPortfolioAdlSplits, type FundingBudget } from '../src/funding-arb/portfolio-allocation.ts';
import { buildFundingArbSnapshot, type FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_STRATEGY_BOUNDS,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  buildAllCandidatePairs,
  buildDualDexAdlSplitPlan,
  buildOpportunityRow,
  computeSpotPerpCapitalMetrics,
  computeSpotPerpCapitalRequired,
  evaluateBetterLegRecommendation,
  filterAndPaginateOpportunities,
  queryStateOpportunities,
  type FundingArbStateQuery,
} from '../src/funding-arb/types.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { parseVarStatsWithQuotes } from '../src/vendor/variational-stats.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import {
  buildFundingArbDetailPath,
  buildFundingArbStatePath,
  draftFromOpportunity,
  parseFundingArbPrefs,
  parseWatchlistDraft,
  resolveDetailLegPick,
  validateFundingArbStrategyForm,
} from '../web/src/funding-arb/funding-arb-form.ts';

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0); // 2026-12-25 12:00:00 UTC（圣诞休市窗口）
const HOUR = 3_600_000;

const near = (actual: number | null | undefined, expected: number, eps = 1e-6, msg?: string) => {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg ? msg + ': ' : ''}expected ${actual} ≈ ${expected} (±${eps})`,
  );
};

const VENDOR_FEE_SOURCES: Readonly<Record<string, string>> = {
  bitget: 'bitget-contract',
  bybit: 'bybit-standard',
  okx: 'okx-standard',
  lighter: 'lighter-standard',
  'rh-lighter': 'rh-lighter-standard',
  aster: 'aster-standard',
  entropy: 'entropy-standard',
};

function makePerpQuote(overrides: Partial<FundingArbRawPerpetualQuote>): FundingArbRawPerpetualQuote {
  const ex = overrides.exchange ?? 'hyperliquid';
  return {
    exchange: ex,
    symbol: 'HYPE',
    base: 'HYPE',
    quoteCurrency: 'USDC',
    assetClass: 'crypto',
    historyIdentity: `${ex}:${overrides.symbol ?? 'HYPE'}`,
    fundingRate: 0.1095 / 8760,
    fundingIntervalHours: 1,
    nextFundingAt: NOW + 30 * 60_000,
    fundingAt: NOW - 2_000,
    bid: 25.00,
    ask: 25.01,
    mark: 25.005,
    bidAskAt: NOW - 1_000,
    markAt: NOW - 1_000,
    takerFeeRate: 0.00045,
    takerFeeAt: NOW - 2_000,
    takerFeeSource: VENDOR_FEE_SOURCES[ex] ?? null,
    ...overrides,
  };
}

function makeVarListingDetail(
  listingOverrides: Partial<VarListingDetail['listing']> & Record<string, unknown>,
  detailOverrides?: Partial<VarListingDetail>,
): VarListingDetail {
  const spread1k = typeof listingOverrides.spread1kBps === 'number' ? listingOverrides.spread1kBps : 6.0;
  const mark = typeof listingOverrides.markPrice === 'number' ? listingOverrides.markPrice : 100;
  const half = (mark * (spread1k / 10_000)) / 2;
  return {
    listing: {
      ticker: 'MSTR-PERP',
      symbol: 'MSTR',
      name: 'MicroStrategy Inc.',
      category: 'equity',
      contractType: 'perpetual',
      markPrice: mark,
      volume24hUsd: 25_000_000,
      longOiUsd: 6_000_000,
      shortOiUsd: 5_800_000,
      totalOiUsd: 11_800_000,
      fundingAnnualized: 0,
      fundingIntervalS: 3600,
      nextFundingAt: NOW + 30 * 60_000,
      spreadBaseBps: 4.0,
      spread1kBps: spread1k,
      spread100kBps: 22.0,
      quoteUpdatedAt: NOW - 2_000,
      ...listingOverrides,
    },
    marketStatus: 'open',
    fetchedAt: NOW - 2_000,
    livePrice: { state: 'live', markPrice: mark, indexPrice: mark, at: NOW - 2_000, receivedAt: NOW - 1_500, driftBps: 0.5 },
    quotes: {
      updatedAt: NOW - 2_000,
      base: { bid: (mark - half * 0.6).toFixed(4), ask: (mark + half * 0.6).toFixed(4), spreadBps: 4.0 },
      size1k: { bid: (mark - half).toFixed(4), ask: (mark + half).toFixed(4), spreadBps: spread1k },
      size100k: { bid: (mark - half * 3.5).toFixed(4), ask: (mark + half * 3.5).toFixed(4), spreadBps: 22.0 },
    },
    ...detailOverrides,
  };
}

test('策略 2A（dualPositive）：精确识别双边同收、拆分多空收息、排除期现质押腿，并按扣除往返摩擦后的净收益排序', () => {
  const snap = buildFundingArbSnapshot({
    now: NOW,
    monitorRunning: true,
    monitorQuotes: [
      // 案例 1（实盘标杆 LIT）：Aster -60.71% APR（空付多） vs Lighter +10.51% APR（多付空），紧点差低摩擦
      makePerpQuote({
        exchange: 'aster',
        symbol: 'LITUSDT',
        base: 'LIT',
        quoteCurrency: 'USDT',
        fundingRate: -0.6071 / 1095,
        fundingIntervalHours: 8,
        bid: 1.9996,
        ask: 2.0004, // 4 bp spread
        mark: 2.0,
        takerFeeRate: 0.00035, // 3.5 bp
      }),
      makePerpQuote({
        exchange: 'lighter',
        symbol: 'LIT',
        base: 'LIT',
        quoteCurrency: 'USDC',
        fundingRate: 0.1051 / 8760,
        fundingIntervalHours: 1,
        bid: 2.0000,
        ask: 2.0004, // 2 bp spread
        mark: 2.0002,
        takerFeeRate: 0, // Lighter standard 0 bp
      }),
      // 案例 2：毛年化略高（+74%），但盘口点差高达 95 bp，72h 扣往返摩擦后净收益低于 LIT
      makePerpQuote({
        exchange: 'gate',
        symbol: 'WIDE_USDT',
        base: 'WIDE',
        quoteCurrency: 'USDT',
        fundingRate: -0.62 / 1095,
        fundingIntervalHours: 8,
        bid: 9.955,
        ask: 10.045, // ~90 bp spread
        mark: 10.0,
        takerFeeRate: 0.0005, // 5 bp
      }),
      makePerpQuote({
        exchange: 'bybit',
        symbol: 'WIDEUSDT',
        base: 'WIDE',
        quoteCurrency: 'USDT',
        fundingRate: 0.12 / 1095,
        fundingIntervalHours: 8,
        bid: 9.99,
        ask: 10.01, // 20 bp spread
        mark: 10.0,
        takerFeeRate: 0.00055, // 5.5 bp
      }),
      // 案例 3（普通单边收息，多头仍付正资费 +2%）：不应进入 dualPositive
      makePerpQuote({
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        base: 'BTC',
        quoteCurrency: 'USDT',
        fundingRate: 0.02 / 1095,
        fundingIntervalHours: 8,
        bid: 95_000,
        ask: 95_010,
        mark: 95_005,
      }),
      makePerpQuote({
        exchange: 'binance',
        symbol: 'BTCUSDT',
        base: 'BTC',
        quoteCurrency: 'USDT',
        fundingRate: 0.25 / 1095,
        fundingIntervalHours: 8,
        bid: 95_005,
        ask: 95_015,
        mark: 95_010,
      }),
      // 案例 4：HYPE 永续 +10.95% 配对 hl-staked (-2.25% 质押收益) -> 属于策略 5A 期现，严禁误标为策略 2A dualPositive
      makePerpQuote({
        exchange: 'hyperliquid',
        symbol: 'HYPE',
        base: 'HYPE',
        quoteCurrency: 'USDC',
        fundingRate: 0.1095 / 8760,
        fundingIntervalHours: 1,
        bid: 25.00,
        ask: 25.01,
        mark: 25.005,
      }),
    ],
    hlSpotQuotes: [
      { symbol: 'HYPE', bid: 24.99, ask: 25.00, mark: 24.995, updatedAt: NOW - 1_000 },
    ],
  });

  const query: FundingArbStateQuery = {
    ...DEFAULT_FUNDING_ARB_QUERY,
    strategy: 'dualPositive',
    viewMode: 'allPairs',
    notional: 10_000,
    holdingHours: 72,
    slippageBps: 2,
    sort: 'netDesc',
  };
  const fast = queryStateOpportunities(snap, query, { ...query, now: NOW });
  const { allPairs } = buildAllCandidatePairs(snap, { ...query, now: NOW });
  const full = filterAndPaginateOpportunities(allPairs, query);

  assert.equal(fast.totalFiltered, 2, '仅 LIT 与 WIDE 满足 ann_short > 0 && ann_long < 0；BTC 与 hl-staked 均被排除');
  assert.deepEqual(fast.rows, full.rows, '两阶段轻量扫描与全量构造结果必须 100% 逐字段一致');

  const top = fast.rows[0]!;
  const second = fast.rows[1]!;
  assert.equal(top.symbol, 'LIT', 'LIT 毛年化 71.22% 虽低于 WIDE 74%，但因往返摩擦极低，扣费净收益应排第一');
  assert.equal(second.symbol, 'WIDE');
  assert.equal(top.dualPositive, true);
  assert.ok(top.dualPositiveMetrics);
  near(top.dualPositiveMetrics!.longReceiveAnn, 0.6071, 1e-4);
  near(top.dualPositiveMetrics!.shortReceiveAnn, 0.1051, 1e-4);
  near(top.dualPositiveMetrics!.grossTotalAnn, 0.7122, 1e-4);
  assert.ok((top.economics.netUsd ?? -Infinity) > (second.economics.netUsd ?? Infinity));

  const hypeStakedRow = allPairs.find(r => r.longVenue === 'hl-staked' && r.shortVenue === 'hyperliquid')!;
  assert.ok(hypeStakedRow);
  assert.equal(hypeStakedRow.spotPerp, true);
  assert.equal(hypeStakedRow.dualPositive, false, 'hl-staked 节点质押收益不得混入永续双边同收专筛');
});

test('策略 2A（varZeroRwa & loss_refund=0）：识别 Var 0% RWA 配对 hl-xyz/entropy/lighter，彻底忽略 loss_refund 补贴并按扣费纯资费排序', () => {
  // 验证上游即便残留非零 loss_refund / lossRefundApr 字段，解析与收益测算也绝不计入补贴
  const rawStats = {
    loss_refund: '999999.99',
    loss_refund_pool: 500_000,
    listings: [
      {
        ticker: 'MSTR-PERP',
        name: 'MicroStrategy Inc.',
        contract_type: 'perpetual',
        mark_price: '350.00',
        loss_refund: '125000',
        loss_refund_apr: '0.45',
        funding: {
          interval_seconds: 3600,
          next_timestamp: Math.floor((NOW + HOUR) / 1000),
          next: { annualized_rate: '0.00005' }, // +0.005% <= 0.01%，符合 Var ~0% RWA
        },
        quotes: {
          updated_at: new Date(NOW - 2_000).toISOString(),
          base: { bid: '349.93', ask: '350.07' },
          size_1k: { bid: '349.90', ask: '350.10' }, // ~5.71 bp
          size_100k: { bid: '349.30', ask: '350.70' },
        },
      },
    ],
  };
  const parsedVar = parseVarStatsWithQuotes(rawStats, NOW);
  assert.equal(parsedVar.snapshot.listings.length, 1);
  near(parsedVar.snapshot.listings[0]!.fundingAnnualized, 0.00005, 1e-8, 'fundingAnnualized 不得混入 loss_refund_apr');

  const snap = buildFundingArbSnapshot({
    now: NOW,
    monitorRunning: true,
    monitorQuotes: [
      // 1) hl-xyz MSTR +117.54% APR，低点差 + growthMode 0.864 bp Taker
      makePerpQuote({
        exchange: 'hl-xyz',
        symbol: 'xyz:MSTR',
        base: 'EQUITY:MSTR',
        assetClass: 'equity',
        quoteCurrency: 'USDC',
        fundingRate: 1.1754 / 8760,
        fundingIntervalHours: 1,
        bid: 350.05,
        ask: 350.19, // ~4 bp
        mark: 350.12,
        takerFeeRate: 0.0000864, // 0.864 bp
      }),
      // 2) entropy NVDA +35.23% APR，但设定 Variational NVDA 1k RFQ 点差极宽（140 bp），72h 扣摩擦后低于 SOXL
      makePerpQuote({
        exchange: 'entropy',
        symbol: 'io:NVDA',
        base: 'EQUITY:NVDA',
        assetClass: 'equity',
        quoteCurrency: 'USDC',
        fundingRate: 0.3523 / 8760,
        fundingIntervalHours: 1,
        bid: 139.96,
        ask: 140.04,
        mark: 140.0,
        takerFeeRate: 0.00009,
      }),
      // 3) lighter SOXL +28.0% APR，紧 RFQ 点差（5 bp）+ Lighter 0 费率
      makePerpQuote({
        exchange: 'lighter',
        symbol: 'SOXL',
        base: 'EQUITY:SOXL',
        assetClass: 'equity',
        quoteCurrency: 'USDC',
        fundingRate: 0.28 / 8760,
        fundingIntervalHours: 1,
        bid: 29.995,
        ask: 30.005,
        mark: 30.0,
        takerFeeRate: 0,
      }),
      // 4) 边界排除项 A：Variational 费率 0.02%（0.0002 > 0.0001 = 0.01% 上限）-> 不得归入 varZeroRwa
      makePerpQuote({
        exchange: 'hl-xyz',
        symbol: 'xyz:TSLA',
        base: 'EQUITY:TSLA',
        assetClass: 'equity',
        quoteCurrency: 'USDC',
        fundingRate: 0.65 / 8760,
        fundingIntervalHours: 1,
        bid: 419.9,
        ask: 420.1,
        mark: 420.0,
        takerFeeRate: 0.00009,
      }),
      // 5) 边界排除项 B：加密合约 BTC 即便 Var 0% 费率也不得混入 RWA 专筛
      makePerpQuote({
        exchange: 'lighter',
        symbol: 'BTC',
        base: 'BTC',
        assetClass: 'crypto',
        quoteCurrency: 'USDC',
        fundingRate: 0.40 / 8760,
        fundingIntervalHours: 1,
        bid: 95_000,
        ask: 95_010,
        mark: 95_005,
        takerFeeRate: 0,
      }),
      // 6) 边界排除项 C：对手腿为 CEX（binance）而非 hl-xyz / entropy / lighter
      makePerpQuote({
        exchange: 'binance',
        symbol: 'AAPLUSDT',
        base: 'EQUITY:AAPL',
        assetClass: 'equity',
        quoteCurrency: 'USDT',
        fundingRate: 0.50 / 1095,
        fundingIntervalHours: 8,
        bid: 249.9,
        ask: 250.1,
        mark: 250.0,
      }),
    ],
    varDirectory: {
      fetchedAt: NOW - 2_000,
      rows: [
        makeVarListingDetail({
          ticker: 'MSTR-PERP',
          symbol: 'MSTR',
          category: 'equity',
          markPrice: 350,
          fundingAnnualized: 0.00005, // +0.005% (|ann| <= 0.01%)
          spread1kBps: 5.71,
          loss_refund: 999_999,
          lossRefundApr: 0.50,
        }),
        makeVarListingDetail({
          ticker: 'NVDA-PERP',
          symbol: 'NVDA',
          category: 'equity',
          markPrice: 140,
          fundingAnnualized: 0,
          spread1kBps: 140.0, // 极宽 RFQ 点差
          loss_refund: 888_888,
        }),
        makeVarListingDetail({
          ticker: 'SOXL-PERP',
          symbol: 'SOXL',
          category: 'etf',
          markPrice: 30,
          fundingAnnualized: -0.00008, // -0.008% (|ann| <= 0.01%)
          spread1kBps: 5.0,
        }),
        makeVarListingDetail({
          ticker: 'TSLA-PERP',
          symbol: 'TSLA',
          category: 'equity',
          markPrice: 420,
          fundingAnnualized: 0.0002, // 0.02% > 0.01%，越界
          spread1kBps: 6.0,
        }),
        makeVarListingDetail({
          ticker: 'BTC-PERP',
          symbol: 'BTC',
          category: 'crypto',
          markPrice: 95_005,
          fundingAnnualized: 0,
          spread1kBps: 2.0,
        }),
        makeVarListingDetail({
          ticker: 'AAPL-PERP',
          symbol: 'AAPL',
          category: 'equity',
          markPrice: 250,
          fundingAnnualized: 0,
          spread1kBps: 5.0,
        }),
      ],
    },
  });

  const query: FundingArbStateQuery = {
    ...DEFAULT_FUNDING_ARB_QUERY,
    strategy: 'varZeroRwa',
    viewMode: 'allPairs',
    notional: 10_000,
    holdingHours: 72,
    slippageBps: 2,
    varTier: '1k',
    sort: 'netDesc',
  };
  const res = queryStateOpportunities(snap, query, { ...query, now: NOW });
  const { allPairs } = buildAllCandidatePairs(snap, { ...query, now: NOW });
  const full = filterAndPaginateOpportunities(allPairs, query);

  assert.equal(res.totalFiltered, 3, '仅 MSTR(hl-xyz)、SOXL(lighter)、NVDA(entropy) 命中 varZeroRwa');
  assert.deepEqual(res.rows, full.rows);
  assert.deepEqual(
    res.rows.map(r => r.symbol),
    ['MSTR', 'SOXL', 'NVDA'],
    'SOXL 毛资费 28% 虽低于 NVDA 35.23%，但因 NVDA RFQ 点差达 140bp，按扣费纯资费排序 SOXL 应排在 NVDA 前面',
  );

  for (const row of res.rows) {
    assert.equal(row.varZeroRwa, true);
    assert.ok(row.varZeroRwaMetrics);
    assert.equal(row.varZeroRwaMetrics!.lossRefundSubsidyApr, 0, 'loss_refund 年化补贴必须严格为 0');
    assert.equal(row.varZeroRwaMetrics!.lossRefundSubsidyUsd, 0, 'loss_refund 美元补贴必须严格为 0');
    near(row.varZeroRwaMetrics!.pureFundingNetAnn, row.shortAnn - row.longAnn, 1e-6);
  }
  const mstr = res.rows[0]!;
  // 核验纯资金费收益：10,000 * (1.1754 - 0.00005) * (72 / 8760) = $96.60411...，无任何补贴虚增
  const expectedPureFundingUsd = 10_000 * (1.1754 - 0.00005) * (72 / 8760);
  near(mstr.economics.fundingUsd, expectedPureFundingUsd, 1e-2);
  near(mstr.varZeroRwaMetrics!.netUsdAfterFriction, expectedPureFundingUsd - mstr.economics.costUsd!, 1e-2);
});

interface VendorAdditionalExchangesModule {
  isExternalMarketOpen(item: unknown, exchangeId?: string): boolean;
  parseOstiumLatestPrices(payload: unknown, markets?: readonly unknown[], receivedAt?: number): Array<{ symbol: string }>;
  discoverAdditionalMarkets(
    exchangeId: string,
    options?: { now?: number; fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> },
  ): Promise<Array<{ symbol: string }>>;
  parseAdditionalMessage(exchangeId: string, message: unknown, markets: readonly unknown[], now: number): unknown[];
}

test('策略 2A（外部 RWA 休市冻结过滤）：Ostium is_market_open:false / marketOpen:false 严禁拼出 1,000+ bps 圣诞假价差污染榜单与告警', async () => {
  const {
    discoverAdditionalMarkets,
    isExternalMarketOpen,
    parseAdditionalMessage,
    parseOstiumLatestPrices,
  } = await import(new URL('../src/vendor/perpetual-additional-exchanges.mjs', import.meta.url).href) as VendorAdditionalExchangesModule;
  // 1) Vendor 层：Ostium /PricePublish/latest-prices 与额外场所消息解析器
  assert.equal(isExternalMarketOpen({ is_market_open: false, bid: 59.2, ask: 59.22 }, 'ostium'), false);
  assert.equal(isExternalMarketOpen({ marketOpen: false, bid: 59.2, ask: 59.22 }, 'ostium'), false);
  assert.equal(isExternalMarketOpen({ bid: 59.2, ask: 59.22 }, 'ostium'), false, 'Ostium 缺省市场开关必须默认拒绝');
  assert.equal(isExternalMarketOpen({ is_market_open: true, bid: 139.95, ask: 140.05 }, 'ostium'), true);
  assert.equal(isExternalMarketOpen({ marketOpen: false, best_bid_price: '140' }, 'rh-lighter'), false);
  assert.equal(isExternalMarketOpen({ frozen: true, markPx: '140' }, 'entropy'), false);

  const ostiumPayload = [
    // 实证圣诞陷阱：Ostium MSTRUSD 休市冻结在周五收盘价 $59.21（对比 24/7 xyz:MSTR $67.48 相差 1,226 bps！）
    { from: 'MSTR', to: 'USD', bid: '59.20', ask: '59.22', mid: '59.21', is_market_open: false, timestampMs: NOW - 1_000 },
    { from: 'TSLA', to: 'USD', bid: '400.0', ask: '400.2', marketOpen: false, timestampMs: NOW - 1_000 },
    { from: 'AAPL', to: 'USD', bid: '245.0', ask: '245.1', timestampMs: NOW - 1_000 }, // 缺失开关 -> 同样拒绝
    { from: 'NVDA', to: 'USD', bid: '139.95', ask: '140.05', is_market_open: true, fundingRate: '0.00001', timestampMs: NOW - 1_000 },
  ];
  const parsedOstium = parseOstiumLatestPrices(ostiumPayload, [], NOW);
  assert.equal(parsedOstium.length, 1, '仅显式 is_market_open: true 的 NVDAUSD 允许通过');
  assert.equal(parsedOstium[0]!.symbol, 'NVDAUSD');

  const discoveredOstium = await discoverAdditionalMarkets('ostium', {
    now: NOW,
    fetchImpl: async () => new Response(JSON.stringify(ostiumPayload), { status: 200 }),
  });
  assert.equal(discoveredOstium.length, 1);
  assert.equal(discoveredOstium[0]!.symbol, 'NVDAUSD');

  // rh-lighter 携带 is_market_open: false 时同样丢弃冻结行情
  const rhMarkets = [{
    id: 'rh-lighter:MSTR', exchange: 'rh-lighter', symbol: 'MSTR', base: 'EQUITY:MSTR',
    displayBase: 'MSTR', quoteCurrency: 'USDG', collateralCurrency: 'USDG', multiplier: 1, marketId: 7, comparable: true,
  }];
  const rhClosedFrames = parseAdditionalMessage('rh-lighter', {
    channel: 'market_stats:7',
    type: 'update/market_stats',
    timestamp: NOW,
    market_stats: { market_id: 7, symbol: 'MSTR', best_bid_price: '59.20', best_ask_price: '59.22', current_funding_rate: '0.001', is_market_open: false },
  }, rhMarkets, NOW);
  assert.equal(rhClosedFrames.length, 0);

  // 2) Snapshot / Feed / Alerts 全链路验证：即便休市冻结报价流入 monitorQuotes，也绝不入库、绝不配对、绝不触发告警
  const pushedAlerts: string[] = [];
  const feed = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    alertNotify: text => { pushedAlerts.push(text); return true; },
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        // 24/7 HL XYZ MSTR 实时价 $67.48
        makePerpQuote({
          exchange: 'hl-xyz',
          symbol: 'xyz:MSTR',
          base: 'EQUITY:MSTR',
          assetClass: 'equity',
          quoteCurrency: 'USDC',
          fundingRate: 1.1754 / 8760,
          fundingIntervalHours: 1,
          bid: 67.45,
          ask: 67.51,
          mark: 67.48,
          takerFeeRate: 0.0000864,
        }),
        // 休市冻结 Ostium MSTRUSD $59.21（若未过滤将制造 ~1,226 bps 假开仓正基差！）
        makePerpQuote({
          exchange: 'ostium',
          symbol: 'MSTRUSD',
          base: 'EQUITY:MSTR',
          assetClass: 'equity',
          quoteCurrency: 'USDC',
          is_market_open: false,
          fundingRate: 0.02 / 8760,
          fundingIntervalHours: 1,
          bid: 59.20,
          ask: 59.22,
          mark: 59.21,
          takerFeeRate: 0.0005,
        }),
        // 另一条使用驼峰 marketOpen: false 的外部冻结源
        makePerpQuote({
          exchange: 'rh-lighter',
          symbol: 'MSTR',
          base: 'EQUITY:MSTR',
          assetClass: 'equity',
          quoteCurrency: 'USDG',
          marketOpen: false,
          fundingRate: 0.01 / 8760,
          fundingIntervalHours: 1,
          bid: 59.30,
          ask: 59.35,
          mark: 59.32,
          takerFeeRate: 0,
        }),
      ],
    }),
    log: () => {},
  });

  try {
    feed.saveAlerts({
      expectedRevision: 0,
      config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMinGapAnnPct: 20 },
    });
    const snap = await feed.sampleOnce();
    const mstrLegs = snap.byAsset.get('equity:MSTR') ?? [];
    assert.equal(mstrLegs.length, 1, '两个休市冻结腿必须被彻底剔除，仅剩 24/7 hl-xyz 单腿');
    assert.equal(mstrLegs[0]!.venue, 'hl-xyz');

    const state = feed.stateView({ viewMode: 'allPairs' });
    assert.equal(state.rows.length, 0, '休市冻结报价不得拼出任何跨所假价差机会');
    const detail = await feed.detailView('equity:MSTR');
    assert.equal(detail.selectedPair, null);
    assert.equal(pushedAlerts.length, 0, '休市冻结报价绝不触发任何假告警');

    const evalOut = evaluateFundingArbAlerts({
      now: NOW,
      config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMinGapAnnPct: 10 },
      snapshot: snap,
      allPairs: state.rows,
      watchlistEvals: state.watchlist,
      states: new Map(),
      lookupStability: () => null,
    });
    assert.equal(evalOut.actions.length, 0);
  } finally {
    feed.close();
  }
});

test('策略 5A（hl-spot / hl-staked & 91/9 10x + Spot USDC 缓冲净年化精度）：现货目录适配、方向约束与分母公式 6 位精度验证', async () => {
  // 1) Hyperliquid spotMetaAndAssetCtxs + l2Book 真实结构解析（含 UBTC->BTC / UETH->ETH / USOL->SOL / HYPE / PURR 与未核实 Meme 隔离）
  const mockSpotMetaAndCtxs = [
    {
      tokens: [
        { name: 'USDC', index: 0 },
        { name: 'PURR', index: 1 },
        { name: 'HYPE', index: 150 },
        { name: 'UBTC', index: 197 },
        { name: 'UETH', index: 221 },
        { name: 'USOL', index: 254 },
        { name: 'RANDOMMEME', index: 299 }, // 未核实同名币，必须被白名单拒绝防撞车
      ],
      universe: [
        { name: 'PURR/USDC', tokens: [1, 0], index: 0, isCanonical: true },
        { name: '@107', tokens: [150, 0], index: 107, isCanonical: true },
        { name: '@142', tokens: [197, 0], index: 142, isCanonical: true },
        { name: '@151', tokens: [221, 0], index: 151, isCanonical: true },
        { name: '@156', tokens: [254, 0], index: 156, isCanonical: true },
        { name: '@299', tokens: [299, 0], index: 299, isCanonical: true },
      ],
    },
    [
      { coin: 'PURR/USDC', midPx: '0.2500', dayNtlVlm: '1200000' },
      { coin: '@107', midPx: '25.000', dayNtlVlm: '185000000' },
      { coin: '@142', midPx: '95000.0', dayNtlVlm: '64000000' },
      { coin: '@151', midPx: '3200.0', dayNtlVlm: '42000000' },
      { coin: '@156', midPx: '190.0', dayNtlVlm: '19000000' },
      { coin: '@299', midPx: '1.0', dayNtlVlm: '500000' },
    ],
  ];
  const mockBooks: Record<string, { time: number; levels: [[{ px: string; sz: string }], [{ px: string; sz: string }]] }> = {
    'PURR/USDC': { time: NOW - 500, levels: [[{ px: '0.2499', sz: '50000' }], [{ px: '0.2501', sz: '50000' }]] },
    '@107': { time: NOW - 500, levels: [[{ px: '24.995', sz: '4000' }], [{ px: '25.005', sz: '4000' }]] },
    '@142': { time: NOW - 500, levels: [[{ px: '94995', sz: '5' }], [{ px: '95005', sz: '5' }]] },
    '@151': { time: NOW - 500, levels: [[{ px: '3199.5', sz: '40' }], [{ px: '3200.5', sz: '40' }]] },
    '@156': { time: NOW - 500, levels: [[{ px: '189.95', sz: '300' }], [{ px: '190.05', sz: '300' }]] },
  };

  const parsedQuotes = parseHlSpotMetaAndBooks(mockSpotMetaAndCtxs, mockBooks, NOW);
  assert.equal(parsedQuotes.length, 5, '5 个已核实 HyperCore 现货全部识别，未核实 RANDOMMEME 被拒绝');
  assert.equal(resolveHyperCoreSpotAsset('RANDOMMEME'), null);
  assert.equal(resolveHyperCoreSpotAsset('UBTC')?.assetKey, 'crypto:BTC');
  assert.equal(resolveHyperCoreSpotAsset('UETH')?.assetKey, 'crypto:ETH');
  assert.equal(resolveHyperCoreSpotAsset('USOL')?.assetKey, 'crypto:SOL');

  // 验证 fetchHlSpotQuotes 在单币 l2Book 500 报错时优雅降级不抛错
  const fetchedViaStub = await fetchHlSpotQuotes({
    now: () => NOW,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as { type?: string; coin?: string };
      if (body.type === 'spotMetaAndAssetCtxs') {
        return new Response(JSON.stringify(mockSpotMetaAndCtxs), { status: 200 });
      }
      if (body.type === 'l2Book' && body.coin && mockBooks[body.coin]) {
        if (body.coin === 'PURR/USDC') return new Response('upstream 502', { status: 502 });
        return new Response(JSON.stringify(mockBooks[body.coin]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(fetchedViaStub.length, 5);

  // 2) 精确资本分母与真实净资本年化（Net Capital APR）验证
  // 公式：capitalRequired = notional * (1 + 1 / perpLeverage + spotUsdcBufferPct / 100)
  near(computeSpotPerpCapitalRequired(10_000, 10, 0), 11_000, 1e-8, '10x 无额外缓冲时总占用为 1.10x notional（90.91% = 91/9 配比）');
  near(computeSpotPerpCapitalRequired(10_000, 10, 12), 12_200, 1e-8, '10x + 12% Spot USDC 热备盾总占用为 1.22x notional');
  near(computeSpotPerpCapitalRequired(10_000, 5, 15), 13_500, 1e-8, '5x + 15% Spot USDC 热备盾总占用为 1.35x notional');

  const m91 = computeSpotPerpCapitalMetrics({
    notional: 10_000,
    holdingHours: 72,
    perpLeverage: 10,
    spotUsdcBufferPct: 0,
    longVenue: 'hl-staked',
    longAnn: -0.0225, // HYPE 质押 +2.25%
    shortAnn: 0.1095, // HYPE 永续空 +10.95% -> 合计毛年化 13.20%
    costBps: 0,
    netUsd: 10_000 * 0.1320 * (72 / 8760),
  });
  near(m91.capitalEfficiencyPct, 90.91, 1e-2);
  near(m91.spotSharePct, 90.91, 1e-2);
  near(m91.perpMarginSharePct, 9.09, 1e-2);
  near(m91.bufferSharePct, 0, 1e-6);
  near(m91.netCapitalApr, 0.1320 / 1.10, 1e-6, '13.20% / 1.10 = 12.0000% 精确净资本年化');

  // 含 12% Spot USDC 热备盾与真实 Taker 往返摩擦（现货 4bp 点差 + 2*7bp 费 = 18bp；HL 永续 4bp 点差 + 2*4.5bp 费 = 13bp；额外滑点 2bp -> 共 33bp）
  const snap = buildFundingArbSnapshot({
    now: NOW,
    monitorRunning: true,
    monitorQuotes: [
      makePerpQuote({
        exchange: 'hyperliquid',
        symbol: 'HYPE',
        base: 'HYPE',
        quoteCurrency: 'USDC',
        fundingRate: 0.5475 / 8760, // +54.75% APR（日均 15bp）
        fundingIntervalHours: 1,
        bid: 24.995,
        ask: 25.005, // 4.00 bp
        mark: 25.0,
        takerFeeRate: 0.00045, // 4.50 bp
      }),
      makePerpQuote({
        exchange: 'hyperliquid',
        symbol: 'BTC',
        base: 'BTC',
        quoteCurrency: 'USDC',
        fundingRate: 0.15 / 8760,
        fundingIntervalHours: 1,
        bid: 94_995,
        ask: 95_005,
        mark: 95_000,
      }),
      // 负费率永续空腿（-15% APR）：验证 hl-spot 仍强制固定为 longVenue，绝不出现“做空 hl-spot”
      makePerpQuote({
        exchange: 'hyperliquid',
        symbol: 'SOL',
        base: 'SOL',
        quoteCurrency: 'USDC',
        fundingRate: -0.15 / 8760,
        fundingIntervalHours: 1,
        bid: 189.95,
        ask: 190.05,
        mark: 190.0,
      }),
    ],
    hlSpotQuotes: parsedQuotes,
    stakedHypeAprPct: 2.25,
  });

  const { allPairs } = buildAllCandidatePairs(snap, {
    ...DEFAULT_FUNDING_ARB_QUERY,
    now: NOW,
    notional: 10_000,
    holdingHours: 72,
    perpLeverage: 10,
    spotUsdcBufferPct: 12,
    slippageBps: 2,
  });

  // 方向不变量核查：绝不存在 hl-spot <-> hl-staked 自配对，也绝不存在 shortVenue 为 hl-spot / hl-staked 的荒谬反向对
  assert.equal(
    allPairs.some(r => r.shortVenue === 'hl-spot' || r.shortVenue === 'hl-staked'),
    false,
    'hl-spot / hl-staked 严禁出现在空头腿（shortVenue）',
  );
  const solPair = allPairs.find(r => r.symbol === 'SOL')!;
  assert.equal(solPair.longVenue, 'hl-spot', '即便永续资金费为负（-15%），现货腿也必须固定为做多腿');
  assert.equal(solPair.shortVenue, 'hyperliquid');
  assert.ok(solPair.netAnn < 0);

  // HYPE 现货（0% 费率）vs 质押（+2.25% 收益）精确对比
  const hypeSpotRow = allPairs.find(r => r.symbol === 'HYPE' && r.longVenue === 'hl-spot')!;
  const hypeStakedRow = allPairs.find(r => r.symbol === 'HYPE' && r.longVenue === 'hl-staked')!;
  assert.equal(hypeSpotRow.longAnn, 0);
  near(hypeStakedRow.longAnn, -0.0225, 1e-6);
  near(hypeStakedRow.netAnn - hypeSpotRow.netAnn, 0.0225, 1e-6);

  // 10,000 * (1 + 1/10 + 0.12) = $12,200 资本占用
  near(hypeStakedRow.economics.capitalUsd, 12_200, 1e-6);
  near(hypeStakedRow.spotPerpMetrics!.capitalRequiredUsd, 12_200, 1e-6);
  // netAnn = 0.5475 + 0.0225 = 0.5700；costBps = (4 + 2*7) + (4 + 2*4.5) + 2 = 33 bp
  near(hypeStakedRow.economics.costBps, 33, 1e-6);
  const expectedHoldNetUsd = 10_000 * (0.5700 * (72 / 8760) - 33 / 10_000);
  assert.ok(expectedHoldNetUsd > 0);
  near(hypeStakedRow.economics.netUsd, expectedHoldNetUsd, 1e-6);
  const expectedNetCapApr = (expectedHoldNetUsd / 12_200) * (8760 / 72);
  near(hypeStakedRow.spotPerpMetrics!.netCapitalApr, expectedNetCapApr, 1e-6);

  // 更优腿推荐同样不得推荐做空 hl-spot 或 hl-staked
  const hypeLegs = snap.byAsset.get('crypto:HYPE')!;
  const better = evaluateBetterLegRecommendation(
    hypeLegs.find(l => l.venue === 'hl-spot')!,
    hypeLegs.find(l => l.venue === 'hyperliquid')!,
    hypeLegs,
    { now: NOW, window: '24h', execMode: 'taker', varTier: '1k', minLiftAnn: 0.01 },
  );
  assert.ok(better);
  assert.equal(better!.targetLongVenue, 'hl-staked', '更优腿可推荐从 hl-spot 升级到 hl-staked 做多');
  assert.notEqual(better!.targetShortVenue, 'hl-spot');
  assert.notEqual(better!.targetShortVenue, 'hl-staked');
});

test('策略 5A（50/50 双 DEX 空单抗 ADL 分仓边界）：$50k 阈值边界、加权净年化与单腿摩擦不重计、OI/盘口不足拦截', async () => {
  const spotInputs: HlSpotQuoteInput[] = [
    { symbol: 'UETH', bid: 3199.5, ask: 3200.5, mark: 3200, updatedAt: NOW - 1_000, volume24hUsd: 80_000_000 },
  ];
  const feed = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => spotInputs,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makePerpQuote({
          exchange: 'hyperliquid',
          symbol: 'ETH',
          base: 'ETH',
          quoteCurrency: 'USDC',
          fundingRate: 0.24 / 8760, // +24.0% APR
          fundingIntervalHours: 1,
          bid: 3199.8,
          ask: 3200.2, // 1.25 bp
          mark: 3200,
          takerFeeRate: 0.00045, // 4.5 bp
        }),
        makePerpQuote({
          exchange: 'lighter',
          symbol: 'ETH',
          base: 'ETH',
          quoteCurrency: 'USDC',
          fundingRate: 0.18 / 8760, // +18.0% APR
          fundingIntervalHours: 1,
          bid: 3199.6,
          ask: 3200.4, // 2.50 bp
          mark: 3200,
          takerFeeRate: 0, // 0 bp
        }),
      ],
    }),
    log: () => {},
  });

  try {
    // 1) 名义 $49,999 < 默认 $50,000 门槛 -> 不输出分仓方案
    const below = await feed.detailView('crypto:ETH', {
      longVenue: 'hl-spot',
      shortVenue: 'hyperliquid',
      notional: 49_999,
      hours: 72,
      perpLeverage: 10,
      spotUsdcBufferPct: 12,
    });
    assert.equal(below.adlSplitPlan, null, '$49,999 低于 $50,000 默认门槛时不得触发双所分仓建议');

    // 2) 名义恰好等于 $50,000 门槛 -> 输出 50/50 双 DEX（$25,000 HL + $25,000 Lighter）分仓方案
    const atThreshold = await feed.detailView('crypto:ETH', {
      longVenue: 'hl-spot',
      shortVenue: 'hyperliquid',
      notional: 50_000,
      hours: 72,
      slippageBps: 2,
      perpLeverage: 10,
      spotUsdcBufferPct: 12,
    });
    const plan = atThreshold.adlSplitPlan!;
    assert.ok(plan, '$50,000 达到门槛且 HL 与 Lighter 均有流动性时必须输出 50/50 分仓方案');
    assert.equal(plan.splitRatioLabel, '50/50');
    assert.equal(plan.longVenue, 'hl-spot');
    assert.equal(plan.hlLeg.venue, 'hyperliquid');
    assert.equal(plan.hlLeg.weightPct, 50);
    assert.equal(plan.hlLeg.notionalUsd, 25_000);
    assert.equal(plan.lighterLeg.venue, 'lighter');
    assert.equal(plan.lighterLeg.weightPct, 50);
    assert.equal(plan.lighterLeg.notionalUsd, 25_000);
    // 加权毛净年化 = 0.5 * 24% + 0.5 * 18% = +21.0%
    near(plan.weightedNetAnn, 0.21, 1e-6);
    // 综合摩擦：多腿 100% 计一次 (3.13 + 14 = 17.13 bp) + 0.5 * HL 空腿 (1.25 + 9 = 10.25 bp) + 0.5 * Lighter 空腿 (2.50 + 0 = 2.50 bp) + 2 bp 滑点 = 25.51 bp
    near(plan.weightedRoundTripBps, 17.13 + 0.5 * 10.25 + 0.5 * 2.5 + 2, 0.02);
    // 91/9 期现资本分母 = 1 + 0.10 + 0.12 = 1.22
    near(plan.weightedNetCapitalApr, plan.weightedNetAprAfterCost! / 1.22, 1e-5);

    // 3) 组合分配器 allocateFunding / buildPortfolioAdlSplits 同步输出 50/50 分仓，且调高门槛至 $80,000 后自动隐藏
    const state50k = feed.stateView({ viewMode: 'allPairs', notional: 50_000, holdingHours: 72 });
    const budgets: FundingBudget[] = [
      { id: 'b-spot', label: 'HL Spot', venue: 'hl-spot', native: false, budget: '100000', notionalLimit: '100000', blocked: [] },
      { id: 'b-hl', label: 'HL Perp', venue: 'hyperliquid', native: false, budget: '100000', notionalLimit: '100000', blocked: [] },
      { id: 'b-lt', label: 'Lighter', venue: 'lighter', native: false, budget: '100000', notionalLimit: '100000', blocked: [] },
    ];
    const alloc50k = allocateFunding(state50k.rows, budgets, state50k.query, 4, true, NOW);
    assert.equal(alloc50k.adlSplits.length, 1);
    assert.equal(alloc50k.adlSplits[0]!.symbol, 'ETH');
    near(alloc50k.adlSplits[0]!.weightedNetAnn, 0.21, 1e-6);

    const splitsHighTh = buildPortfolioAdlSplits(state50k.rows, { ...state50k.query, adlSplitMinUsd: 80_000 }, NOW);
    assert.equal(splitsHighTh.length, 0, '单标的名义低于自定义门槛 $80,000 时不输出分仓');

    // 4) 流动性边界失败路径：任一空腿 OI 小于半仓名义（$20,000 < $25,000）、24h 量为 0、缺盘口或休市时严禁推荐分仓
    const baseSplitInput = {
      assetKey: 'crypto:ETH',
      symbol: 'ETH',
      notional: 50_000,
      holdingHours: 72,
      execMode: 'taker' as const,
      slippageBps: 2,
      longLeg: {
        venue: 'hl-spot', venueName: 'HL Spot', contractSymbol: 'UETH/USDC', annualized: 0,
        marketStatus: 'open' as const, scaled: false, bid: 3199.5, ask: 3200.5, spreadBps: 3.13, takerFeeBps: 7,
        volume24hUsd: 50_000_000, openInterestUsd: null,
      },
      hlShortLeg: {
        venue: 'hyperliquid', venueName: 'Hyperliquid', contractSymbol: 'ETH', annualized: 0.24,
        marketStatus: 'open' as const, scaled: false, bid: 3199.8, ask: 3200.2, spreadBps: 1.25, takerFeeBps: 4.5,
        volume24hUsd: 120_000_000, openInterestUsd: 80_000_000,
      },
      lighterShortLeg: {
        venue: 'lighter', venueName: 'Lighter', contractSymbol: 'ETH', annualized: 0.18,
        marketStatus: 'open' as const, scaled: false, bid: 3199.6, ask: 3200.4, spreadBps: 2.50, takerFeeBps: 0,
        volume24hUsd: 40_000_000, openInterestUsd: 30_000_000,
      },
    };
    assert.ok(buildDualDexAdlSplitPlan(baseSplitInput));
    assert.equal(
      buildDualDexAdlSplitPlan({
        ...baseSplitInput,
        lighterShortLeg: { ...baseSplitInput.lighterShortLeg, openInterestUsd: 24_999 }, // < $25,000 半仓
      }),
      null,
      'Lighter OI 小于半仓金额时不得推荐 50/50 分仓',
    );
    assert.equal(
      buildDualDexAdlSplitPlan({
        ...baseSplitInput,
        hlShortLeg: { ...baseSplitInput.hlShortLeg, volume24hUsd: 0 },
      }),
      null,
      '24h 成交量为 0 时不得推荐分仓',
    );
    assert.equal(
      buildDualDexAdlSplitPlan({
        ...baseSplitInput,
        lighterShortLeg: { ...baseSplitInput.lighterShortLeg, bid: null, spreadBps: null },
      }),
      null,
      '缺失实时盘口买卖一档时不得推荐分仓',
    );
    assert.equal(
      buildDualDexAdlSplitPlan({
        ...baseSplitInput,
        hlShortLeg: { ...baseSplitInput.hlShortLeg, depthInsufficient: true },
      }),
      null,
      '深度核验已证实半仓容量不足时不得推荐分仓',
    );
  } finally {
    feed.close();
  }
});

test('前后端参数校验一致（HTTP 路由 vs funding-arb-form）：策略枚举、期现杠杆/热备边界与禁止做空现货腿', async () => {
  const feed = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => [{ symbol: 'HYPE', bid: 24.99, ask: 25.01, mark: 25.0, updatedAt: NOW - 1_000 }],
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makePerpQuote({ exchange: 'hyperliquid', symbol: 'HYPE', base: 'HYPE', fundingRate: 0.20 / 8760 }),
      ],
    }),
    log: () => {},
  });

  const router = registerModuleHttp([
    fundingArbHttp({
      fundingIssues: q => feed.fundingIssues(q),
      retryFunding: b => feed.retryFunding(b),
      state: (q, opts) => feed.stateView(q, opts),
      detail: (k, opts) => feed.detailView(k, opts),
      refresh: s => feed.refreshNow(s),
      saveWatchlist: i => feed.saveWatchlist(i),
      deleteWatchlist: id => feed.deleteWatchlist(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: b => feed.saveAlerts(b),
      testAlert: () => feed.testAlert(),
    }),
  ]);

  async function callHttp(method: 'GET' | 'POST', pathWithQuery: string, body?: unknown) {
    const url = new URL(`http://127.0.0.1${pathWithQuery}`);
    const matched = router.match(method, url.pathname);
    assert.ok(matched, `未匹配到路由 ${method} ${url.pathname}`);
    const reply = await matched.handle({
      method,
      url,
      params: matched.params,
      access: 'session',
      sessionId: 'test-session',
      signal: new AbortController().signal,
      readJson: async () => body,
      guardReply: () => {},
    });
    assert.ok(!('kind' in reply) || reply.kind === undefined || reply.kind === 'json');
    return reply as { status: number; body: unknown };
  }

  try {
    // 1) 默认值不污染既有查询串，非默认策略参数精确双向编码与本机偏好持久化还原
    const defaultUrl = new URL(`http://127.0.0.1${buildFundingArbStatePath({})}`);
    assert.equal(defaultUrl.searchParams.get('strategy'), null);
    assert.equal(defaultUrl.searchParams.get('perpLeverage'), null);
    assert.equal(defaultUrl.searchParams.get('spotUsdcBufferPct'), null);

    const customUrl = buildFundingArbStatePath({
      strategy: 'spotPerp',
      perpLeverage: 8,
      spotUsdcBufferPct: 15,
      stakedHypeAprPct: 3.1,
      adlSplitMinUsd: 60_000,
      notional: 20_000,
    });
    const okState = await callHttp('GET', customUrl);
    assert.equal(okState?.status, 200);
    const stateBody = okState?.body as { query: FundingArbStateQuery; rows: Array<{ longVenue: string; spotPerpMetrics: { perpLeverage: number; spotUsdcBufferPct: number; stakedYieldAnn: number } }> };
    assert.equal(stateBody.query.strategy, 'spotPerp');
    assert.equal(stateBody.query.perpLeverage, 8);
    assert.equal(stateBody.query.spotUsdcBufferPct, 15);
    assert.equal(stateBody.rows.length, 1); // bestPerAsset 选出 hl-staked
    assert.equal(stateBody.rows[0]!.longVenue, 'hl-staked');
    near(stateBody.rows[0]!.spotPerpMetrics.stakedYieldAnn, 0.031, 1e-6, 'HTTP stakedHypeAprPct 动态覆盖实时生效');

    const prefs = parseFundingArbPrefs({
      strategy: 'varZeroRwa',
      perpLeverage: 12,
      spotUsdcBufferPct: 18,
      stakedHypeAprPct: 2.8,
      adlSplitMinUsd: 75_000,
    });
    assert.equal(prefs.strategy, 'varZeroRwa');
    assert.equal(prefs.perpLeverage, 12);
    assert.equal(prefs.spotUsdcBufferPct, 18);
    assert.equal(prefs.stakedHypeAprPct, 2.8);
    assert.equal(prefs.adlSplitMinUsd, 75_000);

    // 2) 逐项核对前后端合法边界与非法越界输入（必须两侧同放行、同拒绝 400）
    const validCases = [
      { strategy: 'all', perpLeverage: FUNDING_ARB_STRATEGY_BOUNDS.perpLeverage.min, spotUsdcBufferPct: 0, stakedHypeAprPct: 0, adlSplitMinUsd: 1_000 },
      { strategy: 'dualPositive', perpLeverage: FUNDING_ARB_STRATEGY_BOUNDS.perpLeverage.max, spotUsdcBufferPct: 100, stakedHypeAprPct: 50, adlSplitMinUsd: 10_000_000 },
      { strategy: 'varZeroRwa', perpLeverage: FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage },
      { strategy: 'spotPerp', spotUsdcBufferPct: 12.5 },
    ] as const;

    for (const c of validCases) {
      const fe = validateFundingArbStrategyForm(c);
      assert.equal(fe.ok, true, `前端应接受合法参数 ${JSON.stringify(c)}`);
      const pairs: [string, string][] = Object.entries(c).map(([k, v]) => [k, String(v)]);
      const qs = new URLSearchParams(pairs).toString();
      const be = await callHttp('GET', `/api/funding-arb/state?${qs}`);
      assert.equal(be?.status, 200, `后端应接受合法参数 ${JSON.stringify(c)}`);
    }

    const invalidCases = [
      { strategy: 'unknownStrategy' },
      { perpLeverage: 0 },
      { perpLeverage: -5 },
      { perpLeverage: 51 },
      { perpLeverage: 'abc' },
      { spotUsdcBufferPct: -0.1 },
      { spotUsdcBufferPct: 100.1 },
      { stakedHypeAprPct: -1 },
      { stakedHypeAprPct: 55 },
      { adlSplitMinUsd: 500 },
      { adlSplitMinUsd: 20_000_000 },
    ] as const;

    for (const c of invalidCases) {
      const fe = validateFundingArbStrategyForm(c);
      assert.equal(fe.ok, false, `前端必须拒绝越界参数 ${JSON.stringify(c)}`);
      const pairs: [string, string][] = Object.entries(c).map(([k, v]) => [k, String(v)]);
      const qs = new URLSearchParams(pairs).toString();
      await assert.rejects(
        () => callHttp('GET', `/api/funding-arb/state?${qs}`),
        (err: { status?: number }) => err?.status === 400,
        `后端 /state 必须以 400 拒绝越界参数 ${JSON.stringify(c)}`,
      );
      if (!('strategy' in c)) {
        await assert.rejects(
          () => callHttp('GET', `/api/funding-arb/detail?assetKey=crypto:HYPE&${qs}`),
          (err: { status?: number }) => err?.status === 400,
          `后端 /detail 必须以 400 拒绝越界参数 ${JSON.stringify(c)}`,
        );
      }
    }

    // 3) 自选与详情前后端一致禁止将 hl-spot / hl-staked 选作空头腿，允许作为做多腿
    const validSpotWatchDraft = draftFromOpportunity({
      assetKey: 'crypto:HYPE',
      symbol: 'HYPE',
      longVenue: 'hl-staked',
      shortVenue: 'hyperliquid',
    });
    const feWatchOk = parseWatchlistDraft(validSpotWatchDraft);
    assert.equal(feWatchOk.ok, true);
    if (feWatchOk.ok) {
      const beWatchOk = await callHttp('POST', '/api/funding-arb/watchlist/save', feWatchOk.body);
      assert.equal(beWatchOk?.status, 200);
    }

    for (const badShort of ['hl-spot', 'hl-staked'] as const) {
      const feBad = parseWatchlistDraft({
        ...validSpotWatchDraft,
        longVenue: 'hyperliquid',
        shortVenue: badShort,
      });
      assert.equal(feBad.ok, false, `前端自选校验必须拒绝空头腿 ${badShort}`);
      await assert.rejects(
        () => callHttp('POST', '/api/funding-arb/watchlist/save', {
          assetKey: 'crypto:HYPE',
          longVenue: 'hyperliquid',
          shortVenue: badShort,
        }),
        (err: { status?: number }) => err?.status === 400,
        `后端自选保存必须以 400 拒绝空头腿 ${badShort}`,
      );
      const badDetail = await callHttp('GET', buildFundingArbDetailPath({
        assetKey: 'crypto:HYPE',
        longVenue: 'hyperliquid',
        shortVenue: badShort,
      }));
      assert.equal(badDetail?.status, 400, `后端详情查询必须以 400 拒绝空头腿 ${badShort}`);
    }
  } finally {
    feed.close();
  }
});

test('R3 复核回归 [P1-2]：portfolio-allocation 期现合成腿 BigInt 缩放精度（L208）与 estimates=true 组合分配闭环', () => {
  const feed = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => [
      { symbol: 'HYPE', bid: 24.995, ask: 25.005, mark: 25.0, updatedAt: NOW - 1_000, volume24hUsd: 120_000_000 },
    ],
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makePerpQuote({
          exchange: 'hyperliquid',
          symbol: 'HYPE',
          base: 'HYPE',
          quoteCurrency: 'USDC',
          fundingRate: 0.65 / 8760, // +65% APR，72h 扣摩擦净收益显著为正
          fundingIntervalHours: 1,
          bid: 24.995,
          ask: 25.005,
          mark: 25.0,
          takerFeeRate: 0.00045,
        }),
      ],
    }),
    log: () => {},
  });

  try {
    const state = feed.stateView({
      viewMode: 'allPairs',
      notional: 10_000,
      holdingHours: 72,
      perpLeverage: 10,
      spotUsdcBufferPct: 12,
      slippageBps: 2,
    });
    assert.ok(state.rows.length >= 1);

    // 1) 按单账户真实职责拆分：合成现货户 $10,000 * (1 + 12/100) = $11,200，配对永续空头户 $10,000 / 10 = $1,000（合计 $12,200，消除双计）
    const exactBudgets: FundingBudget[] = [
      { id: 'b-staked', label: 'HL Staked', venue: 'hl-staked', native: false, budget: '11200', notionalLimit: '50000', blocked: [] },
      { id: 'b-hl', label: 'HL Perp', venue: 'hyperliquid', native: false, budget: '1000', notionalLimit: '50000', blocked: [] },
    ];
    const allocExact = allocateFunding(state.rows, exactBudgets, state.query, 4, true, NOW);
    assert.equal(allocExact.limits[0], 1, '$11,200 现货户预算恰好算得 1 个 100%现+12%盾槽位');
    assert.equal(allocExact.limits[1], 1, '$1,000 永续户预算按 perpLeverage=10x 恰好算得 1 个配对空头槽位');
    assert.deepEqual(allocExact.capitalUsed, [11_200, 1_000]);
    assert.equal(allocExact.allocations.length, 1, 'estimates=true 下应成功分配 hl-staked <-> hyperliquid 期现套利对');
    assert.equal(allocExact.allocations[0]!.row.longVenue, 'hl-staked');
    assert.equal(allocExact.allocations[0]!.row.shortVenue, 'hyperliquid');
    assert.equal(allocExact.allocations[0]!.canDraft, false, '未核实多档深度的期现合成腿绝不可开放原生自动下单草稿');

    // 2) 差 $0.01 不足单户职责本金时（现货 $11,199.99 < $11,200 或空头 $999.99 < $1,000）必须严格为 0 槽位、0 分配（失败路径）
    const shortBudgets: FundingBudget[] = [
      { id: 'b-staked', label: 'HL Staked', venue: 'hl-staked', native: false, budget: '11199.99', notionalLimit: '50000', blocked: [] },
      { id: 'b-hl', label: 'HL Perp', venue: 'hyperliquid', native: false, budget: '15000', notionalLimit: '50000', blocked: [] },
    ];
    const allocShort = allocateFunding(state.rows, shortBudgets, state.query, 4, true, NOW);
    assert.equal(allocShort.limits[0], 0);
    assert.equal(allocShort.allocations.length, 0);

    // 3) 预算 $22,400 且名义上限 $25,000 时应算得 2 槽位；关闭 estimates=false 时未核实深度的期现腿不进入实盘已核实分配
    const doubleBudgets: FundingBudget[] = [
      { id: 'b-staked', label: 'HL Staked', venue: 'hl-staked', native: false, budget: '22400', notionalLimit: '25000', blocked: [] },
      { id: 'b-hl', label: 'HL Perp', venue: 'hyperliquid', native: false, budget: '30000', notionalLimit: '25000', blocked: [] },
    ];
    const allocVerifiedOnly = allocateFunding(state.rows, doubleBudgets, state.query, 4, false, NOW);
    assert.equal(allocVerifiedOnly.limits[0], 2);
    assert.equal(allocVerifiedOnly.allocations.length, 0, 'estimates=false 仅接纳 depthStatus=verified 组合');
  } finally {
    feed.close();
  }
});

test('R3 复核回归 [P1-4]：详情页期现做多腿切空腿为做多时自动避开同所冲突，且后端支持单边指定腿过滤不报 400', async () => {
  // 场景 A：多永续场所（hl-staked, hl-spot, lighter, hyperliquid）
  const feedMulti = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => [{ symbol: 'HYPE', bid: 24.99, ask: 25.01, mark: 25.0, updatedAt: NOW - 1_000 }],
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makePerpQuote({ exchange: 'lighter', symbol: 'HYPE', base: 'HYPE', fundingRate: 0.14 / 8760, takerFeeRate: 0 }),
        makePerpQuote({ exchange: 'hyperliquid', symbol: 'HYPE', base: 'HYPE', fundingRate: 0.28 / 8760 }),
      ],
    }),
    log: () => {},
  });

  // 场景 B：仅单永续场所 + 合成现货腿（hl-staked, hl-spot, hyperliquid）
  const feedSinglePerp = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => [{ symbol: 'HYPE', bid: 24.99, ask: 25.01, mark: 25.0, updatedAt: NOW - 1_000 }],
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makePerpQuote({ exchange: 'hyperliquid', symbol: 'HYPE', base: 'HYPE', fundingRate: 0.28 / 8760 }),
      ],
    }),
    log: () => {},
  });

  const makeHttpCaller = (f: ReturnType<typeof createFundingArbFeed>) => {
    const router = registerModuleHttp([
      fundingArbHttp({
        fundingIssues: q => f.fundingIssues(q),
        retryFunding: b => f.retryFunding(b),
        state: (q, opts) => f.stateView(q, opts),
        detail: (k, opts) => f.detailView(k, opts),
        refresh: s => f.refreshNow(s),
        saveWatchlist: i => f.saveWatchlist(i),
        deleteWatchlist: id => f.deleteWatchlist(id),
        alertsView: () => f.alertsView(),
        saveAlerts: b => f.saveAlerts(b),
        testAlert: () => f.testAlert(),
      }),
    ]);
    return async (pathWithQuery: string) => {
      const url = new URL(`http://127.0.0.1${pathWithQuery}`);
      const matched = router.match('GET', url.pathname)!;
      return matched.handle({
        method: 'GET',
        url,
        params: matched.params,
        access: 'session',
        sessionId: 'test-session',
        signal: new AbortController().signal,
        readJson: async () => undefined,
        guardReply: () => {},
      }) as Promise<{ status: number; body: { selectedPair: { longVenue: string; shortVenue: string } | null } }>;
    };
  };

  try {
    const callMulti = makeHttpCaller(feedMulti);
    const initial = await feedMulti.detailView('crypto:HYPE', {
      longVenue: 'hl-staked',
      shortVenue: 'hyperliquid',
    });
    assert.equal(initial.selectedPair?.longVenue, 'hl-staked');
    assert.equal(initial.selectedPair?.shortVenue, 'hyperliquid');

    // 1) 当前 activeLong='hl-staked', activeShort='hyperliquid'，点击将 'hyperliquid' 设为做多腿
    const pickedMulti = resolveDetailLegPick({
      side: 'long',
      venue: 'hyperliquid',
      activeLong: 'hl-staked',
      activeShort: 'hyperliquid',
      availableVenues: initial.legs.map(l => l.venue),
    });
    assert.deepEqual(pickedMulti, { longVenue: 'hyperliquid', shortVenue: 'lighter' }, '自动切换空腿至另一非现货场所 lighter');
    const respMulti = await callMulti(buildFundingArbDetailPath({
      assetKey: 'crypto:HYPE',
      longVenue: pickedMulti!.longVenue,
      shortVenue: pickedMulti!.shortVenue,
    }));
    assert.equal(respMulti.status, 200);
    assert.equal(respMulti.body.selectedPair?.longVenue, 'hyperliquid');
    assert.equal(respMulti.body.selectedPair?.shortVenue, 'lighter');

    // 2) 后端单边传参（仅传 longVenue='hyperliquid' 或仅传 shortVenue='lighter'）均严格按指定腿过滤不忽略
    const singleLongResp = await callMulti(buildFundingArbDetailPath({
      assetKey: 'crypto:HYPE',
      longVenue: 'hyperliquid',
      shortVenue: null,
    }));
    assert.equal(singleLongResp.status, 200);
    assert.equal(singleLongResp.body.selectedPair?.longVenue, 'hyperliquid');
    assert.equal(singleLongResp.body.selectedPair?.shortVenue, 'lighter');

    const singleShortResp = await callMulti(buildFundingArbDetailPath({
      assetKey: 'crypto:HYPE',
      longVenue: null,
      shortVenue: 'lighter',
      hours: 168,
    }));
    assert.equal(singleShortResp.status, 200);
    assert.equal(singleShortResp.body.selectedPair?.longVenue, 'hl-staked');
    assert.equal(singleShortResp.body.selectedPair?.shortVenue, 'lighter');

    // 3) 极端边界（仅 1 家永续 + 合成现货腿）：切换 hyperliquid 为做多时无合法空腿，shortVenue 置 null，请求返回 200 且 selectedPair=null（绝不发同场所 400，也绝不静默回退到 hl-staked 造成下拉框失步）
    const callSinglePerp = makeHttpCaller(feedSinglePerp);
    const initSinglePerp = await feedSinglePerp.detailView('crypto:HYPE');
    const pickedSinglePerp = resolveDetailLegPick({
      side: 'long',
      venue: 'hyperliquid',
      activeLong: 'hl-staked',
      activeShort: 'hyperliquid',
      availableVenues: initSinglePerp.legs.map(l => l.venue),
    });
    assert.deepEqual(pickedSinglePerp, { longVenue: 'hyperliquid', shortVenue: null });
    const respSinglePerp = await callSinglePerp(buildFundingArbDetailPath({
      assetKey: 'crypto:HYPE',
      longVenue: pickedSinglePerp!.longVenue,
      shortVenue: pickedSinglePerp!.shortVenue,
    }));
    assert.equal(respSinglePerp.status, 200);
    assert.equal(respSinglePerp.body.selectedPair, null);
  } finally {
    feedMulti.close();
    feedSinglePerp.close();
  }
});
