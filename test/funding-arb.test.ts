// 跨所资金费套利监控（fundingArb）核心单测：快照归一化、稳定性与成本数学、L214 持久化、自选与 HTTP 安全红线。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import { fundingArbHttp } from '../src/funding-arb/http.ts';
import { buildFundingArbSnapshot, type FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { FUNDING_ARB_DB_FILE, openFundingArbStore } from '../src/funding-arb/store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_MAX_WATCHLIST,
  FUNDING_ARB_STEP_MS,
  buildOpportunityRow,
  computeOpenCloseSpread,
  computePairStabilityFromArrays,
  evaluateBetterLegRecommendation,
  filterAndPaginateOpportunities,
  fundingArbBucketFloor,
  type FundingArbVenueLeg,
} from '../src/funding-arb/types.ts';
import { createPerpetualFundingHistoryService } from '../src/vendor/perpetual-funding-history-service.mjs';
import { perpetualPriceIdentity } from '../src/vendor/perpetual-price-history.ts';
import type { PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import type { VarScreenerView } from '../src/var-screener/model.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'tp-funding-arb-test-'));
}

function makeQuote(overrides: Partial<FundingArbRawPerpetualQuote>): FundingArbRawPerpetualQuote {
  const now = 1_760_000_000_000;
  return {
    exchange: 'binance',
    symbol: 'CAPUSDT',
    base: 'CAP',
    quoteCurrency: 'USDT',
    assetClass: 'crypto',
    fundingRate: 0.0005,
    fundingIntervalHours: 8,
    nextFundingAt: now + 3_600_000,
    fundingAt: now - 5_000,
    bid: 1.0,
    ask: 1.0004,
    mark: 1.0002,
    bidAskAt: now - 2_000,
    markAt: now - 2_000,
    ...overrides,
  };
}

function makeVarDetail(overrides: Partial<VarListingDetail['listing']> = {}, extra?: Partial<VarListingDetail>): VarListingDetail {
  const now = 1_760_000_000_000;
  return {
    listing: {
      ticker: 'CAP',
      symbol: 'CAP',
      name: 'Cap Protocol',
      category: 'crypto',
      contractType: 'perpetual',
      markPrice: 1.0001,
      volume24hUsd: 10_000_000,
      longOiUsd: 2_000_000,
      shortOiUsd: 1_800_000,
      totalOiUsd: 3_800_000,
      fundingAnnualized: 0.12,
      fundingIntervalS: 3600,
      spreadBaseBps: 4.0,
      spread1kBps: 5.5,
      spread100kBps: 16.0,
      quoteUpdatedAt: now - 5_000,
      ...overrides,
    },
    marketStatus: 'open',
    fetchedAt: now - 5_000,
    livePrice: { state: 'live', markPrice: 1.0001, indexPrice: 1.0001, at: now - 5_000, receivedAt: now - 4_000, driftBps: 1 },
    quotes: {
      updatedAt: now - 5_000,
      base: { bid: '0.9999', ask: '1.0003', spreadBps: 4.0 },
      size1k: { bid: '0.9998', ask: '1.00035', spreadBps: 5.5 },
      size100k: { bid: '0.9993', ask: '1.0009', spreadBps: 16.0 },
    },
    ...extra,
  };
}

