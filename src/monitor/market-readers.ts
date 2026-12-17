// Public rounds shared by the independent market service and the stand-in/local runner.
// Every operation reads fixed venue markets. The caller supplies only persisted resume times.
import { createBinanceGate, createRhLighterState, fetchAnthropicCandleBatch, fetchAnthropicQuote,
  type AnthropicCandleStarts, type AnthropicFetcher, type BinanceGate } from '../vendor/anthropic-market.mjs';
import { ASSETS, fetchOilCandleBatch, requestBinance, validateMarket, type OilMarket } from '../vendor/oil-market.mjs';
import { HYNIX_BINANCE, HYNIX_CANDLE_MS, fetchHynixCandles, fetchHynixQuote, hynixKlinePage, pairHynixKlines, parseHynixBinanceQuote,
  type HynixCandleRow, type HynixQuote } from '../vendor/hynix-market.mjs';
import { fetchOilFundingFacts, fetchHynixFundingFacts } from '../vendor/settled-funding.mjs';
import type { FundingHistoryRange } from '../vendor/exchange-funding-history.mjs';
import type { FundingSide } from './funding-archive.ts';

import { boundedReply, BinanceCooldown, OIL_CANDLE_WINDOW_MS } from './market-contract.ts';
import { createBinanceFundingGuard, type BinanceFundingGuard } from './binance-funding-guard.ts';
import { GOLDOIL_CANDLE_MS, GOLDOIL_SYMBOLS, goldOilKlinePage, goldOilListing, pairGoldOilRows, parseGoldOilQuote, type GoldOilCandleRow, type GoldOilQuote } from './goldoil-market.ts';
import { HYPERLIQUID_INFO, XYZ_CONTEXTS_BODY, type SharedMarketReads } from './shared-reads.ts';
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';

/** The workbench's limits (lib/exchange-service.ts parseBinanceQuote): a mark's source time near this clock, both legs close together. */
const SOURCE_PAST_MS = 120_000, SOURCE_FUTURE_MS = 60_000, LEG_SKEW_MS = 15_000;
/** The widest Hynix candle range one read takes: the 400 days kept and a day of margin. */
export const HYNIX_BINANCE_WINDOW_MS = 401 * 86_400_000;
/** The Anthropic quote is dated by the time it was asked for, so a shared xyz reply may be this old at most. */
const ANTHROPIC_CONTEXTS_MAX_AGE_MS = 2_000;
/** M-2f: the gold/oil contracts are checked (and their common listing read) at most this often, as the workbench's metadata(). */
const GOLDOIL_CATALOG_MS = 300_000;
/** The shared catalog read's own limit (no caller's signal stops it). */
const GOLDOIL_CATALOG_TIMEOUT_MS = 20_000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Binance object'); return value as Json; };
const finite = (value: unknown): number => {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '' || !Number.isFinite(Number(value))) throw new Error('Invalid Binance number');
  return Number(value);
};
const optional = (value: unknown): number | null => { try { return finite(value); } catch { return null; } };

/**
 * The workbench's parseBinanceQuote for the oil pair, on the two per-symbol premiumIndex replies instead of the whole market
 * (and without the contract catalog). Funding terms missing on either leg leave both legs' rates empty; the prices stand.
 */
