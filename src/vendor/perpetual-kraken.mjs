// 源自 project-aggregation 工作台 modules/monitor/modules/perpetual/kraken.mjs（提交 c84ba27），本地增加上市代次、类别隔离及当前小时相对费率。
// Public Kraken Multi-M perpetual feeds only. No account or trading endpoints.
import { canonicalBase } from './asset-identity.mjs';
import { anySignal } from '../any-signal.mjs';
import { MAX_CATALOG_BYTES } from './perpetual-collection-policy.mjs';
import { readJsonResponse } from './response.mjs';
import { confirmedListing } from './perpetual-price-history.ts';
// https://docs.kraken.com/api-reference/instrument-details/get-instruments
// https://docs.kraken.com/exchange/api-reference/futures-websocket/ticker
// https://support.kraken.com/articles/4844429542676-trading-multi-collateral-derivatives
export { KRAKEN_EXCHANGE } from './perpetual-venues.mjs';
const API = 'https://futures.kraken.com/derivatives/api/v3/instruments';
const HOUR = 3_600_000;
// 部分非币合约同样有 tradfi=false，未核实同一标的时不参加跨所配对。
const CRYPTO_CATEGORIES = new Set(['Layer 1', 'Layer 2', 'DeFi', 'DePIN', 'DEX', 'Privacy', 'Community',
  'Gaming', 'Stablecoin', 'AI', 'Web3', 'Meme', 'Utility', 'Infrastructure', 'Real-world assets']);
const finite = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) ? Number(value) : null;
const positive = value => { const result = finite(value); return result !== null && result > 0 ? result : null; };
const baseAlias = base => canonicalBase('kraken', base);
const validTime = (value, now) => { const result = positive(value); return Number.isSafeInteger(result) && result >= 1e12 && result <= now + 5_000 ? result : null; };

export async function discoverKrakenMarkets({ fetchImpl = fetch, signal, now = Date.now() } = {}) {
  const requestSignal = anySignal([signal], 15_000);
  const response = await fetchImpl(API, { credentials: 'omit', signal: requestSignal });
  if (!response.ok) throw new Error(`Kraken: HTTP ${response.status}`);
  const data = await readJsonResponse(response, { maxBytes: MAX_CATALOG_BYTES, signal: requestSignal });
  if (data?.result !== 'success' || !Array.isArray(data.instruments)) throw new Error('Kraken: invalid market list');
  const markets = [], symbols = new Set();
  for (const row of data.instruments) {
    if (!row || row.type !== 'flexible_futures' || row.tradeable !== true || row.isExpired !== false || row.tradfi !== false
      || row.postOnly === true || row.quote !== 'USD' || positive(row.contractSize) !== 1
      || typeof row.base !== 'string' || !/^[A-Z0-9]{1,40}$/.test(row.base)
      || typeof row.symbol !== 'string' || !/^PF_[A-Z0-9]+USD$/.test(row.symbol)) continue;
    const base = baseAlias(row.base), nativeBase = row.symbol.slice(3, -3);
    // BTC is explicitly named XBT in the native product id. No general ticker
    // stripping or numeric-prefix normalization is used for other assets.
    if (baseAlias(nativeBase) !== base) continue;
    let delistingAt = null;
    if (row.lastTradingTime !== undefined && row.lastTradingTime !== null && row.lastTradingTime !== '') {
      delistingAt = typeof row.lastTradingTime === 'string' ? Date.parse(row.lastTradingTime) : NaN;
      if (!Number.isSafeInteger(delistingAt) || delistingAt <= now || delistingAt > 8.64e15) continue;
    }
    const listedAt = typeof row.openingDate === 'string' && row.openingDate.endsWith('Z')
      ? confirmedListing(Date.parse(row.openingDate), now) : null;
    if (row.openingDate != null && !listedAt) continue;
    const isolated = !CRYPTO_CATEGORIES.has(row.category);
    if (symbols.has(row.symbol)) throw new Error('Kraken: duplicate market identity');
    symbols.add(row.symbol);
    markets.push({
      id: `kraken:${row.symbol}`, exchange: 'kraken', symbol: row.symbol, rawBase: row.base, base,
      quoteCurrency: 'USD', collateralCurrency: 'MULTI', settlementCurrency: 'USD', counterCurrency: 'USD',
      contractKind: 'linear', multiplier: 1, contractUnit: '每枚', fundingIntervalHours: 1, listedAt,
      assetClass: isolated ? 'other' : 'crypto', comparable: !isolated, identityVerified: !isolated,
      identitySource: `Kraken instruments: base=${row.base};quote=USD;type=flexible_futures;contractSize=1;tradfi=false;isExpired=false`,
      delisting: delistingAt !== null, delistingAt,
    });
  }
  return markets.sort((a, b) => a.base.localeCompare(b.base) || a.symbol.localeCompare(b.symbol));
}

