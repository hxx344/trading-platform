// 跨所资金费套利监控（fundingArb）核心单测：快照归一化、稳定性与成本数学、L214 持久化、自选与 HTTP 安全红线。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import { fundingArbHttp } from '../src/funding-arb/http.ts';
import { buildFundingArbSnapshot, snapshotExpiryAt, type FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { legIdentity } from '../src/funding-arb/tracking.ts';
import { FUNDING_ARB_DB_FILE, openFundingArbStore } from '../src/funding-arb/store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_MAX_WATCHLIST,
  FUNDING_ARB_STEP_MS,
  buildAllCandidatePairs,
  buildOpportunityRow,
  computeOpenCloseSpread,
  computePairStabilityFromArrays,
  evaluateBetterLegRecommendation,
  filterAndPaginateOpportunities,
  fundingArbBucketFloor,
  queryStateOpportunities,
  reageSnapshot,
  type FundingArbSortKey,
  type FundingArbStateQuery,
  type FundingArbVenueLeg,
} from '../src/funding-arb/types.ts';
import { READ_VERSION, ReadViewCache } from '../src/read-view.ts';
import { readViewReply } from '../src/read-view-server.ts';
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

test('资金费快照与缓存同一毫秒跨期，倒计时先到不沿用旧费率，费率先到保留真实零', () => {
  const start = 1_760_000_000_000, due = start + 1_000;
  const quote = makeQuote({ fundingAt: start, fundingIntervalHours: 1, nextFundingAt: due + 3_600_000, nextFundingAtUpdatedAt: start + 1 });
  const build = (now: number) => buildFundingArbSnapshot({ now, monitorRunning: true, monitorQuotes: [quote] });
  const before = build(due - 1);
  assert.equal(before.byAsset.get('crypto:CAP')![0]!.annualized, 4.38);
  assert.equal(snapshotExpiryAt(before, due - 1), due - 1);
  assert.equal(reageSnapshot(before, due).byAsset.size, 0);
  assert.equal(build(due).byAsset.size, 0);
  Object.assign(quote, { fundingAt: due, fundingRate: 0, nextFundingAt: due });
  assert.equal(build(due).byAsset.get('crypto:CAP')![0]!.annualized, 0);
  Object.assign(quote, { fundingAt: start, fundingVenueAt: due, nextFundingAtUpdatedAt: start, nextFundingAt: due + 3_600_000 });
  const capped = build(due - 1);
  assert.equal(reageSnapshot(capped, due).byAsset.get('crypto:CAP')![0]!.annualized, 0);
  assert.equal(build(due).byAsset.get('crypto:CAP')![0]!.fundingAt, start);
  quote.fundingVenueAt = start + 6_000;
  assert.equal(build(due).byAsset.size, 0, '异常未来时钟不能证明是新一期');
  Object.assign(quote, { fundingAt: start + 500, fundingVenueAt: undefined, fundingRate: 0.002 });
  const late = build(due - 1);
  assert.equal(late.byAsset.get('crypto:CAP')![0]!.annualized, 17.52);
  assert.equal(snapshotExpiryAt(late, due - 1), due - 1);
  assert.equal(reageSnapshot(late, due).byAsset.size, 0);
  assert.equal(build(due).byAsset.size, 0);
});

test('公开资金费回退按合约原时刻判龄，不让本批抓取时间给旧行续期', () => {
  const now = 1_760_000_000_000, observedAt = now - 299_999;
  const build = (at: number) => buildFundingArbSnapshot({
    now: at, monitorRunning: false, monitorQuotes: [],
    fallbackExternal: {
      summary: { source: 'public_rest', updatedAt: now, matchedSymbols: 1, venues: [] },
      byKey: new Map([['crypto:ETH', [{
        venue: 'binance', symbol: 'ETHUSDT', annualized: 1.095, rate: 0.001,
        observedAt, intervalHours: 8, nextAt: now + 3_600_000,
      }]]]),
    },
  });
  assert.equal(build(now + 1).byAsset.get('crypto:ETH')![0]!.fundingAt, observedAt);
  assert.equal(build(now + 2).byAsset.size, 0);
});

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

