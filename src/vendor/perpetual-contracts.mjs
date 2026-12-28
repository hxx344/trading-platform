// 从 perpetual-exchanges.mjs（工作台 c84ba27）提取。币种阶段与行情服务共用 Gate、Bybit 目录和合约身份校验。
// 此处不引入行情订阅、盘口或历史读取器，以免仅升级行情服务时也需要重启执行器。
import { MAX_CATALOG_BYTES } from './perpetual-collection-policy.mjs';
import { ExchangeResponseError, readJsonResponse } from './response.mjs';
import { canonicalBase } from './asset-identity.mjs';
import { verifiedEquityTicker, verifiedEquityUnderlying } from './perpetual-equities.mjs';
import { anySignal } from '../any-signal.mjs';

const BYBIT_CATALOG_PAGE_SIZE = 1_000;
const STABLE_QUOTES = new Set(['USDT', 'USDC', 'USD1']);
// Explicit underlying names avoid stripping numbers from actual tokens such as 1INCH.
const SCALED_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'XEC', 'SATS', 'RATS', 'CAT', 'CHEEMS', 'BABYDOGE', 'WHY', 'MOG', 'TOSHI', 'NOT', 'BTT', 'DOGS', 'TURBO', 'MUMU', 'NEIRO', 'APU']);
const HL_SCALED = new Set(['kPEPE', 'kSHIB', 'kBONK', 'kFLOKI', 'kLUNC', 'kDOGS']);
const VERIFIED_US_SHARES = new Set(['SNDK', 'NBIS', 'GPRO', 'IONQ']);

function number(value, positive = false) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const result = Number(value);
  return Number.isFinite(result) && (!positive || result > 0) ? result : null;
}

function timestamp(value, unit = 'ms') {
  const n = number(value, true);
  if (n === null) return null;
  return unit === 's' ? n * 1000 : unit === 'us' ? Math.floor(n / 1000) : n;
}

function listingTime(value, now) {
  const listedAt = timestamp(value);
  return Number.isSafeInteger(listedAt) && listedAt >= Date.UTC(2000, 0, 1) && listedAt <= now ? { listedAt } : {};
}

export function normalizeUnderlying(rawBase, exchange = '') {
  const raw = String(rawBase ?? '');
  if (exchange === 'hyperliquid' && HL_SCALED.has(raw)) return { base: raw.slice(1).toUpperCase(), multiplier: 1000 };
  const match = raw.toUpperCase().match(/^(1000|10000|100000|1000000|10000000)([A-Z][A-Z0-9]*)$/);
  if (match && SCALED_BASES.has(match[2])) return { base: match[2], multiplier: Number(match[1]) };
  // Preserve namespaces, e.g. HIP-3 assets, instead of guessing equivalence.
  return { base: canonicalBase(exchange, raw.toUpperCase()), multiplier: 1 };
}

function market(exchange, symbol, rawBase, quoteCurrency, extra = {}) {
  return { id: `${exchange}:${symbol}`, exchange, symbol, rawBase, ...normalizeUnderlying(rawBase, exchange), quoteCurrency, delisting: false, delistingAt: null, reduceOnly: false, reduceOnlyAt: null, ...extra };
}

function takerMetadata(value, source, now, scale = 1) {
  const parsed = number(value);
  const takerFeeRate = parsed !== null && parsed >= 0 && parsed / scale <= 0.1 ? parsed / scale : null;
  return { takerFeeRate, takerFeeAt: takerFeeRate === null ? null : now, takerFeeSource: source };
}

/** Retail VIP0 rates; fee-group-info contains Pro/MM schedules instead.
 * Innovation contracts use 0.11%; standard crypto and TradFi stock/ETF linear
 * perpetuals use VIP0 0.055%. Other categories (commodity/forex/index or
 * unknown) remain null and require an account override.
 * https://www.bybit.com/en/help-center/article/Trading-Fee-Structure
 * https://bybit-exchange.github.io/docs/v5/market/instrument
 */
