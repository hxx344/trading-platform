import assert from 'node:assert/strict';
import test from 'node:test';
import { createTokenRegimeClients, type VenueHistoryRequest } from '../src/token-regime/clients.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import {
  applyRegimeDebounce,
  evaluateTokenRegime,
  type PerpBarSample,
  type RegimeEvaluationInput,
} from '../src/token-regime/types.ts';

const HOUR_MS = 3_600_000;
const FOUR_HOUR_MS = 4 * HOUR_MS;

function makeEvalInput(overrides: Partial<RegimeEvaluationInput> = {}): RegimeEvaluationInput {
  return {
    symbol: 'AUDIT',
    now: Date.UTC(2026, 11, 20, 8, 5, 0),
    price: 2.0,
    pricePercentile14d: 80,
    drawdownFromHighPct: 3,
    gainFromLowPct: 50,
    change1hPct: 1.2,
    change24hPct: 8.5,
    change7dPct: 18.0,
    aboveShortMa: true,
    historyBarsCount: 24,
    oiSharedVenues: ['binance'],
    oiChange1hPct: 1.5,
    oiChange4hPct: 3.5,
    oiChange24hPct: 6.0,
    fundingRate8h: 0.0001,
    fundingPrev4hAvg8h: 0.0001,
    fundingSpreadAnnPct: 8,
    fundingVenueCount: 2,
    hasOnchainBinding: false,
    flowCoverage: {
      from: null,
      through: null,
      complete1h: false,
      complete24h: false,
      detail: '未绑定链合约',
    },
    cexInflow24hUsd: null,
    cexNetInflow24hUsd: null,
    cexInflow1hUsd: null,
    mmOrTreasuryInflow24hUsd: null,
    internalCexRebalanceCount24h: null,
    top10HolderPct: null,
    dexSellShareH1: null,
    dexLiquidityChange24hPct: null,
    tvlFdvRatio: null,
    realUnlock7dTokens: 0,
    realUnlock7dPct: null,
    nominalUnlock7dTokens: 0,
    realUnlockRecipientOutflowUsd: null,
    ...overrides,
  };
}

