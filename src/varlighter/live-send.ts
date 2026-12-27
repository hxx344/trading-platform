import type { PendingOrder } from './live.ts';
import { accountHashOf, effectiveEntropyKey, type LiveKeys } from './livekeys.ts';
import { hyperliquidDexOf, isHyperliquidVenue, type HyperliquidVenue, type LegInfo, type LiveVenue } from './model.ts';
import type { BatchVenueOrder, OrderOutcome, UnconfirmedOrder, VenueTrader } from './orders.ts';
import { pendingVenueOrder, validateOrderOutcome } from './live-recovery.ts';

interface CommittedOrder { venue: LiveVenue; pend: PendingOrder; info: LegInfo }

type OrderDispatch =
  | { mode: 'batch'; response: Promise<OrderOutcome[]> }
  | { mode: 'individual'; responses: Promise<OrderOutcome>[] };

function normalizedHlSignerKey(venue: LiveVenue, keys: LiveKeys): string | null {
  if (!isHyperliquidVenue(venue)) return null;
  const key = effectiveEntropyKey(venue, keys);
  if (!key) return null;
  return `${key.privateKey.toLowerCase()}|${key.address.toLowerCase()}|${(key.master ?? '').toLowerCase()}`;
}

/** Starts venue calls for orders already recorded in SQLite. The state machine owns the slots and their settlement. */
export function startCommittedOrders<T extends CommittedOrder>(
  orders: readonly T[],
  options: {
    keys: LiveKeys;
    traderFor: (venue: LiveVenue) => VenueTrader;
    signalFor: () => AbortSignal;
    batchGuard: () => () => void;
    beforeSend: (entry: T) => void;
    onUnconfirmed?: (entry: T, outcome: UnconfirmedOrder) => void;
    /** 传输层实际发出后立即同步调用（WS `socket.send` 返回后或 HTTP `fetchImpl` 发起后、等待回包前）；batch 及 individual 全部腿均发出后仅触发 1 次（若任一腿未发出则交由调用方 `finally` 兜底）。 */
    onDispatched?: () => void;
  },
): OrderDispatch {
  const signerKeys = orders.map(entry => normalizedHlSignerKey(entry.venue, options.keys));
  const canBatch = orders.length > 1
    && orders.every((entry, index) => signerKeys[index] !== null && entry.pend.accountHash === accountHashOf(entry.venue, options.keys))
    && new Set(signerKeys).size === 1;
  const trader = canBatch ? options.traderFor(orders[0]!.venue) : undefined;
  if (trader?.placeBatch) {
    const batch: BatchVenueOrder[] = orders.map(entry => ({
      ...pendingVenueOrder(entry.pend, entry.info),
      dex: hyperliquidDexOf(entry.venue as HyperliquidVenue),
    }));
    return { mode: 'batch', response: trader.placeBatch(batch, options.signalFor, options.batchGuard(), options.onDispatched) };
  }
  const dispatched = options.onDispatched ? new Set<number>() : null;
  let fired = false;
  const responses = orders.map(async (entry, index) => {
    const trader = options.traderFor(entry.venue);
    const onLegDispatched = dispatched && options.onDispatched
      ? () => {
          dispatched.add(index);
          if (!fired && dispatched.size === orders.length) {
            fired = true;
            options.onDispatched!();
          }
        }
      : undefined;
    const outcome = await trader.place({
      ...pendingVenueOrder(entry.pend, entry.info),
      beforeSend: () => options.beforeSend(entry),
      ...(entry.venue === 'lighter' || entry.venue === 'rh'
        ? { onUnconfirmed: (outcome: UnconfirmedOrder) => options.onUnconfirmed?.(entry, outcome) } : {}),
      ...(onLegDispatched ? { onDispatched: onLegDispatched } : {}),
    }, options.signalFor);
    if (entry.pend.accountIndex === undefined) {
      const bound = (trader as { boundAccountOf?: (clientId: number) => number | null }).boundAccountOf?.(entry.pend.clientId);
      if (typeof bound === 'number' && Number.isSafeInteger(bound)) {
        entry.pend.accountIndex = bound;
      }
    }
    return validateOrderOutcome(outcome, entry.pend, entry.info);
  });
  return { mode: 'individual', responses };
}
