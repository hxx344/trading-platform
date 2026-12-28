// 复制自 project-aggregation 工作台 modules/monitor/modules/perpetual/exchanges.mjs（提交 c84ba27），改了相对导入路径，AbortSignal.any 改用 ../any-signal.mjs（Node 24.15 下与长期信号组合会泄漏内存）；另有三处本服务的修正：
// OKX 改连 443 端口（8443 将停用），OKX 的 notice 消息不当作订阅失败（工作台会因此反复重连、取不到 OKX 行情）。
// O7（docs/oil.md 第 12 节）：Binance 合约发现另收 TRADIFI_PERPETUAL（原油、海力士等），原油与海力士的自动规则复用这些盘口；工作台排除它们。
// 股票类合约跨所配对（docs/monitor.md《股票类合约跨所配对》）：各所目录仍标为股票 / ETF、且在 perpetual-equities.mjs 核对清单里的合约归到 EQUITY:<代码>；Bitget 的 RWA 合约只收清单里的。工作台只配对 Bybit 的四只。
// 11 家交易所的公开合约目录、WebSocket 订阅、消息解析与 REST 盘口快照；本服务的采集器在 src/monitor/perpetual.ts。
/** Public, unauthenticated perpetual market adapters. No trading/account endpoints.
 * Protocol references were checked on 2026-09-19; see EXCHANGES[].docsUrl.
 * Prices are per underlying coin; fundingRate is a decimal per funding interval.
 * parseMessage returns PARTIAL updates. Missing fields must never refresh old BBOs.
 */
import { discoverAdditionalMarkets, createAdditionalSubscriptions, createLighterTickerSpecs, parseAdditionalMessage, getAdditionalControlResponse } from './perpetual-additional-exchanges.mjs';
import { discoverKrakenMarkets, createKrakenSubscriptions, parseKrakenMessage } from './perpetual-kraken.mjs';
import {
  AUXILIARY_BOOK_POLL_MS, BULK_BOOK_CONFIRM_MS, LIGHTER_BOOK_CONFIRM_MS,
  LIGHTER_TICKER_MAX_SHARDS, LIGHTER_TICKER_SEND_MS, LIGHTER_TICKER_SHARD_SIZE, MAX_CATALOG_BYTES,
} from './perpetual-collection-policy.mjs';
import { ExchangeResponseError } from './response.mjs';
import {
  STABLE_QUOTES, activeMarkets, assertArray, classifyMarketIdentity, delistingMetadata, discoverLinearContracts,
  equityIdentity, listingTime, market, number, reduceOnlyMetadata, request, takerMetadata, timestamp,
} from './perpetual-contracts.mjs';
export { classifyMarketIdentity, normalizeUnderlying } from './perpetual-contracts.mjs';
import { equitySourceWindow } from './perpetual-stream.mjs';

import { ADDITIONAL_EXCHANGES } from './perpetual-venues.mjs';
export { EXCHANGES } from './perpetual-venues.mjs';

const HOUR = 3_600_000;
const ADDITIONAL_IDS = new Set(ADDITIONAL_EXCHANGES.map(exchange => exchange.id));

