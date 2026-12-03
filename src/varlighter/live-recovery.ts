import type { PendingOrder } from './live.ts';
import { isHyperliquidVenue, type LegInfo, type LiveVenue } from './model.ts';
import { ORDER_EXPIRY_MS, type OrderOutcome, type ResolveOutcome, type VenueOrder } from './orders.ts';

export const stepOf = (leg: LegInfo): number => 10 ** -(leg.market.sizeDecimals ?? 0);

export function pendingVenueOrder(pending: PendingOrder, info: LegInfo): VenueOrder {
  return {
    market: info.market, side: pending.side, qty: pending.qty, limit: pending.limit,
    reduceOnly: pending.reduceOnly, clientId: pending.clientId, verifyIdentity: true,
  };
}

/** 成交量超出委托量时，按结果未知处理并继续核对账户。 */
export function validateOrderOutcome<T extends ResolveOutcome>(outcome: T, pending: PendingOrder, info: LegInfo): T | { kind: 'unknown'; reason: string } {
  if (outcome.kind === 'done' && !(outcome.filledQty >= 0 && outcome.filledQty <= pending.qty + stepOf(info) / 2)) {
    return { kind: 'unknown', reason: '回报的成交量超过委托量' };
  }
  return outcome;
}

/** 账户快照返回后，调用方用最新的账本净仓计算 positionDelta。 */
export function recoverFromAccount(
  pending: PendingOrder, info: LegInfo, venue: LiveVenue, positionDelta: number,
  queried: Exclude<ResolveOutcome, { kind: 'done' }>, now: () => number,
): OrderOutcome {
  const delta = positionDelta * (pending.side === 'buy' ? 1 : -1), tolerance = stepOf(info) / 2;
  if (delta > tolerance && delta <= pending.qty + tolerance) {
    return { kind: 'done', filledQty: Math.min(pending.qty, delta), avgPrice: null, note: '按账户持仓核对', confirmAt: now() };
  }
  if (Math.abs(delta) <= tolerance) {
    // Hyperliquid 场所还须通过订单查询证明查无，账户没变不足以确认零成交。
    if (now() - pending.sentAt >= ORDER_EXPIRY_MS[venue] && (!isHyperliquidVenue(venue) || queried.kind === 'absent')) {
      return { kind: 'done', filledQty: 0, avgPrice: null, note: '订单已过期，账户持仓没有变化', confirmAt: now() };
    }
    return { kind: 'unknown', reason: `账户持仓暂时没有变化，等订单过期后再确认（${queried.reason}）` };
  }
  return { kind: 'unknown', reason: '账户持仓与记录对不上' };
}
