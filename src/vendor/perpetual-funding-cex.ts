// 复制自 project-aggregation 工作台 modules/monitor/lib/exchange-funding-cex.ts（提交 c84ba27；改名表明只供合约价差的资金费历史用，
// M-2d 的 exchange-funding-history.mjs 另有一份去掉了 Aster、Bitget USDC、合约白名单与进度回调的改写）。本地支持跨批续页。
import { FUNDING_HISTORY_START, MAX_FUNDING_PAGES, collectBitgetPages, type BitgetCursor, type BitgetFundingPage } from './perpetual-funding-pages.ts';
import { HISTORY_WINDOW_MS, type FundingHistoryRange, type SettledFundingRecord } from './exchange-funding-history.mjs';

export type CexFundingExchange = 'binance' | 'bybit' | 'okx' | 'bitget' | 'aster';
type JsonObject = Record<string, unknown>;
type ReaderOptions = {
  request: (url: string, init?: RequestInit) => Promise<unknown>;
  clock?: () => number;
  /** Server-owned exact contracts from a validated market directory. Oil callers omit this. */
  contracts?: Partial<Record<CexFundingExchange, readonly string[]>>;
  bitgetProductType?: 'USDT-FUTURES' | 'USDC-FUTURES';
  binanceSafePages?: boolean;
  /** Optional contiguous progress for the owning durable contract cache. */
  onProgress?: (progress: { coverage: FundingHistoryRange; records: SettledFundingRecord[] }) => void;
};
const PAGE_SIZES: Record<CexFundingExchange, number> = { binance: 1000, bybit: 200, okx: 400, bitget: 100, aster: 1000 };
const symbols: Record<CexFundingExchange, readonly string[]> = {
  binance: ['BZUSDT', 'CLUSDT', 'SKHYUSDT', 'SKHYNIXUSDT'],
  bybit: ['BZUSDT', 'CLUSDT', 'SKHYUSDT', 'SKHYNIXUSDT'],
  okx: ['BZ-USDT-SWAP', 'CL-USDT-SWAP', 'SKHY-USDT-SWAP', 'SKHYNIX-USDT-SWAP'],
  bitget: ['BZUSDT', 'CLUSDT', 'SKHYUSDT', 'SKHYNIXUSDT'],
  aster: [],
};

function validateContract(exchange: CexFundingExchange, symbol: string, contracts: ReaderOptions['contracts'] = symbols) {
  if (!Object.hasOwn(PAGE_SIZES, exchange) || !contracts || !Object.hasOwn(contracts, exchange) || !contracts[exchange]?.includes(symbol)) throw new Error('Unsupported CEX oil funding contract');
}
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid CEX funding response');
  return value as JsonObject;
}
function number(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) throw new Error('Invalid CEX funding number');
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error('Invalid CEX funding number');
  return result;
}
function timestamp(value: unknown): number {
  const time = number(value);
  // These APIs use Unix milliseconds. A seconds timestamp must not become a
  // plausible-looking 1970 settlement, and sub-millisecond data is invalid.
  if (!Number.isSafeInteger(time) || time < FUNDING_HISTORY_START) throw new Error('Invalid CEX funding timestamp');
  return time;
}
function rows(exchange: CexFundingExchange, input: unknown): unknown[] {
  if (exchange === 'binance' || exchange === 'aster') {
    if (!Array.isArray(input)) throw new Error('Binance funding history response failed');
    return input;
  }
  const response = object(input);
  if (exchange === 'bybit') {
    if (response.retCode !== 0) throw new Error('Bybit funding history response failed');
    const result = object(response.result);
    if (result.category !== undefined && result.category !== 'linear') throw new Error('Invalid Bybit funding category');
    if (!Array.isArray(result.list)) throw new Error('Invalid Bybit funding history list');
    return result.list;
  }
  if (response.code !== (exchange === 'okx' ? '0' : '00000') || !Array.isArray(response.data)) throw new Error('CEX funding history response failed');
  return response.data;
}

/** Rates are decimal amounts for the actual settlement, never hourly forecasts. */
export function parseCexFundingHistory(exchange: CexFundingExchange, symbol: string, input: unknown, now = Date.now()): SettledFundingRecord[] {
  validateContract(exchange, symbol);
  return parseFundingPage(exchange, symbol, input, now);
}

function parseFundingPage(exchange: CexFundingExchange, symbol: string, input: unknown, now: number): SettledFundingRecord[] {
  timestamp(now);
  const records = new Map<number, number>();
  for (const value of rows(exchange, input)) {
    const row = object(value), identity = exchange === 'okx' ? row.instId : row.symbol;
    if (identity !== undefined && identity !== symbol) throw new Error('CEX funding contract mismatch');
    // Special is a real one-off settlement, e.g. Binance equity-perpetual dividend funding at the ex-date.
    if ((exchange === 'binance' || exchange === 'aster') && row.rateType !== undefined && row.rateType !== 'Regular' && row.rateType !== 'Special') throw new Error('Unsupported funding rate type');
    if (exchange === 'okx' && row.instType !== undefined && row.instType !== 'SWAP') throw new Error('Invalid OKX funding instrument');
    const time = timestamp(exchange === 'bybit' ? row.fundingRateTimestamp : row.fundingTime);
    // OKX calls fundingRate predicted and realizedRate actual. A historical
    // next_period method still has an actual realizedRate; no forecast fallback.
    const rate = number(exchange === 'okx' ? row.realizedRate : row.fundingRate);
    if (Math.abs(rate) > 1) throw new Error('Invalid CEX funding rate');
    if (time > now) continue;
    if (records.has(time) && records.get(time) !== rate) throw new Error('Conflicting CEX funding settlements');
    records.set(time, rate);
  }
  return [...records].sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
}

