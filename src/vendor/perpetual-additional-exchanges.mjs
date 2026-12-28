// 复制自 project-aggregation 工作台 modules/monitor/modules/perpetual/additional-exchanges.mjs（提交 c84ba27），改了相对导入路径，AbortSignal.any 改用 ../any-signal.mjs（Node 24.15 下与长期信号组合会泄漏内存）；另按 perpetual-equities.mjs 的核对清单扩充两处的每股合约（docs/monitor.md《股票类合约跨所配对》）。
// Public feeds only. Robinhood Lighter is a separate deployment and order book;
// Entropy is the `io` HIP-3 namespace, not Hyperliquid's native perpetual venue.
import {
  AUXILIARY_BOOK_POLL_MS, LIGHTER_TICKER_RECONNECT_BASE_MS, LIGHTER_TICKER_SHARD_GAP_MS,
  LIGHTER_TICKER_START_DELAY_MS, MAX_CATALOG_BYTES, RH_LIGHTER_BOOK_CONFIRM_MS,
  RH_LIGHTER_TICKER_MAX_SHARDS, RH_LIGHTER_TICKER_SEND_MS, RH_LIGHTER_TICKER_SHARD_SIZE,
} from './perpetual-collection-policy.mjs';
import { readJsonResponse } from './response.mjs';
import { anySignal } from '../any-signal.mjs';
import { verifiedEquityTicker } from './perpetual-equities.mjs';
import { equitySourceWindow } from './perpetual-stream.mjs';
export { ADDITIONAL_EXCHANGES } from './perpetual-venues.mjs';

const HOUR = 3_600_000;
const LIGHTER_TICKER_PRIORITY = new Map([
  'BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'SUI', 'BNB', 'AVAX', 'LINK',
  'ARB', 'OP', 'ADA', 'LTC', 'AAVE', 'UNI', 'NEAR', 'APT', 'ENA', 'TON', 'ZEC', 'PUMP',
  'EQUITY:SPY', 'EQUITY:NVDA', 'EQUITY:TSLA', 'EQUITY:AAPL', 'EQUITY:AMD', 'EQUITY:COIN', 'EQUITY:HOOD', 'EQUITY:MSTR',
].map((base, idx) => [base, idx]));

/** Build bounded, serially staggered auxiliary ticker/<market_id> specs isolated from market_stats/all. */
export function createLighterTickerSpecs(url, markets, { shardSize, maxShards, sendIntervalMs }) {
  const eligible = markets
    .filter(m => m.comparable !== false && Number.isInteger(m.marketId) && m.marketId >= 0)
    .sort((a, b) => {
      const pa = LIGHTER_TICKER_PRIORITY.get(a.base) ?? Number.MAX_SAFE_INTEGER;
      const pb = LIGHTER_TICKER_PRIORITY.get(b.base) ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return a.symbol.localeCompare(b.symbol);
    })
    .slice(0, shardSize * maxShards);
  const specs = [];
  let startDelayMs = LIGHTER_TICKER_START_DELAY_MS;
  for (let i = 0; i < eligible.length; i += shardSize) {
    const batch = eligible.slice(i, i + shardSize);
    specs.push({
      url,
      markets: batch,
      context: {},
      auxiliary: true,
      reconnectBaseMs: LIGHTER_TICKER_RECONNECT_BASE_MS,
      subscribe: batch.map(m => ({ type: 'subscribe', channel: `ticker/${m.marketId}` })),
      sendIntervalMs,
      startDelayMs,
      heartbeat: { type: 'ping' },
      heartbeatMs: 30_000,
    });
    startDelayMs += batch.length * sendIntervalMs + LIGHTER_TICKER_SHARD_GAP_MS;
  }
  return specs;
}

