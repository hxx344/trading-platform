// Monitor M-4a: the perpetual-contract quote collector — public order books, marks and funding of every perpetual on the
// workbench's venues (perpetual-exchanges.mjs), merged into one quote per contract and pushed to the page as SSE patches.
// The core of the workbench's createPerpetualService (modules/monitor/server/perpetual-service.mjs, c84ba27): discovery every
// 5 minutes, one WebSocket per subscription plan with backoff, watchdog, heartbeats, the shared-host poll budget and REST
// book snapshots; quotes are committed once a second and broadcast as patches against what every reader last got.
// M-5a adds the workbench's execution service (perpetual-depth.mjs): one-shot public depth for an amount (depth), the close
// estimate of a position (exit) and the spot FX rates (fx), created on start and stopped with the collector.
// M-5b1 adds the workbench's market-metrics service (perpetual-market-metrics.mjs): 24h volume and open interest of the
// contracts a page has read, refreshed every 30 s; built once, started and stopped with the collector, cached in
// perpetual-cache.sqlite (src/monitor/perpetual-cache.ts) so a restart or a switch-off keeps the figures.
// M-5b2 adds the workbench's settled-funding history (perpetual-funding-history.mjs: the same life and cache as the metrics,
// 30 days per contract, backfilled in venue-specific windows) and its scanner-data summary (perpetual-scanner-data.mjs: one validated
// batch registered with both services, answering metrics and net window totals for range filters and full sorting).
// M-5c adds the workbench's hourly trade-close history (perpetual-price-history.mjs: one pair per read, the selected legs
// leased for 10 minutes, 3 days first then 30 days in 7-day pages; same life and cache file) for the pair chart.
// M-5d2 adds the workbench's quality service (perpetual-quality-service.mjs): a ranked sample of the current quotes every
// minute (at most 1000 pairs, 24 hours kept in perpetual-cache.sqlite quality_samples and restored on start), CoinGecko
// fundamentals of every comparable base in the background (checked each minute; the coin list kept 24 hours, market data 30
// minutes, page or not) and the public long/short account ratios of the pairs a page read in the last 3 minutes; same life.
// M-5e1 adds the workbench's paper-position service (perpetual-paper-service.mjs): simulated and manually registered positions
// (at most 20 active, 100 ended for 30 days) kept in the data directory's perpetual-paper-positions.json
// (src/monitor/perpetual-paper-store.ts), each active one valued once a minute from the in-memory books while the collector runs
// (checked on the broadcast timer, throttled by the service); built once, started and stopped with the collector.
// M-5e2: records the workbench import left pending (perpetual-paper-positions.import.json) are merged on the broadcast timer
// while the collector runs, and when it starts: the paper service is stopped (its writes drained), the store merges the file,
// and the service is built again on the merged records; page writes wait for it. While the collector is off nothing is merged.
// Quotes live in memory only; a restart or a switch-off starts from empty.
// Node's own WebSocket is used (it takes request headers); like fetch it goes through Node's global dispatcher, so with
// NODE_USE_ENV_PROXY=1 and HTTPS_PROXY (README) both the directory reads and the sockets use the proxy.
import { createPerpetualAlertService, type OpportunityNotifications } from '../vendor/perpetual-alert-service.mjs';
import type { PerpetualAlertStore } from '../vendor/perpetual-alert-store.mjs';
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { markImmutableView } from '../read-view-server.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants as zlibConstants, createGzip } from 'node:zlib';
import type { ModuleSse } from '../module-routes.ts';
import type { RemotePerpetual } from '../service/remote-monitor.ts';
import { STREAM_OBSERVATION_MS, MARKET_CATALOG_MS, MARKET_METRICS_POLL_MS, AUXILIARY_BOOK_POLL_MS } from '../vendor/perpetual-collection-policy.mjs';
import { EXCHANGES } from '../vendor/perpetual-venues.mjs';
import { createPerpetualFeed, type FeedEvent, type FeedHealth, type FeedVenue, type PerpetualFeedOptions } from './perpetual-feed.ts';
export { PERPETUAL_DISCOVERY_MS, PERPETUAL_OBSERVATION_MS, type PerpetualSocketFactory } from './perpetual-feed.ts';
import { createBinanceFundingGuard, type BinanceFundingGuard } from './binance-funding-guard.ts';
import { createPerpetualExecutionService, type PerpetualExecutionOptions, type PerpetualExecutionService } from '../vendor/perpetual-depth.mjs';
import type { MarketDepthResult } from '../vendor/perpetual-estimates.mjs';
import { createPerpetualPersistence } from './perpetual-persistence.ts';
import { createPerpetualDepthVerifyService, type PerpetualDepthVerifyReport } from './perpetual-depth-verify.ts';
import type { PerpetualFxSnapshot } from '../vendor/perpetual-fx.ts';
import { createPerpetualMarketMetricsService, type PerpetualContractMetricsStore } from '../vendor/perpetual-market-metrics-service.mjs';
import { createPerpetualFundingHistoryService, type PerpetualFundingHistoryStore } from '../vendor/perpetual-funding-history-service.mjs';
import { createPerpetualFundingReader } from '../vendor/perpetual-funding-reader.mjs';
import { createSettlementCollector } from './settlement-collector.ts';
import type { SettlementStore } from './settlement-store.ts';
import { perpetualWarmup } from './perpetual-warmup.ts';
import { createPerpetualScannerDataService } from '../vendor/perpetual-scanner-data-service.mjs';
import { createPerpetualPriceHistoryService, type PerpetualPriceHistoryStore } from '../vendor/perpetual-price-history-service.mjs';
import { createPerpetualPriceReader } from '../vendor/perpetual-price-reader.mjs';
import { confirmedListing, listingChanged, type PriceHistoryReply } from '../vendor/perpetual-price-history.ts';
import { createPerpetualQualityService, type PerpetualQualityStore } from '../vendor/perpetual-quality-service.mjs';
import { createFundamentalsClient, type FundamentalsClient } from '../vendor/perpetual-fundamentals.mjs';
import { fetchPositioning, type PositioningFetch } from '../vendor/perpetual-positioning.mjs';
import type { PerpetualQualityReport, TokenFundamentals } from '../vendor/perpetual-quality.ts';
import { DOLLAR_METRIC_CURRENCIES, isOiSupportedVenue, type PerpetualScreenMeta, type PerpetualScreenMetaFundamental, type PerpetualScreenMetaLegMetric } from '../vendor/perpetual-curated.ts';
import { createPerpetualPaperService, type PerpetualPaperStore } from '../vendor/perpetual-paper-service.mjs';
import { PERPETUAL_PAPER_FILE, perpetualPaperAdoptionLine, type PerpetualPaperAdoption, type PerpetualPaperFileStore } from './perpetual-paper-store.ts';
import type { PerpetualPaperView } from '../vendor/perpetual-paper.ts';
import type { PerpetualFundingHistoryReport } from '../vendor/perpetual-funding-history.ts';
import type { PerpetualScannerDataReport } from '../vendor/perpetual-scanner-data.ts';
import { createPerpetualMetricsReader } from '../vendor/perpetual-metrics-reader.mjs';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetricsReport } from '../vendor/perpetual-market-metrics.ts';
import type { TokenRegimeMarketMetricsSnapshot } from '../token-regime/feed.ts';
import { MAX_FUTURE_MS, PERPETUAL_STALE_MS, createPerpetualChangedPatch, perpetualPriceIdentity, type PerpetualExchange, type PerpetualMarket, type PerpetualQuote, type PerpetualSnapshot, type PerpetualStatus } from '../vendor/perpetual-stream.mjs';

/** A reader whose unsent frames pass this is dropped (the workbench's limit). */
export const PERPETUAL_CLIENT_BACKLOG = 4_000_000;
export const PERPETUAL_SNAPSHOT_CACHE_TTL_MS = 1_000;
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface PerpetualSummary {
  /** Always true, as the workbench's (its page's summary parser requires it); `running` says whether the collector runs. */
  schemaVersion: 1; monitorId: 'perpetual'; available: true; running: boolean; staleAfterMs: number; status: PerpetualStatus;
  state: 'offline' | 'stale' | 'partial' | 'online'; baseCount: number; quoteCount: number; exchangeCount: number;
  onlineExchangeCount: number; liveExchangeCount: number; quoteUpdatedAt: number | null; updatedAt: number | null; message: string;
}
export interface PerpetualStatusView {
  running: boolean; quotes: number; clients: number; connections: number;
  venues: { id: string; status: PerpetualExchange['status']; marketCount: number; reconnects: number; lastMessageAt: number | null; error: string | null; lastProtocolError: string | null }[];
}

