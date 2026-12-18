import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  VARIATIONAL_EXCHANGE_ID,
  compareVarStabilityMeta,
  defaultVarFundingPreferences,
  externalQuoteMatchKey,
  hasVarStabilityScore,
  isVarViewFresh,
  isVariationalContractKey,
  isVariationalExchange,
  isVariationalRow,
  matchesVarStabilityFilter,
  mergeEffectiveMetrics,
  normalizeCryptoBase,
  parseVarFundingPreferences,
  partitionMetricPairsForBackend,
  synthesizeVariationalSpreads,
  varListingMatchKey,
} from '../../src/monitor-perpetual/perpetual-variational.ts';
import { scannerHistoryValue } from '../../src/monitor-perpetual/perpetual-scanner-filters.ts';
import { parseScannerSort, sortScannerRows } from '../../src/monitor-perpetual/perpetual-scanner-sort.ts';
import { buildVarFundingPlotSeries } from '../../src/var-screener/var-screener.ts';
import { normalizedFunding8h, perpetualSpreadKey } from '../../../src/vendor/perpetual-spreads.ts';
import { fundingReferencePrice, rankingBasis, staleConversion } from '../../src/monitor-perpetual/perpetual-preview.ts';

const NOW = 1_800_000_000_000;

test('组合快看按实际报价来源独立校验价格，资金费更新不续期盘口或标记', () => {
  const book = makeQuote('binance', 'ETH', { bidAskAt: NOW - 30_001 });
  assert.notEqual(normalizedFunding8h(book, NOW), null);
  assert.equal(fundingReferencePrice(book, 'book', 'buy', NOW, 30_000), null);
  assert.equal(fundingReferencePrice(book, 'mark', 'buy', NOW, 30_000), book.mark);
  const noBook = { ...book, ask: null, bid: null };
  assert.equal(fundingReferencePrice(noBook, 'book', 'sell', NOW, 30_000), book.mark);
  assert.equal(fundingReferencePrice({ ...noBook, markAt: NOW - 30_001 }, 'book', 'sell', NOW, 30_000), null);
  assert.equal(fundingReferencePrice({ ...noBook, markAt: NOW + 5_001 }, 'mark', 'sell', NOW, 30_000), null);
});

test('暂停后换汇组合在原汇率到期时标旧，标记价模式支持资金费排序并纠正恢复的净差排序', () => {
  const row = { fxAt: NOW - 178_000, fxAdjusted: true };
  assert.equal(staleConversion(row, NOW, 240_000), false);
  assert.equal(staleConversion(row, NOW + 5_000, 240_000), true);
  assert.equal(staleConversion(row, NOW, 90_000), true);
  assert.equal(staleConversion({ ...row, fxAdjusted: false }, NOW + 5_000), false);
  assert.equal(staleConversion({ ...row, fxAt: null }, NOW, 180_000), true);
  assert.equal(rankingBasis({ priceMode: 'mark', sortBy: 'net' }).sortBy, 'gross');
  assert.equal(rankingBasis({ priceMode: 'mark', sortBy: 'funding' }).sortBy, 'funding');
  assert.equal(rankingBasis({ priceMode: 'book', sortBy: 'net' }).sortBy, 'net');
});

const defaultFilters = {
  search: '',
  exchanges: null,
  pairMode: 'all',
  priceMode: 'book',
  favoritesOnly: false,
  favorites: [],
  favoritePairs: [],
  blockedPairs: [],
};

function makeQuote(exchange, base, patch = {}) {
  const symbol = patch.symbol ?? (exchange === 'okx' ? `${base}-USDT-SWAP` : exchange === 'hyperliquid' ? base : `${base}USDT`);
  return {
    exchange,
    symbol,
    base,
    quoteCurrency: 'USDT',
    multiplier: 1,
    bid: 100,
    ask: 100.1,
    mark: 100.05,
    last: 100.05,
    fundingRate: 0.0002,
    fundingIntervalHours: 8,
    nextFundingAt: NOW + 3_600_000,
    sourceTime: NOW,
    receivedAt: NOW,
    bidAskAt: NOW,
    markAt: NOW,
    fundingAt: NOW,
    transport: 'websocket',
    assetClass: 'crypto',
    comparable: true,
    delisting: false,
    ...patch,
  };
}