export function parseOilQuote(brentTicker: unknown, wtiTicker: unknown, fundingInfo: unknown, now: number): OilMarket {
  const funding = fundingInfo === null ? [] : (() => { if (!Array.isArray(fundingInfo)) throw new Error('Invalid Binance funding list'); return fundingInfo.map(record); })();
  const sources: number[] = [];
  const leg = (input: unknown, symbol: string) => {
    const ticker = record(input);
    if (ticker.symbol !== symbol) throw new Error('Unexpected Binance symbol');
    const source = finite(ticker.time);
    if (!Number.isSafeInteger(source) || source < now - SOURCE_PAST_MS || source > now + SOURCE_FUTURE_MS) throw new Error('Delayed or invalid Binance quote');
    sources.push(source);
    const specs = funding.filter(item => item.symbol === symbol);
    if (specs.length > 1) throw new Error('Duplicate funding metadata');
    const hours = optional(specs[0]?.fundingIntervalHours), rate = optional(ticker.lastFundingRate), next = optional(ticker.nextFundingTime);
    return {
      coin: symbol, markPx: finite(ticker.markPrice),
      fundingRate: rate !== null && Math.abs(rate) <= 1 ? rate : null,
      fundingIntervalHours: hours !== null && Number.isInteger(hours) && hours > 0 && hours <= 24 ? hours : null,
      nextFundingAt: next !== null && next >= source - 60_000 && next <= now + 25 * 3_600_000 ? new Date(next).toISOString() : null,
    };
  };
  let brent = leg(brentTicker, ASSETS.brent.coin), wti = leg(wtiTicker, ASSETS.wti.coin);
  if (Math.abs(sources[0]! - sources[1]!) > LEG_SKEW_MS) throw new Error('Binance oil legs are not synchronized');
  // Missing current settlement terms must not make up a funding estimate.
  if (![brent, wti].every(item => item.fundingRate !== null && item.fundingIntervalHours !== null && item.nextFundingAt !== null)) {
    brent = { ...brent, fundingRate: null }; wti = { ...wti, fundingRate: null };
  }
  return validateMarket({ source: 'Binance', currency: 'USDT', fetchedAt: new Date(Math.min(...sources)).toISOString(), brent, wti });
}