/** Dynamic discovery includes active, stablecoin quoted perpetual contracts only. */
export async function discoverMarkets(exchangeId, { fetchImpl = fetch, signal, now = Date.now() } = {}) {
  const options = { fetchImpl, signal, now, maxBytes: MAX_CATALOG_BYTES };
  if (exchangeId === 'bybit' || exchangeId === 'gate') return discoverLinearContracts(exchangeId, options);
  if (exchangeId === 'kraken') return discoverKrakenMarkets(options);
  if (ADDITIONAL_IDS.has(exchangeId)) return discoverAdditionalMarkets(exchangeId, options);
  let rows;
  if (exchangeId === 'binance' || exchangeId === 'aster') {
    const host = exchangeId === 'binance' ? 'https://fapi.binance.com' : 'https://fapi.asterdex.com';
    const [symbolsResult, fundingResult] = await Promise.allSettled([
      request(`${host}/fapi/v1/exchangeInfo`, options), request(`${host}/fapi/v1/fundingInfo`, options),
    ]);
    if (symbolsResult.status === 'rejected') throw symbolsResult.reason;
    const funding = fundingResult.status === 'fulfilled' && Array.isArray(fundingResult.value) ? fundingResult.value : null;
    const fundingBySymbol = new Map((funding || []).map(row => [row.symbol, number(row.fundingIntervalHours, true)]));
    rows = assertArray(symbolsResult.value.symbols, exchangeId)
      .filter(row => row.status === 'TRADING' && (row.contractType === 'PERPETUAL' || (exchangeId === 'binance' && row.contractType === 'TRADIFI_PERPETUAL')) && STABLE_QUOTES.has(row.quoteAsset) && row.marginAsset === row.quoteAsset)
      .map(row => {
        const identity = classifyMarketIdentity(exchangeId, row.baseAsset, row);
        // Aster's published schedules distinguish RWA and USD1 contracts.
        // https://docs.asterdex.com/trading/perpetuals/fees-and-specs/fees
        const asterRate = ['rwa', 'equity'].includes(identity.assetClass) ? 0.00009 : identity.assetClass === 'crypto' ? row.quoteAsset === 'USDT' ? 0.0004 : row.quoteAsset === 'USD1' ? 0.00005 : null : null;
        return market(exchangeId, row.symbol, row.baseAsset, row.quoteAsset, {
          ...identity, ...delistingMetadata(exchangeId, row), ...listingTime(row.onboardDate, now),
          ...(exchangeId === 'binance' ? { collateralCurrency: row.marginAsset, identitySource: `${identity.identitySource};underlyingType=${row.underlyingType ?? 'unknown'}`, identityVerified: row.underlyingType === 'COIN' && identity.assetClass === 'crypto' && identity.comparable !== false } : {}),
          ...(exchangeId === 'aster' ? { ...takerMetadata(asterRate, 'aster-standard', now), identityVerified: identity.assetClass === 'crypto' && identity.comparable !== false && row.underlyingType === 'COIN' && Number(row.symbolType) !== 1 } : {}),
          // Binance fundingInfo lists adjusted intervals; unlisted contracts use 8h.
          // On a failed metadata read, keep the interval unknown.
          fundingIntervalHours: fundingBySymbol.get(row.symbol) ?? (exchangeId === 'binance' && funding ? 8 : null),
        });
      });
  } else if (exchangeId === 'okx') {
    const data = await request('https://www.okx.com/api/v5/public/instruments?instType=SWAP', options);
    rows = assertArray(data.data, exchangeId)
      .filter(row => row.state === 'live' && row.instType === 'SWAP' && row.ctType === 'linear' && STABLE_QUOTES.has(row.settleCcy) && row.instId.endsWith(`-${row.settleCcy}-SWAP`))
      .map(row => {
        const rawBase = row.ctValCcy || row.instId.split('-')[0], identity = classifyMarketIdentity(exchangeId, rawBase, row);
        const rate = identity.assetClass === 'crypto' && ['4', '5'].includes(String(row.groupId)) ? 0.0005 : null;
        // L208: OKX ticker sizes are contract counts; only retain ctVal when linear base-denominated and standard ctMult === 1.
        const contractSize = row.ctType === 'linear' && row.ctValCcy === row.instId.split('-')[0] && (!row.ctMult || Number(row.ctMult) === 1)
          ? number(row.ctVal, true) : null;
        const identityVerified = identity.assetClass === 'crypto' && identity.comparable !== false
          && ['1', '2'].includes(String(row.instCategory ?? '')) && row.ruleType === 'normal';
        return market(exchangeId, row.instId, rawBase, row.settleCcy, { ...identity, identityVerified, ...delistingMetadata(exchangeId, row), ...listingTime(row.listTime, now), ...takerMetadata(rate, 'okx-standard', now), contractSize });
      });
  } else if (exchangeId === 'bitget') {
    const results = await Promise.allSettled(['USDT-FUTURES', 'USDC-FUTURES'].map(async productType => {
      const data = await request(`https://api.bitget.com/api/v2/mix/market/contracts?productType=${productType}`, options);
      return assertArray(data.data, exchangeId)
        .filter(row => row.symbolStatus === 'normal' && row.symbolType === 'perpetual' && STABLE_QUOTES.has(row.quoteCoin))
        // RWA rows carry no stock / commodity / index field: keep only the verified share contracts.
        .map(row => ({ row, identity: (productType === 'USDT-FUTURES' ? equityIdentity(exchangeId, String(row.baseCoin).toUpperCase(), row) : null) ?? (row.isRwa === 'YES' ? null : { assetClass: 'crypto', identitySource: `symbolType=${row.symbolType};isRwa=${row.isRwa ?? ''}` }) })).filter(item => item.identity)
        .map(({ row, identity }) => market(exchangeId, row.symbol, row.baseCoin, row.quoteCoin, { productType, ...identity, identityVerified: identity.assetClass === 'crypto' && identity.comparable !== false && row.isRwa === 'NO', ...delistingMetadata(exchangeId, row), ...reduceOnlyMetadata(exchangeId, row, now), ...takerMetadata(row.takerFeeRate, 'bitget-contract', now), fundingIntervalHours: number(row.fundInterval, true) }));
    }));
    // Publishing the other product alone would retire contracts from the last complete catalog.
    const limited = results.find(result => result.status === 'rejected' && result.reason instanceof ExchangeResponseError && result.reason.code === 'response_limit');
    if (limited) throw limited.reason;
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    rows = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  } else if (exchangeId === 'hyperliquid') {
    const data = await request('https://api.hyperliquid.xyz/info', options, { type: 'meta' });
    rows = assertArray(data.universe, exchangeId)
      .filter(row => !row.isDelisted && row.name && !row.name.includes(':'))
      .map(row => market(exchangeId, row.name, row.name, ['HYPE', 'PURR'].includes(row.name) ? 'USDC' : 'USDT', { settlementCurrency: 'USDC', fundingIntervalHours: 1, assetClass: 'crypto', identityVerified: true, identitySource: 'Hyperliquid native meta.universe + independently verified Binance COIN identity; contract-specifications USDC settlement' }));
  } else if (exchangeId === 'lighter') {
    const data = await request('https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails', options);
    rows = assertArray(data.order_book_details, exchangeId)
      .filter(row => row.status === 'active' && row.market_type === 'perp' && Number.isInteger(row.market_id))
      // Lighter's public market fee fields are percentages, not fractions.
      // https://apidocs.lighter.xyz/reference/orderbooks
      .map(row => {
        const identity = classifyMarketIdentity(exchangeId, row.symbol, row);
        return market(exchangeId, row.symbol, row.symbol, 'USDC', { ...identity, identityVerified: identity.assetClass === 'crypto' && identity.comparable !== false, ...takerMetadata(row.taker_fee, 'lighter-standard', now, 100), marketId: row.market_id, fundingIntervalHours: 1 });
      });
  } else {
    throw new Error(`Unsupported exchange: ${exchangeId}`);
  }
  return activeMarkets(rows, now);
}

