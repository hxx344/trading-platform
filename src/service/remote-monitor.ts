// Execution-side public data adapters. Page projections, resume checkpoints, paper positions and tokens remain local.
import { anySignal } from '../any-signal.mjs';
import type { MarketClient } from '../market/ipc.ts';
import type { OkxDirectory } from '../chain-arb/okx-network.ts';
import { parseChainArb, type DepositVenue } from '../chain-arb/model.ts';
import type { VenueBook } from '../chain-arb/venue.ts';
import type { ScanCandidate } from '../chain-arb/catalog.ts';
import type { MarketReaders } from '../monitor/market-readers.ts';
import type { HyperliquidHynixQuoteView } from '../monitor/hynix.ts';
import type { FeedEvent, SubscribeFeed } from '../monitor/perpetual-feed.ts';
import { unwrapMarketRead, type MarketRead, type MetricBatch, type FundamentalRow } from '../monitor/market-contract.ts';
import type { Exchange, ExchangeQuote, SpreadMarket } from '../vendor/exchange-comparison.mjs';
import type { ReadFundingLeg } from '../monitor/funding-archive.ts';
import { variationalRequestError, type VariationalPublicFunding } from '../vendor/variational-market.mjs';
import { createPerpetualEstimates, type MarketDepthResult } from '../vendor/perpetual-estimates.mjs';
import type { PerpetualFxSnapshot } from '../vendor/perpetual-fx.ts';
import { applyIpcPerpetualQuote, perpetualPriceIdentity, type IpcPerpetualQuotePatchTuple, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { confirmedListing } from '../vendor/perpetual-price-history.ts';
import type { PerpetualExecutionService } from '../vendor/perpetual-depth.mjs';
import type { FundamentalsClient } from '../vendor/perpetual-fundamentals.mjs';
import { BITGET_WINDOW_MS, collectBitgetPages, type BitgetFundingPage } from '../vendor/perpetual-funding-pages.ts';
import type { PerpetualFundingReader } from '../vendor/perpetual-funding-reader.mjs';
import { perpetualMetricsCacheKeys } from '../vendor/perpetual-metrics-reader.mjs';
import { perpetualMetricsIdentity, type PerpetualMarketMetricsServiceOptions } from '../vendor/perpetual-market-metrics-service.mjs';
import type { PositioningFetch } from '../vendor/perpetual-positioning.mjs';
import type { PerpetualPriceReader } from '../vendor/perpetual-price-reader.mjs';
import type { PerpetualMarket } from '../vendor/perpetual-stream.mjs';

export interface RemoteComparison {
  quote(market: SpreadMarket, exchange: Exchange, hynix: HyperliquidHynixQuoteView | null, signal: AbortSignal): Promise<ExchangeQuote>;
  history: ReadFundingLeg;
  variationalMarks(signal: AbortSignal): Promise<ExchangeQuote>;
  variationalFunding(signal: AbortSignal): Promise<VariationalPublicFunding>;
}
export interface RemotePerpetual {
  subscribe: SubscribeFeed;
  epoch(): string | null;
  execution: (getQuote: (exchange: string, symbol: string) => PerpetualQuote | undefined) => Pick<PerpetualExecutionService, 'depth' | 'exit' | 'stop'> & {
    fx: (signal?: AbortSignal) => Promise<PerpetualFxSnapshot>;
    backgroundBooks?: (legs: PerpetualQuote[], signal?: AbortSignal) => Promise<MarketDepthResult[] | null>;
  };
  metrics: NonNullable<PerpetualMarketMetricsServiceOptions['reader']>;
  funding: PerpetualFundingReader;
  price: PerpetualPriceReader;
  fundamentals: FundamentalsClient;
  positioning: PositioningFetch;
}

export function createRemoteMonitor(client: MarketClient, clock: () => number = Date.now) {
  const historyContract = (market: PerpetualMarket, kind: 'funding' | 'price') => {
    const listedAt = confirmedListing(market.listedAt, clock());
    // 归档把未知上市日也当作独立代次，不能交给行情进程用自己的目录补写。
    return { exchange: market.exchange, symbol: market.symbol, identity: perpetualPriceIdentity(market),
      ...(kind === 'price' && listedAt === null ? {} : { listedAt }) };
  };
  async function read<T>(name: string, input: unknown, signal?: AbortSignal): Promise<T> {
    return unwrapMarketRead(await client.call<MarketRead<T>>('monitor.' + name, input, signal));
  }
  async function readAnthropic<T>(name: 'quote' | 'candles', input: unknown, signal: AbortSignal): Promise<T> {
    const reply = await client.call<MarketRead<T>>('monitor.anthropic.ANTUSDT.' + name, input, signal);
    // v0.91.0 及更早的行情服务只认旧操作。采集端仍按回包中的 binanceSymbol 核对计价口径。
    if (!reply.ok && reply.error.message === '未知公开行情操作') return read('anthropic.' + name, input, signal);
    return unwrapMarketRead(reply);
  }
  const history: ReadFundingLeg = (market, exchange, side, range, signal) => read('exchange.historyLeg', { market, exchange, side, range }, signal);
  const rounds: MarketReaders = {
    epoch: () => client.epoch(),
    anthropicQuote: signal => readAnthropic('quote', null, signal),
    anthropicCandles: (starts, at, signal, ends) => readAnthropic('candles', { starts, at, ends }, signal),
    oilQuote: signal => read('oil.quote', null, signal),
    oilCandles: (start, end, signal) => read('oil.candles', { start, end }, signal),
    oilFunding: (side, range, signal) => history('oil', 'binance', side, range, signal),
    goldOilQuote: signal => read('goldoil.quote', null, signal),
    goldOilListing: signal => read('goldoil.listing', null, signal),
    goldOilCandles: (start, end, signal) => read('goldoil.candles', { start, end }, signal),
    hynixBinanceQuote: signal => read('hynix.binance.quote', null, signal),
    hynixBinanceCandles: (start, end, signal) => read('hynix.binance.candles', { start, end }, signal),
    hynixQuote: signal => read('hynix.quote', null, signal),
    hynixCandles: (start, at, signal, end) => read('hynix.candles', { start, at, end }, signal),
    hynixFunding: (side, range, signal) => history('hynix', 'hyperliquid', side, range, signal),
  };
  const comparison: RemoteComparison = {
    quote: (market, exchange, hynix, signal) => read('exchange.quote', { market, exchange, hynix }, signal),
    history,
    variationalMarks: signal => read('variational.marks', null, signal),
    async variationalFunding(signal) {
      try { return await read<VariationalPublicFunding>('variational.funding', null, signal); }
      catch (error) {
        if (signal.aborted && signal.reason?.name === 'TimeoutError') throw variationalRequestError(signal.reason);
        throw error;
      }
    },
  };
  // A batch ticker read warms other registered contracts. Carry the worker's actual expiry back to the scheduler.
  const cached = new Map<string, number>(), retries = new Map<string, number>();
  const metrics: RemotePerpetual['metrics'] = Object.assign(async (market: PerpetualMarket, { signal, readerState }: { signal: AbortSignal; readerState?: unknown }) => {
    const batch = await read<MetricBatch>('perpetual.metrics', { exchange: market.exchange, symbol: market.symbol, identity: perpetualMetricsIdentity(market), readerState }, signal);
    retries.set(market.exchange, batch.retryAt);
    const at = clock();
    if (retries.size > 32) for (const [exchange, retryAt] of retries) if (retryAt <= at) retries.delete(exchange);
    for (const [key, expires] of batch.cached) cached.set(key, expires);
    if (cached.size > 1200) {
      for (const [key, expires] of cached) if (expires <= at) cached.delete(key);
      if (cached.size > 1200) {
        for (const key of cached.keys()) {
          cached.delete(key);
          if (cached.size <= 1200) break;
        }
      }
    }
    return unwrapMarketRead(batch.reading);
  }, {
    retryAt: (market: PerpetualMarket) => retries.get(market.exchange) ?? 0,
    isCached(market: PerpetualMarket) {
      const now = clock(), keys = perpetualMetricsCacheKeys(market, now);
      return keys.length > 0 && keys.every(key => (cached.get(key) ?? 0) > now);
    },
    stop() { cached.clear(); retries.clear(); },
  });
  const funding: PerpetualFundingReader = async (market, range, options) => {
    const input = { ...historyContract(market, 'funding'), range };
    if (market.exchange !== 'bitget') return read('perpetual.funding', input, options?.signal);
    if (range.to - range.from > BITGET_WINDOW_MS) throw new Error('历史资金费查询区间无效');
    return collectBitgetPages(range, cursor => read('perpetual.fundingPage', { ...input, cursor }, options?.signal), options?.onProgress);
  };
  funding.bitgetPage = (market, range, cursor, options) =>
    read<BitgetFundingPage>('perpetual.fundingPage', { ...historyContract(market, 'funding'), range, cursor }, options?.signal);
  const assets = new Map<string, FundamentalRow>();
  let supportsBackgroundBooks = false;
  const pruneExpiredAssets = () => {
    const at = clock();
    for (const [base, row] of assets) if (row.expiresAt <= at) assets.delete(base);
  };
  const perpetual: RemotePerpetual = {
    epoch: () => client.epoch(),
    subscribe(receive, down) {
      const life = new AbortController();
      let stopInner: (() => void) | null = null;
      let bootstrapWatch: ReturnType<typeof setInterval> | null = null;
      let connecting = false;
      let streamToken = 0;
      const hydratedQuotes = new Map<string, PerpetualQuote>();

      const clearWatch = () => {
        if (bootstrapWatch) { clearInterval(bootstrapWatch); bootstrapWatch = null; }
      };
      const clearInner = () => {
        funding.wideHistory = false;
        ++streamToken;
        clearWatch();
        const prev = stopInner;
        stopInner = null;
        prev?.();
      };

      let retryDelay = 200;
      const waitRetry = (): Promise<void> => {
        if (life.signal.aborted) return Promise.resolve();
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, 3_000);
        const deadline = performance.now() + delay;
        return new Promise(resolve => {
          let timer: ReturnType<typeof setTimeout>;
          const finish = () => { life.signal.removeEventListener('abort', onAbort); resolve(); };
          const arm = () => {
            const remaining = deadline - performance.now();
            if (remaining <= 0 || life.signal.aborted) { finish(); return; }
            timer = setTimeout(arm, Math.ceil(remaining));
            timer.unref?.();
          };
          const onAbort = () => { clearTimeout(timer); finish(); };
          life.signal.addEventListener('abort', onAbort, { once: true });
          arm();
        });
      };

      const connectOnce = async (backoffFirst = false): Promise<void> => {
        if (connecting || life.signal.aborted) return;
        connecting = true;
        try {
          if (backoffFirst) await waitRetry();
          while (!life.signal.aborted && !stopInner) {
            const epochBefore = client.epoch();
            let wideHistory = false;
            let streamOp: 'monitor.perpetual.quotePatches' | 'monitor.perpetual.quotes';
            try {
              const reply = await client.call<MarketRead<{ quotePatches?: number; backgroundBooks?: number; fundingWindows?: number }>>(
                'monitor.perpetual.capabilities',
                null,
                life.signal,
              );
              if (life.signal.aborted) return;
              if (!reply.ok && reply.error.message === '未知公开行情操作') {
                streamOp = 'monitor.perpetual.quotes';
                supportsBackgroundBooks = false;
              } else {
                const caps = unwrapMarketRead(reply);
                streamOp = caps?.quotePatches === 1 ? 'monitor.perpetual.quotePatches' : 'monitor.perpetual.quotes';
                supportsBackgroundBooks = caps?.backgroundBooks === 1;
                wideHistory = caps?.fundingWindows === 1;
              }
            } catch {
              if (life.signal.aborted) return;
              await waitRetry();
              continue;
            }
            const expectedEpoch = client.epoch();
            if (expectedEpoch === null || (epochBefore !== null && expectedEpoch !== epochBefore)) {
              await waitRetry();
              continue;
            }
            funding.wideHistory = wideHistory;
            hydratedQuotes.clear();
            let gotFrame = false;
            let downDuringOpen = false;
            const myToken = ++streamToken;
            const stop = client.stream(streamOp, null, {
              data(raw) {
                if (life.signal.aborted || myToken !== streamToken) return;
                if (!gotFrame) { gotFrame = true; retryDelay = 200; clearWatch(); }
                const event = raw as FeedEvent | { type: 'quotePatches'; patches: IpcPerpetualQuotePatchTuple[]; removed: string[] };
                if (event.type === 'reset') {
                  hydratedQuotes.clear();
                  receive(event);
                  return;
                }
                if (event.type === 'quotePatches') {
                  const count = event.patches.length;
                  const quotes = new Array<PerpetualQuote>(count);
                  const fundingTimes = new Array<number | null>(count);
                  const bookTimes = new Array<[number, number] | null>(count);
                  for (let i = 0; i < count; i++) {
                    const [key, set, unset, bookTime, fundingTime] = event.patches[i]!;
                    const next = applyIpcPerpetualQuote(hydratedQuotes.get(key), set, unset);
                    hydratedQuotes.set(key, next);
                    quotes[i] = next;
                    bookTimes[i] = bookTime;
                    fundingTimes[i] = fundingTime ?? null;
                  }
                  for (const key of event.removed) hydratedQuotes.delete(key);
                  receive({ type: 'quotes', quotes, removed: event.removed, bookTimes, fundingTimes });
                  return;
                }
                receive(event);
              },
              down() {
                if (life.signal.aborted || myToken !== streamToken) return;
                const hadFrame = gotFrame;
                supportsBackgroundBooks = false;
                hydratedQuotes.clear();
                cached.clear();
                retries.clear();
                pruneExpiredAssets();
                clearInner();
                down();
                if (connecting) { downDuringOpen = true; return; }
                if (!life.signal.aborted) void connectOnce(!hadFrame);
              },
            });
            if (myToken !== streamToken || downDuringOpen) {
              stop();
              if (!gotFrame) await waitRetry();
              continue;
            }
            stopInner = stop;
            bootstrapWatch = setInterval(() => {
              if (life.signal.aborted || myToken !== streamToken || gotFrame) { clearWatch(); return; }
              const curEpoch = client.epoch();
              if (curEpoch !== null && curEpoch !== expectedEpoch) {
                hydratedQuotes.clear();
                clearInner();
                void connectOnce();
              }
            }, 300);
            bootstrapWatch.unref?.();
          }
        } finally {
          connecting = false;
        }
      };

      void connectOnce();
      return () => {
        life.abort();
        clearInner();
        hydratedQuotes.clear();
        pruneExpiredAssets();
      };
    },
    execution(getQuote) {
      const stop = new AbortController();
      const execSignal = (signal?: AbortSignal) => signal ? anySignal([stop.signal, signal]) : stop.signal;
      const fx = (signal?: AbortSignal) => read<PerpetualFxSnapshot>('perpetual.fx', null, execSignal(signal));
      return {
        ...createPerpetualEstimates({ getQuote, clock,
          books: legs => read('perpetual.books', { legs: legs.map(({ exchange, symbol, historyIdentity }) => ({ exchange, symbol, identity: historyIdentity })) }, stop.signal),
          fx: () => fx(),
        }),
        fx,
        async backgroundBooks(legs, signal) {
          if (!supportsBackgroundBooks) return null;
          try {
            return await read<MarketDepthResult[]>('perpetual.backgroundBooks', {
              legs: legs.map(({ exchange, symbol, historyIdentity }) => ({ exchange, symbol, identity: historyIdentity })),
            }, execSignal(signal));
          } catch (error) {
            if (error instanceof Error && error.message === '未知公开行情操作') {
              supportsBackgroundBooks = false;
              return null;
            }
            throw error;
          }
        },
        stop: () => stop.abort(),
      };
    },
    metrics,
    funding,
    price: (market, range, options) => read('perpetual.price', { ...historyContract(market, 'price'), range }, options?.signal),
    fundamentals: (() => {
      let fundamentalsRev = 0;
      return {
        async refresh(bases: string[], options?: { signal?: AbortSignal }) {
          const rows = await read<FundamentalRow[]>('perpetual.fundamentals', { bases }, options?.signal);
          assets.clear();
          for (const row of rows) assets.set(row.description.base, row);
          fundamentalsRev++;
        },
        get(base: string) { const row = assets.get(base); return row && row.expiresAt > clock() ? row.value : null; },
        snapshot(bases?: Iterable<string>) {
          const out: Record<string, import('../vendor/perpetual-quality.ts').TokenFundamentals> = Object.create(null);
          const now = clock();
          const iter = bases ?? assets.keys();
          for (const raw of iter) {
            const key = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
            if (!key || key in out) continue;
            const row = assets.get(key);
            if (row && row.expiresAt > now && row.value) out[key] = row.value;
          }
          return out;
        },
        expiresAt(base: string) { const row = assets.get(base); return row ? row.expiresAt : null; },
        revision: () => fundamentalsRev,
        describe(base: string) {
          const row = assets.get(base);
          if (!row) return { base, coinId: null, status: 'pending' as const, reason: '等待基本面数据' };
          if (row.description.status === 'ready' && row.expiresAt <= clock()) return { ...row.description, status: 'stale' as const, reason: '基本面缓存已过期' };
          return row.description;
        },
      };
    })(),
    positioning: (quote, options) => read('perpetual.positioning', { exchange: quote.exchange, symbol: quote.symbol, identity: quote.historyIdentity }, options?.signal),
  };
  return { rounds, perpetual, comparison,
    chainArbCatalog: (venue: DepositVenue, signal: AbortSignal, directory?: OkxDirectory) =>
      read<ScanCandidate[]>('perpetual.depositCatalog', { venue, directory: directory ?? null }, signal),
    chainArbBook: (input: unknown, signal: AbortSignal, directory?: OkxDirectory, scanning = false) => {
      const venue = parseChainArb(input).venue ?? 'gate';
      return read<VenueBook>('perpetual.depositBook', { venue, params: input, directory: directory ?? null, scanning }, signal);
    } };
}