test('P1-13 perpOiGaps 排除未闭合 1h/4h 活动桶：08:05 闭合桶全满且活动桶 oiCoin=null 时缺口为 0、不降级、不写退避', async t => {
  const t0800 = Date.UTC(2026, 11, 20, 8, 0, 0);
  let clock = t0800 + 5 * 60_000; // 08:05 UTC（处于 08:00 未闭合 1h 与 4h 活动桶）
  const store = createTokenRegimeStore();
  const clients = createTokenRegimeClients({
    now: () => clock,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/api/v5/public/open-interest')) {
        return Response.json({ code: '0', data: [{ instId: 'CAP-USDT-SWAP', oiCcy: '1050', oiUsd: '2100' }] });
      }
      if (u.pathname.endsWith('/api/v5/market/tickers')) {
        return Response.json({ code: '0', data: [{ instId: 'CAP-USDT-SWAP', last: '2', open24h: '1.9', volCcy24h: '50000' }] });
      }
      if (u.pathname.endsWith('/v5/market/tickers')) {
        return Response.json({
          retCode: 0,
          time: clock,
          result: {
            list: [{
              symbol: 'CAPUSDT',
              markPrice: '2',
              singleOpenInterest: '1050',
              singleOpenInterestValue: '2100',
              turnover24h: '100000',
              fundingIntervalHour: '8',
              fundingRate: '0.0001',
            }],
          },
        });
      }
      return Response.json([]);
    },
  });
  const feed = createTokenRegimeFeed({ store, clients, now: () => clock });
  t.after(() => feed.close());

  feed.saveWatchedToken({ symbol: 'CAP', chains: [] });
  const saved = store.getWatchedToken('cap')!;
  const bars: PerpBarSample[] = [];
  for (const exchange of ['okx', 'bybit'] as const) {
    // 过去 24 根闭合 1h 桶 [08:00-24h .. 07:00] 全部有按币 OI，仅当前 08:00 未闭合活动桶 oiCoin = null
    for (let i = 24; i >= 1; i--) {
      bars.push({
        tokenId: saved.id,
        exchange,
        interval: '1h',
        bucketTs: t0800 - i * HOUR_MS,
        closePrice: 2,
        oiCoin: 1000,
        oiUsd: 2000,
        fundingRate8h: null,
        volumeUsd: 10_000,
      });
    }
    bars.push({
      tokenId: saved.id,
      exchange,
      interval: '1h',
      bucketTs: t0800,
      closePrice: 2,
      oiCoin: null,
      oiUsd: null,
      fundingRate8h: null,
      volumeUsd: 1_000,
    });
    // 过去 12 根闭合 4h 桶 [08:00-48h .. 04:00] 全部有按币 OI，仅当前 08:00 未闭合 4h 活动桶 oiCoin = null
    for (let i = 12; i >= 1; i--) {
      bars.push({
        tokenId: saved.id,
        exchange,
        interval: '4h',
        bucketTs: t0800 - i * FOUR_HOUR_MS,
        closePrice: 2,
        oiCoin: 1000,
        oiUsd: 2000,
        fundingRate8h: null,
        volumeUsd: 40_000,
      });
    }
    bars.push({
      tokenId: saved.id,
      exchange,
      interval: '4h',
      bucketTs: t0800,
      closePrice: 2,
      oiCoin: null,
      oiUsd: null,
      fundingRate8h: null,
      volumeUsd: 4_000,
    });
  }
  store.upsertPerpBars(bars);

  // 独立手算真值：闭合桶 100% 完整，08:05 时闭合缺口数 = 0
  assert.deepEqual(store.perpOiGaps(saved.id, clock), []);

  // 轮询采样：K 线返回最新未闭合 08:00 桶（OI 历史接口不返回未闭合桶），不应写入任何 perp_oi_retry 退避计数
  clients.fetchTokenPerpHistory = async (tokenId, _symbol, interval) => (['okx', 'bybit'] as const).map(exchange => ({
    exchange,
    ok: true,
    notListed: false,
    bars: [{
      tokenId,
      exchange,
      interval,
      bucketTs: t0800,
      closePrice: 2.02,
      oiCoin: null,
      oiUsd: null,
      fundingRate8h: null,
      volumeUsd: 1_500,
    }],
    latestOiCoin: null,
    latestFunding8h: null,
    error: null,
  }));

  const state = await feed.pollOnce();
  const historyOiHealth = state.sources.find(s => s.key === 'history_oi')!;
  assert.equal(historyOiHealth.ok, true);
  assert.equal(historyOiHealth.degraded, false);
  assert.equal(historyOiHealth.error, null);

  const detail = feed.detailView(saved.id, '24h', '1h');
  for (const ex of ['okx', 'bybit'] as const) {
    const cov = detail.perpVenueCoverage.find(v => v.exchange === ex)!;
    assert.equal(cov.available, true, `${ex} 仅活动桶未闭合不应置 available=false`);
    assert.equal(cov.error, null);
    assert.equal(cov.oiCoin, 1050);
  }

  // 推进到 10:05（active1h = 10:00，active4h 仍为 08:00）：
  // 08:00 的 1h 桶已闭合（缺 OI 应计 1 桶且 attempts 仍为 0，证明 08:05 未提前写退避），而 08:00 的 4h 桶仍未闭合（缺口应仍为 0）
  clock = t0800 + 2 * HOUR_MS + 5 * 60_000;
  const gapsAt1005 = store.perpOiGaps(saved.id, clock);
  assert.deepEqual(
    gapsAt1005.map(g => ({ exchange: g.exchange, interval: g.interval, missing: g.missing, attempts: g.attempts, retryAt: g.retryAt })),
    [
      { exchange: 'bybit', interval: '1h', missing: 1, attempts: 0, retryAt: 0 },
      { exchange: 'okx', interval: '1h', missing: 1, attempts: 0, retryAt: 0 },
    ],
  );
});

