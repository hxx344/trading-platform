// docs/oil.md 14.1: the four-leg spread at the previewed books and the four legs' combined funding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fourLegFunding, fourLegSpread, type FundingRead } from '../web/src/dual-leg/four-leg-metrics.ts';

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const leg = (venue: string, symbol: string, orderSide: string, bid: string, ask: string) => ({ venue, symbol, orderSide, quote: { bid, ask } });

test('four-leg spread: sold bids minus bought asks, with each venue\'s BZ − CL', () => {
  // Binance buys the spread (buy BZ at the ask, sell CL at the bid), Bybit sells it (sell BZ at the bid, buy CL at the ask).
  const spread = fourLegSpread([
    [leg('binance', 'BZUSDT', 'buy', '70.00', '70.02'), leg('binance', 'CLUSDT', 'sell', '66.50', '66.52')],
    [leg('bybit', 'CLUSDT', 'buy', '66.10', '66.12'), leg('bybit', 'BZUSDT', 'sell', '70.40', '70.42')],
  ]);
  assert.ok(spread);
  close(spread.venues[0]!.value, 70.02 - 66.50);
  assert.equal(spread.venues[0]!.buysSpread, true);
  close(spread.venues[1]!.value, 70.40 - 66.12);
  assert.equal(spread.venues[1]!.buysSpread, false);
  close(spread.total, (70.40 - 66.12) - (70.02 - 66.50));
});

test('four-leg spread: missing leg or unusable quote gives none', () => {
  assert.equal(fourLegSpread([[leg('binance', 'BZUSDT', 'buy', '70', '70.1')], [leg('bybit', 'CLUSDT', 'buy', '66', '66.1'), leg('bybit', 'BZUSDT', 'sell', '70', '70.1')]]), null);
  assert.equal(fourLegSpread([[leg('binance', 'BZUSDT', 'buy', '70', '0'), leg('binance', 'CLUSDT', 'sell', '66', '66.1')]]), null);
});

const now = Date.parse('2026-12-11T08:00:00Z');
const quote = (exchange: string, bz: [number, number | null, number], cl: [number, number | null, number]) => {
  const side = (symbol: string, [price, rate, hours]: [number, number | null, number]) => ({ symbol, price, fundingPrice: price, fundingRate: rate, fundingIntervalHours: hours, nextFundingAt: new Date(now + 3_600_000).toISOString() });
  return {
    exchange, monitorId: 'oil', currency: 'USDT', priceBasis: 'mark', fundingPriceBasis: 'mark', status: 'live',
    fetchedAt: new Date(now - 1_000).toISOString(), fundingFetchedAt: new Date(now - 1_000).toISOString(), fundingError: '',
    left: side('BZUSDT', bz), right: side('CLUSDT', cl),
  } as unknown as FundingRead['quote'];
};
const legs = [
  { venue: 'binance', symbol: 'BZUSDT', side: 'long' }, { venue: 'binance', symbol: 'CLUSDT', side: 'short' },
  { venue: 'variational', symbol: 'CLUSDT', side: 'long' }, { venue: 'variational', symbol: 'BZUSDT', side: 'short' },
];
const name = (venue: string) => venue;

test('four-leg funding: sums per-barrel hourly flows and annualizes over the four funding prices', () => {
  const reads: Record<string, FundingRead> = {
    binance: { quote: quote('binance', [70, 0.0001, 8], [66, 0.0002, 4]), error: '' },
    variational: { quote: quote('variational', [70.4, -0.0003, 1], [66.1, 0.00005, 1]), error: '' },
  };
  const result = fourLegFunding(legs, venue => reads[venue]!, name, now);
  assert.ok(result.ok);
  const hourly = -70 * 0.0001 / 8 + 66 * 0.0002 / 4 - 66.1 * 0.00005 / 1 + 70.4 * -0.0003 / 1;
  close(result.hourlyPerBarrel, hourly);
  close(result.annualized, hourly / (70 + 66 + 70.4 + 66.1) * 8760);
  assert.equal(result.legs.length, 4);
});

test('four-leg funding: a missing rate, a failed read or a stale quote is unavailable with the reason', () => {
  const missing = fourLegFunding(legs, venue => ({ quote: quote(venue, [70, 0.0001, 8], [66, null, 8]), error: '' }), name, now);
  assert.deepEqual(missing, { ok: false, reason: 'binance CL 资金费率暂不可用' });
  const failed = fourLegFunding(legs, () => ({ quote: null, error: '读取失败（行情监控未开启或暂不可用）' }), name, now);
  assert.deepEqual(failed, { ok: false, reason: '读取失败（行情监控未开启或暂不可用）' });
  const cached = (venue: string) => quote(venue, [70, 0.0001, 8], [66, 0.0001, 8]);
  const refreshFailed = fourLegFunding(legs, venue => ({ quote: cached(venue), error: venue === 'binance' ? '刷新失败' : '' }), name, now);
  assert.deepEqual(refreshFailed, { ok: false, reason: '刷新失败' });
  assert.equal(fourLegFunding(legs, venue => ({ quote: cached(venue), error: '' }), name, now).ok, true);
  const stale = fourLegFunding(legs, venue => ({ quote: quote(venue, [70, 0.0001, 8], [66, 0.0001, 8]), error: '' }), name, now + 120_000);
  assert.equal(stale.ok, false);
});
