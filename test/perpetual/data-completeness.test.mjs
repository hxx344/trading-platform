import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { createPerpetualMetricsReader } from '../../src/vendor/perpetual-metrics-reader.mjs';
import { createSubscriptions, discoverMarkets, parseMessage } from '../../src/vendor/perpetual-exchanges.mjs';
import { discoverLinearContracts } from '../../src/vendor/perpetual-contracts.mjs';
import { createAdditionalSubscriptions, discoverAdditionalMarkets, parseAdditionalMessage } from '../../src/vendor/perpetual-additional-exchanges.mjs';
import { discoverKrakenMarkets, parseKrakenMessage } from '../../src/vendor/perpetual-kraken.mjs';
import { createInspectionBudget, createPerpetualExecutionService, estimateDepthPair, REST_DEPTH_EXCHANGES } from '../../src/vendor/perpetual-depth.mjs';
import { createPerpetualFeed } from '../../src/monitor/perpetual-feed.ts';
import { normalizedFunding8h } from '../../src/vendor/perpetual-spreads.ts';
import { pairTakerFees, resolveTakerFee } from '../../src/vendor/perpetual-fees.ts';
import {
  LIGHTER_TICKER_MAX_SHARDS, LIGHTER_TICKER_SEND_MS, LIGHTER_TICKER_SHARD_SIZE,
  RH_LIGHTER_TICKER_MAX_SHARDS, RH_LIGHTER_TICKER_SEND_MS, RH_LIGHTER_TICKER_SHARD_SIZE,
} from '../../src/vendor/perpetual-collection-policy.mjs';
import { scannerPairCategory } from '../../web/src/monitor-perpetual/perpetual-scanner.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29, 10, 15, 0);
const jsonRes = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
});

// ---------------------------------------------------------------------------
// Item 1: Lighter / rh-Lighter / Aster OI edge cases + expired-first eviction
// ---------------------------------------------------------------------------
test('Item 1: Lighter invalid price fails closed; Aster symbol mismatch, anti-rejuvenation, 429 backoff & expired-first cache eviction', async () => {
  let now = NOW;
  const readerNoPrice = createPerpetualMetricsReader({
    clock: () => now,
    hostSpacingMs: 0,
    fetchImpl: async () => jsonRes({
      code: 200,
      order_book_details: [{ market_id: 7, symbol: 'NOPE', market_type: 'perp', daily_quote_token_volume: 100, open_interest: 50, mark_price: '', last_trade_price: '0' }],
    }),
  });
  const missingPrice = await readerNoPrice({ exchange: 'lighter', symbol: 'NOPE', base: 'NOPE', rawBase: 'NOPE', quoteCurrency: 'USDC', multiplier: 1, marketId: 7 });
  assert.equal(missingPrice.volume24h.value, 100);
  assert.equal(missingPrice.openInterest.value, null);
  assert.match(missingPrice.openInterest.error, /价格/);

  // Aster: price timestamp older than OI timestamp uses price timestamp (anti-rejuvenation); symbol mismatch fails closed.
  let asterCalls = 0;
  const asterReader = createPerpetualMetricsReader({
    clock: () => now,
    hostSpacingMs: 0,
    fetchImpl: async url => {
      asterCalls++;
      if (url.includes('ticker/24hr')) return jsonRes([
        { symbol: 'SOLUSDT', quoteVolume: '8000', lastPrice: '150', closeTime: now - 1_000 },
        { symbol: 'BADUSDT', quoteVolume: '5000', lastPrice: '10', closeTime: now - 1_000 },
      ]);
      if (url.includes('premiumIndex')) return jsonRes([
        { symbol: 'SOLUSDT', markPrice: '152', time: now - 20_000 },
        { symbol: 'BADUSDT', markPrice: '10', time: now - 1_000 },
      ]);
      if (url.includes('openInterest?symbol=SOLUSDT')) return jsonRes({ symbol: 'SOLUSDT', openInterest: '100', time: now - 2_000 });
      if (url.includes('openInterest?symbol=BADUSDT')) return jsonRes({ symbol: 'WRONGUSDT', openInterest: '100', time: now - 2_000 });
      return jsonRes({}, 404);
    },
  });
  const sol = await asterReader({ exchange: 'aster', symbol: 'SOLUSDT', base: 'SOL', rawBase: 'SOL', quoteCurrency: 'USDT', multiplier: 1 });
  assert.equal(sol.openInterest.value, 15_200);
  assert.equal(sol.openInterest.observedAt, now - 20_000, 'older price timestamp must clamp observedAt');
  await assert.rejects(
    asterReader({ exchange: 'aster', symbol: 'BADUSDT', base: 'BAD', rawBase: 'BAD', quoteCurrency: 'USDT', multiplier: 1 }),
    /不匹配/,
  );

  // Aster 429 on openInterest triggers host backoff without discarding valid 24h volume.
  let rateLimitedCalls = 0;
  const rlReader = createPerpetualMetricsReader({
    clock: () => now,
    hostSpacingMs: 0,
    fetchImpl: async url => {
      rateLimitedCalls++;
      if (url.includes('ticker/24hr')) return jsonRes([{ symbol: 'BTCUSDT', quoteVolume: '1000', lastPrice: '50000', closeTime: now }]);
      if (url.includes('premiumIndex')) return jsonRes([{ symbol: 'BTCUSDT', markPrice: '50000', time: now }]);
      return jsonRes({ msg: 'too many requests' }, 429, { 'retry-after': '90' });
    },
  });
  const rlRes = await rlReader({ exchange: 'aster', symbol: 'BTCUSDT', base: 'BTC', rawBase: 'BTC', quoteCurrency: 'USDT', multiplier: 1 });
  assert.equal(rlRes.volume24h.value, 1000);
  assert.equal(rlRes.openInterest.value, null);
  assert.ok(rlReader.retryAt({ exchange: 'aster', symbol: 'BTCUSDT' }) >= now + 90_000);
  assert.equal(rateLimitedCalls, 2, '429 on openInterest sets host ban and short-circuits queued premiumIndex');

  // Expired-first eviction: hot bulk entry survives when expired per-symbol entries exceed cacheLimit.
  let bulkFetches = 0;
  const evictReader = createPerpetualMetricsReader({
    clock: () => now,
    hostSpacingMs: 0,
    cacheLimit: 4,
    fetchImpl: async url => {
      if (url.includes('ticker/24hr')) {
        bulkFetches++;
        return jsonRes(Array.from({ length: 6 }, (_, i) => ({ symbol: `C${i}USDT`, quoteVolume: '1000', lastPrice: '10', closeTime: now })));
      }
      if (url.includes('premiumIndex')) return jsonRes(Array.from({ length: 6 }, (_, i) => ({ symbol: `C${i}USDT`, markPrice: '10', time: now })));
      const sym = new URL(url).searchParams.get('symbol');
      return jsonRes({ symbol: sym, openInterest: '5', time: now });
    },
  });
  await evictReader({ exchange: 'aster', symbol: 'C0USDT', base: 'C0', rawBase: 'C0', quoteCurrency: 'USDT', multiplier: 1 });
  await evictReader({ exchange: 'aster', symbol: 'C1USDT', base: 'C1', rawBase: 'C1', quoteCurrency: 'USDT', multiplier: 1 });
  now += 310_000; // expire old per-symbol OI entries (5m TTL)
  await evictReader({ exchange: 'aster', symbol: 'C2USDT', base: 'C2', rawBase: 'C2', quoteCurrency: 'USDT', multiplier: 1 });
  const before = bulkFetches;
  await evictReader({ exchange: 'aster', symbol: 'C3USDT', base: 'C3', rawBase: 'C3', quoteCurrency: 'USDT', multiplier: 1 });
  assert.equal(bulkFetches, before, 'fresh bulk ticker/24hr entry must not be evicted before expired per-symbol entries');
  evictReader.stop(); rlReader.stop(); asterReader.stop(); readerNoPrice.stop();
});

