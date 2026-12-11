// 股票类合约跨所配对（docs/monitor.md《股票类合约跨所配对》）：核对清单与各所官方类别字段同时成立才归到 EQUITY:<代码>。
// 用例里的 SOXL、AMD、NVDA 取自 src/vendor/perpetual-equities.mjs；重新生成清单后若它们不在了，换成仍在清单里的代码。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyMarketIdentity, discoverMarkets } from '../../src/vendor/perpetual-exchanges.mjs';
import { verifiedEquityTicker, verifiedEquityUnderlying } from '../../src/vendor/perpetual-equities.mjs';

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const rows = {
  binance: { symbol: 'SOXLUSDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'] },
  bybit: { symbol: 'SOXLUSDT', symbolType: 'ETF', marketRegion: 'US', underlyingTicker: 'SOXL', isPreListing: false },
  aster: { symbol: 'SOXLUSDT', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['ETF', 'Semiconductor'], symbolType: 1 },
  okx: { instId: 'SOXL-USDT-SWAP', settleCcy: 'USDT', instCategory: '3', ruleType: 'normal', ctValCcy: 'SOXL', ctVal: '1', ctMult: '1' },
  bitget: { symbol: 'SOXLUSDT', isRwa: 'YES' },
  gate: { name: 'SOXL_USDT', contract_type: 'stocks', is_pre_market: false },
  lighter: { symbol: 'SOXL', funding_premium_multiplier: 50, multiplier: 1, quote_multiplier: 1 },
};

test('清单里的 SOXL 在各所官方类别仍是股票 / ETF 时归到同一个 EQUITY:SOXL', () => {
  for (const [exchange, row] of Object.entries(rows)) {
    const identity = classifyMarketIdentity(exchange, 'SOXL', row);
    assert.deepEqual({ ...identity, identitySource: undefined }, { base: 'EQUITY:SOXL', displayBase: 'SOXL', assetClass: 'equity', multiplier: 1, comparable: true, contractUnit: '每股', identitySource: undefined }, exchange);
    assert.match(identity.identitySource, /cross-venue per-share price check/, exchange);
  }
});

test('官方类别字段变了就退回平台独立标的，清单本身不足以配对', () => {
  const changed = {
    binance: { ...rows.binance, underlyingType: 'PREMARKET', underlyingSubType: ['Pre-IPO', 'TradFi'] },
    bybit: { ...rows.bybit, underlyingTicker: 'SOXS' },
    aster: { ...rows.aster, underlyingSubType: ['pre-launch', 'STOCK'] },
    okx: { ...rows.okx, ctMult: '10' },
    gate: { ...rows.gate, is_pre_market: true },
    lighter: { ...rows.lighter, funding_premium_multiplier: 1 },
  };
  for (const [exchange, row] of Object.entries(changed)) {
    const identity = classifyMarketIdentity(exchange, 'SOXL', row);
    assert.equal(identity.comparable, false, exchange);
    assert.match(identity.base, new RegExp(`^${exchange.toUpperCase()}:[A-Z0-9-]+:SOXL$`), exchange);
  }
  assert.equal(classifyMarketIdentity('bybit', 'SOXL', { ...rows.bybit, isPreListing: true }).comparable, false);
  assert.equal(classifyMarketIdentity('okx', 'SOXL', { ...rows.okx, ruleType: 'pre_market' }).comparable, false);
  assert.equal(classifyMarketIdentity('okx', 'SOXL', { ...rows.okx, ctValCcy: 'USD' }).comparable, false);
  assert.equal(classifyMarketIdentity('lighter', 'SOXL', { ...rows.lighter, multiplier: 10 }).comparable, false);
  assert.equal(classifyMarketIdentity('lighter', 'SOXL', { ...rows.lighter, quote_multiplier: 1000 }).comparable, false);
});

