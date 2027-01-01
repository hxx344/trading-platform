import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceNativePortfolio, balanceCurrencyLabel, blankLevel, checkNativePreview, emptyLadder, formatFundingRate, formatNativeLegPosition, formatNativeMoney, formatNativePercent, formatNativePrice, formatNativeQty, hasOkxMarginMismatch,
  matchNativeSymbols, nativeFundingKey, nativeFundingPath, nativeClosePortions, nativeCloseIssue, nativeFundingSummary,
  isPortfolioStale, makeNativeTicket, nativeAdlWaitReason, nativeAssetClassLabel, nativeMarginModeLabel, nativeOpportunity, nativePair, nativeReadState,
  prefillNativeClose, prefillNativeIncrease, exitNativeIncrease, prepareNativeSpreadImport, prepareVarNativeSpreadImport, resetNativeRepeat, setNativeTimed, varScreenerNativeHref,
} from '../src/native-spread/native-spread-form.ts';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { parseRoute } from '../src/route-parse.ts';
import { nativeAmountIssue, nativeOpenAmount } from '../src/native-spread/native-amount.ts';
import { nativeCost, nativeMakerSuggestion } from '../src/native-spread/native-cost.ts';
import { fromUnits, units } from '../../src/decimal.ts';
import { nativeVenueSymbol } from '../../src/live/native-symbols.ts';
import { publicFeeCheckedAt } from '../../src/vendor/perpetual-fees.ts';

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
  const kaitoLong = { exchange: 'bybit', symbol: 'KAITOUSDT', base: 'KAITO', quoteCurrency: 'USDT' };
  const kaitoShort = { exchange: 'okx', symbol: 'KAITO-USDT-SWAP', base: 'KAITO', quoteCurrency: 'USDT' };
  assert.deepEqual(parseRoute(nativeOpportunity({ base: 'KAITO', long: kaitoLong, short: kaitoShort })), { page: 'native-spread', pair: { symbol: 'KAITOUSDT', longVenue: 'bybit', shortVenue: 'okx' } });
  for (const change of [{ exchange: 'kraken' }, { multiplier: 1000 }, { symbol: 'BTCPUSDT' }, { comparable: false }, { quoteCurrency: 'USDC' }, { delisting: true }]) {
    assert.equal(nativeOpportunity({ ...row, short: { ...short, ...change } }), null);
  }
  // 开放 Hyperliquid（含主盘 USDT 计价/USDC 结算口径与 Entropy io: 股票）、Gate、Lighter、Lighter RH 机会带入，并排除场所特有冲突标的。
  assert.equal(nativeOpportunity({
    base: 'BTC',
    long: { exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDT', settlementCurrency: 'USDC' },
    short: { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT' },
  }), '#/native-spread/BTCUSDT/hyperliquid/binance');
  assert.equal(nativeOpportunity({
    base: 'HYPE',
    long: { exchange: 'hyperliquid', symbol: 'HYPE', base: 'HYPE', quoteCurrency: 'USDC', settlementCurrency: 'USDC' },
    short: { exchange: 'gate', symbol: 'HYPE_USDT', base: 'HYPE', quoteCurrency: 'USDT' },
  }), '#/native-spread/HYPEUSDT/hyperliquid/gate');
  assert.equal(nativeOpportunity({
    base: 'BTC',
    long: { exchange: 'lighter', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC' },
    short: { exchange: 'rh-lighter', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDG' },
  }), '#/native-spread/BTCUSDT/lighter/rh-lighter');
  assert.equal(nativeOpportunity({
    base: 'EQUITY:NVDA',
    long: { exchange: 'entropy', symbol: 'io:NVDA', base: 'EQUITY:NVDA', rawBase: 'NVDA', quoteCurrency: 'USDC', assetClass: 'equity' },
    short: { exchange: 'rh-lighter', symbol: 'NVDA', base: 'EQUITY:NVDA', rawBase: 'NVDA', quoteCurrency: 'USDG', assetClass: 'equity' },
  }), '#/native-spread/NVDAUSDT/hyperliquid/rh-lighter');
  assert.equal(nativeOpportunity({
    base: 'EDGE',
    long: { exchange: 'gate', symbol: 'EDGE_USDT', base: 'EDGE', quoteCurrency: 'USDT' },
    short: { exchange: 'binance', symbol: 'EDGEUSDT', base: 'EDGE', quoteCurrency: 'USDT' },
  }), null, 'Gate EDGE 标的与通用永续不同须排除');
  assert.equal(nativeOpportunity({
    base: 'AI',
    long: { exchange: 'lighter', symbol: 'AI', base: 'AI', quoteCurrency: 'USDC' },
    short: { exchange: 'binance', symbol: 'AIUSDT', base: 'AI', quoteCurrency: 'USDT' },
  }), null, 'Lighter AI 须排除');
  assert.equal(nativeOpportunity({
    base: 'OPENAI',
    long: { exchange: 'rh-lighter', symbol: 'OPENAI', base: 'OPENAI', quoteCurrency: 'USDG' },
    short: { exchange: 'binance', symbol: 'OPENAIUSDT', base: 'OPENAI', quoteCurrency: 'USDT' },
  }), null, 'Lighter RH Pre-IPO 须排除');
  assert.equal(nativeOpportunity({
    base: 'MEME',
    long: { exchange: 'aster', symbol: 'MEMEUSDT', base: 'MEME', quoteCurrency: 'USDT' },
    short: { exchange: 'binance', symbol: 'MEMEUSDT', base: 'MEME', quoteCurrency: 'USDT' },
  }), null, 'Aster MEME 须排除');
  assert.equal(nativeOpportunity({
    base: 'CVX',
    long: { exchange: 'hyperliquid', symbol: 'CVX', base: 'CVX', quoteCurrency: 'USDT', settlementCurrency: 'USDC', assetClass: 'crypto' },
    short: { exchange: 'binance', symbol: 'CVXUSDT', base: 'CVX', quoteCurrency: 'USDT', assetClass: 'crypto' },
  }), null, '非主 CEX 重名股票代码的加密合约须拦截');
  assert.equal(nativeOpportunity({
    base: 'STX',
    long: { exchange: 'gate', symbol: 'STX_USDT', base: 'STX', quoteCurrency: 'USDT', assetClass: 'crypto' },
    short: { exchange: 'binance', symbol: 'STXUSDT', base: 'STX', quoteCurrency: 'USDT', assetClass: 'crypto' },
  }), null, 'Gate 重名股票代码的加密合约须拦截');
  assert.equal(nativeOpportunity({
    base: 'BTC',
    long: { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', delistingAt: NOW + 60_000 },
    short: { exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT' },
  }), null, '带 delistingAt 公告下架合约须拦截');
  assert.equal(nativeOpportunity({ base: 'EQUITY:INTC', long: { exchange: 'binance', symbol: 'INTCUSDT', base: 'EQUITY:INTC', rawBase: 'INTC', quoteCurrency: 'USDT', assetClass: 'equity' }, short: { exchange: 'okx', symbol: 'INTC-USDT-SWAP', base: 'EQUITY:INTC', rawBase: 'INTC', quoteCurrency: 'USDT', assetClass: 'equity' } }), '#/native-spread/INTCUSDT/binance/okx');
  assert.equal(nativeOpportunity({ base: 'EQUITY:AMD', long: { exchange: 'binance', symbol: 'AMDUSDT', base: 'EQUITY:AMD', quoteCurrency: 'USDT', assetClass: 'equity' }, short: { exchange: 'bybit', symbol: 'AMDSTOCKUSDT', base: 'EQUITY:AMD', quoteCurrency: 'USDT', assetClass: 'equity' } }), null);
  assert.equal(nativeOpportunity({ base: 'INTC', long: { exchange: 'binance', symbol: 'INTCUSDT', base: 'INTC', quoteCurrency: 'USDT', assetClass: 'equity' }, short: { exchange: 'bybit', symbol: 'INTCUSDT', base: 'INTC', quoteCurrency: 'USDT', assetClass: 'crypto' } }), null);
  assert.deepEqual(nativePair('KAITOUSDT', 'binance', 'variational'), { symbol: 'KAITOUSDT', longVenue: 'binance', shortVenue: 'variational' });
  assert.equal(nativePair('1000PEPEUSDT', 'binance', 'variational'), null);
});

test('prepareNativeSpreadImport 支持主流与动态 USDT 永续合约并保留方向', () => {
  for (const [base, longEx, longSym, shortEx, shortSym, extra] of [
    ['BTC', 'okx', 'BTC-USDT-SWAP', 'binance', 'BTCUSDT', {}],
    ['ARB', 'binance', 'ARBUSDT', 'okx', 'ARB-USDT-SWAP', {}],
    ['HYPE', 'bybit', 'HYPEUSDT', 'binance', 'HYPEUSDT', {}],
    ['1INCH', 'okx', '1INCH-USDT-SWAP', 'bybit', '1INCHUSDT', {}],
    ['EQUITY:INTC', 'binance', 'INTCUSDT', 'bybit', 'INTCUSDT', { assetClass: 'equity', rawBase: 'INTC' }],
    ['INTC', 'okx', 'INTC-USDT-SWAP', 'binance', 'INTCUSDT', { assetClass: 'equity', rawBase: 'INTC' }],
    ['BTC', 'gate', 'BTC_USDT', 'binance', 'BTCUSDT', {}],
  ]) {
    const row = spreadRow(quote(longEx, longSym, { base, ...extra }), quote(shortEx, shortSym, { base, ...extra }));
    const res = prepare(row);
    const ticker = base.startsWith('EQUITY:') ? base.slice(7) : base;
    assert.equal(res.reason, null, base);
    assert.deepEqual(res.pair, { symbol: `${ticker}USDT`, longVenue: longEx, shortVenue: shortEx });
    assert.equal(res.href, `#/native-spread/${ticker}USDT/${longEx}/${shortEx}`);
    assert.deepEqual(parseRoute(res.href), { page: 'native-spread', pair: res.pair });
  }
  assert.equal(prepare(spreadRow(
    quote('hyperliquid', 'BTC', { base: 'BTC', quoteCurrency: 'USDT', settlementCurrency: 'USDC' }),
    quote('rh-lighter', 'BTC', { base: 'BTC', quoteCurrency: 'USDG' }),
  )).href, '#/native-spread/BTCUSDT/hyperliquid/rh-lighter');
  assert.equal(prepare(spreadRow(
    quote('lighter', 'ARB', { base: 'ARB', quoteCurrency: 'USDC' }),
    quote('gate', 'ARB_USDT', { base: 'ARB', quoteCurrency: 'USDT' }),
  )).href, '#/native-spread/ARBUSDT/lighter/gate');
  assert.equal(prepare(spreadRow(
    quote('entropy', 'io:NVDA', { base: 'EQUITY:NVDA', rawBase: 'NVDA', quoteCurrency: 'USDC', assetClass: 'equity' }),
    quote('lighter', 'NVDA', { base: 'EQUITY:NVDA', rawBase: 'NVDA', quoteCurrency: 'USDC', assetClass: 'equity' }),
  )).href, '#/native-spread/NVDAUSDT/hyperliquid/lighter');
  const crossClass = spreadRow(
    quote('binance', 'INTCUSDT', { base: 'INTC', assetClass: 'equity' }),
    quote('bybit', 'INTCUSDT', { base: 'INTC', assetClass: 'crypto' }),
  );
  assert.match(prepare(crossClass).reason, /资产类别不一致/);
  const nonOneToOneEquity = spreadRow(
    quote('binance', 'AMDUSDT', { base: 'EQUITY:AMD', assetClass: 'equity', rawBase: 'AMD' }),
    quote('bybit', 'AMDSTOCKUSDT', { base: 'EQUITY:AMD', assetClass: 'equity', rawBase: 'AMD' }),
  );
  assert.ok(prepare(nonOneToOneEquity).reason);
  const cryptoWithEquityPrefix = spreadRow(
    quote('binance', 'ARBUSDT', { base: 'EQUITY:ARB', assetClass: 'crypto', rawBase: 'ARB' }),
    quote('bybit', 'ARBUSDT', { base: 'EQUITY:ARB', assetClass: 'crypto', rawBase: 'ARB' }),
  );
  assert.ok(prepare(cryptoWithEquityPrefix).reason);
});

test('prepareNativeSpreadImport 拒绝未配置账户、非原生所、专用合约、倍率、别名、非USDT及过期行情', () => {
  assert.equal(prepare(spreadRow(), { connected: false }).pair, null);
  assert.match(prepare(spreadRow(), { connected: false }).reason, /未配置/);
  for (const patch of [
    { exchange: 'kraken', symbol: 'ARBUSD' },
    { exchange: 'gate', symbol: 'ARB_USDT', quoteCurrency: 'USDC' },
    { exchange: 'lighter', symbol: 'ARB', quoteCurrency: 'USDT' },
    { exchange: 'rh-lighter', symbol: 'ARB', quoteCurrency: 'USDC' },
    { exchange: 'gate', symbol: 'EDGE_USDT', base: 'EDGE' },
    { exchange: 'lighter', symbol: 'AI', base: 'AI', quoteCurrency: 'USDC' },
    { exchange: 'aster', symbol: 'MEMEUSDT', base: 'MEME' },
    { exchange: 'hyperliquid', symbol: 'CVX', base: 'CVX', quoteCurrency: 'USDT', settlementCurrency: 'USDC' },
    { exchange: 'gate', symbol: 'STX_USDT', base: 'STX' },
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
});

test('Var 筛选跳转链接：支持 1:1 加密与已核对 1:1 股票/ETF 永续，排除无匹配外所/非同名/未核对标的', () => {
  const baseItem = {
    symbol: 'KAITO',
    category: 'crypto',
    contractType: 'perpetual',
    fundingIntervalS: 3600,
    fundingAnnualized: 0.2,
    externalFunding: [
      { venue: 'binance', symbol: 'KAITOUSDT', annualized: 0.05, rate: 0.00004, intervalHours: 8, nextAt: null },
      { venue: 'okx', symbol: 'KAITO-USDT-SWAP', annualized: 0.45, rate: 0.0004, intervalHours: 8, nextAt: null },
    ],
  };
  assert.equal(varScreenerNativeHref(baseItem), '#/native-spread/KAITOUSDT/variational/okx');
  assert.equal(varScreenerNativeHref(baseItem, 'binance'), '#/native-spread/KAITOUSDT/binance/variational');
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'BTC',
    fundingIntervalS: 28800,
    externalFunding: [{ venue: 'binance', symbol: 'BTCUSDT', annualized: 0.05, rate: 0.00004, intervalHours: 8, nextAt: null }],
  }, 'binance'), '#/native-spread/BTCUSDT/binance/variational');
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'WIF',
    fundingIntervalS: 14400,
    externalFunding: [{ venue: 'okx', symbol: 'WIF-USDT-SWAP', annualized: 0.45, rate: 0.0004, intervalHours: 8, nextAt: null }],
  }), '#/native-spread/WIFUSDT/variational/okx');
  assert.equal(varScreenerNativeHref({ ...baseItem, fundingIntervalS: null }), '#/native-spread/KAITOUSDT/variational/okx');
  assert.equal(varScreenerNativeHref(baseItem, 'kraken'), null);
  const pepe = { ...baseItem, symbol: 'PEPE', externalFunding: [
    { ...baseItem.externalFunding[0], symbol: '1000PEPEUSDT', annualized: -3 },
    { ...baseItem.externalFunding[1], symbol: 'PEPE-USDT-SWAP' },
  ] };
  assert.equal(varScreenerNativeHref(pepe), '#/native-spread/PEPEUSDT/variational/okx');
  assert.equal(varScreenerNativeHref(pepe, 'binance'), null);
  assert.equal(varScreenerNativeHref({ ...pepe, externalFunding: [] }), null);
  assert.equal(varScreenerNativeHref({ ...pepe, externalFunding: pepe.externalFunding.slice(0, 1) }), null);
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    externalFunding: [{ venue: 'gate', symbol: 'KAITO_USDT', annualized: 0.5, rate: 0.0005, intervalHours: 8, nextAt: null }],
  }, 'gate'), '#/native-spread/KAITOUSDT/variational/gate');
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    externalFunding: [{ venue: 'rh-lighter', symbol: 'KAITO', annualized: -0.1, rate: -0.00001, intervalHours: 1, nextAt: null }],
  }, 'rh-lighter'), '#/native-spread/KAITOUSDT/rh-lighter/variational');
  // 加密合约遇股票目录重名代码（如 CVX / STX）：跳过非主 CEX 对手所，安全回落到主 CEX。
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'CVX',
    externalFunding: [
      { venue: 'hyperliquid', symbol: 'CVX', annualized: 0.9, rate: 0.0001, intervalHours: 1, nextAt: null },
      { venue: 'binance', symbol: 'CVXUSDT', annualized: 0.1, rate: 0.00005, intervalHours: 8, nextAt: null },
    ],
  }), '#/native-spread/CVXUSDT/binance/variational');
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'CVX',
    externalFunding: [{ venue: 'hyperliquid', symbol: 'CVX', annualized: 0.9, rate: 0.0001, intervalHours: 1, nextAt: null }],
  }, 'hyperliquid'), null);
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'INTC',
    category: 'equity',
    fundingIntervalS: 28800,
    fundingAnnualized: 0.02,
    externalFunding: [{ venue: 'binance', symbol: 'INTCUSDT', annualized: 0.1, rate: 0.00009, intervalHours: 8, nextAt: null }],
  }), '#/native-spread/INTCUSDT/variational/binance');
  assert.equal(varScreenerNativeHref({
    ...baseItem,
    symbol: 'EIDO',
    category: 'etf',
    fundingIntervalS: 28800,
    fundingAnnualized: 0.05,
    externalFunding: [{ venue: 'okx', symbol: 'EIDO-USDT-SWAP', annualized: 0.01, rate: 0.00001, intervalHours: 8, nextAt: null }],
  }), '#/native-spread/EIDOUSDT/okx/variational');
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'INTC', category: 'equity', externalFunding: [] }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'AMD', category: 'equity', externalFunding: [{ venue: 'bybit', symbol: 'AMDSTOCKUSDT', annualized: 0.1, rate: 0, intervalHours: 8, nextAt: null }] }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'FAKEEQ', category: 'equity', externalFunding: [{ venue: 'binance', symbol: 'FAKEEQUSDT', annualized: 0.1, rate: 0, intervalHours: 8, nextAt: null }] }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'XAU', category: 'commodity' }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'US500', category: 'index' }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, contractType: 'swap' }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: '1000PEPE', externalFunding: [{ venue: 'binance', symbol: '1000PEPEUSDT', annualized: 0.1, rate: 0, intervalHours: 8, nextAt: null }] }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'CL' }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'LUNA' }), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'USDT' }), null);
  // Hyperliquid：加密合约在主盘（同名才认，kPEPE 这类换算合约排除）；股票 / ETF 在 io 盘，筛选数据记在 Entropy 场所下。
  const hlRow = { venue: 'hyperliquid', symbol: 'KAITO', annualized: 0.6, rate: 0.00007, intervalHours: 1, nextAt: null };
  assert.equal(varScreenerNativeHref({ ...baseItem, externalFunding: [...baseItem.externalFunding, hlRow] }), '#/native-spread/KAITOUSDT/variational/hyperliquid');
  assert.equal(varScreenerNativeHref({ ...baseItem, externalFunding: [{ ...hlRow, annualized: -0.3 }] }, 'hyperliquid'), '#/native-spread/KAITOUSDT/hyperliquid/variational');
  assert.equal(varScreenerNativeHref({ ...baseItem, symbol: 'PEPE', externalFunding: [{ ...hlRow, symbol: 'kPEPE' }] }, 'hyperliquid'), null);
  assert.equal(varScreenerNativeHref({ ...baseItem, externalFunding: [{ ...hlRow, symbol: 'io:KAITO', venue: 'entropy' }] }, 'entropy'), null, 'Entropy 行只用于已核对的股票');
  const nvda = { ...baseItem, symbol: 'NVDA', category: 'equity', fundingIntervalS: 28800, fundingAnnualized: 0.02 };
  const ioRow = { venue: 'entropy', symbol: 'io:NVDA', annualized: 0.11, rate: 0.0000125, intervalHours: 1, nextAt: null };
  assert.equal(varScreenerNativeHref({ ...nvda, externalFunding: [ioRow] }), '#/native-spread/NVDAUSDT/variational/hyperliquid');
  assert.equal(varScreenerNativeHref({ ...nvda, externalFunding: [ioRow] }, 'entropy'), '#/native-spread/NVDAUSDT/variational/hyperliquid');
  assert.equal(varScreenerNativeHref({ ...nvda, externalFunding: [ioRow] }, 'hyperliquid'), '#/native-spread/NVDAUSDT/variational/hyperliquid');
  assert.equal(varScreenerNativeHref({ ...nvda, externalFunding: [{ ...ioRow, venue: 'hyperliquid', symbol: 'NVDA' }] }), null, '主盘同名合约不当作股票');
  assert.equal(varScreenerNativeHref({ ...nvda, symbol: 'TSLA', externalFunding: [{ ...ioRow, symbol: 'io:TSLA' }] }), null, 'io 盘未核对的股票不跳转');
  // Empty externalFunding or null fundingAnnualized falls back safely; non-USDT pairs (e.g. BTCUSDC) are skipped
  assert.equal(varScreenerNativeHref({ ...baseItem, externalFunding: [] }), '#/native-spread/KAITOUSDT/binance/variational');
  assert.equal(varScreenerNativeHref({ ...baseItem, fundingAnnualized: null, externalFunding: [{ venue: 'bybit', symbol: 'KAITOUSDT', annualized: 0.1, rate: 0, intervalHours: 8, nextAt: null }] }), '#/native-spread/KAITOUSDT/bybit/variational');
  assert.equal(varScreenerNativeHref({ ...baseItem, externalFunding: [{ venue: 'binance', symbol: 'KAITOUSDC', annualized: 0.9, rate: 0, intervalHours: 8, nextAt: null }] }, 'binance'), null);
  assert.equal(nativePair('KAITOUSDT', 'binance', 'binance'), null);
  assert.equal(nativePair('LUNAUSDT', 'binance', 'bybit'), null);
  assert.equal(nativePair('USDTUSDT', 'binance', 'bybit'), null);
});