test('HTTP 安全红线与按需已结算核验：401/403 只读令牌/CSRF/exactKeys/冷却/含 Kraken 的单腿校验', async t => {
  const dir = makeTempDir();
  const harness = createHarness();
  let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  let legFundingCalls = 0;

  const perpReader: FundingArbPerpetualReader = {
    running: () => true,
    fundingIssues: q => {
      if (q.venue === 'bybit') throw Error('/private/secret.sqlite');
      return { at: clock, total: 0, pages: 1, page: q.page, items: [] };
    },
    retryFunding: input => {
      if (input.symbol !== 'CAPUSDT') throw Error('/private/secret.sqlite');
      return { queued: true, nextAt: clock + 60_000 };
    },
    liveQuotes: () => [
      makeQuote({ exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.00075, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      makeQuote({ exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.00012, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
      makeQuote({ exchange: 'kraken', symbol: 'PF_CAPUSD', base: 'CAP', quoteCurrency: 'USD', fundingRate: 0.00005, fundingIntervalHours: 1, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
    ],
    async legFunding(exchange, _symbol, range) {
      legFundingCalls++;
      const step = (exchange === 'kraken' ? 1 : 8) * 3_600_000;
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
      fundingIssues: feed.fundingIssues,
      retryFunding: feed.retryFunding,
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

  // 预先保存一条带私有备注与告警开关的自选对，验证 public-only 令牌零跨范围泄露，且 state/detail 均 0 外网请求
  const seededWatch = feed.saveWatchlist({
    assetKey: 'crypto:CAP',
    longVenue: 'bybit',
    shortVenue: 'binance',
    note: 'PRIVATE-WATCH-NOTE-SECRET',
    alertEnabled: true,
    minGapAnnPct: 10,
  });
  const seededWatchId = seededWatch.watchlist[0]!.record.id;
  const callsBeforeRead = legFundingCalls;

  // 1) 未登录 401
  assert.equal((await fetch(`${base}/api/funding-arb/state`)).status, 401);

  // 2) public 与全范围只读令牌可读 /api/funding-arb/{state,detail}（0 外网，public 严格隔离全部私有自选字段与 watch 追踪组），告警与写路由仍 403
  const pubState = await fetch(`${base}/api/funding-arb/state`, { headers: { authorization: `Bearer ${pubTok}` } });
  assert.equal(pubState.status, 200);
  const pubStateText = await pubState.text();
  assert.equal(pubStateText.includes('PRIVATE-WATCH-NOTE-SECRET'), false, 'public 令牌不得看到自选备注');
  const pubStateJson = JSON.parse(pubStateText) as {
    kpi: Record<string, unknown>;
    rows: Record<string, unknown>[];
    tracking?: { stats: { group: string }[] } | null;
    watchlist?: unknown;
    watchlistCount?: unknown;
  };
  assert.equal('watchlist' in pubStateJson, false, 'public 令牌不应看到自选列表');
  assert.equal('watchlistCount' in pubStateJson, false, 'public 令牌不应看到顶层 watchlistCount');
  assert.equal('watchlistCount' in pubStateJson.kpi, false, 'public 令牌不应看到 kpi.watchlistCount');
  assert.equal('watchlistAlertCount' in pubStateJson.kpi, false, 'public 令牌不应看到 kpi.watchlistAlertCount');
  assert.equal(pubStateJson.rows.some(r => 'watchedId' in r), false, 'public 令牌行内不应包含 watchedId');
  assert.equal((pubStateJson.tracking?.stats ?? []).some(s => s.group === 'watch'), false, 'public 令牌不得包含 watch 分组追踪统计');

  const detailUrl = `${base}/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=bybit&shortVenue=binance`;
  const pubDetail = await fetch(detailUrl, { headers: { authorization: `Bearer ${pubTok}` } });
  assert.equal(pubDetail.status, 200);
  const pubDetailText = await pubDetail.text();
  assert.equal(pubDetailText.includes('PRIVATE-WATCH-NOTE-SECRET'), false);
  const pubDetailJson = JSON.parse(pubDetailText) as {
    pausedVenues: unknown[];
    selectedPair: Record<string, unknown> | null;
    watchlistMatches?: unknown;
    watchlistMatchCount?: unknown;
  };
  assert.equal('watchlistMatches' in pubDetailJson, false, 'public 令牌 detail 不得包含 watchlistMatches');
  assert.deepEqual(pubDetailJson.pausedVenues, []);
  assert.equal('watchlistMatchCount' in pubDetailJson, false, 'public 令牌 detail 不得包含 watchlistMatchCount');
  assert.equal(pubDetailJson.selectedPair !== null && 'watchedId' in pubDetailJson.selectedPair, false, 'public 令牌 detail selectedPair 不得包含 watchedId');
  assert.equal(legFundingCalls, callsBeforeRead, '只读令牌 state/detail 须保持 noFetch=true（0 外部拉取）');

  const fullState = await fetch(`${base}/api/funding-arb/state`, { headers: { authorization: `Bearer ${fullTok}` } });
  assert.equal(fullState.status, 200);
  const fullStateText = await fullState.text();
  assert.equal(fullStateText.includes('PRIVATE-WATCH-NOTE-SECRET'), false, 'portfolio 令牌同样剥离自由文本 note');
  const fullStateJson = JSON.parse(fullStateText) as Record<string, unknown>;
  assert.equal(Array.isArray(fullStateJson.watchlist), true, '带 portfolio 令牌可见脱敏自选列表');
  const fullDetail = await fetch(detailUrl, { headers: { authorization: `Bearer ${fullTok}` } });
  assert.equal(fullDetail.status, 200);
  const fullDetailJson = await fullDetail.json() as { watchlistMatchCount: number; watchlistMatches: unknown[] };
  assert.equal(fullDetailJson.watchlistMatchCount, 1);
  assert.equal(fullDetailJson.watchlistMatches.length, 1);
  assert.equal(legFundingCalls, callsBeforeRead, '全范围只读令牌 detail 同样须 0 外部拉取');
  // 清理预置自选，避免干扰后续 step 5 正常新增同一对的 writeEpoch 断言
  feed.deleteWatchlist(seededWatchId);
  for (const tok of [pubTok, fullTok]) {
    const r = await fetch(`${base}/api/funding-arb/alerts`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(r.status, 403);
    const body = await r.json() as { code: string };
    assert.equal(body.code, 'read_only');
  }

  // 登录网页会话
  const login = await fetch(`${base}/login?token=funding-arb-session-tok`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  const archive = base + '/api/funding-arb/backfill';
  const retry = { venue: 'binance', symbol: 'CAPUSDT', token: 'failure-id', requestId: 'request-id' };
  const postRetry = (body: unknown, headers: Record<string, string> = { cookie, 'x-pa-executor': '1' }) =>
    fetch(archive + '/retry', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await fetch(archive + '?filter=failed')).status, 401);
  assert.equal((await postRetry(retry, { 'x-pa-executor': '1' })).status, 401);
  for (const tok of [pubTok, fullTok]) {
    const headers = { authorization: `Bearer ${tok}`, 'x-pa-executor': '1' };
    const bf = await fetch(archive + '?filter=failed', { headers });
    assert.equal(bf.status, 200);
    const bfText = await bf.text();
    assert.equal(bfText.includes('"token":'), false, '只读 backfill 不得返回重试写操作 token');
    assert.equal((await postRetry(retry, headers)).status, 403);
  }
  assert.equal((await postRetry(retry, { cookie })).status, 403);
  assert.equal((await postRetry({ ...retry, at: 0 })).status, 400);
  assert.equal((await postRetry({ ...retry, venue: 'all' })).status, 400);
  assert.equal((await postRetry({ ...retry, symbol: 'X/Y' })).status, 400);
  for (const q of ['filter=other', 'filter=failed&page=0', 'filter=gaps&gapPage=1', 'filter=new&filter=short',
    'filter=short&page=10001', 'filter=failed&venue=bad', 'filter=gaps&venue=all&symbol=ABC&gapPage=1']) {
    assert.equal((await fetch(archive + '?' + q, { headers: { cookie } })).status, 400, q);
  }
  const list = await fetch(archive + '?venue=binance&filter=gaps&page=1&symbol=CAPUSDT&gapPage=2', { headers: { cookie } });
  assert.equal(list.status, 200);
  assert.deepEqual(await (await postRetry(retry)).json(), { queued: true, nextAt: clock + 60_000 });
  for (const response of [await postRetry({ ...retry, symbol: 'ERR' }),
    await fetch(archive + '?filter=failed&venue=bybit', { headers: { cookie } })]) {
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private|secret/i);
  }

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

  for (const invalid of ['notional=0', 'holdingHours=3.001', 'holdingHours=169', 'leverage=21', 'bufferPct=-1', 'slippageBps=NaN']) {
    const res = await fetch(`${base}/api/funding-arb/state?${invalid}`, { headers: { cookie } });
    assert.equal(res.status, 400, invalid);
  }
  const scenario = await fetch(`${base}/api/funding-arb/state?notional=1800&holdingHours=48&sort=netDesc`, { headers: { cookie } });
  const scenarioView = await scenario.json() as { rows: { economics: { notional: number; holdingHours: number } }[] };
  assert.equal(scenarioView.rows[0]!.economics.notional, 1800);
  assert.equal(scenarioView.rows[0]!.economics.holdingHours, 48);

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

  // 7) 按需已结算历史核验，带 5 分钟缓存。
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

  // 另一腿不支持时仍保留 Kraken 实际按小时结算的累计。
  const mixed = await (await fetch(`${base}/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=variational&shortVenue=kraken&hours=72`, {
    headers: { cookie },
  })).json() as { settled: { status: string; long: { status: string }; short: { status: string; sum24hPct: number } } };
  assert.equal(mixed.settled.status, 'partial');
  assert.equal(mixed.settled.long.status, 'unsupported');
  assert.equal(mixed.settled.short.status, 'ready');
  assert.equal(mixed.settled.short.sum24hPct, 0.24);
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
  const nextAt = (step: number) => START + HOUR + Math.max(0, Math.floor((ts - START - HOUR) / step) + 1) * step;
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => running,
      liveQuotes: () => ['binance', 'bybit'].map(exchange => makeQuote({
        exchange, symbol: 'CAPUSDT', base: 'CAP', historyIdentity: exchange === 'bybit' ? identity : 'binance:CAPUSDT',
        fundingRate: exchange === 'binance' ? 0.0008 : 0.00001, fundingIntervalHours: exchange === 'binance' ? 8 : 1,
        // 下次结算从 START + 1h 起按各自周期滚动；页面读取会现取快照，不能让 8 小时周期每小时漂移。
        nextFundingAt: nextAt(exchange === 'binance' ? 8 * HOUR : HOUR), fundingAt: ts - 1_000, bidAskAt: ts - 1_000,
        takerFeeRate: 0.00055, takerFeeAt: ts - 1_000, takerFeeSource: 'bybit-standard',
      })),
      async fundingHistory() {
        return { schemaVersion: 1, generatedAt: ts, legs: Object.fromEntries(getLegs().map(leg => [leg.key, leg])) };
      },
    }),
  });
  return { feed, advance: (ms: number) => { ts += ms; }, stop: () => { running = false; }, relist: () => { identity = 'new'; } };
}

test('后台盘口不依赖页面，列表与详情共用同一档位，Var 不用 1k 档代替其他档位的历史', async t => {
  let clock = START;
  let frozen: number | null = null;
  const feed = createFundingArbFeed({
    now: () => clock, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [makeQuote({
        exchange: 'lighter', symbol: 'CAP', quoteCurrency: 'USDC', fundingRate: -0.0001,
        fundingIntervalHours: 1, nextFundingAt: clock + HOUR / 2, fundingAt: clock, bidAskAt: frozen ?? clock,
        bid: 0.9998, ask: 1.0002,
      })],
    }),
    varDirectory: () => {
      const detail = makeVarDetail({ nextFundingAt: clock + HOUR / 2 });
      detail.quotes!.updatedAt = frozen ?? clock;
      return { fetchedAt: frozen ?? clock, rows: [detail] };
    },
  });
  t.after(() => feed.close());
  for (let i = 0; i <= 16; i++) {
    clock = START + i * FUNDING_ARB_STEP_MS;
    await feed.sampleOnce();
  }
  const query = { execMode: 'maker', holdingHours: 6, notional: 3500, leverage: 3, bufferPct: 5 } as const;
  const row = feed.stateView(query).rows[0];
  assert.equal(row.basis?.history.samples, 17);
  assert.ok(row.basis!.entryBps! > 0 && row.basis!.zero.netUsd! > row.economics.netUsd!);
  assert.ok(Math.abs(row.basis!.mean.spreadUsd!) < 1e-8);
  const detail = await feed.detailView('crypto:CAP', { ...query, hours: 24, longVenue: 'lighter', shortVenue: 'variational' });
  assert.deepEqual(detail.selectedPair?.basis, row.basis);
  const large = feed.stateView({ ...query, varTier: '100k' }).rows[0];
  assert.notEqual(large.basis?.entryBps, row.basis?.entryBps);
  assert.equal(large.basis?.mean.netUsd, null);
  assert.match(large.basis!.history.note!, /1k/);
  // 页面读取时现取盘口：盘口本身停更才算过期，与后台采样是否刚跑过无关。
  clock += 61_000;
  const live = feed.stateView(query).rows[0];
  assert.notEqual(live.basis?.zero.spreadUsd, null);
  frozen = clock - 61_000;
  clock += 5_001;
  const stale = feed.stateView(query).rows[0];
  assert.equal(stale.basis?.zero.spreadUsd, null);
  assert.equal(stale.basis?.mean.netUsd, null);
});

test('已结算历史：共同截止、不同周期、方向互换与零净收益均独立于本地样本', async t => {
  const a = fundingLeg('bybit', START, 1, 0.00001);
  const b = fundingLeg('binance', START - 2 * HOUR, 8, 0.0002);
  // 较晚两个小时的费率不应落入共同窗口
  a.records.at(-1)!.rate = 0.5;
  const { feed, advance, stop } = pairFeed(() => [a, b]);
  t.after(() => feed.close());
  await feed.sampleOnce();
  const current = feed.stateView().rows[0];
  assert.equal(current.basis?.mean.netUsd, null, '已结算费率无法补足历史基差');
  assert.equal(current.historySource, 'settled');
  assert.equal(current.settledStatus, 'ready');
  assert.equal(current.historyAsOf, START - 2 * HOUR);
  assert.equal(current.historyMeanAnn, 0.1314); // (3 * 0.0002 - 24 * 0.00001) * 365
  assert.equal(current.stability?.source, 'settled');
  assert.equal(current.stability?.stepHours, 8);
  assert.equal(current.stability?.grade, 'high');
  assert.equal(current.stability?.samples, 3);
  assert.equal(current.stability?.spanHours, 24);
  assert.equal(current.stability?.meanDiff, 0.1314); // 晚于共同截止的 0.5 费率绝不泄露进稳定度
  assert.equal(current.stability?.sameDirPct, 100);
  assert.equal(current.stability?.flips, 0);
  assert.equal(current.cost.paybackBasisUsed, 'settled');
  assert.ok(current.cost.paybackDays! > 0);
  assert.equal(feed.stateView({ paybackBasis: 'current' }).rows[0].cost.paybackBasisUsed, 'current');
  const inverse = await feed.detailView('crypto:CAP', { hours: 168, longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(inverse.selectedPair?.historyMeanAnn, -0.1314);
  assert.equal(inverse.settled?.netAnn7d, -0.1314);
  assert.equal(inverse.selectedPair?.stability?.source, 'settled');
  assert.equal(inverse.selectedPair?.stability?.meanDiff, -0.1314);
  assert.equal(inverse.selectedPair?.cost.paybackDays, null);
  assert.equal(inverse.selectedPair?.cost.paybackBasisUsed, 'settled');
  assert.equal(inverse.history.points.length, 1);
  const watch = feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(watch.watchlist[0].opportunity?.historyMeanAnn, -0.1314);
  for (const row of b.records) row.rate = 0.00008;
  const zero = await feed.detailView('crypto:CAP', { hours: 24 });
  assert.equal(zero.selectedPair?.historyMeanAnn, 0);
  assert.equal(zero.selectedPair?.stability?.meanDiff, 0);
  assert.equal(zero.selectedPair?.stability?.dominantDir, 'flat');
  assert.equal(zero.selectedPair?.stability?.grade, 'low');
  assert.equal(zero.selectedPair?.cost.paybackDays, null);
  assert.equal(feed.stateView().rows[0].historyMeanAnn, 0);
  advance(HOUR + 1);
  const staleRow = feed.stateView().rows[0];
  assert.equal(staleRow.historySource, null, '命中窗口缓存也必须检查新鲜度');
  assert.equal(staleRow.settledStatus, 'stale');
  assert.equal(staleRow.stability?.source, 'sampled');
  assert.equal(staleRow.stability?.grade, 'insufficient');
  assert.equal(staleRow.cost.paybackBasisUsed, 'current');
  a.freshUntil = START + 2 * HOUR;
  await feed.detailView('crypto:CAP');
  assert.equal(feed.stateView().rows[0].historySource, 'settled');
  stop();
  const stoppedRow = feed.stateView().rows[0];
  assert.equal(stoppedRow.historySource, null);
  assert.equal(stoppedRow.settledStatus, 'unavailable');
  assert.equal(stoppedRow.stability?.source, 'sampled');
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

test('全市场归档：榜单读取 500 腿外的长尾，趋势和详情仅按需取 32 天，持仓提示不进入响应', async t => {
  const recent = new Map<string, PerpetualFundingLeg>();
  const quotes = Array.from({ length: 260 }, (_, i) => ['binance', 'bybit'].map(exchange => {
    const base = 'TOKEN' + String(i).padStart(3, '0'), symbol = base + 'USDT';
    const rate = exchange === 'binance' ? 0.0002 : 0;
    const data = fundingLeg(exchange, START, 8, rate, symbol);
    recent.set(data.key, data);
    return makeQuote({ exchange, base, symbol, historyIdentity: data.identity,
      fundingAt: START - 1_000, bidAskAt: START - 1_000, nextFundingAt: START + 8 * HOUR,
      fundingRate: rate * (i + 1) / 260 });
  })).flat();
  let hints: ReadonlyMap<string, number> = new Map();
  let network = 0, peeks = 0;
  const fullReads: string[] = [];
  const feed = createFundingArbFeed({
    now: () => START, asyncHydrate: false, enableExternalFallback: false,
    heldContracts() {
      if (++peeks > 1) throw Error('账本暂不可用');
      return new Set(['binance:HELDUSDC']);
    },
    perpetual: () => ({
      running: () => true, liveQuotes: () => quotes,
      fundingPriority: keys => { hints = keys; },
      fundingArchive(key, full) {
        const leg = recent.get(key);
        if (!full || !leg) return leg;
        fullReads.push(key);
        const from = START - 32 * 24 * HOUR;
        return { ...leg, coverage: { from, to: START },
          records: Array.from({ length: 97 }, (_, i) => ({ time: from + i * 8 * HOUR, rate: leg.records[0].rate })) };
      },
      async fundingHistory() { network++; throw Error('不应重复登记'); },
      async legFunding() { network++; throw Error('不应绕过归档直查'); },
    }),
  });
  t.after(() => feed.close());
  await feed.sampleOnce();
  assert.equal(hints.get('binance:HELDUSDC'), 5);
  assert.equal(hints.get('binance:TOKEN259USDT'), 1);
  assert.equal(hints.has('binance:TOKEN000USDT'), false, '低收益合约尚未得到任何优先级');
  const result = feed.stateView({ search: 'TOKEN000', window: '7d' }, { touch: true });
  const row = result.rows[0];
  assert.equal(row.historySource, 'settled');
  assert.equal(row.stability?.source, 'settled');
  assert.equal(row.historyMeanAnn, 0.219);
  assert.equal(row.trend?.[720], 0.219);
  assert.deepEqual(fullReads.sort(), ['binance:TOKEN000USDT', 'bybit:TOKEN000USDT']);
  assert.equal(hints.get('bybit:TOKEN000USDT'), 2);
  assert.doesNotMatch(JSON.stringify(result), /HELDUSDC/);
  const detail = await feed.detailView(row.assetKey, { longVenue: 'bybit', shortVenue: 'binance' });
  assert.equal(detail.settled?.netAnn7d, 0.219);
  assert.equal(detail.selectedPair?.trend?.[720], 0.219);
  const saved = feed.saveWatchlist({ assetKey: row.assetKey, longVenue: 'bybit', shortVenue: 'binance' });
  assert.equal(saved.watchlist[0].opportunity?.historySource, 'settled');
  assert.equal(hints.get('bybit:TOKEN000USDT'), 4);
  assert.equal(peeks, 1, '页面操作不读取账本');
  await feed.sampleOnce();
  assert.equal(hints.has('binance:HELDUSDC'), false);
  assert.equal(hints.get('bybit:TOKEN000USDT'), 4);
  assert.equal(network, 0);
});

test('归档消费：非同 base 配对复用单腿，身份、上市代次和完整窗口各自核实', async t => {
  const bybit = fundingLeg('bybit', START, 8, 0, 'PEPEUSDT'), binance = fundingLeg('binance', START, 8, 0.0002, '1000PEPEUSDT');
  const listedAt = START - 50 * 24 * HOUR;
  bybit.listedAt = listedAt;
  let candidate: PerpetualFundingLeg | undefined = bybit;
  let fullCandidate = bybit;
  let network = 0;
  const feed = createFundingArbFeed({
    now: () => START, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [bybit, binance].map(leg => makeQuote({
        exchange: leg.exchange, symbol: leg.symbol, base: leg.exchange === 'bybit' ? 'PEPE' : '1000PEPE',
        historyIdentity: leg.identity, listedAt: leg.listedAt,
        fundingAt: START - 1_000, nextFundingAt: START + 8 * HOUR, fundingRate: leg.records[0].rate,
      })),
      fundingArchive: (key, full) => key === bybit.key ? (full ? fullCandidate : candidate) : binance,
      async legFunding() { network++; throw Error('不应额外直查'); },
    }),
  });
  t.after(() => feed.close());
  await feed.sampleOnce();
  const row = () => feed.stateView().rows[0];
  assert.equal(row().historySource, 'settled');
  assert.equal(row().trend?.[24], 0.219);
  fullCandidate = { ...bybit, listedAt: null };
  assert.equal(row().trend?.[24], null);
  for (const bad of [undefined, { ...bybit, identity: 'other' }, { ...bybit, listedAt: null }, { ...bybit, listedAt: listedAt + HOUR }]) {
    candidate = bad;
    assert.equal(row().historySource, null);
    assert.equal(row().settledStatus, 'unavailable');
    const detail = await feed.detailView('crypto:PEPE', { longVenue: 'bybit', shortVenue: 'binance' });
    assert.equal(detail.settled?.netAnn24h, null);
    assert.equal(detail.settled?.short.ann24h, 0.219);
  }
  assert.equal(network, 0);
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
  assert.equal(feed.stateView({ search: 'BAD' }).rows[0].settledStatus, 'error');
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
        exchange: leg.exchange, symbol: leg.symbol, fundingAt: START - 1_000, bidAskAt: START - 1_000,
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
        liveQuotes: () => ['bybit', 'kraken'].map(exchange => makeQuote({ exchange, fundingAt: START - 1000,
          historyIdentity: exchange === 'kraken' ? null : undefined })),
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

test('自选与当前屏无条件插队、不因后台槽满被阻断，且后台追踪腿数受 300 腿上限约束', async t => {
  let ts = START;
  const batches: string[][] = [];
  const requestedLegs = new Set<string>();
  const pendingLeg = (key: string): PerpetualFundingLeg => {
    const [exchange, symbol] = key.split(':');
    return { key, exchange, symbol, identity: key, status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false };
  };
  let mode: 'pending' | 'ready' = 'pending';
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => Array.from({ length: 220 }, (_, i) => [
        makeQuote({ exchange: 'bybit', base: 'C' + i, symbol: 'C' + i + 'USDT', fundingRate: 0, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base: 'C' + i, symbol: 'C' + i + 'USDT', fundingRate: (i + 1) * 0.00001, fundingAt: ts - 1_000 }),
      ]).flat(),
      async fundingHistory(input) {
        const { pairs } = input as { pairs: { longKey: string; shortKey: string; base: string }[] };
        batches.push(pairs.map(p => p.base));
        const legs: Record<string, PerpetualFundingLeg> = {};
        for (const pair of pairs) {
          for (const key of [pair.longKey, pair.shortKey]) {
            requestedLegs.add(key);
            const [exchange, symbol] = key.split(':');
            legs[key] = mode === 'pending' ? pendingLeg(key) : fundingLeg(exchange, START, 8, 0.0001, symbol);
          }
        }
        return { schemaVersion: 1, generatedAt: ts, legs };
      },
    }),
  });
  t.after(() => feed.close());

  // 首轮后台填满 30 个 pending 活跃配对（最高净年化优先）
  await feed.sampleOnce();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 30);
  assert.ok(batches[0].includes('C219'), '后台优先选高实时净年化标的');
  assert.ok(!batches[0].includes('C0'), '低净年化标的未进入首批');

  // 后台活跃槽已满（30/30），此时加入自选 C0 并搜索 C5（匹配 C59..C50, C5）为当前可见屏：下一轮必须立刻按屏幕顺序插队
  feed.saveWatchlist({ assetKey: 'crypto:C0', longVenue: 'bybit', shortVenue: 'binance' });
  feed.stateView({ search: 'C5' }, { touch: true });
  ts += 5_000;
  await feed.sampleOnce();
  assert.equal(batches.length, 2);
  assert.equal(batches[1][0], 'C0', '自选对排在第一位无条件插队');
  assert.equal(batches[1][1], 'C59', '当前可见屏第 1 行紧随自选插队，不被满额后台队列阻塞');
  assert.equal(batches[1][2], 'C58', '当前可见行按屏幕展示顺序依次插队');

  // 全部返回 ready 后连续轮转，总追踪腿数受 MAX_TRACKED_LEGS=300 上限约束（不刷爆 500 腿缓存）
  mode = 'ready';
  requestedLegs.clear();
  for (let round = 0; round < 12; round++) {
    ts += 5_000;
    await feed.sampleOnce();
  }
  assert.ok(requestedLegs.size <= 300, `后台总追踪腿数应 <= 300，实际 ${requestedLegs.size}`);
  assert.ok(requestedLegs.size >= 290, `应充分利用至多 300 腿预算，实际 ${requestedLegs.size}`);
});

test('settledStatus 精确区分回补中、历史不足、暂不支持、读取失败、已过期与暂不可用', async t => {
  let ts = START;
  let running = true;
  const partialShort: PerpetualFundingLeg = {
    ...fundingLeg('bybit', START, 8, 0.0001, 'SHORTUSDT'),
    coverage: { from: START - 12 * HOUR, to: START },
    backfillComplete: true,
  };
  const partialShortB: PerpetualFundingLeg = {
    ...fundingLeg('binance', START, 8, 0.0003, 'SHORTUSDT'),
    coverage: { from: START - 12 * HOUR, to: START },
    backfillComplete: true,
  };
  const errLeg: PerpetualFundingLeg = {
    key: 'bybit:ERRUSDT', exchange: 'bybit', symbol: 'ERRUSDT', identity: 'bybit:ERRUSDT',
    status: 'error', fetchedAt: null, coverage: null, records: [], error: 'upstream 500',
  };
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => running,
      liveQuotes: () => [
        makeQuote({ exchange: 'bybit', base: 'PEND', symbol: 'PENDUSDT', fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base: 'PEND', symbol: 'PENDUSDT', fundingRate: 0.0004, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'bybit', base: 'SHORT', symbol: 'SHORTUSDT', fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base: 'SHORT', symbol: 'SHORTUSDT', fundingRate: 0.0004, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'bybit', base: 'ERR', symbol: 'ERRUSDT', fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base: 'ERR', symbol: 'ERRUSDT', fundingRate: 0.0004, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'kraken', base: 'KRK', symbol: 'PF_KRKUSD', quoteCurrency: 'USD', fundingAt: ts - 1_000, historyIdentity: null }),
        makeQuote({ exchange: 'binance', base: 'KRK', symbol: 'KRKUSDT', fundingRate: 0.0004, fundingAt: ts - 1_000 }),
      ],
      async fundingHistory({ pairs }: any) {
        const legs: Record<string, PerpetualFundingLeg> = {};
        for (const key of new Set(pairs.flatMap((p: any) => [p.longKey, p.shortKey]))) {
          const [exchange, symbol] = (key as string).split(':');
          if (symbol === 'PENDUSDT') {
            legs[key as string] = { key: key as string, exchange, symbol, identity: key as string, status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false };
          } else if (symbol === 'SHORTUSDT') {
            legs[key as string] = exchange === 'bybit' ? partialShort : partialShortB;
          } else if (symbol === 'ERRUSDT') {
            legs[key as string] = exchange === 'bybit' ? errLeg : fundingLeg(exchange, START, 8, 0.0002, symbol);
          }
        }
        return { schemaVersion: 1, generatedAt: ts, legs };
      },
    }),
  });
  t.after(() => feed.close());
  await feed.sampleOnce();

  assert.equal(feed.stateView({ search: 'PEND' }).rows[0].settledStatus, 'pending');
  assert.equal(feed.stateView({ search: 'SHORT' }).rows[0].settledStatus, 'partial');
  assert.equal(feed.stateView({ search: 'ERR' }).rows[0].settledStatus, 'error');
  assert.equal(feed.stateView({ search: 'KRK' }).rows[0].settledStatus, 'unsupported');
  running = false;
  assert.equal(feed.stateView({ search: 'PEND' }).rows[0].settledStatus, 'unavailable');
});

