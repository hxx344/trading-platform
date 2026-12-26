// Ported from project-aggregation 工作台 modules/monitor/tests/perpetual-funding-reader.test.mjs (commit c84ba27), with local archive and IPC coverage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerpetualFundingReader, fundingHistorySupported } from '../../src/vendor/perpetual-funding-reader.mjs';
import { createCexFundingHistoryReader, parseCexFundingHistory } from '../../src/vendor/perpetual-funding-cex.ts';
import { discoverKrakenMarkets, parseKrakenMessage } from '../../src/vendor/perpetual-kraken.mjs';

const HOUR = 3_600_000, NOW = Date.UTC(2026, 9, 6, 10), FROM = NOW - 4 * 24 * HOUR;
const RANGE = { from: FROM, to: NOW };
const cexIds = ['binance', 'bybit', 'okx', 'bitget', 'aster'];
const pageSizes = { binance: 1000, bybit: 200, okx: 400, bitget: 100, aster: 1000 };
const cexHosts = { binance: 'fapi.binance.com', bybit: 'api.bybit.com', okx: 'www.okx.com', bitget: 'api.bitget.com', aster: 'fapi.asterdex.com' };
const market = (exchange, overrides = {}) => ({ exchange, symbol: exchange === 'okx' ? 'BTC-USDT-SWAP' : exchange === 'gate' ? 'BTC_USDT' : exchange === 'entropy' ? 'io:SNDK' : ['lighter', 'rh-lighter', 'hyperliquid'].includes(exchange) ? 'BTC' : 'BTCUSDT', quoteCurrency: exchange === 'rh-lighter' ? 'USDG' : exchange === 'entropy' ? 'USDC' : 'USDT', marketId: exchange === 'rh-lighter' ? 101 : 1, ...overrides });
const response = data => ({ ok: true, status: 200, json: async () => data });
function cexRow(exchange, time, rate = '-0.000125', symbol = market(exchange).symbol) {
  if (exchange === 'bybit') return { symbol, fundingRateTimestamp: String(time), fundingRate: rate };
  if (exchange === 'okx') return { instId: symbol, instType: 'SWAP', fundingTime: String(time), fundingRate: '0.99', realizedRate: rate };
  return { symbol, fundingTime: time, fundingRate: rate };
}
function cexEnvelope(exchange, rows) {
  if (exchange === 'binance' || exchange === 'aster') return rows;
  if (exchange === 'bybit') return { retCode: 0, result: { category: 'linear', list: rows } };
  return { code: exchange === 'okx' ? '0' : '00000', data: rows };
}
const reader = fetchImpl => createPerpetualFundingReader({ clock: () => NOW, fetchImpl });
const makeLighter = rows => ({ code: 200, resolution: '1h', fundings: rows });
const lighterRow = (time, rate = '0.0125', direction = 'long') => ({ timestamp: time / 1000, rate, direction, value: '9999.9' });

for (const exchange of cexIds) {
  test(`${exchange}: verified contracts use the correct public host and actual decimal settlements`, async () => {
    const calls = [];
    const read = reader(async (url, init) => {
      calls.push({ url: new URL(url), init });
      return response(cexEnvelope(exchange, [cexRow(exchange, NOW - HOUR + 7), cexRow(exchange, NOW, '0')]));
    });
    assert.deepEqual(await read(market(exchange), RANGE), [{ time: NOW - HOUR + 7, rate: -0.000125 }, { time: NOW, rate: 0 }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.host, cexHosts[exchange]);
    assert.equal(calls[0].url.searchParams.get(exchange === 'okx' ? 'instId' : 'symbol'), market(exchange).symbol);
    assert.equal(calls[0].init.credentials, 'omit'); assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal instanceof AbortSignal); assert.equal(calls[0].init.signal.aborted, false);
    if (exchange === 'okx') assert.equal(calls[0].url.searchParams.get('after'), String(NOW + 1));
  });

  test(`${exchange}: walks every full page and propagates later failures instead of returning partial records`, async () => {
    const forward = exchange === 'binance' || exchange === 'aster', size = pageSizes[exchange];
    const source = Array.from({ length: size + 3 }, (_, index) => cexRow(exchange, FROM + index * 1000, index % 2 ? '0' : '0.0001'));
    const calls = [];
    const fetchPage = url => {
      const query = new URL(url).searchParams;
      const time = item => Number(item.fundingRateTimestamp ?? item.fundingTime);
      let rows = source.filter(item => !query.has('startTime') || time(item) >= Number(query.get('startTime')));
      rows = rows.filter(item => !query.has('endTime') || time(item) <= Number(query.get('endTime')));
      rows = rows.filter(item => !query.has('after') || time(item) < Number(query.get('after')));
      rows.sort((a, b) => forward ? time(a) - time(b) : time(b) - time(a));
      const offset = exchange === 'bitget' ? (Number(query.get('pageNo')) - 1) * size : 0;
      return response(cexEnvelope(exchange, rows.slice(offset, offset + size)));
    };
    const read = reader(async url => { calls.push(url); return fetchPage(url); });
    const rows = await read(market(exchange), RANGE);
    assert.equal(calls.length, 2); assert.equal(rows.length, source.length);
    assert.equal(rows[0].time, FROM); assert.equal(rows.at(-1).time, FROM + (source.length - 1) * 1000);
    let failedCalls = 0;
    const failed = reader(async url => { if (++failedCalls === 2) throw Error('upstream disconnected'); return fetchPage(url); });
    await assert.rejects(failed(market(exchange), RANGE), /disconnected/);
    assert.equal(failedCalls, 2);
  });
}