function makeSnapshot(quotes, exchanges = [
  { id: 'binance', name: 'Binance', kind: 'cex', status: 'live' },
  { id: 'bybit', name: 'Bybit', kind: 'cex', status: 'live' },
  { id: 'okx', name: 'OKX', kind: 'cex', status: 'live' },
  { id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex', status: 'live' },
  { id: 'entropy', name: 'Entropy', kind: 'dex', status: 'live' },
]) {
  return {
    status: 'live',
    generatedAt: NOW,
    staleAfterMs: 30_000,
    exchanges,
    quotes,
  };
}

function makeVarItem(symbol, patch = {}) {
  return {
    symbol,
    ticker: `${symbol}-PERP`,
    name: symbol,
    category: 'crypto',
    contractType: 'perpetual',
    marketStatus: 'open',
    markPrice: 100,
    volume24hUsd: 5_000_000,
    longOiUsd: 600_000,
    shortOiUsd: 500_000,
    totalOiUsd: 1_100_000,
    spreadBaseBps: 1.5,
    spread1kBps: 2.2,
    spread100kBps: 8.5,
    spreadBaseMedian24h: 1.6,
    spread1kMedian24h: 2.4,
    spread100kMedian24h: 9.0,
    totalOiMedian24h: 1_000_000,
    fundingAnnualized: 0.1095, // +0.01% / 8h
    fundingIntervalS: 28_800,
    fundingLastRate: 0.0001,
    fundingNextRate: 0.0001,
    quoteUpdatedAt: NOW - 5_000,
    quoteStale: false,
    priceFeed: 'rest',
    wsMarkPrice: null,
    wsUnderlyingPrice: null,
    wsPriceAt: null,
    externalFunding: [],
    ...patch,
  };
}

function makeVarView(items, patch = {}) {
  return {
    rest: {
      state: 'connected',
      at: NOW - 5_000,
      stale: false,
      staleAfterMs: 180_000,
      error: null,
      cooldownUntil: null,
      totalVolume24hUsd: 1_000_000_000,
      totalOiUsd: 100_000_000,
      tvlUsd: 50_000_000,
      numMarkets: items.length,
    },
    marketStatusWs: { state: 'connected', at: NOW - 2_000, knownCount: items.length, error: null },
    pricesWs: { state: 'connected', at: NOW - 2_000, subscribedCount: 0, error: null },
    externalFunding: { source: 'monitor', at: NOW - 2_000, matchedSymbols: items.length, venues: [] },
    fundingHistory: { persisted: true, stepMinutes: 15, bucketCount: 96, oldestAt: NOW - 86_400_000, latestAt: NOW - 900_000, error: null },
    items,
    ...patch,
  };
}

function makeStability(symbol, venue, patch = {}) {
  return {
    symbol,
    venue,
    samples: 96,
    spanHours: 24,
    meanDiff: 0.25,
    medianDiff: 0.24,
    stdDiff: 0.02,
    dominantDir: 'long_var_short_ext',
    sameDirPct: 98,
    flips: 0,
    sufficient: true,
    grade: 'high',
    latestAt: NOW - 900_000,
    ...patch,
  };
}

function makeStatsView(pairs, patch = {}) {
  return {
    window: '24h',
    windowHours: 24,
    generatedAt: NOW,
    persisted: true,
    stepMinutes: 15,
    minSamples: 16,
    minSpanHours: 4,
    error: null,
    pairs,
    ...patch,
  };
}

test('命名空间与缩放标的归一化：1000PEPE/kPEPE 互通，加密与股票严格隔离，排除商品/指数/swap', () => {
  assert.equal(normalizeCryptoBase('1000PEPE', 'binance'), 'PEPE');
  assert.equal(normalizeCryptoBase('kPEPE', 'hyperliquid'), 'PEPE');
  assert.equal(varListingMatchKey({ symbol: '1000PEPE', category: 'crypto', contractType: 'perpetual' }), 'crypto:PEPE');
  assert.equal(varListingMatchKey({ symbol: 'NVDA', category: 'equity', contractType: 'perpetual' }), 'equity:NVDA');
  assert.equal(varListingMatchKey({ symbol: 'FAKEEQ', category: 'equity', contractType: 'perpetual' }), null);
  assert.equal(varListingMatchKey({ symbol: 'XAU', category: 'commodity', contractType: 'perpetual' }), null);
  assert.equal(varListingMatchKey({ symbol: 'US500', category: 'index', contractType: 'perpetual' }), null);
  assert.equal(varListingMatchKey({ symbol: 'BTC', category: 'crypto', contractType: 'swap' }), null);

  assert.equal(externalQuoteMatchKey(makeQuote('binance', '1000PEPE', { symbol: '1000PEPEUSDT' })), 'crypto:PEPE');
  assert.equal(externalQuoteMatchKey(makeQuote('hyperliquid', 'kPEPE', { symbol: 'kPEPE', quoteCurrency: 'USDC' })), 'crypto:PEPE');
  assert.equal(externalQuoteMatchKey(makeQuote('binance', 'EQUITY:NVDA', { symbol: 'NVDAUSDT', assetClass: 'equity' })), 'equity:NVDA');
  assert.equal(externalQuoteMatchKey(makeQuote('entropy', 'EQUITY:NVDA', { symbol: 'io:NVDA', quoteCurrency: 'USDC', assetClass: 'equity' })), 'equity:NVDA');
  assert.equal(externalQuoteMatchKey(makeQuote('binance', 'USDE', { symbol: 'USDEUSDT', assetClass: 'crypto' })), 'crypto:USDE');
  assert.equal(externalQuoteMatchKey(makeQuote('binance', 'BTC', { delisting: true })), null);
  assert.equal(externalQuoteMatchKey(makeQuote('binance', 'BTC', { comparable: false })), null);
});

test('双向合成、跨币放行、pairMode 约束、陈旧/休市排除与 8h/年化换算一致', () => {
  const snapshot = makeSnapshot([
    makeQuote('binance', 'BTC', { fundingRate: 0.0003, fundingIntervalHours: 8, quoteCurrency: 'USDT' }),
    makeQuote('hyperliquid', 'BTC', { symbol: 'BTC', fundingRate: 0.00001, fundingIntervalHours: 1, quoteCurrency: 'USDC' }),
    makeQuote('binance', 'AAPL', { base: 'EQUITY:AAPL', symbol: 'AAPLUSDT', assetClass: 'equity' }),
    makeQuote('binance', 'OLD', { symbol: 'OLDUSDT' }),
  ]);
  const varView = makeVarView([
    makeVarItem('BTC', { fundingAnnualized: 0.1095, fundingIntervalS: 28_800 }),
    makeVarItem('AAPL', { category: 'equity', marketStatus: 'closed' }),
    makeVarItem('OLD', { quoteStale: true }),
  ]);
  const stats = makeStatsView([
    makeStability('BTC', 'binance', { meanDiff: 0.22, dominantDir: 'long_var_short_ext', grade: 'high', sameDirPct: 96, flips: 0 }),
  ]);

  const res = synthesizeVariationalSpreads(snapshot, varView, stats, defaultFilters, NOW);
  assert.equal(res.stale, false);
  assert.equal(res.matchedSymbols, 1);
  assert.equal(res.rows.length, 4);
  for (const r of res.rows) {
    assert.equal(isVariationalRow(r), true);
    assert.ok(Number.isNaN(r.spreadPercent));
    assert.equal(r.netSpreadPercent, null);
    assert.equal(r.long.exchange === VARIATIONAL_EXCHANGE_ID ? r.long.bid : r.short.bid, null);
    assert.equal(r.long.exchange === VARIATIONAL_EXCHANGE_ID ? r.long.ask : r.short.ask, null);
  }

  const longVarBinance = res.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'binance');
  const shortVarBinance = res.rows.find(r => r.short.exchange === 'variational' && r.long.exchange === 'binance');
  assert.ok(longVarBinance && shortVarBinance);
  assert.equal(longVarBinance.crossCurrency, true);
  assert.ok(Math.abs(longVarBinance.fundingSpread8h - 0.0002) < 1e-12);
  assert.ok(Math.abs(shortVarBinance.fundingSpread8h - (-0.0002)) < 1e-12);
  assert.ok(Math.abs(normalizedFunding8h(longVarBinance.long, NOW) - 0.0001) < 1e-12);

  const longMeta = res.metaByKey.get(perpetualSpreadKey(longVarBinance));
  const shortMeta = res.metaByKey.get(perpetualSpreadKey(shortVarBinance));
  assert.equal(longMeta.reversedAgainstRow, false);
  assert.equal(longMeta.flipped, false);
  assert.ok(longMeta.orientedMeanDiffAnn > 0);
  assert.ok(longMeta.payback !== null && longMeta.payback.hours > 0);

  assert.equal(shortMeta.reversedAgainstRow, true);
  assert.ok(shortMeta.orientedMeanDiffAnn < 0);
  assert.equal(shortMeta.payback, null);

  const longVarHl = res.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'hyperliquid');
  assert.equal(longVarHl.crossCurrency, false);

  assert.equal(synthesizeVariationalSpreads(snapshot, varView, stats, { ...defaultFilters, pairMode: 'cex-cex' }, NOW).rows.length, 0);
  const cexDex = synthesizeVariationalSpreads(snapshot, varView, stats, { ...defaultFilters, pairMode: 'cex-dex' }, NOW).rows;
  assert.equal(cexDex.length, 2);
  assert.ok(cexDex.every(r => r.long.exchange === 'binance' || r.short.exchange === 'binance'));
  const dexDex = synthesizeVariationalSpreads(snapshot, varView, stats, { ...defaultFilters, pairMode: 'dex-dex' }, NOW).rows;
  assert.equal(dexDex.length, 2);
  assert.ok(dexDex.every(r => r.long.exchange === 'hyperliquid' || r.short.exchange === 'hyperliquid'));

  const staleView = makeVarView([makeVarItem('BTC')], { rest: { ...varView.rest, at: NOW - 300_000 } });
  assert.equal(isVarViewFresh(staleView, NOW), false);
  const staleRes = synthesizeVariationalSpreads(snapshot, staleView, stats, defaultFilters, NOW);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.rows.length, 0);
});