function bybitTakerMetadata(row, now) {
  const type = typeof row.symbolType === 'string' ? row.symbolType.toLowerCase() : null;
  const rate = type === 'innovation' ? 0.0011 : type !== null && ['', 'crypto', 'stock', 'etf'].includes(type) ? 0.00055 : null;
  return takerMetadata(rate, 'bybit-standard', now);
}

/** Explicit perpetual delisting metadata from the existing bulk directories.
 * Missing metadata means no published signal in this feed, not a guarantee.
 * Binance/Aster deliveryDate is milliseconds; 4133404800000 is their exact
 * normal perpetual placeholder (2100-12-25T08:00:00Z), not a real expiry.
 * https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data#exchange-information
 * https://asterdex.github.io/aster-api-website/futures/market-data/#exchange-information
 * Bybit deliveryTime and OKX expTime explicitly include perpetual delisting.
 * https://bybit-exchange.github.io/docs/v5/market/instrument
 * https://www.okx.com/docs-v5/en/#public-data-rest-api-get-instruments
 * Bitget offTime is the halt deadline; -1 means normal. maintainTime and
 * limitOpenTime are separate and must not imply a delisting announcement.
 * https://www.bitget.com/api-doc/classic/contract/market/Get-All-Symbols-Contracts
 * Gate timestamps default to seconds. delisted_time is the final deadline;
 * delisting_time is ONLY the start of reduce-only trading, never the deadline.
 * https://www.gate.com/docs/developers/apiv4/en/futures/
 */
function delistingMetadata(exchange, row) {
  let value;
  if (exchange === 'binance' || exchange === 'aster') value = row.deliveryDate;
  else if (exchange === 'bybit') value = row.deliveryTime;
  else if (exchange === 'okx') value = row.expTime;
  else if (exchange === 'bitget') value = row.offTime;
  else if (exchange === 'gate') value = row.delisted_time;
  let delistingAt = timestamp(value, exchange === 'gate' ? 's' : 'ms');
  if (!Number.isSafeInteger(delistingAt) || delistingAt > 8_640_000_000_000_000
    || (['binance', 'aster'].includes(exchange) && delistingAt === 4_133_404_800_000)) delistingAt = null;
  return { delisting: delistingAt !== null || (exchange === 'gate' && row.in_delisting === true), delistingAt };
}

/** Explicit reduce-only / open-restriction metadata separate from final delisting deadlines.
 * Gate delisting_time (seconds) marks reduce-only start; Bitget limitOpenTime (ms, -1 normal) marks open-order halt.
 */
function reduceOnlyMetadata(exchange, row, now = Date.now()) {
  let reduceOnlyAt = null;
  if (exchange === 'gate') reduceOnlyAt = timestamp(row.delisting_time, 's');
  else if (exchange === 'bitget') reduceOnlyAt = timestamp(row.limitOpenTime, 'ms');
  if (!Number.isSafeInteger(reduceOnlyAt) || reduceOnlyAt > 8_640_000_000_000_000) reduceOnlyAt = null;
  const reduceOnly = (exchange === 'gate' && row.in_delisting === true) || (reduceOnlyAt !== null && reduceOnlyAt <= now);
  return { reduceOnly, reduceOnlyAt };
}

/** Symbols are not asset identities. Classified non-crypto contracts are isolated
 * until their underlying, unit and corporate-action treatment are verified.
 * Official fields: Bybit symbolType/underlyingTicker; OKX instCategory/ruleType;
 * Gate contract_type/is_pre_market; Aster underlyingSubType/symbolType.
 * Lighter's documented FundingPremiumMultiplier is 1 for crypto, 1/2 for RWA,
 * 1/100 for pre-IPO; orderBookDetails encodes those as 100, 50 and 1.
 * https://docs.lighter.xyz/trading/funding
 */