export function createMarketReaders({ fetchImpl = fetch, now = Date.now, gate = createBinanceGate(), fundingGuard = createBinanceFundingGuard({ now }), shared, lifetime }: {
  fetchImpl?: AnthropicFetcher; now?: () => number; gate?: BinanceGate;
  /** Dedicated Binance funding WAF & budget guard (/fapi/v1/fundingRate & /fapi/v1/fundingInfo). */
  fundingGuard?: BinanceFundingGuard;
  /** The market service's reads in common with the comparison and the collector (./shared-reads.ts); absent, every read is its own. */
  shared?: SharedMarketReads;
  /** Stops the shared gold/oil catalog read when its owner closes. Individual callers cancel only their wait. */
  lifetime?: AbortSignal;
} = {}) {
  const rh = createRhLighterState();
  const fetcher = (signal: AbortSignal): AnthropicFetcher => async (url, init) => {
    if (shared && url === HYPERLIQUID_INFO && init.method === 'POST' && init.body === XYZ_CONTEXTS_BODY) {
      // The Anthropic xyz leg and the comparison ask for the same reply; a refusal keeps its status for the leg's own handling.
      const stop = init.signal ? anySignal([signal, init.signal]) : signal;
      try { return Response.json((await untilAborted(shared.xyzContexts(ANTHROPIC_CONTEXTS_MAX_AGE_MS), stop)).reply); }
      catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        if (typeof status === 'number' && status >= 400 && status <= 599) return new Response(null, { status });
        throw error;
      }
    }
    return boundedReply(await fetchImpl(url, { ...init, signal: init.signal ? anySignal([signal, init.signal]) : signal }));
  };
  const oilFetcher = (signal: AbortSignal): AnthropicFetcher => {
    const read = fetcher(signal);
    const base: AnthropicFetcher = async (url, init) => {
      if (now() < gate.until) throw new BinanceCooldown(gate.status);
      const response = await read(url, init);
      if (response.status === 429 || response.status === 418) {
        gate.until = Math.max(gate.until, now() + (response.status === 418 ? 120_000 : 60_000)); gate.status = response.status;
      }
      if (!response.ok) void response.body?.cancel().catch(() => undefined);
      return response;
    };
    return fundingGuard.wrapFetch(base, { priority: 'high', mode: 'throw' });
  };
  async function oilQuote(signal: AbortSignal): Promise<OilMarket> {
    const options = { fetcher: oilFetcher(signal), timeout: 10_000 };
    if (shared) {
      // The funding terms stay optional, and marks the collector cannot vouch for are read from the venue as before.
      const funding = shared.fundingInfo().catch(() => null), rows = shared.binanceMarks([ASSETS.brent.coin, ASSETS.wti.coin]);
      if (rows) {
        const terms = await untilAborted(funding, signal);
        try { return parseOilQuote(rows[0], rows[1], terms, now()); } catch { /* read premiumIndex instead */ }
      }
      const [brent, wti] = await Promise.all([
        requestBinance('/fapi/v1/premiumIndex', { symbol: ASSETS.brent.coin }, options),
        requestBinance('/fapi/v1/premiumIndex', { symbol: ASSETS.wti.coin }, options),
      ]);
      return parseOilQuote(brent, wti, await untilAborted(funding, signal), now());
    }
    const [brent, wti, funding] = await Promise.all([
      requestBinance('/fapi/v1/premiumIndex', { symbol: ASSETS.brent.coin }, options),
      requestBinance('/fapi/v1/premiumIndex', { symbol: ASSETS.wti.coin }, options),
      // The funding terms are optional: without them the prices still count.
      requestBinance('/fapi/v1/fundingInfo', {}, options).catch(() => null),
    ]);
    return parseOilQuote(brent, wti, funding, now());
  }

  // M-2f: the workbench's gold-oil reader (lib/gold-oil-service.ts, 61eaae1) on the three contracts at once.
  let catalog: { start: number; until: number } | null = null;
  // The quote and candle rounds both start with the catalog: one read in flight serves both. It runs on its own signal, capped
  // by its own time limit, so one caller giving up (each market-process call has its own signal) never fails the others;
  // each caller waits on its own signal and only it returns early.
  let catalogRead: Promise<number> | null = null;
  function goldOilCatalog(signal: AbortSignal): Promise<number> {
    if (catalog && now() < catalog.until) return Promise.resolve(catalog.start);
    catalogRead ??= (async () => {
      try {
        const signal = anySignal([lifetime], GOLDOIL_CATALOG_TIMEOUT_MS);
        const info = await requestBinance('/fapi/v1/exchangeInfo', {}, { fetcher: oilFetcher(signal), timeout: 15_000 });
        signal.throwIfAborted();
        const start = goldOilListing(info, now());
        catalog = { start, until: now() + GOLDOIL_CATALOG_MS };
        return start;
      } finally { catalogRead = null; }
    })();
    return untilAborted(catalogRead, signal);
  }
  async function goldOilQuote(signal: AbortSignal): Promise<GoldOilQuote> {
    await goldOilCatalog(signal);
    const symbols = [GOLDOIL_SYMBOLS.xau, GOLDOIL_SYMBOLS.cl, GOLDOIL_SYMBOLS.bz];
    const rows = shared?.binanceMarks(symbols);
    if (rows) { try { return parseGoldOilQuote(rows[0], rows[1], rows[2], now()); } catch { /* read premiumIndex instead */ } }
    const options = { fetcher: oilFetcher(signal), timeout: 10_000 };
    const [xau, cl, bz] = await Promise.all(symbols.map(symbol => requestBinance('/fapi/v1/premiumIndex', { symbol }, options)));
    return parseGoldOilQuote(xau, cl, bz, now());
  }
  /** The closed 15-minute mark bars of the three legs in [start, end), paired by time; a leg without a bar there is null. */
  async function goldOilCandles(start: number, end: number, signal: AbortSignal): Promise<GoldOilCandleRow[]> {
    if (start % GOLDOIL_CANDLE_MS || end % GOLDOIL_CANDLE_MS || end <= start || end - start > OIL_CANDLE_WINDOW_MS || end > now()) throw new Error('金油比 K 线范围无效');
    await goldOilCatalog(signal);
    const options = { fetcher: oilFetcher(signal), timeout: 15_000 };
    // A window is at most 1,344 bars, so one page (limit = the bars left, at most 1,500) reads it. A full page continues
    // after its last bar; a short one is the end. Still unread after 3 pages: the read is incomplete and fails.
    const leg = async (symbol: string) => {
      const bars: [number, number][] = [];
      let cursor = start;
      for (let page = 0; page < 3 && cursor < end; page++) {
        const limit = Math.min(1500, (end - cursor) / GOLDOIL_CANDLE_MS);
        const batch = goldOilKlinePage(await requestBinance('/fapi/v1/markPriceKlines', { symbol, interval: '15m', startTime: cursor, endTime: end - 1, limit }, options), cursor, end);
        bars.push(...batch);
        if (batch.length < limit) return bars;
        cursor = batch.at(-1)![0] + GOLDOIL_CANDLE_MS;
      }
      if (cursor < end) throw new Error('Binance pagination limit exceeded');
      return bars;
    };
    const [xau, wti, brent] = await Promise.all([leg(GOLDOIL_SYMBOLS.xau), leg(GOLDOIL_SYMBOLS.cl), leg(GOLDOIL_SYMBOLS.bz)]);
    return pairGoldOilRows(xau, wti, brent);
  }

  // M-2h: the Hynix main quote and hourly candles from Binance (SKHYUSDT against SKHYNIXUSDT ÷ 10), behind the oil cooldown.
  async function hynixBinanceQuote(signal: AbortSignal): Promise<HynixQuote> {
    const symbols = [HYNIX_BINANCE.adr, HYNIX_BINANCE.ordinary];
    const rows = shared?.binanceMarks(symbols);
    if (rows) { try { return parseHynixBinanceQuote(rows[0], rows[1], now()); } catch { /* read premiumIndex instead */ } }
    const options = { fetcher: oilFetcher(signal), timeout: 10_000 };
    const [adr, ordinary] = await Promise.all(symbols.map(symbol => requestBinance('/fapi/v1/premiumIndex', { symbol }, options)));
    return parseHynixBinanceQuote(adr, ordinary, now());
  }
  /** The closed 1-hour bars both legs have in [start, end), paired by hour; an hour either leg lacks is left out. */
  async function hynixBinanceCandles(start: number, end: number, signal: AbortSignal): Promise<HynixCandleRow[]> {
    if (start % HYNIX_CANDLE_MS || end % HYNIX_CANDLE_MS || end <= start || end - start > HYNIX_BINANCE_WINDOW_MS || end > now()) throw new Error('海力士 K 线范围无效');
    const options = { fetcher: oilFetcher(signal), timeout: 15_000 };
    // 1,500 bars a page: the widest range (400 days and a day) is 7 pages a leg. A short page is the end of what the venue has.
    const leg = async (symbol: string) => {
      const bars: [number, number][] = [];
      let cursor = start;
      for (let page = 0; page < 8 && cursor < end; page++) {
        const limit = Math.min(1500, (end - cursor) / HYNIX_CANDLE_MS);
        const batch = hynixKlinePage(await requestBinance('/fapi/v1/klines', { symbol, interval: '1h', startTime: cursor, endTime: end - 1, limit }, options), cursor, end);
        bars.push(...batch);
        if (batch.length < limit) return bars;
        cursor = batch.at(-1)![0] + HYNIX_CANDLE_MS;
      }
      if (cursor < end) throw new Error('Binance pagination limit exceeded');
      return bars;
    };
    const [adr, ordinary] = await Promise.all([leg(HYNIX_BINANCE.adr), leg(HYNIX_BINANCE.ordinary)]);
    return pairHynixKlines(adr, ordinary, end);
  }

  return {
    anthropicQuote: (signal: AbortSignal) => fetchAnthropicQuote({ fetcher: fetcher(signal), now: now(), gate, rh, clock: now }),
    anthropicCandles: (starts: AnthropicCandleStarts, at: number, signal: AbortSignal, ends?: AnthropicCandleStarts) => fetchAnthropicCandleBatch(starts, { fetcher: fetcher(signal), now: at, ends, gate, rh, clock: now }),
    oilQuote,
    oilCandles: (start: number, end: number, signal: AbortSignal) => fetchOilCandleBatch(start, { fetcher: oilFetcher(signal), now: end, timeout: 15_000 }, true),
    oilFunding: (side: FundingSide, range: FundingHistoryRange, signal: AbortSignal) => fetchOilFundingFacts(side, range, { fetcher: oilFetcher(signal), timeout: 15_000 }),
    goldOilQuote,
    goldOilListing: goldOilCatalog,
    goldOilCandles,
    hynixBinanceQuote,
    hynixBinanceCandles,
    /** Hyperliquid xyz mids: the comparison's Hyperliquid row. */
    hynixQuote: (signal: AbortSignal) => fetchHynixQuote({ fetcher: fetcher(signal), now, timeout: 5_000 }),
    /** Hyperliquid hourly candles: only executors older than M-2h still ask for them. */
    hynixCandles: (start: number, at: number, signal: AbortSignal, end?: number) => fetchHynixCandles(start, { fetcher: fetcher(signal), timeout: 10_000, now: at, end }),
    hynixFunding: (side: FundingSide, range: FundingHistoryRange, signal: AbortSignal) => fetchHynixFundingFacts(side, range, { fetcher: fetcher(signal), timeout: 10_000 }),
  };
}
export type MarketReaders = ReturnType<typeof createMarketReaders> & { epoch?: () => string | null };