test('跨周期已结算稳定度：4h/8h 错位、周期切换、抖动、翻转降档与不足时回退本地采样', async t => {
  // 1) 4h vs 8h 错位 2 小时 + 恒定费率 -> 精确应计积分后无伪波动、高稳定
  const makeCustomLeg = (exchange: string, records: { time: number; rate: number }[], from: number, to: number): PerpetualFundingLeg => ({
    key: `${exchange}:CAPUSDT`, exchange, symbol: 'CAPUSDT', identity: `${exchange}:CAPUSDT`,
    status: 'ready', fetchedAt: to, coverage: { from, to }, records, error: '', freshUntil: to + HOUR,
  });
  const from8d = START - 8 * 24 * HOUR;
  const recs4hOffset: { time: number; rate: number }[] = [];
  for (let t0 = from8d + 2 * HOUR; t0 <= START; t0 += 4 * HOUR) recs4hOffset.push({ time: t0, rate: 0.00005 }); // 4h 0.005% -> 10.95%/年
  const recs8hJitter: { time: number; rate: number }[] = [];
  for (let idx = 0, t0 = from8d; t0 <= START; idx++, t0 += 8 * HOUR) {
    const jitter = idx === 0 || t0 === START ? 0 : (idx % 2 === 0 ? 25_000 : -25_000);
    recs8hJitter.push({ time: t0 + jitter, rate: 0.0003 }); // 8h 0.03% -> 32.85%/年
  }
  const f1 = pairFeed(() => [
    makeCustomLeg('bybit', recs4hOffset, from8d, START),
    makeCustomLeg('binance', recs8hJitter, from8d, START),
  ]);
  t.after(() => f1.feed.close());
  await f1.feed.sampleOnce();
  const row1 = f1.feed.stateView({ window: '24h' }).rows[0];
  assert.equal(row1.stability?.source, 'settled');
  assert.equal(row1.stability?.stepHours, 8);
  assert.equal(row1.stability?.grade, 'high');
  assert.equal(row1.stability?.sameDirPct, 100);
  assert.ok((row1.stability?.stdDiff ?? 1) < 0.01, `抖动与跨周期错位不应引入显著伪波动，stdDiff=${row1.stability?.stdDiff}`);

  // 2) 窗口内周期切换（8h -> 1h）仍能正确对齐到 8h 公共桶
  const recsSwitched: { time: number; rate: number }[] = [];
  for (let t0 = from8d; t0 <= START - 16 * HOUR; t0 += 8 * HOUR) recsSwitched.push({ time: t0, rate: 0.00008 });
  for (let t0 = START - 15 * HOUR; t0 <= START; t0 += HOUR) recsSwitched.push({ time: t0, rate: 0.00001 });
  const f2 = pairFeed(() => [
    makeCustomLeg('bybit', recsSwitched, from8d, START),
    fundingLeg('binance', START, 8, 0.0003),
  ]);
  t.after(() => f2.feed.close());
  await f2.feed.sampleOnce();
  const row2 = f2.feed.stateView({ window: '24h' }).rows[0];
  assert.equal(row2.stability?.source, 'settled');
  assert.equal(row2.stability?.stepHours, 8);
  assert.equal(row2.stability?.grade, 'high');
  assert.equal(row2.stability?.stdDiff, 0);

  // 3) 24h 内频繁正负交替翻号 -> 降出高稳；且 12h 周期（24h 仅 2 桶 < 3）不足时回退充分本地采样
  const recsFlip = fundingLeg('binance', START, 8, 0.0003);
  recsFlip.records[recsFlip.records.length - 1]!.rate = -0.0003;
  recsFlip.records[recsFlip.records.length - 2]!.rate = 0.0004;
  recsFlip.records[recsFlip.records.length - 3]!.rate = -0.0003;
  const f3 = pairFeed(() => [fundingLeg('bybit', START, 8, 0), recsFlip]);
  t.after(() => f3.feed.close());
  await f3.feed.sampleOnce();
  const row3 = f3.feed.stateView({ window: '24h' }).rows[0];
  assert.equal(row3.stability?.source, 'settled');
  assert.ok((row3.stability?.flips ?? 0) >= 2);
  assert.notEqual(row3.stability?.grade, 'high');

  const dir = mkdtempSync(join(tmpdir(), 'fa-settled-fallback-'));
  let f4: ReturnType<typeof createFundingArbFeed> | null = null;
  t.after(() => {
    f4?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const b0 = fundingArbBucketFloor(START);
  const seed = openFundingArbStore({ dir, now: () => START, asyncHydrate: false, log: () => {} });
  for (let i = 19; i >= 0; i--) {
    seed.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'bybit', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'bybit', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: 0.05, rate: 0.05 / 1095, intervalH: 12, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
      { assetKey: 'crypto:CAP', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: 0.45, rate: 0.45 / 1095, intervalH: 12, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    ], b0 - i * FUNDING_ARB_STEP_MS);
  }
  seed.close();
  f4 = createFundingArbFeed({
    dir, now: () => START, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => [
        makeQuote({ exchange: 'bybit', fundingIntervalHours: 12, fundingRate: 0.0001, fundingAt: START - 1_000 }),
        makeQuote({ exchange: 'binance', fundingIntervalHours: 12, fundingRate: 0.0006, fundingAt: START - 1_000 }),
      ],
      async fundingHistory() {
        const a12 = fundingLeg('bybit', START, 12, 0.0001);
        const b12 = fundingLeg('binance', START, 12, 0.0006);
        return { schemaVersion: 1, generatedAt: START, legs: { [a12.key]: a12, [b12.key]: b12 } };
      },
    }),
  });
  await f4.sampleOnce();
  const row4 = f4.stateView({ window: '24h' }).rows[0];
  assert.equal(row4.historySource, 'settled');
  assert.equal(row4.stability?.source, 'sampled', '24h 下 12h 结算仅 2 桶不足 3 期时应回退充分本地 15m 稳定度');
  assert.equal(row4.stability?.grade, 'high');
  assert.equal(f4.stateView({ window: '3d' }).rows[0].stability?.source, 'settled', '3d 下 12h 结算达 6 期，恢复已结算稳定度');
});

