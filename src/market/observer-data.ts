import { createNewsFeed, type NewsFeed, type NewsOptions } from '../news/feed.ts';
import { openStatsCooldown } from '../var-screener/cooldown.ts';
import { createVarScreenerFeed, type VarListingDetail, type VarScreenerFeed, type VarScreenerOptions } from '../var-screener/feed.ts';
import { filterVarScreenerView } from '../var-screener/view.ts';
import { bindObserverCapabilities, observerDescriptors } from './observer-capabilities.ts';
import {
  OBSERVER_PROTOCOL,
  VAR_DIRECTORY_BATCH,
  validFundingHours,
  validFundingSymbol,
  validFundingVenue,
  validFundingWindow,
  validWatchSymbols,
  type ObserverGroup,
  type VarDirectoryBatch,
} from './observer-protocol.ts';
import type { FundingHistoryHours, FundingHistoryWindow } from '../var-screener/model.ts';
import { MarketError, type MarketOperations } from './protocol.ts';

type RecordValue = Record<string, unknown>;
type Emit = (value: unknown) => void;

interface Collector<Feed> {
  feed: Feed;
  close(): void;
  retryAt?(): number;
}

interface ReadOperation<Feed> {
  keys: readonly string[];
  read(feed: Feed, args: RecordValue): unknown;
}

function badInput(): never {
  throw new MarketError('公开采集请求格式无效', 400);
}

function fields(value: unknown, keys: readonly string[]): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) badInput();
  return value as RecordValue;
}

function ownerId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) badInput();
  return value;
}

/** The executor declares one owner over a live IPC stream. Health checks and calls cannot acquire a feed. */
function observerOperations<Feed>(
  group: ObserverGroup,
  claimKeys: readonly string[],
  start: (args: RecordValue, emit: Emit) => Collector<Feed>,
  reads: Readonly<Record<string, ReadOperation<Feed>>>,
): MarketOperations {
  let active: { owner: string; collector: Collector<Feed>; end(): void } | undefined;
  let closed = false;

  return {
    async call(op, input, signal) {
      signal.throwIfAborted();
      if (op === group + '.capability') {
        if (input !== null) badInput();
        return { protocol: OBSERVER_PROTOCOL, ...(group === 'varScreener' ? { active: !!active } : {}) };
      }
      const suffix = op.slice(group.length + 1);
      const releasing = suffix === 'release';
      const read = Object.hasOwn(reads, suffix) ? reads[suffix] : undefined;
      if (!read && !releasing) throw new MarketError('未知公开采集操作', 404);
      const args = fields(input, ['owner', ...(read?.keys ?? [])]);
      const id = ownerId(args.owner);
      if (!active || active.owner !== id) throw new MarketError('公开采集未就绪');
      if (releasing) {
        const { collector, end } = active;
        end();
        return collector.retryAt ? { retryAt: collector.retryAt() } : null;
      }
      return read!.read(active.collector.feed, args);
    },

    stream(op, input, emit, signal) {
      if (op !== group + '.owner') throw new MarketError('未知公开采集订阅', 404);
      const args = fields(input, ['owner', ...claimKeys]);
      const owner = ownerId(args.owner);
      signal.throwIfAborted();
      if (active || closed) throw new MarketError('公开采集已有持有者', 409);
      const collector = start(args, emit);
      function end() {
        if (active?.collector !== collector) return;
        active = undefined;
        signal.removeEventListener('abort', end);
        collector.close();
      }
      active = { owner, collector, end };
      signal.addEventListener('abort', end, { once: true });
      if (signal.aborted) end();
      else emit({ type: 'ready', protocol: OBSERVER_PROTOCOL, ...(collector.retryAt ? { retryAt: collector.retryAt() } : {}) });
    },

    close() {
      closed = true;
      active?.end();
    },
  };
}

export function createNewsOperations(options?: NewsOptions): MarketOperations {
  const { open, flash, moves } = bindObserverCapabilities('market', observerDescriptors.newsMarket, {
    open() {
      const feed = createNewsFeed(options);
      return { feed, close: feed.close };
    },
    flash: (feed: NewsFeed) => feed.flash(),
    moves: (feed: NewsFeed) => feed.moves(),
  });
  return observerOperations('news', [], open, { flash: { keys: [], read: flash }, moves: { keys: [], read: moves } });
}

const DIRECTORY_INTERVAL_MS = 1_000;

function sameActivity(previous: VarListingDetail | undefined, current: VarListingDetail): boolean {
  if (!previous || previous.marketStatus !== current.marketStatus || previous.confirmedRwaKind !== current.confirmedRwaKind) return false;
  const a = previous.livePrice, b = current.livePrice;
  return a.state === b.state && a.markPrice === b.markPrice && a.indexPrice === b.indexPrice
    && a.at === b.at && a.receivedAt === b.receivedAt && a.driftBps === b.driftBps;
}