// ---------------------------------------------------------------------------
// Item 2: rh-Lighter & Entropy hourly nextFundingAt + expiry + null clearing
// ---------------------------------------------------------------------------
test('Item 2: rh-Lighter and Entropy populate hourly nextFundingAt, clear on null rate, and never fabricate on BBO-only frames', () => {
  const rhMarket = { id: 'rh-lighter:ETH', exchange: 'rh-lighter', symbol: 'ETH', base: 'ETH', marketId: 1, quoteCurrency: 'USDG', fundingIntervalHours: 1 };
  const entMarket = { id: 'entropy:io:NVDA', exchange: 'entropy', symbol: 'io:NVDA', base: 'EQUITY:NVDA', quoteCurrency: 'USDC', fundingIntervalHours: 1, dex: 'io' };
  const expectedNext = Math.floor(NOW / HOUR) * HOUR + HOUR; // 11:00:00Z

  const [rhFunding] = parseAdditionalMessage('rh-lighter', {
    channel: 'market_stats:1', type: 'update/market_stats', timestamp: NOW,
    market_stats: { market_id: 1, symbol: 'ETH', current_funding_rate: '0.0005', best_bid_price: '3000', best_ask_price: '3001' },
  }, [rhMarket], NOW, {});
  assert.equal(rhFunding.nextFundingAt, expectedNext);
  assert.ok(normalizedFunding8h({ ...rhFunding, fundingAt: NOW }, NOW + 1_000) !== null);
  assert.equal(normalizedFunding8h({ ...rhFunding, fundingAt: NOW }, expectedNext + 1_000), null, 'funding must expire past top-of-hour nextFundingAt');

  const [rhNull] = parseAdditionalMessage('rh-lighter', {
    channel: 'market_stats:1', type: 'update/market_stats', timestamp: NOW + 1_000,
    market_stats: { market_id: 1, symbol: 'ETH', current_funding_rate: null },
  }, [rhMarket], NOW + 1_000, {});
  assert.equal(rhNull.fundingRate, null);
  assert.equal(rhNull.nextFundingAt, null);

  const [rhBbo] = parseAdditionalMessage('rh-lighter', {
    channel: 'ticker:1', type: 'update/ticker', timestamp: NOW + 2_000,
    ticker: { last_updated_at: String((NOW + 2_000) * 1_000), b: { price: '3000', size: '5' }, a: { price: '3001', size: '5' } },
  }, [rhMarket], NOW + 2_000, {});
  assert.equal(Object.hasOwn(rhBbo, 'nextFundingAt'), false, 'ticker-only frame must not fabricate nextFundingAt');
  assert.equal(rhBbo.bidSize, 5, 'rh-lighter ticker with omitted ticker.s must be accepted');

  const [entFunding] = parseAdditionalMessage('entropy', {
    channel: 'activeAssetCtx',
    data: { coin: 'io:NVDA', ctx: { funding: '0.0002', markPx: '140', oraclePx: '140' } },
  }, [entMarket], NOW, {});
  assert.equal(entFunding.nextFundingAt, expectedNext);
  assert.ok(normalizedFunding8h({ ...entFunding, fundingAt: NOW }, NOW + 1_000) !== null);
  assert.equal(normalizedFunding8h({ ...entFunding, fundingAt: NOW }, expectedNext + 1_000), null);

  const [entBbo] = parseAdditionalMessage('entropy', {
    channel: 'bbo',
    data: { coin: 'io:NVDA', time: NOW + 1_000, bbo: [{ px: '139.9', sz: '10' }, { px: '140.1', sz: '10' }] },
  }, [entMarket], NOW + 1_000, {});
  assert.equal(Object.hasOwn(entBbo, 'nextFundingAt'), false);
});

