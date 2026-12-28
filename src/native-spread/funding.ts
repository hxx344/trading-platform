// Funding-rate reader for held native cross-exchange pairs: one request per venue leg, no order book,
// account or authenticated read. The positions panel polls it for every pair at once, so results are
// cached per leg and the outbound reads are bounded.
import { anySignal } from '../any-signal.mjs';
import { VENUES, exactKeys, oneOf, reject, type Venue } from '../contracts.ts';
import { exchange, type FetchLike } from '../live/http.ts';
import { hyperliquidCoinOf, type HyperliquidMarket } from '../live/hyperliquid-market.ts';
import { isDynamicNativeSymbol, knownEquityTickerOf, nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol } from '../live/native-symbols.ts';
import { BINANCE_PEPE } from '../live/pepe-units.ts';
import { list, record } from '../live/values.ts';
import { NATIVE_FUNDING_MAX_PAIRS } from '../native-contracts.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import { VARIATIONAL_USER_AGENT, requestVariational, type VariationalFetcher } from '../vendor/variational-market.mjs';
import { finiteNumber, fundingNumbers, isExternalMarketVenue, normalizeTimestampMs, type ExternalMarketVenue, type LegFundingDetail, type NativeVenueMarket, type PerpetualQuoteSnapshot } from './details.ts';

type PairLegRate = LegFundingDetail & { validUntil?: number };

export interface NativePairFunding {
  symbol: string;
  longVenue: Venue;
  shortVenue: Venue;
  long: PairLegRate;
  short: PairLegRate;
  /** Short-leg rate minus long-leg rate: positive means the held pair collects funding. */
  net8h: number | null;
  netAnnualized: number | null;
  direction: 'earn' | 'pay' | 'flat' | null;
}

export interface NativeSpreadFunding {
  fetchedAt: number;
  pairs: NativePairFunding[];
}