test('onWake 唤醒 feed.loop() 迅速响应翻页，同步读取仍不发起网络请求', async t => {
  let ts = START;
  const batches: string[][] = [];
  let stopped = false;
  let wakes = 0;
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false, sampleIntervalMs: 60_000,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => Array.from({ length: 40 }, (_, i) => [
        makeQuote({ exchange: 'bybit', base: 'W' + i, symbol: 'W' + i + 'USDT', fundingRate: 0, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base: 'W' + i, symbol: 'W' + i + 'USDT', fundingRate: (i + 1) * 0.00002, fundingAt: ts - 1_000 }),
      ]).flat(),
      async fundingHistory(input) {
        const { pairs } = input as { pairs: { base: string; longKey: string; shortKey: string }[] };
        batches.push(pairs.map(p => p.base));
        const legs: Record<string, PerpetualFundingLeg> = {};
        for (const p of pairs) {
          for (const key of [p.longKey, p.shortKey]) {
            const [exchange, symbol] = key.split(':');
            legs[key] = fundingLeg(exchange, START, 8, 0.0001, symbol);
          }
        }
        return { schemaVersion: 1, generatedAt: ts, legs };
      },
    }),
  });
  t.after(() => { stopped = true; feed.close(); });

  const loopDone = feed.loop({
    stopped: () => stopped,
    async pause(ms) {
      wakes++;
      // 首轮采样完成并进入轮询等待后，推进 1.5s 并模拟翻页搜索低排位币种 W0
      if (wakes === 2) {
        await new Promise(resolve => setTimeout(resolve, 10));
        ts += 1_500;
        const before = batches.length;
        feed.stateView({ search: 'W0' }, { touch: true });
        assert.equal(batches.length, before, 'stateView 同步调用不直接发起网络请求');
      } else if (wakes >= 3) {
        stopped = true;
      } else {
        await new Promise(resolve => setTimeout(resolve, Math.min(ms, 5)));
      }
    },
  });
  await loopDone;
  assert.ok(batches.length >= 2, '唤醒后应立即执行次轮 poll');
  assert.equal(batches[1][0], 'W0', '唤醒后的 poll 应优先调度当前屏标的');
});

test('跨周期已结算稳定度在左移对齐区间命中未修复缺口时返回空并回退，补齐后恢复高稳定', async t => {
  const from4d = START - 4 * 24 * HOUR;
  const bybitRecs: { time: number; rate: number }[] = [];
  for (let t0 = START - 6 * HOUR; t0 >= from4d; t0 -= 8 * HOUR) bybitRecs.unshift({ time: t0, rate: 0.00005 });
  const makeBinance = (withGap: boolean): PerpetualFundingLeg => {
    const recs: { time: number; rate: number }[] = [];
    for (let t0 = from4d; t0 <= START; t0 += HOUR) {
      if (withGap && (t0 === START - 27 * HOUR || t0 === START - 26 * HOUR || t0 === START - 25 * HOUR)) continue;
      recs.push({ time: t0, rate: 0.00005 });
    }
    return {
      key: 'binance:CAPUSDT', exchange: 'binance', symbol: 'CAPUSDT', identity: 'binance:CAPUSDT',
      status: 'ready', fetchedAt: START, coverage: { from: from4d, to: START },
      records: recs, schedule: { anchor: START, interval: HOUR }, error: '', freshUntil: START + HOUR,
    };
  };
  const bybitLeg: PerpetualFundingLeg = {
    key: 'bybit:CAPUSDT', exchange: 'bybit', symbol: 'CAPUSDT', identity: 'bybit:CAPUSDT',
    status: 'ready', fetchedAt: START, coverage: { from: from4d, to: START },
    records: bybitRecs, schedule: { anchor: START - 6 * HOUR, interval: 8 * HOUR }, error: '', freshUntil: START + HOUR,
  };
  const gapped = pairFeed(() => [bybitLeg, makeBinance(true)]);
  t.after(() => gapped.feed.close());
  await gapped.feed.sampleOnce();
  const gappedRow = gapped.feed.stateView({ window: '24h' }).rows[0];
  assert.equal(gappedRow.historySource, 'settled', '(START-24h, START] 内无缺口，已结算均值仍有效');
  assert.notEqual(gappedRow.stability?.source, 'settled', '左移对齐区间 [START-30h, START-6h] 命中缺口时不得返回稀释的已结算稳定度');
  assert.equal(gappedRow.stability?.grade, 'insufficient');

  const complete = pairFeed(() => [bybitLeg, makeBinance(false)]);
  t.after(() => complete.feed.close());
  await complete.feed.sampleOnce();
  const completeRow = complete.feed.stateView({ window: '24h' }).rows[0];
  assert.equal(completeRow.stability?.source, 'settled');
  assert.equal(completeRow.stability?.grade, 'high');
});

test('多对批量 400 触发隔离时保留同批健康组合的新鲜已结算缓存，不闪回回补中', async t => {
  let ts = START;
  let includeBad = false;
  const batches: string[][] = [];
  const capBybit = (): PerpetualFundingLeg => ({
    ...fundingLeg('bybit', START, 8, 0.0001, 'CAPUSDT'),
    nextRefreshAt: START + 5_000,
    freshUntil: START + 10 * 60_000,
  });
  const capBinance = (): PerpetualFundingLeg => ({
    ...fundingLeg('binance', START, 8, 0.0004, 'CAPUSDT'),
    nextRefreshAt: START + 5_000,
    freshUntil: START + 10 * 60_000,
  });
  const feed = createFundingArbFeed({
    now: () => ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => true,
      liveQuotes: () => (includeBad ? ['CAP', 'BAD'] : ['CAP']).flatMap(base => [
        makeQuote({ exchange: 'bybit', base, symbol: base + 'USDT', fundingRate: 0.0001, fundingAt: ts - 1_000 }),
        makeQuote({ exchange: 'binance', base, symbol: base + 'USDT', fundingRate: 0.0004, fundingAt: ts - 1_000 }),
      ]),
      async fundingHistory(input) {
        const { pairs } = input as { pairs: { base: string }[] };
        batches.push(pairs.map(p => p.base));
        if (pairs.some(p => p.base === 'BAD')) throw Object.assign(Error('invalid pair'), { status: 400 });
        const a = capBybit(), b = capBinance();
        return { schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } };
      },
    }),
  });
  t.after(() => feed.close());

  await feed.sampleOnce();
  assert.equal(feed.stateView({ search: 'CAP' }).rows[0].settledStatus, 'ready');
  assert.equal(feed.stateView({ search: 'CAP' }).rows[0].stability?.source, 'settled');

  // CAP 到达常规刷新时刻但仍在 freshUntil 内，与新出现的 BAD 同批触发 400
  includeBad = true;
  ts += 5_000;
  await feed.sampleOnce();
  assert.equal(batches.length, 2);
  assert.equal(batches[1].length, 2);
  const capDuringIsolation = feed.stateView({ search: 'CAP' }).rows[0];
  assert.equal(capDuringIsolation.settledStatus, 'ready', '同批 400 进入隔离时不得清空健康组合的新鲜缓存');
  assert.equal(capDuringIsolation.historySource, 'settled');
  assert.equal(capDuringIsolation.stability?.source, 'settled');

  // 后续逐对隔离完成：BAD 标为 error，CAP 持续可用
  for (let i = 0; i < 2; i++) {
    ts += 5_000;
    await feed.sampleOnce();
  }
  assert.equal(feed.stateView({ search: 'BAD' }).rows[0].settledStatus, 'error');
  assert.equal(feed.stateView({ search: 'CAP' }).rows[0].settledStatus, 'ready');
});