const RH_API = 'https://api.rh.lighter.xyz';
const HL_API = 'https://api.hyperliquid.xyz/info';
const ENTROPY_EQUITIES = new Set(['SNDK', 'NBIS', 'GPRO', 'IONQ']);
// SPCX left this list on 2026-11-30: the venue now lists it in the RWA funding tier (funding_premium_multiplier 50,
// Pre-IPO contracts use 1) and Binance, Bybit and Aster classify it as a listed US share at the same per-share price.
const RH_PREIPO = new Set(['OPENAI', 'ANTHROPIC', 'SHEIN']);
// Verified against the venue's public underlying_tracking contract descriptions
// and asset_type registry (robinhoodchain.lighter.xyz, 2026-09-19).
const RH_EQUITIES = new Set(['AAPL', 'AMD', 'AMZN', 'ASML', 'COIN', 'CRCL', 'GOOGL', 'HOOD', 'INTC', 'META', 'MSFT', 'MSTR', 'MU', 'NBIS', 'NVDA', 'ORCL', 'SNDK', 'TSLA']);
const RH_CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'ZEC', 'LIT', 'NEAR', 'SUI', 'VVV']);
const OSTIUM_API = 'https://metadata-backend.ostium.io';
const CLOSED_MARKET_STATUSES = new Set(['closed', 'frozen', 'halted', 'paused', 'inactive', 'offline']);

/**
 * 外部 RWA 数据源休市/冻结报价守卫（防 Ostium 等周末/节假日冻结旧价与 24/7 xyz 盘拼出 1,000+ bps 假价差）。
 * - 任何携带 `is_market_open === false` / `marketOpen === false` / `isMarketOpen === false` / `frozen === true`
 *   或休市状态的条目一律判定为不可交易（返回 false）；
 * - 对 Ostium 数据源执行默认拒绝（必须显式携带 `is_market_open === true` / `marketOpen === true` 才放行）。
 */
export function isExternalMarketOpen(item, exchangeId = '') {
  if (!item || typeof item !== 'object') return false;
  if (
    item.is_market_open === false
    || item.marketOpen === false
    || item.isMarketOpen === false
    || item.market_open === false
    || item.frozen === true
    || item.quoteFrozen === true
    || item.isFrozen === true
  ) {
    return false;
  }
  for (const rawStatus of [item.marketStatus, item.market_status, item.trading_status, item.tradingStatus]) {
    if (typeof rawStatus === 'string' && CLOSED_MARKET_STATUSES.has(rawStatus.trim().toLowerCase())) {
      return false;
    }
  }
  if (exchangeId === 'ostium') {
    return item.is_market_open === true
      || item.marketOpen === true
      || item.isMarketOpen === true
      || item.market_open === true;
  }
  return true;
}

/**
 * 解析并过滤 Ostium `/PricePublish/latest-prices`（或等价 WS 帧），强制剔除 `is_market_open !== true` 的休市冻结报价。
 */