test('generic CEX reuse leaves oil entry points on their original fixed contracts', async () => {
  for (const exchange of cexIds) {
    const calls = [];
    const readOil = createCexFundingHistoryReader({ clock: () => NOW, request: async url => { calls.push(url); return []; } });
    await assert.rejects(readOil(exchange, market(exchange).symbol, RANGE), /Unsupported/);
    assert.throws(() => parseCexFundingHistory(exchange, market(exchange).symbol, cexEnvelope(exchange, []), NOW), /Unsupported/);
    assert.deepEqual(calls, []);
  }
});

test('Bitget selects the USDC product from directory metadata and rejects a mismatched product', async () => {
  let requested;
  const read = reader(async url => { requested = new URL(url); return response(cexEnvelope('bitget', [cexRow('bitget', NOW, '0.0001', 'BTCUSDC')])); });
  const target = market('bitget', { symbol: 'BTCUSDC', quoteCurrency: 'USDC', productType: 'USDC-FUTURES' });
  assert.deepEqual(await read(target, RANGE), [{ time: NOW, rate: 0.0001 }]);
  assert.equal(requested.searchParams.get('productType'), 'USDC-FUTURES');
  assert.equal(requested.searchParams.get('symbol'), 'BTCUSDC');
  await assert.rejects(read({ ...target, productType: 'USDT-FUTURES' }, RANGE), /类型不匹配/);
});

test('Binance and Aster preserve directory-verified USD1 symbols on their USD-margined endpoints', async () => {
  for (const exchange of ['binance', 'aster']) {
    let requested;
    const read = reader(async url => { requested = new URL(url); return response(cexEnvelope(exchange, [cexRow(exchange, NOW, '0.0001', 'BTCUSD1')])); });
    assert.deepEqual(await read(market(exchange, { symbol: 'BTCUSD1', quoteCurrency: 'USD1' }), RANGE), [{ time: NOW, rate: 0.0001 }]);
    assert.equal(requested.host, cexHosts[exchange]); assert.equal(requested.searchParams.get('symbol'), 'BTCUSD1');
  }
});

test('Gate includes exact end settlements through its exclusive seconds cursor, with stable backward pagination', async () => {
  const calls = [];
  const source = Array.from({ length: 130 }, (_, index) => ({ t: (NOW - index * 60_000) / 1000, r: index % 2 ? '-0.0001' : '0' }));
  const read = reader(async url => {
    const parsed = new URL(url); calls.push(parsed);
    const query = parsed.searchParams;
    return response(source.filter(row => row.t >= Number(query.get('from')) && row.t < Number(query.get('to'))).slice(0, Number(query.get('limit'))));
  });
  const rows = await read(market('gate'), { from: NOW - 129 * 60_000, to: NOW });
  assert.equal(rows.length, 130); assert.equal(rows[0].time, NOW - 129 * 60_000); assert.equal(rows.at(-1).time, NOW);
  assert.equal(calls[0].host, 'api.gateio.ws'); assert.equal(calls[0].pathname, '/api/v4/futures/usdt/funding_rate');
  assert.equal(calls[0].searchParams.get('to'), String(NOW / 1000 + 1));
  assert.equal(calls[1].searchParams.get('to'), String(source[99].t));
  assert.deepEqual(await read(market('gate'), { from: NOW, to: NOW }), [{ time: NOW, rate: 0 }]);
});

for (const exchange of ['hyperliquid', 'entropy']) {
  test(`${exchange}: preserves HIP-3 coin names and exact milliseconds across the 500-row limit`, async () => {
    const target = market(exchange, { symbol: exchange === 'entropy' ? 'io:SNDK' : 'xyz:BRENTOIL' });
    const source = Array.from({ length: 501 }, (_, index) => ({ coin: target.symbol, time: FROM + 7 + index * 1000, fundingRate: index % 2 ? '0' : '-0.0001', premium: '0.999' }));
    const calls = [];
    const read = reader(async (url, init) => {
      const body = JSON.parse(init.body); calls.push({ url, body });
      return response(source.filter(row => row.time >= body.startTime && row.time <= body.endTime).slice(0, 500));
    });
    const rows = await read(target, RANGE);
    assert.equal(rows.length, 501); assert.equal(rows[0].time, FROM + 7); assert.equal(rows[0].rate, -0.0001);
    assert.equal(calls.length, 2); assert.equal(calls[0].url, 'https://api.hyperliquid.xyz/info');
    assert.equal(calls[0].body.type, 'fundingHistory'); assert.equal(calls[0].body.coin, target.symbol);
    assert.equal(calls[1].body.startTime, source[499].time + 1);
  });
}

for (const exchange of ['lighter', 'rh-lighter']) {
  test(`${exchange}: uses its own deployment/id and settled payer-signed percentages, not USD value or forecasts`, async () => {
    const target = market(exchange), calls = [];
    const start = NOW - 3 * HOUR + 137;
    const read = reader(async url => {
      calls.push(new URL(url));
      return response(makeLighter([lighterRow(NOW - 4 * HOUR), lighterRow(NOW - 2 * HOUR, '0.0125', 'short'), lighterRow(NOW - HOUR, '0', 'short'), lighterRow(NOW, '0.02', 'long')]));
    });
    assert.deepEqual(await read(target, { from: start, to: NOW }), [{ time: NOW - 2 * HOUR, rate: -0.000125 }, { time: NOW - HOUR, rate: 0 }, { time: NOW, rate: 0.0002 }]);
    assert.equal(calls[0].host, exchange === 'lighter' ? 'mainnet.zklighter.elliot.ai' : 'api.rh.lighter.xyz');
    assert.equal(calls[0].pathname, '/api/v1/fundings');
    assert.equal(calls[0].searchParams.get('market_id'), String(target.marketId));
    assert.equal(calls[0].searchParams.get('count_back'), '0'); assert.equal(calls[0].searchParams.get('resolution'), '1h');
    assert.equal(calls[0].searchParams.get('start_timestamp'), String((NOW - 4 * HOUR) / 1000));
  });
}