test('清单按合约放行：同一只股票后来新上的别的计价币合约、别的合约名不在清单里，保持隔离', () => {
  const other = {
    binance: { ...rows.binance, symbol: 'SOXLUSDC' }, bybit: { ...rows.bybit, symbol: 'SOXLPERP' }, aster: { ...rows.aster, symbol: 'SOXLUSDC' },
    okx: { ...rows.okx, instId: 'SOXL-USDC-SWAP', settleCcy: 'USDC' }, bitget: { ...rows.bitget, symbol: 'SOXLPERP' }, gate: { ...rows.gate, name: 'SOXL_USDC' }, lighter: { ...rows.lighter, symbol: 'SOXL2' },
  };
  // Bitget 没有自己的非股票类别字段，未放行时按普通合约返回空身份，目录读取处据此丢弃这条 RWA 合约（见下面的 Bitget 用例）。
  for (const [exchange, row] of Object.entries(other)) assert.notEqual(classifyMarketIdentity(exchange, 'SOXL', row).comparable, true, exchange);
  // OKX 的合约名必须就是「标的-结算币-SWAP」，结算币与合约名对不上时不放行。
  assert.equal(classifyMarketIdentity('okx', 'SOXL', { ...rows.okx, settleCcy: 'USDC' }).comparable, false);
  assert.equal(verifiedEquityTicker('binance', 'soxlusdt'), null);
});

test('不在清单里的股票代码保持隔离：同名不同标的（Gate 的 ANTA）与未核对的新合约', () => {
  assert.equal(verifiedEquityTicker('gate', 'ANTA_USDT'), null);
  assert.deepEqual(classifyMarketIdentity('gate', 'ANTA', { ...rows.gate, name: 'ANTA_USDT' }), { base: 'GATE:STOCKS:ANTA', displayBase: 'ANTA', multiplier: 1, assetClass: 'stocks', comparable: false, contractUnit: '平台独立标的与合约单位；不按同名代码跨平台配对', identitySource: 'contract_type=stocks;is_pre_market=false' });
  assert.equal(classifyMarketIdentity('binance', 'NEWLISTING9', { ...rows.binance, symbol: 'NEWLISTING9USDT' }).comparable, false);
  // 普通加密合约继续按原类别归组。已核对的同一股票合约若突然标成加密，则需要重新确认标的。
  assert.deepEqual(classifyMarketIdentity('gate', 'BTC', { name: 'BTC_USDT', contract_type: '', is_pre_market: false }), { assetClass: 'crypto', identitySource: 'contract_type=crypto;is_pre_market=false' });
  const changed = classifyMarketIdentity('gate', 'SOXL', { name: 'SOXL_USDT', contract_type: '', is_pre_market: false });
  assert.deepEqual([changed.base, changed.comparable], ['GATE:EQUITY-REVIEW:SOXL', false]);
});

test('与加密货币重名的代码按该所官方的标的代码归并（Bybit 的 AMDSTOCK 对应 AMD）', () => {
  assert.equal(verifiedEquityTicker('bybit', 'AMDSTOCKUSDT'), 'AMD');
  const row = { symbol: 'AMDSTOCKUSDT', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'AMD', isPreListing: false };
  assert.equal(classifyMarketIdentity('bybit', 'AMDSTOCK', row).base, 'EQUITY:AMD');
  assert.equal(classifyMarketIdentity('bybit', 'AMDSTOCK', { ...row, underlyingTicker: 'AMDX' }).comparable, false);
});

test('港股、韩股用常用名配对，Bybit 仍按核对时的官方数字代码确认标的没换', () => {
  assert.deepEqual([verifiedEquityTicker('bybit', 'XIAOMIUSDT'), verifiedEquityUnderlying('bybit', 'XIAOMIUSDT')], ['XIAOMI', '01810']);
  const row = { symbol: 'XIAOMIUSDT', symbolType: 'stock', marketRegion: 'HK', underlyingTicker: '01810', isPreListing: false };
  assert.equal(classifyMarketIdentity('bybit', 'XIAOMI', row).base, 'EQUITY:XIAOMI');
  assert.equal(classifyMarketIdentity('bybit', 'XIAOMI', { ...row, underlyingTicker: 'XIAOMI' }).comparable, false);
  assert.equal(classifyMarketIdentity('okx', 'XIAOMI', { ...rows.okx, instId: 'XIAOMI-USDT-SWAP', ctValCcy: 'XIAOMI' }).base, 'EQUITY:XIAOMI');
  // Bybit 给重名代码另起的合约代码（BBX）按官方 underlyingTicker 归到 BB，别的交易所同名合约归到同一组。
  assert.deepEqual([verifiedEquityTicker('bybit', 'BBXUSDT'), verifiedEquityTicker('binance', 'BBXUSDT'), verifiedEquityTicker('okx', 'BB-USDT-SWAP')], ['BB', 'BB', 'BB']);
});