export function classifyMarketIdentity(exchange, rawBase, metadata = {}) {
  const raw = String(rawBase).toUpperCase();
  // Gate's EDGE is Definitive on Base, not edgeX (Binance's EDGE).
  // https://api.gateio.ws/api/v4/spot/currencies/EDGE
  if (exchange === 'gate' && raw === 'EDGE') return { base: 'GATE:EDGE:DEFINITIVE', displayBase: raw, assetClass: 'crypto', comparable: false, contractUnit: 'Definitive (Base)，与 edgeX 不同标的', identitySource: 'Gate spot currencies/EDGE: Definitive; 0xed6e000def95780fb89734c07ee2ce9f6dcaf110' };
  // Mainnet's official asset registry names this AI "Artificial Inu";
  // Binance's AI is Sleepless AI. Do not use the ticker as a common identity.
  if (exchange === 'lighter' && raw === 'AI') return { base: 'LIGHTER:AI:ARTIFICIAL-INU', displayBase: raw, assetClass: 'crypto', comparable: false, contractUnit: 'Artificial Inu，与 Sleepless AI 不同标的', identitySource: 'https://app.lighter.xyz/assets/dist-BJmqjeUf.js: symbol AI, name Artificial Inu' };
  // Official listing names the token address; this is not Memeland's MEME.
  // https://x.com/Aster_DEX/status/2095786680758530107
  if (exchange === 'aster' && raw === 'MEME') return { base: 'ASTER:MEME:A-MEME-COIN', displayBase: raw, assetClass: 'crypto', comparable: false, contractUnit: 'A Meme Coin，与 Memeland MEME 不同标的', identitySource: 'Aster listing 2026-09-04: 0x385f4f8ae47651ce5f58f5265395a669f8281e18; https://x.com/Aster_DEX/status/2095786680758530107' };
  // Aster explicitly limits this AI market to the address in its 2026-08-31
  // listing; it must not inherit the Sleepless AI identity from other venues.
  if (exchange === 'aster' && raw === 'AI') return { base: 'ASTER:AI:CONTRACT', displayBase: raw, assetClass: 'crypto', comparable: false, contractUnit: 'Aster 指定地址 AI，与 Sleepless AI 分开', identitySource: 'Aster listing 2026-08-31: 0x2E8c31162b855A2ffa90F6F8634643Ad6F111e18; https://x.com/Aster_DEX/status/2094342472990412926' };
  // The official TradFi product mirrors the underlying US share price. Only
  // these four share contracts have also been independently matched to Entropy.
  // https://www.bybit.com/en/learn/bybit-tradfi/bybit-tradfi-perpetuals
  if (exchange === 'bybit' && VERIFIED_US_SHARES.has(raw) && metadata.symbol === `${raw}USDT` && metadata.symbolType === 'stock' && metadata.marketRegion === 'US' && metadata.underlyingTicker === raw && !metadata.isPreListing) return { base: `EQUITY:${raw}`, displayBase: raw, assetClass: 'equity', multiplier: 1, comparable: true, contractUnit: '每股', identitySource: 'Bybit US stock perpetual share-price specification + instrument underlyingTicker; matched to Entropy share contract' };
  const equity = equityIdentity(exchange, raw, metadata);
  if (equity) return equity;
  let classification = 'crypto', identitySource;
  if (exchange === 'bybit') {
    const type = String(metadata.symbolType || '').toLowerCase();
    if (type && !['innovation', 'crypto'].includes(type)) classification = type;
    if (metadata.isPreListing) classification = 'pre-market';
    identitySource = `symbolType=${metadata.symbolType ?? 'unknown'}`;
  } else if (exchange === 'okx') {
    if (metadata.ruleType === 'pre_market') classification = 'pre-market';
    else if (metadata.instCategory && !['1', '2'].includes(String(metadata.instCategory))) classification = `category-${metadata.instCategory}`;
    identitySource = `instCategory=${metadata.instCategory || 'unknown'};ruleType=${metadata.ruleType || 'normal'}`;
  } else if (exchange === 'gate') {
    if (metadata.is_pre_market) classification = 'pre-market';
    else if (metadata.contract_type && metadata.contract_type !== 'crypto') classification = metadata.contract_type;
    identitySource = `contract_type=${metadata.contract_type || 'crypto'};is_pre_market=${Boolean(metadata.is_pre_market)}`;
  } else if (exchange === 'aster' || exchange === 'binance') {
    const subtypes = (metadata.underlyingSubType || []).map(value => String(value).toLowerCase());
    if (subtypes.some(value => /pre.?launch|pre.?market|pre.?ipo/.test(value))) classification = 'pre-market';
    else if (metadata.contractType === 'TRADIFI_PERPETUAL' || subtypes.some(value => ['stock', 'etf', 'commodities', 'commodity', 'forex', 'index', 'indices', 'tradfi'].includes(value)) || (exchange === 'aster' && Number(metadata.symbolType) === 1)) classification = 'rwa';
    identitySource = `contractType=${metadata.contractType || ''};underlyingSubType=${subtypes.join(',')};symbolType=${metadata.symbolType ?? ''}`;
  } else if (exchange === 'lighter') {
    const multiplier = number(metadata.funding_premium_multiplier);
    // A missing/novel category must not default to a cross-venue crypto match.
    classification = multiplier === 100 ? 'crypto' : multiplier === 1 ? 'pre-market' : multiplier === 50 ? 'rwa' : 'unverified';
    identitySource = `funding_premium_multiplier=${metadata.funding_premium_multiplier ?? 'unknown'}`;
  }
  if (classification === 'crypto') return { assetClass: 'crypto', identitySource };
  return { base: `${exchange.toUpperCase()}:${classification.toUpperCase()}:${raw}`, displayBase: raw, multiplier: 1, assetClass: classification, comparable: false, contractUnit: '平台独立标的与合约单位；不按同名代码跨平台配对', identitySource };
}

