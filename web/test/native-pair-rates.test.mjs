import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentRateStatus, nativeHistoryPair, nativeHistoryRequests, realizedRates } from '../src/native-spread/native-pair-rates.ts';
import { startPerpetualScannerDataFeed } from '../src/monitor-perpetual/perpetual-scanner-data-feed.ts';
import { setImmediate as settle } from 'node:timers/promises';
import { formatFundingRate } from '../src/native-spread/native-spread-form.ts';
import { fundingWindowTotal } from '../../src/vendor/perpetual-funding-history.ts';

const now = 1_800_000_000_000;
test('配对历史按持仓合约和资产取键，股票与同名加密分开，非 1:1 和无公开结算历史不猜测', () => {
  const pair = { symbol: 'BTCUSDT', base: 'BTC', assetClass: 'crypto', tradableNative: true, longVenue: 'okx', shortVenue: 'binance',
    long: { venue: 'okx', venueSymbol: 'BTC-USDT-SWAP', quoteCurrency: 'USDT' }, short: { venue: 'binance', venueSymbol: 'BTCUSDT', quoteCurrency: 'USDT' } };
  assert.deepEqual(nativeHistoryPair(pair), { base: 'BTC', longKey: 'okx:BTC-USDT-SWAP', shortKey: 'binance:BTCUSDT' });
  assert.equal(nativeHistoryPair({ ...pair, tradableNative: false }), null);
  assert.equal(nativeHistoryPair({ ...pair, long: { ...pair.long, venueSymbol: 'BTC-USDC-SWAP' } }), null);
  assert.equal(nativeHistoryPair({ ...pair, longVenue: 'variational', long: { venue: 'variational', venueSymbol: 'BTC', quoteCurrency: 'USDC' } }), null);
  const equity = { ...pair, symbol: 'NVDAUSDT', base: 'NVDA', assetClass: 'equity', longVenue: 'hyperliquid',
    long: { venue: 'hyperliquid', venueSymbol: 'io:NVDA', quoteCurrency: 'USDC' }, short: { ...pair.short, venueSymbol: 'NVDAUSDT' } };
  assert.deepEqual(nativeHistoryPair(equity), { base: 'EQUITY:NVDA', longKey: 'entropy:io:NVDA', shortKey: 'binance:NVDAUSDT' });
});

test('共腿历史注册按合约排序，上市时间归属正确，一次读齐且按持仓方向展示', async t => {
  const leg = venue => ({ venue, venueSymbol: venue === 'okx' ? 'BTC-USDT-SWAP' : 'BTCUSDT', quoteCurrency: 'USDT' });
  const pairs = ['binance', 'okx'].map(longVenue => ({ symbol: 'BTCUSDT', base: 'BTC', assetClass: 'crypto', tradableNative: true,
    longVenue, shortVenue: 'bybit', long: leg(longVenue), short: leg('bybit') }));
  const listed = [1000, 900, 800].map(h => now - h * 3_600_000);
  let calls = 0, result;
  const feed = startPerpetualScannerDataFeed({
    now: () => now, onData: report => { result = report; }, onLoading() {}, onError() {},
    load: async () => {
      if (++calls > 1) throw Error('重复读取');
      const row = i => ({ 24: { hours: 24, status: 'ready', reason: '', asOf: now, longListedAt: listed[i], shortListedAt: listed[i + 1],
        longCount: 3, shortCount: 3, longPercent: 0.1, shortPercent: 0.3, netPercent: 0.2 } });
      return { schemaVersion: 1, generatedAt: now, metrics: {}, history: {
        '["BTC","binance:BTCUSDT","bybit:BTCUSDT"]': row(0),
        '["BTC","bybit:BTCUSDT","okx:BTC-USDT-SWAP"]': row(1),
      } };
    },
  });
  t.after(() => feed.stop());
  const requests = nativeHistoryRequests([...pairs, pairs[0]]);
  assert.equal(requests.length, 2);
  feed.setSelection(requests, { metrics: false, historyHours: [24] }, true);
  feed.setActive(true);
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(pairs.map(p => realizedRates(nativeHistoryPair(p), result, '24', now, '').net), [0.002, -0.002]);
});

test('共同截止与异周期结算，按多空恢复方向，年化不重复乘百分比，零与缺口分开', () => {
  const hour = 3_600_000;
  const leg = (step, rate, tail) => ({ status: 'ready', coverage: { from: now - 48 * hour, to: now + tail * hour },
    records: Array.from({ length: (48 + tail) / step + 1 }, (_, i) => ({ time: now + (i * step - 48) * hour, rate })) });
  const binance = leg(8, 0.0002, 0), bybit = leg(4, 0.00005, 4);
  const request = { base: 'BTC', longKey: 'bybit:BTCUSDT', shortKey: 'binance:BTCUSDT' };
  const total = fundingWindowTotal(binance, bybit, 24, now);
  function result(changes = {}, at = now, window = '24') {
    const report = { history: { '["BTC","binance:BTCUSDT","bybit:BTCUSDT"]': { [window]: { ...total, hours: Number(window), ...changes } } } };
    return realizedRates(request, report, window, at, '');
  }
  assert.equal(result().asOf, now);
  assert.equal(formatFundingRate(result().net), '+0.0300%');
  assert.equal(formatFundingRate(result().annualized, 2), '+10.95%');
  assert.equal(formatFundingRate(result({ netPercent: 0.7 }, now, '168').annualized, 2), '-36.50%');
  assert.equal(formatFundingRate(result({ netPercent: -3 }, now, '720').annualized, 2), '+36.50%');
  assert.equal(result({ netPercent: 0 }).net, 0);
  assert.equal(result({}, now + hour).annualized, null);
  bybit.records.splice(-4, 1);
  const missing = fundingWindowTotal(binance, bybit, 24, now);
  assert.equal(missing.status, 'partial');
  assert.equal(result(missing).net, null);
  assert.equal(result({ status: 'error' }).annualized, null);
  const current = { long: { validUntil: now + hour }, short: { nextAt: now + 1 }, netAnnualized: 0, net8h: 0 };
  assert.equal(currentRateStatus(current, now, now, false), '');
  assert.match(currentRateStatus(current, now, now + 1, false), /过期/);
  assert.match(currentRateStatus(current, now, now, true), /失败/);
});