test('history parsers reject bad identities, rate units, timestamps and conflicting duplicates', async () => {
  const cases = [
    [market('gate'), [{ t: NOW / 1000, r: '0x1' }]],
    [market('gate'), [{ t: NOW, r: '0' }]],
    [market('gate'), [{ t: NOW / 1000, r: '0', contract: 'ETH_USDT' }]],
    [market('gate'), [{ t: NOW / 1000, r: '0' }, { t: NOW / 1000, r: '0.1' }]],
    [market('hyperliquid'), [{ coin: 'ETH', time: NOW, fundingRate: '0' }]],
    [market('hyperliquid'), [{ coin: 'BTC', time: NOW / 1000, fundingRate: '0' }]],
    [market('hyperliquid'), [{ coin: 'BTC', time: NOW + 1, fundingRate: '0' }]],
    [market('hyperliquid'), [{ coin: 'BTC', time: NOW, fundingRate: '1.01' }]],
    [market('hyperliquid'), [{ coin: 'BTC', time: NOW, fundingRate: null }]],
    [market('hyperliquid'), [{ coin: 'BTC', time: NOW, fundingRate: '0' }, { coin: 'BTC', time: NOW, fundingRate: '0.01' }]],
    [market('lighter'), makeLighter([lighterRow(NOW, '0.01', 'buy')])],
    [market('lighter'), makeLighter([lighterRow(NOW, '0.01', ['short'])])],
    [market('lighter'), makeLighter([lighterRow(NOW, '-0.01')])],
    [market('lighter'), makeLighter([lighterRow(NOW, '0x1')])],
    [market('lighter'), makeLighter([lighterRow(NOW + HOUR)])],
    [market('lighter'), { ...makeLighter([]), market_id: 99 }],
    [market('lighter'), { ...makeLighter([]), code: '200' }],
    [market('lighter'), { ...makeLighter([]), resolution: '1d' }],
    [market('rh-lighter'), makeLighter([{ ...lighterRow(NOW), market_id: 1 }])],
  ];
  for (const [target, input] of cases) await assert.rejects(reader(async () => response(input))(target, RANGE));
  for (const exchange of cexIds) {
    await assert.rejects(reader(async () => response(cexEnvelope(exchange, [cexRow(exchange, NOW, null)])))(market(exchange), RANGE));
    await assert.rejects(reader(async () => response(cexEnvelope(exchange, [cexRow(exchange, NOW, '0', 'OTHER')])))(market(exchange), RANGE));
  }
});

test('caps, stale pages and later network failures never return truncated histories', async () => {
  const oversize = [
    [market('gate'), Array.from({ length: 101 }, () => ({ t: NOW / 1000, r: '0' }))],
    [market('hyperliquid'), Array.from({ length: 501 }, () => ({ coin: 'BTC', time: NOW, fundingRate: '0' }))],
    [market('lighter'), makeLighter(Array.from({ length: 750 }, () => lighterRow(NOW)))],
  ];
  for (const [target, input] of oversize) await assert.rejects(reader(async () => response(input))(target, RANGE));
  for (const exchange of ['gate', 'hyperliquid']) {
    const first = Array.from({ length: exchange === 'gate' ? 100 : 500 }, (_, index) => exchange === 'gate' ? { t: NOW / 1000 - index * 60, r: '0' } : { coin: 'BTC', time: FROM + index * 1000, fundingRate: '0' });
    let calls = 0;
    await assert.rejects(reader(async () => { calls++; return response(first); })(market(exchange), RANGE));
    assert.equal(calls, 2);
    calls = 0;
    await assert.rejects(reader(async () => { if (++calls === 2) throw Error('gone'); return response(first); })(market(exchange), RANGE), /gone/);
    assert.equal(calls, 2);
  }
});

test('HTTP rate limits preserve status and numeric/date Retry-After for host-wide backoff', async () => {
  for (const [status, header, expected] of [[429, '1.5', 1500], [418, new Date(NOW + 30_000).toUTCString(), 30_000], [429, 'invalid', undefined]]) {
    const read = reader(async () => ({ ok: false, status, headers: new Headers({ 'Retry-After': header }), json: async () => { throw Error('must not parse error body'); } }));
    await assert.rejects(read(market('gate'), RANGE), error => error.status === status && error.retryAfterMs === expected);
  }
});

test('abort signals cancel active requests and prevent subsequent pages', async () => {
  const controller = new AbortController(); let calls = 0;
  const read = reader(async (_url, init) => {
    calls++;
    const pending = new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    controller.abort(new Error('cancelled'));
    return pending;
  });
  await assert.rejects(read(market('gate'), RANGE, { signal: controller.signal }), /cancelled/);
  await assert.rejects(read(market('gate'), RANGE, { signal: controller.signal }), /cancelled/);
  assert.equal(calls, 1);
  const between = new AbortController(); calls = 0;
  const pageAbort = reader(async () => {
    calls++; between.abort(new Error('stopped'));
    return response(Array.from({ length: 100 }, (_, index) => ({ t: NOW / 1000 - index * 60, r: '0' })));
  });
  await assert.rejects(pageAbort(market('gate'), RANGE, { signal: between.signal }), /stopped/);
  assert.equal(calls, 1);
});