test('P1-14 oiSharedVenues 回退链 cmp24h->cmp4h->cmp1h 与 detailView targetVenues 交集对齐：binance [5000,5200] + hyperliquid 实时 3000 输出 [5000,5200]', async t => {
  const t0800 = Date.UTC(2026, 11, 20, 8, 0, 0);
  const clock = t0800 + 10 * 60_000;
  const store = createTokenRegimeStore();
  const clients = createTokenRegimeClients({
    now: () => clock,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/info')) {
        return Response.json([
          { universe: [{ name: 'NEWB' }] },
          [{ markPx: '10', prevDayPx: '9.5', funding: '0.0000125', openInterest: '3000', dayNtlVlm: '500000' }],
        ]);
      }
      return Response.json([]);
    },
  });
  clients.fetchBinanceOpenInterestBatch = async () => new Map();
  clients.fetchTokenPerpHistory = async () => [];

  const feed = createTokenRegimeFeed({ store, clients, now: () => clock });
  t.after(() => feed.close());

  feed.saveWatchedToken({ symbol: 'NEWB', chains: [] });
  const tok = store.getWatchedToken('newb')!;
  // 新入池 < 4h：binance 仅有两根 1h 桶 [5000, 5200]（cmp24h/cmp4h 为空，仅 cmp1h 有 binance）
  store.upsertPerpBars([
    {
      tokenId: tok.id,
      exchange: 'binance',
      interval: '1h',
      bucketTs: t0800 - HOUR_MS,
      closePrice: 9.8,
      oiCoin: 5000,
      oiUsd: 49_000,
      fundingRate8h: null,
      volumeUsd: 100_000,
    },
    {
      tokenId: tok.id,
      exchange: 'binance',
      interval: '1h',
      bucketTs: t0800,
      closePrice: 10.0,
      oiCoin: 5200,
      oiUsd: 52_000,
      fundingRate8h: null,
      volumeUsd: 120_000,
    },
  ]);

  // 拉取实时批量行情使 hyperliquid 实时 oiCoin = 3000 进入内存快照
  const state = await feed.pollOnce();
  const summary = state.watchlist.find(w => w.id === tok.id)!;
  // 手算真值：cmp1h.sharedVenues = ['binance']，不得混入无历史表的 hyperliquid
  assert.deepEqual(summary.oiSharedVenues, ['binance']);
  assert.equal(summary.oiCoinTotal, 5200);

  const detail = feed.detailView(tok.id, '24h', '1h');
  assert.deepEqual(detail.series.map(p => p.oiCoinSameSet), [5000, 5200]);

  // 边界回退验证：即便 cmp1h/cmp4h/cmp24h 均无交集（仅历史库有 binance 桶，实时仅有 hyperliquid），detailView 仍按交集/oiVenues 对齐不输出全 null
  feed.saveWatchedToken({ symbol: 'SOLO', chains: [] });
  const tok2 = store.getWatchedToken('solo')!;
  store.upsertPerpBars([
    {
      tokenId: tok2.id,
      exchange: 'binance',
      interval: '1h',
      bucketTs: t0800 - 8 * HOUR_MS, // 超出 cmp1h(±90m)/cmp4h(±2h)/cmp24h(±4h) 容差，且在 detailView 24h 窗内
      closePrice: 4.9,
      oiCoin: 5000,
      oiUsd: 24_500,
      fundingRate8h: null,
      volumeUsd: 50_000,
    },
    {
      tokenId: tok2.id,
      exchange: 'binance',
      interval: '1h',
      bucketTs: t0800 - 7 * HOUR_MS,
      closePrice: 5.0,
      oiCoin: 5200,
      oiUsd: 26_000,
      fundingRate8h: null,
      volumeUsd: 60_000,
    },
  ]);
  clients.fetchBulkPerpMarkets = async () => ({
    rows: [{
      exchange: 'hyperliquid',
      symbol: 'SOLO-PERP',
      base: 'SOLO',
      price: 5.1,
      change24hPct: 2,
      fundingRate8h: 0.0001,
      fundingAnnualizedPct: 10.95,
      oiCoin: 3000,
      oiUsd: 15_300,
      volume24hUsd: 80_000,
      updatedAt: clock,
    }],
    venueStatus: { hyperliquid: { ok: true, at: clock, cooldownUntil: null, error: null } },
  });
  await feed.pollOnce();
  const soloDetail = feed.detailView(tok2.id, '24h', '1h');
  // summary.oiSharedVenues 为 ['hyperliquid']，与历史 oiVenues ['binance'] 交集为空 -> 回退 oiVenues ['binance']
  assert.deepEqual(soloDetail.series.map(p => p.oiCoinSameSet), [5000, 5200]);
});