test('快照归一化：12 所兼容、crypto/equity 严格隔离、计价优先级、L208 新鲜度与 Var 回退', () => {
  const now = 1_760_000_000_000;
  const snap = buildFundingArbSnapshot({
    now,
    monitorRunning: true,
    monitorQuotes: [
      // 同所同币：USDT 优先于 USDC
      makeQuote({ exchange: 'binance', symbol: 'CAPUSDC', quoteCurrency: 'USDC', fundingRate: 0.0001 }),
      makeQuote({ exchange: 'binance', symbol: 'CAPUSDT', quoteCurrency: 'USDT', fundingRate: 0.0008 }),
      // 过期资金费应被过滤（> 300s）
      makeQuote({ exchange: 'bybit', symbol: 'CAPUSDT', fundingAt: now - 350_000 }),
      // 盘口过期（> 60s）但资金费新鲜：保留资金费，盘口归 null
      makeQuote({ exchange: 'okx', symbol: 'CAP-USDT-SWAP', fundingAt: now - 10_000, bidAskAt: now - 120_000 }),
      // 不可比或下架应排除
      makeQuote({ exchange: 'gate', symbol: 'CAP_USDT', delisting: true }),
      // 股票与加密隔离：同名 NVDA 不会混配
      makeQuote({ exchange: 'rh-lighter', symbol: 'NVDA', base: 'EQUITY:NVDA', assetClass: 'equity', quoteCurrency: 'USDC', fundingRate: 0.00004, fundingIntervalHours: 1 }),
      makeQuote({ exchange: 'binance', symbol: 'NVDAUSDT', base: 'NVDA', assetClass: 'crypto', quoteCurrency: 'USDT', fundingRate: 0.0003 }),
      // 倍率合约标注 scaled
      makeQuote({ exchange: 'binance', symbol: '1000PEPEUSDT', base: 'PEPE', rawBase: '1000PEPE', fundingRate: 0.0002 }),
    ],
    varDirectory: {
      fetchedAt: now - 5_000,
      rows: [
        makeVarDetail({ ticker: 'CAP', symbol: 'CAP', category: 'crypto' }),
        makeVarDetail({ ticker: 'NVDA', symbol: 'NVDA', category: 'equity', fundingAnnualized: -0.05 }, { marketStatus: 'closed' }),
      ],
    },
  });

  assert.equal(snap.monitorSource, 'monitor');
  assert.equal(snap.varSource, 'var_directory');

  const capLegs = snap.byAsset.get('crypto:CAP')!;
  assert.equal(capLegs.length, 3, 'CAP 应有 binance(USDT) + okx(无盘口) + variational，bybit 过期和 gate 下架被剔除');
  const bn = capLegs.find(l => l.venue === 'binance')!;
  assert.equal(bn.contractSymbol, 'CAPUSDT');
  assert.equal(bn.quoteCurrency, 'USDT');
  const okx = capLegs.find(l => l.venue === 'okx')!;
  assert.equal(okx.bid, null);
  assert.equal(okx.spreadBps, null);

  // 同名加密与股票严格分桶
  assert.equal(snap.byAsset.get('crypto:NVDA')!.length, 1);
  assert.equal(snap.byAsset.get('equity:NVDA')!.length, 2);
  assert.equal(snap.byAsset.get('equity:NVDA')!.find(l => l.venue === 'variational')!.marketStatus, 'closed');
  assert.equal(snap.byAsset.get('crypto:PEPE')![0]!.scaled, true);

  // Var 目录不可用时降级读取 VarScreenerView（使用 rest.at）
  const fallbackSnap = buildFundingArbSnapshot({
    now,
    monitorRunning: false,
    monitorQuotes: [],
    varDirectory: null,
    varScreenerView: {
      rest: { at: now - 10_000, error: null, staleAfterMs: 90_000, stale: false },
      items: [{
        ticker: 'CAP',
        symbol: 'CAP',
        name: 'Cap',
        category: 'crypto',
        contractType: 'perpetual',
        markPrice: '1.0',
        volume24hUsd: 1000,
        longOiUsd: 500,
        shortOiUsd: 500,
        totalOiUsd: 1000,
        fundingAnnualized: 0.15,
        fundingIntervalS: 3600,
        spreadBaseBps: 4.5,
        spread1kBps: 6.0,
        spread100kBps: 15.0,
        quoteUpdatedAt: now - 10_000,
        marketStatus: 'open',
        quoteStale: false,
        oiMedian24h: null,
        spreadBaseMedian24h: null,
        spread1kMedian24h: null,
        spread100kMedian24h: null,
        historySamples: 0,
        watched: false,
        livePrice: { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
        externalFunding: [],
      }],
    } as unknown as VarScreenerView,
  });
  assert.equal(fallbackSnap.varSource, 'var_screener');
  assert.equal(fallbackSnap.byAsset.get('crypto:CAP')?.[0]?.venue, 'variational');

  // 4 所公开 REST 回退：Binance USDC 合约保留 USDC 计价币
  const restSnap = buildFundingArbSnapshot({
    now,
    monitorRunning: false,
    monitorQuotes: [],
    fallbackExternal: {
      summary: {
        source: 'public_rest',
        updatedAt: now - 3_000,
        matchedSymbols: 1,
        venues: [{ id: 'binance', name: 'Binance', ok: true, count: 1, updatedAt: now - 3_000, error: null }],
      },
      byKey: new Map([
        ['crypto:BTC', [{
          venue: 'binance',
          venueName: 'Binance',
          symbol: 'BTCUSDC',
          rate: 0.0001,
          intervalHours: 8,
          annualized: 0.1095,
          nextAt: now + 3_600_000,
          spreadBps: 1.0,
          takerFeeBps: 4.0,
        }]],
      ]),
    },
    varDirectory: null,
  });
  assert.equal(restSnap.byAsset.get('crypto:BTC')?.[0]?.quoteCurrency, 'USDC');
});

test('核心数学：稳定性分级、方向反转、成本回本排序、盘口比价保护与更优腿切换回本', () => {
  const base = Date.UTC(2026, 11, 15, 0, 0, 0);
  // 24h 稳定正差：20 个 15m 桶（跨度 4.75h >= 4h, 样本 20 >= 16），同向 100%，0 翻转 -> high
  const times: number[] = [];
  const longArr: number[] = [];
  const shortArr: number[] = [];
  for (let i = 0; i < 20; i++) {
    times.push(base + i * FUNDING_ARB_STEP_MS);
    longArr.push(0.10);
    shortArr.push(0.80 + (i % 2) * 0.02);
  }
  const stabHigh = computePairStabilityFromArrays(times, longArr, shortArr, times.length, '24h', 0.72);
  assert.ok(stabHigh);
  assert.equal(stabHigh.grade, 'high');
  assert.equal(stabHigh.sameDirPct, 100);
  assert.equal(stabHigh.flips, 0);
  assert.equal(stabHigh.directionFlipped, false);

  // 当前费差转负 -> directionFlipped = true
  const stabFlipped = computePairStabilityFromArrays(times, longArr, shortArr, times.length, '24h', -0.15);
  assert.equal(stabFlipped!.directionFlipped, true);

  // 样本不足 -> insufficient
  const stabSmall = computePairStabilityFromArrays(times.slice(0, 5), longArr.slice(0, 5), shortArr.slice(0, 5), 5, '24h', 0.7);
  assert.equal(stabSmall!.grade, 'insufficient');

  // 盘口比价保护：1000 倍错配必须拦截并标 ratioGuarded
  const legA: FundingArbVenueLeg = {
    assetKey: 'crypto:PEPE', symbol: 'PEPE', category: 'crypto', venue: 'binance',
    contractSymbol: '1000PEPEUSDT', quoteCurrency: 'USDT', annualized: 0.80, rate: 0.00073, intervalHours: 8,
    nextFundingAt: null, fundingAt: base, bid: 10.0, ask: 10.01, mark: 10.005, bidAskAt: base,
    spreadBps: 10, spread1kBps: null, spread100kBps: null, varQuotes: null, takerFeeBps: 5,
    marketStatus: 'open', volume24hUsd: null, openInterestUsd: null, scaled: true,
  };
  const legB: FundingArbVenueLeg = {
    ...legA, venue: 'bybit', contractSymbol: 'PEPEUSDT', annualized: 0.10,
    bid: 0.01, ask: 0.01001, mark: 0.010005, scaled: false,
  };
  const guarded = computeOpenCloseSpread(legB, legA, '1k');
  assert.equal(guarded.ratioGuarded, true);
  assert.equal(guarded.openSpreadBps, null);
  assert.equal(guarded.closeSpreadBps, null);

  // 成本排序：缺失成本项（complete=false）按回本升序排序时排在完整项后面
  const completeLeg: FundingArbVenueLeg = {
    ...legA, assetKey: 'crypto:CAP', symbol: 'CAP', contractSymbol: 'CAPUSDT',
    bid: 1.0, ask: 1.0002, spreadBps: 2, takerFeeBps: 5, scaled: false,
  };
  const completeShort: FundingArbVenueLeg = { ...completeLeg, venue: 'okx', annualized: 0.90 };
  const incompleteShort: FundingArbVenueLeg = { ...completeLeg, venue: 'gate', annualized: 1.20, spreadBps: null };
  const rComplete = buildOpportunityRow(completeLeg, completeShort, 3, {
    window: '24h', execMode: 'taker', varTier: '1k', paybackBasis: 'current',
    lookupStability: () => stabHigh, watchedId: null,
  });
  const rIncomplete = buildOpportunityRow(completeLeg, incompleteShort, 3, {
    window: '24h', execMode: 'taker', varTier: '1k', paybackBasis: 'current',
    lookupStability: () => stabHigh, watchedId: null,
  });
  assert.equal(rComplete.cost.complete, true);
  assert.equal(rIncomplete.cost.complete, false);
  const paged = filterAndPaginateOpportunities([rIncomplete, rComplete], { ...DEFAULT_FUNDING_ARB_QUERY, sort: 'paybackAsc' });
  assert.equal(paged.rows[0]!.shortVenue, 'okx', '成本完整项必须排在缺项之前');

  // 更优腿推荐：持有 bybit(+20%) / binance(+80%)，lighter(-10%) 提供 +30% 提升且低切换成本
  const capBybit: FundingArbVenueLeg = { ...completeLeg, venue: 'bybit', annualized: 0.20, takerFeeBps: 5, spreadBps: 4 };
  const capBinance: FundingArbVenueLeg = { ...completeLeg, venue: 'binance', annualized: 0.80, takerFeeBps: 5, spreadBps: 3 };
  const capLighter: FundingArbVenueLeg = { ...completeLeg, venue: 'lighter', annualized: -0.10, takerFeeBps: 2, spreadBps: 4 };
  const better = evaluateBetterLegRecommendation(capBybit, capBinance, [capBybit, capBinance, capLighter], {
    window: '24h',
    execMode: 'taker',
    varTier: '1k',
    minLiftAnn: 0.20,
  });
  assert.ok(better);
  assert.equal(better.replaceSide, 'long');
  assert.equal(better.targetLongVenue, 'lighter');
  assert.equal(better.targetShortVenue, 'binance');
  assert.ok(better.liftAnn >= 0.29);
  assert.ok(better.switchPaybackDays !== null && better.switchPaybackDays < 2);
});

test('L214 存储引擎：单调续录、异步键集分页恢复、自选 CRUD/409/上限 50 与坏库降级', async t => {
  const dir = makeTempDir();
  const badDir = makeTempDir();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(badDir, { recursive: true, force: true });
  });
  let now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const b0 = fundingArbBucketFloor(now);

  // 1) 写入 20 个桶（5 小时），验证持久化与单调写入
  const store1 = openFundingArbStore({ dir, now: () => now, asyncHydrate: false, log: () => {} });
  for (let i = 19; i >= 0; i--) {
    const bt = b0 - i * FUNDING_ARB_STEP_MS;
    store1.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'variational', annRate: 0.10, rate: 0.10 / 8760, intervalH: 1, spreadBps: 4, spread1kBps: 5, spread100kBps: 15, takerFeeBps: 0 },
      { assetKey: 'crypto:CAP', venue: 'binance', annRate: 0.80, rate: 0.80 / 1095, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    ], bt);
  }
  // 重复写入旧桶应被忽略（INSERT OR IGNORE + runMaxBucketAt 单调守卫）
  const ignored = store1.recordBuckets([
    { assetKey: 'crypto:CAP', venue: 'binance', annRate: -9.99, rate: 0, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
  ], b0 - 5 * FUNDING_ARB_STEP_MS);
  assert.equal(ignored, 0);
  store1.close();

  // 2) 重启后以极小分块（hydrateChunkRows: 5）异步键集分页恢复，等待恢复完成并验证历史点完整
  const store2 = openFundingArbStore({ dir, now: () => now, asyncHydrate: true, hydrateChunkRows: 5, log: () => {} });
  // 重启回放旧于 bootMaxBucketAt 的桶必须被拒绝（L214）
  const beforeBootIgnored = store2.recordBuckets([
    { assetKey: 'crypto:CAP', venue: 'binance', annRate: 0.99, rate: 0, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
  ], b0 - FUNDING_ARB_STEP_MS);
  assert.equal(beforeBootIgnored, 0);

  for (let i = 0; i < 40 && store2.meta().hydrating; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(store2.meta().hydrating, false);
  const hist = store2.pairHistory('crypto:CAP', 'variational', 'binance', 24, now);
  assert.equal(hist.points.length, 20);
  assert.equal(hist.stability?.grade, 'high');

  // 3) 自选 CRUD：重复组合返回 409，上限 50 拦截
  const first = store2.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'variational', shortVenue: 'binance', note: 'first' }, now);
  assert.throws(
    () => store2.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'variational', shortVenue: 'binance' }, now),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'duplicate_pair',
  );
  // 编辑原记录允许
  const edited = store2.saveWatchlist({ id: first.id, assetKey: 'crypto:CAP', longVenue: 'variational', shortVenue: 'binance', note: 'updated' }, now + 1000);
  assert.equal(edited.note, 'updated');
  // 塞满到 50 条后第 51 条拒绝
  for (let i = 1; i < FUNDING_ARB_MAX_WATCHLIST; i++) {
    store2.saveWatchlist({ assetKey: `crypto:COIN${i}`, longVenue: 'bybit', shortVenue: 'binance' }, now + i);
  }
  assert.equal(store2.listWatchlist().length, FUNDING_ARB_MAX_WATCHLIST);
  assert.throws(
    () => store2.saveWatchlist({ assetKey: 'crypto:OVERFLOW', longVenue: 'bybit', shortVenue: 'binance' }, now + 999),
    (err: unknown) => (err as { code?: string }).code === 'watchlist_limit',
  );
  assert.equal(store2.deleteWatchlist(first.id), true);
  store2.close();

  // 4) 损坏 SQLite 文件降级为只读内存模式，不崩溃进程，写操作抛 storage_unavailable
  writeFileSync(join(badDir, FUNDING_ARB_DB_FILE), 'NOT-A-SQLITE-DATABASE');
  const degraded = openFundingArbStore({ dir: badDir, now: () => now, asyncHydrate: false, log: () => {} });
  assert.equal(degraded.isAvailable(), false);
  assert.ok(degraded.storageError());
  assert.throws(
    () => degraded.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance' }, now),
    (err: unknown) => (err as { code?: string }).code === 'storage_unavailable',
  );
  degraded.close();
});

