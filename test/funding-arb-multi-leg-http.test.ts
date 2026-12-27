// 原生跨所 4/6/8 腿资金费率套利求解器 HTTP 路由、只读权限投影、缓存与降级集成测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';
import { makeTempDir } from './helpers/temp-dir.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import {
  createReadTokens,
  readTokenAllows,
  readTokenFundingArbMultiLegView,
  readTokenScope,
} from '../src/read-token.ts';
import { BOOK_TIME_BIAS, openFundingArbStore } from '../src/funding-arb/store.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { fundingArbHttp, fundingArbViews } from '../src/funding-arb/http.ts';
import { fundingArbModule } from '../src/funding-arb/module.ts';
import { openFundingArb } from '../src/service/funding-arb.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor, legIdentity } from '../src/funding-arb/types.ts';
import {
  DEFAULT_MULTI_LEG_QUERY,
  EMPTY_MULTI_LEG_HISTORY_META,
  type FundingArbMultiLegView,
  type MultiLegCandidateRow,
  type MultiLegQuery,
} from '../src/funding-arb/multi-leg-types.ts';

function makeQuote(
  overrides: Partial<FundingArbRawPerpetualQuote> & Pick<FundingArbRawPerpetualQuote, 'exchange' | 'symbol' | 'base'>,
  now: number,
): FundingArbRawPerpetualQuote {
  return {
    quoteCurrency: 'USDT',
    assetClass: 'crypto',
    comparable: true,
    delisting: false,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    nextFundingAt: now + 4 * 3_600_000,
    fundingAt: now - 1_000,
    bid: 100,
    ask: 100.02,
    mark: 100.01,
    bidAskAt: now - 500,
    markAt: now - 500,
    receivedAt: now - 500,
    ...overrides,
  };
}

function makeSampleCandidateRow(overrides: Partial<MultiLegCandidateRow> = {}): MultiLegCandidateRow {
  return {
    id: 'ml-4-binance-bybit-BTC-ETH',
    legCount: 4,
    pairCount: 2,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '4腿·双所对冲',
    category: 'crypto',
    venues: ['binance', 'bybit'],
    symbols: ['BTC', 'ETH'],
    hasAnchor: false,
    costComplete: true,
    score: {
      total: 82.5,
      capacity: 88,
      utilization: 80,
      yield: 85,
      wear: 84,
      stability: 81,
      weights: { capacity: 0.25, utilization: 0.25, stability: 0.22, yield: 0.16, wear: 0.12 },
    },
    quality: {
      assetTier: 'bluechip',
      isBlueChip: true,
      minFdvUsd: 350_000_000_000,
      weightedFdvUsd: 805_000_000_000,
      fdvComplete: true,
      bottleneckOiUsd: 1_500_000_000,
      minAssetTotalOiUsd: 9_000_000_000,
      bottleneckVolume24hUsd: 4_200_000_000,
      liquidityComplete: true,
      maxNotionalToOiPct: 0.001,
      maxLegSpreadBps: 2,
      maxAbsLegAnn: 0.22,
      antiAdlScore: 91,
      adlRiskLevel: 'low',
    },
    utilization: {
      capitalBudgetUsd: 10_000,
      requiredMarginUsd: 4_000,
      baselineMarginUsd: 6_800,
      marginSavedUsd: 2_800,
      marginSavedPct: 41.18,
      singleSideNotionalUsd: 20_000,
      grossNotionalUsd: 40_000,
      effectiveSingleSideLeverage: 5,
      effectiveGrossLeverage: 10,
      worstVenueVolReductionPct: 42.5,
      avgVenueVolReductionPct: 44.0,
      minVenueSafetySigma: 3.2,
      maxVenueStress3SigmaPct: 36.0,
      crossExMode: 'full',
      crossExCoveragePct: 100,
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 1.16,
      belowCrossEx: false,
      crossExSource: 'live_catalog',
    },
    yield: {
      basisUsed: 'hist',
      grossCurrentAnn: 0.28,
      grossHistoryAnn: 0.26,
      grossConservativeAnn: 0.26,
      effectiveGrossAnn: 0.26,
      grossRoeAnn: 1.30,
      netRoeAnn: 1.12,
      holdingHours: 72,
      grossFundingUsd: 42.74,
      expectedNetUsd: 26.74,
      conservativeNetUsd: 26.74,
      holdingReturnPct: 0.67,
    },
    wear: {
      execMode: 'taker',
      varTier: '1k',
      slippageBps: 2,
      costComplete: true,
      missingCostNote: null,
      totalSpreadBps: 2,
      totalFeeBps: 4,
      totalSlippageBps: 2,
      totalWearBps: 8,
      totalWearUsd: 16,
      paybackDays: 1.12,
      paybackHours: 26.9,
    },
    stability: {
      window: '3d',
      source: 'sampled',
      grade: 'high',
      sufficient: true,
      samples: 96,
      spanHours: 24,
      meanNetAnn: 0.26,
      stdNetAnn: 0.04,
      iqrNetAnn: 0.05,
      p10NetAnn: 0.20,
      maxPairStdAnn: 0.04,
      sharpeRatio: 6.5,
      sameDirPct: 96.8,
      flips: 0,
      directionFlipped: false,
      minIntraVenueCorr: 0.86,
      avgIntraVenueCorr: 0.86,
      returnSamples: 95,
    },
    venueBreakdown: [
      {
        venue: 'binance',
        venueName: 'Binance',
        longLegs: [{
          assetKey: 'crypto:BTC',
          symbol: 'BTC',
          contractSymbol: 'BTCUSDT',
          quoteCurrency: 'USDT',
          side: 'long',
          notionalUsd: 10_000,
          pairWeightPct: 50,
          annualized: -0.05,
          carryContributionAnn: 0.05,
          dailyVol: 0.03,
          effectiveMaxLeverage: 10,
          mmr: 0.01,
        }],
        shortLegs: [{
          assetKey: 'crypto:ETH',
          symbol: 'ETH',
          contractSymbol: 'ETHUSDT',
          quoteCurrency: 'USDT',
          side: 'short',
          notionalUsd: 10_000,
          pairWeightPct: 50,
          annualized: 0.22,
          carryContributionAnn: 0.22,
          dailyVol: 0.035,
          effectiveMaxLeverage: 10,
          mmr: 0.01,
        }],
        longGrossUsd: 10_000,
        shortGrossUsd: 10_000,
        netExposureUsd: 0,
        grossNotionalUsd: 20_000,
        rawDailyVolUsd: 650,
        hedgedDailyVolUsd: 350,
        volReductionPct: 46.15,
        maintenanceMarginUsd: 200,
        initialMarginUsd: 2_000,
        requiredMarginUsd: 2_300,
        baselineMarginUsd: 3_400,
        recommendedMarginUsd: 2_300,
        marginSharePct: 57.5,
        venueEffectiveLeverage: 8.7,
        safetySigmaMultiple: 6.0,
        stress3SigmaUsd: 1_050,
        stress3SigmaPctOfMargin: 45.65,
        minIntraVenueCorr: 0.86,
      },
    ],
    pairs: [
      {
        assetKey: 'crypto:BTC',
        symbol: 'BTC',
        category: 'crypto',
        isAnchor: false,
        role: 'dual_positive',
        roleLabel: '双向收息',
        longVenue: 'binance',
        longVenueName: 'Binance',
        shortVenue: 'bybit',
        shortVenueName: 'Bybit',
        longSymbol: 'BTCUSDT',
        shortSymbol: 'BTCUSDT',
        longQuoteCurrency: 'USDT',
        shortQuoteCurrency: 'USDT',
        longScaled: false,
        shortScaled: false,
        notionalUsd: 10_000,
        weightSharePct: 50,
        longAnn: -0.05,
        shortAnn: 0.21,
        netAnn: 0.26,
        historyMeanAnn: 0.25,
        historySource: 'sampled',
        effectiveAnn: 0.25,
        openSpreadBps: 1.5,
        closeSpreadBps: -1.5,
        longSpreadBps: 2,
        shortSpreadBps: 2,
        longFeeBps: 4,
        shortFeeBps: 4,
        wearBps: 8,
        wearUsd: 8,
        costComplete: true,
        missingCostNote: null,
        dailyVol: 0.03,
        fdvUsd: 1_850_000_000_000,
        marketCapUsd: 1_800_000_000_000,
        totalOiUsd: 18_000_000_000,
        minLegOiUsd: 4_500_000_000,
        minLegVolume24hUsd: 9_000_000_000,
        pairStdAnn: 0.035,
        crossExAvailable: true,
        crossExEffectiveLeverage: 4.3,
        crossExSupportCross: true,
      },
    ],
    notes: [],
    ...overrides,
  };
}

