import type { PendingOrder } from './live.ts';
import { isHyperliquidVenue, type LegInfo, type LiveVenue } from './model.ts';
import { ORDER_EXPIRY_MS, type OrderOutcome, type ResolveOutcome, type VenueOrder } from './orders.ts';

export const stepOf = (leg: LegInfo): number => 10 ** -(leg.market.sizeDecimals ?? 0);

export const freshAccountAt = (at: number, time: number, maxAgeMs: number): boolean =>
  Number.isFinite(at) && at <= time && time - at <= maxAgeMs;

export type PositionMismatch = { key: string; at: number; text: string };

/** 每轮完整对账替换异常集合。只有同账户同合约再次读到更新的异常快照才确认。 */
export class PositionMismatchTracker {
  private previous = new Map<string, number>();

  reset(): void { this.previous.clear(); }

  confirm(problems: readonly PositionMismatch[]): string[] {
    const next = new Map<string, number>(), confirmed: string[] = [];
    for (const { key, at, text } of problems) {
      const prior = this.previous.get(key);
      if (prior !== undefined && at > prior) confirmed.push(text);
      next.set(key, Math.max(at, prior ?? -Infinity));
    }
    this.previous = next;
    return confirmed;
  }
}

export function pendingVenueOrder(pending: PendingOrder, info: LegInfo): VenueOrder {
  return {
    market: info.market, side: pending.side, qty: pending.qty, limit: pending.limit,
    reduceOnly: pending.reduceOnly, clientId: pending.clientId, verifyIdentity: true,
    ...(pending.accountIndex !== undefined ? { accountIndex: pending.accountIndex } : {}),
  };
}

/** 成交量超出委托量时，按结果未知处理并继续核对账户。 */
export function validateOrderOutcome<T extends ResolveOutcome>(outcome: T, pending: PendingOrder, info: LegInfo): T | { kind: 'unknown'; reason: string } {
  if (outcome.kind === 'done' && !(outcome.filledQty >= 0 && outcome.filledQty <= pending.qty + stepOf(info) / 2)) {
    return { kind: 'unknown', reason: '回报的成交量超过委托量' };
  }
  return outcome;
}

/** 查单明确返回活动单（仍挂着/未到终态）或身份/重号冲突时，禁止用账户持仓差额代为结单（L039/L093/L212）。 */
export function isAccountRecoveryBlocked(queried: Exclude<ResolveOutcome, { kind: 'done' }>): boolean {
  if (queried.kind !== 'unknown') return false;
  return Boolean(
    queried.active
    || queried.conflict
    || /这笔单还挂着|尚未确认订单终态|与原.*不符|多笔同自编号/.test(queried.reason),
  );
}

/** 账户快照返回后，调用方用最新的账本净仓计算 positionDelta。 */
export function recoverFromAccount(
  pending: PendingOrder, info: LegInfo, venue: LiveVenue, positionDelta: number,
  queried: Exclude<ResolveOutcome, { kind: 'done' }>, now: () => number,
): OrderOutcome {
  if (isAccountRecoveryBlocked(queried)) {
    return { kind: 'unknown', reason: `原单仍处于活动或身份冲突状态，禁止按账户持仓核对（${queried.reason}）` };
  }
  if (now() - pending.sentAt < ORDER_EXPIRY_MS[venue]) {
    return { kind: 'unknown', reason: `订单未过有效期，等待订单过期后再按账户持仓核对（${queried.reason}）` };
  }
  const delta = positionDelta * (pending.side === 'buy' ? 1 : -1), tolerance = stepOf(info) / 2;
  if (delta > tolerance && delta <= pending.qty + tolerance) {
    if (queried.kind === 'absent') {
      return { kind: 'unknown', reason: `交易所查无此单但账户持仓出现变化，禁止按持仓差额结单（${queried.reason}）` };
    }
    return { kind: 'done', filledQty: Math.min(pending.qty, delta), avgPrice: null, note: '按账户持仓核对', confirmAt: now() };
  }
  if (Math.abs(delta) <= tolerance) {
    // Hyperliquid 场所还须通过订单查询证明查无，账户没变不足以确认零成交。
    if (!isHyperliquidVenue(venue) || queried.kind === 'absent') {
      return { kind: 'done', filledQty: 0, avgPrice: null, note: '订单已过期，账户持仓没有变化', confirmAt: now() };
    }
    return { kind: 'unknown', reason: `账户持仓暂时没有变化，继续核对（${queried.reason}）` };
  }
  return { kind: 'unknown', reason: '账户持仓与记录对不上' };
}
