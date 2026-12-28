// Shared venue collector. One owner runs the catalog, WS generations, REST supplements and source-time merge.
// Subscribers receive a baseline and bounded incremental batches. Receipt in another process never timestamps a book.
import { EXCHANGES, createSubscriptions, discoverMarkets, getControlResponse, parseMessage, type PerpetualRequestOptions, type PerpetualSpec, type PerpetualVenue } from '../vendor/perpetual-exchanges.mjs';
import { carryBybitFunding, CONTRACT_METADATA_FIELDS, fundingRateSourceAt, MAX_FUTURE_MS, mergePerpetualQuote, perpetualPriceIdentity, withMarketMetadata, type PerpetualExchange, type PerpetualMarket, type PerpetualQuote, type PerpetualUpdate } from '../vendor/perpetual-stream.mjs';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { anySignal } from '../any-signal.mjs';
import { LowLatencyWebSocket } from '../live/low-latency-ws.ts';
import { confirmedListing, listingChanged } from '../vendor/perpetual-price-history.ts';

export const PERPETUAL_DISCOVERY_MS = 300_000;
export const PERPETUAL_OBSERVATION_MS = 1_000;
const CONNECT_TIMEOUT_MS = 20_000, SNAPSHOT_TIMEOUT_MS = 8_000, DISCOVERY_RETRY_MS = 30_000, DISCOVERY_ERROR = '合约列表获取失败，正在重试。';
/** Directory fields that reach readers without a new price and without resubscribing (the workbench's catalogFields). */
const CATALOG_FIELDS = new Set(['delisting', 'delistingAt', 'reduceOnly', 'reduceOnlyAt', 'takerFeeRate', 'takerFeeAt', 'takerFeeSource', 'assetClass', 'identitySource', 'identityVerified']);

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
interface SocketLike {
  readyState: number; binaryType?: string;
  send(data: string): void; close(): void;
  addEventListener(type: 'open' | 'error' | 'close', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}
export type PerpetualSocketFactory = new (url: string, options?: { headers?: Record<string, string> }) => SocketLike;

interface VenueState {
  id: string; name: string; kind: PerpetualExchange['kind']; marketCount: number; lastMessageAt: number | null; error: string | null; snapshotError: string | null;
  sourceLagMs: number | null; sourceLagObservedAt: number | null; rejectedFuture: number;
  discovering: boolean; retryPending: boolean; discoveryFailing: boolean; markets?: Map<string, PerpetualMarket>; catalogRev: number; signature?: string; generation: number; reconnects: number; lastProtocolError: string | null;
  funding: Map<string, FundingObservation>;
}
interface BookSide { connection: Connection; at: number; source: number | null }
interface FundingObservation { rate: number; connectionId: number; sourceAt: number | null; receivedAt: number; transport: 'ws' | 'rest' }
interface Connection { id: number; exchange: string; auxiliary: boolean; openedAt: number; socket: SocketLike | null; timers: Set<ReturnType<typeof setTimeout>>; closed: boolean; lastMessageAt: number; lastQuoteAt: number; snapshotController?: AbortController; dispose(): void }
interface AuxTopEntry { connection: Connection; bid: number | null; ask: number | null; bidSize: number | null; askSize: number | null; updatedAt: number; sourceAt: number | null; guardUntil: number }
interface PollBudget { startedAt: number; sent: number; nextAt: number; blockedUntil: number; failures: number }
type GenerationSpec = PerpetualSpec & { generation: number };

export interface PerpetualFeedOptions {
  exchanges?: readonly Pick<PerpetualVenue, 'id' | 'name' | 'kind'>[];
  discover?: (exchange: string, options: PerpetualRequestOptions) => Promise<PerpetualMarket[]>;
  subscriptions?: (exchange: string, markets: PerpetualMarket[]) => PerpetualSpec[];
  parse?: typeof parseMessage; control?: typeof getControlResponse;
  /** Public REST reads (discovery, book snapshots); tests stand in for the venues. */
  fetchImpl?: Fetcher;
  WebSocketImpl?: PerpetualSocketFactory;
  now?: () => number; log?: (line: string) => void;
  staleAfterMs?: number; retryMs?: number; discoveryIntervalMs?: number; observationIntervalMs?: number; broadcastIntervalMs?: number;
  watchdogIntervalMs?: number; quoteTimeoutMs?: number;
}

export interface FeedVenue {
  id: string; name: string; kind: PerpetualExchange['kind']; marketCount: number; lastMessageAt: number | null;
  error: string | null; reconnects: number; lastProtocolError: string | null; online: boolean;
  sourceLagMs?: number | null; sourceLagObservedAt?: number | null; rejectedFuture?: number;
}
export interface FeedHealth { sampledAt: number; cpuPercent: number; eventLoopP99Ms: number; messagesPerSecond: number; rssMb: number }
export type FeedEvent =
  | { type: 'reset' }
  | { type: 'catalog'; exchange: string; first: boolean; last: boolean; markets: PerpetualMarket[] }
  | { type: 'quotes'; quotes: PerpetualQuote[]; removed: string[]; bookTimes: ([number, number] | null)[]; fundingTimes?: (number | null)[] }
  | { type: 'invalidate'; book: string[]; funding: string[]; mark: string[]; markTimes?: (number | null)[] }
  | { type: 'venues'; venues: FeedVenue[]; connections: number; health?: FeedHealth };
export type SubscribeFeed = (receive: (event: FeedEvent) => void, down: () => void) => () => void;

const BATCH_SIZE = 256;
const SWEEP_INTERVAL_MS = 30_000;
const DISCOVERY_STAGGER_MS = 2_000;
const AUX_TOP_FRESH_MS = 1_500;
const AUX_RATE_LIMIT_BASE_MS = 120_000;
const AUX_RATE_LIMIT_MAX_MS = 300_000;
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const isAuxRateLimit = (text: string, code?: unknown): boolean => code === 1008 || /\b(?:429|20558)\b|rate\s*limit|too\s*many/i.test(text);

function catalogSignature(markets: readonly PerpetualMarket[]): string {
  const sorted = [...markets].sort((left, right) => (left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0));
  const hash = createHash('sha256');
  for (const market of sorted) {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(market)) {
      if (!CATALOG_FIELDS.has(key)) clean[key] = value;
    }
    hash.update(JSON.stringify(clean));
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function createPerpetualFeed({
  exchanges = EXCHANGES, discover = discoverMarkets, subscriptions = createSubscriptions, parse = parseMessage, control = getControlResponse,
  fetchImpl, WebSocketImpl = LowLatencyWebSocket, now: clock = Date.now, log = line => process.stderr.write(`${line}\n`),
  staleAfterMs = 30_000, retryMs = 5_000, discoveryIntervalMs = PERPETUAL_DISCOVERY_MS, observationIntervalMs = PERPETUAL_OBSERVATION_MS,
  watchdogIntervalMs = 10_000, quoteTimeoutMs = 45_000,
}: PerpetualFeedOptions = {}) {
  const bookSideTtlMs = Math.max(staleAfterMs * 4, 120_000);
  const deadQuoteTtlMs = Math.max(staleAfterMs * 20, 600_000);
  // A sparse update can clear or replace the next batch's funding observation before
  // publication. The current batch must retain its own connection until it is retired.
  const committedFunding = new Map<string, FundingObservation>();
  const markOwners = new Map<string, number>();
  const pendingMarkOwners = new Map<string, number>();
  const quotes = new Map<string, PerpetualQuote>(), pendingQuotes = new Map<string, PerpetualQuote>(), pendingCatalogRevs = new Map<string, number>();
  const dirty = new Set<string>(), listeners = new Set<(event: FeedEvent) => void>();
  const sides = new Map<string, { bid?: BookSide; ask?: BookSide }>();
  const auxTop = new Map<string, AuxTopEntry>();
  const auxHostBackoff = new Map<string, { blockedUntil: number; failures: number }>();
  const connections = new Set<Connection>(), timers = new Set<ReturnType<typeof setTimeout>>(), pollBudgets = new Map<string, PollBudget>();
  const discoveries = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  const fresh = (): Map<string, VenueState> => new Map(exchanges.map(exchange => [exchange.id, { id: exchange.id, name: exchange.name, kind: exchange.kind, marketCount: 0, lastMessageAt: null, error: null, snapshotError: null, sourceLagMs: null, sourceLagObservedAt: null, rejectedFuture: 0, discovering: false, retryPending: false, discoveryFailing: false, catalogRev: 0, generation: 0, reconnects: 0, lastProtocolError: null, funding: new Map() }]));
  let states = fresh();
  let running = false;
  let connectionId = 0;
  let observationTimer: ReturnType<typeof setInterval> | undefined, refreshTimer: ReturnType<typeof setInterval> | undefined;
  let flushHandle: ReturnType<typeof setImmediate> | undefined;
  let venuesDirty = true;
  let lastSweepAt = 0;

  const delay = monitorEventLoopDelay({ resolution: 20 });
  let sampledAt = performance.now(), cpu = process.cpuUsage(), messages = 0, health: FeedHealth | undefined;
  function sampleHealth(): boolean {
    const at = performance.now(), elapsed = at - sampledAt;
    if (!running || elapsed < 5000) return false;
    const usage = process.cpuUsage(cpu);
    health = { sampledAt: clock(), cpuPercent: (usage.user + usage.system) / (elapsed * 10),
      eventLoopP99Ms: delay.percentile(99) / 1e6, messagesPerSecond: Math.round(messages * 1000 / elapsed), rssMb: process.memoryUsage.rss() / 1048576 };
    sampledAt = at; cpu = process.cpuUsage(); messages = 0; delay.reset();
    return true;
  }
  function publish(event: FeedEvent): void { for (const listener of listeners) listener(event); }
  function onlineExchanges(): Set<string> {
    const online = new Set<string>();
    for (const connection of connections) if (connection.socket?.readyState === 1 && !connection.auxiliary) online.add(connection.exchange);
    return online;
  }
  function publishVenues(emit: (event: FeedEvent) => void = publish, force = true): void {
    const healthUpdated = sampleHealth();
    if (!force && !venuesDirty && !healthUpdated) return;
    if (emit === publish) venuesDirty = false;
    const online = onlineExchanges();
    const venues: FeedVenue[] = [];
    for (const state of states.values()) {
      venues.push({
        id: state.id, name: state.name, kind: state.kind, marketCount: state.marketCount, lastMessageAt: state.lastMessageAt,
        error: state.error || state.snapshotError || null, reconnects: state.reconnects, sourceLagMs: state.sourceLagMs, sourceLagObservedAt: state.sourceLagObservedAt, rejectedFuture: state.rejectedFuture, lastProtocolError: state.lastProtocolError, online: online.has(state.id),
      });
    }
    emit({ type: 'venues', ...(health ? { health } : {}), connections: connections.size, venues });
  }
  function publishMarkets(exchange: string, values: PerpetualMarket[], emit: (event: FeedEvent) => void): void {
    for (let index = 0; index < values.length; index += BATCH_SIZE) {
      emit({ type: 'catalog', exchange, first: index === 0, last: index + BATCH_SIZE >= values.length, markets: values.slice(index, index + BATCH_SIZE) });
    }
  }
  function publishQuotes(keys: Iterable<string>, emit: (event: FeedEvent) => void): void {
    // A book socket can outlive the socket that supplied the rate. Bind the published
    // rate (not a pending update) to an active source, including during re-subscription.
    let active: Set<number> | undefined;
    let fundingTimes: (number | null)[] = [];
    let updated: PerpetualQuote[] = [], removed: string[] = [], bookTimes: ([number, number] | null)[] = [];
    for (const key of keys) {
      const quote = quotes.get(key);
      if (quote) {
        updated.push(quote);
        const observation = committedFunding.get(key);
        if (observation) {
          if (!active) {
            active = new Set<number>();
            for (const c of connections) if (!c.closed && c.socket?.readyState === 1) active.add(c.id);
          }
          if (active.has(observation.connectionId) && quote.fundingRate === observation.rate) {
            if (observation.sourceAt !== null) {
              fundingTimes.push(observation.sourceAt === fundingRateSourceAt(quote)
                && observation.sourceAt <= observation.receivedAt + 1_000
                && quote.fundingAt === Math.min(observation.sourceAt, observation.receivedAt)
                ? observation.sourceAt : null);
            } else if (observation.receivedAt > 0 && quote.fundingAt === observation.receivedAt) {
              // Clockless WS funding shard (e.g. Hyperliquid/Entropy activeAssetCtx): negative receivedAt signals live shard for liveQuotes() while fundingQuote() still requires positive venue clock.
              fundingTimes.push(-observation.receivedAt);
            } else {
              fundingTimes.push(null);
            }
          } else {
            fundingTimes.push(null);
          }
        } else {
          fundingTimes.push(null);
        }
        const owner = sides.get(key);
        const bid = owner?.bid, ask = owner?.ask;
        // Display timestamps may use local receipt for sources without a clock. Only original exchange times qualify for execution.
        bookTimes.push(bid && ask && bid.connection.socket?.readyState === 1 && ask.connection.socket?.readyState === 1 && !bid.connection.closed && !ask.connection.closed && bid.at === quote.bidAt && ask.at === quote.askAt && bid.source !== null && ask.source !== null
          ? [Math.min(bid.source, ask.source), Math.max(bid.source, ask.source)] : null);
      } else removed.push(key);
      if (updated.length + removed.length === BATCH_SIZE) { emit({ type: 'quotes', quotes: updated, removed, bookTimes, fundingTimes }); updated = []; removed = []; bookTimes = []; fundingTimes = []; }
    }
    if (updated.length || removed.length) emit({ type: 'quotes', quotes: updated, removed, bookTimes, fundingTimes });
  }
  const venue = (exchange: string): VenueState => states.get(exchange)!;
  function changedQuote(key: string, quote: PerpetualQuote): void { quotes.set(key, quote); dirty.add(key); }
  function evictQuote(key: string, exchange: string, symbol: string): void {
    quotes.delete(key);
    pendingQuotes.delete(key);
    pendingCatalogRevs.delete(key);
    committedFunding.delete(key);
    markOwners.delete(key);
    pendingMarkOwners.delete(key);
    sides.delete(key);
    auxTop.delete(key);
    states.get(exchange)?.funding.delete(symbol);
    dirty.add(key);
  }
  function cancelFlush(): void {
    if (flushHandle !== undefined) {
      clearImmediate(flushHandle);
      flushHandle = undefined;
    }
  }
  function drainDirty(syncAll: boolean): void {
    if (syncAll) {
      cancelFlush();
      if (dirty.size) { publishQuotes(dirty, publish); dirty.clear(); }
      return;
    }
    if (!dirty.size) return;
    if (dirty.size <= BATCH_SIZE) {
      publishQuotes(dirty, publish);
      dirty.clear();
      return;
    }
    // 生产大批量脏报价按每批 256 条切分到后续 event loop 回合，避免单次 observe 同步序列化数千条报价拉高 p99。
    const chunk: string[] = [];
    for (const key of dirty) {
      chunk.push(key);
      dirty.delete(key);
      if (chunk.length >= BATCH_SIZE) break;
    }
    publishQuotes(chunk, publish);
    if (dirty.size > 0 && flushHandle === undefined) {
      flushHandle = setImmediate(() => {
        flushHandle = undefined;
        if (running) drainDirty(false);
      });
      flushHandle.unref?.();
    }
  }
  function sweepStale(now: number): void {
    if (now >= lastSweepAt && now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    const online = onlineExchanges();
    for (const [key, quote] of quotes) {
      if (quote.delistingAt != null && quote.delistingAt <= now) {
        evictQuote(key, quote.exchange, quote.symbol);
        continue;
      }
      if (online.has(quote.exchange)) {
        const latest = Math.max(quote.bidAskAt ?? -Infinity, quote.markAt ?? -Infinity, quote.fundingAt ?? -Infinity);
        const activity = Number.isFinite(latest) ? latest : quote.receivedAt;
        if (Number.isFinite(activity) && now - activity >= deadQuoteTtlMs) {
          evictQuote(key, quote.exchange, quote.symbol);
          continue;
        }
      }
      const owner = sides.get(key);
      if (owner) {
        let pruned = false;
        if (owner.bid && now - owner.bid.at > bookSideTtlMs) { delete owner.bid; pruned = true; }
        if (owner.ask && now - owner.ask.at > bookSideTtlMs) { delete owner.ask; pruned = true; }
        if (pruned) {
          if (!owner.bid && !owner.ask) sides.delete(key);
          dirty.add(key);
        }
      }
    }
  }
  function observe(): void {
    const now = clock();
    // Directory metadata may change after receipt but before this commit; skip re-applying when catalogRev is unchanged.
    for (const [key, quote] of pendingQuotes) {
      const st = states.get(quote.exchange);
      const committed = st && pendingCatalogRevs.get(key) === st.catalogRev
        ? quote
        : withMarketMetadata(quote, st?.markets?.get(quote.symbol), now);
      const observation = st?.funding.get(quote.symbol);
      if (observation) committedFunding.set(key, observation);
      else committedFunding.delete(key);
      const pendingMark = pendingMarkOwners.get(key);
      if (pendingMark !== undefined) markOwners.set(key, pendingMark);
      else if (committed.mark === null) markOwners.delete(key);
      changedQuote(key, committed);
    }
    pendingQuotes.clear(); pendingCatalogRevs.clear(); pendingMarkOwners.clear();
    sweepStale(now);
    drainDirty(observationIntervalMs <= 0);
    publishVenues(publish, false);
  }
  const later = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => { timers.delete(timer); if (running) fn(); }, ms);
    timer.unref?.(); timers.add(timer); return timer;
  };
  function send(connection: Connection, value: unknown): void {
    if (connection.socket?.readyState === 1) connection.socket.send(typeof value === 'string' ? value : JSON.stringify(value));
  }

  function connect(exchange: string, spec: GenerationSpec, attempt = 0): void {
    const state = states.get(exchange);
    if (!running || !state || spec.generation !== state.generation) return;
    const isAux = spec.auxiliary === true;
    const pollHost = new URL(spec.url).host;
    if (isAux) {
      const blockedUntil = auxHostBackoff.get(pollHost)?.blockedUntil ?? 0;
      const now = clock();
      if (blockedUntil > now) {
        const stagger = Math.max(0, (spec.startDelayMs ?? 0) - 2_000);
        later(() => connect(exchange, spec, attempt), (blockedUntil - now) + stagger + Math.floor(Math.random() * 2_000));
        return;
      }
    }
    const openedAt = clock();
    const connection: Connection = { id: ++connectionId, exchange, auxiliary: isAux, openedAt, socket: null, timers: new Set(), closed: false, lastMessageAt: openedAt, lastQuoteAt: openedAt, dispose: () => undefined };
    const context = structuredClone(spec.context ?? {});
    let pollCursor = 0;
    // Only acknowledged snapshot polls use this state. It belongs to this socket generation.
    let awaitingSnapshotSince: number | null = null;
    const polledAt = new Map<string, number>();
    if (spec.poll && !pollBudgets.has(pollHost)) pollBudgets.set(pollHost, { startedAt: clock(), sent: 0, nextAt: 0, blockedUntil: 0, failures: 0 });
    const clear = () => { for (const timer of connection.timers) { clearTimeout(timer); clearInterval(timer); timers.delete(timer); } connections.delete(connection); polledAt.clear(); };
    const scheduleTask = (fn: () => void, ms: number) => { const timer = later(() => { connection.timers.delete(timer); if (!connection.closed) fn(); }, ms); connection.timers.add(timer); return timer; };
    connection.dispose = () => {
      connection.closed = true; clear(); connection.snapshotController?.abort();
      try { connection.socket?.close(); } catch { /* already closed */ }
      if (!running) return;
      venuesDirty = true;
      const lost = new Set<string>();
      const lostBook = new Set<string>();
      const lostFunding = new Set<string>();
      const lostMark = new Set<string>();
      for (const [symbol, saved] of state.funding) {
        if (saved.connectionId === connection.id) state.funding.delete(symbol);
      }
      for (const [key, saved] of committedFunding) {
        if (saved.connectionId === connection.id) {
          committedFunding.delete(key);
          lostFunding.add(key);
          lost.add(key);
        }
      }
      for (const [key, connId] of markOwners) {
        if (connId === connection.id) {
          markOwners.delete(key);
          lostMark.add(key);
          lost.add(key);
        }
      }
      for (const [key, connId] of pendingMarkOwners) {
        if (connId === connection.id) pendingMarkOwners.delete(key);
      }
      for (const [key, entry] of auxTop) {
        if (entry.connection !== connection) continue;
        auxTop.delete(key);
        const pending = pendingQuotes.get(key);
        if (pending && (pending.bidSize != null || pending.askSize != null)) {
          pendingQuotes.set(key, { ...pending, bidSize: null, askSize: null });
        }
        const committed = quotes.get(key);
        if (committed && (committed.bidSize != null || committed.askSize != null)) {
          quotes.set(key, { ...committed, bidSize: null, askSize: null });
          lost.add(key);
        }
      }
      for (const [key, owner] of sides) {
        if (owner.bid?.connection !== connection && owner.ask?.connection !== connection) continue;
        if (owner.bid?.connection === connection) delete owner.bid;
        if (owner.ask?.connection === connection) delete owner.ask;
        if (!owner.bid && !owner.ask) sides.delete(key);
        lostBook.add(key);
        lost.add(key);
      }
      const lostMarkKeys = [...lostMark];
      const lostMarkTimes = lostMarkKeys.map(key => quotes.get(key)?.markAt ?? null);
      if (lost.size > BATCH_SIZE && observationIntervalMs > 0) {
        // L231 / #90 P1-6 / #104 P2-1: 大分片断连时先同步推送轻量 invalidate 键列表（附带被失效 mark 的原 markAt），
        // 确保本地与远程 IPC 对第 257+ 条合约立即可见失活且后续迟到拆批不会误删 deadMarks；再将 lost 拆批收敛 quotePatches 缓存。
        publish({ type: 'invalidate', book: [...lostBook], funding: [...lostFunding], mark: lostMarkKeys, markTimes: lostMarkTimes });
        for (const key of lost) dirty.add(key);
        drainDirty(false);
      } else {
        if (lostMarkKeys.length > 0) {
          publish({ type: 'invalidate', book: [], funding: [], mark: lostMarkKeys, markTimes: lostMarkTimes });
        }
        for (const key of lost) dirty.delete(key);
        publishQuotes(lost, publish);
      }
    };
    const fail = (message: string, rateLimited = false, rawDetail?: string) => {
      if (connection.closed) return;
      if (isAux) {
        if (rateLimited) {
          const now = clock();
          const prev = auxHostBackoff.get(pollHost) ?? { blockedUntil: 0, failures: 0 };
          const failures = prev.failures + 1;
          const blockMs = Math.min(AUX_RATE_LIMIT_MAX_MS, AUX_RATE_LIMIT_BASE_MS * 2 ** Math.min(failures - 1, 2));
          auxHostBackoff.set(pollHost, { blockedUntil: Math.max(prev.blockedUntil, now + blockMs), failures });
          state.lastProtocolError = `${exchange} auxiliary ticker: ${rawDetail || message}`.slice(0, 300);
        }
        venuesDirty = true; connection.dispose(); publishVenues();
        if (running) {
          const baseMs = spec.reconnectBaseMs ?? 15_000;
          const backoff = Math.min(AUX_RATE_LIMIT_MAX_MS, baseMs * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * Math.min(baseMs / 4, 3_000));
          const hostWait = Math.max(0, (auxHostBackoff.get(pollHost)?.blockedUntil ?? 0) - clock());
          const stagger = hostWait > 0 ? Math.max(0, (spec.startDelayMs ?? 0) - 2_000) : 0;
          later(() => connect(exchange, spec, attempt + 1), Math.max(backoff, hostWait + stagger));
        }
        return;
      }
      state.error = message; state.reconnects++; venuesDirty = true; connection.dispose(); publishVenues();
      if (running) later(() => connect(exchange, spec, attempt + 1), Math.min(60_000, retryMs * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * retryMs / 4));
    };
    const patchAuxSizes = (key: string, previous: PerpetualQuote, market: PerpetualMarket | undefined, update: PerpetualUpdate, now: number): boolean => {
      let bidSize = previous.bidSize;
      let askSize = previous.askSize;
      let changed = false;
      if (previous.bid !== null && Object.hasOwn(update, 'bid') && update.bid === previous.bid && Object.hasOwn(update, 'bidSize')) {
        const nextSz = typeof update.bidSize === 'number' && Number.isFinite(update.bidSize) && update.bidSize > 0 ? update.bidSize : null;
        if ((previous.bidSize ?? null) !== nextSz) { bidSize = nextSz; changed = true; }
      }
      if (previous.ask !== null && Object.hasOwn(update, 'ask') && update.ask === previous.ask && Object.hasOwn(update, 'askSize')) {
        const nextSz = typeof update.askSize === 'number' && Number.isFinite(update.askSize) && update.askSize > 0 ? update.askSize : null;
        if ((previous.askSize ?? null) !== nextSz) { askSize = nextSz; changed = true; }
      }
      if (!changed) return false;
      pendingQuotes.set(key, withMarketMetadata({ ...previous, bidSize, askSize, receivedAt: now }, market, now));
      pendingCatalogRevs.set(key, state.catalogRev);
      if (observationIntervalMs <= 0) observe();
      return true;
    };
    const acceptUpdates = (updates: PerpetualUpdate[], now: number, transport: 'ws' | 'rest' = 'ws') => {
      let accepted = false;
      for (const update of updates) {
        if (update.exchange !== exchange) continue;
        const source = Number.isSafeInteger(update.sourceTime) && update.sourceTime! > 0 ? update.sourceTime! : null;
        if (isAux) {
          if (source !== null && source > now + MAX_FUTURE_MS) continue;
          const key = `${exchange}:${update.symbol}`, previous = pendingQuotes.get(key) ?? quotes.get(key);
          const market = state.markets?.get(update.symbol);
          if (market?.delistingAt != null && market.delistingAt <= now) continue;
          const auxBid = typeof update.bid === 'number' && Number.isFinite(update.bid) && update.bid > 0 ? update.bid : null;
          const auxAsk = typeof update.ask === 'number' && Number.isFinite(update.ask) && update.ask > 0 ? update.ask : null;
          const auxBidSize = typeof update.bidSize === 'number' && Number.isFinite(update.bidSize) && update.bidSize > 0 ? update.bidSize : null;
          const auxAskSize = typeof update.askSize === 'number' && Number.isFinite(update.askSize) && update.askSize > 0 ? update.askSize : null;
          connection.lastQuoteAt = now; attempt = 0;
          const hostEntry = auxHostBackoff.get(pollHost);
          if (hostEntry && now >= hostEntry.blockedUntil && connection.openedAt >= hostEntry.blockedUntil) {
            auxHostBackoff.delete(pollHost);
          }
          const owner = sides.get(key);
          const primaryBidLive = Boolean(owner?.bid && !owner.bid.connection.auxiliary && !owner.bid.connection.closed && owner.bid.connection.socket?.readyState === 1);
          const primaryAskLive = Boolean(owner?.ask && !owner.ask.connection.auxiliary && !owner.ask.connection.closed && owner.ask.connection.socket?.readyState === 1);
          const isEquity = update.base.startsWith('EQUITY:');
          const freshForFullMerge = !isEquity && Boolean(previous) && (primaryBidLive || primaryAskLive)
            && source !== null && now - source <= staleAfterMs
            && (!Number.isFinite(previous!.bidAt) || source >= previous!.bidAt!)
            && (!Number.isFinite(previous!.askAt) || source >= previous!.askAt!);
          if (!freshForFullMerge) {
            auxTop.set(key, { connection, bid: auxBid, ask: auxAsk, bidSize: auxBidSize, askSize: auxAskSize, updatedAt: now, sourceAt: source, guardUntil: 0 });
            if (previous && patchAuxSizes(key, previous, market, update, now)) accepted = true;
            continue;
          }
          const next = mergePerpetualQuote(previous, update, now, market?.fundingIntervalHours);
          if (next && next !== previous) {
            const stamped = Math.min(now, source);
            // Auxiliary connections never seize `sides` ownership from the primary stream; only refresh timestamps while primary owns the side.
            if (primaryBidLive && owner?.bid && update.bid != null && update.bid === next.bid && next.bidAt === stamped) {
              owner.bid.at = stamped;
              owner.bid.source = source;
            }
            if (primaryAskLive && owner?.ask && update.ask != null && update.ask === next.ask && next.askAt === stamped) {
              owner.ask.at = stamped;
              owner.ask.source = source;
            }
            auxTop.set(key, { connection, bid: auxBid, ask: auxAsk, bidSize: auxBidSize, askSize: auxAskSize, updatedAt: now, sourceAt: source, guardUntil: now + AUX_TOP_FRESH_MS });
            pendingQuotes.set(key, withMarketMetadata(next, market, now));
            pendingCatalogRevs.set(key, state.catalogRev);
            accepted = true;
            if (observationIntervalMs <= 0) observe();
          } else {
            const prevAux = auxTop.get(key);
            const keepGuard = prevAux?.connection === connection && prevAux.bid === auxBid && prevAux.ask === auxAsk ? prevAux.guardUntil : 0;
            auxTop.set(key, { connection, bid: auxBid, ask: auxAsk, bidSize: auxBidSize, askSize: auxAskSize, updatedAt: now, sourceAt: source, guardUntil: keepGuard });
          }
          continue;
        }
        if (Number.isFinite(update.sourceTime)) {
          state.sourceLagMs = now - update.sourceTime!; state.sourceLagObservedAt = now; venuesDirty = true;
          if (state.sourceLagMs < -MAX_FUTURE_MS) { state.rejectedFuture++; state.error = '行情时间领先服务器，请检查服务器时钟。'; }
        }
        const key = `${exchange}:${update.symbol}`, previous = pendingQuotes.get(key) ?? quotes.get(key);
        const market = state.markets?.get(update.symbol);
        if (market?.delistingAt != null && market.delistingAt <= now) continue;
        let effectiveUpdate: PerpetualUpdate = update;
        const aux = auxTop.get(key);
        if (aux && !aux.connection.closed && aux.connection.socket?.readyState === 1) {
          const isEquity = update.base.startsWith('EQUITY:');
          const auxRecent = !isEquity && aux.guardUntil > 0 && now <= aux.guardUntil;
          const hasBid = Object.hasOwn(update, 'bid') && !Object.hasOwn(update, 'bidSize');
          const hasAsk = Object.hasOwn(update, 'ask') && !Object.hasOwn(update, 'askSize');
          const bidLag = auxRecent && hasBid && Boolean(previous) && previous!.bid === aux.bid && update.bid !== aux.bid;
          const askLag = auxRecent && hasAsk && Boolean(previous) && previous!.ask === aux.ask && update.ask !== aux.ask;
          let cloned: PerpetualUpdate | null = null;
          const clone = () => (cloned ??= { ...update });
          if (bidLag || askLag) {
            if (hasBid) delete clone().bid;
            if (hasAsk) delete clone().ask;
          } else {
            if (hasBid && aux.bid !== null && update.bid === aux.bid) clone().bidSize = aux.bidSize;
            if (hasAsk && aux.ask !== null && update.ask === aux.ask) clone().askSize = aux.askSize;
          }
          if (cloned) effectiveUpdate = cloned;
        }
        const next = mergePerpetualQuote(previous, transport === 'rest' ? { ...effectiveUpdate, transport } : effectiveUpdate, now, market?.fundingIntervalHours);
        if (next && next !== previous) {
          const stamped = source === null ? now : Math.min(now, source);
          const fundingSource = fundingRateSourceAt(next);
          // Two accepted venue times may share one clamped freshness stamp.
          if (next.fundingRate === null) state.funding.delete(update.symbol);
          else if (next.fundingAt !== previous?.fundingAt || next.fundingRate !== previous?.fundingRate || fundingSource !== fundingRateSourceAt(previous)) {
            state.funding.set(update.symbol, { rate: next.fundingRate, connectionId: connection.id, sourceAt: fundingSource, receivedAt: now, transport });
          }
          if (effectiveUpdate.mark != null && effectiveUpdate.mark === next.mark && next.markAt === stamped) {
            pendingMarkOwners.set(key, connection.id);
          } else if (next.mark === null) {
            pendingMarkOwners.delete(key);
          }
          if (effectiveUpdate.bid != null || effectiveUpdate.ask != null) {
            let owner = sides.get(key);
            if (effectiveUpdate.bid != null && effectiveUpdate.bid === next.bid && next.bidAt === stamped) {
              if (!owner) { owner = {}; sides.set(key, owner); }
              if (owner.bid) { owner.bid.connection = connection; owner.bid.at = stamped; owner.bid.source = source; }
              else owner.bid = { connection, at: stamped, source };
            }
            if (effectiveUpdate.ask != null && effectiveUpdate.ask === next.ask && next.askAt === stamped) {
              if (!owner) { owner = {}; sides.set(key, owner); }
              if (owner.ask) { owner.ask.connection = connection; owner.ask.at = stamped; owner.ask.source = source; }
              else owner.ask = { connection, at: stamped, source };
            }
            if (owner && !owner.bid && !owner.ask) sides.delete(key);
          }
          pendingQuotes.set(key, withMarketMetadata(next, market, now));
          pendingCatalogRevs.set(key, state.catalogRev);
          // 显式 null 仍须清退旧值，只有真实行情能确认快照。周期、下次结算和心跳均不能续期。
          if (!spec.poll?.afterSnapshot || (effectiveUpdate.fundingRate != null && next.fundingAt === stamped)
            || (effectiveUpdate.bid != null && next.bidAt === stamped) || (effectiveUpdate.ask != null && next.askAt === stamped)
            || (effectiveUpdate.mark != null && next.markAt === stamped) || (effectiveUpdate.last != null && next.lastAt === stamped)) {
            accepted = true;
            if (transport === 'ws') connection.lastQuoteAt = now;
            state.lastMessageAt = now; state.error = null; attempt = 0; venuesDirty = true;
          }
          if (observationIntervalMs <= 0) observe();
        }
      }
      return accepted;
    };
    const requestSnapshot = async () => {
      const controller = new AbortController(); connection.snapshotController = controller;
      try {
        const updates = await spec.snapshot!({ signal: anySignal([controller.signal], SNAPSHOT_TIMEOUT_MS), now: clock(), ...(fetchImpl ? { fetchImpl } : {}) });
        if (running && !connection.closed) { acceptUpdates(updates, clock(), 'rest'); if (state.snapshotError !== null) { state.snapshotError = null; venuesDirty = true; } }
      } catch { if (running && !connection.closed) { state.snapshotError = '盘口补充快照暂不可用，正在重试。'; venuesDirty = true; } }
      finally { if (running && !connection.closed) scheduleTask(() => { void requestSnapshot(); }, spec.snapshotIntervalMs ?? 10_000); }
    };
    const poll = () => {
      const plan = spec.poll!, started = clock(), messages = plan.messages, budget = pollBudgets.get(pollHost)!;
      if (budget.blockedUntil > started) { scheduleTask(poll, budget.blockedUntil - started); return; }
      let remaining = messages.length;
      const pollCooldownMs = Math.min(plan.intervalMs ?? 30_000, staleAfterMs);
      const next = () => {
        const now = clock();
        if (budget.blockedUntil > now) { scheduleTask(poll, budget.blockedUntil - now); return; }
        if (plan.maxPerMinute && budget.nextAt > now) { scheduleTask(next, budget.nextAt - now); return; }
        if (now < budget.startedAt || now - budget.startedAt >= 60_000) { budget.startedAt = now; budget.sent = 0; }
        if (plan.maxPerMinute && budget.sent >= plan.maxPerMinute) { scheduleTask(poll, Math.max(100, budget.startedAt + 60_000 - now)); return; }
        let picked: number | null = null;
        if (plan.staleBookAfterMs) {
          // 优先补救缺失盘口，再补 >staleAfterMs 的过期盘口（最老优先），最后补 >staleBookAfterMs 的老化盘口；刚补过的空盘口短冷却避免饿死其他合约。
          let bestTier = Infinity, bestAge = Infinity;
          for (let offset = 0; offset < messages.length; offset++) {
            const idx = (pollCursor + offset) % messages.length;
            const message = messages[idx]!;
            const symbol = message.request?.payload?.coin;
            const quote = symbol ? (pendingQuotes.get(`${exchange}:${symbol}`) ?? quotes.get(`${exchange}:${symbol}`)) : undefined;
            const hasBook = !!(quote && (quote.bid ?? 0) > 0 && (quote.ask ?? 0) >= quote.bid! && Number.isFinite(quote.bidAskAt) && quote.bidAskAt! <= now + MAX_FUTURE_MS);
            if (hasBook && quote!.bidAskAt! >= now - plan.staleBookAfterMs) continue;
            const lastPoll = symbol ? polledAt.get(symbol) : undefined;
            if (lastPoll !== undefined && now >= lastPoll && now - lastPoll < pollCooldownMs) continue;
            const tier = !hasBook ? 0 : quote!.bidAskAt! < now - staleAfterMs ? 1 : 2;
            const age = hasBook ? quote!.bidAskAt! : offset;
            if (tier < bestTier || (tier === bestTier && age < bestAge)) {
              bestTier = tier;
              bestAge = age;
              picked = idx;
              if (tier === 0 && offset === 0) break;
            }
          }
          if (picked === null) { remaining = 0; }
          else { pollCursor = (picked + 1) % messages.length; remaining--; }
        } else if (remaining > 0) {
          picked = pollCursor++ % messages.length;
          remaining--;
        }
        if (picked !== null) {
          const message = messages[picked]!;
          const symbol = message.request?.payload?.coin;
          try {
            if (plan.afterSnapshot && remaining === 0) awaitingSnapshotSince = now;
            send(connection, message); budget.sent++;
            if (symbol && plan.staleBookAfterMs) polledAt.set(symbol, now);
            if (plan.maxPerMinute) budget.nextAt = now + Math.ceil(60_000 / plan.maxPerMinute);
          } catch { fail('WebSocket 快照请求失败，正在重连。'); return; }
        }
        if (remaining > 0) {
          const wait = plan.maxPerMinute ? Math.max(plan.sendIntervalMs ?? 100, budget.nextAt - now) : (plan.sendIntervalMs ?? 100);
          scheduleTask(next, wait);
        } else if (!plan.afterSnapshot) {
          scheduleTask(poll, Math.max(plan.sendIntervalMs ?? 100, (plan.intervalMs ?? 10_000) - (clock() - started)));
        }
      };
      if (messages.length) next();
    };
    try {
      const socket = new WebSocketImpl(spec.url, spec.headers ? { headers: spec.headers } : undefined);
      connection.socket = socket;
      try { socket.binaryType = 'arraybuffer'; } catch { /* a stand-in without it */ }
      connections.add(connection); publishVenues();
      scheduleTask(() => { if (socket.readyState !== 1) fail('WebSocket 连接超时，正在重连。'); }, CONNECT_TIMEOUT_MS);
      socket.addEventListener('open', () => {
        if (connection.closed || !running) return connection.dispose();
        publishVenues();
        (spec.subscribe ?? []).forEach((message, index) => scheduleTask(() => {
          try { send(connection, message); } catch { fail('WebSocket 订阅失败，正在重连。'); }
        }, index * (spec.sendIntervalMs ?? 100)));
        if (spec.poll?.afterSnapshot) awaitingSnapshotSince = clock();
        else if (spec.poll) scheduleTask(poll, ((spec.subscribe?.length ?? 0) + 1) * (spec.sendIntervalMs ?? 100));
        if (spec.snapshot) scheduleTask(() => { void requestSnapshot(); }, 500);
        if (spec.heartbeat) {
          const heartbeat = setInterval(() => { try { send(connection, spec.heartbeat); } catch { fail('WebSocket 心跳失败，正在重连。'); } }, spec.heartbeatMs ?? 20_000);
          heartbeat.unref?.(); connection.timers.add(heartbeat);
        }
        const watchdog = setInterval(() => {
          if (clock() - connection.lastMessageAt > quoteTimeoutMs) fail('WebSocket 未收到数据，正在重连。');
          else if (!isAux && clock() - connection.lastQuoteAt > quoteTimeoutMs) fail('WebSocket 只有心跳，未收到有效行情，正在重订阅。');
          else if (awaitingSnapshotSince !== null && (clock() < awaitingSnapshotSince || clock() - awaitingSnapshotSince > quoteTimeoutMs)) {
            fail('WebSocket 等待订阅全量快照超时，正在重连。');
          }
        }, watchdogIntervalMs);
        watchdog.unref?.(); connection.timers.add(watchdog);
      });
      socket.addEventListener('message', event => {
        if (connection.closed || !running) return;
        const now = clock(); messages++; connection.lastMessageAt = now;
        let payload: unknown;
        const rawData = event.data;
        if (typeof rawData === 'string') {
          if (rawData === 'pong' || rawData === 'ping') payload = rawData;
          else { try { payload = JSON.parse(rawData); } catch { payload = rawData; } }
        } else if (Buffer.isBuffer(rawData)) {
          const text = rawData.toString('utf8');
          if (text === 'pong' || text === 'ping') payload = text;
          else { try { payload = JSON.parse(text); } catch { payload = rawData; } }
        } else if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
          const buf = ArrayBuffer.isView(rawData)
            ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength)
            : Buffer.from(rawData);
          const text = buf.toString('utf8');
          if (text === 'pong' || text === 'ping') payload = text;
          else { try { payload = JSON.parse(text); } catch { payload = rawData; } }
        } else {
          payload = rawData;
        }
        try {
          // An auxiliary read's error (a 429) backs off only the shared-host poller, never the healthy book stream.
          const post = payload as { channel?: string; data?: { response?: { type?: string; payload?: unknown } } } | null;
          if (spec.poll && post?.channel === 'post' && post.data?.response?.type === 'error') {
            const budget = pollBudgets.get(pollHost)!;
            budget.failures++;
            budget.blockedUntil = now + Math.min(300_000, 60_000 * 2 ** Math.min(budget.failures - 1, 3));
            state.lastProtocolError = `${exchange} auxiliary snapshot: ${String(post.data.response.payload).slice(0, 230)}`;
            return;
          }
          if (spec.poll && post?.channel === 'post' && post.data?.response?.type === 'info') pollBudgets.get(pollHost)!.failures = 0;
          const reply = control(exchange, payload);
          if (reply != null) send(connection, reply);
          const accepted = acceptUpdates(parse(exchange, payload, spec.markets ?? [], now, context), now);
          if (accepted && awaitingSnapshotSince !== null && spec.poll?.afterSnapshot
            && (payload as { type?: string } | null)?.type === spec.poll.afterSnapshot) {
            awaitingSnapshotSince = null;
            scheduleTask(poll, spec.poll.intervalMs ?? 10_000);
          }
        } catch (error) {
          const detail = reason(error).slice(0, 300);
          if (!isAux) state.lastProtocolError = detail;
          fail('行情消息无效，正在重新订阅。', isAux && isAuxRateLimit(detail), detail);
        }
      });
      socket.addEventListener('error', (event?: unknown) => {
        const message = (event as { message?: unknown } | undefined)?.message;
        const raw = typeof message === 'string' ? message : '';
        const status = raw && /握手失败：HTTP ([1-5]\d{2})\b/.exec(raw)?.[1];
        fail(status ? `WebSocket 握手失败（HTTP ${status}），正在重连。` : 'WebSocket 暂不可用，正在重连。', isAux && isAuxRateLimit(raw), raw || undefined);
      });
      socket.addEventListener('close', (event?: unknown) => {
        const code = (event as { code?: unknown } | undefined)?.code;
        const closeReason = (event as { reason?: unknown } | undefined)?.reason;
        const raw = typeof closeReason === 'string' ? closeReason : '';
        const suffix = typeof code === 'number' && Number.isInteger(code) && code >= 1000 && code < 5000 ? `（关闭码 ${code}）` : '';
        fail(`WebSocket 已断开${suffix}，正在重连。`, isAux && isAuxRateLimit(raw, code), raw ? `${suffix ? `${suffix} ` : ''}${raw}` : undefined);
      });
    } catch { fail('无法建立 WebSocket，正在重试。'); }
  }

  async function refresh(exchange: string): Promise<void> {
    const state = venue(exchange);
    if (!running || state.discovering) return;
    state.discovering = true;
    const controller = new AbortController(), owner = states;
    const promise = (async () => {
      try {
        const discovered = await discover(exchange, { signal: controller.signal, ...(fetchImpl ? { fetchImpl } : {}) });
        if (!running || states !== owner) return;
        if (!discovered.length) throw new Error('No active markets');
        const specs = subscriptions(exchange, discovered);
        if (!specs.length) throw new Error('No subscriptions');
        if (state.discoveryFailing) { state.discoveryFailing = false; log(`合约价差：${state.name} 合约列表已恢复`); }
        if (state.error === DISCOVERY_ERROR) state.error = null;
        state.marketCount = discovered.length;
        // Funding intervals, multipliers and channel ids may change while symbols stay; lifecycle, fee and classification
        // fields reach readers without a new price and without resubscribing.
        const previous = state.markets;
        // 同一合约目录偶尔省略上市日。保留最近一次已确认值，避免缺字段掩盖下一次明确换代。
        const markets = discovered.map(market => {
          const old = previous?.get(market.symbol);
          return old && confirmedListing(old.listedAt, clock()) && !confirmedListing(market.listedAt, clock()) && perpetualPriceIdentity(old) === perpetualPriceIdentity(market)
            ? { ...market, listedAt: old.listedAt } : market;
        });
        const now = clock();
        const identities = new Map(markets.map(market => [market.symbol, market]));
        const contractChanged = (market: PerpetualMarket) => {
          const old = previous?.get(market.symbol);
          return listingChanged(confirmedListing(old?.listedAt, now), confirmedListing(market.listedAt, now))
            || CONTRACT_METADATA_FIELDS.some(field => old?.[field] !== market[field]);
        };
        const signature = catalogSignature(markets);
        const newGeneration = signature !== state.signature;
        state.markets = identities;
        state.catalogRev++;
        venuesDirty = true;
        const removed: string[] = [];
        for (const [key, quote] of quotes) {
          if (quote.exchange !== exchange) continue;
          const market = identities.get(quote.symbol);
          if (!market || (market.delistingAt != null && market.delistingAt <= now) || (newGeneration && (quote.base !== market.base || quote.quoteCurrency !== market.quoteCurrency
            || (quote.multiplier ?? 1) !== (market.multiplier ?? 1) || (market.contractUnit && market.contractUnit !== quote.contractUnit)
            || (market.comparable === false && quote.comparable !== false)
            || quote.historyIdentity !== perpetualPriceIdentity(market) || contractChanged(market)))) {
            evictQuote(key, exchange, quote.symbol);
            dirty.delete(key);
            removed.push(key);
            continue;
          }
          const current = withMarketMetadata(quote, market, now);
          if (current !== quote) changedQuote(key, current);
        }
        // Remote readers must retire the previous book and funding before seeing
        // the new directory, even when the next observation is still pending.
        if (removed.length) publishQuotes(removed, publish);
        publishMarkets(exchange, markets, publish);
        if (!newGeneration) { if (observationIntervalMs <= 0) observe(); return; }
        for (const [key, quote] of pendingQuotes) {
          if (quote.exchange !== exchange) continue;
          pendingQuotes.delete(key);
          pendingCatalogRevs.delete(key);
          const market = identities.get(quote.symbol);
          // A new Bybit subscription for the same contract retains the funding
          // observations accepted before this batch was published.
          if (exchange === 'bybit' && market && !contractChanged(market) && quote.historyIdentity === perpetualPriceIdentity(market)
            && (market.comparable !== false || quote.comparable === false)) {
            const published = quotes.get(key);
            const carried = carryBybitFunding(published, quote);
            if (carried && carried !== published) changedQuote(key, withMarketMetadata(carried, market, clock()));
          }
        }
        // Retire the previous generation's reconnect timers as well as its live connections.
        state.generation++;
        for (const connection of [...connections]) if (connection.exchange === exchange) connection.dispose();
        state.funding.clear();
        state.signature = signature;
        for (const spec of specs) {
          const current = { ...spec, generation: state.generation };
          later(() => connect(exchange, current), spec.startDelayMs ?? 0);
        }
      } catch (error) {
        if (running && states === owner) {
          // Logged once per run of failures (a venue blocked from this address fails every 30 s for good), apart from the
          // status error, which an older generation's quotes clear while the directory keeps failing.
          if (!state.discoveryFailing) log(`合约价差：${state.name} 合约列表获取失败（${reason(error)}），每 ${DISCOVERY_RETRY_MS / 1000} 秒重试，恢复前不再记录`);
          state.discoveryFailing = true; state.error = DISCOVERY_ERROR;
          // One pending retry per venue: the 5-minute refresh failing again must not start a second 30-second chain.
          if (!state.retryPending) { state.retryPending = true; later(() => { state.retryPending = false; void refresh(exchange); }, DISCOVERY_RETRY_MS); }
        }
      } finally { if (running && states === owner) { if (observationIntervalMs <= 0) observe(); else publishVenues(); } state.discovering = false; if (discoveries.get(exchange)?.controller === controller) discoveries.delete(exchange); }
    })();
    discoveries.set(exchange, { controller, promise });
    await promise;
  }

  function stop(): void {
    running = false; delay.disable(); health = undefined; venuesDirty = true; lastSweepAt = 0;
    cancelFlush();
    clearInterval(observationTimer); clearInterval(refreshTimer);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const item of discoveries.values()) item.controller.abort();
    discoveries.clear();
    for (const connection of [...connections]) connection.dispose();
    quotes.clear(); committedFunding.clear(); markOwners.clear(); pendingMarkOwners.clear(); pendingQuotes.clear(); pendingCatalogRevs.clear(); dirty.clear(); sides.clear(); auxTop.clear(); auxHostBackoff.clear(); pollBudgets.clear();
    states = fresh();
  }
  return {
    online(exchange: string): boolean {
      for (const item of connections) if (item.exchange === exchange && !item.auxiliary && item.socket?.readyState === 1) return true;
      return false;
    },
    isBookLive(key: string): boolean {
      const quote = quotes.get(key);
      const owner = sides.get(key);
      const bid = owner?.bid, ask = owner?.ask;
      return Boolean(
        quote && bid && ask
        && !bid.connection.closed && bid.connection.socket?.readyState === 1
        && !ask.connection.closed && ask.connection.socket?.readyState === 1
        && bid.at === quote.bidAt && ask.at === quote.askAt
        && bid.source !== null && ask.source !== null,
      );
    },
    isFundingLive(key: string): boolean {
      const saved = committedFunding.get(key);
      if (!saved) return false;
      for (const item of connections) if (item.id === saved.connectionId && !item.closed && item.socket?.readyState === 1) return true;
      return false;
    },
    isMarkLive(key: string): boolean {
      const connId = markOwners.get(key);
      if (connId === undefined) return false;
      for (const item of connections) if (item.id === connId && !item.closed && item.socket?.readyState === 1) return true;
      return false;
    },
    quote: (exchange: string, symbol: string) => quotes.get(`${exchange}:${symbol}`),
    market: (exchange: string, symbol: string) => states.get(exchange)?.markets?.get(symbol),
    /** Committed public funding quotes from online venues, stripping funding/mark from disconnected shards. */
    liveFundingQuotes(): PerpetualQuote[] {
      const online = new Set<string>(), active = new Set<number>();
      for (const item of connections) {
        if (!item.closed && item.socket?.readyState === 1) {
          if (!item.auxiliary) online.add(item.exchange);
          active.add(item.id);
        }
      }
      const out: PerpetualQuote[] = [];
      for (const [key, quote] of quotes) {
        if (!online.has(quote.exchange)) continue;
        const obs = committedFunding.get(key);
        const fundingLive = !!obs && active.has(obs.connectionId) && quote.fundingRate === obs.rate;
        const markConn = markOwners.get(key);
        const markLive = markConn !== undefined && active.has(markConn);
        if (fundingLive && (markLive || quote.mark === null)) {
          out.push(quote);
        } else {
          out.push({
            ...quote,
            ...(fundingLive ? {} : { fundingRate: null, nextFundingAt: null, fundingAt: undefined }),
            ...(markLive ? {} : { mark: null, markAt: undefined }),
          });
        }
      }
      return out;
    },
    fundingView() {
      const online = new Set<string>(), active = new Set<number>();
      for (const item of connections) {
        if (item.socket?.readyState === 1) {
          if (!item.auxiliary) online.add(item.exchange);
          active.add(item.id);
        }
      }
      return Array.from(states.values(), state => ({
        id: state.id, name: state.name, online: online.has(state.id), failed: state.error !== null,
        contracts: Array.from(state.markets?.values() ?? [], market => {
          const key = `${state.id}:${market.symbol}`;
          const saved = state.funding.get(market.symbol);
          const observation = saved && { sourceAt: saved.sourceAt, receivedAt: saved.receivedAt, transport: saved.transport,
            connected: active.has(saved.connectionId) };
          return { market, quote: pendingQuotes.get(key) ?? quotes.get(key), observation: observation ?? null };
        }),
      }));
    },
    /** The last subscription leaving stops the venue sockets. A replacement service can reconnect to the same owner. */
    subscribe(emit: (event: FeedEvent) => void): () => void {
      listeners.add(emit);
      emit({ type: 'reset' });
      for (const state of states.values()) if (state.markets) publishMarkets(state.id, [...state.markets.values()], emit);
      publishQuotes(quotes.keys(), emit);
      publishVenues(emit, true);
      if (!running) {
        running = true; cpu = process.cpuUsage(); sampledAt = performance.now(); messages = 0; delay.reset(); delay.enable();
        if (observationIntervalMs > 0) { observationTimer = setInterval(observe, observationIntervalMs); observationTimer.unref?.(); }
        for (const id of states.keys()) void refresh(id);
        refreshTimer = setInterval(() => {
          if (states.size > 1 && discoveryIntervalMs >= 60_000) {
            let idx = 0;
            for (const id of states.keys()) {
              const offset = idx++ * DISCOVERY_STAGGER_MS;
              if (offset === 0) void refresh(id);
              else later(() => { void refresh(id); }, offset);
            }
          } else {
            for (const id of states.keys()) void refresh(id);
          }
        }, discoveryIntervalMs);
        refreshTimer.unref?.();
      }
      return () => { if (listeners.delete(emit) && !listeners.size) stop(); };
    },
    close(): void { listeners.clear(); stop(); },
  };
}
