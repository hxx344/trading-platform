import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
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
  assert.equal(OI_UNSUPPORTED_VENUES.has('lighter'), true);
  assert.equal(OI_UNSUPPORTED_VENUES.has('rh-lighter'), true);
  assert.equal(OI_UNSUPPORTED_VENUES.has('aster'), true);
  assert.equal(isOiSupportedVenue('binance'), true);
  assert.equal(isOiSupportedVenue('lighter'), false);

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
    evaluateLegLiquidity({ venue: 'lighter', volume24hUsd: 5e6, openInterestUsd: null }, thresholds),
    { pass: true, oiSupported: false, passedByVolumeFallback: true, reason: 'ok' },
  );
  assert.equal(
    evaluateLegLiquidity({ venue: 'aster', volume24hUsd: 4e6, openInterestUsd: null }, thresholds).reason,
    'low_volume',
  );
  assert.equal(
    evaluateLegLiquidity(
      { venue: 'rh-lighter', volume24hUsd: 20e6, openInterestUsd: null },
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

  // 35 个高年化但低 FDV 的垃圾币 + Kraken 的 BTC + Binance 的 BTC + Lighter 的 ETH（OI 未披露但 24h 量达标）
  const quotes = [
    ...Array.from({ length: 35 }, (_, i) => makeQuote('binance', `SHIT${i}`, 0.01)),
    makeQuote('kraken', 'BTC', 0.005),
    makeQuote('binance', 'BTC', 0.0008),
    makeQuote('lighter', 'ETH', 0.0006),
  ];
  const fundamentals: Record<string, { coinId: string; name: string; marketCapRank: number; fdvUsd: number; marketCapUsd: number; updatedAt: number }> = {
    BTC: { coinId: 'bitcoin', name: 'Bitcoin', marketCapRank: 1, fdvUsd: 2e12, marketCapUsd: 1.9e12, updatedAt: now },
    ETH: { coinId: 'ethereum', name: 'Ethereum', marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: now },
  };
  const metrics: Record<string, { volume24hUsd: number | null; volume24hAt: number | null; openInterestUsd: number | null; openInterestAt: number | null; oiSupported: boolean; source: 'metrics' }> = {
    'kraken:BTCUSDT': { volume24hUsd: 20e6, volume24hAt: now, openInterestUsd: 10e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
    'binance:BTCUSDT': { volume24hUsd: 500e6, volume24hAt: now, openInterestUsd: 300e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
    'lighter:ETH': { volume24hUsd: 9e6, volume24hAt: now, openInterestUsd: null, openInterestAt: null, oiSupported: false, source: 'metrics' },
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

  // 精选模式：35 个垃圾币与 Kraken 均被过滤在 Top-30 截断前，Binance BTC 与 Lighter ETH 保留
  const curatedReply = await call('?preset=curated');
  if (!('status' in curatedReply)) assert.fail('expected json reply');
  assert.equal(curatedReply.status, 200);
  const curatedBody = curatedReply.body as { rows: { exchange: string; base?: string; oiFallback?: boolean }[] };
  assert.deepEqual(curatedBody.rows.map(r => `${r.exchange}:${r.base}`), ['binance:BTC', 'lighter:ETH']);
  assert.equal(curatedBody.rows[1]?.oiFallback, true);

  // 关闭 OI 未披露按量核验后，Lighter 被剔除
  const strictOiReply = await call('?preset=curated&allowUnsupportedOiByVolume=0');
  if (!('status' in strictOiReply)) assert.fail('expected json reply');
  assert.equal(strictOiReply.status, 200);
  const strictOiBody = strictOiReply.body as { rows: { exchange: string; base?: string }[] };
  assert.deepEqual(strictOiBody.rows.map(r => `${r.exchange}:${r.base}`), ['binance:BTC']);
});
