import assert from 'node:assert/strict';
import test from 'node:test';
import { priceContract, tradeCloses, verifyPriceMarket, type PriceMarket, type PriceRequest } from '../src/crossex/price-history-source.ts';
import type { Venue } from '../src/crossex/types.ts';

const minute = 60_000, hour = 60 * minute, to = Date.UTC(2026, 11, 30, 1), listing = to - 60 * 24 * hour;
function contract(venue: Venue, base = 'BTC', quote = 'USDT') {
  return priceContract({ venue, side: 'LONG', symbol: [venue, 'FUTURE', base, quote].join('_') });
}

test('历史成交仅接受同场所原生线性合约，拒绝分市场、别名、倍率和计价替代', () => {
  assert.equal(contract('BINANCE', '1000PEPE')?.native, '1000PEPEUSDT');
  assert.equal(contract('OKX', 'PEPE')?.native, 'PEPE-USDT-SWAP');
  assert.equal(contract('BYBIT', 'BTC', 'USDC')?.native, 'BTCPERP');
  assert.equal(contract('OKX', 'BTC', 'USDC'), null);
  assert.equal(contract('GATE', 'BTC', 'USDC'), null);
  assert.equal(contract('HYPERLIQUID', 'xyz:BTC', 'USDC'), null);
  assert.equal(contract('BINANCE', '1000FAKE'), null);
  assert.equal(contract('GATE', 'LUNA'), null);
  assert.equal(contract('GATE', 'EDGE'), null);
  assert.equal(contract('ASTER', 'AI'), null);
  assert.equal(contract('GATE', 'BTC?index=1'), null);
  assert.equal(priceContract({ venue: 'GATE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'LONG' }), null);
});

test('Bybit USDC 与 Aster 的目录、周期、合约和成交价按原生协议核对', async () => {
  const bybit = contract('BYBIT', 'BTC', 'USDC')!;
  const item = { symbol: 'BTCPERP', status: 'Trading', contractType: 'LinearPerpetual', baseCoin: 'BTC',
    quoteCoin: 'USDC', settleCoin: 'USDC', launchTime: String(listing) };
  const response = (result: object) => ({ retCode: 0, result: { category: 'linear', ...result } });
  const market = await verifyPriceMarket(bybit, async () => response({ list: [item] }), to);
  assert.equal(market.listedAt, listing);
  for (const invalid of [{ quoteCoin: 'USDT' }, { settleCoin: 'USDT' }, { launchTime: 0 }, { launchTime: to + 1 }]) {
    await assert.rejects(verifyPriceMarket(bybit, async () => response({ list: [{ ...item, ...invalid }] }), to));
  }
  const read = (symbol: string) => tradeCloses(market, async request => {
    const url = new URL(request);
    assert.equal(url.pathname, '/v5/market/kline');
    assert.equal(url.searchParams.get('symbol'), 'BTCPERP');
    assert.equal(url.searchParams.get('interval'), '5');
    return response({ symbol, list: [[String(to - 5 * minute), '', '', '', '11.1', '1', '11.1']] });
  }, 5 * minute, to - 5 * minute, to);
  assert.deepEqual(await read('BTCPERP'), new Map([[to, 11.1]]));
  await assert.rejects(read('BTCUSDT'));
  const aster = await verifyPriceMarket(contract('ASTER')!, async request => {
    assert.equal(request, 'https://fapi.asterdex.com/fapi/v3/exchangeInfo');
    return { symbols: [{ symbol: 'BTCUSDT', pair: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL',
      baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', onboardDate: listing }] };
  }, to);
  const bars = await tradeCloses(aster, async request => {
    const url = new URL(request);
    assert.equal(url.pathname, '/fapi/v3/klines');
    assert.equal(url.searchParams.get('interval'), '15m');
    return [[to - 15 * minute, 0, 0, 0, '1.5e-5', '1', to - 1]];
  }, 15 * minute, to - 15 * minute, to);
  assert.deepEqual(bars, new Map([[to, 0.000015]]));
});

test('OKX 30 天分三页，拒绝未确认、零量、越界及同一时刻冲突的成交价', async () => {
  const market = await verifyPriceMarket(contract('OKX', 'PEPE')!, async () => ({ code: '0', data: [{
    instId: 'PEPE-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear', ctValCcy: 'PEPE', settleCcy: 'USDT',
    ctMult: '1', listTime: String(listing),
  }] }), to);
  const candle = (time: number, price = '0.00001021', volume = '1', status = '1') => [
    String(time - hour), '', '', '', price, volume, '', '', status,
  ];
  let cursor = to - 720 * hour;
  const pages: number[] = [];
  const result = await tradeCloses(market, async request => {
    const url = new URL(request);
    assert.equal(url.pathname, '/api/v5/market/history-candles');
    const params = url.searchParams, size = Number(params.get('limit'));
    assert.equal(params.get('instId'), 'PEPE-USDT-SWAP');
    assert.equal(params.get('bar'), '1H');
    assert.equal(Number(params.get('before')), cursor - 1);
    const start = cursor;
    pages.push(size);
    cursor += size * hour;
    assert.equal(Number(params.get('after')), cursor);
    return { code: '0', data: [candle(cursor + hour), candle(cursor), candle(cursor), candle(cursor - hour, '1', '1', '0'),
      candle(cursor - 2 * hour, '1', '0'), candle(start)] };
  }, hour, cursor, to);
  assert.deepEqual(pages, [300, 300, 120]);
  assert.deepEqual([...result.keys()], [to - 420 * hour, to - 120 * hour, to]);
  assert.equal(result.get(to), 0.00001021);
  for (const invalid of [candle(to, '0'), candle(to, '1.1'), candle(to, '1', '1', 'yes'), candle(to - 1)]) {
    await assert.rejects(tradeCloses(market, async () => ({ code: '0', data: [candle(to), invalid] }), hour, to - hour, to));
  }
});

test('Hyperliquid 核验 CrossEx 主盘、唯一在售资产、UTC 收盘、返回合约与粒度', async () => {
  const info = contract('HYPERLIQUID', 'PUMP', 'USDC')!;
  const rule = { symbol: info.symbol, exchange_type: 'HYPERLIQUID', business_type: 'FUTURE', state: 'live',
    delist_time: '0', tag: '', contract_size: null, lot_size: '1' };
  const asset = { name: 'PUMP', szDecimals: 0 };
  const meta = (rules: object[], universe: object[]) => verifyPriceMarket(info, async (request, body) => {
    if (!body) {
      assert.equal(request, 'https://api.gateio.ws/api/v4/crossex/rule/symbols?symbols=' + info.symbol);
      return rules;
    }
    assert.equal(request, 'https://api.hyperliquid.xyz/info');
    assert.deepEqual(body, { type: 'meta' });
    return { universe };
  }, to);
  const market = await meta([rule], [{ name: 'BTC' }, asset]);
  assert.equal(market.marketId, 1);
  await assert.rejects(meta([{ ...rule, tag: 'xyz' }], [asset]));
  await assert.rejects(meta([rule, rule], [asset]));
  await assert.rejects(meta([rule], [asset, { ...asset, isDelisted: true }]));
  await assert.rejects(meta([rule], [{ ...asset, isDelisted: true }]));
  const candle = { t: to - minute, T: to - 1, s: 'PUMP', i: '1m', c: '0.0001', v: '1' };
  const bars = (change: object) => tradeCloses(market, async (request, body) => {
    assert.equal(request, 'https://api.hyperliquid.xyz/info');
    assert.deepEqual(body, { type: 'candleSnapshot', req: { coin: 'PUMP', interval: '1m', startTime: to - minute, endTime: to - 1 } });
    return [{ ...candle, ...change }];
  }, minute, to - minute, to);
  assert.deepEqual(await bars({}), new Map([[to, 0.0001]]));
  for (const change of [{ s: 'xyz:PUMP' }, { T: to }, { i: '5m' }]) await assert.rejects(bars(change));
});

test('Lighter 限主网活动永续和唯一市场编号，按实际条数请求且不合并标记价', async () => {
  const info = contract('LIGHTER', 'BTC', 'USDC')!;
  const item = { symbol: 'BTC', market_type: 'perp', status: 'active', market_id: 1, market_deployer: 'lighter',
    is_frozen: false, quote_asset_id: 0, multiplier: '1.000000000000000000', quote_multiplier: '1', created_at: String(listing) };
  const check = (rows: object[]) => verifyPriceMarket(info, async () => ({ code: 200, order_book_details: rows }), to);
  const market = await check([item]);
  await assert.rejects(check([{ ...item, market_deployer: 'other' }]));
  await assert.rejects(check([{ ...item, quote_multiplier: '100' }]));
  await assert.rejects(check([{ ...item, created_at: undefined }]));
  await assert.rejects(check([item, { ...item, symbol: 'ETH' }]));
  const pages: number[] = [];
  const result = await tradeCloses(market, async request => {
    const url = new URL(request), params = url.searchParams;
    assert.equal(url.pathname, '/api/v1/candles');
    assert.equal(params.get('merge_mark_price'), 'false');
    assert.equal(params.get('set_timestamp_to_end'), 'false');
    assert.equal(params.get('market_id'), '1');
    const end = Number(params.get('end_timestamp')), count = Number(params.get('count_back'));
    assert.equal(Number(params.get('start_timestamp')), end - count * hour);
    pages.push(count);
    return { code: 200, r: '1h', c: [{ t: end - hour, c: 10, v: 1 }, { t: end - 2 * hour, c: 9 }] };
  }, hour, to - 720 * hour, to);
  assert.deepEqual(pages, [500, 220]);
  assert.deepEqual(result, new Map([[to - 220 * hour, 10], [to, 10]]));
  await assert.rejects(tradeCloses(market, async () => ({ code: 200, r: '1m', market_id: 2, c: [] }), minute, to - minute, to));
});

test('Kraken Multi-M 与 Deribit USDC 只读合约取原生交易蜡烛，不取指数和零量复制价', async () => {
  const kraken = await verifyPriceMarket(contract('KRAKEN', 'BTC', 'USD')!, async () => ({ result: 'success', instruments: [{
    symbol: 'PF_XBTUSD', type: 'flexible_futures', tradeable: true, isExpired: false, suspended: false, base: 'BTC',
    quote: 'USD', pair: 'BTC:USD', contractSize: '1', openingDate: new Date(listing).toISOString(),
  }] }), to);
  const deribit = await verifyPriceMarket(contract('DERIBIT', 'BTC', 'USDC')!, async () => ({ jsonrpc: '2.0', result: {
    instrument_name: 'BTC_USDC-PERPETUAL', base_currency: 'BTC', quote_currency: 'USDC', settlement_currency: 'USDC',
    kind: 'future', instrument_type: 'linear', settlement_period: 'perpetual', state: 'open', is_active: true,
    creation_timestamp: listing, instrument_id: 42,
  } }), to);
  const read = (m: PriceMarket, request: PriceRequest) => tradeCloses(m, request, minute, to - 2 * minute, to);
  assert.deepEqual(await read(kraken, async input => {
    const url = new URL(input);
    assert.equal(url.pathname, '/api/charts/v1/trade/PF_XBTUSD/1m');
    assert.equal(Number(url.searchParams.get('to')), to / 1000 - 1);
    return { candles: [{ time: to - minute, volume: '1', close: '70' }], more_candles: false };
  }), new Map([[to, 70]]));
  assert.deepEqual(await read(deribit, async input => {
    const url = new URL(input);
    assert.equal(url.pathname, '/api/v2/public/get_tradingview_chart_data');
    assert.equal(url.searchParams.get('instrument_name'), 'BTC_USDC-PERPETUAL');
    return { jsonrpc: '2.0', result: { status: 'ok', ticks: [to - 2 * minute, to - minute], volume: [0, 1], close: [20, 21] } };
  }), new Map([[to, 21]]));
  await assert.rejects(read(deribit, async () => ({ jsonrpc: '2.0', result: {
    status: 'ok', ticks: [to - minute], volume: [], close: [21],
  } })));
});
