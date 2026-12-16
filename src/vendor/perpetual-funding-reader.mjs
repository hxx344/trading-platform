// 源自工作台 perpetual-funding-reader.mjs（c84ba27）。信号组合和同一主机的并发请求间隔复用本地实现。
// CEX 分页读取见 perpetual-funding-cex.ts，Lighter 解析见 exchange-funding-history.mjs。
import { createCexFundingHistoryReader, readBitgetFundingPage } from './perpetual-funding-cex.ts';
import { BITGET_WINDOW_MS, FUNDING_HISTORY_START } from './perpetual-funding-pages.ts';
import { parseLighterFundingPage } from './exchange-funding-history.mjs';
import { anySignal } from '../any-signal.mjs';
import { createHistoryRequestSpacing } from './perpetual-request-spacing.ts';
import { canonicalBase } from './asset-identity.mjs';
import { perpetualPriceIdentity } from './perpetual-price-history.ts';
import { PERPETUAL_FUNDING_LOOKBACK_MS } from './perpetual-funding-history.ts';
import { readJsonResponse } from './response.mjs';

const HOUR = 3_600_000;
const MAX_RANGE_MS = 4 * 24 * HOUR;
const MAX_PAGES = 32;
const CEX_EXCHANGES = new Set(['binance', 'bybit', 'okx', 'bitget', 'aster']);
const LIGHTER_HOSTS = { lighter: 'https://mainnet.zklighter.elliot.ai', 'rh-lighter': 'https://api.rh.lighter.xyz' };
const numeric = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) throw Error('历史资金费数值无效');
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw Error('历史资金费数值无效');
  return parsed;
};
const milliseconds = value => {
  const time = numeric(value);
  if (!Number.isSafeInteger(time) || time < FUNDING_HISTORY_START) throw Error('历史资金费时间戳无效');
  return time;
};
const seconds = value => {
  const time = numeric(value);
  if (!Number.isSafeInteger(time) || time < FUNDING_HISTORY_START / 1000 || time >= 100_000_000_000) throw Error('历史资金费秒时间戳无效');
  return milliseconds(time * 1000);
};
const object = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('历史资金费响应格式无效');
  return value;
};
const list = value => {
  if (!Array.isArray(value)) throw Error('历史资金费记录列表无效');
  return value;
};
const unsupported = reason => Object.assign(new Error(reason), { code: 'UNSUPPORTED' });
function add(records, time, inputRate) {
  const rate = numeric(inputRate);
  if (Math.abs(rate) > 1) throw Error('历史资金费率超出有效范围');
  if (records.has(time) && records.get(time) !== rate) throw Error('历史资金费结算记录冲突');
  records.set(time, rate);
}
const result = (records, range) => [...records].filter(([time]) => time >= range.from && time <= range.to).sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));