test('金额梯度只发送用户档位，忽略旧数量并逐档核对服务端回显，切换模式不携带循环', () => {
  const form = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.025', mode: 'auto', sizingMode: 'ladder', slippage: '10',
    open: '0.7', close: '-0.05', budget: '200', rounds: '3', openStrategy: 'sustained-30s',
    ladder: { minOrderUsdt: '10', maxOrderUsdt: '95', repeat: true, levels: [
      { openPercent: ' 1.00', closePercent: '0', targetUsdt: '100' }, { openPercent: '2', closePercent: '1', targetUsdt: '300' },
    ] } };
  const sent = makeNativeTicket(form);
  assert.deepEqual([sent.quantity, sent.automation.maxLegUsdt, sent.automation.rounds, sent.automation.openPercent], ['0', '300', 1, '1']);
  assert.throws(() => checkNativePreview(sent, sent), /换算|梯度数量/);
  const received = structuredClone(sent);
  received.quantity = '0.04';
  received.automation.ladder.sizing = { price: '2000', step: '0.01', minQuantity: '0.01', maxQuantity: '10', longMinimum: '5', shortMinimum: '10' };
  checkNativePreview(sent, received);
  received.automation.ladder.levels[1].openPercent = '3';
  assert.throws(() => checkNativePreview(sent, received), /不一致/);
  assert.equal(makeNativeTicket({ ...form, sizingMode: 'fixed' }).automation.ladder, undefined);
  assert.equal(makeNativeTicket({ ...form, mode: 'close' }).automation, undefined);
  assert.equal(makeNativeTicket({ ...form, mode: 'close' }).quantity, '0.025');
  const next = makeNativeTicket(resetNativeRepeat(form));
  assert.deepEqual([next.automation.ladder.repeat, next.automation.rounds, sent.automation.ladder.repeat], [false, 1, true]);

  const draftLadder = emptyLadder();
  const extraLevel = blankLevel();
  assert.equal(typeof draftLadder.levels[0].clientKey, 'string');
  assert.equal(typeof extraLevel.clientKey, 'string');
  assert.notEqual(draftLadder.levels[0].clientKey, draftLadder.levels[1].clientKey);
  assert.notEqual(draftLadder.levels[1].clientKey, extraLevel.clientKey);
  const ticketWithClientKeys = makeNativeTicket({
    ...form,
    ladder: {
      minOrderUsdt: '10',
      maxOrderUsdt: '95',
      repeat: false,
      levels: [
        { ...draftLadder.levels[0], openPercent: '1', closePercent: '0', targetUsdt: '100' },
        { ...extraLevel, openPercent: '2', closePercent: '1', targetUsdt: '300' },
      ],
    },
  });
  for (const lvl of ticketWithClientKeys.automation.ladder.levels) {
    assert.equal('clientKey' in lvl, false);
    assert.deepEqual(Object.keys(lvl), ['openPercent', 'closePercent', 'targetUsdt']);
  }
});