function chunks(values, size) {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
}

function connection(url, markets, subscribe, extra = {}) {
  return { url, markets, subscribe, context: {}, sendIntervalMs: 250, ...extra };
}

/** Each spec is independent; reconnect with a fresh context. sendIntervalMs applies
 * to subscription messages. startDelayMs also staggers IP-wide subscription limits.
 * poll.messages is a paced, non-overlapping WS request cycle. snapshot(options)
 * returns optional REST BBO updates; snapshotIntervalMs is the refresh interval.
 * A venue-wide snapshot is attached to just one spec and may include other shards.
 * The WebSocket transport must answer protocol ping frames automatically.
 */
export function createSubscriptions(exchangeId, inputMarkets) {
  if (exchangeId === 'kraken') return createKrakenSubscriptions(inputMarkets);
  if (ADDITIONAL_IDS.has(exchangeId)) return createAdditionalSubscriptions(exchangeId, inputMarkets);
  const markets = inputMarkets.filter(row => row.exchange === exchangeId);
  if (!markets.length) return [];
  if (exchangeId === 'binance') {
    return [
      // Official all-symbol BBO is sampled every 5s instead of streaming every
      // change of every contract to a small monitoring host.
      connection('wss://fstream.binance.com/public/ws', markets, [{ method: 'SUBSCRIBE', params: ['!bookTicker'], id: 'bbo' }]),
      connection('wss://fstream.binance.com/market/ws', markets, [{ method: 'SUBSCRIBE', params: ['!markPrice@arr'], id: 'funding' }]),
    ];
  }
  if (exchangeId === 'aster') {
    // Unlike Binance, Aster's all-BBO stream is still real-time. Its bulk REST
    // book is the resource-bounded fallback; funding remains a 3s WS stream.
    return [connection('wss://fstream.asterdex.com/ws', markets,
      [{ method: 'SUBSCRIBE', params: ['!markPrice@arr'], id: 1 }],
      { snapshot: options => fetchBookSnapshots(exchangeId, markets, options), snapshotIntervalMs: BULK_BOOK_CONFIRM_MS })];
  }
  if (exchangeId === 'bybit') {
    return chunks(markets, 150).map((group, index) => connection('wss://stream.bybit.com/v5/public/linear', group,
      chunks(group, 30).map(batch => ({ op: 'subscribe', args: batch.map(row => `tickers.${row.symbol}`) })), { heartbeat: { op: 'ping' }, heartbeatMs: 20_000, startDelayMs: index * 350,
        // One snapshot for the entire venue confirms unchanged ticker fields,
        // avoiding the duplicate 10ms level-1 subscription for every symbol.
        ...(index === 0 ? { snapshot: options => fetchBookSnapshots(exchangeId, markets, options), snapshotIntervalMs: BULK_BOOK_CONFIRM_MS } : {}) }));
  }
  if (exchangeId === 'okx') {
    return chunks(markets, 60).map((group, index) => connection('wss://ws.okx.com/ws/v5/public', group,
      chunks(group.flatMap(row => ['tickers', 'funding-rate', 'mark-price'].map(channel => ({ channel, instId: row.symbol, ...(channel === 'mark-price' ? { instType: 'SWAP' } : {}) }))), 60).map(args => ({ op: 'subscribe', args })),
      { heartbeat: 'ping', heartbeatMs: 20_000, startDelayMs: index * 400 }));
  }
  if (exchangeId === 'bitget') {
    // Bitget ticker has no documented slower WS interval. Keep major contracts
    // streaming, and refresh every discovered contract via a 5s bulk snapshot.
    const priority = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    const streaming = markets.filter(row => priority.has(row.symbol));
    if (!streaming.length) streaming.push(markets[0]);
    return [connection('wss://ws.bitget.com/v2/ws/public', markets,
      [{ op: 'subscribe', args: streaming.map(row => ({ instType: row.productType || `${row.quoteCurrency}-FUTURES`, channel: 'ticker', instId: row.symbol })) }],
      { heartbeat: 'ping', heartbeatMs: 25_000, snapshot: options => fetchBookSnapshots(exchangeId, markets, options), snapshotIntervalMs: BULK_BOOK_CONFIRM_MS })];
  }
  if (exchangeId === 'gate') {
    return chunks(markets, 150).map((group, index) => connection('wss://fx-ws.gateio.ws/v4/ws/usdt', group,
      ['futures.book_ticker', 'futures.tickers'].map(channel => ({ time: Math.floor(Date.now() / 1000), channel, event: 'subscribe', payload: group.map(row => row.symbol) })),
      { headers: { 'X-Gate-Size-Decimal': '1' }, heartbeat: { channel: 'futures.ping' }, heartbeatMs: 20_000, startDelayMs: index * 400 }));
  }
  if (exchangeId === 'hyperliquid') {
    // Native crypto universe only; <= 1000 combined subscriptions per IP.
    return chunks(markets, 150).map((group, index) => connection('wss://api.hyperliquid.xyz/ws', group,
      group.flatMap(row => ['bbo', 'activeAssetCtx'].map(type => ({ method: 'subscribe', subscription: { type, coin: row.symbol } }))),
      { heartbeat: { method: 'ping' }, heartbeatMs: 25_000, sendIntervalMs: 120, startDelayMs: index * 150 * 2 * 120,
        // Only confirm missing or inactive books; full-universe auxiliary
        // polling produced real 429s. The service shares this 60/min budget
        // with Entropy by host and backs off polling without dropping BBO.
        // Preserve exact ticks by omitting nSigFigs/mantissa aggregation.
        poll: { messages: group.map((row, id) => ({ method: 'post', id, request: { type: 'info', payload: { type: 'l2Book', coin: row.symbol } } })), intervalMs: AUXILIARY_BOOK_POLL_MS, sendIntervalMs: 100, staleBookAfterMs: 15_000, maxPerMinute: 60 } }));
  }
  if (exchangeId === 'lighter') {
    const wsUrl = 'wss://mainnet.zklighter.elliot.ai/stream?readonly=true';
    // Request unchanged real BBOs with room for a 5s pair-time gap.
    // Public data only. Do not interrupt a slow initial snapshot with a timed unsubscribe.
    // Auxiliary ticker/<id> shards run on separate throttled connections so L1 sizes never disturb market_stats/all.
    return [
      connection(wsUrl, markets,
        [{ type: 'subscribe', channel: 'market_stats/all' }],
        { heartbeat: { type: 'ping' }, heartbeatMs: 30_000, sendIntervalMs: 400,
          poll: { messages: [{ type: 'unsubscribe', channel: 'market_stats/all' }, { type: 'subscribe', channel: 'market_stats/all' }], intervalMs: LIGHTER_BOOK_CONFIRM_MS, sendIntervalMs: 10, afterSnapshot: 'subscribed/market_stats' } }),
      ...createLighterTickerSpecs(wsUrl, markets, { shardSize: LIGHTER_TICKER_SHARD_SIZE, maxShards: LIGHTER_TICKER_MAX_SHARDS, sendIntervalMs: LIGHTER_TICKER_SEND_MS }),
    ];
  }
  throw new Error(`Unsupported exchange: ${exchangeId}`);
}