test('已反转检测、稳定度筛选与 fundingStability 列排序（含非 Var 行置底）', () => {
  const snapshot = makeSnapshot([
    makeQuote('binance', 'BTC', { fundingRate: 0.0003 }),
    makeQuote('bybit', 'BTC', { fundingRate: 0.0003 }),
    makeQuote('okx', 'BTC', { fundingRate: 0.0003 }),
  ]);
  const varView = makeVarView([makeVarItem('BTC', { fundingAnnualized: 0.1095 })]);
  const stats = makeStatsView([
    makeStability('BTC', 'binance', { grade: 'high', meanDiff: 0.25, dominantDir: 'long_var_short_ext', sameDirPct: 98, flips: 0 }),
    makeStability('BTC', 'bybit', { grade: 'medium', meanDiff: 0.18, dominantDir: 'long_var_short_ext', sameDirPct: 86, flips: 1 }),
    makeStability('BTC', 'okx', { grade: 'high', meanDiff: -0.20, dominantDir: 'short_var_long_ext', sameDirPct: 95, flips: 0 }),
  ]);
  const res = synthesizeVariationalSpreads(snapshot, varView, stats, defaultFilters, NOW);

  const longVarBn = res.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'binance');
  const longVarBb = res.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'bybit');
  const longVarOkx = res.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'okx');
  const shortVarOkx = res.rows.find(r => r.short.exchange === 'variational' && r.long.exchange === 'okx');

  const bnMeta = res.metaByKey.get(perpetualSpreadKey(longVarBn));
  const bbMeta = res.metaByKey.get(perpetualSpreadKey(longVarBb));
  const okxLongMeta = res.metaByKey.get(perpetualSpreadKey(longVarOkx));
  const okxShortMeta = res.metaByKey.get(perpetualSpreadKey(shortVarOkx));

  assert.equal(okxLongMeta.reversedAgainstRow, true);
  assert.equal(okxLongMeta.flipped, true);
  assert.equal(okxShortMeta.reversedAgainstRow, false);
  assert.equal(okxShortMeta.flipped, true);

  assert.equal(matchesVarStabilityFilter(undefined, 'high'), true);
  assert.equal(matchesVarStabilityFilter(bnMeta, 'high'), true);
  assert.equal(matchesVarStabilityFilter(bbMeta, 'high'), false);
  assert.equal(matchesVarStabilityFilter(bbMeta, 'medium_plus'), true);
  assert.equal(matchesVarStabilityFilter(okxLongMeta, 'medium_plus'), false);
  assert.equal(matchesVarStabilityFilter(okxLongMeta, 'sufficient'), true);

  assert.ok(compareVarStabilityMeta(bnMeta, bbMeta) > 0);
  assert.ok(compareVarStabilityMeta(bbMeta, okxLongMeta) > 0);
  assert.equal(hasVarStabilityScore(bnMeta), true);
  assert.equal(hasVarStabilityScore(undefined), false);
  assert.deepEqual(parseScannerSort({ column: 'fundingStability', direction: 'desc' }), { column: 'fundingStability', direction: 'desc' });

  const regularRow = {
    base: 'BTC',
    long: makeQuote('binance', 'BTC'),
    short: makeQuote('bybit', 'BTC'),
    buyPrice: 100,
    sellPrice: 100.1,
    spreadPercent: 0.1,
    netSpreadPercent: 0,
    fundingSpread8h: 0.0001,
    updatedAt: NOW,
    crossCurrency: false,
  };
  const input = [regularRow, longVarOkx, longVarBb, longVarBn];
  const sortCtx = { now: NOW, net: false, priceMode: 'book', staleAfterMs: 30_000, varMetaByKey: res.metaByKey };
  const desc = sortScannerRows(input, { column: 'fundingStability', direction: 'desc' }, sortCtx);
  assert.deepEqual(desc.map(r => `${r.long.exchange}/${r.short.exchange}`), [
    'variational/binance',
    'variational/bybit',
    'variational/okx',
    'binance/bybit',
  ]);
  const asc = sortScannerRows(input, { column: 'fundingStability', direction: 'asc' }, sortCtx);
  assert.deepEqual(asc.map(r => `${r.long.exchange}/${r.short.exchange}`), [
    'variational/okx',
    'variational/bybit',
    'variational/binance',
    'binance/bybit',
  ]);
});

