import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeOpportunity, makeNativeTicket, prepareNativeSpreadImport } from '../src/native-spread-form.ts';
import { parseRoute } from '../src/route-parse.ts';

const NOW = 1_800_000_000_000;
const options = { connected: true, now: NOW, staleAfterMs: 30_000, priceMode: 'book', opportunityKind: 'spread' };
const quote = (exchange = 'binance', symbol = 'ARBUSDT', extra = {}) => ({
  exchange, symbol, base: 'ARB', quoteCurrency: 'USDT', multiplier: 1,
  bid: 0.71, ask: 0.72, mark: 0.715, last: 0.712, fundingRate: 0.0001, fundingIntervalHours: 8,
  nextFundingAt: NOW + 3_600_000, sourceTime: NOW, receivedAt: NOW, bidAskAt: NOW, markAt: NOW, fundingAt: NOW,
  assetClass: 'crypto', identitySource: 'official-instrument-metadata', transport: 'ws', ...extra,
});
const spreadRow = (long = quote(), short = quote('bybit')) => ({ base: long.base, long, short });
const prepare = (row = spreadRow(), overrides = {}) => prepareNativeSpreadImport(row, { ...options, ...overrides });

test('原生机会保留两所真实合约与方向，排除别名、倍数和跨计价组合', () => {
  const long = { exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT' };
  const short = { ...long, exchange: 'binance', symbol: 'BTCUSDT' };
  const row = { base: 'BTC', long, short };
  assert.deepEqual(parseRoute(nativeOpportunity(row)), { page: 'native-spread', pair: { symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' } });
  for (const change of [{ exchange: 'gate' }, { multiplier: 1000 }, { symbol: 'BTCPUSDT' }, { comparable: false }, { quoteCurrency: 'USDC' }, { delisting: true }]) {
    assert.equal(nativeOpportunity({ ...row, short: { ...short, ...change } }), null);
  }
});

test('prepareNativeSpreadImport 支持主流与动态 USDT 永续合约并保留方向', () => {
  for (const [base, longEx, longSym, shortEx, shortSym] of [
    ['BTC', 'okx', 'BTC-USDT-SWAP', 'binance', 'BTCUSDT'],
    ['ARB', 'binance', 'ARBUSDT', 'okx', 'ARB-USDT-SWAP'],
    ['HYPE', 'bybit', 'HYPEUSDT', 'binance', 'HYPEUSDT'],
    ['1INCH', 'okx', '1INCH-USDT-SWAP', 'bybit', '1INCHUSDT'],
  ]) {
    const row = spreadRow(quote(longEx, longSym, { base }), quote(shortEx, shortSym, { base }));
    const res = prepare(row);
    assert.equal(res.reason, null, base);
    assert.deepEqual(res.pair, { symbol: `${base}USDT`, longVenue: longEx, shortVenue: shortEx });
    assert.equal(res.href, `#/native-spread/${base}USDT/${longEx}/${shortEx}`);
    assert.deepEqual(parseRoute(res.href), { page: 'native-spread', pair: res.pair });
  }
});

test('prepareNativeSpreadImport 拒绝未配置账户、非原生所、专用合约、倍率、别名、非USDT及过期行情', () => {
  assert.equal(prepare(spreadRow(), { connected: false }).pair, null);
  assert.match(prepare(spreadRow(), { connected: false }).reason, /未配置/);
  for (const patch of [
    { exchange: 'gate', symbol: 'ARB_USDT' },
    { exchange: 'hyperliquid', symbol: 'ARB', quoteCurrency: 'USDC' },
    { exchange: 'lighter', symbol: 'ARB', quoteCurrency: 'USDC' },
    { multiplier: 1000 },
    { multiplier: undefined },
    { assetClass: 'equity' },
    { assetClass: undefined },
    { comparable: false },
    { identitySource: '' },
    { identitySource: undefined },
    { delisting: true },
    { delistingAt: NOW + 60_000 },
    { quoteCurrency: 'USDC', symbol: 'ARBUSDC' },
    { contractKind: 'quanto' },
    { counterCurrency: 'USDC' },
    { settlementCurrency: 'USDC' },
    { symbol: 'BTCPUSDT', base: 'BTC' },
    { symbol: '1000PEPEUSDT', base: 'PEPE', multiplier: 1 },
    { collateralCurrency: 'USDC' },
    { rawBase: 'ETH' },
  ]) {
    const res = prepare(spreadRow(quote('binance', 'ARBUSDT', patch)));
    assert.equal(res.pair, null, JSON.stringify(patch));
    assert.ok(res.reason, JSON.stringify(patch));
  }
  for (const reserved of ['CL', 'BZ', 'SKHY', 'SKHYNIX', 'XAU', 'ANT', 'USDT', 'LUNA', '1000PEPE', '1MBABYDOGE']) {
    const row = spreadRow(quote('binance', `${reserved}USDT`, { base: reserved }), quote('bybit', `${reserved}USDT`, { base: reserved }));
    assert.equal(prepare(row).pair, null, reserved);
  }
  const luna = spreadRow(quote('okx', 'LUNA-USDT-SWAP', { base: 'LUNA' }), quote('binance', 'LUNAUSDT', { base: 'LUNA' }));
  assert.equal(prepare(luna).pair, null);
  assert.equal(prepare(spreadRow(quote('binance'), quote('binance'))).pair, null);
  assert.equal(prepare({ ...spreadRow(), base: 'ETH' }).pair, null);
  for (const stalePatch of [
    { bidAskAt: NOW - 30_001 },
    { bidAskAt: NOW + 5_001 },
    { receivedAt: NOW - 30_001 },
    { ask: null },
    { bid: 1, ask: 0.9 },
  ]) {
    assert.equal(prepare(spreadRow(quote('binance', 'ARBUSDT', stalePatch))).pair, null, JSON.stringify(stalePatch));
  }
  assert.equal(prepare(spreadRow(), { now: NOW + 30_001 }).pair, null);
  assert.equal(prepare(spreadRow(), { now: Number.NaN }).pair, null);
  assert.equal(prepare(spreadRow(), { staleAfterMs: 0 }).pair, null);
  const missingFunding = spreadRow(quote('binance', 'ARBUSDT', { fundingAt: NOW - 300_001 }));
  assert.equal(prepare(missingFunding, { opportunityKind: 'spread' }).reason, null);
  assert.match(prepare(missingFunding, { opportunityKind: 'funding' }).reason, /资金费/);
});

test('路由解析和表单构建支持动态 USDT 永续合约并拒绝保留与非法合约', () => {
  assert.deepEqual(parseRoute('#/native-spread/ARBUSDT/binance/bybit'), {
    page: 'native-spread',
    pair: { symbol: 'ARBUSDT', longVenue: 'binance', shortVenue: 'bybit' },
  });
  for (const badHash of ['#/native-spread/CLUSDT/binance/bybit', '#/native-spread/XAUUSDT/binance/bybit', '#/native-spread/BTCUSDC/binance/bybit', '#/native-spread/USDT/binance/bybit']) {
    assert.deepEqual(parseRoute(badHash), { page: 'overview' }, badHash);
  }
  const form = { symbol: ' arbusdt ', longVenue: 'binance', shortVenue: 'bybit', quantity: '15.0', mode: 'close', slippage: '10', open: '0.7', close: '-0.05', budget: '200', rounds: '2' };
  const ticket = makeNativeTicket(form);
  assert.equal(ticket.symbol, 'ARBUSDT');
  assert.equal(ticket.quantity, '15');
  assert.equal(ticket.automation, undefined);
  assert.deepEqual(makeNativeTicket({ ...form, mode: 'auto' }).automation, { openPercent: '0.7', closePercent: '-0.05', maxLegUsdt: '200', rounds: 2 });
  assert.throws(() => makeNativeTicket({ ...form, mode: 'auto', close: '0.7' }));
  for (const badSymbol of ['CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'BTCUSDC', 'USDT', 'ARB-USDT-SWAP', 'LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT']) {
    assert.throws(() => makeNativeTicket({ ...form, symbol: badSymbol }), badSymbol);
  }
});