test('分时只提交所选方向的计划，平仓带入保留匹配量并清除旧计划', () => {
  const single = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', mode: 'open', quantity: '0.60',
    slippage: '12', open: '0.5', close: '0', budget: '100', rounds: '3', openStrategy: 'sustained-30s', sizingMode: 'ladder' };
  const form = setNativeTimed(single, true);
  Object.assign(form.timed, { maxQuantity: ' 0.20', intervalSec: '86400', spreadPercent: ' -0.02 ', maxLegUsdt: '2000.00' });
  const ticket = makeNativeTicket(form);
  assert.deepEqual(ticket, { symbol: single.symbol, longVenue: single.longVenue, shortVenue: single.shortVenue,
    action: 'open', slippageBps: 12, quantity: '0', automation: { timed: {
      totalQuantity: '0.6', maxQuantity: '0.2', intervalSec: 86400, spreadPercent: '-0.02', maxLegUsdt: '2000',
    } } });
  assert.throws(() => makeNativeTicket({ ...form, mode: 'auto' }));
  assert.throws(() => makeNativeTicket({ ...form, funding: {} }));
  for (const fields of [{ maxLegUsdt: '' }, { spreadPercent: '-100' }, { totalQuantity: '0' }, { maxQuantity: '0' },
    ...['0', '1.5', '1e2', '86401'].map(intervalSec => ({ intervalSec }))]) {
    assert.throws(() => makeNativeTicket({ ...form, timed: { ...form.timed, ...fields } }));
  }
  assert.equal(setNativeTimed(form, false).quantity, '', '分时总量不能变成单次委托量');
  const close = prefillNativeClose(form, { ...single, matchedQuantity: '0.35' });
  assert.equal(close.timed, undefined);
  assert.equal(makeNativeTicket(close).automation, undefined);
  const split = setNativeTimed(close, true);
  assert.equal(split.timed.spreadPercent, '');
  Object.assign(split.timed, { maxQuantity: '0.1', intervalSec: '1', spreadPercent: '-0.01' });
  assert.deepEqual(makeNativeTicket(split), { ...ticket, action: 'close', automation: { timed: {
    totalQuantity: '0.35', maxQuantity: '0.1', intervalSec: 1, spreadPercent: '-0.01',
  } } });
});

