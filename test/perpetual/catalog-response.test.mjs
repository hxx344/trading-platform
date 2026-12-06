import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverMarkets } from '../../src/vendor/perpetual-exchanges.mjs';
import { MAX_CATALOG_BYTES } from '../../src/vendor/perpetual-collection-policy.mjs';

test('目录的通用、Kraken 与扩展场所读取拒绝超出预算的声明长度并释放响应', async () => {
  for (const venue of ['gate', 'kraken', 'rh-lighter', 'entropy']) {
    let canceled = false;
    const fetchImpl = async () => new Response(new ReadableStream({ cancel() { canceled = true; } }), {
      headers: { 'content-length': String(MAX_CATALOG_BYTES + 1) },
    });
    await assert.rejects(discoverMarkets(venue, { fetchImpl }), { code: 'response_limit' }, venue);
    assert.equal(canceled, true, venue);
  }
});

test('目录逐块计数并在超过预算时停止读取，较小的长度头不能跳过计数', async () => {
  const chunk = new Uint8Array(64 * 1024).fill(32);
  let remaining = MAX_CATALOG_BYTES + 1;
  let canceled = false;
  const fetchImpl = async () => new Response(new ReadableStream({
    pull(controller) {
      if (remaining === 0) { controller.close(); return; }
      const size = Math.min(remaining, chunk.length);
      controller.enqueue(chunk.subarray(0, size));
      remaining -= size;
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 }), { headers: { 'content-length': '2' } });
  await assert.rejects(discoverMarkets('gate', { fetchImpl }), { code: 'response_limit' });
  assert.equal(canceled, true);
});

test('Bybit 的满页和续页都保留，超出请求页大小或异常续页游标时整份目录失败', async () => {
  const listing = { symbol: 'BTCUSDT', baseCoin: 'BTC', contractType: 'LinearPerpetual', status: 'Trading', quoteCoin: 'USDT', settleCoin: 'USDT' };
  const fullPage = Array.from({ length: 1000 }, () => listing);
  const result = (list, nextPageCursor) => Response.json({ retCode: 0, result: { list, nextPageCursor } });
  const markets = await discoverMarkets('bybit', { fetchImpl: async url => new URL(url).searchParams.has('cursor')
    ? result([{ ...listing, symbol: 'ETHUSDT', baseCoin: 'ETH' }], '')
    : result(fullPage, 'next') });
  assert.deepEqual(markets.map(market => market.symbol), ['BTCUSDT', 'ETHUSDT']);
  await assert.rejects(discoverMarkets('bybit', { fetchImpl: async () => result([...fullPage, listing], '') }), /market page exceeds/);
  await assert.rejects(discoverMarkets('bybit', { fetchImpl: async () => result([], 'x'.repeat(4097)) }), /invalid pagination cursor/);
});

test('Binance 资金费附表超限时保留有效合约，资金费周期保持未知', async () => {
  const listing = { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL' };
  const markets = await discoverMarkets('binance', { fetchImpl: async url => url.endsWith('/fundingInfo')
    ? Response.json([], { headers: { 'content-length': String(MAX_CATALOG_BYTES + 1) } })
    : Response.json({ symbols: [listing] }) });
  assert.deepEqual(markets.map(({ symbol, fundingIntervalHours }) => [symbol, fundingIntervalHours]), [['BTCUSDT', null]]);
});

test('合约目录只采信以毫秒表示、已经发生的上市时间', async () => {
  const listed = Date.UTC(2025, 0, 1), now = listed + 86_400_000;
  const binance = { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL' };
  const bybit = { symbol: 'BTCUSDT', baseCoin: 'BTC', contractType: 'LinearPerpetual', status: 'Trading', quoteCoin: 'USDT', settleCoin: 'USDT' };
  const okx = { instId: 'BTC-USDT-SWAP', instType: 'SWAP', state: 'live', ctType: 'linear', settleCcy: 'USDT' };
  for (const [input, expected] of [[String(listed), listed], [listed / 1000, undefined], [now + 1, undefined], [null, undefined]]) {
    for (const venue of ['binance', 'aster', 'bybit', 'okx']) {
      const fetchImpl = async url => {
        if (venue === 'okx') return Response.json({ data: [{ ...okx, listTime: input }] });
        if (venue === 'bybit') return Response.json({ result: { list: [{ ...bybit, launchTime: input }] } });
        return Response.json(url.endsWith('/fundingInfo') ? [] : { symbols: [{ ...binance, onboardDate: input }] });
      };
      const [market] = await discoverMarkets(venue, { fetchImpl, now });
      assert.equal(market.listedAt, expected, venue);
    }
  }
});
