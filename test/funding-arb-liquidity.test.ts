// 跨所资金费监控两腿流动性（docs/funding-arb.md《读数时效、告警可靠性与流动性》）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import { createArbLiquidity, LIQUIDITY_MAX_LEGS, type LiquidityReader } from '../src/funding-arb/liquidity.ts';
import type { FundingArbVenueId, FundingArbVenueLeg } from '../src/funding-arb/types.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import { createPerpetualMarketMetricsService } from '../src/vendor/perpetual-market-metrics-service.mjs';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetric, type PerpetualMarketMetricsReport } from '../src/vendor/perpetual-market-metrics.ts';

const T0 = 1_760_000_000_000;

function leg(symbol: string, venue: FundingArbVenueId, overrides: Partial<FundingArbVenueLeg> = {}): FundingArbVenueLeg {
  return {
    assetKey: `crypto:${symbol}`, symbol, category: 'crypto', venue, contractSymbol: `${symbol}USDT`, quoteCurrency: 'USDT',
    monitorBase: symbol, annualized: 0.1, rate: 0.0001, intervalHours: 8, nextFundingAt: T0 + 3_600_000, fundingAt: T0,
    bid: 1, ask: 1.0002, mark: 1.0001, bidAskAt: T0, spreadBps: 2, spread1kBps: null, spread100kBps: null, varQuotes: null,
    takerFeeBps: 5, marketStatus: 'open', volume24hUsd: null, openInterestUsd: null, scaled: false, ...overrides,
  };
}

const metric = (value: number | null, observedAt: number, currency = 'USDT'): PerpetualMarketMetric =>
  ({ value, currency, observedAt, source: 'fixture', error: '' });

test('只登记少量合约、分小组读取，一组失败不牵连别组；读数按观测时刻过期，合约换代后留空', async () => {
  let clock = T0;
  const pairCalls: { base: string; longKey: string; shortKey: string }[][] = [];
  const legCalls: { base: string; key: string }[][] = [];
  const reader: LiquidityReader = {
    running: () => true,
    async marketMetrics(input) {
      const req = input as {
        pairs?: { base: string; longKey: string; shortKey: string }[];
        legs?: { base: string; key: string }[];
      };
      const keys: string[] = [];
      if (req.pairs) {
        pairCalls.push(req.pairs);
        if (req.pairs.some(p => p.base === 'BAD')) throw new Error('rejected');
        for (const p of req.pairs) keys.push(p.longKey, p.shortKey);
      } else if (req.legs) {
        legCalls.push(req.legs);
        if (req.legs.some(l => l.base === 'BAD')) throw new Error('rejected');
        for (const l of req.legs) keys.push(l.key);
      }
      const legs: PerpetualMarketMetricsReport['legs'] = {};
      for (const key of keys) {
        const [exchange, symbol] = key.split(':') as [string, string];
        legs[key] = {
          key, exchange, symbol, identity: key, status: 'ready', fetchedAt: clock,
          volume24h: exchange === 'okx' ? metric(1000, clock, 'BTC') : metric(2_000_000, clock - 60_000),
          openInterest: metric(500_000, clock),
        } as PerpetualMarketMetricsReport['legs'][string];
      }
      return { schemaVersion: 1, generatedAt: clock, legs };
    },
  };
  const liquidity = createArbLiquidity(() => reader, () => clock, new AbortController().signal);
  const cap = [leg('CAP', 'binance'), leg('CAP', 'bybit'), leg('CAP', 'okx')];
  // 被拒的一组正好占满一个小组，后面的 CAP 不受影响；gate 缺身份、VAR 为 Variational 均不得登记。
  const legs = [...Array.from({ length: 12 }, (_, i) => leg('BAD', (['binance', 'bybit'] as const)[i % 2]!, { contractSymbol: `BAD${i}USDT` })), ...cap,
    leg('VAR', 'variational', { volume24hUsd: 9, openInterestUsd: 8 }), leg('X', 'gate', { historyIdentity: null }), leg('X', 'kraken')];
  await liquidity.request(legs);
  assert.deepEqual(pairCalls.map(c => c.length), [6, 2]);
  assert.deepEqual(legCalls, [[{ base: 'X', key: 'kraken:XUSDT' }]]);
  const allKeys = [...pairCalls.flat().flatMap(p => [p.longKey, p.shortKey]), ...legCalls.flat().map(l => l.key)];
  assert.equal(allKeys.some(k => k.startsWith('gate:') || k.startsWith('variational:')), false, '身份未核实与 Variational 不登记');
  assert.equal(liquidity.request(legs), null, '10 秒内不重复请求');

  const pair = liquidity.pair(cap[0]!, cap[1]!, 1000);
  assert.equal(pair.longVolume24hUsd, 2_000_000);
  assert.equal(pair.shortOpenInterestUsd, 500_000);
  assert.equal(pair.notionalPctOfVolume, 0.05);
  assert.equal(liquidity.leg(cap[2]!).volume24hUsd, null, '按币计价不换算');
  assert.equal(liquidity.leg(cap[2]!).openInterestUsd, 500_000);
  assert.deepEqual(liquidity.leg(legs.find(l => l.venue === 'variational')!), { volume24hUsd: 9, openInterestUsd: 8 });
  assert.equal(liquidity.leg(leg('BAD', 'binance', { contractSymbol: 'BAD0USDT' })).volume24hUsd, null, '被拒的组留空');

  // 成交量 60 秒前观测，先于持仓量过期。
  clock += PERPETUAL_MARKET_METRICS_STALE_MS - 30_000;
  assert.equal(liquidity.leg(cap[0]!).volume24hUsd, null);
  assert.equal(liquidity.leg(cap[0]!).openInterestUsd, 500_000);
  assert.equal(liquidity.leg({ ...cap[0]!, listedAt: T0 }).openInterestUsd, null, '合约换代后不沿用');

  const many = Array.from({ length: LIQUIDITY_MAX_LEGS + 40 }, (_, i) => leg(`M${i >> 1}`, i % 2 ? 'bybit' : 'binance'));
  pairCalls.length = 0;
  legCalls.length = 0;
  await liquidity.request(many);
  assert.ok(pairCalls.flat().length * 2 + legCalls.flat().length <= LIQUIDITY_MAX_LEGS);
});