export function createKrakenSubscriptions(markets) {
  const selected = markets.filter(market => market.exchange === 'kraken'), result = [];
  for (let index = 0; index < selected.length; index += 100) {
    const group = selected.slice(index, index + 100);
    result.push({ url: 'wss://futures.kraken.com/ws/v1', markets: group, context: {}, sendIntervalMs: 250, startDelayMs: result.length * 500,
      subscribe: [{ event: 'subscribe', feed: 'heartbeat' }, { event: 'subscribe', feed: 'ticker', product_ids: group.map(market => market.symbol) }] });
  }
  return result;
}

export function parseKrakenMessage(payload, markets, receivedAt = Date.now(), context = {}) {
  if (!payload || typeof payload !== 'object') return [];
  if (payload.event === 'error' || payload.event === 'subscribed_failed' || payload.event === 'unsubscribed_failed') {
    throw new Error(`Kraken WebSocket: ${String(payload.message || payload.event).slice(0, 250)}`);
  }
  if (payload.feed !== 'ticker' || payload.event !== undefined || payload.tag !== 'perpetual') return [];
  if (context.indexMarkets !== markets) {
    context.indexMarkets = markets;
    context.marketIndex = new Map(markets.filter(market => market.exchange === 'kraken').map(market => [market.symbol, market]));
    context.krakenTimes = new Map();
  }
  const market = context.marketIndex.get(payload.product_id), sourceTime = validTime(payload.time, receivedAt);
  if (!market || sourceTime === null || sourceTime < (context.krakenTimes.get(market.id) ?? 0)) return [];
  if (typeof payload.pair !== 'string' || baseAlias(payload.pair.split(':')[0]) !== market.base || payload.pair.split(':')[1] !== 'USD') return [];
  const fields = {};
  // Kraken ticker is a full refresh, but malformed/partial messages must never
  // use a funding or mark update to confirm a cached best bid/ask.
  if (payload.suspended === true || payload.post_only === true) { fields.bid = null; fields.ask = null; fields.bidSize = null; fields.askSize = null; }
  else if (Object.hasOwn(payload, 'bid') && Object.hasOwn(payload, 'ask')) {
    const bidSz = positive(payload.bid_size), askSz = positive(payload.ask_size);
    fields.bid = bidSz === null ? null : positive(payload.bid);
    fields.ask = askSz === null ? null : positive(payload.ask);
    fields.bidSize = fields.bid === null ? null : bidSz;
    fields.askSize = fields.ask === null ? null : askSz;
  }
  if (Object.hasOwn(payload, 'markPrice')) fields.mark = positive(payload.markPrice);
  if (Object.hasOwn(payload, 'last')) fields.last = positive(payload.last);
  // Full ticker. Never carry an omitted rate across hours or substitute the
  // cash amount, the next-period prediction or an inferred zero.
  const next = (Math.floor(sourceTime / HOUR) + 1) * HOUR;
  const rate = payload.relative_funding_rate;
  const current = payload.suspended !== true && payload.post_only !== true
    && payload.next_funding_rate_time === next && receivedAt >= next - HOUR && receivedAt < next
    && Number.isFinite(rate) && Math.abs(rate) <= 0.005;
  fields.fundingRate = current ? rate : null;
  fields.fundingIntervalHours = 1;
  fields.nextFundingAt = current ? next : null;
  context.krakenTimes.set(market.id, sourceTime);
  return [{ id: market.id, exchange: 'kraken', symbol: market.symbol, base: market.base,
    quoteCurrency: market.quoteCurrency, collateralCurrency: market.collateralCurrency, settlementCurrency: market.settlementCurrency,
    multiplier: 1, contractUnit: market.contractUnit, comparable: market.comparable,
    assetClass: market.assetClass, identitySource: market.identitySource, identityVerified: market.identityVerified,
    receivedAt, sourceTime, transport: 'ws', ...fields }];
}
