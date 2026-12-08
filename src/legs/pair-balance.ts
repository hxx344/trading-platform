// The two legs one account holds on one venue, compared by USDT notional, and the single order that levels them.
// Pure and exact: the SK hynix page view and alert (hynix/balance.ts) and the executor's rebalance preview compute it here.
import { cmp, decimal, fromUnits, isZero, min, mul, sub, units } from '../decimal.ts';
import { VENUES, type Instrument, type PositionSide, type Venue } from '../contracts.ts';
import { quantityForNotional } from './sizing.ts';

const SCALE = 10n ** 18n;

/** Converts a base-unit quantity (contracts × contractSize) back to contract units, truncated at 18 digits. */
export function baseToContracts(baseQuantity: string, contractSize: string): string {
  const divisor = units(contractSize);
  if (divisor <= 0n) throw new RangeError('合约乘数必须为正');
  const dividend = units(baseQuantity);
  if (dividend === 0n) return '0';
  if (divisor === SCALE) return fromUnits(dividend);
  return fromUnits(dividend * SCALE / divisor);
}

/** Non-negative long and short base-unit quantities held in one contract. */
export interface ContractSides { long: string; short: string }
/** One venue's holdings across a two-contract pair, in base units (contracts × contractSize). */
export interface VenueBaseHoldings {
  venue: Venue;
  holdings: Readonly<Record<string, ContractSides>>;
}
export interface CrossVenueBaseOffset {
  symbol: string;
  side: PositionSide;
  /** Offset quantity in base units (contracts × contractSize). */
  baseQuantity: string;
  counterparty: Venue;
}
export interface CrossVenueNetResult {
  venue: Venue;
  sameVenuePaired: boolean;
  residual: Record<string, ContractSides>;
  offsets: CrossVenueBaseOffset[];
}

function isSameVenuePaired(symbols: readonly [string, string], holdings: Readonly<Record<string, ContractSides>>): boolean {
  const [first, second] = symbols;
  const firstLong = !isZero(holdings[first]?.long ?? '0'), firstShort = !isZero(holdings[first]?.short ?? '0');
  const secondLong = !isZero(holdings[second]?.long ?? '0'), secondShort = !isZero(holdings[second]?.short ?? '0');
  if ((firstLong && firstShort) || (secondLong && secondShort)) return false;
  return (firstLong && secondShort && !firstShort && !secondLong) || (firstShort && secondLong && !firstLong && !secondShort);
}

/**
 * Removes opposing same-contract holdings across venues in base units before single-venue pair balance is evaluated.
 * Stage 1 nets unpaired venues against each other across all symbols first, then recomputes sameVenuePaired so a
 * hedge-mode venue whose cross leg just netted out is recognized as paired before Stage 2 runs. Stage 2 nets any
 * remaining unpaired leg against a same-venue paired venue (mixed holdings). Two same-venue paired venues (four-leg)
 * never net against each other.
 */
export function offsetCrossVenuePositions(symbols: readonly [string, string], venues: readonly VenueBaseHoldings[]): CrossVenueNetResult[] {
  const states = venues.map((entry, index) => {
    const residual: Record<string, ContractSides> = {};
    for (const symbol of symbols) {
      residual[symbol] = {
        long: decimal(entry.holdings[symbol]?.long ?? '0', 'nonnegative'),
        short: decimal(entry.holdings[symbol]?.short ?? '0', 'nonnegative'),
      };
    }
    return {
      index,
      order: VENUES.indexOf(entry.venue),
      venue: entry.venue,
      sameVenuePaired: isSameVenuePaired(symbols, residual),
      residual,
      offsets: [] as CrossVenueBaseOffset[],
    };
  });
  const ordered = [...states].sort((a, b) => {
    const rankA = a.order >= 0 ? a.order : VENUES.length + a.index;
    const rankB = b.order >= 0 ? b.order : VENUES.length + b.index;
    return rankA - rankB || a.index - b.index;
  });
  const netPair = (longEntry: typeof states[number], shortEntry: typeof states[number], symbol: string): void => {
    if (longEntry.venue === shortEntry.venue) return;
    const longQty = longEntry.residual[symbol]!.long, shortQty = shortEntry.residual[symbol]!.short;
    if (isZero(longQty) || isZero(shortQty)) return;
    const matched = min(longQty, shortQty);
    longEntry.residual[symbol]!.long = sub(longQty, matched);
    shortEntry.residual[symbol]!.short = sub(shortQty, matched);
    longEntry.offsets.push({ symbol, side: 'long', baseQuantity: matched, counterparty: shortEntry.venue });
    shortEntry.offsets.push({ symbol, side: 'short', baseQuantity: matched, counterparty: longEntry.venue });
  };
  for (const symbol of symbols) {
    for (const longEntry of ordered) {
      if (longEntry.sameVenuePaired) continue;
      for (const shortEntry of ordered) {
        if (!shortEntry.sameVenuePaired) netPair(longEntry, shortEntry, symbol);
      }
    }
  }
  for (const entry of ordered) {
    entry.sameVenuePaired = isSameVenuePaired(symbols, entry.residual);
  }
  for (const symbol of symbols) {
    for (const longEntry of ordered) {
      if (longEntry.sameVenuePaired) continue;
      for (const shortEntry of ordered) {
        if (shortEntry.sameVenuePaired) netPair(longEntry, shortEntry, symbol);
      }
    }
    for (const longEntry of ordered) {
      if (!longEntry.sameVenuePaired) continue;
      for (const shortEntry of ordered) {
        if (!shortEntry.sameVenuePaired) netPair(longEntry, shortEntry, symbol);
      }
    }
  }
  return states.map(({ venue, sameVenuePaired, residual, offsets }) => ({ venue, sameVenuePaired, residual, offsets }));
}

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