const iso = at => new Date(at).toISOString();
const krakenRow = (start, relativeFundingRate) => ({ timestamp: iso(start), fundingRate: relativeFundingRate * 44_000, relativeFundingRate });
async function krakenMarkets() {
  const normal = {
    type: 'flexible_futures', tradeable: true, isExpired: false, tradfi: false, quote: 'USD', contractSize: 1,
    symbol: 'PF_XBTUSD', base: 'BTC', category: 'Layer 1', openingDate: iso(NOW - 64 * 24 * HOUR),
  };
  return discoverKrakenMarkets({ now: NOW, fetchImpl: async () => Response.json({ result: 'success', instruments: [
    normal, { ...normal, symbol: 'PI_XBTUSD' }, { ...normal, symbol: 'PF_ETHUSD', base: 'ETH', contractSize: 10 },
    { ...normal, symbol: 'PF_PLTRUSD', base: 'PLTR', category: 'Equities' },
  ] }) });
}

test('Kraken PF 目录确认首个交易日和每币单位，实时仅使用本小时相对费率，隔离同名非币标的', async () => {
  const markets = await krakenMarkets();
  assert.deepEqual(markets.map(m => m.symbol), ['PF_XBTUSD', 'PF_PLTRUSD']);
  const [btc, stock] = markets;
  assert.equal(stock.comparable, false);
  const unknown = await discoverKrakenMarkets({ now: NOW, fetchImpl: async () => Response.json({
    result: 'success', instruments: [{ type: 'flexible_futures', tradeable: true, isExpired: false, tradfi: false,
      quote: 'USD', contractSize: 1, symbol: 'PF_BTCUSD', base: 'BTC', category: 'Unclassified' }],
  }) });
  assert.equal(unknown[0].comparable, false);
  assert.equal(btc.listedAt, NOW - 64 * 24 * HOUR);
  assert.equal(fundingHistorySupported(btc), true);
  for (const bad of [{ symbol: 'PI_XBTUSD' }, { base: 'ETH' }, { identityVerified: false }, { multiplier: 100 }, { fundingIntervalHours: 4 }]) {
    assert.equal(fundingHistorySupported({ ...btc, ...bad }), false);
  }
  const tick = { feed: 'ticker', tag: 'perpetual', product_id: 'PF_XBTUSD', pair: 'XBT:USD', time: NOW + 200,
    next_funding_rate_time: NOW + HOUR, relative_funding_rate: 0.000004346379166667, funding_rate: 0.190073,
    relative_funding_rate_prediction: -0.000012, last: 44_000 };
  const [quote] = parseKrakenMessage(tick, markets, NOW + 201);
  assert.equal(quote.fundingRate, tick.relative_funding_rate);
  assert.equal(quote.fundingIntervalHours, 1);
  assert.equal(quote.nextFundingAt, NOW + HOUR);
  for (const bad of [{ relative_funding_rate: undefined }, { next_funding_rate_time: NOW }, { suspended: true }]) {
    assert.equal(parseKrakenMessage({ ...tick, ...bad }, markets, NOW + 201)[0].fundingRate, null);
  }
});