test('原有的四只 Bybit 美股仍可配对', () => {
  for (const ticker of ['SNDK', 'NBIS', 'GPRO', 'IONQ']) {
    const row = { symbol: `${ticker}USDT`, symbolType: 'stock', marketRegion: 'US', underlyingTicker: ticker, isPreListing: false };
    assert.equal(classifyMarketIdentity('bybit', ticker, row).base, `EQUITY:${ticker}`);
    assert.equal(classifyMarketIdentity('bybit', ticker, { ...row, symbol: `${ticker}PERP` }).comparable, false);
  }
});

test('Bitget：RWA 合约只收清单里的并按每股配对，其余照旧不收；普通合约不变', async () => {
  const contract = (symbol, baseCoin, isRwa) => ({ symbol, baseCoin, quoteCoin: 'USDT', symbolStatus: 'normal', symbolType: 'perpetual', isRwa, takerFeeRate: '0.0006', fundInterval: '8' });
  const fetchImpl = async url => json({ code: '00000', data: String(url).includes('USDT-FUTURES') ? [contract('BTCUSDT', 'BTC', 'NO'), contract('SOXLUSDT', 'SOXL', 'YES'), contract('XAUUSDT', 'XAU', 'YES'), contract('NOTLISTEDUSDT', 'NOTLISTED', 'YES')] : [] });
  const markets = await discoverMarkets('bitget', { fetchImpl, now: 1_795_000_000_000 });
  assert.deepEqual(markets.map(market => market.symbol).sort(), ['BTCUSDT', 'SOXLUSDT']);
  const soxl = markets.find(market => market.symbol === 'SOXLUSDT'), btc = markets.find(market => market.symbol === 'BTCUSDT');
  assert.deepEqual([soxl.base, soxl.assetClass, soxl.comparable, soxl.contractUnit, soxl.takerFeeRate, soxl.productType], ['EQUITY:SOXL', 'equity', true, '每股', 0.0006, 'USDT-FUTURES']);
  assert.deepEqual([btc.base, btc.assetClass, btc.comparable, btc.identitySource], ['BTC', 'crypto', undefined, 'symbolType=perpetual;isRwa=NO']);
});

test('Aster：配对后的股票合约保留 RWA 费率', async () => {
  const symbol = (name, quoteAsset, extra) => ({ symbol: name, baseAsset: 'SOXL', quoteAsset, marginAsset: quoteAsset, status: 'TRADING', contractType: 'PERPETUAL', ...extra, symbol: name });
  const fetchImpl = async url => json(String(url).endsWith('fundingInfo') ? [] : { symbols: [symbol('SOXLUSDT', 'USDT', rows.aster), symbol('SOXLUSD1', 'USD1', { ...rows.aster, underlyingSubType: ['STOCK', 'AOS2', 'USD1-RWA'] })] });
  const markets = await discoverMarkets('aster', { fetchImpl, now: 1_795_000_000_000 });
  assert.deepEqual(markets.map(market => [market.symbol, market.base, market.takerFeeRate]), [['SOXLUSD1', 'EQUITY:SOXL', 0.00009], ['SOXLUSDT', 'EQUITY:SOXL', 0.00009]]);
});