/** Bitget has numbered pages, without a time cursor. The next cursor is issued only after checking strict backwards progress. */
export async function readBitgetFundingPage(request: ReaderOptions['request'], symbol: string, productType: string, range: FundingHistoryRange, now: number, cursor: BitgetCursor | null): Promise<BitgetFundingPage> {
  const page = cursor?.page ?? 1, size = PAGE_SIZES.bitget;
  // MAX_FUNDING_PAGES limits work per batch, not how far a single-page resume can reach.
  if (cursor !== null && (!Number.isSafeInteger(page) || page < 2 || page >= Number.MAX_SAFE_INTEGER
    || !Number.isSafeInteger(cursor.before) || cursor.before < FUNDING_HISTORY_START || cursor.before > now)) {
    throw new Error('Invalid Bitget funding page cursor');
  }
  if (!['USDT-FUTURES', 'USDC-FUTURES'].includes(productType)) throw new Error('Invalid Bitget funding product type');
  const url = new URL('https://api.bitget.com/api/v2/mix/market/history-fund-rate');
  url.search = new URLSearchParams({ symbol, productType, pageSize: String(size), pageNo: String(page) }).toString();
  const body = await request(url.toString()), count = rows('bitget', body).length;
  if (!count) return { records: [], coverage: null, next: null };
  if (count > size) throw new Error('Invalid CEX funding history page size');
  const records = parseFundingPage('bitget', symbol, body, now), oldest = records[0]?.time;
  if (oldest === undefined || (cursor && oldest >= cursor.before)) throw new Error('CEX funding history pagination did not advance');
  const coverage = oldest <= range.to ? { from: Math.max(range.from, oldest), to: range.to } : null;
  return { records, coverage, next: count < size || oldest <= range.from ? null : { page: page + 1, before: oldest } };
}

/** Read the complete requested settlement interval; transport owns HTTP checks/timeouts. */
export function createCexFundingHistoryReader({ request, clock = Date.now, contracts = symbols, bitgetProductType = 'USDT-FUTURES', binanceSafePages = false, onProgress }: ReaderOptions) {
  return async (exchange: CexFundingExchange, symbol: string, range?: FundingHistoryRange): Promise<SettledFundingRecord[]> => {
    validateContract(exchange, symbol, contracts);
    const now = timestamp(clock());
    const from = timestamp(range?.from ?? now - HISTORY_WINDOW_MS), to = timestamp(range?.to ?? now);
    if (from > to || to > now) throw new Error('Invalid CEX funding history range');
    if (exchange === 'bitget') return collectBitgetPages({ from, to }, cursor => readBitgetFundingPage(request, symbol, bitgetProductType, { from, to }, now, cursor), onProgress);
    // Page here so each continuation observes the same spacing, empty-page checks and IP guard.
    const pageSize = exchange === 'binance' && binanceSafePages ? 200 : PAGE_SIZES[exchange], records = new Map<number, number>();
    const forward = exchange === 'binance' || exchange === 'aster';
    let cursor = forward ? from : exchange === 'okx' ? to + 1 : to;
    let previousOldest = Infinity;
    for (let page = 1; page <= MAX_FUNDING_PAGES; page++) {
      let url: URL;
      if (forward) {
        // Binance and Aster return the earliest results from an inclusive startTime.
        // https://asterdex.github.io/aster-api-website/futures/market-data/#get-funding-rate-history
        url = new URL(exchange === 'aster' ? 'https://fapi.asterdex.com/fapi/v1/fundingRate' : 'https://fapi.binance.com/fapi/v1/fundingRate');
        url.search = new URLSearchParams({ symbol, limit: String(pageSize), startTime: String(cursor), endTime: String(to) }).toString();
      } else if (exchange === 'bybit') {
        url = new URL('https://api.bybit.com/v5/market/funding/history');
        url.search = new URLSearchParams({ category: 'linear', symbol, limit: String(pageSize), endTime: String(cursor) }).toString();
      } else {
        // OKX after means strictly earlier; to + 1 includes a settlement at to.
        url = new URL('https://www.okx.com/api/v5/public/funding-rate-history');
        url.search = new URLSearchParams({ instId: symbol, limit: String(pageSize), after: String(cursor) }).toString();
      }
      const response = await request(url.toString()), rawCount = rows(exchange, response).length;
      if (!rawCount) {
        if (page > 1) throw new Error('CEX funding history empty continuation page');
        break;
      }
      if (rawCount > pageSize) throw new Error('Invalid CEX funding history page size');
      const settlements = parseFundingPage(exchange, symbol, response, now);
      if (!settlements.length) throw new Error('CEX funding history pagination did not advance');
      const oldest = settlements[0].time, newest = settlements[settlements.length - 1].time;
      if (newest > to || (forward && oldest < from)) throw new Error('Invalid CEX funding history page range');
      for (const { time, rate } of settlements) {
        if (records.has(time) && records.get(time) !== rate) throw new Error('Conflicting CEX funding settlements');
        records.set(time, rate);
      }
      if (forward ? newest < cursor : oldest >= previousOldest || (exchange === 'bybit' && oldest > cursor) || (exchange === 'okx' && oldest >= cursor)) {
        throw new Error('CEX funding history pagination did not advance');
      }
      if (rawCount < pageSize || (forward ? newest >= to : oldest <= from)) break;
      if (page === MAX_FUNDING_PAGES) throw new Error('CEX funding history pagination exceeded page limit');
      previousOldest = oldest;
      cursor = forward ? newest + 1 : exchange === 'okx' ? oldest : oldest - 1;
    }
    return [...records].filter(([time]) => time >= from && time <= to).sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
  };
}