test('Kraken 历史按计提结束整点存相对小数，前后边界均含，已完成区间复用，换代和缺口实查', async () => {
  const [btc] = await krakenMarkets(), calls = [];
  let now = NOW + 10_000;
  const rates = [krakenRow(NOW - 4 * HOUR, -0.00001), krakenRow(NOW - 3 * HOUR, 0), krakenRow(NOW - HOUR, 0.000035), krakenRow(NOW, 0.0009)];
  const read = createPerpetualFundingReader({ clock: () => now, fetchImpl: async (url, opts) => {
    calls.push(url);
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    return Response.json({ result: 'success', serverTime: iso(now), rates });
  } });
  assert.deepEqual(await read(btc, { from: now - 32 * 24 * HOUR, to: now }), [
    { time: NOW - 3 * HOUR, rate: -0.00001 }, { time: NOW - 2 * HOUR, rate: 0 }, { time: NOW, rate: 0.000035 },
  ]);
  await assert.rejects(read(btc, { from: now - 32 * 24 * HOUR - 1, to: now }), /查询区间/);
  assert.deepEqual(await read({ ...btc }, { from: NOW - 3 * HOUR, to: NOW - 2 * HOUR }), [
    { time: NOW - 3 * HOUR, rate: -0.00001 }, { time: NOW - 2 * HOUR, rate: 0 },
  ]);
  assert.deepEqual(calls, ['https://futures.kraken.com/derivatives/api/v3/historical-funding-rates?symbol=PF_XBTUSD']);
  rates.splice(2, 0, krakenRow(NOW - 2 * HOUR, 0.00004));
  assert.deepEqual(await read(btc, { from: NOW - HOUR, to: NOW - 1 }), [{ time: NOW - HOUR, rate: 0.00004 }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await read({ ...btc, listedAt: NOW - HOUR }, { from: NOW - HOUR, to: NOW }), [{ time: NOW, rate: 0.000035 }]);
  assert.equal(calls.length, 3);
  now = NOW + HOUR;
  rates.at(-1).relativeFundingRate = 0.0001;
  assert.deepEqual(await read(btc, { from: NOW + 1, to: now }), [{ time: now, rate: 0.0001 }]);
  assert.equal(calls.length, 4, '当前计提值不可在下一整点由缓存转正');
});

test('Kraken 服务端尚未结算时不计入，拒绝无相对费率、冲突、非整点及无效响应，识别限流', async () => {
  const [btc] = await krakenMarkets(), row = krakenRow(NOW - HOUR, 0.0001);
  const attempt = data => reader(async () => Response.json({ result: 'success', serverTime: iso(NOW), rates: [row], ...data }))(btc, RANGE);
  assert.deepEqual(await attempt({ serverTime: iso(NOW - 1) }), []);
  for (const data of [{ result: 'error' }, { symbol: 'PF_ETHUSD' }, { serverTime: 'bad' },
    { rates: [{ ...row, relativeFundingRate: null }] }, { rates: [{ ...row, timestamp: iso(NOW - 1) }] },
    { rates: [row, krakenRow(NOW - HOUR, 0.00005)] }]) await assert.rejects(attempt(data));
  await assert.rejects(attempt({ result: 'error', error: 'apiLimitExceeded' }), { status: 429 });
});

test('Kraken 通过行情 IPC 单包分月归档，上市边界完成后仅归档新结束的小时', async t => {
  const { createMonitorData } = await import('../../src/market/monitor-data.ts');
  const { createRemoteMonitor } = await import('../../src/service/remote-monitor.ts');
  const { createSettlementCollector } = await import('../../src/monitor/settlement-collector.ts');
  const { openSettlementStore } = await import('../../src/monitor/settlement-store.ts');
  const [btc] = await krakenMarkets(), controller = new AbortController();
  btc.listedAt += HOUR;
  const rates = Array.from({ length: 64 * 24 }, (_, i) => krakenRow(btc.listedAt + i * HOUR, 0.0001));
  let clock = NOW + 120_000, calls = 0;
  const now = () => clock;
  const worker = createMonitorData({
    now,
    fetchImpl: async () => {
      calls++;
      return Response.json({ result: 'success', serverTime: iso(clock), rates });
    },
    perpetual: {
      exchanges: [{ id: 'kraken', name: 'Kraken', kind: 'cex' }], discover: async () => [btc],
      subscriptions: (_exchange, markets) => [{ url: 'wss://kraken.test/ws', markets }],
      WebSocketImpl: class { readyState = 0; addEventListener() {} close() {} },
    },
  });
  t.after(() => { controller.abort(); worker.close(); });
  await new Promise(resolve => worker.stream('monitor.perpetual.quotes', null, event => {
    if (event.type === 'catalog' && event.last) resolve();
  }, controller.signal));
  const { funding } = createRemoteMonitor({ call: worker.call }, now).perpetual;
  await assert.rejects(funding({ ...btc, listedAt: NOW }, RANGE), /身份/);
  const store = openSettlementStore(':memory:');
  const archive = createSettlementCollector({ clock: now, reader: funding, store, quotes: new Map(), getMarket: () => btc });
  t.after(async () => { await archive.stop(); store.close(); });
  archive.start();
  archive.catalog('kraken', new Map([[btc.symbol, btc]]));
  const progress = () => archive.progress().archive.get(btc.id);
  await archive.collect();
  assert.equal(progress().records, 32 * 24);
  assert.equal(progress().covered30d, true);
  clock += 1000;
  await archive.collect();
  assert.equal(progress().records, rates.length - 1);
  assert.equal(progress().boundary, 'listing');
  assert.equal(calls, 1);
  clock += HOUR;
  rates.push(krakenRow(NOW + HOUR, 0.0002));
  await archive.collect();
  assert.equal(calls, 2);
  assert.equal(progress().records, rates.length - 1);
  assert.deepEqual(archive.fundingArchive(btc.id).records.at(-1), { time: NOW + HOUR, rate: 0.0001 });
});

async function krakenArchive(t, days, available = () => true) {
  const { createSettlementCollector } = await import('../../src/monitor/settlement-collector.ts');
  const { openSettlementStore } = await import('../../src/monitor/settlement-store.ts');
  const [btc] = await krakenMarkets();
  btc.listedAt = NOW - days * 24 * HOUR;
  let now = NOW + 120_000;
  const clock = () => now;
  const reader = createPerpetualFundingReader({ clock, fetchImpl: async () => {
    const rates = [];
    for (let start = btc.listedAt; start + HOUR <= now; start += HOUR) {
      if (available(start + HOUR)) rates.push(krakenRow(start, 0.0001));
    }
    return Response.json({ result: 'success', serverTime: iso(now), rates });
  } });
  const store = openSettlementStore(':memory:');
  const archive = createSettlementCollector({ clock, reader, store, quotes: new Map(), getMarket: () => btc });
  t.after(async () => { await archive.stop(); store.close(); });
  archive.start();
  archive.catalog('kraken', new Map([[btc.symbol, btc]]));
  await archive.collect();
  return {
    tick: async (elapsed = 1000) => { now += elapsed; await archive.collect(); },
    progress: () => archive.progress().archive.get(btc.id),
    history: () => archive.fundingArchive(btc.id, true),
    issues: filter => archive.fundingIssues({ venue: 'kraken', filter, page: 1 }),
  };
}

test('Kraken 连续隔小时漏三笔不算变周期，逐笔修复后恢复累计与复盘', async t => {
  const { fundingWindowTotal } = await import('../../src/vendor/perpetual-funding-history.ts');
  const { carryFor } = await import('../../src/funding-arb/tracking.ts');
  const missing = [10, 12, 14].map(hours => NOW - hours * HOUR);
  let fixed = false;
  const f = await krakenArchive(t, 32, end => fixed || !missing.includes(end));
  const leg = f.history();
  assert.partialDeepStrictEqual(fundingWindowTotal(leg, leg, 720, leg.coverage.to),
    { status: 'partial', longCount: 717, netPercent: null });
  assert.equal(carryFor(leg, leg)(NOW - 24 * HOUR, NOW, 1000), null);
  assert.partialDeepStrictEqual(f.progress(), { records: 765, covered30d: false, gap: true, short: 'missing' });
  const gaps = f.issues('gaps').items[0].gaps;
  assert.deepEqual(gaps.map(g => [g.from, g.to, g.interval, g.count]), missing.map(time => [time, time, HOUR, 1]));
  fixed = true;
  await f.tick(HOUR); // 新一期结算后，三个已到期缺口分别复查。
  for (let remaining = 2; remaining >= 0; remaining--) {
    await f.tick();
    assert.equal(f.issues('gaps').items[0]?.gapTotal ?? 0, remaining);
  }
  const repaired = f.history();
  assert.partialDeepStrictEqual(f.progress(), { records: 769, covered30d: true, gap: false });
  assert.deepEqual(repaired.records.filter(row => missing.includes(row.time)).map(row => row.rate), [0.0001, 0.0001, 0.0001]);
  assert.partialDeepStrictEqual(fundingWindowTotal(repaired, repaired, 720, repaired.coverage.to), { status: 'ready', longCount: 720 });
  assert.equal(carryFor(repaired, repaired)(NOW - 24 * HOUR, NOW, 1000), 0);
});

test('Kraken 到首个计提结束加宽限后再查询，期间不算失败、空窗或可估任务', async t => {
  const f = await krakenArchive(t, 0);
  assert.partialDeepStrictEqual(f.progress(), { records: 0, failed: false, recheck: false, recentBlocked: true });
  await f.tick(HOUR - 60_001);
  assert.partialDeepStrictEqual(f.progress(), { records: 0, recheck: false, recentBlocked: true });
  await f.tick(1);
  assert.partialDeepStrictEqual(f.progress(), { records: 1, boundary: 'listing', recentBlocked: false });
});

test('Kraken 首包少末笔时停止该窗口累计与稳定度，较早共同截止及补齐后仍可用', async t => {
  const { fundingWindowTotal } = await import('../../src/vendor/perpetual-funding-history.ts');
  const { analyzeFundingStability } = await import('../../web/src/monitor-perpetual/perpetual-funding-stability.ts');
  let fixed = false;
  const f = await krakenArchive(t, 32, end => fixed || end !== NOW);
  const leg = f.history(), at = leg.coverage.to;
  const other = { ...leg, exchange: 'binance', records: [...leg.records, { time: NOW, rate: 0.0001 }] };
  const totals = (a, b, cutoff) => [fundingWindowTotal(a, b, 720, cutoff), analyzeFundingStability(a, b, 30, cutoff).total];
  for (const total of totals(leg, other, at)) {
    assert.partialDeepStrictEqual(total, { status: 'partial', longCount: 719, shortCount: 720, netPercent: null, longPercent: null });
    assert.match(total.reason, /末笔/);
  }
  assert.equal(analyzeFundingStability(other, leg, 30, at).validDays, 29);
  const earlier = { ...other, coverage: { ...other.coverage, to: NOW - 1 } };
  for (const total of totals(earlier, leg, at)) assert.partialDeepStrictEqual(total, { status: 'ready', netPercent: 0 });
  fixed = true;
  await f.tick(300_001);
  for (const total of totals(f.history(), other, at)) assert.partialDeepStrictEqual(total, { status: 'ready', netPercent: 0 });
});

test('Kraken 上市 31 天首包只有近 7 天，重复空窗只标可查边界，次日重探补回前缀', async t => {
  let restored = false;
  const f = await krakenArchive(t, 31, end => restored || end > NOW - 7 * 24 * HOUR);
  assert.partialDeepStrictEqual(f.progress(), { records: 168, boundary: null, covered30d: false });
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(), { boundary: null, recheck: true, failed: false });
  await f.tick(61_000);
  assert.partialDeepStrictEqual(f.progress(), { boundary: 'limit', short: 'limit', covered30d: false });
  assert.equal(f.issues('limit').total, 1);
  restored = true;
  await f.tick(24 * HOUR);
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(), { records: 768, boundary: 'listing', covered30d: true, gap: false });
  assert.equal(f.history().records[0].time, NOW - 31 * 24 * HOUR + HOUR);
  assert.equal(f.issues('limit').total, 0);
});