test('HTTP 安全红线与按需已结算核验：401/403 只读令牌/CSRF/exactKeys/冷却/10 所与 Variational+Kraken unsupported', async t => {
  const dir = makeTempDir();
  const harness = createHarness();
  let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  let legFundingCalls = 0;

  const perpReader: FundingArbPerpetualReader = {
    running: () => true,
    liveQuotes: () => [
      makeQuote({ exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.00075, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      makeQuote({ exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.00012, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      makeQuote({ exchange: 'kraken', symbol: 'PF_CAPUSD', base: 'CAP', quoteCurrency: 'USD', fundingRate: 0.00005, fundingIntervalHours: 1, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
    ],
    async legFunding(exchange, _symbol, range) {
      legFundingCalls++;
      const step = 8 * 3_600_000;
      const rate = exchange === 'binance' ? 0.0007 : 0.0001;
      const rows: { time: number; rate: number }[] = [];
      for (let ts = Math.ceil(range.from / step) * step; ts <= range.to; ts += step) {
        rows.push({ time: ts, rate });
      }
      return rows;
    },
  };

  const feed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => perpReader,
    varDirectory: () => ({
      fetchedAt: clock - 1_000,
      rows: [makeVarDetail({ quoteUpdatedAt: clock - 1_000 })],
    }),
    enableExternalFallback: false,
    log: () => {},
  });
  await feed.sampleOnce();

  const readTokens = createReadTokens({ dir, log: () => {} });
  const pubTok = readTokens.generate({ name: 'pub', scopes: ['public'] }).token;
  const fullTok = readTokens.generate({ name: 'full', scopes: ['public', 'system', 'portfolio'] }).token;

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'funding-arb-session-tok',
    readTokens,
    moduleHttp: registerModuleHttp([fundingArbHttp({
      state: (q, opts) => feed.stateView(q, opts),
      detail: (k, opts) => feed.detailView(k, opts),
      refresh: s => feed.refreshNow(s),
      saveWatchlist: i => feed.saveWatchlist(i),
      deleteWatchlist: id => feed.deleteWatchlist(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: b => feed.saveAlerts(b),
      testAlert: () => feed.testAlert(),
    })]),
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

  // 1) 未登录 401
  assert.equal((await fetch(`${base}/api/funding-arb/state`)).status, 401);

  // 2) 只读令牌（无论 public 还是全范围只读）全部返回 403 read_only
  for (const tok of [pubTok, fullTok]) {
    const r = await fetch(`${base}/api/funding-arb/state`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(r.status, 403);
    const body = await r.json() as { code: string };
    assert.equal(body.code, 'read_only');
  }

  // 登录网页会话
  const login = await fetch(`${base}/login?token=funding-arb-session-tok`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // 3) 写路由缺 x-pa-executor 返回 403
  const noCsrf = await fetch(`${base}/api/funding-arb/watchlist/save`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance' }),
  });
  assert.equal(noCsrf.status, 403);

  // 4) exactKeys 拒绝多余字段
  const extraKey = await fetch(`${base}/api/funding-arb/watchlist/save`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance', hack: true }),
  });
  assert.equal(extraKey.status, 400);

  // 5) 正常保存自选 -> writeEpoch 递增
  const beforeEpoch = (await (await fetch(`${base}/api/funding-arb/state`, { headers: { cookie } })).json() as { writeEpoch: number }).writeEpoch;
  const savedRes = await fetch(`${base}/api/funding-arb/watchlist/save`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance', note: 'cap-test' }),
  });
  assert.equal(savedRes.status, 200);
  const savedBody = await savedRes.json() as { writeEpoch: number; watchlist: { record: { id: string } }[] };
  assert.ok(savedBody.writeEpoch > beforeEpoch);
  assert.equal(savedBody.watchlist.length, 1);

  // 6) 手动刷新：首次刷新成功，5 秒内再刷进入 10s 冷却
  const r1 = await (await fetch(`${base}/api/funding-arb/refresh`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  })).json() as { refreshed: boolean };
  assert.equal(r1.refreshed, true);
  clock += 3_000;
  const r2 = await (await fetch(`${base}/api/funding-arb/refresh`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  })).json() as { refreshed: boolean; cooldownRemainingMs: number };
  assert.equal(r2.refreshed, false);
  assert.ok(r2.cooldownRemainingMs > 0);

  // 7) 按需已结算历史核验：Bybit+Binance（支持，带 5 分钟缓存） vs Variational+Kraken（明确 unsupported）
  const d1 = await (await fetch(`${base}/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=bybit&shortVenue=binance&hours=72`, {
    headers: { cookie },
  })).json() as { settled: { status: string; long: { status: string }; short: { status: string }; net24hPct: number | null } };
  assert.equal(d1.settled.status, 'ready');
  assert.equal(d1.settled.long.status, 'ready');
  assert.equal(d1.settled.short.status, 'ready');
  assert.ok(d1.settled.net24hPct !== null && d1.settled.net24hPct > 0);
  const callsAfterFirst = legFundingCalls;
  // 再次查询同一对命中 5 分钟缓存，不再额外打交易所
  await fetch(`${base}/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=bybit&shortVenue=binance&hours=72`, { headers: { cookie } });
  assert.equal(legFundingCalls, callsAfterFirst);

  // Variational + Kraken 均显式标 unsupported
  const dUnsupported = await (await fetch(`${base}/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=variational&shortVenue=kraken&hours=72`, {
    headers: { cookie },
  })).json() as { settled: { status: string; long: { status: string }; short: { status: string } } };
  assert.equal(dUnsupported.settled.status, 'unsupported');
  assert.equal(dUnsupported.settled.long.status, 'unsupported');
  assert.equal(dUnsupported.settled.short.status, 'unsupported');
});

test('已结算核验边界：空记录缓存命中保持 partial，且覆盖不足 7 天时不摊薄 3d/7d 年化', async t => {
  const dir = makeTempDir();
  const clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  let emptyCalls = 0;

  // 1) 单腿 legFunding 返回空数组：首次与 5 分钟内缓存命中均须保持 partial 与空记录提示
  const emptyFeed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makeQuote({ exchange: 'binance', symbol: 'NEWUSDT', base: 'NEW', fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
        makeQuote({ exchange: 'bybit', symbol: 'NEWUSDT', base: 'NEW', fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      ],
      async legFunding() {
        emptyCalls++;
        return [];
      },
    }),
    enableExternalFallback: false,
    log: () => {},
  });
  t.after(() => {
    emptyFeed.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await emptyFeed.sampleOnce();
  const e1 = await emptyFeed.detailView('crypto:NEW', { longVenue: 'bybit', shortVenue: 'binance', hours: 72 });
  assert.ok(e1.settled);
  assert.equal(e1.settled.status, 'partial');
  assert.equal(e1.settled.long.status, 'partial');
  assert.match(e1.settled.long.reason, /暂无已结算记录/);
  const callsAfter1 = emptyCalls;
  const e2 = await emptyFeed.detailView('crypto:NEW', { longVenue: 'bybit', shortVenue: 'binance', hours: 72 });
  assert.ok(e2.settled);
  assert.equal(emptyCalls, callsAfter1, '空结果命中 5 分钟缓存不应重复请求');
  assert.equal(e2.settled.long.status, 'partial', '缓存命中空记录时必须维持 partial');
  assert.match(e2.settled.long.reason, /暂无已结算记录/);

  // 2) fundingHistory 仅覆盖近 48h：24h 年化正常计算，但 3d/7d 年化必须为 null 且状态标 partial
  const partialFeed = createFundingArbFeed({
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makeQuote({ exchange: 'binance', symbol: 'YOUNGUSDT', base: 'YOUNG', fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
        makeQuote({ exchange: 'bybit', symbol: 'YOUNGUSDT', base: 'YOUNG', fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      ],
      async fundingHistory() {
        const covFrom = clock - 48 * 3_600_000;
        const recs = [
          { time: clock - 36 * 3_600_000, rate: 0.0005 },
          { time: clock - 12 * 3_600_000, rate: 0.0005 },
        ];
        return {
          schemaVersion: 1,
          generatedAt: clock,
          legs: {
            'bybit:YOUNGUSDT': { key: 'bybit:YOUNGUSDT', exchange: 'bybit', symbol: 'YOUNGUSDT', identity: 'bybit:YOUNGUSDT', status: 'ready', backfillComplete: true, fetchedAt: clock - 1_000, coverage: { from: covFrom, to: clock }, records: recs, error: '' },
            'binance:YOUNGUSDT': { key: 'binance:YOUNGUSDT', exchange: 'binance', symbol: 'YOUNGUSDT', identity: 'binance:YOUNGUSDT', status: 'ready', backfillComplete: true, fetchedAt: clock - 1_000, coverage: { from: covFrom, to: clock }, records: recs, error: '' },
          },
        };
      },
    }),
    enableExternalFallback: false,
    log: () => {},
  });
  t.after(() => partialFeed.close());
  await partialFeed.sampleOnce();
  const p = await partialFeed.detailView('crypto:YOUNG', { longVenue: 'bybit', shortVenue: 'binance', hours: 72 });
  assert.ok(p.settled);
  assert.equal(p.settled.long.status, 'partial');
  assert.ok(p.settled.long.ann24h !== null, '48h 覆盖包含完整 24h 窗口');
  assert.equal(p.settled.long.ann3d, null, '48h 覆盖不足 72h 时不得摊薄 3d 年化');
  assert.equal(p.settled.long.ann7d, null, '48h 覆盖不足 168h 时不得摊薄 7d 年化');
});

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 15, 16);

function fundingLeg(exchange: string, end: number, hours: number, rate: number, symbol = 'CAPUSDT'): PerpetualFundingLeg {
  const key = exchange + ':' + symbol;
  const records = [];
  for (let time = end - 192 * HOUR; time <= end; time += hours * HOUR) records.push({ time, rate });
  return {
    exchange, symbol, key, identity: key, status: 'ready', error: '', records, fetchedAt: end,
    coverage: { from: end - 192 * HOUR, to: end }, freshUntil: end + hours * HOUR,
    schedule: { interval: hours * HOUR, anchor: end },
  };
}

function pairFeed(getLegs: () => PerpetualFundingLeg[]) {
  let ts = START;
  let running = true;
  let identity = 'bybit:CAPUSDT';
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => running,
      liveQuotes: () => ['binance', 'bybit'].map(exchange => makeQuote({
        exchange, symbol: 'CAPUSDT', base: 'CAP', historyIdentity: exchange === 'bybit' ? identity : 'binance:CAPUSDT',
        fundingRate: exchange === 'binance' ? 0.0008 : 0.00001, fundingIntervalHours: exchange === 'binance' ? 8 : 1,
        nextFundingAt: ts + HOUR, fundingAt: ts - 1_000, bidAskAt: ts - 1_000,
        takerFeeRate: 0.00055, takerFeeAt: ts - 1_000, takerFeeSource: 'bybit-standard',
      })),
      async fundingHistory() {
        return { schemaVersion: 1, generatedAt: ts, legs: Object.fromEntries(getLegs().map(leg => [leg.key, leg])) };
      },
    }),
  });
  return { feed, advance: (ms: number) => { ts += ms; }, stop: () => { running = false; }, relist: () => { identity = 'new'; } };
}

