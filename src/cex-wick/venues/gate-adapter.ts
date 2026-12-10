// Gate CatchVenueAdapter assembling Gate REST, public feed, and private order stream.
import type { FetchLike } from '../../live/http.ts';
import { GatePublicFeed } from './gate-feed.ts';
import { GatePrivateStream } from './gate-private.ts';
import { createGateRest, type GateCredentials } from './gate-rest.ts';
import {
  GATE_ORDER_PREFIX,
  type CatchVenueAdapter,
  type CatchVenueFeed,
  type CatchVenuePrivateStream,
  type VenueBookTick,
  type VenueOrderReport,
  type VenueTrade,
  type WebSocketFactory,
} from './types.ts';

export interface GateVenueAdapterOptions {
  accountId: string;
  credentials: () => GateCredentials | null;
  fetchImpl?: FetchLike;
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  host?: string;
  wsUrl?: string;
  timeoutMs?: number;
}

export function createGateVenueAdapter(options: GateVenueAdapterOptions): CatchVenueAdapter & {
  pushOrderReport: (report: VenueOrderReport) => void;
  setMultipliers: (map: ReadonlyMap<string, string>) => void;
} {
  const rest = createGateRest({
    credentials: options.credentials,
    fetchImpl: options.fetchImpl,
    host: options.host,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });

  const prefixedListeners = new Map<string, Set<(report: VenueOrderReport) => void>>();
  const activeFeeds = new Set<GatePublicFeed>();

  function syncFeedMultipliers(): void {
    const map = rest.getMultipliers();
    if (map.size === 0) return;
    for (const feed of activeFeeds) feed.setMultipliers(map);
  }

  function dispatchOrderReport(report: VenueOrderReport): void {
    for (const [prefix, listeners] of prefixedListeners) {
      if (!report.clientOrderId.startsWith(prefix)) continue;
      for (const listener of listeners) {
        try { listener(report); } catch { /* isolate stream listener */ }
      }
    }
  }

  return {
    venue: 'gate',
    accountId: options.accountId,
    orderPrefix: GATE_ORDER_PREFIX,
    maxBatchOrders: 10,
    supportsInPlaceModify: true,

    async allLimitRules(opts) {
      const rules = await rest.allLimitRules(opts);
      syncFeedMultipliers();
      return rules;
    },

    async limitRule(symbol, opts) {
      const rule = await rest.limitRule(symbol, opts);
      syncFeedMultipliers();
      return rule;
    },

    tickers24h: opts => rest.tickers24h(opts),
    premiumIndex: opts => rest.premiumIndex(opts),
    depth: (symbol, limit, opts) => rest.depth(symbol, limit, opts),
    getPositionMode: opts => rest.getPositionMode(opts),
    accountBalance: opts => rest.accountBalance(opts),
    positions: opts => rest.positions(opts),
    setLeverage: (symbol, leverage, opts) => rest.setLeverage(symbol, leverage, opts),
    placeLimit: (req, opts) => rest.placeLimit(req, opts),
    placeMarket: (req, opts) => rest.placeMarket(req, opts),
    cancelOrder: (symbol, clientOrderId, opts) => rest.cancelOrder(symbol, clientOrderId, opts),
    modifyLimit: (req, opts) => rest.modifyLimit(req, opts),
    placeBatchLimit: (reqs, opts) => rest.placeBatchLimit(reqs, opts),
    cancelAllOpenOrders: (symbol, opts) => rest.cancelAllOpenOrders(symbol, opts),
    queryOrder: (symbol, clientOrderId, opts) => rest.queryOrder(symbol, clientOrderId, opts),
    allOpenOrdersDetailed: opts => rest.allOpenOrdersDetailed(opts),

    subscribePrefixedOrders(prefix: string, listener: (report: VenueOrderReport) => void): () => void {
      let set = prefixedListeners.get(prefix);
      if (!set) {
        set = new Set();
        prefixedListeners.set(prefix, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) prefixedListeners.delete(prefix);
      };
    },

    createPublicFeed(feedOpts: {
      onBookTick?: (tick: VenueBookTick) => void;
      onTrade?: (trade: VenueTrade) => void;
      log?: (line: string) => void;
    }): CatchVenueFeed {
      const feed = new GatePublicFeed({
        wsFactory: options.wsFactory,
        now: options.now,
        monoNow: options.monoNow,
        wsUrl: options.wsUrl,
        getMultiplier: s => rest.getMultiplier(s),
        onBookTick: feedOpts.onBookTick,
        onTrade: feedOpts.onTrade,
        log: feedOpts.log,
      });
      feed.setMultipliers(rest.getMultipliers());
      activeFeeds.add(feed);
      const origStop = feed.stop.bind(feed);
      feed.stop = () => {
        activeFeeds.delete(feed);
        origStop();
      };
      return feed;
    },

    createPrivateStream(streamOpts): CatchVenuePrivateStream {
      return new GatePrivateStream({
        credentials: options.credentials,
        getMultiplier: s => rest.getMultiplier(s),
        orderPrefix: GATE_ORDER_PREFIX,
        onOrderReport: dispatchOrderReport,
        onState: streamOpts.onState,
        wsFactory: options.wsFactory,
        now: options.now,
        monoNow: options.monoNow,
        wsUrl: options.wsUrl,
        log: streamOpts.log,
      });
    },

    pushOrderReport: dispatchOrderReport,

    setMultipliers(map: ReadonlyMap<string, string>) {
      for (const feed of activeFeeds) feed.setMultipliers(map);
    },
  };
}
