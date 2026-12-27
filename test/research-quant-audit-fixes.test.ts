import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { calculateDailyChanges, type ChangeSnapshot } from '../src/asset/daily-changes.ts';
import { computeHyperLendHypeDelta } from '../src/asset/sources/hyperevm-hyperlend.ts';
import {
  computeSpotToPerpTopUp,
  createSpotShieldGuardian,
  readHyperCoreSpotShield,
  type SpotShieldAlertDispatch,
  type TrackedSpotShieldWallet,
} from '../src/asset/spot-shield-guardian.ts';
import { CAP_YT_CAMPAIGN } from '../src/cap-yt/contracts.ts';
import { buildCapYtSnapshot, type CapYtCampaignInput, type CapYtMarketInput } from '../src/cap-yt/model.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import { solveMultiLegFundingArb } from '../src/funding-arb/multi-leg-solver.ts';
import { MULTI_LEG_BOOK_TIME_BIAS, type MultiLegSampleSeries } from '../src/funding-arb/multi-leg-types.ts';
import {
  accountSlotCapitalUsd,
  allocateFunding,
  fundingSlotRole,
  type FundingBudget,
} from '../src/funding-arb/portfolio-allocation.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { computeSpotPerpCapitalRequired } from '../src/funding-arb/strategies.ts';
import {
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_VENUES,
  type FundingArbMarketSnapshot,
  type FundingArbVenueHealth,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
} from '../src/funding-arb/types.ts';
import {
  black76Price,
  buildCurrencyMetrics,
  normalCdf,
  solveBlack76ImpliedVol,
  type IvBookRow,
  type IvDvolCandle,
  type IvInstrumentMeta,
} from '../src/options/iv-math.ts';
import { createOptionsIvMonitor, type DeribitIvSource } from '../src/options/iv-monitor.ts';

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

test('#42 P1-3：portfolio-allocation 按单账户职责拆分期现与永续空头槽位本金，消除保证金双计', () => {
  const params = {
    notional: 10_000,
    holdingHours: 72,
    leverage: 5,
    bufferPct: 20,
    slippageBps: 2,
    perpLeverage: 10,
    spotUsdcBufferPct: 12,
  };

  // 1) 手算单槽本金核验：
  // - 合成现货户：10000 * (1 + 12/100) = 11,200 USD
  // - 配对永续空头户：10000 / 10 = 1,000 USD（缺省 perpLeverage 时回退通用 leverage=5 -> 2,000 USD）
  // - 普通永续双腿单户：10000 / 5 * (1 + 20/100) = 2,400 USD
  // - 现货户 + 配对空头户 = 11,200 + 1,000 = 12,200 === computeSpotPerpCapitalRequired(10000, 10, 12)
  assert.equal(fundingSlotRole('hl-staked'), 'spot');
  assert.equal(fundingSlotRole('hl-spot'), 'spot');
  assert.equal(fundingSlotRole('hyperliquid', 'hl-staked'), 'spot-hedge');
  assert.equal(fundingSlotRole('hyperliquid', { pairedWithSpot: true }), 'spot-hedge');
  assert.equal(fundingSlotRole('hyperliquid', 'binance'), 'perp');

  assert.equal(accountSlotCapitalUsd('hl-staked', params), 11_200);
  assert.equal(accountSlotCapitalUsd('hl-spot', params), 11_200);
  assert.equal(accountSlotCapitalUsd('hyperliquid', params, 'hl-staked'), 1_000);
  assert.equal(accountSlotCapitalUsd('hyperliquid', params, { pairedWithSpot: true }), 1_000);
  assert.equal(accountSlotCapitalUsd('hyperliquid', params), 2_400);
  assert.ok(
    Math.abs(
      accountSlotCapitalUsd('hl-staked', params)! + accountSlotCapitalUsd('hyperliquid', params, 'hl-staked')!
        - computeSpotPerpCapitalRequired(10_000, 10, 12),
    ) < 1e-9,
  );

  const paramsWithoutPerpLev = {
    notional: 10_000,
    holdingHours: 72,
    leverage: 5,
    bufferPct: 20,
    slippageBps: 2,
  };
  assert.equal(accountSlotCapitalUsd('hyperliquid', paramsWithoutPerpLev, 'hl-staked'), 2_000);

  // 2) 组合分配器端到端复现：默认 leverage=1, bufferPct=20 下永续户仅留 $2,000 (10x 保证金 $1,000)、现货户 $11,200 时应成功分配 1 组
  const perpQuote: FundingArbRawPerpetualQuote = {
    exchange: 'hyperliquid',
    symbol: 'HYPE',
    base: 'HYPE',
    quoteCurrency: 'USDC',
    assetClass: 'crypto',
    historyIdentity: 'hyperliquid:HYPE',
    fundingRate: 0.65 / 8760,
    fundingIntervalHours: 1,
    nextFundingAt: NOW + 30 * 60_000,
    fundingAt: NOW - 2_000,
    bid: 24.995,
    ask: 25.005,
    mark: 25.0,
    bidAskAt: NOW - 1_000,
    markAt: NOW - 1_000,
    takerFeeRate: 0.00045,
    takerFeeAt: NOW - 2_000,
    takerFeeSource: null,
  };
  const feed = createFundingArbFeed({
    now: () => NOW,
    asyncHydrate: false,
    enableExternalFallback: false,
    hlSpot: () => [
      { symbol: 'HYPE', bid: 24.995, ask: 25.005, mark: 25.0, updatedAt: NOW - 1_000, volume24hUsd: 120_000_000 },
    ],
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [perpQuote],
    }),
    log: () => {},
  });

  try {
    const state = feed.stateView({
      viewMode: 'allPairs',
      notional: 10_000,
      holdingHours: 72,
      leverage: 1,
      bufferPct: 20,
      perpLeverage: 10,
      spotUsdcBufferPct: 12,
      slippageBps: 2,
    });
    const budgets: FundingBudget[] = [
      { id: 'spot-1', label: 'HL Staked', venue: 'hl-staked', native: false, budget: '11200', notionalLimit: '50000', blocked: [] },
      { id: 'perp-1', label: 'HL Perp', venue: 'hyperliquid', native: false, budget: '2000', notionalLimit: '50000', blocked: [] },
    ];
    const plan = allocateFunding(state.rows, budgets, state.query, 4, true, NOW);
    assert.equal(plan.allocations.length, 1);
    assert.deepEqual(plan.used, [1, 1]);
    assert.deepEqual(plan.capitalUsed, [11_200, 1_000]);

    // 永续空头户差 $0.01 不足 10x 保证金 ($999.99 < $1,000) 时严格不分配
    const underFundedShort = allocateFunding(state.rows, [
      budgets[0]!,
      { ...budgets[1]!, budget: '999.99' },
    ], state.query, 4, true, NOW);
    assert.equal(underFundedShort.allocations.length, 0);

    // 纯永续账户规划不含合成现货户时，limits 不得按 spot-hedge 虚增
    const purePerpState = feed.stateView({
      viewMode: 'allPairs',
      notional: 10_000,
      holdingHours: 72,
      leverage: 5,
      bufferPct: 20,
      perpLeverage: 10,
      spotUsdcBufferPct: 12,
      slippageBps: 2,
    });
    const purePerpPlan = allocateFunding([], [
      { id: 'p-a', label: 'HL A', venue: 'hyperliquid', native: false, budget: '2400', notionalLimit: '50000', blocked: [] },
      { id: 'p-b', label: 'Lighter B', venue: 'lighter', native: false, budget: '2400', notionalLimit: '50000', blocked: [] },
    ], purePerpState.query, 4, true, NOW);
    assert.deepEqual(purePerpPlan.limits, [1, 1]);
  } finally {
    feed.close();
  }
});