export function parseOstiumLatestPrices(payload, markets = [], receivedAt = Date.now()) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.prices)
      ? payload.prices
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
  if (!rows.length) return [];
  const bySymbol = new Map();
  for (const market of markets) {
    if (market?.exchange === 'ostium' && typeof market.symbol === 'string') {
      bySymbol.set(market.symbol.toUpperCase(), market);
    }
  }
  const out = [];
  for (const item of rows) {
    if (!isExternalMarketOpen(item, 'ostium')) continue;
    const fromSym = typeof item.from === 'string' ? item.from.trim().toUpperCase() : '';
    const toSym = typeof item.to === 'string' ? item.to.trim().toUpperCase() : 'USD';
    const rawSym = typeof item.symbol === 'string'
      ? item.symbol.trim().toUpperCase()
      : (fromSym ? `${fromSym}${toSym}` : '');
    if (!rawSym) continue;
    const bid = price(item.bid ?? item.best_bid_price);
    const ask = price(item.ask ?? item.best_ask_price);
    const mid = price(item.mid ?? item.mark_price) ?? (bid !== null && ask !== null && ask >= bid ? (bid + ask) / 2 : null);
    if (bid !== null && ask !== null && ask < bid) continue;
    if (bid === null && ask === null && mid === null) continue;
    const ticker = fromSym || rawSym.replace(/USD$/, '');
    const share = verifiedEquityTicker('hl-xyz', `xyz:${ticker}`) === ticker
      || verifiedEquityTicker('lighter', ticker) === ticker
      || RH_EQUITIES.has(ticker);
    const market = bySymbol.get(rawSym) ?? {
      id: `ostium:${rawSym}`,
      exchange: 'ostium',
      symbol: rawSym,
      base: share ? `EQUITY:${ticker}` : `OSTIUM:${ticker}:CONTRACT`,
      displayBase: ticker,
      quoteCurrency: 'USDC',
      collateralCurrency: 'USDC',
      multiplier: 1,
      assetClass: share ? 'equity' : 'other',
      identitySource: share ? 'ostium:verified-equity' : 'ostium:unverified',
      contractUnit: share ? '每股' : 'Ostium 独立合约规格',
      comparable: share,
    };
    const sourceTime = timestamp(item.timestampMs ?? item.timestamp ?? item.updated_at) ?? receivedAt;
    const fields = { is_market_open: true };
    if (bid !== null) fields.bid = bid;
    if (ask !== null) fields.ask = ask;
    if (mid !== null) fields.mark = mid;
    if (present(item.fundingRate ?? item.current_funding_rate)) {
      const r = finite(item.fundingRate ?? item.current_funding_rate);
      if (r !== null) {
        fields.fundingRate = r;
        fields.fundingIntervalHours = finite(item.fundingIntervalHours) ?? 1;
      }
    }
    out.push(quote(market, receivedAt, sourceTime, fields));
  }
  return out;
}
const present = value => value !== undefined;
const finite = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) ? Number(value) : null;
const price = value => { const number = finite(value); return number !== null && number > 0 ? number : null; };
function timestamp(value) {
  const number = price(value);
  if (number === null) return null;
  return number > 1e14 ? Math.floor(number / 1000) : number < 1e11 ? number * 1000 : number;
}
function quote(market, receivedAt, sourceTime, fields, venueTime = sourceTime, unit = 'ms') {
  const equity = market.base.startsWith('EQUITY:'), range = equity ? equitySourceWindow(venueTime, unit) : null;
  return { id: market.id, exchange: market.exchange, symbol: market.symbol, base: market.base, displayBase: market.displayBase, quoteCurrency: market.quoteCurrency, collateralCurrency: market.collateralCurrency, multiplier: market.multiplier, ...(typeof market.assetClass === 'string' ? { assetClass: market.assetClass } : {}), ...(typeof market.identitySource === 'string' ? { identitySource: market.identitySource } : {}), ...(typeof market.identityVerified === 'boolean' ? { identityVerified: market.identityVerified } : {}), ...(typeof market.contractUnit === 'string' ? { contractUnit: market.contractUnit } : {}), ...(typeof market.comparable === 'boolean' ? { comparable: market.comparable } : {}), receivedAt, sourceTime: range ? Math.floor(range[0] / 1_000) : sourceTime, ...(equity ? { equitySourceUs: range } : {}), transport: 'ws', ...fields };
}
async function request(url, options, fetchImpl, signal) {
  const requestSignal = anySignal([signal], 15_000);
  const response = await fetchImpl(url, { ...options, signal: requestSignal });
  if (!response.ok) throw new Error(`公开合约目录请求失败 (${response.status})`);
  return readJsonResponse(response, { maxBytes: MAX_CATALOG_BYTES, signal: requestSignal });
}

export function entropyShareIdentity(symbol, verifiedTicker = verifiedEquityTicker) {
  const displayBase = symbol.slice(3);
  const preipo = ['OAI', 'ANTH'].includes(displayBase);
  const share = !preipo && (ENTROPY_EQUITIES.has(displayBase) || verifiedTicker('entropy', symbol) === displayBase);
  const base = share ? `EQUITY:${displayBase}` : `ENTROPY:${displayBase}:${preipo ? 'MARKETCAP' : 'CONTRACT'}`;
  return { base, displayBase, comparable: share, contractUnit: share ? '每股' : preipo ? '每 1 美元报价代表 10 亿美元市值' : 'Entropy 独立合约规格' };
}