export interface NativeSpreadFundingDeps {
  fetchImpl?: FetchLike;
  variationalFetch: VariationalFetcher;
  /** Hyperliquid 的公开行情读取；不给时 Hyperliquid 腿没有资金费。 */
  hyperliquidMarket?: Pick<HyperliquidMarket, 'contract'>;
  venueMarkets?: Partial<Record<ExternalMarketVenue, Pick<NativeVenueMarket, 'contract'>>>;
  perpetualQuotes?: () => readonly PerpetualQuoteSnapshot[];
  varScreenerDetail?: (base: string) => VarListingDetail | null;
  now?: () => number;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 8_000;
// Not shorter than the page's 30-second poll, so a slow venue is not re-read on every round.
const LEG_TTL_MS = 45_000;
const TOTAL_DEADLINE_MS = 15_000;
const VAR_LISTING_MAX_AGE_MS = 10 * 60_000;
const BINANCE_FUNDING_INFO_RETRY_MS = 30_000;
const MONITOR_FUNDING_MAX_AGE_MS = 120_000;
const BINANCE_FUNDING_INFO_TTL_MS = 600_000;
const MAX_CONCURRENT_READS = 6;
const NO_FUNDING: LegFundingDetail = { rate: null, intervalHours: null, rate8h: null, annualized: null, nextAt: null, source: null };

interface PairQuery { symbol: string; base: string; longVenue: Venue; shortVenue: Venue }

function normalizeQuery(input: unknown): PairQuery[] {
  const row = exactKeys(input, ['pairs']);
  if (typeof row.pairs !== 'string' || !row.pairs || row.pairs.length > 2_000) return reject('pairs', '配对列表缺失或过长');
  const items = row.pairs.split(',');
  if (items.length > NATIVE_FUNDING_MAX_PAIRS) return reject('pairs', `一次最多查询 ${NATIVE_FUNDING_MAX_PAIRS} 组配对`);
  const seen = new Set<string>();
  return items.map(item => {
    const parts = item.split(':');
    if (parts.length !== 3) return reject('pairs', '配对格式须为 合约:做多交易所:做空交易所');
    const symbol = normalizeNativeSymbol(parts[0]!);
    const base = symbol && isDynamicNativeSymbol(symbol) ? nativeBaseOf(symbol) : null;
    if (!symbol || !base) return reject('symbol', '合约代码无效，须为 1:1 加密或股票/ETF 线性永续合约');
    const longVenue = oneOf(parts[1], VENUES, '做多交易所');
    const shortVenue = oneOf(parts[2], VENUES, '做空交易所');
    if (longVenue === shortVenue) return reject('same_venue', '多空两腿须选择不同交易所');
    const key = `${symbol}:${longVenue}:${shortVenue}`;
    if (seen.has(key)) return reject('pairs', '配对重复');
    seen.add(key);
    return { symbol, base, longVenue, shortVenue };
  });
}

export function createNativeSpreadFunding(deps: NativeSpreadFundingDeps) {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const legCache = new Map<string, { funding: PairLegRate; expiresAt: number }>();
  let binanceIntervals: { map: Map<string, number>; expiresAt: number } | null = null;
  let binanceIntervalsReading: Promise<void> | null = null;

  async function publicJson(url: string, signal: AbortSignal, maxBytes: number): Promise<unknown> {
    const reply = await exchange(fetchImpl, timeoutMs, {
      url, method: 'GET', maxBytes, headers: { Accept: 'application/json', 'User-Agent': VARIATIONAL_USER_AGENT },
    }, { signal: anySignal([signal], timeoutMs) });
    if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
    return reply.data;
  }

  function monitorFunding(venue: Venue, venueSymbol: string, base: string): PairLegRate | null {
    const currentTime = now();
    for (const q of deps.perpetualQuotes?.() ?? []) {
      if (q.exchange !== venue || q.symbol !== venueSymbol || (q.base !== base && q.base !== `EQUITY:${base}`)
        || (q.multiplier ?? 1) !== (venue === 'binance' && venueSymbol === BINANCE_PEPE ? 1000 : 1) || q.contractKind === 'quanto') continue;
      const ts = q.fundingAt ?? q.receivedAt;
      if (q.fundingRate === null || q.fundingIntervalHours === null || typeof ts !== 'number' || !Number.isFinite(ts)
        || ts > currentTime + 5_000 || currentTime - ts >= MONITOR_FUNDING_MAX_AGE_MS
        || (q.nextFundingAt !== null && (q.nextFundingAt <= currentTime || ts < q.nextFundingAt - q.fundingIntervalHours * 3_600_000))) {
        continue;
      }
      const nums = fundingNumbers(q.fundingRate, q.fundingIntervalHours);
      if (nums.rate === null) continue;
      return { ...nums, nextAt: q.nextFundingAt, source: 'monitor', validUntil: ts + MONITOR_FUNDING_MAX_AGE_MS };
    }
    return null;
  }

  function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise<T>((resolve, rejectPromise) => {
      const onAbort = () => rejectPromise(new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); rejectPromise(error); },
      );
    });
  }

  async function binanceInterval(symbol: string, signal: AbortSignal): Promise<number | null> {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!binanceIntervals || now() >= binanceIntervals.expiresAt) {
      // One shared download with its own timeout, decoupled from caller signals; aborts never write a negative cache.
      binanceIntervalsReading ??= (async () => {
        const own = anySignal([], timeoutMs);
        const map = new Map<string, number>();
        try {
          const reply = await exchange(fetchImpl, timeoutMs, {
            url: 'https://fapi.binance.com/fapi/v1/fundingInfo', method: 'GET', maxBytes: 2 * 1024 * 1024,
            headers: { Accept: 'application/json', 'User-Agent': VARIATIONAL_USER_AGENT },
          }, { signal: own });
          if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
          const data = reply.data;
          if (!Array.isArray(data)) throw new Error('Binance fundingInfo 格式无效');
          for (const item of data) {
            const row = item && typeof item === 'object' ? item as Record<string, unknown> : null;
            const hours = row ? finiteNumber(row.fundingIntervalHours) : null;
            if (row && typeof row.symbol === 'string' && hours !== null && Number.isInteger(hours) && hours >= 1 && hours <= 24) map.set(row.symbol, hours);
          }
          binanceIntervals = { map, expiresAt: now() + BINANCE_FUNDING_INFO_TTL_MS };
        } catch (error) {
          const aborted = own.aborted || (error instanceof Error && error.name === 'AbortError');
          if (aborted) return;
          // Keep the previous verified table, if any, for the retry window; never write an empty negative cache.
          if (binanceIntervals) {
            binanceIntervals = { map: new Map(binanceIntervals.map), expiresAt: now() + BINANCE_FUNDING_INFO_RETRY_MS };
          }
        }
      })().finally(() => { binanceIntervalsReading = null; });
      await raceAbort(binanceIntervalsReading, signal);
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    // Never guess 8h when no verified fundingInfo table has been downloaded yet (P1-4).
    if (!binanceIntervals) return null;
    // Symbols absent from a verified fundingInfo table settle on the venue's default 8-hour schedule.
    return binanceIntervals.map.get(symbol) ?? 8;
  }

  async function readCex(venue: 'binance' | 'bybit' | 'okx', venueSymbol: string, signal: AbortSignal): Promise<LegFundingDetail> {
    const id = encodeURIComponent(venueSymbol);
    if (venue === 'binance') {
      const [premium, hours] = await Promise.all([
        publicJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${id}`, signal, 256 * 1024),
        binanceInterval(venueSymbol, signal),
      ]);
      const row = record(premium, 'Binance 溢价指数');
      if (hours === null || (venueSymbol === BINANCE_PEPE && row.symbol !== venueSymbol)) return NO_FUNDING;
      return { ...fundingNumbers(finiteNumber(row.lastFundingRate), hours), nextAt: normalizeTimestampMs(row.nextFundingTime), source: 'rest' };
    }
    if (venue === 'bybit') {
      const root = record(await publicJson(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${id}`, signal, 256 * 1024), 'Bybit ticker');
      if (root.retCode !== 0) throw new Error(`retCode ${String(root.retCode)}`);
      const row = list(record(root.result, 'Bybit result').list, 'Bybit list', 10).map(item => record(item, 'Bybit ticker row')).find(item => item.symbol === venueSymbol);
      if (!row) throw new Error('缺失合约');
      const hours = finiteNumber(row.fundingIntervalHour);
      if (hours === null) return NO_FUNDING;
      return { ...fundingNumbers(finiteNumber(row.fundingRate), hours), nextAt: normalizeTimestampMs(row.nextFundingTime), source: 'rest' };
    }
    const root = record(await publicJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${id}`, signal, 256 * 1024), 'OKX 资金费');
    if (root.code !== '0') throw new Error(`code ${String(root.code)}`);
    const row = list(root.data, 'OKX funding data', 5).map(item => record(item, 'OKX funding')).find(item => item.instId === venueSymbol);
    if (!row) throw new Error('缺失合约');
    const settleAt = normalizeTimestampMs(row.fundingTime), followingAt = normalizeTimestampMs(row.nextFundingTime);
    let hours = settleAt !== null && followingAt !== null && followingAt > settleAt ? Math.round(((followingAt - settleAt) / 3_600_000) * 1000) / 1000 : null;
    if (hours !== null && (hours < 1 || hours > 24)) hours = null;
    if (hours === null) return NO_FUNDING;
    return { ...fundingNumbers(finiteNumber(row.fundingRate), hours), nextAt: settleAt ?? followingAt, source: 'rest' };
  }

  /** Hyperliquid 每小时结算一次，费率取合约上下文里的当前值；下次结算在下一个整点。 */
  async function readHyperliquid(symbol: string, signal: AbortSignal): Promise<PairLegRate> {
    if (!deps.hyperliquidMarket || !hyperliquidCoinOf(symbol)) return NO_FUNDING;
    const contract = await deps.hyperliquidMarket.contract(symbol, anySignal([signal], timeoutMs), 30_000);
    if (contract.receivedAt > now() + 5_000) return NO_FUNDING;
    return { ...fundingNumbers(finiteNumber(contract.fundingRate), 1), source: 'rest',
      nextAt: (Math.floor(contract.receivedAt / 3_600_000) + 1) * 3_600_000,
      validUntil: contract.receivedAt + MONITOR_FUNDING_MAX_AGE_MS };
  }

  /** 非三家主 CEX：行情监控里没有可用的资金费时读各所的公开接口；周期读不到时不猜。 */
  async function readVenueMarket(venue: ExternalMarketVenue, symbol: string, signal: AbortSignal): Promise<PairLegRate> {
    const market = deps.venueMarkets?.[venue];
    if (!market) return NO_FUNDING;
    const contract = await market.contract(symbol, anySignal([signal], timeoutMs), 30_000);
    if (contract.fundingRate === null || contract.fundingIntervalHours === null) return NO_FUNDING;
    if (contract.fundingAt !== undefined && contract.fundingAt > now() + 5_000) return NO_FUNDING;
    return { ...fundingNumbers(finiteNumber(contract.fundingRate), contract.fundingIntervalHours), nextAt: contract.nextFundingAt, source: 'rest',
      ...(contract.fundingAt !== undefined ? { validUntil: contract.fundingAt + MONITOR_FUNDING_MAX_AGE_MS } : {}) };
  }

  function intervalHoursOf(seconds: number | null | undefined): number {
    return seconds !== null && seconds !== undefined && seconds >= 60 && seconds <= 86_400 ? Math.round((seconds / 3600) * 1000) / 1000 : 1;
  }

  async function readVariational(base: string, signal: AbortSignal): Promise<PairLegRate> {
    const detail = deps.varScreenerDetail?.(base) ?? null;
    const listing = detail && now() - detail.fetchedAt <= VAR_LISTING_MAX_AGE_MS ? detail.listing : null;
    const equity = listing ? listing.category === 'equity' || listing.category === 'etf' : knownEquityTickerOf(base) === base;
    // Same listing rules as the details reader: only perpetual crypto and verified 1:1 equity/ETF contracts.
    if (listing && (listing.contractType !== 'perpetual' || (equity ? knownEquityTickerOf(base) !== base : listing.category !== 'crypto'))) return NO_FUNDING;
    const fromListing = (): PairLegRate => {
      if (listing?.fundingAnnualized === null || listing?.fundingAnnualized === undefined) return NO_FUNDING;
      const hours = intervalHoursOf(listing.fundingIntervalS);
      const nums = fundingNumbers(listing.fundingAnnualized * (hours / 8760), hours);
      return nums.rate === null ? NO_FUNDING : { ...nums, nextAt: null, source: 'stats', validUntil: detail!.fetchedAt + VAR_LISTING_MAX_AGE_MS };
    };
    try {
      // L207: the public /funding/v2 read never carries the session cookie (token = null).
      const raw = await requestVariational(`/funding/v2?underlying=${encodeURIComponent(base)}&instrument_type=${equity ? 'perpetual_rwa_future' : 'perpetual_future'}`, null, {
        fetcher: deps.variationalFetch, signal: anySignal([signal], timeoutMs),
      });
      const root = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
      const body = (root?.result && typeof root.result === 'object' ? root.result
        : root?.funding && typeof root.funding === 'object' ? root.funding : root) as Record<string, unknown> | null;
      const hours = intervalHoursOf(finiteNumber(body?.funding_interval_s ?? body?.interval_seconds ?? root?.funding_interval_s) ?? listing?.fundingIntervalS ?? 3600);
      const direct = finiteNumber(body?.funding_rate ?? body?.rate ?? root?.funding_rate);
      const annualized = finiteNumber(body?.predicted_funding_rate ?? body?.annualized_rate ?? body?.funding_annualized ?? root?.predicted_funding_rate ?? root?.annualized_rate);
      const nums = fundingNumbers(direct ?? (annualized !== null ? annualized * (hours / 8760) : null), hours);
      if (nums.rate !== null) {
        return { ...nums, nextAt: normalizeTimestampMs(body?.next_funding_time ?? body?.next_funding_at ?? body?.next_settlement_time ?? root?.next_funding_time), source: 'rest' };
      }
    } catch {
      // Fall through to the screener's statistics snapshot.
    }
    return fromListing();
  }

  async function readLeg(venue: Venue, symbol: string, base: string, signal: AbortSignal): Promise<PairLegRate> {
    const key = `${venue}:${symbol}`;
    const hit = legCache.get(key);
    if (hit && now() < hit.expiresAt) return hit.funding;
    let funding: PairLegRate;
    try {
      if (venue === 'variational') funding = await readVariational(base, signal);
      else if (venue === 'hyperliquid') funding = await readHyperliquid(symbol, signal);
      else if (isExternalMarketVenue(venue)) funding = monitorFunding(venue, nativeVenueSymbol(venue, symbol), base) ?? await readVenueMarket(venue, symbol, signal);
      else {
        const venueSymbol = nativeVenueSymbol(venue, symbol);
        funding = monitorFunding(venue, venueSymbol, base) ?? await readCex(venue, venueSymbol, signal);
      }
    } catch {
      return NO_FUNDING;
    }
    if (funding.rate === null || funding.intervalHours === null) return NO_FUNDING;
    // 缓存命中不延长源时效，结算切换后不能沿用上一期。
    const validUntil = Math.min(funding.nextAt ?? Infinity, funding.validUntil ?? now() + MONITOR_FUNDING_MAX_AGE_MS);
    if (!Number.isFinite(validUntil) || validUntil <= now()) return NO_FUNDING;
    const result = { ...funding, validUntil };
    if (funding.source === 'rest') legCache.set(key, { funding: result, expiresAt: Math.min(validUntil, now() + LEG_TTL_MS) });
    return result;
  }

  return async function readFunding(input: unknown, caller = new AbortController().signal): Promise<NativeSpreadFunding> {
    const pairs = normalizeQuery(input);
    // Past the deadline the unread legs come back empty, so one silent venue cannot void the whole answer.
    const signal = anySignal([caller], TOTAL_DEADLINE_MS);
    for (const [key, entry] of legCache) if (now() >= entry.expiresAt) legCache.delete(key);
    const legs = new Map<string, { venue: Venue; symbol: string; base: string }>();
    for (const pair of pairs) {
      for (const venue of [pair.longVenue, pair.shortVenue]) legs.set(`${venue}:${pair.symbol}`, { venue, symbol: pair.symbol, base: pair.base });
    }
    const queue = [...legs];
    const results = new Map<string, PairLegRate>();
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READS, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [key, leg] = next;
        results.set(key, await readLeg(leg.venue, leg.symbol, leg.base, signal));
      }
    }));
    const fetchedAt = now();
    const fresh = (key: string) => {
      const leg = results.get(key);
      return leg?.validUntil && leg.validUntil > fetchedAt ? leg : NO_FUNDING;
    };
    return {
      fetchedAt,
      pairs: pairs.map(pair => {
        const long = fresh(`${pair.longVenue}:${pair.symbol}`);
        const short = fresh(`${pair.shortVenue}:${pair.symbol}`);
        const net8h = long.rate8h !== null && short.rate8h !== null ? short.rate8h - long.rate8h : null;
        const netAnnualized = long.annualized !== null && short.annualized !== null ? short.annualized - long.annualized : null;
        return {
          symbol: pair.symbol, longVenue: pair.longVenue, shortVenue: pair.shortVenue, long, short, net8h, netAnnualized,
          direction: net8h === null ? null : Math.abs(net8h) < 1e-8 ? 'flat' : net8h > 0 ? 'earn' : 'pay',
        };
      }),
    };
  };
}