test('P1-15 按币 OI 全缺失返回 insufficient_data（结合防抖断流保护不误告警），且全阶段证据文案零假 +0.0%', () => {
  // 1. 42.md 独立验算样例：pct=80, change24hPct=null, OI 全 null -> insufficient_data 且无 '+0.0%' 或 'OI 平稳'
  const allOiMissing = evaluateTokenRegime(makeEvalInput({
    pricePercentile14d: 80,
    change24hPct: null,
    drawdownFromHighPct: null,
    oiSharedVenues: [],
    oiChange1hPct: null,
    oiChange4hPct: null,
    oiChange24hPct: null,
  }));
  assert.equal(allOiMissing.candidate, 'insufficient_data');
  assert.ok(allOiMissing.primaryEvidence.includes('按币 OI 趋势'));
  for (const ev of allOiMissing.evidences) {
    assert.equal(ev.summary.includes('+0.0%'), false, `不应含假 +0.0%: ${ev.summary}`);
    assert.equal(ev.summary.includes('平稳'), false, `不应伪造 OI 平稳: ${ev.summary}`);
  }

  // 运行中已确认阶段遇到 OI 全断流时，由 applyRegimeDebounce 保留上一有效阶段且不触发切换告警
  const preserved = applyRegimeDebounce(
    {
      confirmed: 'controlled_markup',
      confirmedSince: Date.UTC(2026, 11, 20, 6, 0, 0),
      pendingCandidate: 'high_washout',
      pendingCount: 1,
    },
    allOiMissing,
    Date.UTC(2026, 11, 20, 8, 5, 0),
  );
  assert.equal(preserved.switched, false);
  assert.equal(preserved.next.confirmed, 'controlled_markup');
  assert.equal(preserved.next.pendingCandidate, null);

  // 2. 各阶段在可空指标（change24hPct / drawdownFromHighPct / oiChange4h/24hPct）为 null 时绝不输出伪造 '+0.0%' / '0.0%'
  const cases: Array<{ name: string; expected: string; input: Partial<RegimeEvaluationInput> }> = [
    {
      name: '控盘主升（7d 突破但 24h 涨跌与 4h/24h OI 变化未知，仅实时 OI 在线）',
      expected: 'controlled_markup',
      input: {
        pricePercentile14d: 80,
        drawdownFromHighPct: null,
        change24hPct: null,
        change7dPct: 18,
        oiSharedVenues: ['binance'],
        oiChange1hPct: null,
        oiChange4hPct: null,
        oiChange24hPct: null,
      },
    },
    {
      name: '高位派发预警（仅 1h OI 骤降 -15%，4h/24h OI 为 null）',
      expected: 'distribution_warning',
      input: {
        pricePercentile14d: 85,
        aboveShortMa: false,
        change24hPct: null,
        oiSharedVenues: ['binance'],
        oiChange1hPct: -15,
        oiChange4hPct: null,
        oiChange24hPct: null,
        hasOnchainBinding: true,
        flowCoverage: {
          from: Date.UTC(2026, 11, 19, 8),
          through: Date.UTC(2026, 11, 20, 8),
          complete1h: true,
          complete24h: true,
          detail: '完整',
        },
        cexNetInflow24hUsd: 260_000,
        cexInflow1hUsd: 80_000,
      },
    },
    {
      name: '脉冲反抽（1h 急拉 +8%，change24hPct/drawdown/OI 变化全 null，仅实时 OI 在线）',
      expected: 'dead_cat_bounce',
      input: {
        pricePercentile14d: 35,
        drawdownFromHighPct: null,
        change1hPct: 8.2,
        change24hPct: null,
        change7dPct: null,
        oiSharedVenues: ['binance'],
        oiChange1hPct: null,
        oiChange4hPct: null,
        oiChange24hPct: null,
      },
    },
    {
      name: '高位震荡观察（pct=78，drawdown/change24hPct 为 null，仅 1h OI 骤降 -14%）',
      expected: 'high_washout',
      input: {
        pricePercentile14d: 78,
        drawdownFromHighPct: null,
        aboveShortMa: false,
        change1hPct: -1.5,
        change24hPct: null,
        change7dPct: null,
        oiSharedVenues: ['binance'],
        oiChange1hPct: -14,
        oiChange4hPct: null,
        oiChange24hPct: null,
      },
    },
    {
      name: '阴跌寻底（pct=25，change24hPct 与 OI 变化全 null，仅实时 OI 在线）',
      expected: 'downtrend_bottoming',
      input: {
        pricePercentile14d: 25,
        drawdownFromHighPct: null,
        aboveShortMa: false,
        change1hPct: -1.2,
        change24hPct: null,
        change7dPct: -5,
        oiSharedVenues: ['binance'],
        oiChange1hPct: null,
        oiChange4hPct: null,
        oiChange24hPct: null,
      },
    },
  ];

  for (const c of cases) {
    const res = evaluateTokenRegime(makeEvalInput(c.input));
    assert.equal(res.candidate, c.expected, c.name);
    for (const ev of res.evidences) {
      assert.equal(ev.summary.includes('+0.0%'), false, `${c.name} 出现伪造 +0.0%: ${ev.summary}`);
      assert.equal(/回撤 0\.0%/.test(ev.summary), false, `${c.name} 出现伪造回撤 0.0%: ${ev.summary}`);
    }
  }
});

