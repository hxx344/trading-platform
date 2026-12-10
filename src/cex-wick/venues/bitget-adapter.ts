// Bitget CatchVenueAdapter assembling Bitget REST, public feed, and private order stream.
import type { BitgetKey } from '../../live/bitget-account.ts';
import type { BitgetMarket } from '../../live/bitget-market.ts';
import type { BitgetCredentials } from '../../live/bitget-signing.ts';
import type { FetchLike } from '../../live/http.ts';
import { BitgetPublicFeed } from './bitget-feed.ts';
import { BitgetPrivateStream } from './bitget-private.ts';
import { createBitgetWickRest } from './bitget-rest.ts';
import {
  BITGET_ORDER_PREFIX,
  type CatchVenueAdapter,
  type CatchVenueFeed,
  type CatchVenuePrivateStream,
  type VenueBookTick,
  type VenueOrderReport,
  type VenueTrade,
  type WebSocketFactory,
} from './types.ts';

export interface BitgetVenueAdapterOptions {
  accountId: string;
  credentials: () => BitgetKey | BitgetCredentials | null;
  market?: BitgetMarket;
  fetchImpl?: FetchLike;
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monotonic?: () => number;
  host?: string;
  publicWsUrl?: string;
  privateWsUrl?: string;
  timeoutMs?: number;
}

export function createBitgetVenueAdapter(options: BitgetVenueAdapterOptions): CatchVenueAdapter & {
  pushOrderReport: (report: VenueOrderReport) => void;
} {
  const rest = createBitgetWickRest({
    credentials: options.credentials,
    accountId: options.accountId,
    market: options.market,
    fetchImpl: options.fetchImpl,
    host: options.host,
    now: options.now,
    monotonic: options.monotonic,
    timeoutMs: options.timeoutMs,
  });

  const prefixedListeners = new Map<string, Set<(report: VenueOrderReport) => void>>();

  function dispatchOrderReport(report: VenueOrderReport): void {
    for (const [prefix, listeners] of prefixedListeners) {
      if (!report.clientOrderId.startsWith(prefix)) continue;
      for (const listener of listeners) {
        try { listener(report); } catch { /* isolate stream listener */ }
      }
    }
  }

  return {
    venue: 'bitget',
    accountId: options.accountId,
    orderPrefix: BITGET_ORDER_PREFIX,
    maxBatchOrders: 20,
    // Bitget /api/v2/mix/order/modify-order 实盘改单可能更换 orderId 且复用 clientOid 可能触发 45034 拒单（待实测 docs/cex-wick.md §5.3），
    // 在确认前安全回退撤后重挂，避免 assertWickReport 误判订单身份不符停机。
    supportsInPlaceModify: false,

    allLimitRules: opts => rest.allLimitRules(opts),
    limitRule: (symbol, opts) => rest.limitRule(symbol, opts),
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
      return new BitgetPublicFeed({
        wsFactory: options.wsFactory,
        now: options.now,
        monoNow: options.monotonic,
        wsUrl: options.publicWsUrl,
        onBookTick: feedOpts.onBookTick,
        onTrade: feedOpts.onTrade,
        log: feedOpts.log,
      });
    },

    createPrivateStream(streamOpts): CatchVenuePrivateStream {
      return new BitgetPrivateStream({
        credentials: options.credentials,
        orderPrefix: BITGET_ORDER_PREFIX,
        onOrderReport: dispatchOrderReport,
        onState: streamOpts.onState,
        wsFactory: options.wsFactory,
        now: options.now,
        monoNow: options.monotonic,
        wsUrl: options.privateWsUrl,
        log: streamOpts.log,
      });
    },

    pushOrderReport: dispatchOrderReport,
  };
}