function decode(payload) {
  if (typeof payload === 'string') { try { return JSON.parse(payload); } catch { return null; } }
  return payload && typeof payload === 'object' ? payload : null;
}

export function getControlResponse(exchangeId, payload) {
  if (payload === 'ping' && ['okx', 'bitget'].includes(exchangeId)) return 'pong';
  // Do not JSON-parse every data frame a second time just to look for pings.
  if (exchangeId !== 'lighter' && exchangeId !== 'rh-lighter') return null;
  const data = decode(payload);
  if (exchangeId === 'rh-lighter') return getAdditionalControlResponse(exchangeId, data);
  if (exchangeId === 'lighter' && data?.type === 'ping') return { type: 'pong' };
  return null;
}

function bestPrice(value, size) {
  return size !== undefined && number(size, true) === null ? null : value;
}

function bestSize(value, size) {
  return number(value, true) === null ? null : number(size, true);
}

// Exchanges whose BBO sizes are denominated in contracts rather than base coins (L208).
const CONTRACT_SIZE_EXCHANGES = new Set(['gate', 'okx']);

function checkProtocolError(exchangeId, message) {
  // Unified platform change (not in the workbench): an OKX `notice` (e.g. a port retirement or upgrade warning) is information, not a failed subscription.
  if (exchangeId === 'okx' && message.event === 'notice') return;
  const postError = message.channel === 'post' && message.data?.response?.type === 'error';
  if (message.error || postError || message.success === false || message.result?.status === 'fail' || message.data?.failTopics?.length || message.event === 'error' || message.type === 'error' || message.channel === 'error' || ((exchangeId === 'binance' || exchangeId === 'aster') && message.code !== undefined) || (message.retCode !== undefined && Number(message.retCode) !== 0) || (message.code !== undefined && !['0', '00000', '200'].includes(String(message.code)))) {
    const errCode = message.error?.code ?? message.code ?? message.retCode;
    const detail = message.msg || message.ret_msg || message.retMsg || message.message || message.error?.message || message.error || message.data?.response?.payload || message.data || message.code || message.result;
    const text = String(typeof detail === 'object' ? JSON.stringify(detail) : detail);
    const prefix = errCode !== undefined && !text.includes(String(errCode)) ? `[code=${errCode}] ` : '';
    throw new Error(`${exchangeId} WebSocket: ${(prefix + text).slice(0, 300)}`);
  }
}

const ROW_META_KEYS = ['displayBase', 'assetClass', 'comparable', 'contractUnit', 'identitySource', 'identityVerified'];
const SCALED_PRICE_KEYS = ['bid', 'ask', 'mark', 'equityIndex', 'last'];
const SCALED_SIZE_KEYS = ['bidSize', 'askSize'];
const RAW_QUOTE_KEYS = ['fundingRate', 'fundingIntervalHours', 'nextFundingAt'];

