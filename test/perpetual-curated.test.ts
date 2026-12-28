import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import { fundingArbHttp, fundingArbViews } from '../src/funding-arb/http.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import { FUNDING_ARB_CURATED_QUERY, FUNDING_ARB_STEP_MS, fundingArbBucketFloor, legIdentity } from '../src/funding-arb/types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { readTokenFundingArbMultiLegView } from '../src/read-token.ts';
import { fundingRankingHttp, parseFundingRankingQuery } from '../src/service/funding-ranking.ts';
import {
  CURATED_DEFAULTS,
  CURATED_EXCLUDED_VENUES,
  CURATED_PERPETUAL_EXCHANGES,
  OI_UNSUPPORTED_VENUES,
  effectiveValuationUsd,
  evaluateLegLiquidity,
  isOiSupportedVenue,
  matchesHighFdv,
  parsePerpetualScreenMeta,
} from '../src/vendor/perpetual-curated.ts';
import { analyzeFundingStability } from '../src/vendor/perpetual-funding-stability.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('perpetual-curated 常量与高 FDV / 流动性判据边界（含 OI 未披露按量核验与失败关闭）', () => {
  assert.deepEqual([...CURATED_EXCLUDED_VENUES], ['kraken']);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('kraken'), false);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('binance'), true);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('hyperliquid'), true);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('lighter'), true);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('aster'), true);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('rh-lighter'), true);
  assert.equal(CURATED_PERPETUAL_EXCHANGES.includes('entropy'), true);
  assert.equal(OI_UNSUPPORTED_VENUES.has('lighter'), false);
  assert.equal(OI_UNSUPPORTED_VENUES.has('rh-lighter'), false);
  assert.equal(OI_UNSUPPORTED_VENUES.has('aster'), false);
  assert.equal(OI_UNSUPPORTED_VENUES.has('hl-spot'), true);
  assert.equal(OI_UNSUPPORTED_VENUES.has('hl-staked'), true);
  assert.equal(isOiSupportedVenue('binance'), true);
  assert.equal(isOiSupportedVenue('lighter'), true);
  assert.equal(isOiSupportedVenue('rh-lighter'), true);
  assert.equal(isOiSupportedVenue('aster'), true);
  assert.equal(isOiSupportedVenue('hl-spot'), false);

  // effectiveValuationUsd: fdvUsd ?? marketCapUsd，忽略非法值
  assert.equal(effectiveValuationUsd({ fdvUsd: 2e9, marketCapUsd: 1e9 }), 2e9);
  assert.equal(effectiveValuationUsd({ fdvUsd: null, marketCapUsd: 1.5e9 }), 1.5e9);
  assert.equal(effectiveValuationUsd({ fdvUsd: 0, marketCapUsd: -10 }), null);
  assert.equal(effectiveValuationUsd(null), null);

  // matchesHighFdv: OR 逻辑 + 缺失时失败关闭
  assert.equal(matchesHighFdv({ marketCapRank: 80, fdvUsd: 400e6 }, { maxMarketCapRank: 100, minFdvUsd: 1e9 }), true);
  assert.equal(matchesHighFdv({ marketCapRank: 150, fdvUsd: 1.2e9 }, { maxMarketCapRank: 100, minFdvUsd: 1e9 }), true);
  assert.equal(matchesHighFdv({ marketCapRank: 150, fdvUsd: 400e6 }, { maxMarketCapRank: 100, minFdvUsd: 1e9 }), false);
  assert.equal(matchesHighFdv(null, { maxMarketCapRank: 100, minFdvUsd: 1e9 }), false);
  assert.equal(matchesHighFdv(null, { maxMarketCapRank: null, minFdvUsd: null }), true);

  // evaluateLegLiquidity: 常规场所与 OI 未披露场所边界
  const thresholds = {
    minVolume24hUsd: CURATED_DEFAULTS.minVolume24hUsd,
    minOiUsd: CURATED_DEFAULTS.minOiUsd,
    allowUnsupportedOiByVolume: true,
  };
  assert.deepEqual(
    evaluateLegLiquidity({ venue: 'binance', volume24hUsd: 6e6, openInterestUsd: 5e6 }, thresholds),
    { pass: true, oiSupported: true, passedByVolumeFallback: false, reason: 'ok' },
  );
  assert.equal(
    evaluateLegLiquidity({ venue: 'binance', volume24hUsd: 4.9e6, openInterestUsd: 50e6 }, thresholds).reason,
    'low_volume',
  );
  assert.equal(
    evaluateLegLiquidity({ venue: 'binance', volume24hUsd: 50e6, openInterestUsd: null }, thresholds).reason,
    'missing_oi',
  );
  assert.deepEqual(
    evaluateLegLiquidity({ venue: 'lighter', volume24hUsd: 8e6, openInterestUsd: 6e6 }, thresholds),
    { pass: true, oiSupported: true, passedByVolumeFallback: false, reason: 'ok' },
  );
  assert.equal(
    evaluateLegLiquidity({ venue: 'lighter', volume24hUsd: 8e6, openInterestUsd: null }, thresholds).reason,
    'missing_oi',
  );
  assert.equal(
    evaluateLegLiquidity({ venue: 'aster', volume24hUsd: 4e6, openInterestUsd: 8e6 }, thresholds).reason,
    'low_volume',
  );
  assert.deepEqual(
    evaluateLegLiquidity({ venue: 'hl-spot', volume24hUsd: 5e6, openInterestUsd: null }, thresholds),
    { pass: true, oiSupported: false, passedByVolumeFallback: true, reason: 'ok' },
  );
  assert.equal(
    evaluateLegLiquidity(
      { venue: 'hl-staked', volume24hUsd: 20e6, openInterestUsd: null },
      { ...thresholds, allowUnsupportedOiByVolume: false },
    ).reason,
    'oi_unsupported_strict',
  );

  // parsePerpetualScreenMeta 防御畸形输入，并保留完整合法记录
  const parsed = parsePerpetualScreenMeta({
    schemaVersion: 1,
    generatedAt: 1000,
    fundamentalsStatus: { ready: true, count: 1, error: null },
    fundamentals: {
      BTC: { coinId: 'bitcoin', name: 'Bitcoin', marketCapRank: 1, fdvUsd: 2e12, marketCapUsd: 1.9e12, updatedAt: 1000 },
    },
    metrics: {
      'binance:BTCUSDT': { volume24hUsd: 1e9, volume24hAt: 1000, openInterestUsd: 5e8, openInterestAt: 1000, oiSupported: true, source: 'metrics' },
      'lighter:BTC': { volume24hUsd: 1e7, volume24hAt: 1000, openInterestUsd: null, openInterestAt: null, oiSupported: false, source: 'metrics' },
    },
  });
  assert.equal(parsed.fundamentalsStatus.ready, true);
  assert.equal(parsed.fundamentals.BTC?.marketCapRank, 1);
  assert.equal(parsed.metrics['lighter:BTC']?.oiSupported, false);
  assert.throws(() => parsePerpetualScreenMeta({
    schemaVersion: 1,
    generatedAt: 1000,
    fundamentalsStatus: { ready: true, count: 1, error: null },
    fundamentals: { BAD: 'invalid' },
    metrics: {},
  }));
});

