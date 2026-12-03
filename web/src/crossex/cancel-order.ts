import type { CancelTarget, PendingRequest } from './live-requests.ts';
import type { LiveOrder, LiveView } from './live-types.ts';
import { exact } from './live-display.ts';
import { verifiedAccountSnapshot } from './freshness.ts';

// The runtime's current view lists this reason separately from account read and writer errors.
export const UNSETTLED_ORDER_REASON = '存在未知或待确认订单，只能继续查询';
const ACTIVE = ['NEW', 'OPEN', 'PARTIALLY_FILLED'];

export type CancelSelection = { target: CancelTarget; connectionVersion: string | number; order: LiveOrder };

export function cancelAccountReady(live: LiveView | undefined, now: number): boolean {
  if (!verifiedAccountSnapshot(live, now) || !['unknown', 'verified', 'allowed'].includes(live.connection.permissions.trade)) return false;
  return live.tradingAllowed && !live.partial || live.partial && live.status === 'partial' &&
    live.reasons.length === 1 && live.reasons[0] === UNSETTLED_ORDER_REASON;
}

function orderTarget(live: LiveView, order: LiveOrder): CancelTarget | null {
  const { accountId } = live.connection;
  const venue = order.symbol.split('_')[0]?.toLowerCase();
  const exchange = order.exchange?.toLowerCase() || venue;
  return accountId && order.orderId && exchange && venue === exchange ? { accountId, exchange, orderId: order.orderId } : null;
}

function sameTarget(left: CancelTarget, right: CancelTarget) {
  return left.accountId === right.accountId && left.exchange === right.exchange && left.orderId === right.orderId;
}

export function cancellationBlocked(requests: PendingRequest[], live: LiveView, target: CancelTarget): boolean {
  return requests.some(pending => {
    if (pending.kind !== 'cancel') return false;
    if (pending.target) return sameTarget(pending.target, target);
    // Old records only store the route ID. Require a unique current match before treating another order as independent.
    const matches = pending.orderId ? live.orders.filter(order => order.id === pending.orderId || order.orderId === pending.orderId) : [];
    const oldTarget = matches.length === 1 ? orderTarget(live, matches[0]!) : null;
    return !oldTarget || sameTarget(oldTarget, target);
  });
}

export function selectCancelOrder(live: LiveView, order: LiveOrder): CancelSelection | null {
  const target = orderTarget(live, order);
  if (!target || !order.canCancel || !ACTIVE.includes(order.status.toUpperCase())) return null;
  return { target, connectionVersion: live.connection.version, order };
}

/** Compare the explicit selection with the current account and send only the currently verified route ID. */
export function currentCancelOrder(live: LiveView, selected: CancelSelection): LiveOrder | null {
  if (live.connection.accountId !== selected.target.accountId || live.connection.version !== selected.connectionVersion) return null;
  const matches = live.orders.filter(order => {
    const target = orderTarget(live, order);
    return target && sameTarget(target, selected.target);
  });
  const [order] = matches;
  const quantity = exact(selected.order.quantity);
  if (matches.length !== 1 || !order?.id || !order.canCancel || !ACTIVE.includes(order.status.toUpperCase()) ||
      order.symbol !== selected.order.symbol || order.side !== selected.order.side || order.reduceOnly !== selected.order.reduceOnly ||
      quantity === '—' || exact(order.quantity) !== quantity ||
      live.orders.some(other => other !== order && [other.id, other.text, other.orderId].includes(order.id))) return null;
  return order;
}