test('指标服务未运行或缺少读取口时不请求', () => {
  const stop = new AbortController();
  const legs = [leg('CAP', 'binance'), leg('CAP', 'bybit')];
  assert.equal(createArbLiquidity(() => ({ running: () => false, marketMetrics: async () => { throw new Error('x'); } }), () => T0, stop.signal).request(legs), null);
  assert.equal(createArbLiquidity(() => ({ running: () => true }), () => T0, stop.signal).request(legs), null);
  stop.abort();
  assert.equal(createArbLiquidity(() => ({ running: () => true, marketMetrics: async () => { throw new Error('x'); } }), () => T0, stop.signal).request(legs), null);
});

test('#238 只有 Variational + 单一非 Var 对手腿时，冷缓存经真实指标服务读出非 Var 量/OI 并算出较小腿占比', async t => {
  let clock = T0;
  const bnQuote = {
    id: 'binance:SOLO_USDT', exchange: 'binance', symbol: 'SOLO_USDT', base: 'SOLO', quoteCurrency: 'USDT',
    comparable: true, multiplier: 1, bid: 1.0, ask: 1.0002, mark: 1.0001, last: 1.0001,
    fundingRate: 0.0005, fundingIntervalHours: 8, nextFundingAt: T0 + 3_600_000,
    sourceTime: T0, receivedAt: T0, transport: 'ws' as const,
  };
  let readerCalls = 0;
  let volumeCurrency = 'USDT';
  let observedOffset = 0;
  const service = createPerpetualMarketMetricsService({
    clock: () => clock,
    getSnapshot: () => ({ quotes: [bnQuote] }),
    getMarket: (exchange, symbol) => exchange === 'binance' && symbol === 'SOLO_USDT' ? { ...bnQuote } : null,
    hostSpacingMs: 0,
    intervalMs: 60_000,
    reader: async () => {
      readerCalls++;
      return {
        volume24h: metric(200_000, clock + observedOffset, volumeCurrency),
        openInterest: metric(80_000, clock + observedOffset, 'USDT'),
      };
    },
  });
  service.start();
  t.after(() => service.stop());

  const stop = new AbortController();
  const liquidity = createArbLiquidity(
    () => ({ running: () => true, marketMetrics: async input => service.read(input) }),
    () => clock,
    stop.signal,
  );
  const varLeg = leg('SOLO', 'variational', {
    monitorBase: null, quoteCurrency: 'USDC', contractSymbol: 'SOLO', volume24hUsd: 500_000, openInterestUsd: 150_000,
  });
  const bnLeg = leg('SOLO', 'binance', { contractSymbol: 'SOLO_USDT', monitorBase: 'SOLO' });

  // 1) 冷缓存首次请求登记唯一对手腿 binance:SOLO_USDT（无需第三腿或其他标的预热）
  assert.equal(service.metrics().cached, 0);
  await liquidity.request([varLeg, bnLeg]);
  assert.equal(service.metrics().cached, 1, '唯一对手腿已登记到共享指标服务');
  await service.collect();
  assert.equal(readerCalls, 1);

  // 2) 10 秒后复轮读出结果：非 Var 用指标读数，Var 用目录值，pair 正确算出较小腿占比（1000 / 200000 = 0.5%）
  clock += 10_000;
  await liquidity.request([varLeg, bnLeg]);
  assert.deepEqual(liquidity.leg(bnLeg), { volume24hUsd: 200_000, openInterestUsd: 80_000 });
  assert.deepEqual(liquidity.leg(varLeg), { volume24hUsd: 500_000, openInterestUsd: 150_000 });
  assert.deepEqual(liquidity.pair(varLeg, bnLeg, 1000), {
    longVolume24hUsd: 500_000,
    shortVolume24hUsd: 200_000,
    longOpenInterestUsd: 150_000,
    shortOpenInterestUsd: 80_000,
    notionalPctOfVolume: 0.5,
  });

  // 3) 换代、过期、未来时间与非美元计价均留空
  assert.equal(liquidity.leg({ ...bnLeg, historyIdentity: 'relisted-v2' }).volume24hUsd, null, '同名换代留空');
  clock += PERPETUAL_MARKET_METRICS_STALE_MS + 1;
  assert.equal(liquidity.leg(bnLeg).volume24hUsd, null, '过期读数留空');
  assert.equal(liquidity.pair(varLeg, bnLeg, 1000).notionalPctOfVolume, null, '任一腿过期时占比留空');

  // 非美元计价与超前时间戳留空
  volumeCurrency = 'SOLO';
  await service.collect();
  clock += 10_000;
  await liquidity.request([varLeg, bnLeg]);
  assert.equal(liquidity.leg(bnLeg).volume24hUsd, null, '非美元计价留空');
  assert.equal(liquidity.leg(bnLeg).openInterestUsd, 80_000);
  // 时钟回拨使已缓存读数超前 >5s 时必须留空
  clock -= 20_000;
  assert.equal(liquidity.leg(bnLeg).openInterestUsd, null, '超前 >5s 读数留空');
});