test('analyzeFundingStability 精确计算年化日波动率 stdAnnPercent（恒定为 0，交替波动按样本标准差年化）', () => {
  const now = Math.floor(1_800_000_000_000 / (8 * HOUR)) * (8 * HOUR) + 60_000;
  const endSlot = Math.floor(now / (8 * HOUR)) * (8 * HOUR);
  const buildLeg = (exchange: string, dailyNetPcts: number[], isShort: boolean) => {
    const leadSlots = 3;
    const totalSlots = dailyNetPcts.length * 3 + leadSlots;
    const startSlot = endSlot - (totalSlots - 1) * 8 * HOUR;
    const records = [];
    for (let i = 0; i < totalSlots; i++) {
      const time = startSlot + i * 8 * HOUR;
      const dayIdx = Math.floor((i - leadSlots) / 3);
      const dayPct = dayIdx >= 0 ? dailyNetPcts[dayIdx]! : 0.04;
      records.push({ time, rate: isShort ? 0.0001 + (dayPct / 100) / 3 : 0.0001 });
    }
    return {
      key: `${exchange}:TESTUSDT`,
      exchange,
      symbol: 'TESTUSDT',
      identity: `${exchange}:TESTUSDT:v1`,
      listedAt: now - 120 * DAY,
      status: 'ready' as const,
      fetchedAt: now,
      coverage: { from: startSlot, to: endSlot },
      records,
      backfillComplete: true,
      freshUntil: now + 12 * HOUR,
      error: '',
    };
  };

  // 恒定日净费率 +0.05%/day -> stdAnnPercent === 0
  const flatDays = Array.from({ length: 30 }, () => 0.05);
  const flatRes = analyzeFundingStability(
    buildLeg('binance', flatDays, false),
    buildLeg('bybit', flatDays, true),
    30,
    now,
  );
  assert.equal(flatRes.status, 'ready');
  if (typeof flatRes.stdAnnPercent !== 'number') assert.fail('expected numeric stdAnnPercent');
  assert.ok(Math.abs(flatRes.stdAnnPercent - 0) < 1e-6);

  // 交替 +0.04% / +0.06%（15 天 0.04，15 天 0.06）：样本方差 = 30*(0.01^2)/29，stdAnn = sqrt(0.003/29)*365 ≈ 3.7135%
  const altDays = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.04 : 0.06));
  const altRes = analyzeFundingStability(
    buildLeg('binance', altDays, false),
    buildLeg('bybit', altDays, true),
    30,
    now,
  );
  assert.equal(altRes.status, 'ready');
  const expectedStdAnn = Math.sqrt((30 * 0.0001) / 29) * 365;
  if (typeof altRes.stdAnnPercent !== 'number') assert.fail('expected numeric stdAnnPercent');
  assert.ok(Math.abs(altRes.stdAnnPercent - expectedStdAnn) < 0.05);
});