export async function discoverAdditionalMarkets(exchangeId, { fetchImpl = fetch, signal, now = Date.now() } = {}) {
  if (exchangeId === 'rh-lighter') {
    const data = await request(`${RH_API}/api/v1/orderBookDetails`, {}, fetchImpl, signal);
    if (data.code !== 200 || !Array.isArray(data.order_book_details)) throw new Error('rh-Lighter 合约目录格式异常');
    return data.order_book_details.filter(item => item.market_type === 'perp' && item.status === 'active' && Number.isInteger(item.market_id) && typeof item.symbol === 'string' && item.symbol.length > 0).map(item => {
      const crypto = RH_CRYPTO.has(item.symbol), preipo = RH_PREIPO.has(item.symbol);
      // The hand-checked lists above win; the price-checked list only adds RWA-tier contracts they do not name.
      const verifiedUnits = Number(item.funding_premium_multiplier) === 50 && Number(item.multiplier) === 1 && Number(item.quote_multiplier) === 1;
      // Older manual entries predate these directory fields. An explicitly changed unit invalidates that evidence.
      const manual = RH_EQUITIES.has(item.symbol);
      const knownShare = !crypto && !preipo && (manual || verifiedEquityTicker('rh-lighter', item.symbol) === item.symbol);
      const unitConflict = (item.funding_premium_multiplier !== undefined && Number(item.funding_premium_multiplier) !== 50)
        || (item.multiplier !== undefined && Number(item.multiplier) !== 1) || (item.quote_multiplier !== undefined && Number(item.quote_multiplier) !== 1);
      const share = knownShare && (manual ? !unitConflict : verifiedUnits);
      const base = share ? `EQUITY:${item.symbol}` : crypto ? item.symbol : `RH-LIGHTER:${item.symbol}:${preipo ? 'PREIPO' : 'CONTRACT'}`;
      // The public directory reports percentage units for the Standard tier.
      // Premium/Plus account fees are different and require an account override.
      // https://apidocs.rh.lighter.xyz/reference/orderbooks
      const feePercent = finite(item.taker_fee);
      const takerFeeRate = feePercent !== null && feePercent >= 0 && feePercent <= 10 ? feePercent / 100 : null;
      const contractUnit = knownShare && !share ? `每股口径待复核（资金费档 ${item.funding_premium_multiplier ?? '缺失'}，乘数 ${item.multiplier ?? '缺失'}，报价乘数 ${item.quote_multiplier ?? '缺失'}）`
        : share ? '每股' : crypto ? '每枚' : preipo ? '平台独立 Pre-IPO 规格' : 'rh-Lighter 独立合约规格';
      const assetClass = share ? 'equity' : crypto ? 'crypto' : 'other';
      const identitySource = share ? 'rh-lighter:verified-equity' : crypto ? 'rh-lighter:verified-crypto' : 'rh-lighter:unverified';
      const identityVerified = crypto
        && (item.funding_premium_multiplier === undefined || Number(item.funding_premium_multiplier) === 100)
        && (item.multiplier === undefined || Number(item.multiplier) === 1)
        && (item.quote_multiplier === undefined || Number(item.quote_multiplier) === 1);
      return { id: `rh-lighter:${item.symbol}`, exchange: 'rh-lighter', symbol: item.symbol, base, displayBase: item.symbol, quoteCurrency: 'USDG', collateralCurrency: 'USDG', multiplier: 1, assetClass, identitySource, identityVerified, fundingIntervalHours: 1, marketId: item.market_id, contractUnit, comparable: share || crypto, takerFeeRate, takerFeeAt: takerFeeRate === null ? null : now, takerFeeSource: takerFeeRate === null ? null : 'rh-lighter-standard' };
    });
  }
  if (exchangeId === 'entropy') {
    const data = await request(HL_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'meta', dex: 'io' }) }, fetchImpl, signal);
    if (!Array.isArray(data.universe) || data.collateralToken !== 0) throw new Error('Entropy 合约目录或抵押资产发生变化');
    return data.universe.filter(item => !item.isDelisted && typeof item.name === 'string' && /^io:[A-Za-z0-9._-]+$/.test(item.name)).map(item => {
      const symbol = item.name;
      // Tier-0 API fees on USDC collateral; market-specific deployer and growth
      // multipliers are read from the existing directory, never assumed.
      // https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees
      const deployerScale = finite(item.deployerFeeScale);
      const knownGrowth = item.growthMode === 'enabled' || item.growthMode === 'disabled';
      const takerFeeRate = deployerScale !== null && deployerScale >= 0 && deployerScale <= 3 && knownGrowth
        ? 0.00045 * (deployerScale < 1 ? 1 + deployerScale : 2 * deployerScale) * (item.growthMode === 'enabled' ? 0.1 : 1) : null;
      // New markets and market-cap contracts must not collide with unrelated CEX
      // tokens or similarly named per-share products. Review their specs first.
      const identity = entropyShareIdentity(symbol);
      const assetClass = identity.comparable ? 'equity' : 'other';
      const identitySource = identity.comparable ? 'entropy:verified-equity' : 'entropy:unverified';
      return { id: `entropy:${symbol}`, exchange: 'entropy', symbol, ...identity, assetClass, identitySource, quoteCurrency: 'USDC', collateralCurrency: 'USDC', multiplier: 1, fundingIntervalHours: 1, dex: 'io', takerFeeRate, takerFeeAt: takerFeeRate === null ? null : now, takerFeeSource: takerFeeRate === null ? null : 'entropy-standard' };
    });
  }
  if (exchangeId === 'ostium') {
    const data = await request(`${OSTIUM_API}/PricePublish/latest-prices`, {}, fetchImpl, signal);
    const openQuotes = parseOstiumLatestPrices(data, [], now);
    return openQuotes.map(q => ({
      id: q.id,
      exchange: 'ostium',
      symbol: q.symbol,
      base: q.base,
      displayBase: q.displayBase,
      quoteCurrency: q.quoteCurrency,
      collateralCurrency: q.collateralCurrency,
      multiplier: q.multiplier,
      assetClass: q.assetClass,
      identitySource: q.identitySource,
      fundingIntervalHours: 1,
      contractUnit: q.contractUnit,
      comparable: q.comparable,
      takerFeeRate: 0.0005,
      takerFeeAt: now,
      takerFeeSource: 'ostium-standard',
    }));
  }
  throw new Error(`不支持的合约平台: ${exchangeId}`);
}