test('分时首批可小于上限，但须为正且不超过每批上限和总量，确认前核对完整计划', () => {
  const timed = { totalQuantity: '0.9', maxQuantity: '0.4', intervalSec: 5, spreadPercent: '0.3', maxLegUsdt: '1000' };
  const sent = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open',
    slippageBps: 10, quantity: '0', automation: { timed } };
  const received = { ...sent, quantity: '0.3' };
  checkNativePreview(sent, received);
  assert.equal(received.quantity, '0.3');
  for (const quantity of ['0', '-0.1', '0.400000000000000001']) {
    assert.throws(() => checkNativePreview(sent, { ...sent, quantity }));
  }
  const small = { ...sent, automation: { timed: { ...timed, totalQuantity: '0.2' } } };
  assert.throws(() => checkNativePreview(small, { ...small, quantity: '0.200000000000000001' }));
  for (const patch of [{ totalQuantity: '1' }, { maxQuantity: '0.45' }, { intervalSec: 6 }, { spreadPercent: '-1' }, { maxLegUsdt: '1001' }]) {
    assert.throws(() => checkNativePreview(sent, { ...received, automation: { timed: { ...timed, ...patch } } }));
  }
  assert.throws(() => checkNativePreview(sent, { ...received, automation: undefined }));
});