/** A share or ETF contract joins the cross-venue EQUITY namespace only while both hold: the venue's own directory
 * still describes the row as a share product, and the (venue, ticker) is on the list whose per-share prices were
 * compared across venues (scripts/perpetual-equities.mjs). Either one failing leaves the contract isolated. The
 * list is keyed by contract, so another quote currency listed later for the same share is not covered by it. */
function equityIdentity(exchange, raw, metadata) {
  const symbol = exchange === 'okx' ? metadata.instId : exchange === 'gate' ? metadata.name : metadata.symbol;
  const ticker = verifiedEquityTicker(exchange, symbol);
  if (!ticker) return null;
  let evidence = null;
  if (exchange === 'bybit') {
    if (['stock', 'ETF'].includes(metadata.symbolType) && metadata.marketRegion && metadata.underlyingTicker === verifiedEquityUnderlying(exchange, symbol) && !metadata.isPreListing) evidence = `symbolType=${metadata.symbolType};marketRegion=${metadata.marketRegion};underlyingTicker=${metadata.underlyingTicker}`;
  } else if (exchange === 'binance') {
    if (metadata.contractType === 'TRADIFI_PERPETUAL' && ['EQUITY', 'HK_EQUITY', 'KR_EQUITY', 'CN_EQUITY'].includes(metadata.underlyingType)) evidence = `contractType=TRADIFI_PERPETUAL;underlyingType=${metadata.underlyingType}`;
  } else if (exchange === 'aster') {
    const subtypes = (metadata.underlyingSubType || []).map(value => String(value).toLowerCase());
    if (Number(metadata.symbolType) === 1 && subtypes.some(value => value === 'stock' || value === 'etf') && !subtypes.some(value => /pre.?launch|pre.?market|pre.?ipo/.test(value))) evidence = `symbolType=1;underlyingSubType=${subtypes.join(',')}`;
  } else if (exchange === 'okx') {
    if (String(metadata.instCategory) === '3' && metadata.ruleType === 'normal' && String(metadata.ctValCcy).toUpperCase() === raw && metadata.instId === `${metadata.ctValCcy}-${metadata.settleCcy}-SWAP` && Number(metadata.ctVal) > 0 && Number(metadata.ctMult) === 1) evidence = 'instCategory=3;ruleType=normal;ctMult=1';
  } else if (exchange === 'bitget') {
    if (metadata.isRwa === 'YES') evidence = 'isRwa=YES';
  } else if (exchange === 'gate') {
    if (metadata.contract_type === 'stocks' && metadata.is_pre_market === false) evidence = 'contract_type=stocks;is_pre_market=false';
  } else if (exchange === 'lighter') {
    if (number(metadata.funding_premium_multiplier) === 50 && number(metadata.multiplier) === 1 && number(metadata.quote_multiplier) === 1) evidence = 'funding_premium_multiplier=50;multiplier=1;quote_multiplier=1';
  }
  if (!evidence) {
    const fields = { bybit: ['symbolType', 'marketRegion', 'underlyingTicker', 'isPreListing'], binance: ['contractType', 'underlyingType'],
      aster: ['symbolType', 'underlyingSubType'], okx: ['instCategory', 'ruleType', 'ctValCcy', 'settleCcy', 'ctVal', 'ctMult'],
      bitget: ['isRwa'], gate: ['contract_type', 'is_pre_market'], lighter: ['funding_premium_multiplier', 'multiplier', 'quote_multiplier'] }[exchange];
    if (!fields) return null;
    const actual = fields.map(field => `${field}=${String(metadata[field] ?? '缺失')}`).join(', ');
    const expected = exchange === 'bybit' ? `，已核对的标的为 ${verifiedEquityUnderlying(exchange, symbol)}` : '';
    return { base: `${exchange.toUpperCase()}:EQUITY-REVIEW:${raw}`, displayBase: raw, assetClass: 'equity', multiplier: 1, comparable: false,
      contractUnit: `每股口径待复核（目录字段已变化：${actual}${expected}）`, identitySource: actual };
  }
  return { base: `EQUITY:${ticker}`, displayBase: ticker, assetClass: 'equity', multiplier: 1, comparable: true, contractUnit: '每股', identitySource: `${evidence};cross-venue per-share price check (scripts/perpetual-equities.mjs)` };
}