// ---------------------------------------------------------------------------
// Item 3: identityVerified fail-closed across all venues + scanner category
// ---------------------------------------------------------------------------
test('Item 3: all crypto venues emit fail-closed identityVerified and render as crypto instead of unknown while RWA/unverified stay false', async () => {
  const bybit = await discoverLinearContracts('bybit', {
    now: NOW,
    fetchImpl: async () => jsonRes({
      retCode: 0,
      result: {
        nextPageCursor: '',
        list: [
          { symbol: 'HYPEUSDT', baseCoin: 'HYPE', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', symbolType: '', fundingInterval: 480 },
          { symbol: 'INNOVUSDT', baseCoin: 'INNOV', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', symbolType: 'innovation', fundingInterval: 480 },
          { symbol: 'MISSINGUSDT', baseCoin: 'MISSING', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', fundingInterval: 480 },
          { symbol: 'NVDAUSDT', baseCoin: 'NVDA', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'NVDA', fundingInterval: 480 },
          { symbol: 'SPYUSDT', baseCoin: 'SPY', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', symbolType: 'ETF', marketRegion: 'US', underlyingTicker: 'SPY', fundingInterval: 480 },
          { symbol: 'XAUUSDT', baseCoin: 'XAU', quoteCoin: 'USDT', settleCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', symbolType: 'commodity', fundingInterval: 480 },
        ],
      },
    }),
  });
  const bySym = list => new Map(list.map(m => [m.symbol, m]));
  const bb = bySym(bybit);
  assert.equal(bb.get('HYPEUSDT').identityVerified, true);
  assert.equal(bb.get('INNOVUSDT').identityVerified, true);
  assert.equal(bb.get('MISSINGUSDT').identityVerified, false, 'missing symbolType fails closed');
  assert.equal(bb.get('NVDAUSDT').identityVerified, false);
  assert.equal(bb.get('XAUUSDT').identityVerified, false);
  // Item 4 check on Bybit fees too:
  assert.equal(bb.get('NVDAUSDT').takerFeeRate, 0.00055);
  assert.equal(bb.get('SPYUSDT').takerFeeRate, 0.00055);
  assert.equal(bb.get('INNOVUSDT').takerFeeRate, 0.0011);
  assert.equal(bb.get('XAUUSDT').takerFeeRate, null);
  assert.equal(bb.get('MISSINGUSDT').takerFeeRate, null, 'missing symbolType fails closed on fee rate too');

  const gate = await discoverLinearContracts('gate', {
    now: NOW,
    fetchImpl: async () => jsonRes([
      { name: 'ENA_USDT', type: 'direct', status: 'trading', contract_type: '', is_pre_market: false, quanto_multiplier: '1', funding_interval: 14400 },
      { name: 'PUMP_USDT', type: 'direct', status: 'trading', contract_type: 'crypto', is_pre_market: false, quanto_multiplier: '1', funding_interval: 14400 },
      { name: 'NOFIELD_USDT', type: 'direct', status: 'trading', is_pre_market: false, quanto_multiplier: '1', funding_interval: 14400 },
      { name: 'PRE_USDT', type: 'direct', status: 'trading', contract_type: 'crypto', is_pre_market: true, quanto_multiplier: '1', funding_interval: 14400 },
      { name: 'EDGE_USDT', type: 'direct', status: 'trading', contract_type: 'crypto', is_pre_market: false, quanto_multiplier: '1', funding_interval: 14400 },
    ]),
  });
  const gt = bySym(gate);
  assert.equal(gt.get('ENA_USDT').identityVerified, true);
  assert.equal(gt.get('PUMP_USDT').identityVerified, true);
  assert.equal(gt.get('NOFIELD_USDT').identityVerified, false);
  assert.equal(gt.get('PRE_USDT').identityVerified, false);
  assert.equal(gt.get('EDGE_USDT').identityVerified, false, 'isolated EDGE must stay unverified');

  const okx = await discoverMarkets('okx', {
    now: NOW,
    fetchImpl: async () => jsonRes({
      code: '0',
      data: [
        { instId: 'ARB-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: 'ARB', ctVal: '10', ctMult: '1', instCategory: '1', ruleType: 'normal', groupId: '4' },
        { instId: 'PRE-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: 'PRE', ctVal: '1', ctMult: '1', instCategory: '1', ruleType: 'pre_market', groupId: '4' },
        { instId: 'NOCAT-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: 'NOCAT', ctVal: '1', ctMult: '1', ruleType: 'normal', groupId: '4' },
        { instId: 'NVDA-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: 'NVDA', ctVal: '1', ctMult: '1', instCategory: '3', ruleType: 'normal', groupId: '4' },
      ],
    }),
  });
  const ox = bySym(okx);
  assert.equal(ox.get('ARB-USDT-SWAP').identityVerified, true);
  assert.equal(ox.get('PRE-USDT-SWAP').identityVerified, false);
  assert.equal(ox.get('NOCAT-USDT-SWAP').identityVerified, false);
  assert.equal(ox.get('NVDA-USDT-SWAP').identityVerified, false);

  const bitget = await discoverMarkets('bitget', {
    now: NOW,
    fetchImpl: async url => jsonRes({
      code: '00000',
      data: url.includes('USDT')
        ? [
            { symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', symbolStatus: 'normal', symbolType: 'perpetual', isRwa: 'NO', takerFeeRate: '0.0006', fundInterval: '8' },
            { symbol: 'MISSINGUSDT', baseCoin: 'MISSING', quoteCoin: 'USDT', symbolStatus: 'normal', symbolType: 'perpetual', takerFeeRate: '0.0006', fundInterval: '8' },
          ]
        : [{ symbol: 'BTCPERP', baseCoin: 'BTC', quoteCoin: 'USDC', symbolStatus: 'normal', symbolType: 'perpetual', isRwa: 'NO', takerFeeRate: '0.0006', fundInterval: '8' }],
    }),
  });
  const bg = bySym(bitget);
  assert.equal(bg.get('BTCUSDT').identityVerified, true);
  assert.equal(bg.get('BTCPERP').identityVerified, true);
  assert.equal(bg.get('MISSINGUSDT').identityVerified, false);

  const aster = await discoverMarkets('aster', {
    now: NOW,
    fetchImpl: async url => url.includes('fundingInfo')
      ? jsonRes([{ symbol: 'ETHUSDT', fundingIntervalHours: 8 }])
      : jsonRes({
          symbols: [
            { symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [] },
            { symbol: 'AIUSDT', baseAsset: 'AI', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [] },
            { symbol: 'STKUSDT', baseAsset: 'STK', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', symbolType: 1, underlyingSubType: ['Stock'] },
          ],
        }),
  });
  const as = bySym(aster);
  assert.equal(as.get('ETHUSDT').identityVerified, true);
  assert.equal(as.get('AIUSDT').identityVerified, false);
  assert.equal(as.get('STKUSDT').identityVerified, false);

  const hl = await discoverMarkets('hyperliquid', {
    now: NOW,
    fetchImpl: async () => jsonRes({ universe: [{ name: 'ENA' }, { name: 'PUMP' }, { name: 'DEAD', isDelisted: true }] }),
  });
  assert.equal(bySym(hl).get('ENA').identityVerified, true);

  const lighter = await discoverMarkets('lighter', {
    now: NOW,
    fetchImpl: async () => jsonRes({
      code: 200,
      order_book_details: [
        { symbol: 'ZEC', market_id: 1, status: 'active', market_type: 'perp', funding_premium_multiplier: 100 },
        { symbol: 'AI', market_id: 2, status: 'active', market_type: 'perp', funding_premium_multiplier: 100 },
        { symbol: 'XAU', market_id: 3, status: 'active', market_type: 'perp', funding_premium_multiplier: 50 },
        { symbol: 'PRE', market_id: 4, status: 'active', market_type: 'perp', funding_premium_multiplier: 1 },
      ],
    }),
  });
  const lt = bySym(lighter);
  assert.equal(lt.get('ZEC').identityVerified, true);
  assert.equal(lt.get('AI').identityVerified, false);
  assert.equal(lt.get('XAU').identityVerified, false);
  assert.equal(lt.get('PRE').identityVerified, false);

  const rh = await discoverAdditionalMarkets('rh-lighter', {
    now: NOW,
    fetchImpl: async () => jsonRes({
      code: 200,
      order_book_details: [
        { symbol: 'ETH', market_id: 1, status: 'active', market_type: 'perp', funding_premium_multiplier: 100, multiplier: 1, quote_multiplier: 1 },
        { symbol: 'BTC', market_id: 4, status: 'active', market_type: 'perp', funding_premium_multiplier: 100, multiplier: 10, quote_multiplier: 1 },
        { symbol: 'OPENAI', market_id: 2, status: 'active', market_type: 'perp', funding_premium_multiplier: 1, multiplier: 1, quote_multiplier: 1 },
        { symbol: 'MYSTERY', market_id: 3, status: 'active', market_type: 'perp', funding_premium_multiplier: 100, multiplier: 1, quote_multiplier: 1 },
      ],
    }),
  });
  const rhMap = bySym(rh);
  assert.equal(rhMap.get('ETH').identityVerified, true);
  assert.equal(rhMap.get('BTC').identityVerified, false, 'rh-lighter non-1 multiplier must fail closed');
  assert.equal(rhMap.get('OPENAI').identityVerified, false);
  assert.equal(rhMap.get('MYSTERY').identityVerified, false);

  // Kraken isolated contract fails closed while standard linear contract verifies.
  const kraken = await discoverKrakenMarkets({
    now: NOW,
    fetchImpl: async () => jsonRes({
      result: 'success',
      instruments: [
        { symbol: 'PF_XBTUSD', type: 'flexible_futures', tradeable: true, isExpired: false, tradfi: false, pair: 'XBT:USD', base: 'XBT', quote: 'USD', contractSize: 1, category: 'Layer 1' },
        { symbol: 'PF_WEIRDUSD', type: 'flexible_futures', tradeable: true, isExpired: false, tradfi: false, pair: 'WEIRD:USD', base: 'WEIRD', quote: 'USD', contractSize: 1, category: 'Forex' },
      ],
    }),
  });
  const kr = bySym(kraken);
  assert.equal(kr.get('PF_XBTUSD').identityVerified, true);
  assert.equal(kr.get('PF_WEIRDUSD').identityVerified, false);
  const [krUpdate] = parseKrakenMessage({ feed: 'ticker', tag: 'perpetual', product_id: 'PF_XBTUSD', pair: 'XBT:USD', time: NOW, bid: 90000, bid_size: 2, ask: 90001, ask_size: 2 }, kraken, NOW, {});
  assert.equal(krUpdate.assetClass, 'crypto');
  assert.equal(krUpdate.identityVerified, true);
  assert.ok(krUpdate.identitySource);

  // End-to-end scannerPairCategory check: Gate + Hyperliquid ENA -> 'crypto', unverified pair -> 'unknown', equity -> 'equity'.
  const [hlUpdate] = parseMessage('hyperliquid', { channel: 'bbo', data: { coin: 'ENA', time: NOW, bbo: [{ px: '0.5', sz: '100' }, { px: '0.501', sz: '100' }] } }, hl, NOW, {});
  const [rhUpdate] = parseAdditionalMessage('rh-lighter', { channel: 'market_stats:1', type: 'update/market_stats', timestamp: NOW, market_stats: { market_id: 1, symbol: 'ETH', current_funding_rate: '0.0001' } }, rh, NOW, {});
  assert.equal(hlUpdate.identityVerified, true);
  assert.equal(rhUpdate.identityVerified, true);
  assert.equal(scannerPairCategory({ long: gt.get('ENA_USDT'), short: hlUpdate }), 'crypto');
  assert.equal(scannerPairCategory({ long: bb.get('MISSINGUSDT'), short: hlUpdate }), 'unknown');
  assert.equal(scannerPairCategory({ long: bb.get('NVDAUSDT'), short: bb.get('SPYUSDT') }), 'equity');
});

// ---------------------------------------------------------------------------
// Item 4: Binance USD1 & Bybit stock/ETF fees with account override priority
// ---------------------------------------------------------------------------
test('Item 4: Binance USD1 and Bybit TradFi stock/ETF resolve public fees while non-crypto USD1 stays null and account overrides win', () => {
  const btcUsd1 = { exchange: 'binance', symbol: 'BTCUSD1', base: 'BTC', quoteCurrency: 'USD1' };
  const spyBybit = { exchange: 'bybit', symbol: 'SPYUSDT', base: 'EQUITY:SPY', quoteCurrency: 'USDT', takerFeeSource: 'bybit-standard', takerFeeRate: 0.00055, takerFeeAt: NOW };
  const rhSpy = { exchange: 'rh-lighter', symbol: 'SPY', base: 'EQUITY:SPY', quoteCurrency: 'USDG', takerFeeSource: 'rh-lighter-standard', takerFeeRate: 0, takerFeeAt: NOW };
  assert.equal(resolveTakerFee(btcUsd1, {}, NOW).percent, 0.04);
  assert.equal(resolveTakerFee({ ...btcUsd1, base: 'EQUITY:SPCX' }, {}, NOW).percent, null);
  assert.equal(resolveTakerFee(spyBybit, {}, NOW).percent, 0.055);
  assert.ok(Math.abs(pairTakerFees({ long: spyBybit, short: rhSpy }, {}, NOW).roundTripPercent - 0.11) < 1e-12);
  assert.ok(Math.abs(pairTakerFees({ long: spyBybit, short: rhSpy }, { bybit: 0.02 }, NOW).roundTripPercent - 0.04) < 1e-12);
});

// ---------------------------------------------------------------------------
// Item 5: Lighter / rh-Lighter background REST depth vs manual WS depth
// ---------------------------------------------------------------------------
test('Item 5: Lighter & rh-Lighter background REST orderBookOrders validates/aggregates with 0 WS sockets; manual depth keeps WS & ignores bg cache', async () => {
  assert.equal(REST_DEPTH_EXCHANGES.has('lighter'), true);
  assert.equal(REST_DEPTH_EXCHANGES.has('rh-lighter'), true);

  let now = NOW;
  let restCalls = 0;
  let wsOpens = 0;
  let restPayload = () => jsonRes({
    code: 200,
    bids: [
      { market_index: 1, price: '100', remaining_base_amount: '5' },
      { market_index: 1, price: '100', remaining_base_amount: '3' },
      { market_index: 1, price: '99.5', remaining_base_amount: '10' },
    ],
    asks: [
      { market_index: 1, price: '100.5', remaining_base_amount: '4' },
      { market_index: 1, price: '101', remaining_base_amount: '6' },
    ],
  });

  class FakeDepthWs {
    constructor(url) {
      this.url = url;
      wsOpens++;
      this.handlers = new Map();
      setTimeout(() => this.emit('open'), 0);
    }
    on(event, fn) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]); }
    emit(event, arg) { for (const fn of this.handlers.get(event) ?? []) fn(arg); }
    send(text) {
      const msg = JSON.parse(text);
      if (msg.type === 'subscribe' && msg.channel === 'order_book/1') {
        setTimeout(() => this.emit('message', JSON.stringify({
          channel: 'order_book:1',
          type: 'subscribed/order_book',
          timestamp: now,
          order_book: {
            bids: [{ price: '100.1', size: '50' }],
            asks: [{ price: '100.2', size: '50' }],
          },
        })), 0);
      }
    }
    terminate() {}
  }

  const ltQuote = { exchange: 'lighter', symbol: 'ETH', base: 'ETH', quoteCurrency: 'USDC', multiplier: 1, comparable: true, historyIdentity: 'lighter:ETH:v1' };
  const rhQuote = { exchange: 'rh-lighter', symbol: 'SPY', base: 'EQUITY:SPY', quoteCurrency: 'USDG', multiplier: 1, comparable: true, historyIdentity: 'rh-lighter:SPY:v1' };
  const markets = new Map([
    ['lighter:ETH', { ...ltQuote, marketId: 1 }],
    ['rh-lighter:SPY', { ...rhQuote, marketId: 1 }],
  ]);
  const manualBudget = createInspectionBudget({ clock: () => now, spacingMs: 0, maxPerMinute: 20 });
  const bgBudget = createInspectionBudget({ clock: () => now, spacingMs: 0, maxPerMinute: 20 });
  const service = createPerpetualExecutionService({
    clock: () => now,
    budget: manualBudget,
    backgroundBudget: bgBudget,
    WebSocketImpl: FakeDepthWs,
    getQuote: (ex, sym) => (ex === 'lighter' ? ltQuote : ex === 'rh-lighter' ? rhQuote : undefined),
    getMarket: (ex, sym) => markets.get(`${ex}:${sym}`) ?? null,
    fetchImpl: async url => {
      restCalls++;
      assert.match(url, /\/api\/v1\/orderBookOrders\?market_id=1&limit=250$/);
      return restPayload(url);
    },
  });

  try {
    // 1) Background REST succeeds with omitted timestamp fallback, price aggregation, and 0 WS opens.
    const [ltBg] = await service.backgroundBooks([{ exchange: 'lighter', symbol: 'ETH', identity: ltQuote.historyIdentity }]);
    assert.equal(wsOpens, 0);
    assert.equal(restCalls, 1);
    assert.equal(ltBg.transport, 'rest');
    assert.equal(ltBg.sourceTime, now);
    assert.deepEqual(ltBg.bids, [[100, 8], [99.5, 10]]);
    assert.deepEqual(ltBg.asks, [[100.5, 4], [101, 6]]);

    // 2) Manual books() MUST NOT reuse 250-order bgBooks cache; it opens one-shot WS order_book/1.
    const [ltManual] = await service.books([{ exchange: 'lighter', symbol: 'ETH', identity: ltQuote.historyIdentity }]);
    assert.equal(wsOpens, 1);
    assert.equal(ltManual.transport, 'ws');
    assert.deepEqual(ltManual.bids, [[100.1, 50]]);

    // 3) Failure paths on rh-lighter background REST: crossed book, market_index mismatch, stale explicit timestamp, and 20558 rate limit.
    restPayload = () => jsonRes({
      code: 200,
      bids: [{ market_index: 1, price: '101', remaining_base_amount: '5' }],
      asks: [{ market_index: 1, price: '100', remaining_base_amount: '5' }],
    });
    const [crossed] = await service.backgroundBooks([{ exchange: 'rh-lighter', symbol: 'SPY', identity: rhQuote.historyIdentity }]);
    assert.match(crossed.reason, /倒挂/);

    now += 15_000;
    restPayload = () => jsonRes({
      code: 200,
      bids: [{ market_index: 99, price: '99', remaining_base_amount: '5' }],
      asks: [{ market_index: 1, price: '100', remaining_base_amount: '5' }],
    });
    const [mismatch] = await service.backgroundBooks([{ exchange: 'rh-lighter', symbol: 'SPY', identity: rhQuote.historyIdentity }]);
    assert.match(mismatch.reason, /不一致/);

    now += 15_000;
    restPayload = () => jsonRes({
      code: 200,
      timestamp: now - 600_000,
      bids: [{ market_index: 1, price: '99', remaining_base_amount: '5' }],
      asks: [{ market_index: 1, price: '100', remaining_base_amount: '5' }],
    });
    const [stale] = await service.backgroundBooks([{ exchange: 'rh-lighter', symbol: 'SPY', identity: rhQuote.historyIdentity }]);
    assert.equal(stale.sourceTime, now - 600_000, 'explicit stale timestamp must be preserved rather than rejuvenated with receivedAt');
    const fx = { baseCurrency: 'USDT', generatedAt: now, staleAfterMs: 180_000, rates: { USDG: { bid: 1, ask: 1, at: now, source: 'fixture' }, USDT: { bid: 1, ask: 1, at: now, source: 'fixture' } } };
    const staleEst = estimateDepthPair(stale, { ...stale, sourceTime: now }, 100, fx, now);
    assert.equal(staleEst.complete, false);
    assert.ok(staleEst.reasons.some(r => /超过 10 秒/.test(r)));

    now += 15_000;
    restPayload = () => jsonRes({
      code: 200,
      timestamp: now + 60_000,
      bids: [{ market_index: 1, price: '99', remaining_base_amount: '5' }],
      asks: [{ market_index: 1, price: '100', remaining_base_amount: '5' }],
    });
    const [future] = await service.backgroundBooks([{ exchange: 'rh-lighter', symbol: 'SPY', identity: rhQuote.historyIdentity }]);
    assert.equal(future.sourceTime, null, 'explicit future timestamp must fail closed to null');

    now += 15_000;
    restPayload = () => jsonRes({ code: 20558, message: 'rate limit' });
    const [rl] = await service.backgroundBooks([{ exchange: 'rh-lighter', symbol: 'SPY', identity: rhQuote.historyIdentity }]);
    assert.match(rl.reason, /20558/);
    assert.ok(service.metrics().background.blockedUntil >= now + 60_000);
  } finally {
    service.stop();
    manualBudget.stop();
    bgBudget.stop();
  }
});

// ---------------------------------------------------------------------------
// Item 6: Auxiliary ticker sharding, throttling, isolation & anti-regression
// ---------------------------------------------------------------------------
test('Item 6: Lighter & rh-Lighter ticker subscriptions shard/throttle/prioritize cleanly and rh-lighter keeps afterSnapshot', () => {
  const mkList = (exchange, count) => [
    { id: `${exchange}:UNCOMP`, exchange, symbol: 'UNCOMP', base: 'UNCOMP', marketId: 999, comparable: false },
    ...Array.from({ length: count }, (_, i) => ({
      id: `${exchange}:T${i}`, exchange, symbol: `T${i}`, base: i === count - 1 ? 'BTC' : i === count - 2 ? 'EQUITY:SPY' : `T${i}`,
      marketId: i + 1, comparable: true, quoteCurrency: exchange === 'lighter' ? 'USDC' : 'USDG',
    })),
  ];
  const ltSpecs = createSubscriptions('lighter', mkList('lighter', 200));
  const ltPrimary = ltSpecs.filter(s => !s.auxiliary);
  const ltAux = ltSpecs.filter(s => s.auxiliary);
  assert.equal(ltPrimary.length, 1);
  assert.equal(ltAux.length, LIGHTER_TICKER_MAX_SHARDS);
  assert.ok(ltAux.every(s => s.subscribe.length <= LIGHTER_TICKER_SHARD_SIZE && s.sendIntervalMs === LIGHTER_TICKER_SEND_MS));
  // Priority bases (BTC, EQUITY:SPY) must land in the very first shard and uncomparable contracts are excluded.
  const firstChannels = ltAux[0].subscribe.map(m => m.channel);
  assert.ok(firstChannels.includes('ticker/200') && firstChannels.includes('ticker/199'));
  assert.equal(ltAux.some(s => s.subscribe.some(m => m.channel === 'ticker/999')), false);
  for (let i = 1; i < ltAux.length; i++) {
    assert.ok(ltAux[i].startDelayMs > ltAux[i - 1].startDelayMs, 'auxiliary shards must start serially staggered');
  }

  const rhSpecs = createAdditionalSubscriptions('rh-lighter', mkList('rh-lighter', 90));
  assert.equal(rhSpecs[0].poll.afterSnapshot, 'subscribed/market_stats');
  const rhAux = rhSpecs.filter(s => s.auxiliary);
  assert.equal(rhAux.length, RH_LIGHTER_TICKER_MAX_SHARDS);
  assert.ok(rhAux.every(s => s.subscribe.length <= RH_LIGHTER_TICKER_SHARD_SIZE && s.sendIntervalMs === RH_LIGHTER_TICKER_SEND_MS));
});

test('Item 6: auxiliary ticker patches L1 sizes, protects active crypto from market_stats lag, preserves equityEvidence, survives quiet periods & isolates 429', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const sockets = [];
  class FakeWs {
    readyState = 0; binaryType = 'blob'; sent = []; closed = false;
    listeners = new Map();
    constructor(url) {
      this.url = url;
      sockets.push(this);
      setTimeout(() => { if (!this.closed) { this.readyState = 1; this.emit('open'); } }, 0);
    }
    addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    emit(type, data) { for (const fn of this.listeners.get(type) ?? []) fn({ data }); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; this.readyState = 3; }
  }

  const markets = [
    { id: 'rh-lighter:ETH', exchange: 'rh-lighter', symbol: 'ETH', base: 'ETH', marketId: 1, quoteCurrency: 'USDG', comparable: true, identityVerified: true, fundingIntervalHours: 1 },
    { id: 'rh-lighter:SPY', exchange: 'rh-lighter', symbol: 'SPY', base: 'EQUITY:SPY', marketId: 2, quoteCurrency: 'USDG', comparable: true, identityVerified: false, fundingIntervalHours: 1 },
  ];
  let venueState = null;
  let lastEthBookTime = null;
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'rh-lighter', name: 'rh-Lighter', kind: 'dex' }],
    discover: async () => markets,
    WebSocketImpl: FakeWs,
    observationIntervalMs: 0,
    retryMs: 50,
  });
  t.after(feed.subscribe(e => {
    if (e.type === 'venues') venueState = e.venues[0];
    if (e.type === 'quotes') {
      const idx = e.quotes.findIndex(q => q.exchange === 'rh-lighter' && q.symbol === 'ETH');
      if (idx >= 0) lastEthBookTime = e.bookTimes[idx];
    }
  }));
  await settle();
  const tick = ms => t.mock.timers.tick(ms);
  tick(0);
  const primary = sockets[0];
  assert.deepEqual(primary.sent, [{ type: 'subscribe', channel: 'market_stats/all' }]);

  // Primary delivers market_stats for ETH and EQUITY:SPY (prices only, no bidSize/askSize).
  primary.emit('message', {
    channel: 'market_stats:all', type: 'subscribed/market_stats', timestamp: Date.now(),
    market_stats: {
      1: { market_id: 1, symbol: 'ETH', best_bid_price: '3000', best_ask_price: '3001', current_funding_rate: '0.0002' },
      2: { market_id: 2, symbol: 'SPY', best_bid_price: '500', best_ask_price: '500.5', index_price: '500.2', current_funding_rate: '0.0001' },
    },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize ?? null, null);
  assert.equal(feed.quote('rh-lighter', 'SPY')?.bidSize ?? null, null);

  // Advance past startDelayMs so auxiliary ticker shard connects and subscribes.
  tick(3_000);
  assert.equal(sockets.length, 2);
  const aux = sockets[1];
  tick(1_000);
  assert.ok(aux.sent.some(m => m.channel === 'ticker/1'));
  assert.ok(aux.sent.some(m => m.channel === 'ticker/2'));

  // 1) Cold subscribed/ticker with older last_updated_at still patches bidSize/askSize when prices match,
  //    AND must NOT block a fresh primary market_stats price update arriving 100ms later (P1-3).
  aux.emit('message', {
    channel: 'ticker:1', type: 'subscribed/ticker', timestamp: Date.now(),
    ticker: { last_updated_at: String((Date.now() - 120_000) * 1_000), b: { price: '3000', size: '12' }, a: { price: '3001', size: '15' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize, 12);
  assert.equal(feed.quote('rh-lighter', 'ETH')?.askSize, 15);
  tick(100);
  primary.emit('message', {
    channel: 'market_stats:all', type: 'update/market_stats', timestamp: Date.now(),
    market_stats: { 1: { market_id: 1, symbol: 'ETH', best_bid_price: '3000.5', best_ask_price: '3001.5', current_funding_rate: '0.0002' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3000.5, 'cold subscribed/ticker must not block immediate primary price update');

  // 2) Equity ticker patches bidSize/askSize on exact price match WITHOUT altering equityEvidence or bid/ask when price differs.
  const spyBefore = feed.quote('rh-lighter', 'SPY');
  aux.emit('message', {
    channel: 'ticker:2', type: 'subscribed/ticker', timestamp: Date.now(),
    ticker: { last_updated_at: String(Date.now() * 1_000), b: { price: '500', size: '20' }, a: { price: '500.5', size: '25' } },
  });
  const spyAfterMatch = feed.quote('rh-lighter', 'SPY');
  assert.equal(spyAfterMatch.bidSize, 20);
  assert.equal(spyAfterMatch.askSize, 25);
  assert.deepEqual(spyAfterMatch.equityEvidence, spyBefore.equityEvidence);
  // Different price on equity aux must NOT overwrite primary equity bid/ask!
  aux.emit('message', {
    channel: 'ticker:2', type: 'update/ticker', timestamp: Date.now() + 100,
    ticker: { last_updated_at: String((Date.now() + 100) * 1_000), b: { price: '505', size: '9' }, a: { price: '506', size: '9' } },
  });
  assert.equal(feed.quote('rh-lighter', 'SPY')?.bid, 500);

  // 3) Active crypto update/ticker advances price & size, and a lagging market_stats/all within 1.5s cannot regress it.
  tick(200);
  aux.emit('message', {
    channel: 'ticker:1', type: 'update/ticker', timestamp: Date.now(),
    ticker: { last_updated_at: String(Date.now() * 1_000), b: { price: '3002', size: '18' }, a: { price: '3003', size: '22' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3002);
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize, 18);
  tick(300);
  primary.emit('message', {
    channel: 'market_stats:all', type: 'update/market_stats', timestamp: Date.now(),
    market_stats: { 1: { market_id: 1, symbol: 'ETH', best_bid_price: '3000', best_ask_price: '3001', current_funding_rate: '0.0002' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3002, 'lagging market_stats/all within 1.5s must not regress active ticker BBO');
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize, 18);

  // 4) Quiet aux shard (>45s with only primary traffic and aux pings) must NOT be killed by idle watchdog.
  for (let i = 0; i < 6; i++) {
    tick(10_000);
    primary.emit('message', {
      channel: 'market_stats:all', type: 'subscribed/market_stats', timestamp: Date.now(),
      market_stats: { 1: { market_id: 1, symbol: 'ETH', best_bid_price: '3002', best_ask_price: '3003', current_funding_rate: '0.0002' } },
    });
    aux.emit('message', { type: 'pong' });
  }
  assert.equal(aux.closed, false, 'quiet auxiliary ticker shard must not be disconnected for quote inactivity');

  // 5) Auxiliary 20558 rate limit (even without "rate limit" text in message) preserves error code, clears bidSize/askSize,
  //    keeps primary book liveness (isBookLive + bookTimes) intact right after aux updates BBO (no primary frame in between),
  //    applies >=120s host backoff, and never impacts primary online/error/reconnects.
  tick(200);
  aux.emit('message', {
    channel: 'ticker:1', type: 'update/ticker', timestamp: Date.now(),
    ticker: { last_updated_at: String(Date.now() * 1_000), b: { price: '3002.5', size: '19' }, a: { price: '3003.5', size: '21' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3002.5);
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize, 19);
  const reconnectsBefore = venueState?.reconnects ?? 0;
  assert.equal(feed.isBookLive('rh-lighter:ETH'), true);
  aux.emit('message', { channel: 'error', error: { code: 20558, message: 'quota exceeded' } });
  assert.equal(aux.closed, true);
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bidSize ?? null, null, 'aux disconnect must clear stale bidSize');
  assert.equal(feed.quote('rh-lighter', 'ETH')?.askSize ?? null, null, 'aux disconnect must clear stale askSize');
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3002.5, 'aux-updated price remains intact while primary stays live');
  assert.equal(feed.isBookLive('rh-lighter:ETH'), true, 'P1-1: aux disconnect right after aux BBO update must never drop primary book liveness');
  assert.ok(Array.isArray(lastEthBookTime), 'P1-1: bookTimes must stay valid while primary is live');
  assert.match(String(venueState?.lastProtocolError), /20558[\s\S]*quota exceeded/, 'P2-3: numeric error code & upstream message preserved');
  assert.equal(venueState?.online, true);
  assert.equal(venueState?.error, null);
  assert.equal(venueState?.reconnects, reconnectsBefore);
  for (let i = 0; i < 11; i++) {
    tick(10_000);
    primary.emit('message', {
      channel: 'market_stats:all', type: 'subscribed/market_stats', timestamp: Date.now(),
      market_stats: { 1: { market_id: 1, symbol: 'ETH', best_bid_price: '3002.5', best_ask_price: '3003.5', current_funding_rate: '0.0002' } },
    });
  }
  assert.equal(sockets.length, 2, 'host backoff must hold off aux reconnect for at least 120s while primary stays live');
  for (let i = 0; i < 2; i++) {
    tick(10_000);
    primary.emit('message', {
      channel: 'market_stats:all', type: 'subscribed/market_stats', timestamp: Date.now(),
      market_stats: { 1: { market_id: 1, symbol: 'ETH', best_bid_price: '3002.5', best_ask_price: '3003.5', current_funding_rate: '0.0002' } },
    });
  }
  assert.equal(sockets.length, 3, 'aux reconnects cleanly after host backoff expires');
  assert.equal(primary.closed, false, 'primary socket remained undisturbed throughout aux rate-limit backoff');

  // 6) Primary disconnect immediately invalidates book liveness even right after reconnected aux2 pushes a fresh BBO (P1-1 reverse check).
  const aux2 = sockets[2];
  assert.equal(aux2.closed, false);
  tick(200);
  aux2.emit('message', {
    channel: 'ticker:1', type: 'update/ticker', timestamp: Date.now(),
    ticker: { last_updated_at: String(Date.now() * 1_000), b: { price: '3004', size: '14' }, a: { price: '3005', size: '16' } },
  });
  assert.equal(feed.quote('rh-lighter', 'ETH')?.bid, 3004);
  assert.equal(feed.isBookLive('rh-lighter:ETH'), true);
  primary.listeners.get('close')[0]({ code: 1006, reason: 'drop' });
  assert.equal(feed.isBookLive('rh-lighter:ETH'), false, 'P1-1: primary disconnect must drop isBookLive even right after aux2 BBO update');
});

test('Item 6 review fixes: mainnet Lighter cold snapshot anti-rejuvenation, single-side withdrawal anti-cross, & multi-shard host backoff with staggered reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const sockets = [];
  class FakeWs {
    readyState = 0; binaryType = 'blob'; sent = []; closed = false; openedAt = Date.now();
    listeners = new Map();
    constructor(url) {
      this.url = url;
      sockets.push(this);
      setTimeout(() => { if (!this.closed) { this.readyState = 1; this.emit('open'); } }, 0);
    }
    addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    emit(type, data) { for (const fn of this.listeners.get(type) ?? []) fn({ data }); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; this.readyState = 3; }
  }

  // 90 markets -> 1 primary + 3 auxiliary shards on mainnet Lighter (40 + 40 + 10).
  const markets = Array.from({ length: 90 }, (_, i) => ({
    id: `lighter:M${i}`, exchange: 'lighter', symbol: `M${i}`, base: i === 0 ? 'BTC' : `M${i}`,
    marketId: i + 1, quoteCurrency: 'USDC', comparable: true, identityVerified: true, fundingIntervalHours: 1,
  }));
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'lighter', name: 'Lighter', kind: 'dex' }],
    discover: async () => markets,
    WebSocketImpl: FakeWs,
    observationIntervalMs: 0,
    retryMs: 50,
  });
  t.after(feed.subscribe(() => {}));
  await settle();
  const tick = ms => t.mock.timers.tick(ms);
  const keepPrimary = (primary, bid = '100', ask = '101') => {
    primary.emit('message', {
      channel: 'market_stats:all', type: 'subscribed/market_stats', timestamp: Date.now(),
      market_stats: {
        1: { market_id: 1, symbol: 'M0', best_bid_price: bid, best_ask_price: ask, current_funding_rate: '0.0001' },
        2: { market_id: 2, symbol: 'M1', best_bid_price: '50', best_ask_price: '51', current_funding_rate: '0.0001' },
      },
    });
  };

  tick(0);
  const primary = sockets[0];
  keepPrimary(primary, '100', '101');

  // Shard 1 opens at t=2s.
  tick(2_100);
  assert.equal(sockets.length, 2);
  const shard1 = sockets[1];

  // P1-3: Mainnet Lighter cold subscribed/ticker (outer timestamp=now, inner last_updated_at=2m old) with STALE price must NOT overwrite primary!
  shard1.emit('message', {
    channel: 'ticker:1', type: 'subscribed/ticker', timestamp: Date.now(),
    ticker: { s: 'M0', last_updated_at: String((Date.now() - 120_000) * 1_000), b: { price: '95', size: '10' }, a: { price: '96', size: '10' } },
  });
  assert.equal(feed.quote('lighter', 'M0')?.bid, 100, 'P1-3: mainnet Lighter cold snapshot must not rejuvenate via outer timestamp');
  // Cold snapshot with matching price patches size AND does not block immediate primary move 100ms later.
  shard1.emit('message', {
    channel: 'ticker:1', type: 'subscribed/ticker', timestamp: Date.now(),
    ticker: { s: 'M0', last_updated_at: String((Date.now() - 120_000) * 1_000), b: { price: '100', size: '7' }, a: { price: '101', size: '8' } },
  });
  assert.equal(feed.quote('lighter', 'M0')?.bidSize, 7);
  tick(100);
  keepPrimary(primary, '102', '103');
  assert.equal(feed.quote('lighter', 'M0')?.bid, 102, 'P1-3: cold match must not block fresh primary move');

  // P2-1: Single-side bid withdrawal on active aux ticker must prevent lagging market_stats from reviving bid and crossing ask.
  tick(100);
  shard1.emit('message', {
    channel: 'ticker:1', type: 'update/ticker', timestamp: Date.now(),
    ticker: { s: 'M0', last_updated_at: String(Date.now() * 1_000), b: { price: '102', size: '0' }, a: { price: '101.5', size: '5' } },
  });
  assert.equal(feed.quote('lighter', 'M0')?.bid, null);
  assert.equal(feed.quote('lighter', 'M0')?.ask, 101.5);
  tick(100);
  primary.emit('message', {
    channel: 'market_stats:all', type: 'update/market_stats', timestamp: Date.now(),
    market_stats: { 1: { market_id: 1, symbol: 'M0', best_bid_price: '102', best_ask_price: '103', current_funding_rate: '0.0001' } },
  });
  assert.equal(feed.quote('lighter', 'M0')?.bid, null, 'P2-1: lagging market_stats must not resurrect withdrawn bid to create crossed book');
  assert.equal(feed.quote('lighter', 'M0')?.ask, 101.5);

  // P1-2 & P2-4: Shard 2 opens at ~15s and hits 20558 -> triggers 120s host backoff.
  // Shard 1 stays alive and keeps receiving ticker messages, which MUST NOT clear auxHostBackoff.
  // Shard 3 (scheduled at ~28s) MUST stay blocked during the 120s window, then Shard 2 and Shard 3 reconnect staggered!
  tick(13_000); // ~15.4s -> shard 2 opens
  assert.equal(sockets.length, 3);
  const shard2 = sockets[2];
  const banStart = Date.now();
  shard2.emit('message', { channel: 'error', error: { code: 20558, message: 'quota exceeded' } });
  assert.equal(shard2.closed, true);

  // Advance across Shard 3's original 28s start time up to +115s after ban, feeding active messages on Shard 1 & primary.
  for (let i = 0; i < 11; i++) {
    tick(10_000);
    keepPrimary(primary, '102', '103');
    shard1.emit('message', {
      channel: 'ticker:2', type: 'update/ticker', timestamp: Date.now(),
      ticker: { s: 'M1', last_updated_at: String(Date.now() * 1_000), b: { price: '50', size: String(i + 1) }, a: { price: '51', size: '5' } },
    });
  }
  assert.equal(sockets.length, 3, 'P1-2: Shard 1 traffic must never wipe host backoff or let Shard 3 connect early');

  // Advance past banStart + 120s + stagger: Shard 2 (stagger ~13s) and Shard 3 (stagger ~26s) reconnect staggered (not simultaneously).
  for (let i = 0; i < 5; i++) {
    tick(10_000);
    keepPrimary(primary, '102', '103');
  }
  assert.equal(sockets.length, 5, 'P2-4: Shard 2 and Shard 3 both reconnect after host backoff + stagger');
  const [reconnA, reconnB] = sockets.slice(3).map(s => s.openedAt).sort((a, b) => a - b);
  assert.ok(reconnA >= banStart + 120_000, 'first reconnect respects >=120s host ban');
  assert.ok(reconnB - reconnA >= 5_000, `P2-4: reconnects must stay staggered (gap=${reconnB - reconnA}ms)`);
});