test('Kraken 上市 32 天零 2 分钟，首包含完整 768 个结算小时即到上市边界', async t => {
  const f = await krakenArchive(t, 32);
  assert.partialDeepStrictEqual(f.progress(), { records: 768, boundary: 'listing', covered30d: true, gap: false });
});

test('Kraken 仅缺上市后的首笔，复查找回恰好落在归档左界的结算', async t => {
  const first = NOW - 31 * 24 * HOUR + HOUR;
  let restored = false;
  const f = await krakenArchive(t, 31, end => restored || end !== first);
  assert.partialDeepStrictEqual(f.progress(), { records: 743, boundary: null });
  restored = true;
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(), { records: 744, boundary: 'listing', recheck: false });
  assert.deepEqual(f.history().records[0], { time: first, rate: 0.0001 });
});

test('unsupported venues, unverified Kraken contracts and invalid inputs are rejected before network access', async () => {
  let calls = 0;
  const read = reader(async () => { calls++; throw Error('unexpected request'); });
  for (const target of [market('unknown'), market('kraken', { symbol: 'PF_XBTUSD', quoteCurrency: 'USD' }), market('gate', { quoteCurrency: 'BTC' }), market('binance', { quoteCurrency: 'BTC' })]) {
    await assert.rejects(read(target, RANGE), error => error.code === 'UNSUPPORTED' && /[\u4e00-\u9fff]/.test(error.message));
  }
  for (const target of [market('gate', { symbol: 'BTC_USDT?url=evil' }), market('lighter', { marketId: -1 }), market('entropy', { symbol: 'xyz:SNDK' })]) await assert.rejects(read(target, RANGE));
  for (const range of [{ from: FROM - 1, to: NOW }, { from: NOW, to: NOW + 1 }, { from: NOW, to: NOW - 1 }, { from: NaN, to: NOW }, { from: FROM / 1000, to: NOW }]) await assert.rejects(read(market('gate'), range));
  assert.equal(calls, 0);
});