test('手动平仓与自动开平仓请求各自校验适用的参数', () => {
  const form = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.0250', mode: 'close', slippage: '10', open: '0.7', close: '-0.05', budget: '200', rounds: '2' };
  assert.equal(makeNativeTicket(form).quantity, '0.025'); assert.equal(makeNativeTicket(form).automation, undefined);
  assert.deepEqual(makeNativeTicket({ ...form, mode: 'auto' }).automation, { openPercent: '0.7', closePercent: '-0.05', maxLegUsdt: '200', rounds: 2 });
  assert.deepEqual(makeNativeTicket({ ...form, mode: 'auto', openStrategy: 'immediate' }), makeNativeTicket({ ...form, mode: 'auto' }));
  assert.equal(makeNativeTicket({ ...form, mode: 'auto', openStrategy: 'sustained-30s' }).automation.openStrategy, 'sustained-30s');
  assert.equal(makeNativeTicket({ ...form, openStrategy: 'sustained-30s' }).automation, undefined);
  assert.throws(() => makeNativeTicket({ ...form, mode: 'auto', openStrategy: ['sustained-30s'] }), /开仓触发方式/);
  assert.throws(() => makeNativeTicket({ ...form, mode: 'auto', close: '0.7' }));
  for (const badSymbol of ['CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'BTCUSDC', 'USDT', 'ARB-USDT-SWAP', 'LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT']) {
    assert.throws(() => makeNativeTicket({ ...form, symbol: badSymbol }), badSymbol);
  }
});

test('ADL 待核仓优先提示页面或单腿失效，旧接口不猜原因', () => {
  const now = 1_800_000_000_000;
  const leg = venue => ({ venue, accountId: '***1234', accountMode: 'standard',
    positions: { data: [], receivedAt: now, failedAt: null, error: null } });
  const accounts = [leg('binance'), leg('bybit')];
  const pair = { long: { ...accounts[0] }, short: { ...accounts[1] }, adlStatus: 'waiting' };
  const reason = (stale = false) => nativeAdlWaitReason({ accounts, now, readEveryMs: 15_000, timeoutMs: 10_000 }, pair, stale);
  assert.match(reason(), /尚未收到/);
  pair.adlWaitReason = '同合约持仓归属不唯一';
  assert.equal(reason(), pair.adlWaitReason);
  assert.match(reason(true), /页面执行状态已过期/);
  accounts[1].positions.error = 'private';
  assert.match(reason(), /Bybit 空腿持仓读取失败/);
  assert.doesNotMatch(reason(), /private/);
  accounts[1].positions.error = null;
  accounts[1].accountMode = 'cross';
  assert.match(reason(), /Bybit 空腿无法确认账户/);
  accounts.pop();
  assert.match(reason(), /Bybit 空腿未找到/);
});

test('原生组合状态判定、数值格式化、带入平仓、币种标签与 OKX 模式检查', () => {
  const now = 1_800_000_000_000;
  assert.equal(nativeReadState(undefined, false, now, 40_000), 'loading');
  assert.equal(nativeReadState({ data: null, receivedAt: null, failedAt: null, error: null }, false, now, 40_000), 'loading');
  assert.equal(nativeReadState({ data: { x: 1 }, receivedAt: now - 5_000, failedAt: now - 1_000, error: '超时' }, false, now, 40_000), 'error');
  assert.equal(nativeReadState({ data: { x: 1 }, receivedAt: now - 5_000, failedAt: now - 10_000, error: null }, false, now, 40_000), 'live');
  assert.equal(nativeReadState({ data: { x: 1 }, receivedAt: now - 45_000, failedAt: null, error: null }, false, now, 40_000), 'stale');
  assert.equal(nativeReadState({ data: { x: 1 }, receivedAt: now - 5_000, failedAt: null, error: null }, true, now, 40_000), 'stale');
  assert.equal(isPortfolioStale(undefined, false, now, 40_000), false);
  assert.equal(isPortfolioStale({ data: { x: 1 }, receivedAt: now - 5_000, failedAt: null, error: null }, false, now, 40_000), false);
  assert.equal(isPortfolioStale({ data: { x: 1 }, receivedAt: now - 45_000, failedAt: null, error: null }, false, now, 40_000), true);
  assert.equal(isPortfolioStale({ data: { x: 1 }, receivedAt: now - 5_000, failedAt: now - 1_000, error: '超时' }, false, now, 40_000), true);

  assert.equal(formatNativeMoney('25000.5', true), '+25,000.50');
  assert.equal(formatNativeMoney('-0.0045', true), '-0.0045');
  assert.equal(formatNativeMoney(null), '—');
  assert.equal(formatNativeQty('1000.00100'), '1,000.001');
  assert.equal(formatNativeQty('0.0001'), '0.0001');
  assert.equal(formatNativePercent('1.002', true), '+1.002%');
  assert.equal(formatNativePercent(null), '—');

  const baseForm = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', mode: 'auto', quantity: '1', slippage: '10', open: '1', close: '0.2', budget: '500', rounds: '3' };
  assert.deepEqual(prefillNativeClose(baseForm, { symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance', matchedQuantity: '0.05' }), {
    ...baseForm, mode: 'close', symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance', quantity: '0.05',
  });
  // P1-6：在自动开平仓勾选“同时使用资金费条件”时点击带入平仓，自动切回手动平仓并清空 funding 草稿
  const fundingAutoForm = {
    ...baseForm,
    funding: { openAnnPct: '20', closeAnnPct: '-5', exitSpreadCapPercent: '0.15', negativeExitPeriods: '2', settlementFreeze: true },
  };
  const prefilledFromFunding = prefillNativeClose(fundingAutoForm, { symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance', matchedQuantity: '0.05' });
  assert.equal(prefilledFromFunding.mode, 'close');
  assert.equal('funding' in prefilledFromFunding, false);
  assert.equal(makeNativeTicket(prefilledFromFunding).action, 'close');
  assert.equal(hasOkxMarginMismatch('okx', 'cross', 'isolated'), true);
  assert.equal(hasOkxMarginMismatch('okx', 'cross', 'cross'), false);
  assert.equal(hasOkxMarginMismatch('binance', 'standard', 'isolated'), false);
  assert.equal(nativeMarginModeLabel('portfolio-margin'), '组合保证金');
  assert.equal(nativeMarginModeLabel('one-way'), '单向全仓');
  assert.deepEqual(['crypto', 'equity', 'other'].map(nativeAssetClassLabel), ['加密永续', '股票/ETF', '其他永续']);
  assert.deepEqual(['USDT', 'USD', 'USDC', 'USDG'].map(balanceCurrencyLabel), ['USDT', 'USD 联合估值', 'USDC', 'USDG']);
});

test('持仓表的价格、资金费率格式与资金费查询路径', () => {
  assert.deepEqual(['351.7291666666667', '1075.747153152286', '137.519743', '0.708512345', '98000', null, 'x'].map(formatNativePrice),
    ['351.7292', '1,075.75', '137.5197', '0.708512', '98,000', '—', '—']);
  assert.deepEqual([0.00025, -0.00012, 0, null, Number.NaN, 0.000000001].map(value => formatFundingRate(value)), ['+0.0250%', '-0.0120%', '0.0000%', '—', '—', '0.0000%']);
  assert.equal(formatFundingRate(0.2738, 2), '+27.38%');
  assert.equal(nativeFundingKey({ symbol: 'TAOUSDT', longVenue: 'binance', shortVenue: 'variational', tradableNative: true }), 'TAOUSDT:binance:variational');
  assert.equal(nativeFundingKey({ symbol: 'not a symbol', longVenue: 'binance', shortVenue: 'bybit', tradableNative: true }), null);
  assert.equal(nativeFundingKey({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'binance', tradableNative: true }), null);
  assert.equal(nativeFundingKey({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', tradableNative: false }), null);
  assert.equal(nativeFundingPath([]), null);
  assert.equal(nativeFundingPath([{ symbol: 'not a symbol', longVenue: 'binance', shortVenue: 'bybit', tradableNative: true }]), null);
  // Sorted and de-duplicated so the same holdings keep one shared request path.
  assert.equal(nativeFundingPath([
    { symbol: 'TAOUSDT', longVenue: 'binance', shortVenue: 'variational', tradableNative: true },
    { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', tradableNative: true },
    { symbol: 'TAOUSDT', longVenue: 'binance', shortVenue: 'variational', tradableNative: true },
  ]), `/api/native-spread/funding?pairs=${encodeURIComponent('BTCUSDT:binance:bybit,TAOUSDT:binance:variational')}`);
});

test('合约候选：前缀优先、包含其次，超出上限时报告总数', () => {
  const symbols = ['BTCUSDT', 'ETHUSDT', 'WBTCUSDT', 'BTTUSDT', 'SOLUSDT'];
  assert.deepEqual(matchNativeSymbols(symbols, ''), { items: symbols, total: 5 });
  assert.deepEqual(matchNativeSymbols(symbols, ' bt '), { items: ['BTCUSDT', 'BTTUSDT', 'WBTCUSDT'], total: 3 });
  assert.deepEqual(matchNativeSymbols(symbols, 'usdt', 2), { items: ['BTCUSDT', 'ETHUSDT'], total: 5 });
  assert.deepEqual(matchNativeSymbols(symbols, 'DOGE'), { items: [], total: 0 });
});

test('prepareVarNativeSpreadImport 支持含 Variational 的资金费行并严格保留方向与白名单', () => {
  const makeVarMeta = (patch = {}) => ({
    varItem: {
      symbol: 'KAITO',
      category: 'crypto',
      contractType: 'perpetual',
      marketStatus: 'open',
      quoteStale: false,
      ...(patch.varItem ?? {}),
    },
    varSide: patch.varSide ?? 'long',
    extVenue: patch.extVenue ?? 'binance',
    extSymbol: patch.extSymbol ?? 'KAITOUSDT',
    extQuote: patch.extQuote ?? quote('binance', 'KAITOUSDT', { base: 'KAITO' }),
    restAt: patch.restAt !== undefined ? patch.restAt : NOW - 5_000,
    restStaleAfterMs: patch.restStaleAfterMs ?? 180_000,
  });

  const resLong = prepareVarNativeSpreadImport(makeVarMeta(), { connected: true, now: NOW });
  assert.equal(resLong.reason, null);
  assert.equal(resLong.href, '#/native-spread/KAITOUSDT/variational/binance');
  assert.deepEqual(parseRoute(resLong.href), { page: 'native-spread', pair: { symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance' } });

  const resShort = prepareVarNativeSpreadImport(makeVarMeta({
    varSide: 'short',
    extVenue: 'okx',
    extSymbol: 'KAITO-USDT-SWAP',
    extQuote: quote('okx', 'KAITO-USDT-SWAP', { base: 'KAITO' }),
  }), { connected: true, now: NOW });
  assert.equal(resShort.reason, null);
  assert.equal(resShort.href, '#/native-spread/KAITOUSDT/okx/variational');

  const resEq = prepareVarNativeSpreadImport(makeVarMeta({
    varItem: { symbol: 'NVDA', category: 'equity' },
    varSide: 'long',
    extVenue: 'entropy',
    extSymbol: 'io:NVDA',
    extQuote: quote('entropy', 'io:NVDA', { base: 'EQUITY:NVDA', quoteCurrency: 'USDC', assetClass: 'equity' }),
  }), { connected: true, now: NOW });
  assert.equal(resEq.reason, null);
  assert.equal(resEq.href, '#/native-spread/NVDAUSDT/variational/hyperliquid');

  assert.match(prepareVarNativeSpreadImport(makeVarMeta(), { connected: false, now: NOW }).reason, /未配置/);
  assert.equal(prepareVarNativeSpreadImport(makeVarMeta({ extVenue: 'gate', extSymbol: 'KAITO_USDT', extQuote: quote('gate', 'KAITO_USDT', { base: 'KAITO' }) }), { connected: true, now: NOW }).href, '#/native-spread/KAITOUSDT/variational/gate');
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extVenue: 'kraken', extSymbol: 'KAITOUSD', extQuote: quote('kraken', 'KAITOUSD', { base: 'KAITO' }) }), { connected: true, now: NOW }).reason, /原生跨所/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { symbol: 'STX', category: 'crypto' }, extVenue: 'gate', extSymbol: 'STX_USDT', extQuote: quote('gate', 'STX_USDT', { base: 'STX' }) }), { connected: true, now: NOW }).reason, /股票代码/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', comparable: false }) }), { connected: true, now: NOW }).reason, /不可比/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', quoteCurrency: 'USDC' }) }), { connected: true, now: NOW }).reason, /结算或计价币/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', multiplier: 1000 }) }), { connected: true, now: NOW }).reason, /倍率/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', contractKind: 'quanto' }) }), { connected: true, now: NOW }).reason, /Quanto/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { marketStatus: 'closed' } }), { connected: true, now: NOW }).reason, /休市/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { quoteStale: true } }), { connected: true, now: NOW }).reason, /过期/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ restAt: NOW - 300_000 }), { connected: true, now: NOW }).reason, /过期/);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', delisting: true }) }), { connected: true, now: NOW }).reason, /下架/);
  assert.ok(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { symbol: 'PEPE' }, extVenue: 'hyperliquid', extSymbol: 'kPEPE', extQuote: quote('hyperliquid', 'kPEPE', { base: 'PEPE', quoteCurrency: 'USDC' }) }), { connected: true, now: NOW }).reason);
  assert.ok(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { symbol: 'FAKEEQ', category: 'equity' }, extSymbol: 'FAKEEQUSDT', extQuote: quote('binance', 'FAKEEQUSDT', { base: 'EQUITY:FAKEEQ', assetClass: 'equity' }) }), { connected: true, now: NOW }).reason);
  assert.ok(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { symbol: 'BRK.B', category: 'equity' }, extSymbol: 'BRK.BUSDT', extQuote: quote('binance', 'BRK.BUSDT', { base: 'EQUITY:BRK.B', assetClass: 'equity' }) }), { connected: true, now: NOW }).reason);
  assert.ok(prepareVarNativeSpreadImport(makeVarMeta({ varItem: { symbol: 'NVDA', category: 'equity' }, extVenue: 'hyperliquid', extSymbol: 'NVDA', extQuote: quote('hyperliquid', 'NVDA', { base: 'EQUITY:NVDA', quoteCurrency: 'USDC', assetClass: 'equity' }) }), { connected: true, now: NOW }).reason);
  assert.match(prepareVarNativeSpreadImport(makeVarMeta({ extQuote: quote('binance', 'KAITOUSDT', { base: 'KAITO', fundingRate: null, fundingAt: null }) }), { connected: true, now: NOW }).reason, /资金费/);
});