test('已结算历史：共同截止、不同周期、方向互换与零净收益均独立于本地样本', async t => {
  const a = fundingLeg('bybit', START, 1, 0.00001);
  const b = fundingLeg('binance', START - 2 * HOUR, 8, 0.0002);
  // 较晚两个小时的费率不应落入共同窗口
  a.records.at(-1)!.rate = 0.5;
  const { feed, advance, stop } = pairFeed(() => [a, b]);
  t.after(() => feed.close());
  await feed.sampleOnce();
  const current = feed.stateView().rows[0];
  assert.equal(current.historySource, 'settled');
  assert.equal(current.historyAsOf, START - 2 * HOUR);
  assert.equal(current.historyMeanAnn, 0.1314); // (3 * 0.0002 - 24 * 0.00001) * 365
  assert.equal(current.stability?.grade, 'insufficient');
  assert.equal(current.stability?.samples, 1);
  assert.equal(current.cost.paybackBasisUsed, 'settled');
  assert.ok(current.cost.paybackDays! > 0);
  assert.equal(feed.stateView({ paybackBasis: 'current' }).rows[0].cost.paybackBasisUsed, 'current');
  const inverse = await feed.detailView('crypto:CAP', { hours: 168, longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(inverse.selectedPair?.historyMeanAnn, -0.1314);
  assert.equal(inverse.settled?.netAnn7d, -0.1314);
  assert.equal(inverse.selectedPair?.cost.paybackDays, null);
  assert.equal(inverse.selectedPair?.cost.paybackBasisUsed, 'settled');
  assert.equal(inverse.history.points.length, 1);
  const watch = feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(watch.watchlist[0].opportunity?.historyMeanAnn, -0.1314);
  for (const row of b.records) row.rate = 0.00008;
  const zero = await feed.detailView('crypto:CAP', { hours: 24 });
  assert.equal(zero.selectedPair?.historyMeanAnn, 0);
  assert.equal(zero.selectedPair?.cost.paybackDays, null);
  assert.equal(feed.stateView().rows[0].historyMeanAnn, 0);
  advance(HOUR + 1);
  assert.equal(feed.stateView().rows[0].historySource, null, '命中窗口缓存也必须检查新鲜度');
  assert.equal(feed.stateView().rows[0].cost.paybackBasisUsed, 'current');
  a.freshUntil = START + 2 * HOUR;
  await feed.detailView('crypto:CAP');
  assert.equal(feed.stateView().rows[0].historySource, 'settled');
  stop();
  assert.equal(feed.stateView().rows[0].historySource, null);
});

test('已结算历史：断档按窗口独立回退，末笔缺失、查询失败和合约换代不得复用', async t => {
  const a = fundingLeg('bybit', START, 1, 0.00001);
  const b = fundingLeg('binance', START, 8, 0.0002);
  a.records = a.records.filter(r => r.time !== START - 48 * HOUR);
  const { feed, relist } = pairFeed(() => [a, b]);
  t.after(() => feed.close());
  await feed.sampleOnce();
  assert.equal(feed.stateView({ window: '24h' }).rows[0].historySource, 'settled');
  for (const window of ['3d', '7d'] as const) {
    const row = feed.stateView({ window }).rows[0];
    assert.equal(row.historySource, null);
    assert.equal(row.historyMeanAnn, null);
    assert.equal(row.cost.paybackBasisUsed, 'current');
  }
  const read = () => feed.detailView('crypto:CAP', { hours: 24 });
  const last = a.records.pop()!;
  const missing = await read();
  assert.equal(missing.selectedPair?.historyMeanAnn, null);
  assert.equal(missing.settled?.netAnn24h, null);
  a.records.push(last);
  a.status = 'error';
  assert.equal((await read()).selectedPair?.historyMeanAnn, null);
  a.status = 'ready';
  assert.equal((await read()).selectedPair?.historySource, 'settled');
  relist();
  await feed.sampleOnce();
  assert.equal(feed.stateView().rows[0].historySource, null, '同名重挂不得采纳上一代的历史');
  assert.equal((await read()).selectedPair?.historyMeanAnn, null);
});

test('全市场历史：按腿复用，限批、可见页优先、轮转并从首次失败中恢复', async t => {
  let ts = START;
  const batches: string[][] = [];
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => Array.from({ length: 35 }, (_, i) => ['binance', 'bybit', 'gate', 'aster'].map(exchange => makeQuote({
        exchange, base: 'COIN' + i, symbol: 'COIN' + i + 'USDT', fundingAt: ts - 1_000, bidAskAt: ts - 1_000,
      }))).flat(),
      async fundingHistory(input) {
        const { pairs } = input as { pairs: { longKey: string; shortKey: string; base: string }[] };
        batches.push(pairs.map(p => p.base));
        if (batches.length === 1) throw Error('cache busy');
        const legs: Record<string, PerpetualFundingLeg> = {};
        for (const pair of pairs) {
          for (const key of [pair.longKey, pair.shortKey]) {
            const [exchange, symbol] = key.split(':');
            legs[key] = fundingLeg(exchange, START, 8, 0, symbol);
          }
        }
        return { schemaVersion: 1, generatedAt: ts, legs };
      },
    }),
  });
  t.after(() => feed.close());
  feed.stateView({ search: 'COIN34' }, { touch: true });
  assert.equal(batches.length, 0, '列表读取不阻塞也不发起网络请求');
  await feed.sampleOnce();
  assert.ok(batches[0].includes('COIN34'));
  assert.equal(feed.stateView().rows[0].historyMeanAnn, null);
  for (const step of [5_000, 5_000, 50_000]) {
    ts += step;
    await feed.sampleOnce();
  }
  assert.deepEqual(batches.map(batch => batch.length), [30, 30, 10, 30]);
  const rows = [1, 2].flatMap(page => feed.stateView({ viewMode: 'allPairs', pageSize: 200, page }).rows);
  assert.equal(rows.length, 35 * 6);
  assert.ok(rows.every(row => row.historySource === 'settled'));
});