export function createAdditionalSubscriptions(exchangeId, markets) {
  const selected = markets.filter(market => market.exchange === exchangeId);
  if (!selected.length) return [];
  if (exchangeId === 'rh-lighter') {
    const wsUrl = `${RH_API.replace('https:', 'wss:')}/stream?readonly=true`;
    // Primary connection carries market_stats/all only; auxiliary ticker/<id> shards supply L1 bidSize/askSize under strict throttling.
    return [
      { url: wsUrl, markets: selected, context: {}, subscribe: [{ type: 'subscribe', channel: 'market_stats/all' }], sendIntervalMs: 400, heartbeat: { type: 'ping' }, heartbeatMs: 30000,
        poll: { messages: [{ type: 'unsubscribe', channel: 'market_stats/all' }, { type: 'subscribe', channel: 'market_stats/all' }], intervalMs: RH_LIGHTER_BOOK_CONFIRM_MS, sendIntervalMs: 400, afterSnapshot: 'subscribed/market_stats' } },
      ...createLighterTickerSpecs(wsUrl, selected, { shardSize: RH_LIGHTER_TICKER_SHARD_SIZE, maxShards: RH_LIGHTER_TICKER_MAX_SHARDS, sendIntervalMs: RH_LIGHTER_TICKER_SEND_MS }),
    ];
  }
  if (exchangeId === 'entropy') {
    const chunks = [];
    for (let index = 0; index < selected.length; index += 80) {
      const batch = selected.slice(index, index + 80);
      chunks.push({ url: 'wss://api.hyperliquid.xyz/ws', markets: batch, context: {}, subscribe: batch.flatMap(market => ['bbo', 'activeAssetCtx'].map(type => ({ method: 'subscribe', subscription: { type, coin: market.symbol } }))), sendIntervalMs: 50, startDelayMs: chunks.length * 1500, heartbeat: { method: 'ping' }, heartbeatMs: 30000,
        // Share Hyperliquid's host-wide auxiliary budget; active BBO needs no
        // extra request. Rate-limit backoff must not drop its live subscription.
        poll: { messages: batch.map((market, id) => ({ method: 'post', id, request: { type: 'info', payload: { type: 'l2Book', coin: market.symbol } } })), intervalMs: AUXILIARY_BOOK_POLL_MS, sendIntervalMs: 100, staleBookAfterMs: 15000, maxPerMinute: 60 } });
    }
    return chunks;
  }
  return [];
}