test('Web P1-5：formatNativeLegPosition 区分正常空仓 0、未绑定与读取失败/连接器不可用', () => {
  assert.equal(formatNativeLegPosition({ bound: true, position: { side: 'long', quantity: '5' }, positionStatus: 'ok' }, 'INTC'), '多 5 INTC');
  assert.equal(formatNativeLegPosition({ bound: true, position: { side: 'short', quantity: '2.5' }, positionStatus: 'ok' }, 'BTC'), '空 2.5 BTC');
  assert.equal(formatNativeLegPosition({ bound: true, position: null, positionStatus: 'ok' }, 'BTC'), '0');
  assert.equal(formatNativeLegPosition({ bound: true, position: null, positionStatus: 'error' }, 'BTC'), '读取失败');
  assert.equal(formatNativeLegPosition({ bound: true, position: null, positionStatus: 'unavailable' }, 'BTC'), '读取失败');
  assert.equal(formatNativeLegPosition({ bound: false, position: null, positionStatus: 'unbound' }, 'BTC'), '未绑定');
});

test('#89 P2-5：formatNativeLegPosition 清晰展示双向持仓（含等量净 0 与非等量净多/净空）', () => {
  assert.equal(
    formatNativeLegPosition({ bound: true, position: { side: 'long', quantity: '0', longQuantity: '5', shortQuantity: '5' }, positionStatus: 'ok' }, 'BTC'),
    '双向 多 5 / 空 5 BTC（净 0）',
  );
  assert.equal(
    formatNativeLegPosition({ bound: true, position: { side: 'long', quantity: '2', longQuantity: '5', shortQuantity: '3' }, positionStatus: 'ok' }, 'BTC'),
    '双向 多 5 / 空 3 BTC（净多 2）',
  );
  assert.equal(
    formatNativeLegPosition({ bound: true, position: { side: 'short', quantity: '1.5', longQuantity: '1', shortQuantity: '2.5' }, positionStatus: 'ok' }, 'ETH'),
    '双向 多 1 / 空 2.5 ETH（净空 1.5）',
  );
});

test('带入加仓清空上次委托的数量和条件，锁定配对基线，退出及带入平仓不保留加仓指令', () => {
  const id = '11223344-2222-4333-8444-555555555555';
  const pair = { symbol: 'ETHUSDT', longVenue: 'okx', shortVenue: 'binance', matchedQuantity: '3', canCloseManually: true, increaseBaselineId: id };
  const old = { mode: 'auto', quantity: '55', timed: {}, ladder: { repeat: true }, firstLegMaker: true, funding: {}, emergencyClose: true, slippage: '12' };
  const form = prefillNativeIncrease(old, pair);
  assert.equal(form.quantity, '');
  assert.throws(() => makeNativeTicket(form));
  const ticket = makeNativeTicket({ ...form, quantity: '0.25' });
  assert.deepEqual(ticket, { action: 'open', symbol: 'ETHUSDT', longVenue: 'okx', shortVenue: 'binance', quantity: '0.25',
    slippageBps: 12, increase: { baselineId: id, held: '3' } });
  assert.throws(() => checkNativePreview(ticket, { ...ticket, increase: undefined }));
  assert.throws(() => prefillNativeIncrease(old, { ...pair, canCloseManually: false }));
  assert.equal(exitNativeIncrease({ ...form, quantity: '0.1' }).quantity, '');
  assert.equal(prefillNativeClose(form, pair).increase, undefined);
  const maker = { ...form, quantity: '1.2', firstLegMaker: true, makerLeadSide: 'short' };
  assert.equal(makeNativeTicket(maker).makerLeadSide, 'short');
  const split = setNativeTimed(maker, true);
  Object.assign(split.timed, { maxQuantity: '0.4', intervalSec: '30', spreadPercent: '0.03', maxLegUsdt: '2000' });
  const sent = makeNativeTicket(split);
  assert.deepEqual([sent.increase.held, sent.quantity, sent.automation.timed.totalQuantity, sent.makerLeadSide], ['3', '0', '1.2', 'short']);
  const received = { ...sent, quantity: '0.4' };
  checkNativePreview(sent, received);
  assert.throws(() => checkNativePreview(sent, { ...received, makerLeadSide: 'long' }), /不一致/);
  assert.throws(() => checkNativePreview(sent, { ...received, increase: undefined }));
  const clean = exitNativeIncrease(split);
  assert.deepEqual([clean.increase, clean.timed, clean.firstLegMaker, clean.makerLeadSide, clean.quantity], [undefined, undefined, undefined, undefined, '']);
  assert.equal(setNativeTimed(split, false).quantity, '');
});

test('平仓比例只用已核对的配对量，按两腿基础币步长的最小公倍数向下取整，保留预览确认', () => {
  const form = { symbol: 'BTCUSDT', longVenue: 'gate', shortVenue: 'okx', mode: 'close', slippage: '20', rounds: '1' };
  const slot = data => ({ data, receivedAt: NOW, failedAt: null, error: null });
  const accounts = ['gate', 'okx'].map((venue, i) => ({
    venue, accountMode: 'cross', accountId: '***1234', balance: slot(null),
    positions: slot([{
      symbol: 'BTCUSDT', venueSymbol: i ? 'BTC-USDT-SWAP' : 'BTC_USDT', side: i ? 'short' : 'long', quantity: i ? '0.057' : '0.08',
      contractSize: i ? '0.01' : '0.002', contracts: i ? '5.7' : '40',
      entryPrice: null, markPrice: null, notional: null, unrealizedPnl: null, quoteCurrency: 'USDT', marginMode: 'cross',
    }]),
  }));
  const view = marks => summarizeNativePortfolio(accounts, [], ['gate', 'okx'], NOW, 10_000, NOW, marks);
  const portfolio = view();
  const pair = portfolio.pairs[0];
  pair.adlStatus = 'monitoring';
  const details = {
    ...form, fetchedAt: NOW,
    long: { side: 'long', venue: 'gate', venueSymbol: 'BTC_USDT', bound: true, spec: { contractSize: '0.002', quantityStep: '0.002', minQuantity: '0.002' } },
    short: { side: 'short', venue: 'okx', venueSymbol: 'BTC-USDT-SWAP', bound: true, spec: { contractSize: '0.01', quantityStep: '0.3', minQuantity: '0.3' } },
  };
  const calculate = (d = details, stale = false) => nativeClosePortions(form, portfolio, d, stale);
  const portions = calculate();
  assert.equal(portions.step, '0.006');
  assert.equal(portions.matched, '0.057');
  assert.deepEqual(portions.options.map(item => item.quantity), ['0.012', '0.024', null], '100% 向下取整将只剩 0.003，无法再平一个共同步长');
  const limits = (gate, okx) => calculate({
    ...details, long: { ...details.long, spec: { ...details.long.spec, minQuantity: gate } },
    short: { ...details.short, spec: { ...details.short.spec, minQuantity: okx } },
  });
  assert.equal(limits('0.014', '0.3').minimum, '0.018', 'Gate 最小量已经是基础币');
  assert.equal(limits('0.002', '1.5').minimum, '0.018', 'OKX 按合约面值换算再对齐共同步长');
  assert.deepEqual(limits('0.002', '1.5').options.map(item => item.quantity), [null, '0.024', null]);
  assert.equal(limits('invalid', '0.3').options, undefined);
  const aligned = { ...pair, matchedQuantity: '0.054', short: { ...pair.short, totalQuantity: '0.054' } };
  const full = nativeClosePortions(form, { ...portfolio, pairs: [aligned] }, details, false);
  assert.equal(full.options.at(-1).quantity, '0.054', '完整平仓后无余量');
  const nearEnd = { ...aligned, long: { ...pair.long, totalQuantity: '0.056' } };
  const constrained = { ...details, long: { ...details.long, spec: { ...details.long.spec, minQuantity: '0.004' } } };
  assert.equal(nativeClosePortions(form, { ...portfolio, pairs: [nearEnd] }, constrained, false).options.at(-1).quantity, null,
    '平掉配对量会使多腿的未配平量小于交易所最小量');
  const moved = advanceNativePortfolio(portfolio, 1_000, 41_001);
  assert.equal(moved.now, NOW + 40_001, '仅使用客户端经过时间，不依赖本机与服务端绝对时钟对齐');
  assert.match(nativeCloseIssue(moved, pair, false), /过期/);
  assert.match(nativeClosePortions(form, moved, details, false).issue, /过期/);
  assert.match(nativeCloseIssue(advanceNativePortfolio(portfolio, null, 1_000), pair, false), /过期/);
  assert.equal(advanceNativePortfolio(portfolio, 1_000, 900).now, NOW);
  assert.equal(portfolio.now, NOW, '原始服务端时间保持不变');
  const ticket = makeNativeTicket({ ...form, quantity: '0.012', closePortion: { matched: '0.057', percent: 25 } });
  assert.equal(ticket.quantity, '0.012');
  assert.equal(ticket.action, 'close');
  assert.ok(!('closePortion' in ticket));
  for (const d of [null, { ...details, symbol: 'ETHUSDT' }, { ...details, fetchedAt: NOW - 41_000 },
    { ...details, long: { ...details.long, venueSymbol: 'ETHUSDT' } },
    { ...details, long: { ...details.long, spec: { contractSize: '0.002', quantityStep: null } } },
    { ...details, short: { ...details.short, spec: { contractSize: '1', quantityStep: '0.3' } } }]) {
    assert.equal(calculate(d).options, undefined);
  }
  assert.equal(calculate(details, true).options, undefined);
  for (const change of [{ adlStatus: 'waiting' }, { adlStatus: 'pending' }, { canCloseManually: false }, { ruleId: 'rule' },
    { matchedQuantity: '-0.1' }, { matchedQuantity: 'invalid' }, { matchedQuantity: '0.08' }]) {
    assert.equal(nativeClosePortions(form, { ...portfolio, pairs: [{ ...pair, ...change }] }, details, false).options, undefined);
  }
  const tiny = nativeClosePortions(form, { ...portfolio, pairs: [{ ...pair, matchedQuantity: '0.006' }] }, details, false);
  assert.deepEqual(tiny.options.map(item => item.quantity), [null, null, '0.006']);
  const marked = view(new Map([['gate:***1234:BTC_USDT:long:cross', '0.03']]));
  assert.match(nativeCloseIssue(marked, marked.pairs[0], false), /手动底仓/);
  accounts[0].positions.receivedAt = NOW - 41_000;
  assert.match(calculate().issue, /过期/);
  accounts[0].positions = { ...slot([]), error: '读取失败', failedAt: NOW };
  assert.match(calculate().issue, /同步/);
});