test('P2-28 clients.ts：HTTP-date Retry-After 使用注入 now() 与 5_000ms 下限、OKX/HL 批量滤负 OI、bnOnlyOi 透传错误文案', async () => {
  // 故意选取早于真实系统时钟多年的注入时间，证明 HTTP-date 完全对齐注入 now() 而非 Date.now()
  let fakeNow = Date.UTC(2021, 5, 1, 12, 0, 0);
  let retryHeader = new Date(fakeNow + 1_200).toUTCString(); // +1.2s -> 应夹紧到 5_000ms 下限
  let bnOiStatus = 503;

  const clients = createTokenRegimeClients({
    now: () => fakeNow,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/api/v5/public/open-interest')) {
        return Response.json({
          code: '0',
          data: [
            { instId: 'NEG-USDT-SWAP', oiCcy: '-15.5', oiUsd: '-155' },
            { instId: 'ZERO-USDT-SWAP', oiCcy: '0', oiUsd: '0' },
          ],
        });
      }
      if (u.pathname.endsWith('/api/v5/market/tickers')) {
        return Response.json({
          code: '0',
          data: [
            { instId: 'NEG-USDT-SWAP', last: '10', open24h: '10', volCcy24h: '100' },
            { instId: 'ZERO-USDT-SWAP', last: '10', open24h: '10', volCcy24h: '100' },
          ],
        });
      }
      if (u.pathname.endsWith('/info')) {
        return Response.json([
          { universe: [{ name: 'HLNEG' }, { name: 'HLZERO' }] },
          [
            { markPx: '20', prevDayPx: '20', funding: '0.0001', openInterest: '-42', dayNtlVlm: '1000' },
            { markPx: '20', prevDayPx: '20', funding: '0.0001', openInterest: '0', dayNtlVlm: '1000' },
          ],
        ]);
      }
      if (u.pathname.endsWith('/v5/market/tickers')) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': retryHeader } });
      }
      if (u.pathname.endsWith('/futures/data/openInterestHist')) {
        return new Response('upstream unavailable', {
          status: bnOiStatus,
          headers: bnOiStatus === 429 ? { 'Retry-After': new Date(fakeNow + 125_000).toUTCString() } : {},
        });
      }
      return Response.json([]);
    },
  });

  try {
    // 1) OKX / Hyperliquid 批量负 OI 过滤为 null，真实 0 保留；Bybit HTTP-date Retry-After (+1.2s) 按注入时钟应用 5_000ms 下限
    const bulk = await clients.fetchBulkPerpMarkets();
    const okxNeg = bulk.rows.find(r => r.exchange === 'okx' && r.base === 'NEG')!;
    const okxZero = bulk.rows.find(r => r.exchange === 'okx' && r.base === 'ZERO')!;
    assert.deepEqual([okxNeg.oiCoin, okxNeg.oiUsd], [null, null]);
    assert.deepEqual([okxZero.oiCoin, okxZero.oiUsd], [0, 0]);

    const hlNeg = bulk.rows.find(r => r.exchange === 'hyperliquid' && r.base === 'HLNEG')!;
    const hlZero = bulk.rows.find(r => r.exchange === 'hyperliquid' && r.base === 'HLZERO')!;
    assert.deepEqual([hlNeg.oiCoin, hlNeg.oiUsd], [null, null]);
    assert.deepEqual([hlZero.oiCoin, hlZero.oiUsd], [0, 0]);

    assert.equal(clients.getCooldownSnapshot()['venue:bybit'], fakeNow + 5_000);

    // 2) bnOnlyOi 单补历史 OI 失败时透传子请求真实错误，不得覆写为 '无 Binance 合约数据' 且 notListed=false
    const gapBar: PerpBarSample = {
      tokenId: 'btc',
      exchange: 'binance',
      interval: '4h',
      bucketTs: fakeNow - FOUR_HOUR_MS,
      closePrice: 50_000,
      oiCoin: null,
      oiUsd: null,
      fundingRate8h: null,
      volumeUsd: 1_000_000,
    };
    const plan = new Map<string, VenueHistoryRequest>([
      ['binance', { limit: 100, oiOnly: true, gaps: [gapBar] }],
    ]);
    const res503 = await clients.fetchTokenPerpHistory('btc', 'BTC', '4h', 100, undefined, plan);
    const bn503 = res503.find(r => r.exchange === 'binance')!;
    assert.equal(bn503.ok, false);
    assert.equal(bn503.notListed, false);
    assert.match(bn503.error ?? '', /HTTP 503/);
    assert.notEqual(bn503.error, '无 Binance 合约数据');

    // 3) bnOnlyOi 触发 HTTP-date 429 (+125s) 时按注入 now() 精确推进冷却且透传 HTTP 429
    bnOiStatus = 429;
    const res429 = await clients.fetchTokenPerpHistory('btc', 'BTC', '4h', 100, undefined, plan);
    const bn429 = res429.find(r => r.exchange === 'binance')!;
    assert.match(bn429.error ?? '', /HTTP 429/);
    assert.equal(clients.getCooldownSnapshot()['venue:binance'], fakeNow + 125_000);
  } finally {
    await clients.close();
  }
});