function quote(row, receivedAt, sourceTime, fields, venueTime = sourceTime, unit = 'ms') {
  if (!row) return null;
  const isEquity = row.base.startsWith('EQUITY:');
  const multiplier = row.multiplier || 1;
  let parsedSourceTime = timestamp(sourceTime);
  let equitySourceUs;
  if (isEquity) {
    equitySourceUs = equitySourceWindow(venueTime, unit);
    if (equitySourceUs) parsedSourceTime = Math.floor(equitySourceUs[0] / 1_000);
  }
  const result = {
    id: row.id || `${row.exchange}:${row.symbol}`,
    exchange: row.exchange,
    symbol: row.symbol,
    base: row.base,
    quoteCurrency: row.quoteCurrency,
    multiplier,
    receivedAt,
    sourceTime: parsedSourceTime,
    transport: 'ws',
  };
  if (isEquity) result.equitySourceUs = equitySourceUs;
  for (let i = 0; i < ROW_META_KEYS.length; i++) {
    const key = ROW_META_KEYS[i];
    if (row[key] !== undefined) result[key] = row[key];
  }
  let hasFields = false;
  for (let i = 0; i < SCALED_PRICE_KEYS.length; i++) {
    const key = SCALED_PRICE_KEYS[i];
    const raw = fields[key];
    if (raw === undefined || (key === 'equityIndex' && !isEquity)) continue;
    hasFields = true;
    const value = number(raw, true);
    result[key] = value === null ? null : multiplier === 1 ? value : value / multiplier;
  }
  const contractSize = CONTRACT_SIZE_EXCHANGES.has(row.exchange) ? number(row.contractSize, true) : 1;
  for (let i = 0; i < SCALED_SIZE_KEYS.length; i++) {
    const key = SCALED_SIZE_KEYS[i];
    if (!Object.hasOwn(fields, key) || fields[key] === undefined) continue;
    hasFields = true;
    const raw = fields[key];
    if (raw === null || contractSize === null) { result[key] = null; continue; }
    const value = number(raw, true);
    const scaled = value === null ? null : value * contractSize * multiplier;
    result[key] = scaled !== null && Number.isFinite(scaled) && scaled > 0 ? scaled : null;
  }
  for (let i = 0; i < RAW_QUOTE_KEYS.length; i++) {
    const key = RAW_QUOTE_KEYS[i];
    const raw = fields[key];
    if (raw === undefined) continue;
    hasFields = true;
    result[key] = raw === null ? null : number(raw);
  }
  return hasFields ? result : null;
}

function bybitTickerQuote(market, receivedAt, sourceTime, row, fields) {
  fields.fundingRate = row.fundingRate;
  fields.nextFundingAt = row.nextFundingTime;
  fields.fundingIntervalHours = number(row.fundingIntervalHour, true) ?? undefined;
  return quote(market, receivedAt, sourceTime, fields);
}

function gateTickerTime(row, envelope) {
  const rowMs = timestamp(row.t), preciseRowMs = timestamp(row.t_us, 'us');
  if (preciseRowMs !== null && (rowMs === null || preciseRowMs === rowMs)) return [preciseRowMs, row.t_us, 'us'];
  if (rowMs !== null) return [rowMs, row.t, 'ms'];
  const envelopeMs = timestamp(envelope.time_ms);
  if (envelopeMs !== null) return [envelopeMs, envelope.time_ms, 'ms'];
  const preciseEnvelopeMs = timestamp(envelope.time_us, 'us');
  if (preciseEnvelopeMs !== null) return [preciseEnvelopeMs, envelope.time_us, 'us'];
  return [timestamp(envelope.time, 's'), envelope.time, 's'];
}

const BITGET_FUNDING_SCHEDULE_MS = 60_000;
const bitgetFundingSchedules = new WeakMap();

/** Bitget's bulk tickers carry the funding rate without its settlement time; only the WS ticker has nextFundingTime.
 * current-fund-rate without a symbol returns nextUpdate and the interval for every contract of the product.
 * The schedule only changes at a settlement, so it is reread once a minute, and on every snapshot while a cached
 * settlement time has passed. A failed read keeps the last schedule and never fails the book snapshot.
 * https://www.bitget.com/api-doc/contract/market/Get-Current-Funding-Rate
 */
async function bitgetFundingSchedule(product, options, now) {
  let products = bitgetFundingSchedules.get(options.fetchImpl);
  if (!products) bitgetFundingSchedules.set(options.fetchImpl, products = new Map());
  const held = products.get(product);
  if (held && now >= held.at && now - held.at < BITGET_FUNDING_SCHEDULE_MS && now < held.earliest) return held.rows;
  try {
    const data = await request(`https://api.bitget.com/api/v2/mix/market/current-fund-rate?productType=${encodeURIComponent(product)}`, options);
    const rows = new Map();
    let earliest = Infinity;
    for (const row of assertArray(data.data, 'bitget')) {
      const nextAt = timestamp(row.nextUpdate);
      if (typeof row.symbol !== 'string' || nextAt === null) continue;
      rows.set(row.symbol, { nextAt, intervalHours: number(row.fundingRateInterval, true) ?? undefined, observedAt: timestamp(data.requestTime) ?? now });
      if (nextAt < earliest) earliest = nextAt;
    }
    products.set(product, { at: now, earliest, rows });
    return rows;
  } catch {
    return held?.rows ?? new Map();
  }
}