test('资金费条件按采样桶确认，冻结窗口为每小时整点后前四分钟', () => {
  const summary = nativeFundingSummary({ openPercent: '1', closePercent: '0', funding: {
    openAnnPct: 30, closeAnnPct: -5, exitSpreadCapPercent: 3, negativeExitPeriods: 3, settlementFreeze: true,
  } });
  assert.match(summary, /连续 3 次采样确认.*60 秒/);
  assert.match(summary, /每小时整点后前 4 分钟/);
  assert.doesNotMatch(summary, /L084|00:00–04:00|连续 3 期/);
});

function nativeCostFixture(longVenue = 'binance', shortVenue = 'okx', base = 'BTC') {
  const symbol = base + 'USDT';
  const form = { symbol, longVenue, shortVenue, mode: 'open', slippage: '10', openAmount: '204', quantity: '', rounds: '1' };
  const data = { symbol, base, longVenue, shortVenue, fetchedAt: NOW };
  const preview = { intent: { native: { symbol, longVenue, shortVenue, quantity: '2', slippageBps: 10, action: 'open' } },
    legs: [], notional: '204', expiresAt: NOW + 60_000 };
  for (const side of ['long', 'short']) {
    const long = side === 'long', venue = long ? longVenue : shortVenue;
    const bid = long ? '99' : '101', ask = long ? '100' : '102';
    const spec = { settleAsset: 'USDT', quantityStep: '0.01', minQuantity: '0.01', contractSize: '1', tickSize: '0.01',
      minNotional: '0', maxQuantity: '5000000', maxMarketQuantity: '4000000', catalogVersion: 'test' };
    data[side] = { venue, side, bound: true, venueSymbol: nativeVenueSymbol(venue, symbol), bid, ask, depthKind: 'clob',
      quoteTime: NOW, quoteStale: false, settleAsset: 'USDT', spec,
      takerFee: { basis: 'public', percent: 0.05, checkedAt: NOW },
      funding: { source: 'monitor', observedAt: NOW, nextAt: NOW + 3_600_000, rate8h: long ? 0.0001 : 0.0003, intervalHours: 8 },
      topBids: [{ price: bid, quantity: '2' }], topAsks: [{ price: ask, quantity: '2' }] };
    preview.legs.push({ side, venue, orderSide: long ? 'buy' : 'sell', quote: { bid, ask, receivedAt: NOW },
      quantity: '2', priceBound: long ? '100.1' : '100.9', instrument: { contractSize: '1' } });
  }
  return { form, data, preview, portfolio: { now: NOW, accounts: [], legs: [] } };
}

test('普通金额按双腿共同步长、逐腿最小名义和多腿保护价折算，Gate 基础币不再乘面值', () => {
  const { form, data } = nativeCostFixture('gate');
  Object.assign(data.long.spec, { contractSize: '0.002', quantityStep: '0.002', minQuantity: '0.004', minNotional: '1' });
  Object.assign(data.short.spec, { contractSize: '0.01', quantityStep: '0.3', minQuantity: '0.6' });
  const calc = nativeOpenAmount(form, data, NOW);
  assert.deepEqual(calc, { issue: '', quantity: '1.998', minimum: '0.012', step: '0.006', price: '102' });
  assert.equal(nativeOpenAmount({ ...form, slippage: '500' }, data, NOW).price, '105');
  assert.deepEqual(makeNativeTicket(form, data, NOW), { action: 'open', longVenue: 'gate', shortVenue: 'okx',
    symbol: 'BTCUSDT', slippageBps: 10, quantity: '1.998' });
  for (const patch of [{ quantity: '1' }, { mode: 'close' }, { mode: 'auto' }, { timed: {} }, { increase: {} },
    { openAmount: '1.223999999999999999' }, { openAmount: '1e4' }, { openAmount: '0' }, { openAmount: '-1' },
    { longVenue: 'okx', shortVenue: 'gate' }]) assert.throws(() => makeNativeTicket({ ...form, ...patch }, data, NOW));
  assert.equal(nativeOpenAmount({ ...form, openAmount: '1.224' }, data, NOW).quantity, '0.012');
  assert.equal(setNativeTimed(form, true).openAmount, undefined);
  assert.equal(prefillNativeClose(form, { ...form, matchedQuantity: '5' }).openAmount, undefined);
  assert.throws(() => makeNativeTicket(form));
  for (const change of [{ quoteStale: true }, { bound: false }, { quoteTime: NOW - 5001 }, { quoteTime: NOW + 5001 },
    { venueSymbol: 'BTCUSDT' }, { settleAsset: 'USDC' }, { depthKind: 'olp_tiers' }, { side: 'short' }, { topBids: [] },
    ...[{ contractSize: '1' }, { minNotional: null }, { minQuantity: null }, { catalogVersion: undefined }, { quantityStep: '0' },
      { maxMarketQuantity: '1' }].map(spec => ({ spec: { ...data.long.spec, ...spec } }))]) {
    const market = { ...data, long: { ...data.long, ...change } };
    assert.equal(nativeOpenAmount(form, market, NOW).quantity, null);
  }
});

test('Binance 1000PEPE 与 OKX 按币价格和张数面值双向换算，拒绝倍率错配', () => {
  for (const reversed of [true, false]) {
    const { form, data } = nativeCostFixture(reversed ? 'okx' : 'binance', reversed ? 'binance' : 'okx', 'PEPE');
    form.openAmount = '0.95';
    for (const leg of [data.long, data.short]) {
      const bid = '0.000009', ask = '0.00001';
      Object.assign(leg, { bid, ask, topBids: [{ price: bid, quantity: '500000' }], topAsks: [{ price: ask, quantity: '500000' }] });
      Object.assign(leg.spec, { contractSize: leg.venue === 'binance' ? '1000' : '10000', quantityStep: '1', minQuantity: '1', tickSize: '0.00000001' });
    }
    assert.equal(makeNativeTicket(form, data, NOW).quantity, '90000');
    data[reversed ? 'short' : 'long'].spec.contractSize = '1';
    assert.throws(() => makeNativeTicket(form, data, NOW));
  }
});

test('金额预览后复核同向计价、绝对数量及最新上限，过期、改向和超额拒绝确认', () => {
  const { form, data, preview } = nativeCostFixture();
  assert.equal(nativeAmountIssue(form, data, NOW, preview), '');
  assert.ok(nativeAmountIssue(form, data, NOW + 30_001, preview));
  assert.ok(nativeAmountIssue(form, null, NOW, preview));
  assert.ok(nativeAmountIssue(form, data, NOW, { ...preview, notional: '204.000000000000000001' }));
  assert.ok(nativeAmountIssue(form, data, NOW, { ...preview, intent: { native: { ...preview.intent.native, shortVenue: 'gate' } } }));
  for (const change of [{ quantity: '1' }, { instrument: { contractSize: '1000' } }, { priceBound: '102.01' },
    { quote: { ...preview.legs[0].quote, receivedAt: NOW - 30_001 } }]) {
    assert.ok(nativeAmountIssue(form, data, NOW, { ...preview, legs: [{ ...preview.legs[0], ...change }, preview.legs[1]] }));
  }
  data.short.ask = data.short.topAsks[0].price = '103';
  assert.match(nativeAmountIssue(form, data, NOW, preview), /数量/);
});