test('scannerHistoryValue 对 Var 行直接返回 missing，后端请求隔离绝不泄漏 variational:*', () => {
  const btcBn = makeQuote('binance', 'BTC');
  const btcBb = makeQuote('bybit', 'BTC');
  const soloBn = makeQuote('binance', 'SOLO');
  const snapshot = makeSnapshot([btcBn, btcBb, soloBn]);

  const varBtcRow = {
    base: 'BTC',
    long: { ...btcBn, exchange: 'variational', symbol: 'BTC-PERP', quoteCurrency: 'USDC' },
    short: btcBn,
    buyPrice: 100,
    sellPrice: 100,
    spreadPercent: Number.NaN,
    netSpreadPercent: Number.NaN,
    fundingSpread8h: 0.0001,
    updatedAt: NOW,
    crossCurrency: true,
  };
  const varSoloRow = {
    base: 'SOLO',
    long: { ...soloBn, exchange: 'variational', symbol: 'SOLO-PERP', quoteCurrency: 'USDC' },
    short: soloBn,
    buyPrice: 10,
    sellPrice: 10,
    spreadPercent: Number.NaN,
    netSpreadPercent: Number.NaN,
    fundingSpread8h: 0.0001,
    updatedAt: NOW,
    crossCurrency: true,
  };

  assert.equal(scannerHistoryValue(varBtcRow, 24, {}, NOW), 'missing');
  assert.equal(isVariationalExchange('variational'), true);
  assert.equal(isVariationalContractKey('variational:BTC-PERP'), true);

  const reqs = [
    { base: 'BTC', longKey: 'variational:BTC-PERP', shortKey: 'binance:BTCUSDT' },
    { base: 'SOLO', longKey: 'variational:SOLO-PERP', shortKey: 'binance:SOLOUSDT' },
  ];
  const { backendPairs, unsupportedExtKeys } = partitionMetricPairsForBackend([varBtcRow, varSoloRow], reqs, snapshot);
  assert.ok(backendPairs.every(p => !isVariationalContractKey(p.longKey) && !isVariationalContractKey(p.shortKey)));
  assert.deepEqual(backendPairs, [{ base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }]);
  assert.deepEqual([...unsupportedExtKeys], ['binance:SOLOUSDT']);

  const merged = mergeEffectiveMetrics({}, {
    'variational:SOLO-PERP': {
      key: 'variational:SOLO-PERP',
      exchange: 'variational',
      symbol: 'SOLO-PERP',
      identity: 'SOLO',
      status: 'ready',
      fetchedAt: NOW,
      volume24h: { value: 100_000, currency: 'USDC', observedAt: NOW, source: 'variational-stats', error: '' },
      openInterest: { value: 50_000, currency: 'USDC', observedAt: NOW, source: 'variational-stats', error: '' },
      error: '',
    },
  }, unsupportedExtKeys);
  assert.equal(merged['variational:SOLO-PERP'].status, 'ready');
  assert.equal(merged['binance:SOLOUSDT'].status, 'unsupported');
});