test('合约历史服务分段回补后，首段可用 24h 和 3d、次段补齐 7d，列表不等待交易所', async t => {
  let ts = START;
  const quotes = ['bybit', 'binance'].map(exchange => {
    const market = { id: exchange + ':CAPUSDT', exchange, symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT' };
    return {
      ...market, historyIdentity: perpetualPriceIdentity(market), fundingIntervalHours: 8, nextFundingAt: START + 8 * HOUR,
      fundingRate: exchange === 'binance' ? 0.0005 : 0, fundingAt: START - 1_000, sourceTime: START, receivedAt: START,
      bid: 1, ask: 1.01, mark: 1, last: 1, transport: 'rest' as const,
    };
  });
  const service = createPerpetualFundingHistoryService({
    clock: () => ts, getSnapshot: () => ({ quotes }), getMarket: exchange => quotes.find(q => q.exchange === exchange),
    reader: async (market, range) => fundingLeg(market.exchange, START, 8, market.exchange === 'binance' ? 0.0002 : 0.0001)
      .records.filter(r => range.from <= r.time && r.time <= range.to),
  });
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({ running: () => true, liveQuotes: () => quotes, fundingHistory: async input => service.read(input) }),
  });
  t.after(async () => { feed.close(); await service.stop(); });
  await feed.sampleOnce();
  assert.equal(service.metrics().cached, 2);
  assert.equal(feed.stateView().rows[0].historySource, null);
  service.start();
  await service.collect();
  ts += 5_000;
  await feed.sampleOnce();
  assert.equal(feed.stateView().rows[0].historyMeanAnn, 0.1095);
  assert.equal(feed.stateView({ window: '3d' }).rows[0].historyMeanAnn, 0.1095);
  assert.equal(feed.stateView({ window: '7d' }).rows[0].historyMeanAnn, null);
  await service.collect();
  ts += 5_000;
  await feed.sampleOnce();
  assert.equal(feed.stateView({ window: '7d' }).rows[0].historyMeanAnn, 0.1095);
});