test('fundingRankingHttp 精选过滤在 Top-30 截断之前执行，排除 Kraken，支持 Lighter 按量核验并拒绝未知参数', async () => {
  const curatedQ = parseFundingRankingQuery(new URLSearchParams('preset=curated'));
  assert.equal(curatedQ.preset, 'curated');
  assert.equal(curatedQ.excludeVenues.has('kraken'), true);
  assert.equal(curatedQ.minFdvUsd, 1_000_000_000);
  assert.equal(curatedQ.maxRank, 100);
  assert.equal(curatedQ.minVolume24hUsd, 5_000_000);
  assert.equal(curatedQ.minOiUsd, 5_000_000);
  assert.equal(curatedQ.allowUnsupportedOiByVolume, true);

  assert.throws(() => parseFundingRankingQuery(new URLSearchParams('unknown=1')), ContractError);
  assert.throws(() => parseFundingRankingQuery(new URLSearchParams('preset=other')), ContractError);

  const now = Date.now();
  const makeQuote = (exchange: string, base: string, fundingRate: number) => ({
    exchange,
    symbol: exchange === 'lighter' ? base : `${base}USDT`,
    base,
    quoteCurrency: exchange === 'lighter' ? 'USDC' : 'USDT',
    assetClass: 'crypto',
    comparable: true,
    fundingRate,
    fundingIntervalHours: 8,
    fundingAt: now,
    receivedAt: now,
    sourceTime: now,
    transport: 'ws' as const,
  });

  // 35 个高年化但低 FDV 的垃圾币 + Kraken 的 BTC + Binance 的 BTC + Lighter 的 ETH（实盘单边 OI 达标）+ Lighter 的 SOL（缺 OI 须严格剔除）
  const quotes = [
    ...Array.from({ length: 35 }, (_, i) => makeQuote('binance', `SHIT${i}`, 0.01)),
    makeQuote('kraken', 'BTC', 0.005),
    makeQuote('binance', 'BTC', 0.0008),
    makeQuote('lighter', 'ETH', 0.0006),
    makeQuote('lighter', 'SOL', 0.0007),
  ];
  const fundamentals: Record<string, { coinId: string; name: string; marketCapRank: number; fdvUsd: number; marketCapUsd: number; updatedAt: number }> = {
    BTC: { coinId: 'bitcoin', name: 'Bitcoin', marketCapRank: 1, fdvUsd: 2e12, marketCapUsd: 1.9e12, updatedAt: now },
    ETH: { coinId: 'ethereum', name: 'Ethereum', marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: now },
    SOL: { coinId: 'solana', name: 'Solana', marketCapRank: 5, fdvUsd: 80e9, marketCapUsd: 80e9, updatedAt: now },
  };
  const metrics: Record<string, { volume24hUsd: number | null; volume24hAt: number | null; openInterestUsd: number | null; openInterestAt: number | null; oiSupported: boolean; source: 'metrics' }> = {
    'kraken:BTCUSDT': { volume24hUsd: 20e6, volume24hAt: now, openInterestUsd: 10e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
    'binance:BTCUSDT': { volume24hUsd: 500e6, volume24hAt: now, openInterestUsd: 300e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
    'lighter:ETH': { volume24hUsd: 9e6, volume24hAt: now, openInterestUsd: 8e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
    'lighter:SOL': { volume24hUsd: 15e6, volume24hAt: now, openInterestUsd: null, openInterestAt: null, oiSupported: true, source: 'metrics' },
  };
  for (let i = 0; i < 35; i++) {
    fundamentals[`SHIT${i}`] = { coinId: `shit-${i}`, name: `Shit ${i}`, marketCapRank: 800 + i, fdvUsd: 10e6, marketCapUsd: 8e6, updatedAt: now };
    metrics[`binance:SHIT${i}USDT`] = { volume24hUsd: 20e6, volume24hAt: now, openInterestUsd: 10e6, openInterestAt: now, oiSupported: true, source: 'metrics' };
  }

  const mod = fundingRankingHttp(
    async () => ({
      schemaVersion: 1, status: 'live', generatedAt: now,
      coverage: { venues: 3, onlineVenues: 3, contracts: quotes.length, eligible: quotes.length, missing: 0, stale: 0 },
      topAbsApr: 10, rows: [],
    }),
    undefined,
    {
      liveQuotes: () => quotes as never,
      exchanges: () => [
        { id: 'binance', name: 'Binance', status: 'live' },
        { id: 'kraken', name: 'Kraken', status: 'live' },
        { id: 'lighter', name: 'Lighter', status: 'live' },
      ],
      screenMeta: () => ({
        schemaVersion: 1,
        generatedAt: now,
        fundamentalsStatus: { ready: true, count: Object.keys(fundamentals).length, error: null },
        fundamentals,
        metrics,
      }),
    },
  );
  const route = mod.routes[0]!;
  const call = (query: string) => route.handle({
    url: new URL(`http://127.0.0.1/api/monitor/perpetual/funding-ranking${query}`),
    method: 'GET',
    access: 'session',
    sessionId: 's1',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply() {},
  } as ModuleRequest);

  // 精选模式：35 个垃圾币、Kraken 与缺失 OI 的 Lighter SOL 均被剔除，Binance BTC 与达标 OI 的 Lighter ETH 保留且非回退
  const curatedReply = await call('?preset=curated');
  if (!('status' in curatedReply)) assert.fail('expected json reply');
  assert.equal(curatedReply.status, 200);
  const curatedBody = curatedReply.body as { rows: { exchange: string; base?: string; oiFallback?: boolean; openInterestUsd?: number | null }[] };
  assert.deepEqual(curatedBody.rows.map(r => `${r.exchange}:${r.base}`), ['binance:BTC', 'lighter:ETH']);
  assert.equal(Boolean(curatedBody.rows[1]?.oiFallback), false);
  assert.equal(curatedBody.rows[1]?.openInterestUsd, 8e6);

  // 提高 OI 门槛至 10M 后，Lighter ETH（OI 8M）按真实 OI 被剔除
  const strictOiReply = await call('?preset=curated&minOi=10000000');
  if (!('status' in strictOiReply)) assert.fail('expected json reply');
  assert.equal(strictOiReply.status, 200);
  const strictOiBody = strictOiReply.body as { rows: { exchange: string; base?: string }[] };
  assert.deepEqual(strictOiBody.rows.map(r => `${r.exchange}:${r.base}`), ['binance:BTC']);
});

test('fundingRankingHttp 离线快照回退对 category 失败关闭，且 excludeVenues 剔除截断行后降级为 partial', async () => {
  const now = Date.now();
  const offlineSnap = {
    schemaVersion: 1 as const,
    status: 'live' as const,
    generatedAt: now,
    coverage: { venues: 2, onlineVenues: 2, contracts: 2, eligible: 2, missing: 0, stale: 0 },
    topAbsApr: 0.4,
    rows: [
      { exchange: 'kraken', exchangeName: 'Kraken', symbol: 'PF_BTCUSD', quoteCurrency: 'USD', fundingRate: 0.0005, intervalHours: 1, rate8h: 0.004, annualizedRate: 0.4, sourceAt: now, receivedAt: now, transport: 'ws' as const },
      { exchange: 'binance', exchangeName: 'Binance', symbol: 'BTCUSDT', quoteCurrency: 'USDT', fundingRate: 0.0002, intervalHours: 8, rate8h: 0.0002, annualizedRate: 0.22, sourceAt: now, receivedAt: now, transport: 'ws' as const },
    ],
  };
  const mod = fundingRankingHttp(
    async () => offlineSnap,
    undefined,
    {
      liveQuotes: () => [],
      exchanges: () => [],
      screenMeta: () => ({
        schemaVersion: 1, generatedAt: now,
        fundamentalsStatus: { ready: false, count: 0, error: null },
        fundamentals: {}, metrics: {},
      }),
    },
  );
  const route = mod.routes[0]!;
  const call = (query: string) => route.handle({
    url: new URL(`http://127.0.0.1/api/monitor/perpetual/funding-ranking${query}`),
    method: 'GET',
    access: 'session',
    sessionId: 's1',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply() {},
  } as ModuleRequest);

  // category 筛选在无 liveQuotes 离线快照下无法核验 assetClass，必须 fail-closed
  const equityReply = await call('?category=equity');
  if (!('status' in equityReply)) assert.fail('expected json reply');
  const equityBody = equityReply.body as { status: string; rows: unknown[] };
  assert.equal(equityBody.status, 'unavailable');
  assert.deepEqual(equityBody.rows, []);

  // 仅 excludeVenues 剔除了已截断快照里的行时，不得伪报 live，须降级为 partial
  const excludeReply = await call('?excludeVenues=kraken');
  if (!('status' in excludeReply)) assert.fail('expected json reply');
  const excludeBody = excludeReply.body as { status: string; rows: { exchange: string }[] };
  assert.equal(excludeBody.status, 'partial');
  assert.deepEqual(excludeBody.rows.map(r => r.exchange), ['binance']);
});

test('fundingArb 端到端精选边界：token-regime 无估值不误报 ready、负均值死区/过期拒放、spotPerp hl-spot 按量放行、parseStateQuery 拒绝未知/重复参数及多腿 fundamentalsStatus 缓存失效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-curated-arb-'));
  let closeFeed: (() => void) | null = null;
  t.after(() => {
    closeFeed?.();
    rmSync(dir, { recursive: true, force: true });
  });
  const clock = Date.UTC(2026, 11, 20, 10, 0, 0);
  // 为合成现货腿（hl-spot）预置 7 天 15m 本地采样桶，验证 30d 精选透明回退 7d 采样与 hl-spot 按量核验
  {
    const seedStore = openFundingArbStore({ dir, now: () => clock });
    const ethSpotId = legIdentity({ assetKey: 'crypto:ETH', venue: 'hl-spot', contractSymbol: 'UETH/USDC', quoteCurrency: 'USDC', scaled: false, historyIdentity: 'hl-spot:UETH/USDC', listedAt: null });
    const ethBinId = legIdentity({ assetKey: 'crypto:ETH', venue: 'binance', contractSymbol: 'ETHUSDT', quoteCurrency: 'USDT', scaled: false, historyIdentity: 'binance:ETHUSDT', listedAt: null });
    const solSpotId = legIdentity({ assetKey: 'crypto:SOL', venue: 'hl-spot', contractSymbol: 'USOL/USDC', quoteCurrency: 'USDC', scaled: false, historyIdentity: 'hl-spot:USOL/USDC', listedAt: null });
    const solBinId = legIdentity({ assetKey: 'crypto:SOL', venue: 'binance', contractSymbol: 'SOLUSDT', quoteCurrency: 'USDT', scaled: false, historyIdentity: 'binance:SOLUSDT', listedAt: null });
    const endBucket = fundingArbBucketFloor(clock);
    for (let offset = 7 * DAY; offset >= 0; offset -= FUNDING_ARB_STEP_MS) {
      const bucketAt = endBucket - offset;
      seedStore.recordBuckets([
        { assetKey: 'crypto:ETH', venue: 'hl-spot', identity: ethSpotId, annRate: 0, rate: 0, intervalH: 1, spreadBps: null, spread1kBps: null, spread100kBps: null, takerFeeBps: null },
        { assetKey: 'crypto:ETH', venue: 'binance', identity: ethBinId, annRate: 0.25, rate: 0.000228, intervalH: 8, spreadBps: null, spread1kBps: null, spread100kBps: null, takerFeeBps: null },
        { assetKey: 'crypto:SOL', venue: 'hl-spot', identity: solSpotId, annRate: 0, rate: 0, intervalH: 1, spreadBps: null, spread1kBps: null, spread100kBps: null, takerFeeBps: null },
        { assetKey: 'crypto:SOL', venue: 'binance', identity: solBinId, annRate: 0.25, rate: 0.000228, intervalH: 8, spreadBps: null, spread1kBps: null, spread100kBps: null, takerFeeBps: null },
      ], bucketAt);
    }
    seedStore.close();
  }
  let cgError: string | null = 'HTTP 429 rate limited';
  let cgReady = false;
  let fundRev = 1;

  const feed = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    enableExternalFallback: false,
    tokenRegimeMetrics: () => ({
      revision: 1,
      validUntil: clock + 300_000,
      byBase: new Map([
        // 仅有 OI/成交额，fdvUsd 与 marketCapUsd 均为 null
        ['ETH', { marketCapRank: null, fdvUsd: null, marketCapUsd: null, totalOiUsd: 500e6, totalVolume24hUsd: 900e6, venueOiUsd: { binance: 100e6, bybit: 80e6 }, venueVolume24hUsd: { binance: 200e6, bybit: 150e6 } }],
        ['NEG', { marketCapRank: null, fdvUsd: null, marketCapUsd: null, totalOiUsd: 200e6, totalVolume24hUsd: 300e6, venueOiUsd: { binance: 50e6, bybit: 50e6 }, venueVolume24hUsd: { binance: 80e6, bybit: 80e6 } }],
      ]),
    }),
    hlSpot: () => [
      { symbol: 'ETH', pairSymbol: 'UETH/USDC', bid: 3400, ask: 3400.5, mark: 3400.25, updatedAt: clock - 1_000, bidAskAt: clock - 1_000, volume24hUsd: 12e6 },
      { symbol: 'SOL', pairSymbol: 'USOL/USDC', bid: 150, ask: 150.1, mark: 150.05, updatedAt: clock - 1_000, bidAskAt: clock - 1_000, volume24hUsd: 1.5e6 },
    ],
    perpetual: () => ({
      running: () => true,
      venueOnline: () => true,
      liveQuotes: () => [
        { exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'binance:ETHUSDT', fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 3400, ask: 3401, mark: 3400.5, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        { exchange: 'binance', symbol: 'SOLUSDT', base: 'SOL', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'binance:SOLUSDT', fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 150, ask: 150.1, mark: 150.05, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        // NEG: 当前现值处于 +0.5%/yr 死区（< 1%），但 30d 已结算历史为长期负均值 -15%/yr
        { exchange: 'binance', symbol: 'NEGUSDT', base: 'NEG', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'binance:NEGUSDT', fundingRate: 0.0000045, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 50, ask: 50.02, mark: 50.01, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        { exchange: 'bybit', symbol: 'NEGUSDT', base: 'NEG', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'bybit:NEGUSDT', fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 50, ask: 50.02, mark: 50.01, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        // STALE: 费率已过期（fundingOk = false），30d 历史负均值 -15%/yr
        { exchange: 'binance', symbol: 'STALEUSDT', base: 'STALE', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'binance:STALEUSDT', fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 20 * 60_000, bid: 50, ask: 50.02, mark: 50.01, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        { exchange: 'bybit', symbol: 'STALEUSDT', base: 'STALE', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'bybit:STALEUSDT', fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 50, ask: 50.02, mark: 50.01, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
      ],
      peekFundamentals: base => {
        if (!cgReady) return null;
        return ({
          ETH: { marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: clock },
          SOL: { marketCapRank: 5, fdvUsd: 80e9, marketCapUsd: 80e9, updatedAt: clock },
          NEG: { marketCapRank: 20, fdvUsd: 10e9, marketCapUsd: 10e9, updatedAt: clock },
          STALE: { marketCapRank: 21, fdvUsd: 10e9, marketCapUsd: 10e9, updatedAt: clock },
        })[base.toUpperCase()] ?? null;
      },
      fundamentalsStatus: () => ({ ready: cgReady, count: cgReady ? 4 : 0, error: cgError }),
      fundamentalsExpiresAt: () => clock + 3_600_000,
      fundamentalsRevision: () => fundRev,
      peekAllMetrics: () => ({
        schemaVersion: 1,
        generatedAt: clock,
        legs: {
          'binance:ETHUSDT': { key: 'binance:ETHUSDT', exchange: 'binance', symbol: 'ETHUSDT', identity: 'binance:ETHUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 80e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
          'binance:SOLUSDT': { key: 'binance:SOLUSDT', exchange: 'binance', symbol: 'SOLUSDT', identity: 'binance:SOLUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 20e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
          'binance:NEGUSDT': { key: 'binance:NEGUSDT', exchange: 'binance', symbol: 'NEGUSDT', identity: 'binance:NEGUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
          'bybit:NEGUSDT': { key: 'bybit:NEGUSDT', exchange: 'bybit', symbol: 'NEGUSDT', identity: 'bybit:NEGUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
          'binance:STALEUSDT': { key: 'binance:STALEUSDT', exchange: 'binance', symbol: 'STALEUSDT', identity: 'binance:STALEUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
          'bybit:STALEUSDT': { key: 'bybit:STALEUSDT', exchange: 'bybit', symbol: 'STALEUSDT', identity: 'bybit:STALEUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
        },
      }),
      metricsRevision: () => 1,
      async fundingHistory(input: unknown) {
        const { pairs } = input as { pairs: { longKey: string; shortKey: string }[] };
        const legs: Record<string, { key: string; exchange: string; symbol: string; identity: string; status: 'ready'; fetchedAt: number; coverage: { from: number; to: number }; records: { time: number; rate: number }[]; error: string; backfillComplete: boolean }> = {};
        const coverage = { from: clock - 31 * DAY, to: clock };
        for (const key of new Set(pairs.flatMap(p => [p.longKey, p.shortKey]))) {
          const [exchange, symbol] = key.split(':');
          // NEG & STALE: binance 历史为 -15%/yr、bybit 历史为 0 -> 多 bybit / 空 binance 历史均值 = -15%/yr（长期倒贴）
          const ann = (symbol === 'NEGUSDT' || symbol === 'STALEUSDT')
            ? (exchange === 'binance' ? -0.15 : 0)
            : (exchange === 'binance' ? 0.25 : 0);
          const records: { time: number; rate: number }[] = [];
          for (let time = coverage.from; time <= clock; time += 8 * HOUR) {
            records.push({ time, rate: (ann * 8) / 8760 });
          }
          legs[key] = { key, exchange: exchange!, symbol: symbol!, identity: key, status: 'ready', fetchedAt: clock, coverage, records, error: '', backfillComplete: true };
        }
        return { schemaVersion: 1, generatedAt: clock, legs };
      },
    }),
    log: () => {},
  });
  closeFeed = () => feed.close();
  await feed.sampleOnce();

  // 1) token-regime 仅有 OI/成交额无估值时，fundamentalsStatus.ready 必须为 false 并保留错误，且多腿视图与只读令牌同步透出
  const coldState = feed.stateView(FUNDING_ARB_CURATED_QUERY);
  assert.equal(coldState.fundamentalsStatus?.ready, false);
  assert.equal(coldState.fundamentalsStatus?.count, 0);
  assert.equal(coldState.fundamentalsStatus?.error, 'HTTP 429 rate limited');
  const coldMl = feed.multiLegView();
  assert.equal(coldMl.fundamentalsStatus?.ready, false);
  assert.equal(coldMl.fundamentalsStatus?.error, 'HTTP 429 rate limited');
  const projectedMl = readTokenFundingArbMultiLegView(coldMl) as { fundamentalsStatus?: { ready: boolean; error: string | null } };
  assert.deepEqual(projectedMl.fundamentalsStatus, { ready: false, count: 0, error: 'HTTP 429 rate limited' });

  // 仅 metadataError 变化（fundamentalsRevision 未递增）时缓存仍须失效刷新
  cgError = 'HTTP 503 upstream down';
  assert.equal(feed.stateView(FUNDING_ARB_CURATED_QUERY).fundamentalsStatus?.error, 'HTTP 503 upstream down');
  assert.equal(feed.multiLegView().fundamentalsStatus?.error, 'HTTP 503 upstream down');

  // 2) 基本面就绪后：验证死区负均值 NEG 与费率过期负均值 STALE 被精选剔除；spotPerp 下 hl-spot 按量核验放行 ETH 并剔除薄量 THIN
  cgReady = true;
  cgError = null;
  fundRev++;
  const curatedAll = feed.stateView({ ...FUNDING_ARB_CURATED_QUERY, viewMode: 'allPairs' });
  const symbolsAll = new Set(curatedAll.rows.map(r => r.symbol));
  assert.equal(symbolsAll.has('NEG'), false, '历史负均值处于现值死区时不得通过精选');
  assert.equal(symbolsAll.has('STALE'), false, '历史负均值且实时费率过期时不得通过精选');

  const spotCurated = feed.stateView({ ...FUNDING_ARB_CURATED_QUERY, strategy: 'spotPerp', viewMode: 'allPairs' });
  assert.deepEqual(spotCurated.rows.map(r => `${r.symbol}:${r.longVenue}->${r.shortVenue}`), ['ETH:hl-spot->binance']);
  assert.equal(spotCurated.rows[0]?.liquidity?.longVolume24hUsd, 12e6);
  assert.equal(spotCurated.rows[0]?.liquidity?.longOpenInterestUsd, null);
  const spotStrictOi = feed.stateView({ ...FUNDING_ARB_CURATED_QUERY, strategy: 'spotPerp', viewMode: 'allPairs', allowUnsupportedOiByVolume: false });
  assert.deepEqual(spotStrictOi.rows, [], '关闭 OI 未披露按量核验后 hl-spot 须被严格拒绝');

  // 3) parseStateQuery 严格拒绝未知参数与重复参数
  const mod = fundingArbHttp(fundingArbViews(feed));
  const stateRoute = mod.routes.find(r => r.path === '/api/funding-arb/state')!;
  const callState = (qs: string) => stateRoute.handle({
    url: new URL(`http://127.0.0.1/api/funding-arb/state${qs}`),
    method: 'GET',
    access: 'session',
    sessionId: 's1',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply() {},
  } as ModuleRequest);
  assert.throws(() => callState('?unknownParam=1'), (e: unknown) => e instanceof ContractError && e.status === 400);
  assert.throws(() => callState('?preset=curated&preset=invalid'), (e: unknown) => e instanceof ContractError && e.status === 400);
});