test('parseVarFundingPreferences 校验非法输入并在 includeVariational=false 时自动清除 onlyVariational', () => {
  assert.deepEqual(parseVarFundingPreferences(null), defaultVarFundingPreferences);
  assert.deepEqual(parseVarFundingPreferences('{bad'), defaultVarFundingPreferences);
  assert.deepEqual(parseVarFundingPreferences({ includeVariational: false, onlyVariational: true, stabilityWindow: '7d', stabilityFilter: 'high' }), {
    version: 1,
    includeVariational: false,
    onlyVariational: false,
    stabilityWindow: '7d',
    stabilityFilter: 'high',
  });
  assert.deepEqual(parseVarFundingPreferences(JSON.stringify({ includeVariational: true, onlyVariational: true, stabilityWindow: '3d', stabilityFilter: 'medium_plus' })), {
    version: 1,
    includeVariational: true,
    onlyVariational: true,
    stabilityWindow: '3d',
    stabilityFilter: 'medium_plus',
  });
  assert.deepEqual(parseVarFundingPreferences({ includeVariational: true, stabilityWindow: '30d', stabilityFilter: 'unknown' }), {
    version: 1,
    includeVariational: true,
    onlyVariational: false,
    stabilityWindow: '24h',
    stabilityFilter: 'all',
  });
});