test('#232 读取时按各字段来源 TTL 重新判龄：5 秒缓存跨 TTL、T-29s→T+32s 盘口失效、Var 双期限、未来时间、同价新时间恢复与 detail await 跨期', async t => {
  const dir = makeTempDir();
  const harness = createHarness();
  let clock = START;
  let extRequests = 0;
  let detailAwaitAdvanceMs = 0;

  // 预置 24h 本地采样历史，确保历史统计在实时源过期后依然保留原语义
  const b0 = fundingArbBucketFloor(clock);
  const seed = openFundingArbStore({ dir, now: () => clock, asyncHydrate: false, log: () => {} });
  const bnId = legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false });
  const byId = legIdentity({ assetKey: 'crypto:CAP', venue: 'bybit', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false });
  for (let i = 20; i >= 0; i--) {
    seed.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'bybit', identity: byId, annRate: 0.10, rate: 0.10 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5, bid: 1.0, ask: 1.0002, bidAskAt: b0 - i * FUNDING_ARB_STEP_MS },
      { assetKey: 'crypto:CAP', venue: 'binance', identity: bnId, annRate: 0.80, rate: 0.80 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5, bid: 1.0, ask: 1.0002, bidAskAt: b0 - i * FUNDING_ARB_STEP_MS },
    ], b0 - i * FUNDING_ARB_STEP_MS);
  }
  seed.close();

  // 可控的内存行情：采样后仅推进时钟，不改变上游源时间戳
  let bnFundingAt = clock - 299_000;
  let byFundingAt = clock - 1_000;
  let bnBidAskAt = clock - 59_000;
  let byBidAskAt = clock - 59_000;
  let varFetchedAt = clock - 89_000;
  let varQuoteAt = clock - 599_000;
  let ethVarFetchedAt = clock - 1_000;
  let ethVarQuoteAt = clock - 599_000;

  const perpReader: FundingArbPerpetualReader = {
    running: () => true,
    liveQuotes: () => [
      makeQuote({
        exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.80 / 1095, fundingIntervalHours: 8,
        nextFundingAt: START + 4 * HOUR, fundingAt: bnFundingAt, bid: 1.0, ask: 1.0002, mark: 1.0001, bidAskAt: bnBidAskAt, markAt: bnFundingAt,
      }),
      makeQuote({
        exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.10 / 1095, fundingIntervalHours: 8,
        nextFundingAt: START + 4 * HOUR, fundingAt: byFundingAt, bid: 1.0, ask: 1.0002, mark: 1.0001, bidAskAt: byBidAskAt, markAt: byFundingAt,
        takerFeeRate: 0.0005, takerFeeAt: START, takerFeeSource: 'bybit-standard',
      }),
      makeQuote({
        exchange: 'bybit', symbol: 'ETHUSDT', base: 'ETH', fundingRate: 0.10 / 1095, fundingIntervalHours: 8,
        nextFundingAt: START + 4 * HOUR, fundingAt: clock - 1_000, bid: 2000, ask: 2000.4, mark: 2000.2, bidAskAt: clock - 1_000, markAt: clock - 1_000,
        takerFeeRate: 0.0005, takerFeeAt: START, takerFeeSource: 'bybit-standard',
      }),
    ],
    async fundingHistory() {
      if (detailAwaitAdvanceMs > 0) clock += detailAwaitAdvanceMs;
      const a = fundingLeg('bybit', START, 8, 0.10 / 1095, 'CAPUSDT');
      const b = fundingLeg('binance', START, 8, 0.80 / 1095, 'CAPUSDT');
      return { schemaVersion: 1, generatedAt: clock, legs: { [a.key]: a, [b.key]: b } };
    },
  };

  const feed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => perpReader,
    varDirectory: () => ({
      fetchedAt: varFetchedAt,
      rows: [
        makeVarDetail({ ticker: 'CAP', symbol: 'CAP', category: 'crypto', fundingAnnualized: 0.05, quoteUpdatedAt: varQuoteAt, nextFundingAt: START + HOUR }, {
          fetchedAt: varFetchedAt,
          quotes: {
            updatedAt: varQuoteAt,
            base: { bid: '0.9999', ask: '1.0003', spreadBps: 4 },
            size1k: { bid: '0.9998', ask: '1.00035', spreadBps: 5.5 },
            size100k: { bid: '0.9993', ask: '1.0009', spreadBps: 16 },
          },
        }),
      ],
    }),
    externalFetchImpl: async () => { extRequests++; throw new Error('no external fetch'); },
    enableExternalFallback: false,
    log: () => {},
  });

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'ttl-session-tok',
    moduleHttp: registerModuleHttp([fundingArbHttp({
      fundingIssues: feed.fundingIssues,
      retryFunding: feed.retryFunding,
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
  const login = await fetch(`${base}/login?token=ttl-session-tok`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const getJson = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${base}${path}`, { headers: { cookie } });
    assert.equal(res.status, 200, path);
    return await res.json() as T;
  };

  await feed.sampleOnce();
  feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance' });

  // 1) 5 秒缓存窗口内推进至恰好等于 TTL（+1000ms：非 Var 资金费=300s、盘口=60s、Var 快照=90s、Var 报价=600s）
  clock = START + 1_000;
  const atTtl = await getJson<ReturnType<typeof feed.stateView>>('/api/funding-arb/state?viewMode=allPairs&search=CAP');
  assert.equal(atTtl.capturedAt, START, '命中 5 秒缓存时不得刷新 capturedAt');
  const pairAtTtl = atTtl.rows.find(r => r.longVenue === 'bybit' && r.shortVenue === 'binance')!;
  assert.ok(pairAtTtl, '恰好等于 TTL 时组合仍有效');
  assert.notEqual(pairAtTtl.book.openSpreadBps, null);
  assert.equal(pairAtTtl.cost.complete, true);
  assert.notEqual(pairAtTtl.cost.paybackDays, null);
  assert.notEqual(pairAtTtl.economics.netUsd, null);
  assert.equal(atTtl.watchlist[0]!.status, 'ok');
  assert.ok(atTtl.rows.some(r => r.longVenue === 'variational' || r.shortVenue === 'variational'), 'Var 恰好 90s/600s 仍有效');

  // 2) 再推进 1ms（START+1001，仍在 5 秒缓存内！）：非 Var 资金费=300.001s、盘口=60.001s、Var=90.001s -> 全部一致撤下
  clock = START + 1_001;
  const pastTtl = await getJson<ReturnType<typeof feed.stateView>>('/api/funding-arb/state?viewMode=allPairs&search=CAP');
  assert.equal(pastTtl.capturedAt, START, '禁止用读取时刻续鲜 capturedAt');
  assert.equal(pastTtl.rows.length, 0, '5 秒缓存内资金费跨过 300s/90s TTL 后不得返回实时组合');
  assert.equal(pastTtl.watchlist[0]!.status, 'stale', '自选须显式标为资金费过期');
  assert.equal(pastTtl.watchlist[0]!.opportunity, null);
  assert.equal(pastTtl.watchlist[0]!.betterLeg, null);
  const pastDetail = await getJson<Awaited<ReturnType<typeof feed.detailView>>>('/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=bybit&shortVenue=binance');
  assert.equal(pastDetail.capturedAt, START);
  assert.equal(pastDetail.selectedPair, null, 'detail 不得返回已过期的实时组合');
  assert.equal(pastDetail.betterLeg, null);
  assert.deepEqual(pastDetail.legs.map(l => l.venue), ['bybit'], '仅保留资金费未过期的腿');
  assert.equal(pastDetail.pausedVenues?.find(row => row.venue === 'binance')?.reason, '资金费已过期');
  assert.equal(pastDetail.legs[0]!.bid, null, 'bybit 盘口超 60s 须同步剥离');
  assert.equal(pastDetail.legs[0]!.spreadBps, null);
  assert.ok(pastDetail.history.points.length >= 20, '历史统计保留原语义');

  // 3) 独立验证 T-29s → T+31s(等于60s) → T+32s(超60s) 盘口失效但资金费新鲜，随后同价新时间恢复（0 外网请求）
  const t2 = START + 60_000;
  clock = t2;
  bnFundingAt = t2 - 1_000;
  byFundingAt = t2 - 1_000;
  bnBidAskAt = t2 - 29_000;
  byBidAskAt = t2 - 29_000;
  varFetchedAt = t2 - 1_000;
  varQuoteAt = t2 - 599_000;
  await feed.sampleOnce();

  // T+31s：非 Var 盘口恰好 60s，仍有效
  clock = t2 + 31_000;
  const bookAt60 = await getJson<ReturnType<typeof feed.stateView>>('/api/funding-arb/state?viewMode=allPairs&search=CAP');
  const row60 = bookAt60.rows.find(r => r.longVenue === 'bybit' && r.shortVenue === 'binance')!;
  assert.notEqual(row60.book.openSpreadBps, null);
  assert.equal(row60.cost.complete, true);
  assert.notEqual(row60.economics.netUsd, null);

  // T+32s：非 Var 盘口 61s (>60s)，资金费 33s (<=300s) -> 盘口/成本/回本/收益/基差全部一致失效，历史均值保留
  clock = t2 + 32_000;
  const bookAt61 = await getJson<ReturnType<typeof feed.stateView>>('/api/funding-arb/state?viewMode=allPairs&search=CAP');
  const row61 = bookAt61.rows.find(r => r.longVenue === 'bybit' && r.shortVenue === 'binance')!;
  assert.equal(row61.longBid, null);
  assert.equal(row61.shortBid, null);
  assert.equal(row61.longBidAskAt, null);
  assert.equal(row61.book.openSpreadBps, null);
  assert.equal(row61.book.closeSpreadBps, null);
  assert.equal(row61.cost.complete, false);
  assert.equal(row61.cost.roundTripBps, null);
  assert.equal(row61.cost.paybackDays, null);
  assert.equal(row61.economics.status, 'observe');
  assert.equal(row61.economics.netUsd, null);
  assert.equal(row61.economics.paybackHours, null);
  assert.equal(row61.basis?.entryBps, null);
  assert.equal(row61.basis?.zero.spreadUsd, null);
  assert.notEqual(row61.historyMeanAnn, null, '历史统计保留原语义');

  // 同价新时间恢复：价格与费率不变，仅刷新时间戳并越过 5s 视图窗，无需 sampleOnce 或外网请求即可恢复
  clock = t2 + 38_000;
  bnBidAskAt = clock;
  byBidAskAt = clock;
  bnFundingAt = clock;
  byFundingAt = clock;
  const recovered = await getJson<ReturnType<typeof feed.stateView>>('/api/funding-arb/state?viewMode=allPairs&search=CAP');
  const rowRec = recovered.rows.find(r => r.longVenue === 'bybit' && r.shortVenue === 'binance')!;
  assert.notEqual(rowRec.book.openSpreadBps, null, '同价新时间应立即恢复盘口');
  assert.equal(rowRec.cost.complete, true);
  assert.notEqual(rowRec.cost.paybackDays, null);
  assert.notEqual(rowRec.economics.netUsd, null);

  // 4) Var 报价 600s TTL 独立于 Var 快照 90s TTL（5 秒缓存内跨过 600s 报价线）
  const tVar = t2 + 120_000;
  clock = tVar;
  ethVarFetchedAt = tVar - 1_000;
  ethVarQuoteAt = tVar - 599_000;
  varFetchedAt = ethVarFetchedAt;
  varQuoteAt = ethVarQuoteAt;
  bnFundingAt = tVar - 1_000;
  byFundingAt = tVar - 1_000;
  bnBidAskAt = tVar - 1_000;
  byBidAskAt = tVar - 1_000;
  await feed.sampleOnce();
  clock = tVar + 1_000; // Var quote = 600s (valid), Var funding = 2s (valid)
  const varOk = feed.stateView({ viewMode: 'allPairs', search: 'CAP' }).rows.find(r => r.longVenue === 'variational' && r.shortVenue === 'binance')!;
  assert.equal(varOk.cost.complete, true);
  clock = tVar + 1_001; // Var quote = 600.001s (expired!), Var funding = 2.001s (still fresh!)
  const varQuoteExpired = feed.stateView({ viewMode: 'allPairs', search: 'CAP' }).rows.find(r => r.longVenue === 'variational' && r.shortVenue === 'binance')!;
  assert.equal(varQuoteExpired.longBid, null);
  assert.equal(varQuoteExpired.longBidAskAt, null);
  assert.equal(varQuoteExpired.cost.complete, false, 'Var 报价跨 600s 后成本点差必须撤下');
  assert.equal(varQuoteExpired.cost.roundTripBps, null);

  // 5) 未来时间边界（+5000ms 允许，+5001ms 拒绝）
  const tFut = tVar + 60_000;
  clock = tFut;
  bnFundingAt = tFut + 5_000;
  byFundingAt = tFut;
  bnBidAskAt = tFut + 5_000;
  byBidAskAt = tFut;
  await feed.sampleOnce();
  assert.ok(feed.stateView({ viewMode: 'allPairs', search: 'CAP' }).rows.some(r => r.longVenue === 'bybit' && r.shortVenue === 'binance' && r.cost.complete));
  clock = tFut + 6_000;
  bnFundingAt = clock + 5_001;
  bnBidAskAt = clock + 5_001;
  assert.equal(feed.stateView({ viewMode: 'allPairs', search: 'CAP' }).rows.some(r => r.shortVenue === 'binance'), false, '超前 >5s 资金费必须拒绝');

  // 6) detailView await history.detail 期间跨过资金费 TTL 与盘口 TTL，必须在 settledTs 重新判龄
  const tDet = tFut + 60_000;
  clock = tDet;
  bnFundingAt = tDet - 298_000;
  byFundingAt = tDet - 1_000;
  bnBidAskAt = tDet - 58_000;
  byBidAskAt = tDet - 58_000;
  await feed.sampleOnce();
  detailAwaitAdvanceMs = 3_000; // await 期间推进 3 秒，bnFundingAt=301s(>300s), byBidAskAt=61s(>60s)
  const awaited = await getJson<Awaited<ReturnType<typeof feed.detailView>>>('/api/funding-arb/detail?assetKey=crypto:CAP&longVenue=bybit&shortVenue=binance');
  detailAwaitAdvanceMs = 0;
  assert.equal(awaited.capturedAt, tDet, 'detail await 后不得刷新 capturedAt');
  assert.equal(awaited.selectedPair, null, 'detail await 跨过资金费 TTL 后 selectedPair 必须撤下');
  assert.equal(awaited.tracking, null, 'detail await 跨过资金费 TTL 后 tracking 必须按重判龄后的 legs 返回 null（P2-2）');
  assert.equal(awaited.betterLeg, null);
  assert.deepEqual(awaited.legs.map(l => l.venue), ['bybit'], 'detail legs 矩阵须按 settledTs 剔除过期腿');
  assert.equal(awaited.pausedVenues?.find(row => row.venue === 'binance')?.reason, '资金费已过期');
  assert.equal(awaited.legs[0]!.bid, null, 'detail legs 矩阵须按 settledTs 剥离过期盘口');
  assert.ok(awaited.settled, 'detail 已结算历史保留');
  assert.ok(awaited.history.points.length >= 20, 'detail 本地历史保留');
  assert.equal(extRequests, 0, '全程零额外外部 HTTP 请求');
});

test('详情等待中收到行情撤销即暂停，换约仍拒绝旧结果，整表断流继续保留已知行', async t => {
  let ver = 0;
  const quote = (exchange: string, identity: string) => makeQuote({ exchange, historyIdentity: identity, fundingAt: START, bidAskAt: START });
  const bn = quote('binance', 'bn');
  let quotes = [bn, quote('bybit', 'a')];
  const feed = createFundingArbFeed({
    now: () => START, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({ running: () => true, quotesVersion: () => ver, liveQuotes: () => quotes }),
  });
  t.after(() => feed.close());
  const read = () => feed.detailView('crypto:CAP', { longVenue: 'binance', shortVenue: 'bybit', noFetch: true });
  const pending = read();
  quotes = [];
  ver++;
  const lost = await pending;
  assert.equal(lost.selectedPair, null);
  assert.equal(lost.settled, null);
  assert.equal(lost.legs.length, 0);
  assert.equal(lost.pausedVenues?.length, 2);
  quotes = [bn, quote('bybit', 'a')];
  ver++;
  const changing = read();
  quotes = [bn, quote('bybit', 'b')];
  ver++;
  await assert.rejects(changing, /查询期间合约变更/);
  assert.deepEqual((await read()).pausedVenues, []);
  quotes = [bn, { ...quote('bybit', 'b'), delisting: true }];
  await feed.sampleOnce();
  quotes = [bn];
  await feed.sampleOnce();
  assert.deepEqual((await read()).pausedVenues, [], '无人查看期间的下架通知也清除旧行');
});

test('矩阵按币种保留断线场所，多轮缺失不带回旧行情，选中腿中断时不自动替换，恢复后重新排序', async t => {
  let clock = START;
  let online = true, stale = false, noBook = false, retired = false;
  const feed = createFundingArbFeed({
    now: () => clock, enableExternalFallback: false, asyncHydrate: false,
    perpetual: () => ({
      running: () => true, venueOnline: id => id !== 'lighter' || online,
      quotesVersion: () => Number(online),
      liveQuotes: () => ['binance', 'lighter', 'rh-lighter', 'bybit']
        .filter(exchange => online || exchange !== 'lighter')
        .map((exchange, i) => makeQuote({
          exchange, symbol: exchange.includes('lighter') ? 'ETH' : 'ETHUSDT', base: 'ETH',
          quoteCurrency: exchange === 'lighter' ? 'USDC' : exchange === 'rh-lighter' ? 'USDG' : 'USDT',
          fundingAt: stale && exchange === 'bybit' ? clock - 300_001 : clock,
          fundingRate: exchange === 'lighter' && clock !== START ? 0 : (i + 1) * 0.0001,
          bidAskAt: noBook && exchange === 'binance' ? clock - 60_001 : clock,
          delisting: retired && exchange === 'bybit',
        })),
    }),
  });
  t.after(() => feed.close());
  const read = () => feed.detailView('crypto:ETH', { longVenue: 'binance', shortVenue: 'lighter', noFetch: true });
  const live = await read();
  assert.equal(live.selectedPair?.shortVenue, 'lighter');
  assert.equal(live.legs[1]?.venue, 'lighter');
  online = false;
  stale = true;
  for (let i = 0; i < 3; i++) {
    clock += i === 0 ? 100 : 8000; // 首次断连落在 5 秒快照缓存内
    if (i === 1) await feed.sampleOnce();
    const down = await read();
    assert.deepEqual(down.legs.map(l => l.venue), ['binance', 'rh-lighter']);
    assert.deepEqual(down.pausedVenues, [
      { venue: 'lighter', contractSymbol: 'ETH', quoteCurrency: 'USDC', position: 1, reason: '行情连接中断' },
      { venue: 'bybit', contractSymbol: 'ETHUSDT', quoteCurrency: 'USDT', position: 3, reason: '资金费已过期' },
    ]);
    assert.equal(down.selectedPair, null);
    assert.equal(down.betterLeg, null);
    assert.equal(down.adlSplitPlan, null);
    assert.ok(feed.stateView().rows.every(row => ![row.longVenue, row.shortVenue].includes('lighter')));
    assert.deepEqual((await feed.detailView('crypto:BTC')).pausedVenues, []);
  }
  clock += 8000;
  online = true;
  noBook = true;
  retired = true;
  const bookLost = await read();
  assert.deepEqual(bookLost.pausedVenues, []);
  assert.deepEqual(bookLost.legs.map(l => l.venue), ['binance', 'lighter', 'rh-lighter'], '盘口失效的 Binance 保留原位');
  assert.equal(bookLost.legs[1]?.rate, 0);
  assert.match(bookLost.legs.find(l => l.venue === 'binance')!.pauseReason!, /盘口/);
  assert.equal(bookLost.selectedPair, null);
  assert.equal(bookLost.betterLeg, null);
  assert.equal((await feed.detailView('crypto:ETH')).selectedPair?.shortVenue, 'rh-lighter');
  noBook = false;
  clock += 8000;
  const recovered = await read();
  assert.equal(recovered.selectedPair?.shortVenue, 'lighter');
  assert.equal(recovered.legs[0]?.venue, 'lighter', '盘口恢复后重新排序');
});

test('新场所加入时不挤动暂停行，自选换腿只考虑盘口有效的场所', async t => {
  const quote = (exchange: string, fundingRate: number, expired = false) => makeQuote({
    exchange, fundingRate, fundingAt: START, bidAskAt: START - (expired ? 60_001 : 0), historyIdentity: exchange,
  });
  const active = [quote('binance', 0), quote('bybit', 0.0002)];
  let quotes = [quote('okx', -0.001), ...active];
  const feed = createFundingArbFeed({
    now: () => START, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({ running: () => true, liveQuotes: () => quotes }),
  });
  t.after(() => feed.close());
  const read = () => feed.detailView('crypto:CAP', { noFetch: true });
  await feed.sampleOnce();
  assert.equal((await read()).legs[0]?.venue, 'okx');
  const saved = feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(saved.watchlist[0]!.betterLeg?.targetLongVenue, 'okx');
  quotes = [quote('okx', -0.001, true), ...active];
  await feed.sampleOnce();
  assert.ok((await read()).legs[0]?.pauseReason);
  assert.equal(feed.stateView().watchlist[0]!.betterLeg, null);
  quotes.push(quote('gate', -0.002));
  await feed.sampleOnce();
  assert.deepEqual((await read()).legs.map(l => l.venue), ['okx', 'gate', 'binance', 'bybit']);
  assert.equal(feed.stateView().watchlist[0]!.betterLeg?.targetLongVenue, 'gate');
  quotes = [quote('bybit', 0.0002), quote('binance', 0, true), quote('gate', -0.002), quote('bitget', -0.003)];
  await feed.sampleOnce();
  assert.equal((await read()).pausedVenues?.[0]?.position, 0);
  assert.equal(feed.stateView().watchlist[0]!.betterLeg, null, '原组合失效也不能推荐换腿');
});

test('buildFundingArbSnapshot 忽略过期 Var WS livePrice 并回退新鲜 REST markPrice（#77 §六 P1-4 联动）', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const staleLiveDetail = makeVarDetail(
    { markPrice: 1.25, fundingAnnualized: 0.40, quoteUpdatedAt: now - 2_000 },
    {
      fetchedAt: now - 2_000,
      livePrice: {
        state: 'live',
        markPrice: 9.99,
        indexPrice: 9.99,
        at: now - 65_000,
        receivedAt: now - 65_000,
        driftBps: 0,
      },
    },
  );
  const snap = buildFundingArbSnapshot({
    now,
    monitorRunning: false,
    monitorQuotes: [],
    varDirectory: { fetchedAt: now - 2_000, rows: [staleLiveDetail] },
  });
  const varLeg = snap.byAsset.get('crypto:CAP')?.find(l => l.venue === 'variational');
  assert.ok(varLeg);
  assert.equal(varLeg.mark, 1.25, '过期 livePrice 不得覆盖新鲜 REST markPrice');
  assert.equal(varLeg.markAt, now - 2_000);
});

test('funding-arb 循环：pause(ms, signal) 接收中止信号，提前唤醒与停机立即打断等待（P2-5）', async () => {
  const dir = makeTempDir();
  try {
    const clock = 1_760_000_000_000;
    const pauseSignals: Array<AbortSignal | undefined> = [];
    let releaseFirstPause: (() => void) | null = null;
    const feed = createFundingArbFeed({
      dir,
      now: () => clock,
      perpetual: () => ({
        running: () => true,
        liveQuotes: () => [
          makeQuote({ exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.0005, fundingAt: clock - 1_000, bid: 1, ask: 1.001, bidAskAt: clock - 1_000 }),
          makeQuote({ exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', fundingRate: -0.0005, fundingAt: clock - 1_000, bid: 1, ask: 1.001, bidAskAt: clock - 1_000 }),
        ],
      }),
      log: () => {},
    });
    const ac = new AbortController();
    const loopPromise = feed.loop({
      signal: ac.signal,
      pause: (ms, signal) => new Promise<void>(resolve => {
        pauseSignals.push(signal);
        if (!signal) {
          releaseFirstPause = resolve;
          return;
        }
        if (signal.aborted) { resolve(); return; }
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        if (ms <= 0) { signal.removeEventListener('abort', onAbort); resolve(); }
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(pauseSignals.length >= 1, '应已进入可唤醒等待');
    const firstSignal = pauseSignals[0];
    assert.ok(firstSignal, 'context.pause 必须传入 AbortSignal（P2-5）');
    assert.equal(firstSignal.aborted, false);
    // 停机中止应立即 abort pause signal，防止定时 Promise 悬挂
    ac.abort();
    await loopPromise;
    assert.equal(firstSignal.aborted, true, '停机时传给 context.pause 的 signal 必须中止');
    assert.equal(releaseFirstPause, null);
    feed.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('funding-arb 告警失败限频日志过期清理，删除旧自选后长跑不泄漏（P3-1）', async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_760_000_000_000;
    const feed = createFundingArbFeed({
      dir,
      now: () => clock,
      perpetual: () => ({
        running: () => true,
        liveQuotes: () => [
          // binance 费率 > bybit，对「多 binance / 空 bybit」构成净费差倒挂，触发自选方向反转告警
          makeQuote({ exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', fundingRate: 0.002, fundingAt: clock - 1_000, bid: 1, ask: 1.001, bidAskAt: clock - 1_000 }),
          makeQuote({ exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', fundingRate: -0.002, fundingAt: clock - 1_000, bid: 1.01, ask: 1.011, bidAskAt: clock - 1_000 }),
        ],
      }),
      alertNotify: () => false,
      log: () => {},
    });
    try {
      feed.saveWatchlist({
        assetKey: 'crypto:CAP',
        longVenue: 'binance',
        shortVenue: 'bybit',
        alertEnabled: true,
        openSpreadTargetBps: 10,
      });
      feed.saveAlerts({
        expectedRevision: feed.alertsView().revision,
        config: {
          ...feed.alertsView().config,
          enabled: true,
          oppEnabled: false,
          watchSpreadEnabled: true,
          watchFlipEnabled: false,
          watchGapNarrowEnabled: false,
          watchBetterLegEnabled: false,
          watchCooldownMinutes: 5,
        },
      });
      await feed.sampleOnce();
      const firstFailed = feed.alertsView().history.filter(h => h.delivered === 'failed').length;
      assert.equal(firstFailed, 1, '首次告警发送失败应记入历史');
      // 10 分钟限频窗口内再次失败被抑制不重复记史
      clock += 2 * 60_000;
      await feed.sampleOnce();
      assert.equal(feed.alertsView().history.filter(h => h.delivered === 'failed').length, 1);
      // 超过 10 分钟限频窗口后过期条目自动清理，新窗口失败再次记史
      clock += 11 * 60_000;
      await feed.sampleOnce();
      assert.equal(feed.alertsView().history.filter(h => h.delivered === 'failed').length, 2, '过期失败限频条目应被清理并在新窗口再次记入历史');
    } finally {
      feed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queryStateOpportunities 与 buildAllCandidatePairs + filterAndPaginateOpportunities 全维度逐字段等价', () => {
  const now = 1_760_000_000_000;
  const rawQuotes: FundingArbRawPerpetualQuote[] = [
    // BTC: 4 个场所，正常、跨计价、高费差
    makeQuote({ exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingRate: -0.0003, bid: 60_000, ask: 60_010, mark: 60_005, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingRate: 0.0009, bid: 60_020, ask: 60_030, mark: 60_025, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT', fundingRate: 0.0004, bid: 60_012, ask: 60_024, mark: 60_018, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC', fundingRate: 0.0012, fundingIntervalHours: 1, bid: 60_015, ask: 60_025, mark: 60_020, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    // ETH: 3 个场所，含一个盘口陈旧
    makeQuote({ exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', fundingRate: 0.0001, bid: 3_000, ask: 3_001, mark: 3_000.5, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'gate', symbol: 'ETH_USDT', base: 'ETH', quoteCurrency: 'USDT', fundingRate: 0.0007, bid: 3_003, ask: 3_004, mark: 3_003.5, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'bitget', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', fundingRate: -0.0005, bid: 2_999, ask: 3_002, mark: 3_000, fundingAt: now - 1_000, bidAskAt: now - 120_000, markAt: now - 1_000 }),
    // SOL: 2 个场所
    makeQuote({ exchange: 'aster', symbol: 'SOLUSDT', base: 'SOL', quoteCurrency: 'USDT', fundingRate: -0.0002, bid: 150, ask: 150.1, mark: 150.05, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    makeQuote({ exchange: 'lighter', symbol: 'SOL', base: 'SOL', quoteCurrency: 'USDC', fundingRate: 0.0008, fundingIntervalHours: 1, bid: 150.2, ask: 150.3, mark: 150.25, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
    // 股票永续：NVDA（equity 分类）
    makeQuote({ exchange: 'hyperliquid', symbol: 'NVDA', base: 'NVDA', quoteCurrency: 'USDC', assetClass: 'equity', fundingRate: 0.0003, fundingIntervalHours: 1, bid: 120, ask: 120.1, mark: 120.05, fundingAt: now - 1_000, bidAskAt: now - 1_000, markAt: now - 1_000 }),
  ];
  const varDetails: VarListingDetail[] = [
    makeVarDetail({ symbol: 'BTC', ticker: 'BTC-PERP', category: 'crypto', fundingAnnualized: 1.5, fundingIntervalS: 28_800, markPrice: 60_022, quoteUpdatedAt: now - 1_000 }, {
      quotes: {
        updatedAt: now - 1_000,
        base: { bid: '60018', ask: '60026', spreadBps: 1.33 },
        size1k: { bid: '60016', ask: '60028', spreadBps: 2.0 },
        size100k: { bid: '60005', ask: '60040', spreadBps: 5.83 },
      },
      marketStatus: 'open',
    }),
    makeVarDetail({ symbol: 'NVDA', ticker: 'NVDA-PERP', category: 'equity', fundingAnnualized: -0.6, fundingIntervalS: 28_800, markPrice: 120.0, quoteUpdatedAt: now - 1_000 }, {
      quotes: {
        updatedAt: now - 1_000,
        base: { bid: '119.95', ask: '120.05', spreadBps: 8.33 },
        size1k: { bid: '119.9', ask: '120.1', spreadBps: 16.66 },
        size100k: { bid: '119.5', ask: '120.5', spreadBps: 83.33 },
      },
      marketStatus: 'closed',
    }),
  ];
  const snapshot = buildFundingArbSnapshot({
    now,
    monitorRunning: true,
    monitorQuotes: rawQuotes,
    varDirectory: { fetchedAt: now - 1_000, rows: varDetails },
  });
  const watchlistMap = new Map<string, string>([['crypto:BTC\0binance\0bybit', 'w-1']]);
  const makeSampledStab = (window: FundingArbStateQuery['window']) => {
    const count = 24;
    const ats = new Float64Array(count);
    const l = new Float64Array(count);
    const s = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      ats[k] = now - (count - k) * 3_600_000;
      l[k] = -0.25;
      s[k] = 1.0;
    }
    return computePairStabilityFromArrays(ats, l, s, count, window, null);
  };
  const makeSettledStab = (window: FundingArbStateQuery['window']) => {
    const count = 12;
    const ats = new Float64Array(count);
    const l = new Float64Array(count);
    const s = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      ats[k] = now - (count - k) * 2 * 3_600_000;
      l[k] = 0.11;
      s[k] = 0.73;
    }
    return computePairStabilityFromArrays(ats, l, s, count, window, null, {
      source: 'settled',
      stepHours: 2,
      minSamples: 6,
      spanHoursOverride: 24,
    });
  };
  const lookupStability = (assetKey: string, longVenue: string, shortVenue: string, window: FundingArbStateQuery['window']) => {
    if (assetKey === 'crypto:BTC' && longVenue === 'binance' && shortVenue === 'bybit') {
      return makeSampledStab(window);
    }
    return null;
  };
  const lookupSettled = (long: FundingArbVenueLeg, short: FundingArbVenueLeg, window: FundingArbStateQuery['window']) => {
    if (long.assetKey === 'crypto:ETH' && long.venue === 'binance' && short.venue === 'gate') {
      return {
        ann: 0.62,
        longAnn: 0.11,
        shortAnn: 0.73,
        asOf: now - 60_000,
        stability: makeSettledStab(window),
      };
    }
    return null;
  };
  const lookupSettledStatus = (long: FundingArbVenueLeg, short: FundingArbVenueLeg) => {
    if (long.assetKey === 'crypto:ETH' && long.venue === 'binance' && short.venue === 'gate') return 'ready' as const;
    return 'pending' as const;
  };
  const lookupDepth = (long: FundingArbVenueLeg, short: FundingArbVenueLeg, notional: number) => {
    if (long.assetKey === 'crypto:BTC' && long.venue === 'binance' && short.venue === 'bybit') {
      return {
        notional,
        notionalCurrency: 'USDT' as const,
        generatedAt: now - 1_000,
        staleAfterMs: 10_000,
        complete: true,
        estimatedSpreadPct: 0.02,
        entrySlippagePct: 0.03,
        quantity: notional / 60_000,
        reasons: [],
        long: {
          exchange: long.venue,
          symbol: long.contractSymbol,
          quoteCurrency: long.quoteCurrency,
          sourceTime: now - 1_000,
          receivedAt: now - 1_000,
          transport: 'rest' as const,
          source: 'book',
          levels: 10,
          complete: true,
          filledQuantity: notional / 60_022,
          filledNotional: notional,
          vwap: 60_022,
          capacityQuantity: 100_000 / 60_022,
          capacityNotional: 100_000,
        },
        short: {
          exchange: short.venue,
          symbol: short.contractSymbol,
          quoteCurrency: short.quoteCurrency,
          sourceTime: now - 1_000,
          receivedAt: now - 1_000,
          transport: 'rest' as const,
          source: 'book',
          levels: 10,
          complete: true,
          filledQuantity: notional / 60_008,
          filledNotional: notional,
          vwap: 60_008,
          capacityQuantity: 80_000 / 60_008,
          capacityNotional: 80_000,
        },
      };
    }
    return null;
  };

  const sorts: FundingArbSortKey[] = ['netDesc', 'gapDesc', 'histGapDesc', 'paybackAsc', 'stabilityDesc', 'openSpreadDesc'];
  const queries: Partial<FundingArbStateQuery>[] = [];
  for (const sort of sorts) {
    for (const viewMode of ['bestPerAsset', 'allPairs'] as const) {
      queries.push({ sort, viewMode, execMode: 'taker', varTier: '1k', paybackBasis: 'hist', page: 1, pageSize: 3 });
      queries.push({ sort, viewMode, execMode: 'maker', varTier: '100k', paybackBasis: 'current', page: 2, pageSize: 2 });
    }
  }
  queries.push(
    { category: 'equity', viewMode: 'allPairs', sort: 'netDesc' },
    { venue: 'binance', stability: 'high', viewMode: 'allPairs', sort: 'stabilityDesc' },
    { minGapAnnPct: 20, maxPaybackDays: 30, search: 'bt', viewMode: 'allPairs', sort: 'paybackAsc' },
    { stability: 'medium_plus', viewMode: 'bestPerAsset', sort: 'histGapDesc' },
    { stability: 'sufficient', viewMode: 'allPairs', sort: 'netDesc' },
  );

  for (const partial of queries) {
    const query: FundingArbStateQuery = { ...DEFAULT_FUNDING_ARB_QUERY, ...partial };
    const sharedOpts = {
      ...query,
      now,
      lookupDepth,
      lookupStability,
      lookupSettled,
      lookupSettledStatus,
      watchlistMap,
    };
    const expectedAll = buildAllCandidatePairs(snapshot, sharedOpts);
    const expectedFiltered = filterAndPaginateOpportunities(expectedAll.allPairs, query);
    const expectedHigh = expectedAll.allPairs.filter(p => p.stability?.grade === 'high' && !p.stability.directionFlipped).length;
    const expectedStrong = expectedAll.allPairs.filter(p => !p.anyClosed && p.netAnn >= 0.30).length;
    const expectedOpen = expectedAll.allPairs.filter(p => !p.anyClosed && p.economics.status !== 'observe');
    let expectedBest: { symbol: string; longVenue: string; shortVenue: string; netAnn: number } | null = null;
    for (const p of expectedOpen) {
      if (!expectedBest || p.netAnn > expectedBest.netAnn) {
        expectedBest = { symbol: p.symbol, longVenue: p.longVenue, shortVenue: p.shortVenue, netAnn: p.netAnn };
      }
    }
    const actual = queryStateOpportunities(snapshot, query, {
      ...sharedOpts,
      alreadyAged: true,
      hasLocalAsset: ak => ak === 'crypto:BTC',
      hasSettledEntries: true,
      hasDepthEntries: true,
    });
    assert.deepEqual(actual.rows, expectedFiltered.rows, `rows 不一致: ${JSON.stringify(partial)}`);
    assert.equal(actual.totalFiltered, expectedFiltered.totalFiltered, `totalFiltered 不一致: ${JSON.stringify(partial)}`);
    assert.equal(actual.totalPages, expectedFiltered.totalPages, `totalPages 不一致: ${JSON.stringify(partial)}`);
    assert.equal(actual.multiVenueAssets, expectedAll.multiVenueAssets);
    assert.equal(actual.totalCandidatePairs, expectedAll.allPairs.length);
    assert.equal(actual.highStabilityPairs, expectedHigh);
    assert.equal(actual.strongGapPairs, expectedStrong);
    assert.deepEqual(actual.bestPair, expectedBest);
  }
});

test('funding-arb stateView 不可变缓存与 ReadViewCache 204 命中及变更/过期失效', async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_760_000_000_000;
    let binanceRate = 0.0005;
    let quotesVer = 1;
    const feed = createFundingArbFeed({
      dir,
      now: () => clock,
      perpetual: () => ({
        running: () => true,
        quotesVersion: () => quotesVer,
        liveQuotes: () => [
          makeQuote({ exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', fundingRate: binanceRate, fundingAt: 1_760_000_000_000 - 1_000, bidAskAt: 1_760_000_000_000 - 1_000, markAt: 1_760_000_000_000 - 1_000 }),
          makeQuote({ exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', fundingRate: -0.0002, fundingAt: 1_760_000_000_000 - 1_000, bidAskAt: 1_760_000_000_000 - 1_000, markAt: 1_760_000_000_000 - 1_000 }),
        ],
      }),
      log: () => {},
    });
    try {
      await feed.sampleOnce();
      const cache = new ReadViewCache();
      const v1 = feed.stateView();
      const r1 = readViewReply(cache, 'funding-arb', '1', v1);
      assert.equal(r1.status, 200);
      const ver1 = r1.headers[READ_VERSION]!;
      assert.ok(ver1);

      // 未变更且经过 6 秒（超过 5s viewSnapshot 周期但行情字段与时间戳完全未变）：复用不可变缓存并命中 204
      clock += 6_000;
      const v2 = feed.stateView();
      assert.equal(v2, v1, '未变更读取应复用同一不可变缓存对象');
      const r2 = readViewReply(cache, 'funding-arb', ver1, v2);
      assert.equal(r2.status, 204, '未变更 stateView 须命中 HTTP 204');

      // 行情变更后经过 5s 快照刷新立即失效
      binanceRate = 0.0012;
      quotesVer++;
      clock += 5_000;
      const v3 = feed.stateView();
      assert.notEqual(v3, v1, '行情变更后必须重建视图');
      const r3 = readViewReply(cache, 'funding-arb', ver1, v3);
      assert.equal(r3.status, 200);
      const ver3 = r3.headers[READ_VERSION]!;

      // 写入自选立即失效
      feed.saveWatchlist({ assetKey: 'crypto:BTC', longVenue: 'bybit', shortVenue: 'binance' });
      const v4 = feed.stateView();
      assert.notEqual(v4, v3);
      assert.equal(readViewReply(cache, 'funding-arb', ver3, v4).status, 200);
    } finally {
      feed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#90 P1-7：funding-arb 命中缓存 touch:false→true 触发 depth.inspect，且 validUntil 覆盖 Var 60s 盘口、30m 采样中断与非整倍 holdingHours 结算阶跃', async t => {
  // 1) touch: false 写入缓存后，touch: true 命中同一缓存时必须触发 depth.inspect
  {
    let clock = START;
    let depthCalls = 0;
    const feed = createFundingArbFeed({
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({
        running: () => true,
        quotesVersion: () => 1,
        liveQuotes: () => [
          makeQuote({ exchange: 'bybit', base: 'BTC', symbol: 'BTCUSDT', fundingRate: 0.0001, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard', nextFundingAt: clock + 3_600_000, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
          makeQuote({ exchange: 'binance', base: 'BTC', symbol: 'BTCUSDT', fundingRate: 0.0006, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'binance-standard', nextFundingAt: clock + 3_600_000, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }),
        ],
        async depth() {
          depthCalls++;
          return {
            generatedAt: clock, staleAfterMs: 10_000, notional: 1_000, notionalCurrency: 'USDT', complete: true,
            quantity: 0.01, entrySlippagePct: 0.01, estimatedSpreadPct: 0.02, reasons: [],
            long: { exchange: 'bybit', symbol: 'BTCUSDT', quoteCurrency: 'USDT', transport: 'rest' as const, source: 'book', levels: 10, complete: true, sourceTime: clock, receivedAt: clock, vwap: 100_000, filledQuantity: 0.01, filledNotional: 1_000, capacityQuantity: 1, capacityNotional: 100_000 },
            short: { exchange: 'binance', symbol: 'BTCUSDT', quoteCurrency: 'USDT', transport: 'rest' as const, source: 'book', levels: 10, complete: true, sourceTime: clock, receivedAt: clock, vwap: 100_000, filledQuantity: 0.01, filledNotional: 1_000, capacityQuantity: 1, capacityNotional: 100_000 },
          };
        },
      }),
      log: () => {},
    });
    t.after(() => feed.close());
    await feed.sampleOnce();
    const vReadOnly = feed.stateView({}, { touch: false });
    assert.equal(depthCalls, 0, 'touch: false 不得发起 depth 探测');
    const vBrowser = feed.stateView({}, { touch: true });
    assert.equal(vBrowser, vReadOnly, '未变更且有效期内命中缓存');
    assert.ok(depthCalls >= 1, 'touch: false → touch: true 命中缓存时必须触发 depth.inspect');
  }

  // 2) Variational 60s 盘口边界：Var bidAskAt=55s、外所 bidAskAt=53s（无 5s 错位）；推进 6s 后外所仍新鲜(59s<=60s)，仅 Var 越过 60s(61s，远小于 600s) 时缓存必须失效并报盘口已过期
  {
    let clock = START;
    const varQuoteAt = START - 55_000;
    const hlBookAt = START - 53_000;
    const varFetchedAt = START - 1_000;
    const hlFundingAt = START - 1_000;
    const feed = createFundingArbFeed({
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({
        running: () => true,
        quotesVersion: () => 1,
        liveQuotes: () => [
          makeQuote({ exchange: 'hyperliquid', base: 'CAP', symbol: 'CAP', quoteCurrency: 'USDC', fundingRate: 0.0001, fundingIntervalHours: 1, takerFeeRate: 0.00045, takerFeeAt: hlFundingAt, takerFeeSource: 'hyperliquid-standard', fundingAt: hlFundingAt, bidAskAt: hlBookAt, markAt: hlFundingAt, nextFundingAt: START + 3_600_000 }),
        ],
      }),
      varDirectory: () => ({
        fetchedAt: varFetchedAt,
        rows: [
          makeVarDetail({ ticker: 'CAP', symbol: 'CAP', category: 'crypto', fundingAnnualized: 0.05, quoteUpdatedAt: varQuoteAt, nextFundingAt: START + 3_600_000 }, {
            fetchedAt: varFetchedAt,
            quotes: {
              updatedAt: varQuoteAt,
              base: { bid: '0.9999', ask: '1.0003', spreadBps: 4 },
              size1k: { bid: '0.9998', ask: '1.00035', spreadBps: 5.5 },
              size100k: { bid: '0.9993', ask: '1.0009', spreadBps: 16 },
            },
          }),
        ],
      }),
      log: () => {},
    });
    t.after(() => feed.close());
    await feed.sampleOnce();
    const v1 = feed.stateView({}, { touch: false });
    const row1 = v1.rows.find(r => r.longVenue === 'variational' || r.shortVenue === 'variational')!;
    assert.ok(row1);
    assert.notEqual(row1.book.openSpreadBps, null);
    assert.equal(row1.economics.reasons.includes('盘口已过期'), false, '55s 内 Variational 盘口尚未过期');

    clock += 6_000; // varQuoteAt 现为 61s > 60s，hlBookAt 仍为 59s <= 60s（不触发外所盘口过期、不跨 15m 桶、行情对象未变）
    const v2 = feed.stateView({}, { touch: false });
    assert.notEqual(v2, v1, 'Variational 盘口跨越 60s 后缓存必须失效');
    const row2 = v2.rows.find(r => r.longVenue === 'variational' || r.shortVenue === 'variational')!;
    assert.equal(row2.economics.screenable, false);
    assert.equal(row2.economics.reasons.includes('盘口已过期'), true);
  }

  // 3) sampled.latestAt + 30m 边界：在 latestAt + 30m 整点（此时 nextBucket 远在 15m 后的 +45m），推进 1s 越过 30m 边界时必须失效缓存并翻为 observe / 本地采样中断
  {
    const dir = makeTempDir();
    let feed: ReturnType<typeof createFundingArbFeed> | null = null;
    try {
      const lastSampleAt = START;
      const seed = openFundingArbStore({ dir, now: () => lastSampleAt, asyncHydrate: false, log: () => {} });
      try {
        const bnId = legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false });
        const byId = legIdentity({ assetKey: 'crypto:CAP', venue: 'bybit', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false });
        for (let i = 19; i >= 0; i--) {
          seed.recordBuckets([
            { assetKey: 'crypto:CAP', venue: 'bybit', identity: byId, annRate: 0.05, rate: 0.05 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5, bid: 1, ask: 1.0002, bidAskAt: lastSampleAt - i * FUNDING_ARB_STEP_MS },
            { assetKey: 'crypto:CAP', venue: 'binance', identity: bnId, annRate: 0.50, rate: 0.50 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5, bid: 1, ask: 1.0002, bidAskAt: lastSampleAt - i * FUNDING_ARB_STEP_MS },
          ], lastSampleAt - i * FUNDING_ARB_STEP_MS);
        }
      } finally {
        seed.close();
      }
      let clock = lastSampleAt + 30 * 60_000; // 恰好等于 latestAt + 30m：仍有效，且 nextBucket 远在 START + 45m - 1
      const quoteTs = clock;
      feed = createFundingArbFeed({
        dir,
        now: () => clock,
        asyncHydrate: false,
        enableExternalFallback: false,
        perpetual: () => ({
          running: () => true,
          quotesVersion: () => 1,
          liveQuotes: () => [
            makeQuote({ exchange: 'bybit', base: 'CAP', symbol: 'CAPUSDT', fundingRate: 0.00005, fundingAt: quoteTs, bidAskAt: quoteTs, markAt: quoteTs, nextFundingAt: quoteTs + 3_600_000 }),
            makeQuote({ exchange: 'binance', base: 'CAP', symbol: 'CAPUSDT', fundingRate: 0.0005, fundingAt: quoteTs, bidAskAt: quoteTs, markAt: quoteTs, nextFundingAt: quoteTs + 3_600_000 }),
          ],
        }),
        log: () => {},
      });
      const v1 = feed.stateView({ window: '24h' }, { touch: false });
      assert.equal(v1.rows[0]!.economics.reasons.includes('本地采样中断'), false);

      clock += 1_000; // START + 30m01s（仍在 [30m, 45m) 同一 15m 桶内、行情未过期，仅越过 latestAt + 30m）
      const v2 = feed.stateView({ window: '24h' }, { touch: false });
      assert.notEqual(v2, v1, '同 15m 桶内越过 sampled.latestAt + 30m 时必须失效缓存');
      assert.equal(v2.rows[0]!.economics.reasons.includes('本地采样中断'), true);
      assert.equal(v2.rows[0]!.economics.status, 'observe');
    } finally {
      feed?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4) 非整倍 holdingHours=12 与 8h 周期的结算次数阶跃边界：first 从 4h+5s 变为 4h-1s，次数从 1 跃升为 2 时必须失效缓存
  {
    const nextFundingAt = START + 8 * HOUR;
    let clock = nextFundingAt - 4 * HOUR - 5_000; // first = 4h+5s, holdingHours=12 -> ms-first = 8h-5s -> 1 次结算
    const quoteTs = clock;
    const feed = createFundingArbFeed({
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({
        running: () => true,
        quotesVersion: () => 1,
        liveQuotes: () => [
          makeQuote({ exchange: 'bybit', base: 'ETH', symbol: 'ETHUSDT', fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt, fundingAt: quoteTs, bidAskAt: quoteTs, markAt: quoteTs }),
          makeQuote({ exchange: 'binance', base: 'ETH', symbol: 'ETHUSDT', fundingRate: 0.0006, fundingIntervalHours: 8, nextFundingAt, fundingAt: quoteTs, bidAskAt: quoteTs, markAt: quoteTs }),
        ],
      }),
      log: () => {},
    });
    t.after(() => feed.close());
    const v1 = feed.stateView({ holdingHours: 12 }, { touch: false });
    assert.equal(v1.rows[0]!.economics.longPayments, 1);
    assert.equal(v1.rows[0]!.economics.shortPayments, 1);

    clock += 6_000; // first = 4h-1s, ms-first = 8h+1s -> 2 次结算（未跨 15m 桶、行情未过期）
    const v2 = feed.stateView({ holdingHours: 12 }, { touch: false });
    assert.notEqual(v2, v1, '跨越结算次数阶跃边界时必须失效缓存');
    assert.equal(v2.rows[0]!.economics.longPayments, 2);
    assert.equal(v2.rows[0]!.economics.shortPayments, 2);
  }
});