test('store.legSeries：零拷贝读取 14B 紧凑盘口中价序列，休市清零 bookOffset，换约与异步恢复门禁严格生效', async (t) => {
  const dir = makeTempDir('tp-multi-leg-store-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const BASE = Date.UTC(2026, 11, 26, 12, 0, 0);
  const b0 = fundingArbBucketFloor(BASE);
  const idV1 = legIdentity({
    assetKey: 'crypto:BTC',
    venue: 'binance',
    contractSymbol: 'BTCUSDT',
    quoteCurrency: 'USDT',
    scaled: false,
    historyIdentity: 'bn-btc-v1',
    listedAt: 1_700_000_000_000,
  });

  const seed = openFundingArbStore({ dir, now: () => b0, asyncHydrate: false, log: () => {} });
  // 第 1 桶：正常开市盘口
  seed.recordBuckets([{
    assetKey: 'crypto:BTC',
    venue: 'binance',
    identity: idV1,
    annRate: 0.18,
    rate: 0.18 / 1095,
    intervalH: 8,
    bid: 99.9,
    ask: 100.1,
    bidAskAt: b0 - 2_000,
    closed: false,
    spreadBps: 20,
    spread1kBps: null,
    spread100kBps: null,
    takerFeeBps: 4,
  }], b0 + 1_000);
  // 第 2 桶：市场休市（closed: true -> bookOffset 须为 0）
  const b1 = b0 + FUNDING_ARB_STEP_MS;
  seed.recordBuckets([{
    assetKey: 'crypto:BTC',
    venue: 'binance',
    identity: idV1,
    annRate: 0.20,
    rate: 0.20 / 1095,
    intervalH: 8,
    bid: 105,
    ask: 105.2,
    bidAskAt: b1,
    closed: true,
    spreadBps: 19,
    spread1kBps: null,
    spread100kBps: null,
    takerFeeBps: 4,
  }], b1 + 500);

  const series = seed.legSeries('crypto:BTC', 'binance', idV1);
  assert.ok(series, '同代合约应返回零拷贝内存序列');
  assert.equal(series.length, 2);
  assert.equal(series.at(0), b0);
  assert.equal(series.rate(0), 0.18);
  assert.ok(series.books, '含有效盘口时应暴露 books TypedArray 缓冲');
  assert.ok(series.books.bookOffset[0]! > 0);
  assert.equal(series.books.mid[0], 100);
  const obs0 = series.at(0) + series.books.observedOffset[0]!;
  const book0 = obs0 + series.books.bookOffset[0]! - BOOK_TIME_BIAS;
  assert.equal(obs0, b0 + 1_000);
  assert.equal(book0, b0 - 2_000);
  assert.equal(series.books.bookOffset[1], 0, '休市桶 bookOffset 须清零');

  // 零深拷贝核验：重复读取返回同一底层 TypedArray 引用
  const seriesAgain = seed.legSeries('crypto:BTC', 'binance', idV1);
  assert.equal(seriesAgain, series);
  assert.equal(seriesAgain?.books?.mid, series.books.mid);

  // 错误合约身份严格拒绝
  assert.equal(seed.legSeries('crypto:BTC', 'binance', 'wrong-identity'), null);
  assert.equal(seed.legSeries('crypto:BTC', 'binance', null), null);
  seed.close();

  // cooperative 异步恢复未完成前访问 multiLegView 须返回 503 history_warming
  const warmingFeed = createFundingArbFeed({
    dir,
    now: () => b1 + 2_000,
    asyncHydrate: true,
    hydrateChunkRows: 1,
    enableExternalFallback: false,
    log: () => {},
  });
  try {
    assert.throws(
      () => warmingFeed.multiLegView(),
      (err: unknown) => Boolean(err && typeof err === 'object' && (err as { status?: number; code?: string }).status === 503 && (err as { code?: string }).code === 'history_warming'),
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    const ready = warmingFeed.multiLegView();
    assert.equal(ready.historyMeta.hydrating, false);
  } finally {
    warmingFeed.close();
  }
});

test('GET /api/funding-arb/multi-leg：未登录 401、只读令牌权限与显式白名单脱敏投影、参数校验 400 与模块未启用 404', async (t) => {
  const dir = makeTempDir('tp-multi-leg-http-auth-');
  const harness = createHarness();
  let clock = Date.UTC(2026, 11, 26, 14, 0, 0);
  let externalFetches = 0;
  let legFundingFetches = 0;
  let depthFetches = 0;

  const row4 = makeSampleCandidateRow({ id: 'r-4', legCount: 4, symbols: ['BTC', 'ETH'], hasAnchor: false });
  const row6 = makeSampleCandidateRow({
    id: 'r-6',
    legCount: 6,
    pairCount: 3,
    venueCount: 3,
    topology: 'multi_venue',
    topologyLabel: '6腿·3所环路',
    venues: ['binance', 'bybit', 'hyperliquid'],
    symbols: ['BTC', 'ETH', 'SOL'],
  });
  const row8 = makeSampleCandidateRow({
    id: 'r-8',
    legCount: 8,
    pairCount: 4,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '8腿·双所对冲',
    venues: ['binance', 'lighter'],
    symbols: ['BTC', 'ETH', 'SOL', 'ARB'],
  });

  const feed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    enableExternalFallback: true,
    externalFetchImpl: async () => { externalFetches++; throw new Error('external fetch forbidden'); },
    hlSpotFetchImpl: async () => { externalFetches++; throw new Error('hlSpot fetch forbidden'); },
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makeQuote({ exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', fundingRate: -0.00005 }, clock),
        makeQuote({ exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', fundingRate: 0.00025 }, clock),
      ],
      legFunding: async () => { legFundingFetches++; return []; },
      depth: async () => { depthFetches++; throw new Error('depth fetch forbidden'); },
    }),
    multiLegSolver: (snapshot, rawQuery, opts) => {
      const q: MultiLegQuery = { ...DEFAULT_MULTI_LEG_QUERY, ...(rawQuery ?? {}) };
      const all = [row4, row6, row8]
        .filter(r => q.legCount === 'all' || r.legCount === q.legCount)
        .filter(r => q.topology === 'all' || r.topology === q.topology)
        .filter(r => !q.anchorSymbol || r.symbols.includes(q.anchorSymbol.replace(/^(?:crypto|equity):/, '')))
        .map(r => ({
          ...r,
          hasAnchor: q.anchorSymbol ? r.symbols.includes(q.anchorSymbol.replace(/^(?:crypto|equity):/, '')) : false,
          // 注入额外私有字段模拟误挂属性，验证 readTokenFundingArbMultiLegView 显式白名单彻底剥离
          watchedId: 'PRIVATE-WATCH-ID-999',
          secretNote: 'PRIVATE-ROW-NOTE-SECRET',
        })) as unknown as MultiLegCandidateRow[];
      return {
        generatedAt: opts?.now ?? clock,
        capturedAt: snapshot.byAsset.size > 0 ? snapshot.capturedAt : null,
        solveElapsedMs: 1.2,
        monitorSource: snapshot.monitorSource,
        varSource: snapshot.varSource,
        venues: snapshot.venues,
        historyMeta: opts?.historyMeta ?? { ...EMPTY_MULTI_LEG_HISTORY_META },
        query: q,
        kpi: {
          positiveCount: all.length, qualifiedCount: all.length, bestConservativeNetUsd: null, bestConservativeLabel: null,
          totalCandidates: all.length,
          count4Leg: all.filter(r => r.legCount === 4).length,
          count6Leg: all.filter(r => r.legCount === 6).length,
          count8Leg: all.filter(r => r.legCount === 8).length,
          bestNetRoeAnn: all[0]?.yield.netRoeAnn ?? null,
          bestNetRoeLabel: all[0]?.topologyLabel ?? null,
          bestVolReductionPct: all[0]?.utilization.worstVenueVolReductionPct ?? null,
          bestEffectiveLeverage: all[0]?.utilization.effectiveGrossLeverage ?? null,
          bestUtilizationLabel: all[0]?.topologyLabel ?? null,
          fastestPaybackDays: all[0]?.wear.paybackDays ?? null,
          fastestPaybackLabel: all[0]?.topologyLabel ?? null,
        },
        totalFiltered: all.length,
        totalPages: 1,
        rows: all,
        diagnostics: {
          eligibleAssets: snapshot.byAsset.size,
          returnReadyAssets: snapshot.byAsset.size,
          commonReturnSamplesCrypto: 96,
          commonReturnSamplesEquity: 0,
          budgetLimited: false,
          evaluatedTopologies: 3,
          prunedByCorrelation: 0,
          prunedByVolReduction: 0,
          degradedReason: snapshot.byAsset.size === 0 ? '当前无有效跨所永续行情快照' : null,
        },
        storageAvailable: opts?.storageAvailable ?? true,
        storageError: opts?.storageError ?? null,
        watchlist: [{ id: 'PRIVATE-TOP-WATCHLIST', note: 'PRIVATE-TOP-SECRET' }],
      } as unknown as FundingArbMultiLegView;
    },
    log: () => {},
  });

  await feed.sampleOnce();
  feed.saveWatchlist({
    assetKey: 'crypto:BTC',
    longVenue: 'binance',
    shortVenue: 'bybit',
    note: 'PRIVATE-WATCHLIST-NOTE-DO-NOT-LEAK',
    alertEnabled: true,
  });

  const readTokens = createReadTokens({ dir, now: () => clock, log: () => {} });
  const pubTok = readTokens.generate({ name: 'pub', scopes: ['public'] }).token;
  const sysTok = readTokens.generate({ name: 'sys', scopes: ['system'] }).token;
  const fullTok = readTokens.generate({ name: 'full', scopes: ['public', 'system', 'portfolio'] }).token;

  const mod = fundingArbModule(feed);
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'multi-leg-session-tok',
    readTokens,
    moduleHttp: registerModuleHttp([mod.http as ReturnType<typeof fundingArbHttp>]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    feed.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/login?token=multi-leg-session-tok`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // 0) READ_TOKEN_ROUTES 白名单静态规则校验
  assert.equal(readTokenScope(new URL('/api/funding-arb/multi-leg?legCount=6&anchorSymbol=SOL&window=3d', 'http://x')), 'public');
  assert.equal(readTokenAllows(new URL('/api/funding-arb/multi-leg?extraParam=1', 'http://x')), false);

  // 1) 未登录 401
  assert.equal((await fetch(`${base}/api/funding-arb/multi-leg`)).status, 401);

  // 2) 仅 system 范围只读令牌无权读取 public 路由 -> 403
  assert.equal((await fetch(`${base}/api/funding-arb/multi-leg`, {
    headers: { authorization: `Bearer ${sysTok}` },
  })).status, 403);

  // 3) public 只读令牌携带未知参数 -> 403 read_only
  const extraTokRes = await fetch(`${base}/api/funding-arb/multi-leg?unknown=1`, {
    headers: { authorization: `Bearer ${pubTok}` },
  });
  assert.equal(extraTokRes.status, 403);
  assert.equal((await extraTokRes.json() as { code: string }).code, 'read_only');
  for (const qs of ['screen=trusted', 'screen=qualified&screen=all']) {
    const invalidScreen = await fetch(`${base}/api/funding-arb/multi-leg?${qs}`, {
      headers: { authorization: `Bearer ${pubTok}` },
    });
    assert.equal(invalidScreen.status, 400);
    assert.equal((await invalidScreen.json() as { code: string }).code, 'invalid_input');
  }

  // 4) public 与 portfolio 只读令牌正常读取 -> 200，0 外部请求，且完全剥离任何非白名单/私有自选字段
  const beforeExt = externalFetches + legFundingFetches + depthFetches;
  for (const tok of [pubTok, fullTok]) {
    const res = await fetch(`${base}/api/funding-arb/multi-leg?legCount=all`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('PRIVATE-WATCH-ID-999'), '不得泄露行级私有 watchedId');
    assert.ok(!text.includes('PRIVATE-ROW-NOTE-SECRET'), '不得泄露非白名单字段');
    assert.ok(!text.includes('PRIVATE-TOP-WATCHLIST'), '不得泄露顶层 watchlist');
    assert.ok(!text.includes('PRIVATE-WATCHLIST-NOTE-DO-NOT-LEAK'), '不得泄露库内自选备注');
    const body = JSON.parse(text) as FundingArbMultiLegView;
    assert.equal(body.rows.length, 3);
    assert.equal(body.kpi.count4Leg, 1);
    assert.equal(body.kpi.count6Leg, 1);
    assert.equal(body.kpi.count8Leg, 1);
  }
  assert.equal(externalFetches + legFundingFetches + depthFetches, beforeExt, '只读令牌访问须 0 外部网络请求');

  // 直接校验 readTokenFundingArbMultiLegView 对嵌套子对象的白名单净化
  const projected = JSON.stringify(readTokenFundingArbMultiLegView({
    generatedAt: 1,
    capturedAt: 1,
    solveElapsedMs: 0.5,
    monitorSource: 'monitor',
    varSource: 'none',
    venues: [{ id: 'binance', name: 'Binance', kind: 'cex', ok: true, source: 'monitor', count: 2, updatedAt: 1, error: null, secret: 'LEAK-V' } as never],
    historyMeta: { ...EMPTY_MULTI_LEG_HISTORY_META },
    query: { ...DEFAULT_MULTI_LEG_QUERY },
    kpi: {
      positiveCount: 1, qualifiedCount: 1, bestConservativeNetUsd: null, bestConservativeLabel: null,
      totalCandidates: 1, count4Leg: 1, count6Leg: 0, count8Leg: 0,
      bestNetRoeAnn: 0.5, bestNetRoeLabel: '4腿', bestVolReductionPct: 40,
      bestEffectiveLeverage: 8, bestUtilizationLabel: '4腿', fastestPaybackDays: 1, fastestPaybackLabel: '4腿',
    },
    totalFiltered: 1,
    totalPages: 1,
    rows: [makeSampleCandidateRow()],
    diagnostics: {
      eligibleAssets: 2, returnReadyAssets: 2, commonReturnSamplesCrypto: 64, commonReturnSamplesEquity: 0,
      budgetLimited: false,
      evaluatedTopologies: 1, prunedByCorrelation: 0, prunedByVolReduction: 0, degradedReason: null,
    },
    storageAvailable: true,
    storageError: null,
    privateExtra: 'LEAK-TOP',
  } as never));
  assert.ok(!projected.includes('LEAK-V'));
  assert.ok(!projected.includes('LEAK-TOP'));

  // 5) 已登录网页会话：4/6/8 腿筛选、topology 与 anchorSymbol 筛选
  for (const expectedLegCount of [4, 6, 8] as const) {
    const res = await fetch(`${base}/api/funding-arb/multi-leg?legCount=${expectedLegCount}`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json() as FundingArbMultiLegView;
    assert.equal(body.query.legCount, expectedLegCount);
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0]!.legCount, expectedLegCount);
  }
  const anchorRes = await fetch(`${base}/api/funding-arb/multi-leg?anchorSymbol=sol&topology=multi_venue`, { headers: { cookie } });
  assert.equal(anchorRes.status, 200);
  const anchorBody = await anchorRes.json() as FundingArbMultiLegView;
  assert.equal(anchorBody.query.anchorSymbol, 'SOL');
  assert.equal(anchorBody.rows.length, 1);
  assert.equal(anchorBody.rows[0]!.legCount, 6);
  assert.equal(anchorBody.rows[0]!.hasAnchor, true);

  // 6) 会话非法参数全集 -> 400 invalid_input
  const invalidQueries = [
    'unknownParam=1',
    'legCount=4&legCount=6',
    'legCount=3',
    'legCount=5',
    'topology=ring',
    'category=spot',
    'venue=hl-spot',
    'venue=hl-staked',
    'venue=nonexistent',
    'anchorSymbol=bad/symbol',
    'category=crypto&anchorSymbol=equity:KORU',
    'window=12h',
    'capitalUsd=50',
    'capitalUsd=20000000',
    'maxLeverage=0',
    'maxLeverage=51',
    'safetySigma=0.5',
    'safetySigma=12',
    'bufferPct=-1',
    'bufferPct=101',
    'minVolReductionPct=-5',
    'minVolReductionPct=85',
    'holdingHours=0',
    'holdingHours=12.5',
    'holdingHours=721',
    'execMode=alo',
    'varTier=50k',
    'paybackBasis=settled',
    'slippageBps=-1',
    'slippageBps=101',
    'minLegUsd=5',
    'sort=badSort',
    'screen=trusted',
    'screen=positive&screen=all',
    'page=0',
    'page=1.5',
    'pageSize=4',
    'pageSize=101',
  ];
  for (const qs of invalidQueries) {
    const res = await fetch(`${base}/api/funding-arb/multi-leg?${qs}`, { headers: { cookie } });
    assert.equal(res.status, 400, `应拒绝非法参数: ${qs}`);
    assert.equal((await res.json() as { code: string }).code, 'invalid_input', qs);
  }

  // 7) POST /api/funding-arb/multi-leg 不存在 -> 会话 404 / 只读令牌 403
  assert.equal((await fetch(`${base}/api/funding-arb/multi-leg`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  })).status, 404);
  assert.equal((await fetch(`${base}/api/funding-arb/multi-leg`, {
    method: 'POST',
    headers: { authorization: `Bearer ${pubTok}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  })).status, 403);

  // 8) 模块未启用或未挂载 multiLeg 时返回 404 not_found
  const disabledRouter = registerModuleHttp([fundingArbHttp(undefined)]);
  const matchedDisabled = disabledRouter.match('GET', '/api/funding-arb/multi-leg');
  assert.ok(matchedDisabled);
  const disabledReply = await matchedDisabled.handle({
    method: 'GET',
    url: new URL('http://127.0.0.1/api/funding-arb/multi-leg'),
    params: [],
    access: 'session',
    sessionId: 's1',
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply: () => {},
  }) as { status: number; body: { code: string } };
  assert.equal(disabledReply.status, 404);
  assert.equal(disabledReply.body.code, 'not_found');
});