test('partitionMetricPairsForBackend 排除下架/到期辅助腿且支持按需跳过 Var 辅助配对；缺稳定度 Var 行排序置底；折线符号仅翻转净费差', () => {
  const fooBn = makeQuote('binance', 'FOO');
  const fooDelisting = makeQuote('bybit', 'FOO', { delisting: true });
  const fooDue = makeQuote('okx', 'FOO', { delistingAt: NOW - 1_000 });
  const fooHealthy = makeQuote('hyperliquid', 'FOO', { symbol: 'FOO', quoteCurrency: 'USDC' });

  const varFooRow = {
    base: 'FOO',
    long: { ...fooBn, exchange: 'variational', symbol: 'FOO-PERP', quoteCurrency: 'USDC' },
    short: fooBn,
    buyPrice: 100,
    sellPrice: 100,
    spreadPercent: Number.NaN,
    netSpreadPercent: null,
    fundingSpread8h: 0.0001,
    updatedAt: NOW,
    crossCurrency: true,
  };
  const reqs = [{ base: 'FOO', longKey: 'variational:FOO-PERP', shortKey: 'binance:FOOUSDT' }];

  // 仅有下架/到期的同币种外所时，拒绝选作 helper，记入 unsupportedExtKeys 避免触发后端 400
  const onlyDelistingSnap = makeSnapshot([fooBn, fooDelisting, fooDue]);
  const blocked = partitionMetricPairsForBackend([varFooRow], reqs, onlyDelistingSnap, { now: NOW });
  assert.deepEqual(blocked.backendPairs, []);
  assert.deepEqual([...blocked.unsupportedExtKeys], ['binance:FOOUSDT']);

  // 存在健康外所时，跳过下架腿并选中健康腿
  const mixedSnap = makeSnapshot([fooBn, fooDelisting, fooDue, fooHealthy]);
  const picked = partitionMetricPairsForBackend([varFooRow], reqs, mixedSnap, { now: NOW });
  assert.deepEqual(picked.backendPairs, [{ base: 'FOO', longKey: 'binance:FOOUSDT', shortKey: 'hyperliquid:FOO' }]);
  assert.equal(picked.unsupportedExtKeys.size, 0);

  // 纯历史场景 includeVarHelpers: false 不为 Var 行生成多余辅助配对
  const historyOnly = partitionMetricPairsForBackend([varFooRow], reqs, mixedSnap, { now: NOW, includeVarHelpers: false });
  assert.deepEqual(historyOnly.backendPairs, []);
  assert.equal(historyOnly.unsupportedExtKeys.size, 0);

  // Var 行自身 stability === null 在 fundingStability 升/降序中均置底
  const snap2 = makeSnapshot([
    makeQuote('binance', 'BTC', { fundingRate: 0.0003 }),
    makeQuote('bybit', 'BTC', { fundingRate: 0.0003 }),
  ]);
  const synth = synthesizeVariationalSpreads(
    snap2,
    makeVarView([makeVarItem('BTC', { fundingAnnualized: 0.1095 })]),
    makeStatsView([makeStability('BTC', 'binance', { grade: 'high', meanDiff: 0.25 })]),
    defaultFilters,
    NOW,
  );
  const withStab = synth.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'binance');
  const withoutStab = synth.rows.find(r => r.long.exchange === 'variational' && r.short.exchange === 'bybit');
  const sortCtx = { now: NOW, net: false, priceMode: 'book', staleAfterMs: 30_000, varMetaByKey: synth.metaByKey };
  assert.deepEqual(
    sortScannerRows([withoutStab, withStab], { column: 'fundingStability', direction: 'desc' }, sortCtx).map(r => r.short.exchange),
    ['binance', 'bybit'],
  );
  assert.deepEqual(
    sortScannerRows([withoutStab, withStab], { column: 'fundingStability', direction: 'asc' }, sortCtx).map(r => r.short.exchange),
    ['binance', 'bybit'],
  );

  // buildVarFundingPlotSeries(points, -1) 仅翻转 diffPct，不翻转 varPct/extPct
  const series = buildVarFundingPlotSeries([
    { at: NOW - 900_000, varAnn: 0.12, extAnn: 0.04, diffAnn: -0.08, varSpreadBaseBps: 1, varSpread1kBps: 2, varSpread100kBps: 5, extSpreadBps: 1, extTakerFeeBps: 5 },
    { at: NOW, varAnn: 0.10, extAnn: 0.02, diffAnn: -0.08, varSpreadBaseBps: 1, varSpread1kBps: 2, varSpread100kBps: 5, extSpreadBps: 1, extTakerFeeBps: 5 },
  ], -1);
  assert.ok(series);
  assert.ok(Math.abs(series.rows[0].varPct - 12) < 1e-9);
  assert.ok(Math.abs(series.rows[0].extPct - 4) < 1e-9);
  assert.ok(Math.abs(series.rows[0].diffPct - 8) < 1e-9);
});