export function parseAdditionalMessage(exchangeId, payload, markets, receivedAt = Date.now(), context = {}) {
  if (!payload || typeof payload !== 'object') return [];
  if (payload.error || payload.channel === 'error' || (payload.channel === 'post' && payload.data?.response?.type === 'error')) {
    const errCode = payload.error?.code ?? payload.code;
    const raw = payload.error?.message || payload.error || payload.data?.response?.payload || payload.data;
    const text = String(typeof raw === 'object' ? JSON.stringify(raw) : raw);
    const prefix = errCode !== undefined && !text.includes(String(errCode)) ? `[code=${errCode}] ` : '';
    throw new Error(`${exchangeId} WebSocket: ${(prefix + text).slice(0, 300)}`);
  }
  if (context.indexMarkets !== markets || context.indexExchange !== exchangeId) {
    context.indexMarkets = markets; context.indexExchange = exchangeId;
    context.marketIndex = new Map(); context.marketIdIndex = new Map();
    for (const market of markets) if (market.exchange === exchangeId) { context.marketIndex.set(market.symbol, market); if (market.marketId !== undefined) context.marketIdIndex.set(market.marketId, market); }
  }
  if (exchangeId === 'ostium') {
    return parseOstiumLatestPrices(payload, markets, receivedAt);
  }
  if (exchangeId === 'rh-lighter') {
    const match = /^ticker:(\d+)$/.exec(payload.channel ?? '');
    if (match && payload.ticker && ['subscribed/ticker', 'update/ticker'].includes(payload.type)) {
      if (!isExternalMarketOpen(payload.ticker, exchangeId)) return [];
      const market = context.marketIdIndex.get(Number(match[1]));
      if (!market || (payload.ticker.s !== undefined && payload.ticker.s !== market.symbol)) return [];
      const us = payload.ticker.last_updated_at ?? payload.last_updated_at;
      const usNum = price(us);
      const usIsMicro = usNum !== null && usNum > 1e14;
      const sourceTime = timestamp(us ?? payload.timestamp);
      context.bboTimes ??= new Map();
      if (sourceTime !== null && sourceTime < (context.bboTimes.get(market.id) ?? 0)) return [];
      if (sourceTime !== null) context.bboTimes.set(market.id, sourceTime);
      const side = value => price(value?.size) === null ? null : price(value?.price);
      const sideSize = value => side(value) === null ? null : price(value?.size);
      return [quote(market, receivedAt, sourceTime, { bid: side(payload.ticker.b), ask: side(payload.ticker.a), bidSize: sideSize(payload.ticker.b), askSize: sideSize(payload.ticker.a) }, us ?? payload.timestamp, usIsMicro ? 'us' : 'ms')];
    }
    if (!/^market_stats:(?:all|\d+)$/.test(payload.channel ?? '') || !['subscribed/market_stats', 'update/market_stats'].includes(payload.type) || !payload.market_stats) return [];
    const stats = payload.channel === 'market_stats:all' ? Object.values(payload.market_stats) : [payload.market_stats];
    const parsedTime = timestamp(payload.timestamp);
    const out = [];
    for (let i = 0; i < stats.length; i++) {
      const item = stats[i];
      if (!isExternalMarketOpen(item, exchangeId)) continue;
      const market = context.marketIdIndex.get(item?.market_id);
      if (!market || market.symbol !== item?.symbol) continue;
      const fields = {};
      let hasFields = false;
      if (present(item.best_bid_price)) { fields.bid = price(item.best_bid_price); hasFields = true; }
      if (present(item.best_ask_price)) { fields.ask = price(item.best_ask_price); hasFields = true; }
      if (present(item.mark_price)) { fields.mark = price(item.mark_price); hasFields = true; }
      if (market.base.startsWith('EQUITY:') && present(item.index_price)) { fields.equityIndex = price(item.index_price); hasFields = true; }
      if (present(item.last_trade_price)) { fields.last = price(item.last_trade_price); hasFields = true; }
      if (present(item.current_funding_rate)) {
        const rate = finite(item.current_funding_rate);
        fields.fundingRate = rate === null ? null : rate / 100;
        fields.fundingIntervalHours = 1;
        fields.nextFundingAt = rate === null ? null : Math.floor((parsedTime || receivedAt) / HOUR + 1) * HOUR;
        hasFields = true;
      }
      // Only present price fields confirm a book. Mark/funding-only frames
      // remain partial and cannot refresh a cached price.
      if (hasFields) out.push(quote(market, receivedAt, parsedTime, fields, payload.timestamp));
    }
    return out;
  }
  if (exchangeId === 'entropy') {
    const bookResponse = payload.channel === 'post' && payload.data?.response?.type === 'info' && payload.data.response.payload?.type === 'l2Book';
    const data = bookResponse ? payload.data.response.payload.data : payload.data;
    if (!data || typeof data.coin !== 'string') return [];
    const market = context.marketIndex.get(data.coin);
    if (!market) return [];
    const levels = bookResponse && Array.isArray(data.levels) && data.levels.length === 2 ? [data.levels[0]?.[0] ?? null, data.levels[1]?.[0] ?? null] : data.bbo;
    if ((bookResponse || payload.channel === 'bbo') && Array.isArray(levels) && levels.length === 2) {
      const sourceTime = timestamp(data.time);
      context.bboTimes ??= new Map();
      if (sourceTime !== null && sourceTime < (context.bboTimes.get(market.id) ?? 0)) return [];
      if (sourceTime !== null) context.bboTimes.set(market.id, sourceTime);
      const side = value => price(value?.sz) === null ? null : price(value?.px);
      const sideSize = value => { const sz = side(value) === null ? null : price(value?.sz); return sz === null ? null : sz * (market.multiplier || 1); };
      return [quote(market, receivedAt, sourceTime, { bid: side(levels[0]), ask: side(levels[1]), bidSize: sideSize(levels[0]), askSize: sideSize(levels[1]) })];
    }
    if (payload.channel === 'activeAssetCtx' && data.ctx) {
      if (!isExternalMarketOpen(data.ctx, exchangeId)) return [];
      const fields = {};
      if (present(data.ctx.markPx)) fields.mark = price(data.ctx.markPx);
      if (market.base.startsWith('EQUITY:') && present(data.ctx.oraclePx)) fields.equityIndex = price(data.ctx.oraclePx);
      if (present(data.ctx.funding)) {
        const rate = finite(data.ctx.funding);
        fields.fundingRate = rate;
        fields.fundingIntervalHours = 1;
        fields.nextFundingAt = rate === null ? null : Math.floor(receivedAt / HOUR + 1) * HOUR;
      }
      return Object.keys(fields).length ? [quote(market, receivedAt, null, fields)] : [];
    }
  }
  return [];
}

export function getAdditionalControlResponse(exchangeId, payload) {
  return exchangeId === 'rh-lighter' && payload?.type === 'ping' ? { type: 'pong' } : null;
}
