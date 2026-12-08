import type { PendingOrder } from './live.ts';
import { accountHashOf, keyVenueOf, type LiveKeys } from './livekeys.ts';
import { hyperliquidDexOf, isHyperliquidVenue, type HyperliquidVenue, type LegInfo, type LiveVenue } from './model.ts';
import type { BatchVenueOrder, OrderOutcome, VenueTrader } from './orders.ts';
import { pendingVenueOrder, validateOrderOutcome } from './live-recovery.ts';

interface CommittedOrder { venue: LiveVenue; pend: PendingOrder; info: LegInfo }

type OrderDispatch =
  | { mode: 'batch'; response: Promise<OrderOutcome[]> }
  | { mode: 'individual'; responses: Promise<OrderOutcome>[] };

/** Starts venue calls for orders already recorded in SQLite. The state machine owns the slots and their settlement. */
export function startCommittedOrders<T extends CommittedOrder>(
  orders: readonly T[],
  options: {
    keys: LiveKeys;
    traderFor: (venue: LiveVenue) => VenueTrader;
    signalFor: () => AbortSignal;
    batchGuard: () => () => void;
    beforeSend: (entry: T) => void;
  },
): OrderDispatch {
  const canBatch = orders.length > 1
    && orders.every(entry => isHyperliquidVenue(entry.venue) && entry.pend.accountHash === accountHashOf(entry.venue, options.keys))
    && new Set(orders.map(entry => keyVenueOf(entry.venue, options.keys))).size === 1
    && new Set(orders.map(entry => (entry.venue === 'xyz' ? (options.keys.xyz ?? options.keys.entropy) : options.keys.entropy)?.address.toLowerCase())).size === 1;
  const trader = canBatch ? options.traderFor(orders[0]!.venue) : undefined;
  if (trader?.placeBatch) {
    const batch: BatchVenueOrder[] = orders.map(entry => ({
      ...pendingVenueOrder(entry.pend, entry.info),
      dex: hyperliquidDexOf(entry.venue as HyperliquidVenue),
    }));
    return { mode: 'batch', response: trader.placeBatch(batch, options.signalFor, options.batchGuard()) };
  }
  const responses = orders.map(async entry => {
    const outcome = await options.traderFor(entry.venue).place({
      ...pendingVenueOrder(entry.pend, entry.info),
      beforeSend: () => options.beforeSend(entry),
    }, options.signalFor);
    return validateOrderOutcome(outcome, entry.pend, entry.info);
  });
  return { mode: 'individual', responses };
}