test('GET /api/funding-arb/multi-leg：缓存命中复用、多查询并存、L208 真实源过期精确失效与空数据降级', async (t) => {
  const dir = makeTempDir('tp-multi-leg-cache-');
  const START = Date.UTC(2026, 11, 26, 16, 0, 0);
  let clock = START;
  let quoteFundingAt = START - 298_000; // 距离 300s 过期仅剩 2s（早于 5s 视图 TTL！）
  let quotesActive = true;
  let solveCalls = 0;
  let lastAssetCount = -1;

  const feed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => quotesActive
        ? [
            makeQuote({ exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', fundingAt: quoteFundingAt, bidAskAt: clock - 1_000 }, clock),
            makeQuote({ exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', fundingAt: quoteFundingAt, bidAskAt: clock - 1_000 }, clock),
          ]
        : [],
    }),
    multiLegSolver: (snapshot, rawQuery, opts) => {
      solveCalls++;
      lastAssetCount = snapshot.byAsset.size;
      const q = { ...DEFAULT_MULTI_LEG_QUERY, ...(rawQuery ?? {}) };
      const rows = snapshot.byAsset.size > 0 ? [makeSampleCandidateRow({ legCount: q.legCount === 'all' ? 4 : q.legCount })] : [];
      return {
        generatedAt: opts?.now ?? clock,
        capturedAt: snapshot.byAsset.size > 0 ? snapshot.capturedAt : null,
        solveElapsedMs: 0.4,
        monitorSource: snapshot.monitorSource,
        varSource: snapshot.varSource,
        venues: snapshot.venues,
        historyMeta: opts?.historyMeta ?? { ...EMPTY_MULTI_LEG_HISTORY_META },
        query: q,
        kpi: {
          positiveCount: rows.length, qualifiedCount: rows.length, bestConservativeNetUsd: null, bestConservativeLabel: null,
          totalCandidates: rows.length,
          count4Leg: rows.filter(r => r.legCount === 4).length,
          count6Leg: rows.filter(r => r.legCount === 6).length,
          count8Leg: rows.filter(r => r.legCount === 8).length,
          bestNetRoeAnn: rows[0]?.yield.netRoeAnn ?? null,
          bestNetRoeLabel: null,
          bestVolReductionPct: null,
          bestEffectiveLeverage: null,
          bestUtilizationLabel: null,
          fastestPaybackDays: null,
          fastestPaybackLabel: null,
        },
        totalFiltered: rows.length,
        totalPages: 1,
        rows,
        diagnostics: {
          eligibleAssets: snapshot.byAsset.size,
          returnReadyAssets: snapshot.byAsset.size,
          commonReturnSamplesCrypto: 0,
          commonReturnSamplesEquity: 0,
          budgetLimited: false,
          evaluatedTopologies: 1,
          prunedByCorrelation: 0,
          prunedByVolReduction: 0,
          degradedReason: snapshot.byAsset.size === 0 ? '无有效新鲜行情' : null,
        },
        storageAvailable: true,
        storageError: null,
      };
    },
    log: () => {},
  });
  t.after(() => {
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await feed.sampleOnce();
  const router = registerModuleHttp([fundingArbHttp(fundingArbViews(feed))]);
  const callGet = async (qs = '') => {
    const url = new URL(`http://127.0.0.1/api/funding-arb/multi-leg${qs ? `?${qs}` : ''}`);
    const matched = router.match('GET', url.pathname)!;
    const reply = await matched.handle({
      method: 'GET',
      url,
      params: [],
      access: 'session',
      sessionId: 's-cache',
      signal: new AbortController().signal,
      readJson: async () => ({}),
      guardReply: () => {},
    }) as { status: number; body: FundingArbMultiLegView };
    assert.equal(reply.status, 200);
    return reply.body;
  };

  // 1) 首次查询触发求解，1 秒内重复相同查询与不同查询均命中 LRU 缓存不颠簸
  const first4 = await callGet('legCount=4');
  assert.equal(solveCalls, 1);
  assert.equal(lastAssetCount, 1);
  clock = START + 1_000; // 距 quoteFundingAt = 299_000ms <= 300_000ms，仍在有效期内
  const hit4 = await callGet('legCount=4');
  assert.equal(solveCalls, 1, '有效期内重复查询须直接命中内存缓存');
  assert.equal(hit4, first4);

  const first6 = await callGet('legCount=6');
  assert.equal(solveCalls, 2);
  const hit4Again = await callGet('legCount=4');
  const hit6Again = await callGet('legCount=6');
  assert.equal(solveCalls, 2, '多组查询参数并存于有界 LRU 缓存不互相驱逐');
  assert.equal(hit4Again, first4);
  assert.equal(hit6Again, first6);
  const qualified = await callGet('legCount=4&screen=qualified&sort=capacityDesc&page=2&pageSize=5');
  assert.equal(solveCalls, 2, '同一轮限时搜索切换筛选、排序或分页须复用候选集');
  assert.deepEqual(qualified.kpi, first4.kpi);
  assert.equal(qualified.generatedAt, first4.generatedAt);
  assert.equal(qualified.query.screen, 'qualified');
  assert.equal(qualified.query.sort, 'capacityDesc');
  assert.equal(qualified.query.pageSize, 5);
  assert.equal(qualified.query.page, 1);
  assert.equal(qualified.rows.length, 1);
  assert.equal(first4.query.screen, 'all');
  assert.equal(first4.query.sort, 'scoreDesc');

  // 2) L208 来源时间过期边界：推进到 +2001ms（距 quoteFundingAt = 300_001ms > 300s，尽管距上次快照仅 2s < 5s！）
  clock = START + 2_001;
  const expiredView = await callGet('legCount=4');
  assert.equal(solveCalls, 3, '超过单腿资金费 300s 源寿命时缓存必须立即失效重算');
  assert.equal(lastAssetCount, 0, '过期腿必须经 reageSnapshot 撤下');
  assert.equal(expiredView.rows.length, 0);
  assert.equal(expiredView.diagnostics.degradedReason, '无有效新鲜行情');

  // 3) 空行情快照降级：推进超过 5s 视图刷新窗口且 liveQuotes 为空
  quotesActive = false;
  clock = START + 8_000;
  const emptyView = await callGet();
  assert.equal(emptyView.rows.length, 0);
  assert.equal(emptyView.totalFiltered, 0);
  assert.equal(emptyView.diagnostics.degradedReason, '无有效新鲜行情');

  // 4) 跨模块内存快照修订号与 L208 过期边界（fundamentalsRevision / crossExCatalog.at / tokenRegimeMetrics.revision）
  const dir2 = makeTempDir('tp-multi-leg-ext-rev-');
  let clock2 = START;
  let fundRev = 1;
  let fundExp = START + 3_000;
  let cxAt = START - 1_000;
  let trRev = 10;
  let extSolveCalls = 0;
  const feed2 = createFundingArbFeed({
    dir: dir2,
    now: () => clock2,
    asyncHydrate: false,
    enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makeQuote({ exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', fundingAt: clock2 - 1_000, bidAskAt: clock2 - 500 }, clock2),
        makeQuote({ exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', fundingAt: clock2 - 1_000, bidAskAt: clock2 - 500 }, clock2),
      ],
      peekFundamentals: () => ({ marketCapUsd: 1_800e9, fdvUsd: 1_850e9, updatedAt: clock2 - 1_000 }),
      fundamentalsExpiresAt: () => fundExp,
      fundamentalsRevision: () => fundRev,
    }),
    crossExCatalog: () => ({
      at: cxAt,
      items: [{ venue: 'BINANCE', base: 'BTC', maxLimit: '1000', maxMarket: '1000', defaultLeverage: '10', supportCross: true }],
    }),
    tokenRegimeMetrics: (at = clock2) => ({
      revision: trRev,
      validUntil: at + 60_000,
      byBase: new Map([['BTC', {
        symbol: 'BTC',
        totalOiUsd: 20e9,
        totalVolume24hUsd: 40e9,
        venueOiUsd: { binance: 8e9 },
        venueVolume24hUsd: { binance: 15e9 },
        fdvUsd: 1_850e9,
        marketCapUsd: 1_800e9,
      }]]),
    }),
    multiLegSolver: (snapshot, rawQuery, opts) => {
      extSolveCalls++;
      // 触发 lookupAssetMetrics 以绑定 fundamentalsExpiresAt 上界
      opts?.lookupAssetMetrics?.('crypto:BTC', 'BTC', 'crypto');
      const q = { ...DEFAULT_MULTI_LEG_QUERY, ...(rawQuery ?? {}) };
      return {
        generatedAt: opts?.now ?? clock2,
        capturedAt: snapshot.capturedAt,
        solveElapsedMs: 0.2,
        monitorSource: snapshot.monitorSource,
        varSource: snapshot.varSource,
        venues: snapshot.venues,
        historyMeta: { ...EMPTY_MULTI_LEG_HISTORY_META },
        query: q,
        kpi: {
          positiveCount: 1, qualifiedCount: 1, bestConservativeNetUsd: null, bestConservativeLabel: null,
          totalCandidates: 1, count4Leg: 1, count6Leg: 0, count8Leg: 0,
          bestNetRoeAnn: 0.5, bestNetRoeLabel: null, bestVolReductionPct: null,
          bestEffectiveLeverage: null, bestUtilizationLabel: null, fastestPaybackDays: null, fastestPaybackLabel: null,
        },
        totalFiltered: 1,
        totalPages: 1,
        rows: [makeSampleCandidateRow()],
        diagnostics: {
          eligibleAssets: 1, returnReadyAssets: 1, commonReturnSamplesCrypto: 0, commonReturnSamplesEquity: 0,
          budgetLimited: false,
          evaluatedTopologies: 1, prunedByCorrelation: 0, prunedByVolReduction: 0, degradedReason: null,
        },
        storageAvailable: true,
        storageError: null,
      };
    },
    log: () => {},
  });
  t.after(() => {
    feed2.close();
    rmSync(dir2, { recursive: true, force: true });
  });
  await feed2.sampleOnce();

  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 1);
  clock2 = START + 500;
  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 1, '未变化且未过期时复用缓存');

  fundRev++;
  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 2, 'CoinGecko 估值缓存修订号递增须立即失效重算');

  cxAt = START + 400;
  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 3, 'CrossEx 目录刷新须立即失效重算');

  trRev++;
  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 4, 'TokenRegime 批量 OI/成交额刷新须立即失效重算');

  clock2 = START + 3_001; // 越过 fundExp = START + 3_000（早于 5s 视图 TTL）
  feed2.multiLegView({ legCount: 4 });
  assert.equal(extSolveCalls, 5, '越过基本面缓存真实过期时刻时须立即失效重算');
});