test('#238 列表、自选与详情接线在仅有 Var+Binance 双所时均能读取流动性，且保持 80 腿上限、6 腿分批与中止', async t => {
  let clock = T0;
  const bnQuote = {
    id: 'binance:SOLOUSDT', exchange: 'binance', symbol: 'SOLOUSDT', base: 'SOLO', quoteCurrency: 'USDT', assetClass: 'crypto', comparable: true,
    multiplier: 1, fundingRate: 0.0005, fundingIntervalHours: 8, nextFundingAt: T0 + 3_600_000,
    fundingAt: T0 - 1_000, bid: 1.0, ask: 1.0002, mark: 1.0001, last: 1.0001, bidAskAt: T0 - 1_000, markAt: T0 - 1_000,
    sourceTime: T0 - 1_000, receivedAt: T0 - 1_000, transport: 'ws' as const,
  };
  const service = createPerpetualMarketMetricsService({
    clock: () => clock,
    getSnapshot: () => ({ quotes: [{ ...bnQuote, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000 }] }),
    getMarket: (exchange, symbol) => exchange === 'binance' && symbol === 'SOLOUSDT' ? { ...bnQuote } : null,
    hostSpacingMs: 0,
    intervalMs: 60_000,
    reader: async () => ({ volume24h: metric(250_000, clock), openInterest: metric(90_000, clock) }),
  });
  service.start();
  t.after(() => service.stop());

  const makeVar = (): VarListingDetail => ({
    listing: {
      ticker: 'SOLO', symbol: 'SOLO', name: 'Solo', category: 'crypto', contractType: 'perpetual',
      markPrice: 1.0001, volume24hUsd: 800_000, longOiUsd: 100_000, shortOiUsd: 100_000, totalOiUsd: 200_000,
      fundingAnnualized: 0.05, fundingIntervalS: 3600, spreadBaseBps: 4, spread1kBps: 5, spread100kBps: 15,
      quoteUpdatedAt: clock - 1_000, nextFundingAt: clock + 3_600_000,
    },
    marketStatus: 'open',
    fetchedAt: clock - 1_000,
    livePrice: { state: 'live', markPrice: 1.0001, indexPrice: 1.0001, at: clock - 1_000, receivedAt: clock - 1_000, driftBps: 0 },
    quotes: {
      updatedAt: clock - 1_000,
      base: { bid: '0.9999', ask: '1.0003', spreadBps: 4 },
      size1k: { bid: '0.9998', ask: '1.0003', spreadBps: 5 },
      size100k: { bid: '0.999', ask: '1.001', spreadBps: 15 },
    },
  });

  let metricsCalls = 0;
  const perp: FundingArbPerpetualReader = {
    running: () => true,
    liveQuotes: () => [{ ...bnQuote, fundingAt: clock - 1_000, bidAskAt: clock - 1_000, markAt: clock - 1_000, nextFundingAt: clock + 3_600_000 }],
    async marketMetrics(input) {
      metricsCalls++;
      return service.read(input);
    },
  };
  const feed = createFundingArbFeed({
    now: () => clock, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => perp,
    varDirectory: () => ({ fetchedAt: clock - 1_000, rows: [makeVar()] }),
    log: () => {},
  });
  t.after(() => feed.close());
  await feed.sampleOnce();
  feed.saveWatchlist({ assetKey: 'crypto:SOLO', longVenue: 'variational', shortVenue: 'binance' });

  // 只读 touch=false / noFetch=true 不触发登记
  feed.stateView({}, { touch: false });
  await feed.detailView('crypto:SOLO', { longVenue: 'variational', shortVenue: 'binance', touch: true, noFetch: true });
  assert.equal(metricsCalls, 0, 'noFetch/非 touch 读取不登记指标');

  // 1) 列表 touch=true 触发冷缓存单腿登记
  feed.stateView({}, { touch: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(metricsCalls, 1);
  await service.collect();

  // 2) 10 秒后列表与自选均读出非 Var 量/OI 与较小腿占比
  clock += 10_000;
  feed.stateView({}, { touch: true });
  await new Promise(resolve => setImmediate(resolve));
  const state = feed.stateView({}, { touch: false });
  assert.deepEqual(state.rows[0]!.liquidity, {
    longVolume24hUsd: 800_000,
    shortVolume24hUsd: 250_000,
    longOpenInterestUsd: 200_000,
    shortOpenInterestUsd: 90_000,
    notionalPctOfVolume: 0.4,
  });
  assert.deepEqual(state.watchlist[0]!.opportunity?.liquidity, state.rows[0]!.liquidity);

  // 3) 详情矩阵和选中组合同样读出流动性
  const detail = await feed.detailView('crypto:SOLO', { longVenue: 'variational', shortVenue: 'binance', touch: true });
  assert.equal(detail.legs.find(l => l.venue === 'binance')?.volume24hUsd, 250_000);
  assert.equal(detail.legs.find(l => l.venue === 'binance')?.openInterestUsd, 90_000);
  assert.equal(detail.legs.find(l => l.venue === 'variational')?.volume24hUsd, 800_000);
  assert.equal(detail.selectedPair?.liquidity?.notionalPctOfVolume, 0.4);

  // 4) 单腿路径保持 80 腿上限、6 腿分批和中途 abort
  const stop = new AbortController();
  const batches: number[] = [];
  const capLiq = createArbLiquidity(() => ({
    running: () => true,
    async marketMetrics(input) {
      const { legs } = input as { legs: { base: string; key: string }[] };
      batches.push(legs.length);
      if (batches.length === 2) stop.abort();
      return { schemaVersion: 1, generatedAt: clock, legs: {} };
    },
  }), () => clock, stop.signal);
  const soloMany = Array.from({ length: LIQUIDITY_MAX_LEGS + 20 }, (_, i) => leg(`S${i}`, 'binance'));
  await capLiq.request(soloMany);
  assert.deepEqual(batches, [6, 6], '每批至多 6 腿且中止后立刻停止后续批次');

  const fullStop = new AbortController();
  const fullBatches: number[] = [];
  const fullLiq = createArbLiquidity(() => ({
    running: () => true,
    async marketMetrics(input) {
      const { legs } = input as { legs: { base: string; key: string }[] };
      fullBatches.push(legs.length);
      return { schemaVersion: 1, generatedAt: clock, legs: {} };
    },
  }), () => clock, fullStop.signal);
  await fullLiq.request(soloMany);
  assert.equal(fullBatches.reduce((a, b) => a + b, 0), LIQUIDITY_MAX_LEGS, '单腿登记同样受 80 腿上限约束');
  assert.ok(fullBatches.every(n => n <= 6));
});