function validateMarket(market) {
  if (!market || typeof market.exchange !== 'string' || typeof market.symbol !== 'string' || !market.symbol.trim() || market.symbol.length > 160 || /[\s/?#&]/.test(market.symbol)) throw Error('历史资金费合约元数据无效');
  if (market.exchange === 'kraken') {
    if (!/^PF_[A-Z0-9]+USD$/.test(market.symbol) || market.quoteCurrency !== 'USD' || market.settlementCurrency !== 'USD'
      || market.contractKind !== 'linear' || market.multiplier !== 1 || market.identityVerified !== true || market.collateralCurrency !== 'MULTI'
      || canonicalBase('kraken', market.symbol.slice(3, -3)) !== market.base || market.fundingIntervalHours !== 1) {
      throw unsupported('Kraken 历史仅支持目录已核实、每小时结算的 PF 线性美元永续合约。');
    }
    return;
  }
  if (CEX_EXCHANGES.has(market.exchange)) {
    const currencies = ['aster', 'binance'].includes(market.exchange) ? ['USDT', 'USDC', 'USD1'] : ['USDT', 'USDC'];
    if (!currencies.includes(market.quoteCurrency)) throw unsupported('该计价币的历史资金费接口尚未核实。');
    if (market.exchange === 'bitget' && market.productType !== undefined && market.productType !== `${market.quoteCurrency}-FUTURES`) throw Error('Bitget 历史资金费产品类型不匹配');
    return;
  }
  if (market.exchange === 'gate') {
    // The connected Gate directory contains USDT linear contracts only.
    if (market.quoteCurrency !== 'USDT' || !/^[A-Z0-9._]+_USDT$/.test(market.symbol)) throw unsupported('Gate 暂只支持已接入的 USDT 永续合约历史资金费。');
    return;
  }
  if (market.exchange === 'hyperliquid' || market.exchange === 'entropy') {
    if (market.exchange === 'entropy' && !/^io:[A-Za-z0-9._-]+$/.test(market.symbol)) throw Error('Entropy 历史资金费合约命名空间不匹配');
    return;
  }
  if (Object.hasOwn(LIGHTER_HOSTS, market.exchange)) {
    if (!Number.isInteger(market.marketId) || market.marketId < 0 || market.marketId > 32767) throw Error('Lighter 历史资金费缺少有效市场编号');
    return;
  }
  throw unsupported('该平台尚未提供已核实的历史结算资金费接口。');
}

/** Catalog eligibility must use the same exact contract checks as a network read. */
export function fundingHistorySupported(market) {
  try { validateMarket(market); return true; }
  catch { return false; }
}

function retryAfter(response, now) {
  const header = response.headers?.get?.('retry-after');
  if (!header) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header) : NaN;
  const duration = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

// https://docs.kraken.com/api-reference/historical-funding-rates/historical-funding-rates.md
// https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications
// timestamp 是计提开始。仅在完整一小时结束后记 relativeFundingRate（小数，正数多付空）。
// 接口仅按原生 symbol 返回一整包，无日期和分页参数。按身份暂存已结算小时，
// 只复用逐笔齐全的窗口，空窗、缺口和下一期都要重新向交易所核验。
function createKrakenHistory() {
  const cache = new Map();
  const utc = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) throw Error('Kraken 资金费时间戳无效');
    const time = milliseconds(Date.parse(value));
    if (new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) throw Error('Kraken 资金费时间戳无效');
    return time;
  };
  return async (market, range, now, request) => {
    const key = JSON.stringify([perpetualPriceIdentity(market), market.listedAt ?? null]);
    const cached = cache.get(key);
    if (cached && now >= cached.at && now - cached.at < HOUR) {
      const rows = [];
      // 上市后的首个完整计提小时，最早也要到上市时间加一小时才会入账。
      let time = Math.ceil(Math.max(range.from, (market.listedAt ?? 0) + HOUR) / HOUR) * HOUR;
      for (; time <= range.to; time += HOUR) {
        const rate = cached.values[(time - cached.first) / HOUR];
        if (!Number.isFinite(rate)) break;
        rows.push({ time, rate });
      }
      if (rows.length && time > range.to) return rows;
    }
    cache.delete(key);
    const input = object(await request(`https://futures.kraken.com/derivatives/api/v3/historical-funding-rates?symbol=${market.symbol}`));
    if (input.error === 'apiLimitExceeded') throw Object.assign(Error('Kraken 历史资金费请求受限'), { status: 429 });
    if (input.result !== 'success' || (input.symbol !== undefined && input.symbol !== market.symbol)) throw Error('Kraken 历史资金费响应无效');
    const server = utc(input.serverTime);
    const settled = new Map();
    let last = 0;
    for (const value of list(input.rates)) {
      const row = object(value), start = utc(row.timestamp), rate = numeric(row.relativeFundingRate);
      if (start % HOUR || !/:00:00(?:\.0+)?Z$/.test(row.timestamp) || start < last || start > server || Math.abs(rate) > 0.005
        || (row.symbol !== undefined && row.symbol !== market.symbol)) throw Error('Kraken 资金费合约、周期或费率无效');
      last = start;
      const end = start + HOUR;
      if (start >= (market.listedAt ?? 0) && end <= Math.min(now, server)) add(settled, end, rate);
    }
    const first = settled.keys().next().value;
    // 仅缓存跨度不超过两年的包，至多 256 份。缺失槽保留 NaN，绝不按 0 计。
    if (first && last - first <= 2 * 366 * 24 * HOUR) {
      const values = new Float64Array((last - first) / HOUR + 2).fill(NaN);
      for (const [time, rate] of settled) values[(time - first) / HOUR] = rate;
      cache.set(key, { first, values, at: now });
      if (cache.size > 256) cache.delete(cache.keys().next().value);
    }
    return result(settled, range);
  };
}