/** Bulk confirmation of actual best bid/ask; never substitute mark or last.
 * Bybit also confirms funding from the same response: WS deltas omit unchanged
 * rates. Use response-generation time without adding another request.
 * Aster's per-row time is transaction time: retain it even if old;
 * do not re-stamp with local now.
 * https://bybit-exchange.github.io/docs/v5/market/tickers
 * https://asterdex.github.io/aster-api-website/futures/market-data/#symbol-order-book-ticker
 * Bitget's per-row ts is the current data timestamp, requestTime the server
 * response timestamp. Keep an older row ts; never replace it with local now.
 * https://www.bitget.com/docs/catalog/classic-contract-market
 */
export async function fetchBookSnapshots(exchangeId, markets, { fetchImpl = fetch, signal, now = Date.now() } = {}) {
  const bySymbol = new Map();
  for (const row of markets) if (row.exchange === exchangeId) bySymbol.set(row.symbol, row);
  const options = { fetchImpl, signal };
  if (exchangeId === 'bitget') {
    const products = [...new Set([...bySymbol.values()].map(row => row.productType || `${row.quoteCurrency}-FUTURES`))];
    const results = await Promise.allSettled(products.map(async product => {
      const [data, schedule] = await Promise.all([
        request(`https://api.bitget.com/api/v2/mix/market/tickers?productType=${encodeURIComponent(product)}`, options),
        bitgetFundingSchedule(product, options, now),
      ]);
      return { rows: assertArray(data.data, exchangeId), responseTime: timestamp(data.requestTime), schedule };
    }));
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    const updates = [];
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      for (const row of result.value.rows) {
        const market = bySymbol.get(row.symbol);
        if (!market) continue;
        const terms = result.value.schedule.get(row.symbol);
        const update = quote(market, now, timestamp(row.ts) ?? result.value.responseTime, {
          bid: bestPrice(row.bidPr, row.bidSz), ask: bestPrice(row.askPr, row.askSz),
          bidSize: bestSize(row.bidPr, row.bidSz), askSize: bestSize(row.askPr, row.askSz),
          mark: row.markPrice, equityIndex: row.indexPrice, last: row.lastPr, fundingRate: row.fundingRate,
          fundingIntervalHours: row.fundingRate === undefined ? undefined : terms?.intervalHours ?? market.fundingIntervalHours,
          nextFundingAt: row.nextFundingTime ?? (terms && terms.nextAt > now ? terms.nextAt : undefined),
        });
        // The independent schedule request can already belong to the next period while the book still
        // predates settlement. Reusing the schedule must not advance its clock to the next book time.
        if (update && row.nextFundingTime == null && terms && terms.nextAt > now) update.nextFundingAtUpdatedAt = terms.observedAt;
        if (update) { update.transport = 'rest'; updates.push(update); }
      }
    }
    return updates;
  }
  let rows, responseTime = null;
  if (exchangeId === 'bybit') {
    const data = await request('https://api.bybit.com/v5/market/tickers?category=linear', options);
    rows = assertArray(data.result?.list, exchangeId); responseTime = timestamp(data.time);
  } else if (exchangeId === 'aster') {
    rows = assertArray(await request('https://fapi.asterdex.com/fapi/v1/ticker/bookTicker', options), exchangeId);
  } else throw new Error(`Unsupported book snapshot: ${exchangeId}`);
  const updates = [];
  for (const row of rows) {
    const market = bySymbol.get(row.symbol);
    if (!market) continue;
    const update = exchangeId === 'bybit'
      ? bybitTickerQuote(market, now, responseTime, row, {
        bid: bestPrice(row.bid1Price, row.bid1Size), ask: bestPrice(row.ask1Price, row.ask1Size),
        bidSize: bestSize(row.bid1Price, row.bid1Size), askSize: bestSize(row.ask1Price, row.ask1Size),
        equityIndex: row.indexPrice,
      })
      : quote(market, now, row.time, {
        bid: bestPrice(row.bidPrice, row.bidQty), ask: bestPrice(row.askPrice, row.askQty),
        bidSize: bestSize(row.bidPrice, row.bidQty), askSize: bestSize(row.askPrice, row.askQty),
      });
    if (update) { update.transport = 'rest'; updates.push(update); }
  }
  return updates;
}

/** Source timestamps retain exchange semantics. null means the channel does not
 * supply an exchange timestamp; receipt time must be labelled as receipt time.
 */