function assertArray(value, exchange) {
  if (!Array.isArray(value)) throw new Error(`${exchange}: invalid market list`);
  return value;
}

/** Bounded JSON response reader that uses streaming readJsonResponse for real Responses and checks size on streamless test doubles. */
export async function readBoundedJson(response, { maxBytes = MAX_CATALOG_BYTES, signal } = {}) {
  const length = response?.headers?.get?.('content-length');
  if (length !== null && length !== undefined) {
    const trimmed = String(length).trim();
    if (trimmed && (!/^\d+$/.test(trimmed) || Number(trimmed) > maxBytes)) {
      try { void response.body?.cancel?.()?.catch?.(() => {}); } catch { /* ignore */ }
      throw new ExchangeResponseError('response_limit');
    }
  }
  if (typeof response?.body?.getReader === 'function') {
    return readJsonResponse(response, { maxBytes, signal });
  }
  if (typeof response?.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ExchangeResponseError('response_limit');
    try { return JSON.parse(text); } catch { throw new ExchangeResponseError('invalid_data'); }
  }
  return response.json();
}

async function request(url, { fetchImpl, signal, maxBytes = MAX_CATALOG_BYTES }, body) {
  const requestSignal = anySignal([signal], 15_000);
  const response = await fetchImpl(url, { credentials: 'omit', signal: requestSignal, ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
  const data = await readBoundedJson(response, { maxBytes, signal: requestSignal });
  if (data?.retCode !== undefined && data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg || data.retCode}`);
  if (data?.code !== undefined && !['0', '00000', '200'].includes(String(data.code))) throw new Error(`${new URL(url).hostname}: ${data.msg || data.message || data.code}`);
  return data;
}

export function activeMarkets(rows, now) {
  // Do not subscribe after an explicit final deadline even if the directory's
  // operational status has not yet caught up. Missing deadlines impose no limit.
  return [...new Map(rows.filter(row => row.symbol && row.base && (row.delistingAt === null || row.delistingAt > now)).map(row => [row.id, row])).values()].sort((a, b) => a.base.localeCompare(b.base) || a.symbol.localeCompare(b.symbol));
}

export async function discoverLinearContracts(exchangeId, { fetchImpl = fetch, signal, now = Date.now() } = {}) {
  const options = { fetchImpl, signal, now, maxBytes: MAX_CATALOG_BYTES };
  let rows;
  if (exchangeId === 'bybit') {
    rows = [];
    let cursor = '';
    const seen = new Set();
    do {
      const data = await request(`https://api.bybit.com/v5/market/instruments-info?category=linear&limit=${BYBIT_CATALOG_PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, options);
      const page = assertArray(data.result?.list, exchangeId);
      if (page.length > BYBIT_CATALOG_PAGE_SIZE) throw new Error('Bybit: market page exceeds requested limit');
      rows.push(...page
        .filter(row => row.status === 'Trading' && row.contractType === 'LinearPerpetual' && !row.isPreListing && STABLE_QUOTES.has(row.quoteCoin) && row.settleCoin === row.quoteCoin)
        .map(row => {
          const identity = classifyMarketIdentity(exchangeId, row.baseCoin, row);
          const symbolType = typeof row.symbolType === 'string' ? row.symbolType.toLowerCase() : null;
          const identityVerified = identity.assetClass === 'crypto' && identity.comparable !== false
            && !row.isPreListing && !row.marketRegion && !row.underlyingTicker
            && symbolType !== null && ['', 'crypto', 'innovation'].includes(symbolType);
          return market(exchangeId, row.symbol, row.baseCoin, row.quoteCoin, { ...identity, ...delistingMetadata(exchangeId, row), ...listingTime(row.launchTime, now), ...bybitTakerMetadata(row, now), collateralCurrency: row.settleCoin, identityVerified, fundingIntervalHours: number(row.fundingInterval, true) === null ? null : Number(row.fundingInterval) / 60 });
        }));
      cursor = data.result.nextPageCursor ?? '';
      if (typeof cursor !== 'string' || cursor.length > 4096) throw new Error('Bybit: invalid pagination cursor');
      if (cursor && seen.has(cursor)) throw new Error('Bybit: repeated pagination cursor');
      seen.add(cursor);
      if (seen.size > 30) throw new Error('Bybit: excessive market pagination');
    } while (cursor);
  } else if (exchangeId === 'gate') {
    const data = await request('https://api.gateio.ws/api/v4/futures/usdt/contracts', options);
    rows = assertArray(data, exchangeId)
      // Keep announced delistings while trading. A true flag with zero open
      // positions is explicitly already delisted in Gate's contract schema.
      .filter(row => row.type === 'direct' && row.name?.endsWith('_USDT') && (!row.status || row.status === 'trading') && !(row.in_delisting === true && number(row.position_size) === 0))
      .map(row => {
        const rawBase = row.name.slice(0, -5);
        const identity = classifyMarketIdentity(exchangeId, rawBase, row);
        const identityVerified = identity.assetClass === 'crypto' && identity.comparable !== false
          && (row.contract_type === '' || row.contract_type === 'crypto') && row.is_pre_market === false;
        return market(exchangeId, row.name, rawBase, 'USDT', { ...identity, identityVerified, ...delistingMetadata(exchangeId, row), ...reduceOnlyMetadata(exchangeId, row, now), contractSize: number(row.quanto_multiplier, true), fundingIntervalHours: number(row.funding_interval, true) === null ? null : Number(row.funding_interval) / 3600 });
      });
  } else {
    throw new Error(`Unsupported exchange: ${exchangeId}`);
  }
  return activeMarkets(rows, now);
}

export { STABLE_QUOTES, assertArray, delistingMetadata, equityIdentity, listingTime, market, number, reduceOnlyMetadata, request, takerMetadata, timestamp };