test('无效合约整批拒绝后隔离重查，关停解除未完成的缓存读取', async t => {
  let ts = START;
  let mode: 'reject' | 'hold' = 'reject';
  const feed = createFundingArbFeed({
    now: () => ts, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => ['BAD', 'CAP'].flatMap(base => ['bybit', 'binance'].map(exchange =>
        makeQuote({ exchange, base, symbol: base + 'USDT', fundingAt: ts - 1_000 }))),
      async fundingHistory(input) {
        if (mode === 'hold') return new Promise<never>(() => {});
        const { pairs } = input as { pairs: { base: string }[] };
        if (pairs.some(p => p.base === 'BAD')) throw Object.assign(Error('invalid pair'), { status: 400 });
        const legs = [fundingLeg('bybit', START, 8, 0.0001), fundingLeg('binance', START, 8, 0.0002)];
        return { schemaVersion: 1, generatedAt: ts, legs: Object.fromEntries(legs.map(leg => [leg.key, leg])) };
      },
    }),
  });
  t.after(() => feed.close());
  for (let i = 0; i < 3; i++) {
    await feed.sampleOnce();
    ts += 5_000;
  }
  assert.equal(feed.stateView({ search: 'CAP' }).rows[0].historySource, 'settled');
  assert.equal(feed.stateView({ search: 'BAD' }).rows[0].historySource, null);
  mode = 'hold';
  ts += HOUR;
  const running = feed.sampleOnce();
  feed.shutdown();
  await running;
  assert.equal(feed.stateView({ search: 'CAP' }).rows[0].historySource, null);
});