export interface PerpetualOptions extends PerpetualFeedOptions {
  /** IPC substitutes the complete venue collector and public data readers in the execution service. */
  remote?: RemotePerpetual;
  alerts?: { store?: PerpetualAlertStore; notifications?: OpportunityNotifications; unavailableReason?: string };
  /** M-5a: the depth / exit / FX reads' venues (tests and the local preview stand in for them). */
  execution?: Pick<PerpetualExecutionOptions, 'fetchImpl' | 'WebSocketImpl' | 'maxMarkets' | 'cacheMs'>;
  /** Bounded background 20k+ depth verification cadence (tests override for deterministic ticks). */
  depthVerify?: { intervalMs?: number; timeoutMs?: number };
  /** M-5b1: the market-metrics reads' venues (tests and the local preview stand in for them) and the scheduler tick. */
  metrics?: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; intervalMs?: number };
  /** M-5b2: the settled-funding history reads' venues (tests and the local preview stand in for them). */
  fundingHistory?: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response> };
  /** Shared Binance funding WAF & budget guard in local (non-remote) mode. */
  fundingGuard?: BinanceFundingGuard;
  settlements?: SettlementStore;
  settlementError?: string;
  /** M-5c: the hourly trade-close reads' venues (tests and the local preview stand in for them). */
  priceHistory?: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response> };
  /**
   * M-5d2: the quality service's sources. `coinIds` / `apiKey` are PERPETUAL_COIN_IDS and COINGECKO_DEMO_API_KEY (service/monitor.ts);
   * `fetchImpl` stands in for CoinGecko and the ratio venues; `fundamentals` / `positioningFetch` replace the clients outright.
   */
  quality?: { fetchImpl?: Fetcher; coinIds?: Record<string, string>; apiKey?: string; fundamentals?: FundamentalsClient; positioningFetch?: PositioningFetch; syncTopMarkets?: boolean };
  /** Optional read-only memory feed from token-regime for bulk per-venue 24h volume & OI enrichment. */
  tokenRegimeMetrics?: (at: number) => TokenRegimeMarketMetricsSnapshot | null;
  /** M-5b1/M-5b2/M-5c/M-5d2: the metrics, funding and price history and quality-sample cache (perpetual-cache.sqlite); without it all live in memory. */
  cache?: (PerpetualContractMetricsStore & Partial<PerpetualFundingHistoryStore> & Partial<PerpetualPriceHistoryStore> & PerpetualQualityStore) | null;
  /** M-5b1: set when the cache file could not be opened; every metrics report then carries it as its storageError. */
  cacheUnavailable?: string;
  /**
   * M-5e1: the paper-position records (perpetual-paper-positions.json, service/monitor.ts). Without a store the records are
   * unavailable: reads show `unavailableReason`, writes answer 503 with it. M-5e2: a store with `pending` / `adoptPending`
   * (perpetual-paper-store.ts) has its pending import merged while the collector runs.
   */
  paper?: { store?: (PerpetualPaperStore & Partial<Pick<PerpetualPaperFileStore, 'pending' | 'adoptPending'>>) | undefined; unavailableReason?: string };
}

/** The quality service's refusals of an invalid batch (plain Errors there; the workbench's HTTP layer answers them 400). */
const QUALITY_INPUT_ERRORS = new Set(['每次最多评估30个平台组合', '平台组合格式无效']);