test('openFundingArb -> fundingArbModule -> HTTP 端到端真实求解：4/6/8 腿筛选、anchorSymbol、多所环路、单所减震不变量与只读令牌一致性', async (t) => {
  const dir = makeTempDir('tp-multi-leg-e2e-real-');
  const harness = createHarness();
  const STEP = FUNDING_ARB_STEP_MS;
  const BUCKETS = 64; // 16h 连续有效 15m 盘口桶（>= 24h 窗口最低 16 桶与 >= 4h 跨度）
  const BASE = fundingArbBucketFloor(Date.UTC(2026, 11, 26, 18, 0, 0));
  let clock = BASE - (BUCKETS - 1) * STEP + 2_000;

  // 4 个强正相关加密标的（共享市场主因子 + 微小特质扰动），4 家原生永续交易所在不同标的上轮流呈正负高费差，
  // 使得任意两所对冲篮子与 3/4 所环路均能同时在每个交易所内部多空对冲压降波动并获得高净费差！
  const assets = [
    { base: 'BTC', symbol: 'BTCUSDT', p0: 95_000, vol: 0.0045 },
    { base: 'ETH', symbol: 'ETHUSDT', p0: 3_400, vol: 0.0052 },
    { base: 'SOL', symbol: 'SOLUSDT', p0: 190, vol: 0.0060 },
    { base: 'ARB', symbol: 'ARBUSDT', p0: 1.10, vol: 0.0065 },
  ] as const;
  const venues = ['binance', 'bybit', 'hyperliquid', 'lighter'] as const;
  // 每所分别在部分标的低/负费率（适合做多）、在另一部分标的高正费率（适合做空）
  const annMatrix: Record<typeof venues[number], Record<typeof assets[number]['base'], number>> = {
    binance: { BTC: -0.08, ETH: 0.42, SOL: -0.06, ARB: 0.38 },
    bybit: { BTC: 0.40, ETH: -0.07, SOL: 0.35, ARB: -0.05 },
    hyperliquid: { BTC: 0.36, ETH: 0.34, SOL: -0.09, ARB: -0.08 },
    lighter: { BTC: -0.05, ETH: -0.06, SOL: 0.44, ARB: 0.41 },
  };

  let currentMids: Record<string, number> = { BTC: 95_000, ETH: 3_400, SOL: 190, ARB: 1.10 };
  let lcg = 20261226 >>> 0;
  const rand = () => {
    lcg = (Math.imul(1664525, lcg) + 1013904223) >>> 0;
    return lcg / 0x100000000;
  };

  let currentQuotes: FundingArbRawPerpetualQuote[] = [];
  const buildQuotesAt = (ts: number): FundingArbRawPerpetualQuote[] => {
    const out: FundingArbRawPerpetualQuote[] = [];
    for (const a of assets) {
      const mid = currentMids[a.base]!;
      for (const v of venues) {
        const ann = annMatrix[v][a.base];
        const halfSpread = mid * 0.0001; // 2 bps spread
        out.push(makeQuote({
          exchange: v,
          symbol: a.symbol,
          base: a.base,
          historyIdentity: `${v}-${a.base}-v1`,
          listedAt: Date.UTC(2025, 0, 1),
          fundingRate: ann / 1095,
          fundingIntervalHours: 8,
          fundingAt: ts - 1_000,
          bid: mid - halfSpread,
          ask: mid + halfSpread,
          mark: mid,
          bidAskAt: ts - 500,
          markAt: ts - 500,
          receivedAt: ts - 500,
        }, ts));
      }
    }
    return out;
  };

  // 先用 feed 连续采样落盘 64 个 15m 桶，再用真实 openFundingArb 从磁盘恢复并对外提供 HTTP 服务
  const seeder = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    enableExternalFallback: false,
    perpetual: () => ({ running: () => true, liveQuotes: () => currentQuotes }),
    log: () => {},
  });
  for (let b = 0; b < BUCKETS; b++) {
    const bucketTs = BASE - (BUCKETS - 1 - b) * STEP + 2_000;
    clock = bucketTs;
    const marketShock = (rand() - 0.5) * 2.4;
    for (const a of assets) {
      const idio = (rand() - 0.5) * 0.35;
      const ret = a.vol * (0.92 * marketShock + 0.08 * idio);
      currentMids[a.base] = Math.max(0.05, currentMids[a.base]! * Math.exp(ret));
    }
    currentQuotes = buildQuotesAt(bucketTs);
    await seeder.sampleOnce();
  }
  seeder.close();

  const manager = openFundingArb(
    dir,
    {
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({ running: () => true, liveQuotes: () => currentQuotes }),
    },
    { log: () => {} },
  );
  const readTokens = createReadTokens({ dir, now: () => clock, log: () => {} });
  const pubTok = readTokens.generate({ name: 'pub-e2e', scopes: ['public'] }).token;
  const mod = fundingArbModule(manager);
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'e2e-real-solver-tok',
    readTokens,
    moduleHttp: registerModuleHttp([mod.http as ReturnType<typeof fundingArbHttp>]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    manager.shutdown();
    manager.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/login?token=e2e-real-solver-tok`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const getMultiLeg = async (qs = ''): Promise<FundingArbMultiLegView> => {
    const res = await fetch(`${base}/api/funding-arb/multi-leg${qs ? `?${qs}` : ''}`, { headers: { cookie } });
    assert.equal(res.status, 200, qs);
    return await res.json() as FundingArbMultiLegView;
  };

  // 1) 全量求解（window=24h）：同时产出 4 腿、6 腿与 8 腿可行组合，且每行严格满足量化不变量
  const allView = await getMultiLeg('window=24h&pageSize=50');
  assert.ok(allView.rows.length > 0, '真实求解器应产出有效多腿组合');
  assert.ok(allView.kpi.count4Leg > 0, '应包含 4 腿组合');
  assert.ok(allView.kpi.count6Leg > 0, '应包含 6 腿组合');
  assert.ok(allView.kpi.count8Leg > 0, '应包含 8 腿组合');
  assert.equal(allView.diagnostics.degradedReason, null);
  const page2 = await getMultiLeg('window=24h&pageSize=5&page=2');
  assert.ok(allView.rows.length > 5);
  assert.deepEqual(page2.rows, allView.rows.slice(5, 10));
  assert.deepEqual(page2.kpi, allView.kpi);
  assert.equal(page2.solveElapsedMs, allView.solveElapsedMs);

  for (const row of allView.rows) {
    assert.ok([4, 6, 8].includes(row.legCount));
    assert.equal(row.pairs.length * 2, row.legCount);
    // 每个参与所内部必须同时有多腿与空腿，且对冲后单所波动严格小于未对冲单腿波动和
    for (const vb of row.venueBreakdown) {
      assert.ok(vb.longLegs.length >= 1 && vb.shortLegs.length >= 1, `${row.id} 场所 ${vb.venue} 必须同时持有多空`);
      assert.ok(vb.hedgedDailyVolUsd < vb.rawDailyVolUsd, `${row.id} 场所 ${vb.venue} 对冲后波动须小于未对冲波动和`);
      assert.ok(vb.volReductionPct >= allView.query.minVolReductionPct - 1e-6);
    }
    // 每个标的跨所多空名义全局精确配平为 0
    const netByAsset = new Map<string, number>();
    for (const vb of row.venueBreakdown) {
      for (const l of vb.longLegs) netByAsset.set(l.assetKey, (netByAsset.get(l.assetKey) ?? 0) + l.notionalUsd);
      for (const s of vb.shortLegs) netByAsset.set(s.assetKey, (netByAsset.get(s.assetKey) ?? 0) - s.notionalUsd);
    }
    for (const [ak, netUsd] of netByAsset) {
      assert.ok(Math.abs(netUsd) < 1e-4, `${row.id} 标的 ${ak} 跨所净敞口须为 0，实际 ${netUsd}`);
    }
  }

  // 2) 4/6/8 腿、多所环路、4 腿 + multi_venue 快速降级说明及 anchorSymbol 定向求解
  for (const lc of [4, 6, 8] as const) {
    const sub = await getMultiLeg(`window=24h&legCount=${lc}`);
    assert.ok(sub.rows.length > 0, `legCount=${lc} 应有候选`);
    assert.ok(sub.rows.every(r => r.legCount === lc));
  }
  const multiRing = await getMultiLeg('window=24h&topology=multi_venue');
  assert.ok(multiRing.rows.length > 0, '应产出 3~4 所环路/平衡图组合');
  assert.ok(multiRing.rows.every(r => r.topology === 'multi_venue' && r.venueCount >= 3));

  const impossible4Multi = await getMultiLeg('window=24h&legCount=4&topology=multi_venue');
  assert.equal(impossible4Multi.rows.length, 0);
  assert.ok(impossible4Multi.diagnostics.degradedReason?.includes('4 腿'));

  const anchoredSol = await getMultiLeg('window=24h&anchorSymbol=SOL');
  assert.ok(anchoredSol.rows.length > 0);
  for (const row of anchoredSol.rows) {
    assert.equal(row.hasAnchor, true);
    assert.ok(row.symbols.includes('SOL'));
    assert.ok(row.pairs.some(p => p.symbol === 'SOL' && p.isAnchor));
  }

  const missingAnchor = await getMultiLeg('window=24h&anchorSymbol=DOESNOTEXIST');
  assert.equal(missingAnchor.rows.length, 0);
  assert.ok(missingAnchor.diagnostics.degradedReason?.includes('DOESNOTEXIST'));

  // 3) public 只读令牌读取真实求解结果与会话结果逐字段一致（含新增 sort=capacityDesc、五维评分与 CrossEx 对标字段）
  const pubRes = await fetch(`${base}/api/funding-arb/multi-leg?window=24h&legCount=4&sort=capacityDesc`, {
    headers: { authorization: `Bearer ${pubTok}` },
  });
  assert.equal(pubRes.status, 200);
  const pubBody = await pubRes.json() as FundingArbMultiLegView;
  const sessBody = await getMultiLeg('window=24h&legCount=4&sort=capacityDesc');
  assert.equal(sessBody.query.sort, 'capacityDesc');
  assert.ok(sessBody.rows.length > 0);
  assert.equal(typeof sessBody.rows[0]!.score.capacity, 'number');
  assert.equal(typeof sessBody.rows[0]!.quality.antiAdlScore, 'number');
  assert.equal(typeof sessBody.rows[0]!.utilization.belowCrossEx, 'boolean');
  assert.deepEqual(pubBody, sessBody);
  for (const screen of ['positive', 'qualified'] as const) {
    const qs = `window=24h&legCount=4&sort=capacityDesc&screen=${screen}`;
    const screened = await getMultiLeg(qs);
    assert.equal(screened.query.screen, screen);
    assert.deepEqual(screened.kpi, sessBody.kpi);
    assert.equal(screened.solveElapsedMs, sessBody.solveElapsedMs);
    assert.equal(screened.totalFiltered, screen === 'positive' ? screened.kpi.positiveCount : screened.kpi.qualifiedCount);
    assert.ok(screened.rows.every(r => r.costComplete && r.yield.expectedNetUsd! > 0));
    const pubScreen = await fetch(`${base}/api/funding-arb/multi-leg?${qs}`, {
      headers: { authorization: `Bearer ${pubTok}` },
    });
    assert.equal(pubScreen.status, 200);
    assert.deepEqual(await pubScreen.json(), screened);
  }
});