test('rh-Lighter 与 Entropy：清单补充每股合约，手工核对过的 Pre-IPO 与加密名单优先', async () => {
  const detail = (symbol, market_id, funding_premium_multiplier = 50, multiplier = 1) => ({ symbol, market_id, market_type: 'perp', status: 'active', taker_fee: '0.0000', funding_premium_multiplier, multiplier, quote_multiplier: 1 });
  assert.equal(verifiedEquityTicker('rh-lighter', 'SOXL'), 'SOXL');
  const rh = await discoverMarkets('rh-lighter', { fetchImpl: async () => json({ code: 200, order_book_details: [detail('SOXL', 1), detail('NVDA', 2), detail('SPCX', 3), detail('BTC', 4, 100), detail('NOTLISTED', 5), detail('PLTR', 6, 1), detail('SHEIN', 7), detail('AMC', 8, 50, 10), detail('ASTS', 9)] }) });
  assert.deepEqual(Object.fromEntries(rh.map(market => [market.symbol, [market.base, market.comparable]])), {
    SOXL: ['EQUITY:SOXL', true], NVDA: ['EQUITY:NVDA', true], SPCX: ['EQUITY:SPCX', true], BTC: ['BTC', true],
    NOTLISTED: ['RH-LIGHTER:NOTLISTED:CONTRACT', false], PLTR: ['RH-LIGHTER:PLTR:CONTRACT', false], SHEIN: ['RH-LIGHTER:SHEIN:PREIPO', false], AMC: ['RH-LIGHTER:AMC:CONTRACT', false], ASTS: ['EQUITY:ASTS', true],
  });
  const universe = ['io:NVDA', 'io:SNDK', 'io:OAI', 'io:NOTLISTED'].map(name => ({ name, deployerFeeScale: '1.0', growthMode: 'disabled' }));
  const entropy = await discoverMarkets('entropy', { fetchImpl: async () => json({ universe, collateralToken: 0 }) });
  assert.deepEqual(Object.fromEntries(entropy.map(market => [market.symbol, [market.base, market.comparable]])), {
    'io:NVDA': ['EQUITY:NVDA', true], 'io:SNDK': ['EQUITY:SNDK', true], 'io:OAI': ['ENTROPY:OAI:MARKETCAP', false], 'io:NOTLISTED': ['ENTROPY:NOTLISTED:CONTRACT', false],
  });
});

test('核对清单的格式：代码规整，每个共用代码至少在两家交易所出现', () => {
  const text = readFileSync(new URL('../../src/vendor/perpetual-equities.mjs', import.meta.url), 'utf8');
  const lines = [...text.matchAll(/^ {2}'([a-z-]+)': '([^']*)',\r?$/gm)];
  assert.deepEqual(lines.map(line => line[1]), ['binance', 'bybit', 'aster', 'okx', 'bitget', 'gate', 'lighter', 'rh-lighter', 'entropy', 'hl-xyz']);
  const venuesOf = new Map();
  for (const [, exchange, list] of lines) {
    const seen = new Set();
    for (const item of list.split(' ')) {
      assert.match(item, exchange === 'bybit' ? /^[A-Z0-9]{1,24}=[A-Z][A-Z0-9.]{0,19}(=[A-Z0-9.]{1,20})?$/ : /^(?:io:|xyz:)?[A-Za-z0-9_-]{1,24}=[A-Z][A-Z0-9.]{0,19}$/, `${exchange} ${item}`);
      const [ticker, canonical, underlying = canonical] = item.split('=');
      assert.ok(!seen.has(ticker), `${exchange} ${ticker} 重复`);
      seen.add(ticker);
      assert.equal(verifiedEquityTicker(exchange, ticker), canonical);
      assert.equal(verifiedEquityUnderlying(exchange, ticker), underlying);
      venuesOf.set(canonical, (venuesOf.get(canonical) ?? new Set()).add(exchange));
    }
  }
  for (const [canonical, venues] of venuesOf) assert.ok(venues.size >= 2, `${canonical} 只在 ${[...venues]} 出现`);
  assert.equal(verifiedEquityTicker('kraken', 'SOXLUSDT'), null);
  assert.equal(verifiedEquityTicker('binance', undefined), null);
});