test('换腿前后按共同截止比较，共用空腿多出的两笔结算不会虚增提升', async t => {
  const old = fundingLeg('binance', START - 2 * HOUR, 8, 0);
  const alt = fundingLeg('gate', START, 1, 0);
  const shared = fundingLeg('bybit', START, 1, 0);
  for (const r of shared.records.slice(-2)) r.rate = 0.0005;
  const feed = createFundingArbFeed({
    now: () => START, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [old, alt, shared].map(leg => makeQuote({
        exchange: leg.exchange, symbol: leg.symbol, fundingAt: START - 1_000,
        fundingRate: leg === shared ? 0.0005 : 0, fundingIntervalHours: leg === old ? 8 : 1,
      })),
      async fundingHistory() {
        return { schemaVersion: 1, generatedAt: START, legs: { [old.key]: old, [alt.key]: alt, [shared.key]: shared } };
      },
    }),
  });
  t.after(() => feed.close());
  await feed.sampleOnce();
  for (const longVenue of ['binance', 'gate'] as const) {
    const detail = await feed.detailView('crypto:CAP', { longVenue, shortVenue: 'bybit', hours: 24 });
    assert.equal(detail.selectedPair?.historyMeanAnn, longVenue === 'binance' ? 0 : 0.365);
    assert.equal(detail.betterLeg, null, '换腿不改变共用空腿在同一窗口的累计');
  }
  // 对齐后确有收益时仍应推荐，覆盖原组合截止较晚的路径。
  for (const r of alt.records) r.rate = 0.00001;
  const result = await feed.detailView('crypto:CAP', { longVenue: 'gate', shortVenue: 'bybit', hours: 24 });
  assert.equal(result.betterLeg?.liftBasis, 'settled');
  assert.equal(result.betterLeg?.liftAnn, 0.0876);
});