export function parseMessage(exchangeId, payload, markets, receivedAt = Date.now(), context = {}) {
  const decoded = decode(payload);
  if (!decoded) return [];
  checkProtocolError(exchangeId, decoded);
  if (exchangeId === 'kraken') return parseKrakenMessage(decoded, markets, receivedAt, context);
  if (ADDITIONAL_IDS.has(exchangeId)) return parseAdditionalMessage(exchangeId, decoded, markets, receivedAt, context);
  if (context.indexMarkets !== markets || context.indexExchange !== exchangeId) {
    context.indexMarkets = markets; context.indexExchange = exchangeId;
    context.marketIndex = new Map(); context.marketIdIndex = new Map();
    for (const row of markets) if (row.exchange === exchangeId) { context.marketIndex.set(row.symbol, row); if (row.marketId !== undefined) context.marketIdIndex.set(String(row.marketId), row); }
  }
  const bySymbol = context.marketIndex;
  const out = [];
  const add = (symbol, time, fields, venueTime = time, unit = 'ms') => { const item = quote(bySymbol.get(symbol), receivedAt, time, fields, venueTime, unit); if (item) out.push(item); };
  if (exchangeId === 'binance' || exchangeId === 'aster') {
    const data = decoded.stream ? decoded.data : decoded;
    for (const row of Array.isArray(data) ? data : [data]) {
      if (!row || (row.st !== undefined && row.st !== 1)) continue;
      if (row.e === 'bookTicker') add(row.s, row.T ?? row.E, { bid: bestPrice(row.b, row.B), ask: bestPrice(row.a, row.A), bidSize: bestSize(row.b, row.B), askSize: bestSize(row.a, row.A) });
      else if (row.e === 'markPriceUpdate') add(row.s, row.E, { mark: row.p, equityIndex: row.i, fundingRate: row.r, nextFundingAt: row.T, fundingIntervalHours: bySymbol.get(row.s)?.fundingIntervalHours });
      else if (row.e === '24hrTicker') add(row.s, row.E, { last: row.c });
    }
  } else if (exchangeId === 'bybit' && decoded.topic?.startsWith('orderbook.1.')) {
    const row = decoded.data;
    if (row && decoded.type === 'snapshot') {
      // Level 1 is snapshot-only; Bybit resends after 3s without book changes.
      // The message timestamp confirms the snapshot, while cts may be older.
      add(row.s || decoded.topic.slice(12), decoded.ts, {
        bid: bestPrice(row.b?.[0]?.[0] ?? null, row.b?.[0]?.[1]), ask: bestPrice(row.a?.[0]?.[0] ?? null, row.a?.[0]?.[1]),
        bidSize: bestSize(row.b?.[0]?.[0] ?? null, row.b?.[0]?.[1]), askSize: bestSize(row.a?.[0]?.[0] ?? null, row.a?.[0]?.[1]),
      });
    }
  } else if (exchangeId === 'bybit' && decoded.topic?.startsWith('tickers.')) {
    const row = decoded.data;
    if (row && !Array.isArray(row)) {
      const symbol = row.symbol || decoded.topic.slice(8);
      const tickerFields = {
        mark: row.markPrice, equityIndex: row.indexPrice, last: row.lastPrice,
      };
      if (row.bid1Price !== undefined) {
        tickerFields.bid = bestPrice(row.bid1Price, row.bid1Size);
        if (row.bid1Size !== undefined) tickerFields.bidSize = bestSize(row.bid1Price, row.bid1Size);
      } else if (row.bid1Size !== undefined) {
        tickerFields.bidSize = number(row.bid1Size, true);
      }
      if (row.ask1Price !== undefined) {
        tickerFields.ask = bestPrice(row.ask1Price, row.ask1Size);
        if (row.ask1Size !== undefined) tickerFields.askSize = bestSize(row.ask1Price, row.ask1Size);
      } else if (row.ask1Size !== undefined) {
        tickerFields.askSize = number(row.ask1Size, true);
      }
      const update = bybitTickerQuote(bySymbol.get(symbol), receivedAt, decoded.ts, row, tickerFields);
      if (update) out.push(update);
    }
  } else if (exchangeId === 'okx' && Array.isArray(decoded.data)) {
    for (const row of decoded.data) {
      const symbol = row.instId || decoded.arg?.instId;
      if (decoded.arg?.channel === 'tickers') add(symbol, row.ts, { bid: bestPrice(row.bidPx, row.bidSz), ask: bestPrice(row.askPx, row.askSz), bidSize: bestSize(row.bidPx, row.bidSz), askSize: bestSize(row.askPx, row.askSz), last: row.last });
      else if (decoded.arg?.channel === 'mark-price') add(symbol, row.ts, { mark: row.markPx });
      else if (decoded.arg?.channel === 'funding-rate') {
        const current = timestamp(row.fundingTime), next = timestamp(row.nextFundingTime);
        const interval = current && next && next > current ? (next - current) / HOUR : null;
        add(symbol, row.ts, { fundingRate: row.fundingRate, nextFundingAt: current, fundingIntervalHours: interval });
      }
    }
  } else if (exchangeId === 'bitget' && decoded.arg?.channel === 'ticker' && Array.isArray(decoded.data)) {
    for (const row of decoded.data) {
      const symbol = row.instId || decoded.arg.instId;
      add(symbol, row.ts ?? decoded.ts, { bid: bestPrice(row.bidPr, row.bidSz), ask: bestPrice(row.askPr, row.askSz), bidSize: bestSize(row.bidPr, row.bidSz), askSize: bestSize(row.askPr, row.askSz), mark: row.markPrice, equityIndex: row.indexPrice, last: row.lastPr, fundingRate: row.fundingRate, nextFundingAt: row.nextFundingTime, fundingIntervalHours: bySymbol.get(symbol)?.fundingIntervalHours });
    }
  } else if (exchangeId === 'gate' && decoded.event === 'update') {
    const entries = Array.isArray(decoded.result) ? decoded.result : [decoded.result];
    for (const row of entries) {
      if (!row) continue;
      if (decoded.channel === 'futures.book_ticker') {
        const ms = row.t ?? decoded.time_ms;
        add(row.s, ms, { bid: bestPrice(row.b, row.B), ask: bestPrice(row.a, row.A), bidSize: bestSize(row.b, row.B), askSize: bestSize(row.a, row.A) }, ms ?? decoded.time, ms == null ? 's' : 'ms');
      } else if (decoded.channel === 'futures.tickers') {
        const [time, venueTime, unit] = gateTickerTime(row, decoded);
        add(row.contract, time, { mark: row.mark_price, equityIndex: row.index_price, last: row.last, fundingRate: row.funding_rate, fundingIntervalHours: bySymbol.get(row.contract)?.fundingIntervalHours,
          nextFundingAt: row.funding_next_apply === undefined ? undefined : timestamp(row.funding_next_apply, 's') }, venueTime, unit);
      }
    }
  } else if (exchangeId === 'hyperliquid') {
    const row = decoded.data;
    if (decoded.channel === 'bbo' && row && Array.isArray(row.bbo)) add(row.coin, row.time, { bid: bestPrice(row.bbo[0]?.px ?? null, row.bbo[0]?.sz), ask: bestPrice(row.bbo[1]?.px ?? null, row.bbo[1]?.sz), bidSize: bestSize(row.bbo[0]?.px ?? null, row.bbo[0]?.sz), askSize: bestSize(row.bbo[1]?.px ?? null, row.bbo[1]?.sz) });
    else if (decoded.channel === 'post' && row?.response?.type === 'info' && row.response.payload?.type === 'l2Book') {
      const book = row.response.payload.data;
      if (Array.isArray(book?.levels) && book.levels.length === 2) add(book.coin, book.time, { bid: bestPrice(book.levels[0]?.[0]?.px ?? null, book.levels[0]?.[0]?.sz), ask: bestPrice(book.levels[1]?.[0]?.px ?? null, book.levels[1]?.[0]?.sz), bidSize: bestSize(book.levels[0]?.[0]?.px ?? null, book.levels[0]?.[0]?.sz), askSize: bestSize(book.levels[1]?.[0]?.px ?? null, book.levels[1]?.[0]?.sz) });
    }
    else if (decoded.channel === 'activeAssetCtx' && row?.ctx) add(row.coin, null, { mark: row.ctx.markPx, fundingRate: row.ctx.funding, fundingIntervalHours: 1, nextFundingAt: Math.floor(receivedAt / HOUR + 1) * HOUR });
  } else if (exchangeId === 'lighter') {
    const byMarket = context.marketIdIndex;
    if (decoded.channel?.startsWith('ticker:') && decoded.ticker) {
      const row = decoded.ticker, m = byMarket.get(decoded.channel.split(':')[1]);
      const us = row.last_updated_at ?? decoded.last_updated_at;
      const usNum = number(us, true);
      const usIsMicro = usNum !== null && usNum > 1e14;
      const usMs = usNum === null ? null : usIsMicro ? Math.floor(usNum / 1000) : usNum < 1e11 ? usNum * 1000 : usNum;
      const sourceTime = usMs ?? timestamp(decoded.timestamp);
      if (m && (row.s === undefined || row.s === m.symbol)) {
        context.bboTimes ??= new Map();
        if (sourceTime !== null && sourceTime < (context.bboTimes.get(m.id) ?? 0)) return out;
        if (sourceTime !== null) context.bboTimes.set(m.id, sourceTime);
        add(m.symbol, sourceTime, { bid: bestPrice(row.b?.price ?? null, row.b?.size), ask: bestPrice(row.a?.price ?? null, row.a?.size), bidSize: bestSize(row.b?.price ?? null, row.b?.size), askSize: bestSize(row.a?.price ?? null, row.a?.size) }, us ?? decoded.timestamp, usIsMicro ? 'us' : 'ms');
      }
    } else if (decoded.channel?.startsWith('market_stats:') && decoded.market_stats) {
      const stats = decoded.market_stats;
      const entries = stats.market_id !== undefined ? [stats] : Object.values(stats);
      for (const row of entries) {
        if (!row || typeof row !== 'object') continue;
        const m = byMarket.get(String(row.market_id));
        if (!m || (row.symbol !== undefined && row.symbol !== m.symbol)) continue;
        if (row.current_funding_rate === undefined && row.best_bid_price === undefined && row.best_ask_price === undefined
          && row.mark_price === undefined && row.last_trade_price === undefined && row.index_price === undefined) continue;
        // Stats rates are percentage points, hourly. Last paid funding_rate is
        // intentionally not substituted for estimated current_funding_rate.
        const rate = number(row.current_funding_rate);
        add(m.symbol, decoded.timestamp, { bid: row.best_bid_price, ask: row.best_ask_price, mark: row.mark_price, equityIndex: row.index_price, last: row.last_trade_price, fundingRate: row.current_funding_rate === undefined ? undefined : rate === null ? null : rate / 100,
          fundingIntervalHours: 1, nextFundingAt: Math.floor((timestamp(decoded.timestamp) || receivedAt) / HOUR + 1) * HOUR });
      }
    }
  }
  return out;
}