test('Bitget 32-day backfill reads each page once and publishes only verified contiguous progress', async () => {
  const rows = Array.from({ length: 769 }, (_, index) => cexRow('bitget', NOW - index * HOUR, '0.0001'));
  const pages = [], progress = [];
  const read = reader(async url => {
    const page = Number(new URL(url).searchParams.get('pageNo')); pages.push(page);
    return response(cexEnvelope('bitget', rows.slice((page - 1) * 100, page * 100)));
  });
  const range = { from: NOW - 32 * 24 * HOUR, to: NOW };
  const result = await read(market('bitget'), range, { onProgress: value => progress.push(value) });
  assert.equal(result.length, 769); assert.deepEqual(pages, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(progress[0].records.length, 100); assert.equal(progress[0].coverage.from, NOW - 99 * HOUR);
  assert.deepEqual(progress.at(-1).coverage, range);
  const partial = [];
  const fail = reader(async url => {
    const page = Number(new URL(url).searchParams.get('pageNo'));
    if (page === 3) throw Error('disconnected');
    return response(cexEnvelope('bitget', rows.slice((page - 1) * 100, page * 100)));
  });
  await assert.rejects(fail(market('bitget'), range, { onProgress: value => partial.push(value) }), /disconnected/);
  assert.equal(partial.length, 2); assert.equal(partial.at(-1).coverage.from, NOW - 199 * HOUR);
  await assert.rejects(read(market('bitget'), { ...range, from: range.from - 1 }));
});

test('全市场目录沿用实际可读条件，早于 2020 年的真实时间戳不被窗口裁剪', async () => {
  const from = Date.UTC(2000, 0, 1), range = { from, to: from + HOUR };
  for (const exchange of [...cexIds, 'gate', 'hyperliquid', 'entropy', 'lighter', 'rh-lighter']) {
    const target = market(exchange);
    assert.equal(fundingHistorySupported(target), true);
    const input = cexIds.includes(exchange) ? cexEnvelope(exchange, [cexRow(exchange, from, '0')])
      : exchange === 'gate' ? [{ t: from / 1000, r: '0' }]
      : exchange.includes('lighter') ? makeLighter([lighterRow(from, '0')])
      : [{ coin: target.symbol, time: from, fundingRate: '0' }];
    const read = reader(async () => response(input));
    assert.deepEqual(await read(target, range), [{ time: from, rate: 0 }]);
    await assert.rejects(read(target, { ...range, from: from - 1 }));
  }
  for (const target of [market('kraken'), market('gate', { quoteCurrency: 'BTC' }), market('lighter', { marketId: -1 }),
    market('bitget', { productType: 'USDC-FUTURES' }), market('variational')]) assert.equal(fundingHistorySupported(target), false);
});

test('Bitget 深页一次仅发一条请求，支持跨重启后的页边重叠，拒绝停滞或畸形游标', async () => {
  const target = market('bitget'), range = { from: Date.UTC(2000, 0, 1), to: NOW };
  const before = NOW - 3_200 * HOUR, cursor = { page: 33, before };
  const rows = Array.from({ length: 100 }, (_, i) => cexRow('bitget', before + (1 - i) * HOUR));
  const calls = [];
  const read = reader(async url => {
    calls.push(new URL(url).searchParams.get('pageNo'));
    return response(cexEnvelope('bitget', rows));
  });
  const page = await read.bitgetPage(target, range, cursor);
  assert.deepEqual(calls, ['33']);
  assert.deepEqual(page.next, { page: 34, before: before - 98 * HOUR });
  assert.equal(page.records.at(-1).time, before + HOUR);
  await assert.rejects(read.bitgetPage(target, range, page.next), /did not advance/);
  for (const invalid of [{ page: 1, before }, { page: 2.5, before }, { page: Number.MAX_SAFE_INTEGER, before },
    { page: 33, before: before / 1000 }, { page: 33, before: NOW + 1 }]) {
    await assert.rejects(read.bitgetPage(target, range, invalid), /cursor/);
  }
  await assert.rejects(read(target, range));
  assert.deepEqual(calls, ['33', '34']);
  rows.length = 0;
  assert.deepEqual(await read.bitgetPage(target, range, page.next), { records: [], next: null, coverage: null });
});

test('满页后空页不得伪装成完整区间，Bitget 仅发布已确认的第一页', async () => {
  for (const exchange of [...cexIds, 'gate', 'hyperliquid']) {
    const size = pageSizes[exchange] ?? (exchange === 'gate' ? 100 : 500);
    const first = Array.from({ length: size }, (_, i) => exchange === 'gate' ? { t: NOW / 1000 - i * 60, r: '0' }
      : exchange === 'hyperliquid' ? { coin: 'BTC', time: FROM + i * 1000, fundingRate: '0' }
      : cexRow(exchange, NOW - i * 1000 - 1));
    let calls = 0;
    const read = reader(async () => {
      const rows = ++calls === 1 ? first : [];
      return response(cexIds.includes(exchange) ? cexEnvelope(exchange, rows) : rows);
    });
    const progress = [];
    await assert.rejects(read(market(exchange), RANGE, { onProgress: p => progress.push(p) }), /empty continuation|续页为空/);
    assert.equal(calls, 2);
    if (exchange === 'bitget') {
      assert.equal(progress.length, 1);
      assert.equal(progress[0].coverage.from, NOW - 99_001);
    }
  }
});

test('Bitget 单页续读通过行情 IPC 校验身份与上市日，常规跨进程读取仍限 32 天', async t => {
  const { createMonitorData } = await import('../../src/market/monitor-data.ts');
  const { createRemoteMonitor } = await import('../../src/service/remote-monitor.ts');
  const target = market('bitget', { base: 'BTC', id: 'bitget:BTCUSDT', listedAt: Date.UTC(2019, 0, 1) });
  const now = () => NOW, controller = new AbortController(), calls = [];
  const worker = createMonitorData({
    now,
    fetchImpl: async url => {
      calls.push(new URL(url).searchParams.get('pageNo'));
      return Response.json(cexEnvelope('bitget', [cexRow('bitget', NOW - 3_201 * HOUR)]));
    },
    perpetual: {
      exchanges: [{ id: 'bitget', name: 'Bitget', kind: 'cex' }], discover: async () => [target],
      subscriptions: (_exchange, markets) => [{ url: 'wss://bitget.test/ws', markets }],
      WebSocketImpl: class { readyState = 0; addEventListener() {} close() {} },
    },
  });
  t.after(() => { controller.abort(); worker.close(); });
  await new Promise(resolve => worker.stream('monitor.perpetual.quotes', null, event => {
    if (event.type === 'catalog' && event.last) resolve();
  }, controller.signal));
  const { funding } = createRemoteMonitor({ call: worker.call }, now).perpetual;
  const options = { signal: controller.signal }, range = { from: target.listedAt, to: NOW };
  const cursor = { page: 33, before: NOW - 3_200 * HOUR };
  await assert.rejects(funding(target, range, options), /查询区间/);
  for (const other of [{ ...target, multiplier: 2 }, { ...target, listedAt: target.listedAt + HOUR }]) {
    await assert.rejects(funding.bitgetPage(other, range, cursor, options), /身份/);
  }
  assert.deepEqual(calls, []);
  const page = await funding.bitgetPage(target, range, cursor, options);
  assert.equal(page.next, null);
  assert.deepEqual(page.records, [{ time: NOW - 3_201 * HOUR, rate: -0.000125 }]);
  assert.deepEqual(calls, ['33']);
});

test('扩窗 Binance 保留每页 200 条和严格续页，32 天小时结算完整，空续页整次拒绝', async () => {
  const from = NOW - 32 * 24 * HOUR;
  const all = Array.from({ length: 769 }, (_, i) => cexRow('binance', from + i * HOUR));
  let calls = 0, truncate = false;
  const read = createPerpetualFundingReader({ wideHistory: true, clock: () => NOW, fetchImpl: async raw => {
    const query = new URL(raw).searchParams;
    assert.equal(query.get('limit'), '200');
    calls++;
    const start = Number(query.get('startTime'));
    return response(truncate && start > from ? [] : all.filter(r => r.fundingTime >= start).slice(0, 200));
  } });
  assert.equal((await read(market('binance'), { from, to: NOW })).length, 769);
  assert.equal(calls, 4);
  truncate = true;
  await assert.rejects(read(market('binance'), { from, to: NOW }), /empty continuation/);
  for (const id of ['binance', 'aster', 'bybit', 'okx', 'gate']) {
    await assert.rejects(read(market(id), { from: from - 1, to: NOW }), /查询区间/);
  }
  for (const id of ['lighter', 'rh-lighter', 'hyperliquid', 'entropy']) {
    await assert.rejects(read(market(id), { from: NOW - 16 * 24 * HOUR - 1, to: NOW }), /查询区间/);
  }
  assert.equal(calls, 6);
});

test('行情 IPC 只在同代协商成功后放开扩窗，掉线或降级马上回退', async () => {
  const { createRemoteMonitor } = await import('../../src/service/remote-monitor.ts');
  const { setImmediate: turn } = await import('node:timers/promises');
  let caps = { fundingWindows: 1 }, stream;
  const remote = createRemoteMonitor({
    epoch: () => 'market-1',
    call: async op => {
      assert.equal(op, 'monitor.perpetual.capabilities');
      return { ok: true, value: caps };
    },
    stream: (_op, _body, handlers) => { stream = handlers; return () => {}; },
  }).perpetual;
  const stop = remote.subscribe(() => {}, () => {});
  try {
    await turn();
    assert.equal(remote.funding.wideHistory, true);
    caps = {};
    stream.down();
    assert.equal(remote.funding.wideHistory, false);
    await turn();
    assert.equal(remote.funding.wideHistory, false);
  } finally { stop(); }
});
