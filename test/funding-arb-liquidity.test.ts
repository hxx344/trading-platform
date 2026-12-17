// 跨所资金费监控两腿流动性（docs/funding-arb.md《读数时效、告警可靠性与流动性》）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArbLiquidity, LIQUIDITY_MAX_LEGS, type LiquidityReader } from '../src/funding-arb/liquidity.ts';
import type { FundingArbVenueId, FundingArbVenueLeg } from '../src/funding-arb/types.ts';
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
  const calls: { base: string; longKey: string; shortKey: string }[][] = [];
  const reader: LiquidityReader = {
    running: () => true,
    async marketMetrics(input) {
      const { pairs } = input as { pairs: { base: string; longKey: string; shortKey: string }[] };
      calls.push(pairs);
      if (pairs.some(p => p.base === 'BAD')) throw new Error('rejected');
      const legs: PerpetualMarketMetricsReport['legs'] = {};
      for (const p of pairs) for (const key of [p.longKey, p.shortKey]) {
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
  // 被拒的一组正好占满一个小组，后面的 CAP 不受影响。
  const legs = [...Array.from({ length: 12 }, (_, i) => leg('BAD', (['binance', 'bybit'] as const)[i % 2]!, { contractSymbol: `BAD${i}USDT` })), ...cap,
    leg('VAR', 'variational', { volume24hUsd: 9, openInterestUsd: 8 }), leg('X', 'gate', { historyIdentity: null }), leg('X', 'kraken')];
  await liquidity.request(legs);
  assert.deepEqual(calls.map(c => c.length), [6, 2]);
  assert.equal(calls.flat().some(p => p.base === 'X' || p.base === 'VAR'), false, '身份未核实与 Variational 不登记');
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
  calls.length = 0;
  await liquidity.request(many);
  assert.ok(calls.flat().length * 2 <= LIQUIDITY_MAX_LEGS);
});

test('指标服务未运行或缺少读取口时不请求', () => {
  const stop = new AbortController();
  const legs = [leg('CAP', 'binance'), leg('CAP', 'bybit')];
  assert.equal(createArbLiquidity(() => ({ running: () => false, marketMetrics: async () => { throw new Error('x'); } }), () => T0, stop.signal).request(legs), null);
  assert.equal(createArbLiquidity(() => ({ running: () => true }), () => T0, stop.signal).request(legs), null);
  stop.abort();
  assert.equal(createArbLiquidity(() => ({ running: () => true, marketMetrics: async () => { throw new Error('x'); } }), () => T0, stop.signal).request(legs), null);
});