/** Public histories for exact directory-verified contracts. Returned rates are
 * decimal amounts at their actual settlement timestamps, in inclusive bounds.
 * The owning service controls market authorization, host budgets and caching. */
export function createPerpetualFundingReader({ fetchImpl = fetch, clock = Date.now, requestSpacingMs = 0 } = {}) {
  const waitForHost = createHistoryRequestSpacing(requestSpacingMs);
  const kraken = createKrakenHistory();
  async function read(market, range, { signal, onProgress, page } = {}) {
    validateMarket(market);
    const now = milliseconds(clock());
    const from = milliseconds(range?.from), to = milliseconds(range?.to);
    // A single numbered page costs one request regardless of the archive's lower bound.
    const maxRange = market.exchange === 'bitget' ? BITGET_WINDOW_MS
      : market.exchange === 'kraken' ? PERPETUAL_FUNDING_LOOKBACK_MS : MAX_RANGE_MS;
    if (from > to || to > now || (!page && to - from > maxRange)) throw Error('历史资金费查询区间无效');
    range = { from, to };
    signal?.throwIfAborted();
    async function request(url, init = {}) {
      await waitForHost(url, signal);
      const requestSignal = anySignal([signal], 10_000);
      requestSignal.throwIfAborted();
      const response = await fetchImpl(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: requestSignal });
      requestSignal.throwIfAborted();
      if (!response.ok) {
        const error = Object.assign(new Error(`历史资金费请求失败（HTTP ${response.status}）`), { status: response.status });
        const duration = retryAfter(response, clock());
        if (duration !== undefined) error.retryAfterMs = duration;
        throw error;
      }
      const data = market.exchange === 'kraken'
        ? await readJsonResponse(response, { maxBytes: 8 * 1024 * 1024, signal: requestSignal })
        : await response.json();
      requestSignal.throwIfAborted();
      return data;
    }
    if (page) {
      if (market.exchange !== 'bitget') throw Error('Bitget 资金费分页合约无效');
      return readBitgetFundingPage(request, market.symbol, market.quoteCurrency === 'USDC' ? 'USDC-FUTURES' : 'USDT-FUTURES', range, now, page.cursor);
    }
    if (market.exchange === 'kraken') return kraken(market, range, now, request);
    if (CEX_EXCHANGES.has(market.exchange)) {
      // The optional exact allowlist is created only from the server's verified
      // market. Existing oil readers retain their fixed BZ/CL allowlist.
      const read = createCexFundingHistoryReader({ request, clock: () => now, contracts: { [market.exchange]: [market.symbol] }, bitgetProductType: market.quoteCurrency === 'USDC' ? 'USDC-FUTURES' : 'USDT-FUTURES', onProgress: market.exchange === 'bitget' ? onProgress : undefined });
      return read(market.exchange, market.symbol, range);
    }
    const records = new Map();
    if (Object.hasOwn(LIGHTER_HOSTS, market.exchange)) {
      // count_back overrides start_timestamp when nonzero. Ask for the entire
      // hourly window (<100 rows in four days), with one preceding hour because
      // this API uses candle-style start boundaries. Filter exact bounds below.
      // RH has its own deployment and market ids; never send them to mainnet.
      // https://apidocs.rh.lighter.xyz/reference/fundings
      // https://apidocs.lighter.xyz/reference/fundings
      const startSeconds = Math.max(FUNDING_HISTORY_START / 1000, Math.floor(from / HOUR) * 3600 - 3600);
      const query = new URLSearchParams({ market_id: String(market.marketId), resolution: '1h', start_timestamp: String(startSeconds), end_timestamp: String(Math.floor(to / 1000)), count_back: '0' });
      const input = object(await request(`${LIGHTER_HOSTS[market.exchange]}/api/v1/fundings?${query}`));
      const raw = list(input.fundings);
      if (input.resolution !== '1h' || raw.length >= 750 || raw.some(row => seconds(object(row).timestamp) > to || seconds(row.timestamp) < startSeconds * 1000)) throw Error('Lighter 历史资金费查询区间不完整');
      if (input.market_id !== undefined && numeric(input.market_id) !== market.marketId) throw Error('Lighter 历史资金费市场编号不匹配');
      for (const row of raw) {
        numeric(row.rate);
        if (row.market_id !== undefined && numeric(row.market_id) !== market.marketId) throw Error('Lighter 历史资金费市场编号不匹配');
      }
      // Share direction and unit checks without clipping to the comparison page's history window.
      for (const row of parseLighterFundingPage(input, market.marketId)) add(records, row.time, row.rate);
      return result(records, range);
    }
    if (market.exchange === 'gate') {
      // Gate's time bounds are seconds; live checks confirm `to` is exclusive.
      // https://www.gate.com/docs/developers/apiv4/en/futures/#futures-market-historical-funding-rate
      let cursor = Math.floor(to / 1000) + 1;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ contract: market.symbol, limit: '100', from: String(Math.floor(from / 1000)), to: String(cursor) });
        const rows = list(await request(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?${query}`));
        if (rows.length > 100) throw Error('Gate 历史资金费分页大小无效');
        if (!rows.length && page > 0) throw Error('Gate 历史资金费续页为空');
        if (!rows.length) return [];
        let oldest = Infinity;
        for (const value of rows) {
          const row = object(value), time = seconds(row.t);
          if ((row.contract !== undefined && row.contract !== market.symbol) || time > to || time >= cursor * 1000 || time < Math.floor(from / 1000) * 1000) throw Error('Gate 历史资金费合约或时间边界无效');
          add(records, time, row.r); oldest = Math.min(oldest, time);
        }
        if (rows.length < 100 || oldest <= from) return result(records, range);
        const next = oldest / 1000;
        if (next >= cursor) throw Error('Gate 历史资金费分页没有前进');
        cursor = next;
      }
      throw Error('Gate 历史资金费分页超限，不能返回截断记录');
    }
    // HIP-3 uses the complete directory name (e.g. io:SNDK), without stripping
    // or reassigning its namespace. These are historical, not predictedFundings.
    // https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals#retrieve-historical-funding-rates
    let cursor = from;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = list(await request('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'fundingHistory', coin: market.symbol, startTime: cursor, endTime: to }) }));
      if (rows.length > 500) throw Error('Hyperliquid 历史资金费分页大小无效');
      if (!rows.length && page > 0) throw Error('Hyperliquid 历史资金费续页为空');
      let newest = -Infinity;
      for (const value of rows) {
        const row = object(value), time = milliseconds(row.time);
        if (row.coin !== market.symbol || time < cursor || time > to) throw Error('Hyperliquid 历史资金费合约或时间边界无效');
        add(records, time, row.fundingRate); newest = Math.max(newest, time);
      }
      if (rows.length < 500 || newest >= to) return result(records, range);
      if (newest < cursor) throw Error('Hyperliquid 历史资金费分页没有前进');
      cursor = newest + 1;
    }
    throw Error('Hyperliquid 历史资金费分页超限，不能返回截断记录');
  }
  return Object.assign(read, { bitgetPage: (market, range, cursor, options = {}) => read(market, range, { ...options, page: { cursor } }) });
}