test('#42 P3-29：multi-leg-solver pairStdAnn 采用两遍中心化 n-1 样本标准差并与 stdNetAnn 口径一致', () => {
  const refBucket = Math.floor(NOW / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 30_000;
  const n = 96; // 24h 窗口内 96 个 15m 桶（跨度 23.75h >= 18h）

  interface Pt { bucketAt: number; annRate: number; mid: number }
  const toSeries = (pts: readonly Pt[], id: string): MultiLegSampleSeries => {
    const len = pts.length;
    const buckets = Float64Array.from(pts, p => p.bucketAt);
    const rates = Float64Array.from(pts, p => p.annRate);
    const mid = Float64Array.from(pts, p => p.mid);
    const observedOffset = new Uint32Array(len).fill(5_000);
    const bookOffset = new Uint16Array(len).fill(MULTI_LEG_BOOK_TIME_BIAS - 500);
    return {
      length: len,
      identity: id,
      books: { mid, observedOffset, bookOffset },
      at: i => buckets[i]!,
      rate: i => rates[i]!,
      lastAt: () => buckets[len - 1]!,
      lowerBound(target) {
        let lo = 0, hi = len;
        while (lo < hi) { const m = (lo + hi) >>> 1; if (buckets[m]! < target) lo = m + 1; else hi = m; }
        return lo;
      },
      upperBound(target) {
        let lo = 0, hi = len;
        while (lo < hi) { const m = (lo + hi) >>> 1; if (buckets[m]! <= target) lo = m + 1; else hi = m; }
        return lo;
      },
    };
  };

  const solBin: Pt[] = [];
  const solLt: Pt[] = [];
  const btcBin: Pt[] = [];
  const btcLt: Pt[] = [];
  let pSol = 200;
  let pBtc = 100_000;
  for (let i = 0; i < n; i++) {
    const t = refBucket - (n - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      // 高共模波动使单所多空组合获得 >50% 波动减震率
      const shock = (i % 4 < 2 ? 1 : -1) * 0.006 + (i % 2 === 0 ? 0.001 : -0.001);
      pSol *= Math.exp(1.05 * shock + (i % 3 === 0 ? 0.0004 : -0.0002));
      pBtc *= Math.exp(0.95 * shock + (i % 3 === 0 ? -0.0003 : 0.00015));
    }
    // SOL 费差在 0.40 ± 0.10 交替（n=96）：中心化平方和 = 96 * 0.01 = 0.96
    // 无偏样本标准差 = sqrt(0.96 / 95) ≈ 0.100525（旧总体标准差为 sqrt(0.96 / 96) = 0.100000）
    const solShortRate = 0.40 + (i % 2 === 0 ? 0.10 : -0.10);
    solBin.push({ bucketAt: t, annRate: 0.00, mid: pSol });
    solLt.push({ bucketAt: t, annRate: solShortRate, mid: pSol });
    // BTC 费差恒定为 0.12 - 0.10 = 0.02（零波动）
    btcLt.push({ bucketAt: t, annRate: 0.10, mid: pBtc });
    btcBin.push({ bucketAt: t, annRate: 0.12, mid: pBtc });
  }

  const mkLeg = (assetKey: string, symbol: string, venue: FundingArbVenueId, annualized: number, mid: number): FundingArbVenueLeg => ({
    assetKey,
    symbol,
    category: 'crypto',
    venue,
    contractSymbol: `${symbol}USDT`,
    quoteCurrency: venue === 'lighter' ? 'USDC' : 'USDT',
    historyIdentity: `${venue}:${symbol}`,
    listedAt: evalNow - 180 * DAY_MS,
    annualized,
    rate: (annualized * 8) / 8760,
    intervalHours: 8,
    nextFundingAt: evalNow + 2 * HOUR_MS,
    fundingAt: evalNow - 5_000,
    bid: mid * (1 - 0.0001),
    ask: mid * (1 + 0.0001),
    mark: mid,
    bidAskAt: evalNow - 1_000,
    spreadAt: evalNow - 1_000,
    markAt: evalNow - 1_000,
    spreadBps: 2,
    spread1kBps: null,
    spread100kBps: null,
    varQuotes: null,
    takerFeeBps: venue === 'lighter' ? 0 : 4,
    marketStatus: 'open',
    volume24hUsd: 80_000_000,
    openInterestUsd: 40_000_000,
    scaled: false,
  });

  const legs = [
    mkLeg('crypto:SOL', 'SOL', 'binance', 0.00, pSol),
    mkLeg('crypto:SOL', 'SOL', 'lighter', 0.50, pSol),
    mkLeg('crypto:BTC', 'BTC', 'lighter', 0.10, pBtc),
    mkLeg('crypto:BTC', 'BTC', 'binance', 0.12, pBtc),
  ];
  const byAsset = new Map<string, FundingArbVenueLeg[]>([
    ['crypto:SOL', [legs[0]!, legs[1]!]],
    ['crypto:BTC', [legs[2]!, legs[3]!]],
  ]);
  const venues: FundingArbVenueHealth[] = FUNDING_ARB_VENUES
    .filter(v => v.corePerp)
    .map(v => ({
      id: v.id,
      name: v.name,
      kind: v.kind,
      ok: v.id === 'binance' || v.id === 'lighter',
      source: 'monitor',
      count: v.id === 'binance' || v.id === 'lighter' ? 2 : 0,
      updatedAt: v.id === 'binance' || v.id === 'lighter' ? evalNow : null,
      error: null,
    }));
  const snapshot: FundingArbMarketSnapshot = {
    capturedAt: evalNow,
    monitorSource: 'monitor',
    varSource: 'none',
    venues,
    byAsset,
  };
  const seriesMap = new Map<string, MultiLegSampleSeries>([
    ['crypto:SOL\0binance', toSeries(solBin, 'bin:SOL')],
    ['crypto:SOL\0lighter', toSeries(solLt, 'lt:SOL')],
    ['crypto:BTC\0lighter', toSeries(btcLt, 'lt:BTC')],
    ['crypto:BTC\0binance', toSeries(btcBin, 'bin:BTC')],
  ]);

  const view = solveMultiLegFundingArb(snapshot, {
    legCount: 4,
    anchorSymbol: 'SOL',
    capitalUsd: 10_000,
    maxLeverage: 10,
    safetySigma: 3,
    minVolReductionPct: 25,
    holdingHours: 120,
    window: '24h',
  }, {
    now: evalNow,
    getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
  });

  assert.equal(view.rows.length, 1);
  const row = view.rows[0]!;
  const solPair = row.pairs.find(p => p.symbol === 'SOL')!;
  const btcPair = row.pairs.find(p => p.symbol === 'BTC')!;
  const expectedSampleStd = Math.round(Math.sqrt(0.96 / 95) * 1e6) / 1e6; // 0.100525 (!== 0.100000)
  assert.equal(solPair.pairStdAnn, expectedSampleStd);
  assert.equal(btcPair.pairStdAnn, 0);
  assert.equal(row.stability.maxPairStdAnn, expectedSampleStd);
  // BTC 对波动为 0 时，组合 stdNetAnn === round6((weightSharePct_SOL / 100) * sqrt(0.96 / 95))
  assert.ok(Math.abs(row.stability.stdNetAnn! - (solPair.weightSharePct / 100) * Math.sqrt(0.96 / 95)) <= 1e-4);
});

test('#42 P1-4：options/iv-monitor 按 isHourlyFresh / isBookFresh / isRvFresh 门控跨源指标与历史序列（L217）', async () => {
  let clock = NOW;
  let failHourly = false;
  let failBook = false;
  let failRv = false;
  let currentDvol = 42;
  let currentRv = 41;

  const makeBookRow = (name: string, markIv: number): IvBookRow => ({
    instrumentName: name,
    markIv,
    bidPrice: 0.04,
    askPrice: 0.042,
    midPrice: 0.041,
    markPrice: 0.041,
    underlyingPrice: 100_000,
    underlyingIndex: 'SYN.BTC',
    openInterest: 200,
    volume: 10,
    volumeUsd: 20_000,
    creationTimestamp: clock,
  });

  const source: DeribitIvSource = {
    async dvol({ resolution }) {
      const dayFloor = Math.floor(clock / DAY_MS) * DAY_MS;
      if (resolution === '1D') {
        const candles: IvDvolCandle[] = Array.from({ length: 365 }, (_, i) => ({
          time: dayFloor - (364 - i) * DAY_MS,
          open: 42,
          high: 44,
          low: 40,
          close: 42,
        }));
        return { candles, complete: true, sourceAt: clock, receivedAt: clock };
      }
      if (failHourly) throw new Error('hourly DVOL stalled');
      return {
        candles: [
          { time: clock - 24 * HOUR_MS, open: 42, high: 43, low: 41, close: 42 },
          { time: clock - HOUR_MS, open: currentDvol, high: currentDvol + 1, low: currentDvol - 1, close: currentDvol },
        ],
        complete: true,
        sourceAt: clock,
        receivedAt: clock,
      };
    },
    async rv() {
      if (failRv) throw new Error('RV stalled');
      return {
        points: [{ time: clock - HOUR_MS, value: currentRv }],
        sourceAt: clock,
        receivedAt: clock,
      };
    },
    async bookSummary(currency) {
      if (failBook) throw new Error('bookSummary stalled');
      return {
        rows: [
          makeBookRow(`${currency}-15JAN27-100000-C`, 44),
          makeBookRow(`${currency}-15JAN27-100000-P`, 44),
          makeBookRow(`${currency}-25APR27-100000-C`, 50),
          makeBookRow(`${currency}-25APR27-100000-P`, 50),
        ],
        sourceAt: clock,
        receivedAt: clock,
      };
    },
    async instruments(currency) {
      const frontExp = NOW + 15 * DAY_MS;
      const farExp = NOW + 120 * DAY_MS;
      return {
        rows: [
          { instrumentName: `${currency}-15JAN27-100000-C`, strike: 100_000, optionType: 'call', expirationTimestamp: frontExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
          { instrumentName: `${currency}-15JAN27-100000-P`, strike: 100_000, optionType: 'put', expirationTimestamp: frontExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
          { instrumentName: `${currency}-25APR27-100000-C`, strike: 100_000, optionType: 'call', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
          { instrumentName: `${currency}-25APR27-100000-P`, strike: 100_000, optionType: 'put', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
        ],
        sourceAt: clock,
        receivedAt: clock,
      };
    },
  };

  const monitor = createOptionsIvMonitor({
    source,
    now: () => clock,
    staleMs: 180_000,
    log: () => {},
  });

  await monitor.refreshOnce();
  assert.equal(monitor.view('BTC', '30d').detail.dvol, 42);

  // 1) hourly DVOL 停更 2h (> staleMs)，而 RV 升至 50、期权链保持新鲜：
  // 严禁把 2h 前的 oldDvol=42（或日线缓存）与 freshRv=50 相减得出 ivMinusRv=-8.0 / iv_discount！
  failHourly = true;
  currentRv = 50;
  clock += 2 * HOUR_MS;
  await monitor.refreshOnce();
  const staleHourlyView = monitor.view('BTC', '30d');
  assert.equal(staleHourlyView.detail.stale, true);
  assert.equal(staleHourlyView.detail.dvol, null);
  assert.equal(staleHourlyView.detail.dvolChange24h, null);
  assert.equal(staleHourlyView.detail.rv, 50);
  assert.equal(staleHourlyView.detail.ivMinusRv, null);
  assert.equal(staleHourlyView.detail.ivRvRatio, null);
  assert.notEqual(staleHourlyView.detail.regime.regime, 'iv_discount');
  assert.ok(staleHourlyView.detail.straddles.every(s => s.ivVsDvol === null));
  assert.ok(staleHourlyView.detail.candidates.every(c => c.ivVsDvol === null));

  // 2) 期权链停更超过 staleMs，hourly DVOL 恢复至 58：冻结的旧期权链不得继续推进 dte 或混算 ivVsDvol
  failHourly = false;
  failBook = true;
  currentDvol = 58;
  clock += 2 * HOUR_MS;
  await monitor.refreshOnce();
  const staleBookView = monitor.view('BTC', '30d');
  assert.equal(staleBookView.detail.stale, true);
  assert.equal(staleBookView.detail.dvol, 58);
  assert.equal(staleBookView.detail.termStructure.length, 0);
  assert.equal(staleBookView.detail.straddles.length, 0);
  assert.equal(staleBookView.detail.candidates.length, 0);
  assert.equal(staleBookView.detail.spot, null);
  assert.equal(staleBookView.detail.termSummary.shape, 'unknown');

  // 3) RV 停更超过 staleMs 时，view() 的 buildHistorySeries 亦按 isRvFresh 门控，不混入陈旧 RV 曲线点
  failBook = false;
  failRv = true;
  clock += 2 * HOUR_MS;
  await monitor.refreshOnce();
  const staleRvView = monitor.view('BTC', '30d');
  assert.equal(staleRvView.detail.stale, false);
  assert.equal(staleRvView.detail.rv, null);
  assert.ok(staleRvView.detail.history.length > 0);
  assert.ok(staleRvView.detail.history.every(pt => pt.rv === null));
});

test('#42 P1-5 & P2-16：iv-math 缺失 OI/成交额保留 null（排序置于已知值之后）且 normalCdf 负尾域至 -37.5σ 零抵消', () => {
  // 1) P2-16：normalCdf(-9) A&S 7.1.26 多项式真值 ≈ 1.14519e-19（解析真值 1.12859e-19，相对误差 ~1.47%；旧实现因 1 - eps 抵消恒为 0）
  const cdfNeg9 = normalCdf(-9);
  assert.ok(cdfNeg9 > 1.10e-19 && cdfNeg9 < 1.16e-19, `normalCdf(-9)=${cdfNeg9}`);
  assert.ok(normalCdf(-20) > 0);
  assert.ok(normalCdf(-37) > 0);
  assert.equal(normalCdf(-37.5), 0);

  // 深虚值 Black-76 定价与隐含波动率反解往返（#42 P2-16：F=100000, K=160000, T=7/365, sigma=0.35 -> d1 ≈ -9.68，旧实现价格突变为 0）
  const F = 100_000;
  const K = 160_000;
  const T = 7 / 365;
  const trueSigma = 0.35;
  const deepPrice = black76Price(F, K, T, trueSigma, 'call');
  assert.ok(deepPrice !== null && deepPrice > 1e-21 && deepPrice < 1e-18, `deepPrice=${deepPrice}`);
  const solvedIv = solveBlack76ImpliedVol(deepPrice, F, K, T, 'call');
  assert.ok(solvedIv !== null && Math.abs(solvedIv - trueSigma) < 1e-8, `solvedIv=${solvedIv}`);
  const repriced = black76Price(F, K, T, solvedIv, 'call');
  assert.ok(repriced !== null && Math.abs(repriced - deepPrice) / deepPrice <= 1e-6, `repriced=${repriced}`);

  // 2) P1-5：openInterest / volumeUsd / totalOi 缺失保留 null，真实 0 保留 0，同分候选按 250 -> 0 -> null 排序
  const frontExp = NOW + 14 * DAY_MS;
  const farExp = NOW + 120 * DAY_MS;
  const instruments = new Map<string, IvInstrumentMeta>([
    ['BTC-9JAN27-100000-C', { instrumentName: 'BTC-9JAN27-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: frontExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-9JAN27-100000-P', { instrumentName: 'BTC-9JAN27-100000-P', strike: 100_000, optionType: 'put', expirationTimestamp: frontExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-25APR27-100000-C', { instrumentName: 'BTC-25APR27-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-25APR27-100000-P', { instrumentName: 'BTC-25APR27-100000-P', strike: 100_000, optionType: 'put', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-25APR27-125000-C', { instrumentName: 'BTC-25APR27-125000-C', strike: 125_000, optionType: 'call', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-25APR27-80000-P', { instrumentName: 'BTC-25APR27-80000-P', strike: 80_000, optionType: 'put', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
  ]);
  const row = (name: string, oi: number | null, volUsd: number | null): IvBookRow => ({
    instrumentName: name,
    markIv: 50,
    bidPrice: 0.05,
    askPrice: 0.052,
    midPrice: 0.051,
    markPrice: 0.051,
    underlyingPrice: 100_000,
    underlyingIndex: 'SYN.BTC',
    openInterest: oi,
    volume: oi === null ? null : 1,
    volumeUsd: volUsd,
    creationTimestamp: NOW,
  });

  const metrics = buildCurrencyMetrics({
    currency: 'BTC',
    nowMs: NOW,
    dailyDvol: [],
    hourlyDvol: [{ time: NOW - HOUR_MS, open: 50, high: 51, low: 49, close: 50 }],
    rvPoints: [],
    instruments,
    bookRows: [
      // 近月桶全部缺失 OI / volumeUsd -> 桶汇总必须为 null
      row('BTC-9JAN27-100000-C', null, null),
      row('BTC-9JAN27-100000-P', null, null),
      // 远月 ATM 跨式一侧 OI 为 null -> straddle.totalOi 必须为 null；同 markIv 候选包含 null、0、250
      row('BTC-25APR27-100000-C', null, null),
      row('BTC-25APR27-100000-P', 0, 0),
      row('BTC-25APR27-125000-C', 250, 15_000),
      row('BTC-25APR27-80000-P', null, null),
    ],
  });

  const frontTerm = metrics.termStructure.find(t => t.expiry === frontExp)!;
  assert.equal(frontTerm.openInterest, null);
  assert.equal(frontTerm.volumeUsd, null);

  assert.equal(metrics.straddles.length, 1);
  assert.equal(metrics.straddles[0]!.totalOi, null);

  const nullCand = metrics.candidates.find(c => c.instrumentName === 'BTC-25APR27-80000-P')!;
  const zeroCand = metrics.candidates.find(c => c.instrumentName === 'BTC-25APR27-100000-P')!;
  const posCand = metrics.candidates.find(c => c.instrumentName === 'BTC-25APR27-125000-C')!;
  assert.equal(nullCand.openInterest, null);
  assert.equal(nullCand.volumeUsd, null);
  assert.equal(zeroCand.openInterest, 0);
  assert.equal(zeroCand.volumeUsd, 0);
  assert.equal(posCand.openInterest, 250);

  const idxPos = metrics.candidates.indexOf(posCand);
  const idxZero = metrics.candidates.indexOf(zeroCand);
  const idxNull = metrics.candidates.indexOf(nullCand);
  assert.ok(idxPos < idxZero && idxZero < idxNull, `期望 250(${idxPos}) < 0(${idxZero}) < null(${idxNull})`);
});

test('#42 P2-17：cap-yt/model 在 !sources.positions.ok 或 positionsStatus===unavailable 时剔除自动空单并置空依赖覆盖率/锁价/对冲情景净盈亏', () => {
  const campaign: CapYtCampaignInput = {
    asOf: new Date(NOW).toISOString(),
    startMs: CAP_YT_CAMPAIGN.startMs,
    maturityMs: CAP_YT_CAMPAIGN.maturityMs,
    capTotal: 15_000_000,
    ytTotal: 20_000_000,
    holders: 400,
    cumulativeCapAllocated: 2_000_000,
  };
  const market: CapYtMarketInput = {
    ytPriceUsd: 0.04,
    ptPriceUsd: 0.96,
    syPriceUsd: 1.0,
    impliedApy: 0.12,
    underlyingApy: 0.08,
    liquidityUsd: 3_000_000,
    volume24hUsd: 400_000,
    totalTvlUsd: 20_000_000,
    capPriceUsd: 0.08,
    capPriceSource: 'Binance',
  };
  const baseInput = {
    now: NOW,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsError: '自动持仓未就绪',
    campaign,
    onchainTotalSupply: 20_500_000,
    market,
    funding: [],
    wallets: [{
      walletId: '11111111-1111-4111-8111-111111111111',
      name: '主力',
      label: '1a2b',
      unreadable: false,
      onchainYt: 1_000_000,
      eligibleYt: 1_000_000,
      accruedCap: 100_000,
      allocatedShare: 0.05,
      asOf: new Date(NOW).toISOString(),
      costUsd: 35_000,
      autoClaimedYieldUsd: 1_000,
      error: null,
    }],
    autoHedges: [{
      id: 'asset:binance:default:um:CAPUSDT',
      source: 'asset' as const,
      venue: 'Binance',
      accountName: '主户',
      symbol: 'CAPUSDT',
      qty: 250_000,
      entryPriceUsd: 0.09,
      markPriceUsd: 0.08,
      notionalUsd: 20_000,
      unrealizedPnlUsd: 2_500,
      note: 'USDⓈ-M',
      updatedAt: NOW - 130_000,
    }],
    manualHedges: [{
      id: 'manual-50k',
      venue: 'Lighter',
      qty: 50_000,
      entryPriceUsd: 0.075,
      note: '手动空单',
      updatedAt: NOW,
    }],
    storage: { degraded: false, error: null },
  };

  // 场景 A：冷启动 positionsStatus === 'unavailable'
  const unavail = buildCapYtSnapshot({
    ...baseInput,
    positionsStatus: 'unavailable',
    sources: {
      rpc: { ok: true, at: NOW, error: null },
      cap: { ok: true, at: NOW, error: null },
      pendle: { ok: true, at: NOW, error: null },
      price: { ok: true, at: NOW, error: null },
      positions: { ok: false, at: null, error: 'unavailable' },
      asset: { ok: true, at: NOW, error: null },
    },
  });
  assert.equal(unavail.hedge.positions.some(p => p.source === 'asset'), false);
  assert.equal(unavail.hedge.autoShortCap, 0);
  assert.equal(unavail.hedge.manualShortCap, 50_000);
  assert.equal(unavail.hedge.coverageAccruedPct, null);
  assert.equal(unavail.hedge.coverageExpectedPct, null);
  assert.equal(unavail.hedge.netUnhedgedCap, null);
  assert.equal(unavail.hedge.lockedCapValueUsd, null);
  assert.ok(unavail.scenarios.length > 0);
  assert.ok(unavail.scenarios.every(s => s.hedgedNetPnlUsd === null));

  // 场景 B：运行期 positionsStatus 仍传 'ok' 但 sources.positions.at 超过 90s（如 120s）失效
  const expiredPos = buildCapYtSnapshot({
    ...baseInput,
    positionsStatus: 'ok',
    positionsError: null,
    sources: {
      rpc: { ok: true, at: NOW, error: null },
      cap: { ok: true, at: NOW, error: null },
      pendle: { ok: true, at: NOW, error: null },
      price: { ok: true, at: NOW, error: null },
      positions: { ok: true, at: NOW - 120_000, error: null },
      asset: { ok: true, at: NOW, error: null },
    },
  });
  assert.equal(expiredPos.sources.positions.ok, false);
  assert.equal(expiredPos.hedge.positions.some(p => p.source === 'asset'), false);
  assert.equal(expiredPos.hedge.coverageExpectedPct, null);
  assert.equal(expiredPos.hedge.lockedCapValueUsd, null);
  assert.ok(expiredPos.scenarios.every(s => s.hedgedNetPnlUsd === null));

  // 对照场景 C：明确 unconfigured 且 sources.positions 新鲜有效时，纯手动空单仍正常计算覆盖率与情景净盈亏
  const unconfiguredOk = buildCapYtSnapshot({
    ...baseInput,
    autoHedges: [],
    positionsStatus: 'unconfigured',
    positionsError: null,
    sources: {
      rpc: { ok: true, at: NOW, error: null },
      cap: { ok: true, at: NOW, error: null },
      pendle: { ok: true, at: NOW, error: null },
      price: { ok: true, at: NOW, error: null },
      positions: { ok: true, at: NOW, error: null },
      asset: { ok: true, at: NOW, error: null },
    },
  });
  assert.equal(unconfiguredOk.hedge.lockedCapValueUsd, 3_750); // 50,000 * 0.075
  assert.ok(unconfiguredOk.hedge.coverageExpectedPct !== null && unconfiguredOk.hedge.coverageExpectedPct > 0);
  assert.ok(unconfiguredOk.scenarios[0]!.hedgedNetPnlUsd !== null);
});

test('#42 P2-23：spot-shield 识别统一账户不建议 Spot->Perp、计入 HIP-3 HYPE 空单、逐仓空腿提示 updateIsolatedMargin 且仅按本腿分配额算预计缓冲', async () => {
  const ADDR = '0xba5d9cc840745aeeeeedac5712e32f13ab8ea352';

  // 1) readHyperCoreSpotShield 并发读取 userAbstraction ('unifiedAccount') 与 HIP-3 DEX ('xyz') HYPE 空单
  const hcUnified = await readHyperCoreSpotShield(ADDR, {
    now: () => NOW,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; dex?: string };
      if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
      if (body.type === 'perpDexs') return Response.json([null, { name: 'xyz' }]);
      if (body.type === 'spotClearinghouseState') {
        return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '250000', hold: '0' }] });
      }
      if (body.type === 'clearinghouseState' && body.dex === 'xyz') {
        return Response.json({
          time: NOW - 1_000,
          withdrawable: '0',
          marginSummary: { accountValue: '250000', totalMarginUsed: '40000' },
          assetPositions: [{
            type: 'oneWay',
            position: {
              coin: 'xyz:HYPE',
              szi: '-12000',
              entryPx: '25',
              positionValue: '300000',
              liquidationPx: '27.25', // +9.00% 缓冲
              leverage: { type: 'cross', value: 10 },
            },
          }],
        });
      }
      if (body.type === 'clearinghouseState') {
        return Response.json({
          time: NOW - 1_000,
          withdrawable: '10000',
          marginSummary: { accountValue: '250000', totalMarginUsed: '50000' },
          assetPositions: [{
            type: 'oneWay',
            position: {
              coin: 'HYPE',
              szi: '-20000',
              entryPx: '25',
              positionValue: '500000',
              liquidationPx: '27.50', // +10.00% 缓冲
              leverage: { type: 'cross', value: 10 },
            },
          }],
        });
      }
      return Response.json({ delegated: '0', undelegated: '0', totalPendingWithdrawal: '0' });
    },
  });

  assert.equal(hcUnified.status, 'ok');
  if (hcUnified.status !== 'ok') return;
  assert.equal(hcUnified.data.userAbstraction, 'unifiedAccount');
  assert.equal(hcUnified.data.sharedMarginPool, true);
  // 主站 -20,000 HYPE + HIP-3 xyz -12,000 HYPE = -32,000 HYPE
  assert.equal(hcUnified.data.perpHypeSignedQty, -32_000);
  assert.equal(hcUnified.data.totalShortNotionalUsd, 800_000);
  assert.equal(hcUnified.data.tightestShortLeg?.coin, 'xyz:HYPE');

  // 统一账户下全仓空腿已共享 Spot USDC：不得建议 usdClassTransfer (Spot -> Perp)，亦不误触发 L1 划转告警
  const unifiedAdvice = computeSpotToPerpTopUp(hcUnified.data, 15);
  assert.equal(unifiedAdvice.needed, true);
  assert.equal(unifiedAdvice.recommendedTransferUsd, 0);
  assert.equal(unifiedAdvice.canCoverFromSpot, false);
  assert.equal(unifiedAdvice.projectedLiqBufferPct, 9.0);
  assert.ok(!unifiedAdvice.actionText.includes('usdClassTransfer'));
  assert.match(unifiedAdvice.actionText, /统一保证金|共享保证金池/);

  const dispatches: SpotShieldAlertDispatch[] = [];
  const guardian = createSpotShieldGuardian({ now: () => NOW, onAlert: d => { dispatches.push(d); } });
  const wallet: TrackedSpotShieldWallet = {
    accountId: 'acc-unified-01',
    name: '统一账户主仓',
    addressTail: 'a352',
    address: ADDR,
    sources: ['hyperliquid'],
  };
  const evalRes = await guardian.evaluateWallet(wallet, {
    hyperCore: hcUnified,
    hyperLend: {
      status: 'ok',
      chainId: 999,
      blockNumber: 1,
      blockTimestampMs: NOW,
      observedAt: NOW,
      account: {
        totalCollateralUsd: 1_000_000, totalDebtUsd: 0, availableBorrowsUsd: 500_000,
        currentLiquidationThresholdPct: 80, ltvPct: 75, healthFactor: null,
        hasCollateral: true, hasDebt: false, hasPosition: true, eModeCategoryId: 0, eModeActive: false,
      },
      reserves: [],
      hypeDelta: computeHyperLendHypeDelta({
        account: { totalCollateralUsd: 1_000_000, totalDebtUsd: 0, currentLiquidationThresholdPct: 80, eModeCategoryId: 0 },
        reserves: [{ symbol: 'kHYPE', isHypeCorrelated: true, suppliedQty: 32_000, totalDebtQty: 0 }],
        onchainKHypeRatio: 1,
      }),
    },
    aave: {
      ethereum: {
        status: 'ok', chainId: 1, chainKey: 'ethereum', chainLabel: 'Ethereum Aave v3',
        blockNumber: 1, blockTimestampMs: NOW, observedAt: NOW,
        account: {
          totalCollateralUsd: 0, totalDebtUsd: 0, availableBorrowsUsd: 0,
          currentLiquidationThresholdPct: 0, ltvPct: 0, healthFactor: null,
          hasCollateral: false, hasDebt: false, hasPosition: false, eModeCategoryId: 0, eModeActive: false,
        },
      },
      arbitrum: {
        status: 'ok', chainId: 42161, chainKey: 'arbitrum', chainLabel: 'Arbitrum Aave v3',
        blockNumber: 1, blockTimestampMs: NOW, observedAt: NOW,
        account: {
          totalCollateralUsd: 0, totalDebtUsd: 0, availableBorrowsUsd: 0,
          currentLiquidationThresholdPct: 0, ltvPct: 0, healthFactor: null,
          hasCollateral: false, hasDebt: false, hasPosition: false, eModeCategoryId: 0, eModeActive: false,
        },
      },
      allChainsAvailable: true,
      lowestKnownHealthFactor: null,
      lowestKnownChain: null,
      totalKnownCollateralUsd: 0,
      totalKnownDebtUsd: 0,
    },
  });
  assert.equal(dispatches.some(d => d.tier === 'L1'), false, '统一保证金全仓腿不得误发 L1 Spot->Perp 告警');
  assert.equal(evalRes.view.hypeDelta.perpHedgeMatchPct, 100, 'HIP-3 12k + 主站 20k 空单应 100% 匹配 32k HYPE 多头');

  // 2) 分离保证金下：最紧腿为 isolated（$100k 名义，8.0% -> 15% 需 $7,000）+ 另一条全仓腿（$1,000k 名义，9.0% -> 15% 需 $60,000）
  // 总需划转 $67,000，但 tightest 逐仓腿仅分配 $7,000，预计缓冲必须精确为 8.0 + 7000/100000*100 = 15.00%（旧代码虚报为 75.00%），且必须提示 updateIsolatedMargin
  const isolatedTightest = {
    coin: 'HYPE', szi: -4_000, absQty: 4_000, notionalUsd: 100_000,
    entryPx: 25, markPx: 25, liquidationPx: 27, liqBufferPct: 8.0,
    marginMode: 'isolated' as const, leverage: 8,
  };
  const crossOther = {
    coin: 'ETH', szi: -500, absQty: 500, notionalUsd: 1_000_000,
    entryPx: 2_000, markPx: 2_000, liquidationPx: 2_180, liqBufferPct: 9.0,
    marginMode: 'cross' as const, leverage: 10,
  };
  const mixedIsoAdvice = computeSpotToPerpTopUp({
    availableSpotUsdc: 100_000,
    shortLegs: [isolatedTightest, crossOther],
    tightestShortLeg: isolatedTightest,
    userAbstraction: 'default',
    sharedMarginPool: false,
  }, 15);
  assert.equal(mixedIsoAdvice.requiredTopUpUsd, 67_000);
  assert.equal(mixedIsoAdvice.recommendedTransferUsd, 67_000);
  assert.equal(mixedIsoAdvice.projectedLiqBufferPct, 15.0);
  assert.match(mixedIsoAdvice.actionText, /updateIsolatedMargin/);
});

test('#42 P2-24：asset/daily-changes 出金台账不再被 attribution.unexplained 二次扣减，且与 cashFlows 外部流出自动去重', () => {
  const row = (id: string, project: string, value: number) => ({ id, project, kind: '资产', value });
  const snap = (date: string, heldValue: number): ChangeSnapshot => ({
    id: `daily-${date}`,
    date,
    total: heldValue,
    rows: [row('ex-1', 'binance', heldValue)],
  });

  // 手算真值：held 100,000 -> 92,000 (heldChange = -8,000)，累计出金 5,000 -> 15,000 (withdrawnChange = +10,000)
  // adjusted: 105,000 -> 107,000 => change = +2,000（真实交易增值 +$2,000）
  const withdrawals = [
    { date: '2026-10-20', amount: 5_000 },
    { date: '2026-10-22', amount: 10_000 },
  ];
  const [dayNoCashFlow] = calculateDailyChanges({
    snapshots: [snap('2026-10-21', 100_000), snap('2026-10-22', 92_000)],
    withdrawals,
    baselineDate: '2026-01-01',
    today: '2026-10-23',
  }).days;

  assert.equal(dayNoCashFlow!.previousAdjusted, 105_000);
  assert.equal(dayNoCashFlow!.adjusted, 107_000);
  assert.equal(dayNoCashFlow!.heldChange, -8_000);
  assert.equal(dayNoCashFlow!.withdrawnChange, 10_000);
  assert.equal(dayNoCashFlow!.change, 2_000);
  assert.equal(dayNoCashFlow!.attribution.unexplained, 2_000, '不得再次减去 withdrawnChange 得出 -8000');

  // 若用户同时在 cashFlows 登记了同一笔 -$10,000 外部出金流水，自动去重后仍为 +2,000（绝不双重加回变成 +12,000）
  const [dayDupOutflow] = calculateDailyChanges({
    snapshots: [snap('2026-10-21', 100_000), snap('2026-10-22', 92_000)],
    withdrawals,
    cashFlows: [{
      id: randomUUID(),
      revision: 1,
      date: '2026-10-22',
      account: 'binance',
      currency: 'USD',
      amount: '-10000',
      kind: 'external',
      transferId: null,
      usdRate: null,
      rateAt: null,
      reference: 'wd-receipt-1',
      reason: '提现到银行卡',
      void: false,
      recordedAt: '2026-10-22T02:00:00Z',
    }],
    baselineDate: '2026-01-01',
    today: '2026-10-23',
  }).days;

  assert.equal(dayDupOutflow!.change, 2_000);
  assert.equal(dayDupOutflow!.attribution.cashFlows.knownNetUsd, -10_000);
  assert.equal(dayDupOutflow!.attribution.unexplained, 2_000);
});