test('挂单建议按开平买卖方向、允许的首腿、整批对冲深度和价格保护判断', () => {
  const { form, data } = nativeCostFixture();
  assert.equal(nativeMakerSuggestion(form, '2', data, NOW).price, '99');
  assert.equal(nativeMakerSuggestion({ ...form, mode: 'close' }, '2', data, NOW).price, '100');
  data.short.topBids[0].quantity = '1.999999999999999999';
  assert.equal(nativeMakerSuggestion(form, '2', data, NOW).side, 'short');
  assert.equal(form.makerLeadSide, undefined, '建议不自动改写委托');
  assert.equal(nativeMakerSuggestion({ ...form, increase: {} }, '2', data, NOW).side, 'short');
  data.short.topBids.push({ price: '100.89', quantity: '1' });
  data.long.topAsks[0].quantity = '1';
  assert.equal(nativeMakerSuggestion(form, '2', data, NOW), null);
  data.short.topBids[1].price = '100.9';
  assert.equal(nativeMakerSuggestion(form, '2', data, NOW).side, 'long');
  data.long.quoteStale = true;
  assert.equal(nativeMakerSuggestion(form, '2', data, NOW), null);
  const short = nativeCostFixture('bybit', 'binance');
  assert.equal(nativeMakerSuggestion(short.form, '2', short.data, NOW).side, 'short');
  const passive = nativeOpenAmount({ ...short.form, firstLegMaker: true }, short.data, NOW);
  assert.equal(passive.price, '102.1', '空腿先挂单时留出追挂上限');
  assert.equal(passive.quantity, '1.99');
  const bg = nativeCostFixture('bybit', 'bitget');
  assert.equal(nativeMakerSuggestion(bg.form, '2', bg.data, NOW).side, 'short');
  const none = nativeCostFixture('bybit', 'gate');
  assert.equal(nativeMakerSuggestion(none.form, '2', none.data, NOW), null);
});

test('普通分时开平双边选挂，按首批数量和对冲档建议，变回单次不携带旧授权', () => {
  const { form, data } = nativeCostFixture();
  const timed = setNativeTimed({ ...form, quantity: '2', firstLegMaker: true }, true);
  assert.equal(timed.firstLegMaker, undefined);
  Object.assign(timed.timed, { maxQuantity: '3', spreadPercent: '0.6', maxLegUsdt: '300' });
  data.short.topBids[0].quantity = '0.7';
  const pick = nativeMakerSuggestion(timed, '3', data, NOW);
  assert.deepEqual([pick.side, pick.batch], ['short', '2']);
  const maker = { ...timed, firstLegMaker: true, makerLeadSide: pick.side };
  const sent = makeNativeTicket(maker);
  assert.equal(sent.makerLeadSide, 'short');
  assert.equal(sent.increase, undefined);
  assert.throws(() => checkNativePreview(sent, { ...sent, quantity: '2', makerLeadSide: 'long' }), /不一致/);
  const single = setNativeTimed(maker, false);
  assert.deepEqual([single.makerLeadSide, single.firstLegMaker, single.timed], [undefined, undefined, undefined]);
  assert.equal(makeNativeTicket({ ...maker, mode: 'close' }).makerLeadSide, 'short');
  assert.throws(() => makeNativeTicket({ ...maker, shortVenue: 'bybit' }), /挂单/);
  assert.equal(nativeMakerSuggestion({ ...maker, mode: 'close' }, '2', data, NOW).batch, '2');
});

test('挂单建议按整批对冲最差档核对开仓最小名义额，等于门槛可用，平仓不套开仓门槛', () => {
  const { form, data } = nativeCostFixture('binance', 'bybit');
  data.long.bid = data.long.topBids[0].price = '98';
  data.short.bid = '100';
  data.short.topBids = [{ price: '100', quantity: '0.03' }, { price: '99.9', quantity: '0.02' }];
  data.short.spec.minNotional = '5';
  assert.equal(nativeMakerSuggestion(form, '0.05', data, NOW), null);
  data.short.spec.minNotional = '4.995000000000000001';
  assert.equal(nativeMakerSuggestion(form, '0.05', data, NOW), null, '按最差价而非均价判定');
  data.short.spec.minNotional = '4.995';
  assert.equal(nativeMakerSuggestion(form, '0.05', data, NOW).vwap, '99.96');
  data.short.spec.minNotional = '6';
  assert.equal(nativeMakerSuggestion({ ...form, mode: 'close' }, '0.05', data, NOW).side, 'long');
});

test('股票合约身份优先于加密合约静态费率，未补齐两腿费用不展示净收益', () => {
  const { preview, portfolio, data } = nativeCostFixture('binance', 'gate', 'INTC');
  for (const leg of [data.long, data.short]) leg.takerFee.checkedAt = publicFeeCheckedAt;
  const calc = draft => nativeCost(preview, data, portfolio, draft, false);
  assert.equal(calc({}).netSpread, null);
  assert.equal(calc({ longFee: '5' }).outcome, null);
  assert.equal(calc({ shortFee: '5' }).outcome, null);
  assert.equal(calc({ longFee: '5', shortFee: '5' }).outcome.net, units('0.8436'));
});

test('首批双腿测算按实际基础币数量、逐腿名义和 8 小时资金费区分净收益、回本和退出平衡点', () => {
  const { preview, portfolio, data } = nativeCostFixture();
  const calc = draft => nativeCost(preview, data, portfolio, draft, false);
  const result = calc({ longLeverage: '2', shortLeverage: '4' });
  assert.equal(fromUnits(result.margin), '150.5');
  assert.equal(fromUnits(result.fees), '0.201');
  assert.equal(fromUnits(result.slippage), '0.402');
  assert.equal(fromUnits(result.netSpread), '0.6985');
  assert.equal(fromUnits(result.outcome.exitFees), '0.198');
  assert.equal(fromUnits(result.outcome.exitSlippage), '0.396');
  assert.equal(fromUnits(result.outcome.carry), '0.0406');
  assert.equal(fromUnits(result.outcome.net), '0.8436');
  assert.equal(result.outcome.payback, 0n);
  const atBreakEven = calc({ exit: fromUnits(result.outcome.breakEven) });
  assert.ok(atBreakEven.outcome.net < 10n && atBreakEven.outcome.net > -10n);
  assert.ok(calc({ exit: '1' }).outcome.payback > units('8'));
  assert.equal(calc({ exit: '1', shortRate: '-1' }).outcome.payback, null);
  assert.equal(calc({ shortFee: '', slip: '0' }).outcome, null);
  assert.equal(calc({ slip: '1e3' }).outcome, null);
  assert.equal(calc({ longLeverage: '0' }).margin, null);
  data.long.funding.nextAt = NOW;
  assert.equal(calc({}).outcome.net, null);
  assert.equal(calc({ hours: '0' }).outcome.net, units('0.803'));
  data.long.funding.nextAt = NOW + 3_600_000;
  data.long.funding.observedAt = NOW - 120_001;
  assert.equal(calc({}).outcome.net, null);
  data.short.takerFee.checkedAt = NOW - 900_001;
  assert.equal(calc({}).netSpread, null);
  assert.equal(calc({ shortFee: '5', longRate: '0.01' }).outcome.net, units('0.8436'));
  assert.equal(nativeCost(preview, data, portfolio, {}, true), null);
  preview.legs[0].quote.receivedAt = NOW - 30_001;
  assert.equal(calc({}), null);
});

test('首批挂单费缺失与跨币不猜测，平仓只计当前手续费和滑点', () => {
  const { preview, portfolio, data } = nativeCostFixture();
  preview.legs[0].tif = 'gtx';
  assert.equal(nativeCost(preview, data, portfolio, {}, false).outcome, null);
  const maker = nativeCost(preview, data, portfolio, { maker: '0' }, false);
  assert.equal(maker.legs[0].price, '99');
  assert.equal(maker.legs[0].slippage, 0n);
  preview.intent.native.action = 'close';
  preview.legs[0].orderSide = 'sell';
  preview.legs[1].orderSide = 'buy';
  const close = nativeCost(preview, data, portfolio, { maker: '0' }, false);
  assert.equal(close.legs[0].price, '100');
  assert.equal(close.netSpread, units('2.153'));
  assert.equal(close.outcome, null);
  assert.equal(close.margin, null);
  preview.intent.native.shortVenue = 'hyperliquid';
  assert.equal(nativeCost(preview, data, portfolio, { maker: '0', shortFee: '5' }, false).currency, null);
});