function publishDirectory(read: VarScreenerFeed['directory'], emit: Emit): () => void {
  let previousSnapshot: ReturnType<VarScreenerFeed['directory']> | undefined;
  let previousBases: readonly string[] | undefined;
  const previousRows = new Map<string, VarListingDetail>();
  const timer = setInterval(() => {
    const snapshot = read();
    if (!snapshot || snapshot === previousSnapshot) return;
    previousSnapshot = snapshot;
    const { bases, fetchedAt } = snapshot;
    const full = bases !== previousBases;
    if (full) previousRows.clear();
    const rows = snapshot.rows.filter(row => !sameActivity(previousRows.get(row.listing.symbol), row));
    if (!full && rows.length === 0) return;
    for (let index = 0; index < Math.max(1, rows.length); index += VAR_DIRECTORY_BATCH) {
      const first = index === 0;
      const batch: VarDirectoryBatch = {
        type: 'directory', fetchedAt, first, last: index + VAR_DIRECTORY_BATCH >= rows.length,
        ...(first && full ? { bases } : {}), rows: rows.slice(index, index + VAR_DIRECTORY_BATCH),
      };
      emit(batch);
    }
    previousBases = bases;
    for (const row of rows) previousRows.set(row.listing.symbol, row);
  }, DIRECTORY_INTERVAL_MS).unref();
  return () => {
    clearInterval(timer);
    previousRows.clear();
    previousSnapshot = undefined;
    previousBases = undefined;
  };
}

export function createVarScreenerOperations(dir?: string, options: VarScreenerOptions = {}): MarketOperations {
  const { open, view, watch, directory, fundingStats, fundingHistory } = bindObserverCapabilities('market', observerDescriptors.varMarket, {
    open(retryAt: number, emit: Emit) {
      const stored = openStatsCooldown(dir, options.now ?? Date.now, options.log);
      stored.save(retryAt);
      const feed = createVarScreenerFeed({ dir, ...options }, {
        until: stored.until,
        save(deadline) {
          stored.save(deadline);
          emit({ type: 'retry', retryAt: stored.until });
        },
      });
      return { feed, retryAt: () => stored.until };
    },
    view: (feed: VarScreenerFeed, query: { touch: boolean; compact: boolean; onlyOpen: boolean }) =>
      filterVarScreenerView(feed.view({ touch: query.touch }), query),
    watch: (feed: VarScreenerFeed, symbols: string[]) => feed.setWatch(symbols),
    directory: (feed: VarScreenerFeed) => feed.directory(),
    fundingStats: (feed: VarScreenerFeed, query: { window: FundingHistoryWindow; venue?: string; sufficientOnly?: boolean }) =>
      feed.fundingStats(query.window, { venue: query.venue, sufficientOnly: query.sufficientOnly }),
    fundingHistory: (feed: VarScreenerFeed, query: { symbol: string; venue: string; hours: FundingHistoryHours }) =>
      feed.fundingHistory(query.symbol, query.venue, query.hours),
  });
  return observerOperations('varScreener', ['retryAt'], ({ retryAt }, emit) => {
    if (typeof retryAt !== 'number' || !Number.isSafeInteger(retryAt) || retryAt < 0) badInput();
    const collector = open(retryAt, emit);
    const stopDirectory = publishDirectory(() => directory(collector.feed), emit);
    return { ...collector, close: () => { stopDirectory(); collector.feed.close(); } };
  }, {
    view: {
      keys: ['touch', 'compact', 'onlyOpen'],
      read(feed, { touch, compact, onlyOpen }) {
        if (typeof touch !== 'boolean' || typeof compact !== 'boolean' || typeof onlyOpen !== 'boolean') badInput();
        return view(feed, { touch, compact, onlyOpen });
      },
    },
    watch: {
      keys: ['symbols'],
      read(feed, { symbols }) {
        if (!validWatchSymbols(symbols)) badInput();
        return watch(feed, symbols);
      },
    },
    fundingStats: {
      keys: ['window', 'venue', 'sufficientOnly'],
      read(feed, { window, venue, sufficientOnly }) {
        if (!validFundingWindow(window)) badInput();
        if (venue !== undefined && !validFundingVenue(venue)) badInput();
        if (sufficientOnly !== undefined && typeof sufficientOnly !== 'boolean') badInput();
        return fundingStats(feed, { window, venue, sufficientOnly });
      },
    },
    history: {
      keys: ['symbol', 'venue', 'hours'],
      read(feed, { symbol, venue, hours }) {
        if (!validFundingSymbol(symbol) || !validFundingVenue(venue) || !validFundingHours(hours)) badInput();
        return fundingHistory(feed, { symbol, venue, hours });
      },
    },
  });
}
