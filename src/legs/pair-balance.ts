// The two legs one account holds on one venue, compared by USDT notional, and the single order that levels them.
// Pure and exact: the SK hynix page view and alert (hynix/balance.ts) and the executor's rebalance preview compute it here.
import { cmp, fromUnits, isZero, mul, sub, units } from '../decimal.ts';
import type { Instrument, PositionSide } from '../contracts.ts';
import { quantityForNotional } from './sizing.ts';

const SCALE = 10n ** 18n;

/** One contract as held: both sides' quantities (0 when flat), the price it is valued at and its contract size. */
export interface HeldContract { symbol: string; long: string; short: string; price: string; contractSize: string }
export interface BalanceLeg { symbol: string; side: PositionSide; quantity: string; price: string; notional: string }
/**
 * none: neither contract is held. unpaired: something is held that is not one long leg against one short leg on the two
 * contracts (one contract only, both the same side, or one contract held both ways); its whole notional is unhedged.
 * paired: gap = |long notional − short notional| in USDT, netSide the larger leg's side (null when equal), percent = gap ÷
 * the larger leg's notional × 100, truncated at 18 digits.
 */
export type PairBalance =
  | { status: 'none' }
  | { status: 'unpaired'; reason: string; legs: BalanceLeg[] }
  | { status: 'paired'; long: BalanceLeg; short: BalanceLeg; gap: string; netSide: PositionSide | null; percent: string };

export function pairBalance(adr: HeldContract, ordinary: HeldContract): PairBalance {
  const legs = [adr, ordinary].flatMap(held => (['long', 'short'] as const).filter(side => !isZero(held[side])).map((side): BalanceLeg => (
    { symbol: held.symbol, side, quantity: held[side], price: held.price, notional: mul(mul(held[side], held.contractSize), held.price) })));
  if (legs.length === 0) return { status: 'none' };
  const unpaired = (reason: string): PairBalance => ({ status: 'unpaired', reason, legs });
  if ([adr, ordinary].some(held => !isZero(held.long) && !isZero(held.short))) return unpaired('同一合约同时持有多头与空头');
  if (legs.length === 1) return unpaired('只有单腿持仓，另一腿为空');
  const long = legs.find(leg => leg.side === 'long'), short = legs.find(leg => leg.side === 'short');
  if (!long || !short) return unpaired('两腿方向相同，没有对冲');
  const order = cmp(long.notional, short.notional), larger = order >= 0 ? long : short, smaller = order >= 0 ? short : long;
  const gap = sub(larger.notional, smaller.notional);
  return { status: 'paired', long, short, gap, netSide: order === 0 ? null : larger.side, percent: isZero(larger.notional) ? '0' : fromUnits(units(gap) * 100n * SCALE / units(larger.notional)) };
}

export type RebalanceMethod = 'reduce' | 'add';
export interface RebalanceOrder { symbol: string; side: PositionSide; action: 'open' | 'close'; quantity: string }
/**
 * The one order that levels a paired balance: reduce closes part of the larger leg, add opens more of the smaller one.
 * Its quantity is the gap at that leg's price, floored to the step, so the order never crosses the balance point at the
 * prices it was computed on. Refused (with the reason) when the legs are level or the gap is under the leg's minimum quantity.
 */
export function rebalanceOrder(balance: Extract<PairBalance, { status: 'paired' }>, method: RebalanceMethod, instruments: Readonly<Record<string, Pick<Instrument, 'contractSize' | 'quantityStep' | 'minQuantity'>>>): RebalanceOrder | { error: string } {
  if (balance.netSide === null) return { error: '两腿名义金额已相等，无需调平' };
  const larger = balance.netSide === 'long' ? balance.long : balance.short, smaller = balance.netSide === 'long' ? balance.short : balance.long;
  const leg = method === 'reduce' ? larger : smaller, instrument = instruments[leg.symbol];
  if (!instrument) return { error: `${leg.symbol} 合约规则未读到` };
  const quantity = quantityForNotional(balance.gap, leg.price, instrument);
  if (cmp(quantity, instrument.minQuantity) < 0) return { error: `两腿名义差额 ${balance.gap.replace(/(\.\d{2})\d+$/, '$1')} USDT 不足 ${leg.symbol} 最小下单量 ${instrument.minQuantity}` };
  return { symbol: leg.symbol, side: leg.side, action: method === 'reduce' ? 'close' : 'open', quantity };
}

/**
 * Whether a confirmed rebalance order still fits the balance read just before sending. The preview floors the quantity
 * right at the balance point, so any slight narrowing of the gap makes the fixed quantity cross it; refusing every such
 * crossing fails about every other order. It fits while the method still targets the confirmed leg and side and the
 * order's notional at the current price is at most 1.5 × the current gap, which leaves at most half the gap on the other side.
 */
export function rebalanceStillFits(balance: PairBalance, method: RebalanceMethod, order: Pick<RebalanceOrder, 'symbol' | 'side' | 'quantity'>, contractSize: string): boolean {
  if (balance.status !== 'paired' || balance.netSide === null) return false;
  const larger = balance.netSide === 'long' ? balance.long : balance.short, smaller = balance.netSide === 'long' ? balance.short : balance.long;
  const leg = method === 'reduce' ? larger : smaller;
  if (leg.symbol !== order.symbol || leg.side !== order.side) return false;
  return cmp(mul(mul(mul(order.quantity, contractSize), leg.price), '2'), mul(balance.gap, '3')) <= 0;
}