/** A refusal of the depth, exit or FX read, with the HTTP status the workbench gives it. */
export class PerpetualInspectionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** Whether Accept-Encoding allows gzip (`gzip;q=0` refuses it). */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  return String(header ?? '').split(',').some(part => {
    const [name, ...params] = part.split(';').map(item => item.trim().toLowerCase());
    if (name !== 'gzip') return false;
    const q = params.map(param => param.replace(/\s+/g, '')).find(param => param.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);

const immutableQuotesSnapshots = new WeakSet<readonly unknown[]>();
/** 标记由 PerpetualMonitor.liveQuotes() 生成的不可变只读快照数组，供下游按引用零扫描复用。 */
export function isImmutableQuotesSnapshot(quotes: readonly unknown[]): boolean {
  return immutableQuotesSnapshots.has(quotes);
}

export function createPerpetualMonitor(options: PerpetualOptions = {}) {
  const {
    exchanges = EXCHANGES, now: clock = Date.now, log = line => process.stderr.write(`${line}\n`),
    staleAfterMs = PERPETUAL_STALE_MS, broadcastIntervalMs = STREAM_OBSERVATION_MS, fetchImpl, execution: executionOptions,
    metrics: metricsOptions, fundingHistory: fundingOptions, fundingGuard: providedFundingGuard, priceHistory: priceOptions, quality: qualityOptions, tokenRegimeMetrics, cache = null, cacheUnavailable,
    paper: paperOptions, remote,
  } = options;
  const localFundingGuard = remote ? null : (providedFundingGuard ?? createBinanceFundingGuard({ now: clock }));
  const feed = remote ? null : createPerpetualFeed({ ...options, fetchImpl: localFundingGuard!.wrapFetch(fetchImpl ?? fetch, { priority: 'high', mode: 'response' }) });
  const quotes = new Map<string, PerpetualQuote>(), publishedQuotes = new Map<string, PerpetualQuote>(), publishDirty = new Set<string>();
  const clients = new Map<ModuleSse, { needsSnapshot: boolean; detach(): void }>();
  const fresh = () => new Map<string, FeedVenue>(exchanges.map(({ id, name, kind }) => [id, { id, name, kind, marketCount: 0, lastMessageAt: null, error: null, reconnects: 0, lastProtocolError: null, online: false }]));
  let states = fresh(), connectionCount = 0, feedRun = 0, booksAfter = -Infinity;
  let feedEpoch: string | null = null;
  let unsubscribe: (() => void) | undefined;
  const catalogs = new Map<string, Map<string, PerpetualMarket>>(), assembling = new Map<string, Map<string, PerpetualMarket>>();
  const fundingTimes = new Map<string, number>();
  const bookTimes = new Map<string, [number, number]>();
  const deadMarks = new Map<string, number | undefined>();
  const getMarket = (exchange: string, symbol: string) => catalogs.get(exchange)?.get(symbol);
  const connected = () => {
    const out = new Set<string>();
    for (const state of states.values()) if (state.online) out.add(state.id);
    return out;
  };
  const venueLive = (id: string) => feed ? feed.online(id) : !!feedEpoch && remote?.epoch() === feedEpoch && states.get(id)?.online === true;
  let feedHealth: FeedHealth | undefined, lastPublishMs: number | null = null, visitedQuotes: number | null = null;
  let healthEventId = 0;
  let quotesVer = 0;
  let liveQuotesCache: { version: number; booksAfter: number; builtAt: number; validUntil: number; quotes: PerpetualQuote[] } | null = null;
  let snapshotCache: { version: number; sequence: number; streamId: string; running: boolean; builtAt: number; validUntil: number; snapshot: PerpetualSnapshot } | null = null;
  const healthEvents: { id: number; exchange: string; at: number; reason: string }[] = [];
  function receive(event: FeedEvent): void {
    switch (event.type) {
      case 'reset':
        archive?.clear();
        persistence.clear();
        depthVerifyService.reset();
        feedHealth = undefined; lastPublishMs = null; visitedQuotes = null; healthEvents.length = 0;
        feedEpoch = remote?.epoch() ?? null;
        for (const key of quotes.keys()) if (clients.size) publishDirty.add(key);
        quotes.clear(); bookTimes.clear(); fundingTimes.clear(); deadMarks.clear(); catalogs.clear(); assembling.clear(); states = fresh(); connectionCount = 0;
        quotesVer++; liveQuotesCache = null; snapshotCache = null;
        break;
      case 'catalog': {
        if (event.first) assembling.set(event.exchange, new Map());
        const group = assembling.get(event.exchange);
        if (!group) break;
        for (const market of event.markets) group.set(market.symbol, market);
        if (event.last) {
          catalogs.set(event.exchange, group);
          assembling.delete(event.exchange);
          archive?.catalog(event.exchange, group);
          quotesVer++; liveQuotesCache = null; snapshotCache = null;
        }
        break;
      }
      case 'quotes':
        for (let index = 0; index < event.quotes.length; index++) {
          const quote = event.quotes[index]!;
          const key = `${quote.exchange}:${quote.symbol}`;
          const source = event.fundingTimes?.[index];
          if (source && Number.isSafeInteger(source)) fundingTimes.set(key, source); else fundingTimes.delete(key);
          const times = event.bookTimes[index];
          if (times) bookTimes.set(key, times); else bookTimes.delete(key);
          if (deadMarks.has(key) && (quote.mark === null || quote.markAt !== deadMarks.get(key))) {
            deadMarks.delete(key);
          }
          quotes.set(key, quote); if (clients.size) publishDirty.add(key);
        }
        for (const key of event.removed) { quotes.delete(key); bookTimes.delete(key); fundingTimes.delete(key); deadMarks.delete(key); if (clients.size) publishDirty.add(key); }
        if (event.quotes.length || event.removed.length) { quotesVer++; liveQuotesCache = null; snapshotCache = null; }
        break;
      case 'invalidate': {
        let changed = false;
        for (const key of event.book) {
          if (bookTimes.delete(key)) changed = true;
        }
        for (const key of event.funding) {
          if (fundingTimes.delete(key)) changed = true;
        }
        for (let i = 0; i < event.mark.length; i++) {
          const key = event.mark[i]!;
          const existing = quotes.get(key);
          const invalidatedMarkAt = event.markTimes && i < event.markTimes.length
            ? (event.markTimes[i] ?? existing?.markAt)
            : existing?.markAt;
          deadMarks.set(key, invalidatedMarkAt);
          changed = true;
        }
        if (changed) { quotesVer++; liveQuotesCache = null; snapshotCache = null; }
        break;
      }
      case 'venues': {
        feedHealth = event.health;
        let onlineChanged = event.venues.length !== states.size;
        let venueMetaChanged = onlineChanged;
        for (const venue of event.venues) {
          const previous = states.get(venue.id);
          if (!previous || previous.online !== venue.online) onlineChanged = true;
          if (!previous || previous.online !== venue.online || previous.error !== venue.error || previous.marketCount !== venue.marketCount) {
            venueMetaChanged = true;
          }
          if (previous && (previous.online !== venue.online || previous.error !== venue.error)) {
            healthEvents.unshift({ id: ++healthEventId, exchange: venue.id, at: clock(), reason: venue.error ?? (venue.online ? '连接已建立' : '连接已关闭') });
          }
        }
        healthEvents.length = Math.min(60, healthEvents.length);
        states = new Map(event.venues.map(state => [state.id, state])); connectionCount = event.connections;
        if (onlineChanged) { quotesVer++; liveQuotesCache = null; }
        if (venueMetaChanged) snapshotCache = null;
        break;
      }
    }
  }
  function disconnected(): void {
    archive?.clear();
    persistence.clear();
    depthVerifyService.reset();
    feedHealth = undefined; feedEpoch = null; fundingTimes.clear(); deadMarks.clear(); booksAfter = clock(); connectionCount = 0; assembling.clear();
    for (const [id, state] of states) states.set(id, { ...state, online: false, error: '行情服务连接中断，等待重新订阅。' });
    quotesVer++; liveQuotesCache = null; snapshotCache = null;
  }
  let running = false, sequence = 0, streamId = randomUUID();
  let legReads: AbortController;
  // A new one per start: stop() aborts its controller for good (the workbench's service is never restarted).
  let execution: (Pick<PerpetualExecutionService, 'depth' | 'exit' | 'stop'> & {
    fx(signal?: AbortSignal): Promise<PerpetualFxSnapshot>;
  }) | null = null;
  let bgBooksReader: ((legs: [PerpetualQuote, PerpetualQuote], signal?: AbortSignal) => Promise<MarketDepthResult[] | null>) | null = null;
  async function inspect<T>(read: (service: NonNullable<typeof execution>) => Promise<T>): Promise<T> {
    if (!execution) throw new PerpetualInspectionError(503, '合约价差采集未运行，开启后再查询盘口');
    try { return await read(execution); }
    catch (error) {
      const status = (error as { status?: unknown })?.status;
      throw new PerpetualInspectionError(typeof status === 'number' && status >= 400 && status < 600 ? status : 502, reason(error));
    }
  }
  // One for the collector's life (its registrations and cache outlive a switch-off); its stop is async (the in-flight reads
  // settle, then the dirty entries are written back), awaited by settled() before the cache file closes.
  const metricsFetch = metricsOptions?.fetchImpl ?? fetchImpl;
  const marketMetrics = createPerpetualMarketMetricsService({
    quoteIndex: quotes, getSnapshot: () => ({ quotes: [...quotes.values()] }), getMarket,
    store: cache, clock, reader: remote?.metrics ?? createPerpetualMetricsReader({ clock, ...(metricsFetch ? { fetchImpl: metricsFetch } : {}) }),
    ...(metricsOptions?.intervalMs ? { intervalMs: metricsOptions.intervalMs } : {}),
  });
  const fundingFetch = fundingOptions?.fetchImpl ?? fetchImpl;
  const guardedFundingFetch = localFundingGuard
    ? localFundingGuard.wrapFetch(fundingFetch ?? fetch, { priority: 'background', mode: 'response' })
    : fundingFetch;
  const fundingReader = remote?.funding ?? createPerpetualFundingReader({ clock, requestSpacingMs: 350, wideHistory: true, ...(guardedFundingFetch ? { fetchImpl: guardedFundingFetch } : {}) });
  const archive = options.settlements ? createSettlementCollector({
    store: options.settlements, cache, reader: fundingReader, clock, quotes, getMarket,
  }) : undefined;
  const fundingHistory = archive ?? createPerpetualFundingHistoryService({
    quoteIndex: quotes, getSnapshot: () => ({ quotes: [...quotes.values()] }), getMarket,
    catalogReady: () => !remote || (!!feedEpoch && feedEpoch === remote.epoch()),
    getQuote: (exchange, symbol) => quotes.get(`${exchange}:${symbol}`),
    store: cache, clock, reader: fundingReader,
  });
  const priceFetch = priceOptions?.fetchImpl ?? fetchImpl;
  const priceReader = remote?.price ?? createPerpetualPriceReader({ clock, requestSpacingMs: 350, ...(priceFetch ? { fetchImpl: priceFetch } : {}) });
  type Range = { from: number; to: number };
  function readLeg<T>(reader: (market: PerpetualMarket, range: Range, options: { signal: AbortSignal }) => Promise<T>, exchange: string, symbol: string, range: Range, signal: AbortSignal, expected?: string, expectedListedAt?: number | null) {
    const market = running ? getMarket(exchange, symbol) : undefined;
    if (!market) throw new PerpetualInspectionError(503, '合约价差采集未运行，或目录里没有这个合约');
    const identity = perpetualPriceIdentity(market);
    const listed = confirmedListing(market.listedAt, clock());
    if ((expected !== undefined && expected !== identity) || listingChanged(expectedListedAt, listed)) throw new PerpetualInspectionError(503, '合约目录已变化');
    const life = anySignal([signal, legReads.signal]);
    return reader(market, range, { signal: life }).then(result => {
      life.throwIfAborted();
      const current = getMarket(exchange, symbol);
      if (!current || perpetualPriceIdentity(current) !== identity || listingChanged(listed ?? expectedListedAt, confirmedListing(current.listedAt, clock()))) throw new PerpetualInspectionError(503, '合约目录已变化');
      return result;
    });
  }
  const priceHistory = createPerpetualPriceHistoryService({
    quoteIndex: quotes, getSnapshot: () => ({ quotes: [...quotes.values()] }), getMarket,
    store: cache, clock, reader: priceReader,
  });
  const scannerData = createPerpetualScannerDataService({
    quoteIndex: quotes, getSnapshot: () => ({ quotes: [...quotes.values()] }), getMarket,
    marketMetrics, fundingHistory, fullArchive: Boolean(archive), clock,
  });
  // Defer fundamentals, ratios, and background auto-depth while the collector's fresh feedHealth reports eventLoopP99Ms > 80 or cpuPercent > 160.
  const isAuxiliaryDeferred = () => Boolean(
    feedHealth && clock() - feedHealth.sampledAt <= 15_000
    && (feedHealth.eventLoopP99Ms > 80 || feedHealth.cpuPercent > 160),
  );
  const persistence = createPerpetualPersistence({ clock, staleAfterMs });
  const qualityFetch = qualityOptions?.fetchImpl ?? fetchImpl;
  const fundamentalsClient: FundamentalsClient = remote?.fundamentals ?? qualityOptions?.fundamentals ?? createFundamentalsClient({
    clock,
    syncTopMarkets: qualityOptions?.syncTopMarkets ?? true,
    ...(qualityOptions?.coinIds ? { coinIds: qualityOptions.coinIds } : {}),
    ...(qualityOptions?.apiKey ? { apiKey: qualityOptions.apiKey } : {}),
    ...(qualityFetch ? { fetchImpl: qualityFetch } : {}),
  });
  const quality = createPerpetualQualityService({
    getSnapshot: () => snapshot(), store: cache, clock,
    shouldDeferAuxiliary: isAuxiliaryDeferred,
    fundamentals: fundamentalsClient,
    positioningFetch: remote?.positioning ?? qualityOptions?.positioningFetch ?? (qualityFetch ? (quote, options) => fetchPositioning(quote, { ...options, fetchImpl: qualityFetch }) : fetchPositioning),
  });
  let lastFx: PerpetualFxSnapshot | null = null;
  const captureFx = <T extends PerpetualFxSnapshot | null>(promise: Promise<T>): Promise<T> =>
    promise.then(value => { if (value && typeof value === 'object' && 'rates' in value) lastFx = value; return value; });
  const depthVerifyService = createPerpetualDepthVerifyService({
    getLiveQuotes: () => monitor.liveQuotes(),
    getQuote: (exchange, symbol) => quotes.get(`${exchange}:${symbol}`),
    getMarket,
    readBackgroundBooks: (legs, signal) => bgBooksReader ? bgBooksReader(legs, signal) : Promise.resolve(null),
    readFx: signal => execution ? captureFx(execution.fx(signal)).catch(() => null) : Promise.resolve(null),
    clock,
    shouldDeferAuxiliary: isAuxiliaryDeferred,
    ...(options.depthVerify?.intervalMs ? { intervalMs: options.depthVerify.intervalMs } : {}),
    ...(options.depthVerify?.timeoutMs ? { timeoutMs: options.depthVerify.timeoutMs } : {}),
  });
  // Both book sides must still belong to current, connected subscriptions. Display quotes may remain after one
  // contract's socket was lost while the venue's other sockets are still online.
  function connectedBookTime(key: string, quote: PerpetualQuote, now: number): number | undefined {
    if (feed && !feed.isBookLive(key)) return;
    const times = bookTimes.get(key);
    if (!times || quote.bid === null || quote.ask === null || times[0] <= booksAfter || times[1] > now + 1_000) return;
    const market = getMarket(quote.exchange, quote.symbol);
    if (!market || !quote.historyIdentity || perpetualPriceIdentity(market) !== quote.historyIdentity) return;
    return times[0];
  }
  function liveBookQuote(key: string): PerpetualQuote | undefined {
    const quote = running ? quotes.get(key) : undefined;
    if (!quote || !venueLive(quote.exchange)) return;
    const at = connectedBookTime(key, quote, clock());
    if (at !== undefined) return quote.bidAskAt === at ? quote : { ...quote, bidAskAt: at };
  }
  const opportunityAlerts = createPerpetualAlertService({
    ...options.alerts, getQuote: liveBookQuote, isVenueLive: venueLive, clock,
    onImportError: message => log(`机会提醒导入：${message}`),
  });
  // M-5e1: as the workbench's (perpetual-service.mjs): a leg is valued only while its venue has a connection open.
  let paperHealthy = true;
  const paperService = () => createPerpetualPaperService({
    store: paperOptions?.store, unavailableReason: paperOptions?.unavailableReason ?? (paperOptions?.store ? '' : '本服务没有配置持仓记录存放'),
    getQuote: key => quotes.get(key), isVenueLive: venueLive, clock,
  });
  // M-5e2: replaced when a pending import is merged (adoptPaper); `adopting` is the merge in progress, awaited by page writes.
  let paper = paperService(), adopting: Promise<void> | null = null;
  /** Merges a pending import, if one waits: null when there is none (or no store that takes one). */
  function adoptPaper(): Promise<void> | null {
    if (adopting) return adopting;
    const store = paperOptions?.store;
    if (!store?.adoptPending || !store.pending?.()) return null;
    const work = (async () => {
      // Stopping drains the service's queued writes (a check or a page write in flight), so the merge reads the last save.
      await paper.stop().catch(() => undefined);
      let outcome: PerpetualPaperAdoption | null;
      try { outcome = await store.adoptPending!(clock()); } catch (error) { outcome = { deferred: reason(error) }; }
      // Built again on the store's records, merged or not; started only if the collector still runs.
      paper = paperService();
      if (running) paper.start();
      if (outcome) log(perpetualPaperAdoptionLine(outcome));
    })();
    adopting = work.finally(() => { adopting = null; });
    return adopting;
  }
  let metricsStopping: Promise<void> = Promise.resolve();
  // The cached reads (metrics, funding history, scanner data, price history, quality): 503 while stopped, the service's 400 for an invalid batch, any other failure 500; the cache's
  // unavailability rides along as the report's storageError.
  function cachedRead<T extends { storageError?: string }>(stopped: string, read: () => T): T {
    if (!running) throw new PerpetualInspectionError(503, stopped);
    try {
      const report = read();
      return cacheUnavailable && !report.storageError ? { ...report, storageError: cacheUnavailable } : report;
    } catch (error) {
      const status = (error as { status?: unknown })?.status;
      throw new PerpetualInspectionError(status === 400 ? 400 : 500, reason(error));
    }
  }
  let broadcastTimer: ReturnType<typeof setInterval> | undefined;

  function snapshotMetadataWithBounds(now = clock()): { meta: Omit<PerpetualSnapshot, 'quotes'>; validUntil: number } {
    const isFresh = (time: number | undefined) => Number.isFinite(time) && time! >= now - staleAfterMs && time! <= now + MAX_FUTURE_MS;
    let validUntil = Infinity;
    const bound = (edge: number) => { if (edge > now && edge < validUntil) validUntil = edge; };
    const observeTime = (time: number | undefined) => {
      if (!Number.isFinite(time)) return;
      if (time! >= now - staleAfterMs && time! <= now + MAX_FUTURE_MS) bound(time! + staleAfterMs + 1);
      else if (time! > now + MAX_FUTURE_MS) bound(time! - MAX_FUTURE_MS);
    };
    const counts = new Map<string, { all: number; fresh: number; freshBook: number; staleBook: number; missingBook: number }>();
    for (const quote of quotes.values()) {
      let own = counts.get(quote.exchange);
      if (!own) {
        own = { all: 0, fresh: 0, freshBook: 0, staleBook: 0, missingBook: 0 };
        counts.set(quote.exchange, own);
      }
      own.all++;
      const hasBookPrices = (quote.bid ?? 0) > 0 && (quote.ask ?? 0) >= quote.bid!;
      if (hasBookPrices) observeTime(quote.bidAskAt);
      if ((quote.mark ?? 0) > 0) observeTime(quote.markAt);
      const book = hasBookPrices && Number.isFinite(quote.bidAskAt) && quote.bidAskAt! <= now + MAX_FUTURE_MS;
      if (book) { if (isFresh(quote.bidAskAt)) own.freshBook++; else own.staleBook++; } else own.missingBook++;
      if ((book && isFresh(quote.bidAskAt)) || ((quote.mark ?? 0) > 0 && isFresh(quote.markAt))) own.fresh++;
    }
    const live = connected();
    const exchangeViews: PerpetualExchange[] = [];
    let liveCount = 0;
    for (const state of states.values()) {
      const own = counts.get(state.id);
      const all = own ? own.all : 0;
      const fresh = own ? own.fresh : 0;
      const status = !running ? 'disabled' : live.has(state.id) && fresh ? 'live' : all ? 'stale' : state.error ? 'error' : 'connecting';
      if (status === 'live') liveCount++;
      exchangeViews.push({
        id: state.id, name: state.name, kind: state.kind, status, marketCount: state.marketCount,
        quoteCount: fresh, freshBookCount: own ? own.freshBook : 0, staleBookCount: own ? own.staleBook : 0, missingBookCount: own ? own.missingBook : 0,
        lastMessageAt: state.lastMessageAt, error: state.error,
      });
    }
    return {
      meta: { schemaVersion: 1, monitorId: 'perpetual', streamId, sequence, status: liveCount === states.size && liveCount > 0 ? 'live' : liveCount ? 'partial' : quotes.size ? 'snapshot' : running ? 'connecting' : 'unavailable', generatedAt: now, staleAfterMs, exchanges: exchangeViews, storageError: null },
      validUntil,
    };
  }

  function snapshotMetadata(): Omit<PerpetualSnapshot, 'quotes'> {
    return snapshotMetadataWithBounds().meta;
  }

  function snapshot(): PerpetualSnapshot {
    const now = clock();
    if (
      snapshotCache
      && snapshotCache.version === quotesVer
      && snapshotCache.sequence === sequence
      && snapshotCache.streamId === streamId
      && snapshotCache.running === running
      && now >= snapshotCache.builtAt
      && now - snapshotCache.builtAt < PERPETUAL_SNAPSHOT_CACHE_TTL_MS
      && now < snapshotCache.validUntil
    ) {
      return snapshotCache.snapshot;
    }
    const { meta, validUntil } = snapshotMetadataWithBounds(now);
    const built = markImmutableView<PerpetualSnapshot>({ ...meta, quotes: [...quotes.values()] });
    snapshotCache = {
      version: quotesVer,
      sequence,
      streamId,
      running,
      builtAt: now,
      validUntil,
      snapshot: built,
    };
    return built;
  }

  function broadcast(): void {
    if (!clients.size) return;
    const begun = performance.now(); visitedQuotes = publishDirty.size;
    const baseSequence = sequence++, current = snapshotMetadata();
    const delta = createPerpetualChangedPatch(current, quotes, publishedQuotes, publishDirty);
    publishDirty.clear();
    const message = `data: ${JSON.stringify({ ...delta, baseSequence })}\n\n`;
    let fullMessage: string | null = null;
    for (const [stream, client] of clients) {
      if (stream.closed) { client.detach(); continue; }
      if (stream.pendingBytes > PERPETUAL_CLIENT_BACKLOG) { stream.destroy(); client.detach(); continue; }
      if (stream.needsDrain) { client.needsSnapshot = true; continue; }
      // A slow reader cannot skip a patch and continue from a broken baseline: it gets the whole table again.
      if (client.needsSnapshot) { fullMessage ??= `data: ${JSON.stringify({ ...current, quotes: [...publishedQuotes.values()] })}\n\n`; stream.write(fullMessage); client.needsSnapshot = false; }
      else stream.write(message);
    }
    lastPublishMs = performance.now() - begun;
    if (!clients.size) { publishedQuotes.clear(); publishDirty.clear(); }
  }

  function closeStreams(): void {
    for (const [stream, client] of clients) { client.detach(); stream.end(); }
    publishedQuotes.clear(); publishDirty.clear();
  }

  function streamSse(stream: ModuleSse): void {
    if (stream.signal.aborted || stream.closed) return;
    const initial: PerpetualSnapshot = clients.size
      ? { ...snapshotMetadata(), quotes: [...publishedQuotes.values()] }
      : snapshot();
    if (!clients.size) { publishedQuotes.clear(); publishDirty.clear(); for (const quote of initial.quotes) publishedQuotes.set(`${quote.exchange}:${quote.symbol}`, quote); }
    const detach = () => {
      stream.signal.removeEventListener('abort', detach);
      clients.delete(stream);
      if (!clients.size) { publishedQuotes.clear(); publishDirty.clear(); }
    };
    stream.signal.addEventListener('abort', detach, { once: true });
    clients.set(stream, { needsSnapshot: false, detach });
    stream.write(`retry: 5000\ndata: ${JSON.stringify(initial)}\n\n`);
    if (!running) closeStreams();
  }

  const monitor = {
    running: (): boolean => running,
    quotesVersion: (): number => quotesVer,
    venueOnline: (venue: string): boolean => running && venueLive(venue),
    ...(archive ? { fundingArchive: archive.fundingArchive, fundingArchiveVersion: archive.version, fundingPriority: archive.fundingPriority,
      fundingIssues: archive.fundingIssues, retryFunding: archive.retryFunding } : {}),
    /**
     * O7 (docs/oil.md section 12): one contract's committed best bid and ask with their time (the earlier of the venue's bid and
     * ask times), for the oil and hynix book readers; null while stopped or without a book. Read only.
     */
    book(exchange: string, symbol: string): { bid: number; ask: number; at: number; multiplier: number } | null {
      const quote = liveBookQuote(`${exchange}:${symbol}`);
      return quote ? { bid: quote.bid!, ask: quote.ask!, at: quote.bidAskAt!, multiplier: quote.multiplier ?? 1 } : null;
    },
    fundingQuote(exchange: string, symbol: string) {
      const key = `${exchange}:${symbol}`, source = fundingTimes.get(key);
      if (!source || source <= 0 || source <= booksAfter || source > clock() + 1_000) return;
      if (feed && !feed.isFundingLive(key)) return;
      const quote = liveBookQuote(key);
      if (!quote?.fundingAt || quote.fundingAt > source || source - quote.fundingAt > 1_000) return;
      return quote;
    },
    /** Starts discovery and the connections; idempotent. */
    start(): void {
      if (running) return;
      legReads = new AbortController();
      running = true;
      quotesVer++; liveQuotesCache = null; snapshotCache = null;
      const generation = ++feedRun;
      const subscribe = remote?.subscribe ?? feed!.subscribe;
      unsubscribe = subscribe(event => { if (running && generation === feedRun) receive(event); }, () => { if (running && generation === feedRun) disconnected(); });
      const localExec = remote ? null : createPerpetualExecutionService({
        getQuote: (exchange, symbol) => quotes.get(`${exchange}:${symbol}`), getMarket,
        clock, ...(fetchImpl ? { fetchImpl } : {}), ...executionOptions,
      });
      const remoteExec = remote ? remote.execution((exchange, symbol) => quotes.get(`${exchange}:${symbol}`)) : null;
      execution = remoteExec ?? localExec;
      bgBooksReader = remoteExec
        ? ((legs, signal) => remoteExec.backgroundBooks ? remoteExec.backgroundBooks(legs, signal) : Promise.resolve(null))
        : ((legs, signal) => {
          if (!legs[0].historyIdentity || !legs[1].historyIdentity) {
            return Promise.resolve([{ reason: '合约目录尚未确认，稍后重试' }, { reason: '合约目录尚未确认，稍后重试' }]);
          }
          return (localExec!.backgroundBooks as (keys: { exchange: string; symbol: string; identity: string }[], signal?: AbortSignal) => Promise<MarketDepthResult[]>)(
            legs.map(leg => ({ exchange: leg.exchange, symbol: leg.symbol, identity: leg.historyIdentity! })),
            signal,
          );
        });
      marketMetrics.start(); fundingHistory.start(); priceHistory.start(); quality.start(); depthVerifyService.start();
      // A pending import is merged before the paper service starts (the merge starts the rebuilt one); a merge still running
      // from an earlier start starts it too.
      if (!adoptPaper()) paper.start();
      opportunityAlerts.start();
      // The workbench checks the paper positions on its broadcast timer too; the service observes at most once a minute.
      let nextWarm = 0, nextHistory = 0;
      broadcastTimer = setInterval(() => {
        if (running && generation === feedRun) persistence.observe(monitor.liveQuotes(), clock(), lastFx);
        void opportunityAlerts.check().catch(() => undefined);
        // A failed save keeps the broadcast going; the log gets one line when saving starts or stops failing (the page shows it too).
        // A pending import is merged first, in the same chain, so it never runs beside a check.
        void (adoptPaper() ?? Promise.resolve()).then(() => paper.check()).catch(() => undefined).then(() => {
          const healthy = paper.healthy();
          if (healthy === paperHealthy) return;
          paperHealthy = healthy;
          log(healthy ? `合约价差：持仓记录已恢复保存` : `合约价差：持仓记录保存失败（${PERPETUAL_PAPER_FILE}），保留最后成功保存的状态，恢复前不再记录`);
        });
        broadcast();
        const now = clock();
        if (now < nextWarm || !running || generation !== feedRun) return;
        nextWarm = now + 10_000;
        if (feedHealth && now - feedHealth.sampledAt <= 15_000 &&
          (feedHealth.eventLoopP99Ms > 80 || feedHealth.cpuPercent > 160)) {
          marketMetrics.warm([]);
          return;
        }
        const plan = perpetualWarmup(monitor.liveQuotes(), now, base => (typeof fundamentalsClient.get === 'function' ? fundamentalsClient.get(base) : null) ?? null);
        marketMetrics.warm(plan.quotes);
        if (!plan.quotes.length) nextWarm = now + 1000;
        // An enabled settlement archive already follows the full directory.
        // In legacy mode seed only free slots, leaving room for page requests.
        if ('metrics' in fundingHistory && plan.pairs.length && now >= nextHistory) {
          nextHistory = now + 60_000;
          if (fundingHistory.metrics().cached <= 96) {
            try { fundingHistory.read({ pairs: plan.pairs }); }
            catch { /* A changed catalog will be reconsidered on the next pass. */ }
          }
        }
      }, broadcastIntervalMs);
      broadcastTimer.unref?.();
    },
    /**
     * Stops everything (the switch turned off, or the service stopping): the readers' streams end, the connections close, and
     * the quotes are dropped — a later start begins with a new stream id and an empty table rather than hours-old prices.
     */
    stop(): void {
      if (!running) return;
      running = false; legReads.abort(); closeStreams();
      execution?.stop(); execution = null; bgBooksReader = null;
      persistence.clear();
      // A merge in progress is waited for, then the service it built is stopped (unless the collector was started again).
      const paperStopping = adopting ? adopting.then(() => (running ? undefined : paper.stop())) : paper.stop();
      metricsStopping = Promise.all([marketMetrics.stop(), fundingHistory.stop(), priceHistory.stop(), quality.stop(), depthVerifyService.stop(), opportunityAlerts.stop(), paperStopping].map(stopping => stopping.catch(() => undefined))).then(() => undefined);
      feedRun++; unsubscribe?.(); unsubscribe = undefined; clearInterval(broadcastTimer);
      quotes.clear(); bookTimes.clear(); fundingTimes.clear(); deadMarks.clear(); catalogs.clear(); assembling.clear(); connectionCount = 0; booksAfter = -Infinity; lastFx = null;
      states = fresh(); feedHealth = undefined; lastPublishMs = null; visitedQuotes = null; healthEvents.length = 0; sequence = 0; streamId = randomUUID();
      quotesVer++; liveQuotesCache = null; snapshotCache = null;
    },
    snapshot,
    alerts: opportunityAlerts.view,
    async alertsUpdate(input: unknown) {
      if (!running) throw new PerpetualInspectionError(503, '合约价差采集未运行');
      return opportunityAlerts.update(input);
    },
    async alertsReview(input: unknown) {
      if (!running) throw new PerpetualInspectionError(503, '合约价差采集未运行');
      return opportunityAlerts.review(input);
    },
    /** The overview counts bases while the quote and venue health counts cover the whole feed. */
    summary(): PerpetualSummary {
      const now = clock(), live = connected(), freshVenues = new Set<string>(), onlineVenues = new Set<string>(), bases = new Set<string>();
      let freshCount = 0, quoteUpdatedAt: number | null = null;
      for (const quote of quotes.values()) {
        const at = quote.bidAskAt;
        bases.add(quote.base);
        const book = (quote.bid ?? 0) > 0 && (quote.ask ?? 0) >= quote.bid! && Number.isFinite(at) && at! <= now + MAX_FUTURE_MS;
        const mark = (quote.mark ?? 0) > 0 && Number.isFinite(quote.markAt) && quote.markAt! <= now + MAX_FUTURE_MS;
        // Funding and receipt times never renew a retained price.
        if (book && at! > 0) quoteUpdatedAt = Math.max(quoteUpdatedAt ?? 0, at!);
        if (mark && quote.markAt! > 0) quoteUpdatedAt = Math.max(quoteUpdatedAt ?? 0, quote.markAt!);
        if (!live.has(quote.exchange)) continue;
        if (book && now - at! <= staleAfterMs) { freshCount++; freshVenues.add(quote.exchange); }
        if ((book && now - at! <= staleAfterMs) || (mark && now - quote.markAt! <= staleAfterMs)) onlineVenues.add(quote.exchange);
      }
      const missing: string[] = [];
      let minLastMessageAt = Infinity, allValidTimes = states.size > 0;
      for (const state of states.values()) {
        if (!freshVenues.has(state.id)) missing.push(state.name);
        const at = state.lastMessageAt;
        if (Number.isFinite(at) && at! > 0 && at! <= now + MAX_FUTURE_MS) {
          if (at! < minLastMessageAt) minLastMessageAt = at!;
        } else {
          allValidTimes = false;
        }
      }
      const updatedAt = allValidTimes ? minLastMessageAt : null;
      return {
        schemaVersion: 1, monitorId: 'perpetual', available: true, running, staleAfterMs,
        status: onlineVenues.size === states.size && onlineVenues.size > 0 ? 'live' : onlineVenues.size ? 'partial' : quotes.size ? 'snapshot' : running ? 'connecting' : 'unavailable',
        state: !quotes.size ? 'offline' : !freshCount ? 'stale' : missing.length || freshCount < quotes.size ? 'partial' : 'online',
        baseCount: bases.size, quoteCount: quotes.size, exchangeCount: states.size, onlineExchangeCount: onlineVenues.size, liveExchangeCount: freshVenues.size, quoteUpdatedAt, updatedAt,
        message: [missing.length ? `行情待更新：${missing.join('、')}` : '', freshCount < quotes.size ? `${quotes.size - freshCount} 条盘口过期或缺失` : ''].filter(Boolean).join('；'),
      };
    },
    diagnostics() {
      const view = snapshotMetadata();
      const health = feedHealth && view.generatedAt - feedHealth.sampledAt <= 15_000 ? feedHealth : undefined;
      return { generatedAt: view.generatedAt,
        collection: { observationIntervalMs: options.observationIntervalMs ?? STREAM_OBSERVATION_MS, discoveryIntervalMs: options.discoveryIntervalMs ?? MARKET_CATALOG_MS,
          marketMetricsIntervalMs: metricsOptions?.intervalMs ?? MARKET_METRICS_POLL_MS, auxiliaryBookIntervalMs: AUXILIARY_BOOK_POLL_MS },
        cpuPercent: health?.cpuPercent ?? null, rssMb: health?.rssMb ?? null,
        eventLoopP99Ms: health?.eventLoopP99Ms ?? null, messagesPerSecond: health?.messagesPerSecond ?? null,
        lastPublishMs, lastPatchVisitedQuotes: visitedQuotes, quotes: quotes.size, clients: clients.size, connections: connectionCount, storageError: cacheUnavailable ?? null,
        events: healthEvents.filter(event => view.generatedAt - event.at <= 3_600_000),
        venues: view.exchanges.map(venue => {
          const state = states.get(venue.id)!;
          return { ...venue, sourceLagMs: state.sourceLagMs ?? null, sourceLagObservedAt: state.sourceLagObservedAt ?? null,
            rejectedFuture: state.rejectedFuture ?? 0, reconnects: state.reconnects, lastProtocolError: state.lastProtocolError };
        }) };
    },
    status(): PerpetualStatusView {
      const views = new Map(snapshotMetadata().exchanges.map(exchange => [exchange.id, exchange]));
      return {
        running, quotes: quotes.size, clients: clients.size, connections: connectionCount,
        venues: [...states.values()].map(state => ({ id: state.id, status: views.get(state.id)!.status, marketCount: state.marketCount, reconnects: state.reconnects, lastMessageAt: state.lastMessageAt, error: state.error, lastProtocolError: state.lastProtocolError })),
      };
    },
    /**
     * One reader's SSE stream: `retry: 5000` and the whole table first, then each second a patch with `baseSequence`
     * (frames as the workbench's). gzip when the reader accepts it (one sync-flushed stream per reader).
     */
    streamSse,
    stream(request: IncomingMessage, response: ServerResponse): void {
      const gzip = acceptsGzip(request.headers['accept-encoding']);
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', vary: 'Accept-Encoding', ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
      const output = gzip ? createGzip({ level: 1, flush: zlibConstants.Z_SYNC_FLUSH }) : response;
      if (gzip) { output.pipe(response); output.on('error', () => response.destroy()); }
      const controller = new AbortController();
      response.once('close', () => { controller.abort(); if (gzip) output.destroy(); });
      streamSse({
        signal: controller.signal,
        get closed() { return response.destroyed || response.writableEnded; },
        get pendingBytes() { return response.writableLength + output.writableLength; },
        get needsDrain() { return response.writableNeedDrain || output.writableNeedDrain; },
        write: frame => output.write(frame),
        end: () => output.end(),
        destroy: () => response.destroy(),
      });
    },
    closeStreams,
    /** M-5a: the public books for a long-leg USDT amount on both legs (the workbench's depth action). */
    depth: (input: unknown) => inspect(service => service.depth(input)),
    /** M-5a: closing a position into the current public books (the workbench's exit action). */
    exit: (input: unknown) => inspect(service => service.exit(input)),
    /** M-5a: the spot FX rates of USDC, USD1, USDG and USD in USDT (cached a minute). */
    fx: () => inspect(service => captureFx(service.fx())),
    /**
     * M-5b1: the 24h volume and open interest of up to 30 current pairs (the workbench's metrics action); registers the legs
     * for the 30 s refresh and answers from the cache at once. 503 while stopped, 400 for an invalid batch.
     */
    async marketMetrics(input: unknown): Promise<PerpetualMarketMetricsReport> {
      return cachedRead('合约价差采集未运行，开启后再读取市场指标', () => marketMetrics.read(input));
    },
    /**
     * M-5b2: the settled-funding histories of up to 30 current pairs (the workbench's funding-history action); registers the
     * legs for backfill and refresh and answers from the cache at once. 503 while stopped, 400 for an invalid batch.
     */
    async fundingHistory(input: unknown): Promise<PerpetualFundingHistoryReport> {
      return cachedRead('合约价差采集未运行，开启后再读取历史资金费', () => fundingHistory.read(input));
    },
    /** 供资金费套利统计回补进度。只读已登记缓存，不发起历史查询。 */
    fundingProgress() {
      const progress = fundingHistory.progress();
      if (progress?.archive) {
        const connected = !remote || (!!feedEpoch && remote.epoch() === feedEpoch);
        const ready = new Map<string, boolean>();
        for (const { id } of exchanges) {
          const group = catalogs.get(id);
          // Bitget 两个产品独立发现，单侧异常时行情仍能使用另一侧。
          const complete = id !== 'bitget' || ['USDC', 'USDT'].every(currency =>
            group && [...group.values()].some(m => m.quoteCurrency === currency));
          ready.set(id, connected && !!group?.size && complete);
        }
        return { ...progress, catalogs: ready };
      }
      return progress && options.settlementError ? { ...progress, storageError: options.settlementError } : progress;
    },
    /**
     * M-5b2: up to 30 pairs for metrics and totals, or a compact history-only
     * batch of up to 240 pairs and 120 distinct contracts. 503 / 400 as above.
     */
    async scannerData(input: unknown): Promise<PerpetualScannerDataReport> {
      return cachedRead('合约价差采集未运行，开启后再读取筛选数据', () => scannerData.read(input));
    },
    /**
     * M-5c: the hourly trade closes of one current pair's two legs (the workbench's price-history action) for a 3, 7 or 30 day
     * chart; leases both legs for 10 minutes and answers from the cache at once. 503 while stopped, 400 for an invalid pair.
     */
    async priceHistory<I>(input: I): Promise<PriceHistoryReply<I>> {
      return cachedRead('合约价差采集未运行，开启后再读取成交价历史', () => priceHistory.read(input));
    },
    /**
     * M-5d2: the quality evidence of up to 30 current pairs (the workbench's quality action): spread and funding stability, quote
     * convergence, fundamentals and long/short ratios from what the service has collected; marks the pairs watched for 3 minutes.
     * 503 while stopped, 400 for an invalid batch, any other failure 500.
     */
    async quality(input: unknown): Promise<PerpetualQualityReport & { storageError?: string }> {
      return cachedRead<PerpetualQualityReport & { storageError?: string }>('合约价差采集未运行，开启后再读取质量资料', () => {
        try {
          const report = quality.read(input);
          const watchedSpecs: { base: string; longKey: string; shortKey: string }[] = [];
          const enrichedPairs: typeof report.pairs = {};
          for (const [id, item] of Object.entries(report.pairs)) {
            watchedSpecs.push({ base: item.base, longKey: item.longKey, shortKey: item.shortKey });
            const shortTerm = persistence.get(id, report.generatedAt, item.identity);
            enrichedPairs[id] = shortTerm ? { ...item, shortTerm } : item;
          }
          if (watchedSpecs.length) persistence.watch(watchedSpecs, report.generatedAt);
          return { ...report, pairs: enrichedPairs };
        } catch (error) {
          throw error instanceof Error && QUALITY_INPUT_ERRORS.has(error.message) ? Object.assign(error, { status: 400 }) : error;
        }
      });
    },
    /** Bounded background 20k+ round-trip depth verification (cached read + lease renewal; never blocks HTTP on upstream books). */
    async depthVerify(input: unknown): Promise<PerpetualDepthVerifyReport> {
      if (!running) throw new PerpetualInspectionError(503, '合约价差采集未运行，开启后再校验深度');
      try { return depthVerifyService.read(input); }
      catch (error) {
        const status = (error as { status?: unknown })?.status;
        throw new PerpetualInspectionError(status === 400 ? 400 : 500, reason(error));
      }
    },
    /**
     * M-5e1: the paper positions (the workbench's paper GET): the records, each active one with its estimate from the current
     * books. Readable while stopped (`running: false`, every estimate invalid); `available: false` with the reason without a store.
     */
    paperView: (): PerpetualPaperView => paper.view(),
    /**
     * M-5e1: create / update / close / delete a paper position at the view's revision (the workbench's paper POST); answers the
     * new view. 503 while stopped; the service's refusals keep their `status` (400, 404, 409, 503), the exit calculator's plain
     * input errors have none (the route answers them 400, as the workbench does).
     */
    async paperUpdate(input: unknown): Promise<PerpetualPaperView> {
      if (!running) throw new PerpetualInspectionError(503, '合约价差采集未运行，开启后再登记或修改持仓');
      // M-5e2: a write during a merge waits for it and goes to the rebuilt service (which holds the merged records).
      if (adopting) {
        await adopting;
        if (!running) throw new PerpetualInspectionError(503, '合约价差采集未运行，开启后再登记或修改持仓');
      }
      return paper.update(input);
    },
    /** 资金费组合（docs/fundingbook.md）：场所在线的合约报价，过期的标记价与盘口置空（最新成交价没有时间，一并置空）；断连分片的旧费率与标记价同步置空；未运行时为空。 */
    liveQuotes(): PerpetualQuote[] {
      if (!running) return [];
      const now = clock();
      // 仅当无本地 feed 分片状态旁路且版本/时效边界未变时命中只读缓存；存在本地 feed 时，分片断连会立刻改写 isFundingLive/isMarkLive 并发出 quotes 事件推进 quotesVer。
      if (
        liveQuotesCache
        && liveQuotesCache.version === quotesVer
        && liveQuotesCache.booksAfter === booksAfter
        && now >= liveQuotesCache.builtAt
        && now <= liveQuotesCache.validUntil
      ) {
        return liveQuotesCache.quotes;
      }
      const fresh = (time: number | undefined) => Number.isFinite(time) && time! >= now - staleAfterMs && time! <= now + MAX_FUTURE_MS;
      const online = new Set([...states.keys()].filter(venueLive)), live: PerpetualQuote[] = [];
      let validUntil = Infinity;
      const bound = (edge: number) => { if (edge >= now && edge < validUntil) validUntil = edge; };
      for (const [key, quote] of quotes) {
        if (!online.has(quote.exchange)) continue;
        const at = connectedBookTime(key, quote, now), book = fresh(at);
        if (book && at !== undefined) bound(at + staleAfterMs);
        else if (at !== undefined && at > now + MAX_FUTURE_MS) bound(at - MAX_FUTURE_MS - 1);
        const rawBook = bookTimes.get(key);
        if (rawBook && rawBook[1] > now + 1_000) bound(rawBook[1] - 1_001);
        // L231 / P1-1: verify shard-level funding liveness (positive venue clock or negative clockless WS receipt) and booksAfter.
        const rawFunding = fundingTimes.get(key);
        const fundingSource = rawFunding ? Math.abs(rawFunding) : 0;
        if (fundingSource > now + 1_000) bound(fundingSource - 1_001);
        const market = getMarket(quote.exchange, quote.symbol);
        const identityOk = !!market && !!quote.historyIdentity && perpetualPriceIdentity(market) === quote.historyIdentity;
        const fundingShardLive = fundingSource > 0
          && fundingSource > booksAfter
          && fundingSource <= now + 1_000
          && !!quote.fundingAt
          && quote.fundingAt <= fundingSource
          && fundingSource - quote.fundingAt <= 1_000
          && identityOk
          && (!feed || feed.isFundingLive(key));
        // 结算整点后即使场所在线，未收到新一小时的 ticker 也不能延用上一期费率。
        const krakenCurrent = quote.exchange !== 'kraken' || Boolean(quote.nextFundingAt && quote.nextFundingAt > now);
        if (quote.exchange === 'kraken' && quote.nextFundingAt && quote.nextFundingAt > now) bound(quote.nextFundingAt - 1);
        const funding = fundingShardLive && krakenCurrent;
        // Shard-level mark liveness: local feed checks owning connection; remote checks invalidate deadMarks, booksAfter and co-delivered disconnected mark+funding frames.
        const markShardLive = feed
          ? feed.isMarkLive(key)
          : !deadMarks.has(key) && !(quote.fundingAt !== undefined && !fundingShardLive && quote.markAt === quote.fundingAt);
        const mark = fresh(quote.markAt) && quote.markAt! > booksAfter && markShardLive;
        if (mark && quote.markAt !== undefined) bound(quote.markAt + staleAfterMs);
        else if (quote.markAt !== undefined && quote.markAt > now + MAX_FUTURE_MS) bound(quote.markAt - MAX_FUTURE_MS - 1);
        if (mark && book && funding && at === quote.bidAskAt && quote.last === null) {
          live.push(quote);
        } else {
          live.push({
            ...quote,
            mark: mark ? quote.mark : null,
            markAt: mark ? quote.markAt : undefined,
            bid: book ? quote.bid : null,
            ask: book ? quote.ask : null,
            bidSize: book ? (quote.bidSize ?? null) : null,
            askSize: book ? (quote.askSize ?? null) : null,
            bidAskAt: book ? at : undefined,
            fundingRate: funding ? quote.fundingRate : null,
            nextFundingAt: funding ? quote.nextFundingAt : null,
            fundingAt: funding ? quote.fundingAt : undefined,
            last: null,
          });
        }
      }
      immutableQuotesSnapshots.add(live);
      liveQuotesCache = { version: quotesVer, booksAfter, builtAt: now, validUntil, quotes: live };
      return live;
    },
    /**
     * 资金费组合：当前目录里一个合约的已结算资金费与小时收盘价，直接读场所、不进缓存，与历史服务共用同一个读取器的
     * 请求间隔。未运行或目录里没有这个合约时 503。
     */
    legContract(exchange: string, symbol: string) {
      const market = running ? getMarket(exchange, symbol) : undefined;
      if (!market || market.comparable === false) return null;
      return { identity: perpetualPriceIdentity(market), base: market.base, fundingIntervalHours: market.fundingIntervalHours ?? null,
        listedAt: confirmedListing(market.listedAt, clock()) };
    },
    legFunding(exchange: string, symbol: string, range: { from: number; to: number }, signal: AbortSignal, expected?: string, listedAt?: number | null) {
      return readLeg(fundingReader, exchange, symbol, range, signal, expected, listedAt);
    },
    legPrice(exchange: string, symbol: string, range: { from: number; to: number }, signal: AbortSignal, expected?: string, listedAt?: number | null) {
      return readLeg(priceReader, exchange, symbol, range, signal, expected, listedAt);
    },
    /** 纯内存只读查询已缓存的 CoinGecko 基本面（市值 / FDV / Top 排名），零外部网络请求；未运行或过期时返回 null。 */
    peekFundamentals(base: string) {
      return running && typeof fundamentalsClient.get === 'function' ? (fundamentalsClient.get(base) ?? null) : null;
    },
    /** 纯内存全量导出当前在线可比标的的新鲜基本面快照（零外部网络请求）。 */
    peekAllFundamentals(): Record<string, TokenFundamentals> {
      const out: Record<string, TokenFundamentals> = Object.create(null);
      if (!running) return out;
      const bases = new Set<string>();
      for (const quote of quotes.values()) {
        if (quote.comparable !== false && quote.base) bases.add(quote.base);
      }
      if (fundamentalsClient.snapshot) return fundamentalsClient.snapshot(bases);
      if (typeof fundamentalsClient.get !== 'function') return out;
      for (const base of bases) {
        const value = fundamentalsClient.get(base);
        if (value) out[base] = value;
      }
      return out;
    },
    fundamentalsStatus(): { ready: boolean; count: number; error: string | null } {
      const count = Object.keys(monitor.peekAllFundamentals()).length;
      const qm = quality.metrics();
      return { ready: count > 0, count, error: qm.metadataError ?? null };
    },
    fundamentalsExpiresAt(base: string): number | null {
      return running ? (fundamentalsClient.expiresAt?.(base) ?? null) : null;
    },
    fundamentalsRevision(): number {
      return running ? (fundamentalsClient.revision?.() ?? 0) : 0;
    },
    /** 纯内存全量导出已采集的市场指标快照（含 cache + standby，零网络请求与登记副作用）。 */
    peekAllMetrics(): PerpetualMarketMetricsReport {
      return running ? marketMetrics.peekAll() : { schemaVersion: 1, generatedAt: clock(), legs: Object.create(null) };
    },
    metricsRevision(): number {
      return running ? marketMetrics.revision() : 0;
    },
    /** 供合约价差与资金费率排行首帧全市场精选使用的轻量元数据快照（纯内存只读，零外网请求）。 */
    screenMeta(): PerpetualScreenMeta {
      const now = clock();
      const fundamentals: Record<string, PerpetualScreenMetaFundamental> = Object.create(null);
      const metrics: Record<string, PerpetualScreenMetaLegMetric> = Object.create(null);
      if (!running) {
        return { schemaVersion: 1, generatedAt: now, fundamentalsStatus: { ready: false, count: 0, error: null }, fundamentals, metrics };
      }
      const live = monitor.liveQuotes();
      const bases = new Set<string>();
      for (const q of live) {
        if (q.comparable !== false && q.base) bases.add(q.base);
      }
      const fundSnap = fundamentalsClient.snapshot ? fundamentalsClient.snapshot(bases) : null;
      const readFundamental = typeof fundamentalsClient.get === 'function' ? fundamentalsClient.get.bind(fundamentalsClient) : null;
      for (const base of bases) {
        const value = fundSnap ? fundSnap[base] : readFundamental?.(base);
        if (!value) continue;
        fundamentals[base] = {
          coinId: value.coinId,
          name: value.name,
          marketCapRank: value.marketCapRank ?? null,
          marketCapUsd: value.marketCapUsd ?? null,
          fdvUsd: value.fdvUsd ?? null,
          updatedAt: value.updatedAt ?? null,
        };
      }
      const peeked = marketMetrics.peekAll();
      const regime = tokenRegimeMetrics?.(now) ?? null;
      const validDollarMetric = (
        m: { value: number | null; currency: string | null; observedAt: number | null } | undefined,
      ): { value: number; at: number } | null => {
        if (!m || m.value === null || !Number.isFinite(m.value) || m.value < 0) return null;
        if (!m.currency || !DOLLAR_METRIC_CURRENCIES.has(m.currency.toUpperCase())) return null;
        if (m.observedAt === null || !Number.isFinite(m.observedAt) || m.observedAt > now + 5_000 || now - m.observedAt > PERPETUAL_MARKET_METRICS_STALE_MS) return null;
        return { value: m.value, at: m.observedAt };
      };
      for (const q of live) {
        if (q.comparable === false || !q.base) continue;
        const key = `${q.exchange}:${q.symbol}`;
        const leg = peeked.legs[key];
        const vol = validDollarMetric(leg?.volume24h);
        const oi = validDollarMetric(leg?.openInterest);
        let volume24hUsd = vol?.value ?? null;
        let volume24hAt = vol?.at ?? null;
        let openInterestUsd = oi?.value ?? null;
        let openInterestAt = oi?.at ?? null;
        let source: 'metrics' | 'token-regime' = 'metrics';
        if ((volume24hUsd === null || openInterestUsd === null) && regime && q.assetClass !== 'equity' && DOLLAR_METRIC_CURRENCIES.has(q.quoteCurrency.toUpperCase())) {
          const bulk = regime.byBase.get(q.base.toUpperCase());
          if (bulk) {
            if (volume24hUsd === null) {
              const rv = bulk.venueVolume24hUsd[q.exchange];
              if (typeof rv === 'number' && Number.isFinite(rv) && rv >= 0) {
                volume24hUsd = rv;
                if (oi === null) source = 'token-regime';
              }
            }
            if (openInterestUsd === null) {
              const ro = bulk.venueOiUsd[q.exchange];
              if (typeof ro === 'number' && Number.isFinite(ro) && ro >= 0) {
                openInterestUsd = ro;
                if (vol === null) source = 'token-regime';
              }
            }
          }
        }
        if (volume24hUsd !== null || openInterestUsd !== null) {
          metrics[key] = {
            volume24hUsd,
            volume24hAt,
            openInterestUsd,
            openInterestAt,
            oiSupported: isOiSupportedVenue(q.exchange),
            source,
          };
        }
      }
      const count = Object.keys(fundamentals).length;
      const qm = quality.metrics();
      return {
        schemaVersion: 1,
        generatedAt: now,
        fundamentalsStatus: { ready: count > 0, count, error: qm.metadataError ?? null },
        fundamentals,
        metrics,
      };
    },
    /** M-5b1/M-5e1: resolves once the last stop has written the metrics, histories and paper positions back (the cache file may close then). */
    settled: (): Promise<void> => metricsStopping,
  };
  return monitor;
}
export type PerpetualMonitor = ReturnType<typeof createPerpetualMonitor>;