test('详情单腿失效时按各自截止显示，不用旧覆盖截断另一侧的近 24 小时', async t => {
  const stale = fundingLeg('binance', START - 48 * HOUR, 8, 0);
  const live = fundingLeg('bybit', START, 1, 0);
  for (const r of live.records.slice(-24)) r.rate = 0.0005;
  const { feed } = pairFeed(() => [stale, live]);
  t.after(() => feed.close());
  await feed.sampleOnce();
  for (const status of ['ready', 'error'] as const) {
    stale.status = status;
    const detail = await feed.detailView('crypto:CAP', { longVenue: 'binance', shortVenue: 'bybit', hours: 24 });
    assert.equal(detail.settled?.long.status, status === 'ready' ? 'stale' : 'error');
    assert.equal(detail.settled?.long.asOf, START - 48 * HOUR);
    assert.equal(detail.settled?.short.status, 'ready');
    assert.equal(detail.settled?.short.asOf, START);
    assert.equal(detail.settled?.short.sum24hPct, 1.2);
    assert.equal(detail.settled?.netAnn24h, null);
    assert.equal(detail.selectedPair?.historySource, null);
  }
});

test('只有一侧可查且单腿接口拒绝时，明确表示失败或不支持，不伪装成正在回补', async t => {
  for (const code of ['UNSUPPORTED', 'NETWORK']) {
    const feed = createFundingArbFeed({
      now: () => START, enableExternalFallback: false,
      perpetual: () => ({
        running: () => true,
        liveQuotes: () => ['bybit', 'kraken'].map(exchange => makeQuote({ exchange, fundingAt: START - 1000 })),
        async legFunding() { throw Object.assign(Error('sensitive internal details'), { code }); },
      }),
    });
    t.after(() => feed.close());
    const { settled } = await feed.detailView('crypto:CAP', { longVenue: 'bybit', shortVenue: 'kraken' });
    assert.equal(settled?.long.status, code === 'UNSUPPORTED' ? 'unsupported' : 'error');
    assert.equal(settled?.short.status, 'unsupported');
    assert.match(settled!.long.reason, code === 'UNSUPPORTED' ? /不支持/ : /读取失败/);
    assert.doesNotMatch(JSON.stringify(settled), /sensitive|pending/);
    assert.equal(settled?.netAnn24h, null);
  }
});

test('周期仍为 8h，结算时刻提前时重查历史，正常滚动不会重建批次', async t => {
  let now = START + 60_000;
  let next = START + 8 * HOUR;
  let reads = 0;
  const feed = createFundingArbFeed({
    now: () => now, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => ['bybit', 'binance'].map(exchange => makeQuote({
        exchange, fundingAt: now - 1_000, nextFundingAt: next, fundingIntervalHours: 8,
        fundingRate: exchange === 'binance' ? 0.0005 : 0,
      })),
      async fundingHistory() {
        reads++;
        const end = reads === 1 ? START : START + 4 * HOUR;
        const bybit = fundingLeg('bybit', end, 8, 0.0002);
        const binance = fundingLeg('binance', end, 8, reads === 1 ? 0 : 0.0007);
        for (const leg of [bybit, binance]) leg.nextRefreshAt = end + 8 * HOUR;
        return { schemaVersion: 1, generatedAt: now, legs: { [bybit.key]: bybit, [binance.key]: binance } };
      },
    }),
  });
  t.after(() => feed.close());
  await feed.sampleOnce();
  assert.equal(feed.stateView().rows[0].historyMeanAnn, -0.219);
  now += 4 * HOUR;
  next = START + 12 * HOUR;
  await feed.sampleOnce();
  assert.equal(reads, 2);
  assert.equal(feed.stateView().rows[0].historyMeanAnn, 0.5475);
  now += 60_000;
  next += 8 * HOUR;
  await feed.sampleOnce();
  assert.equal(reads, 2);
});
