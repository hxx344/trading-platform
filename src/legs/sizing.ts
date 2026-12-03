import { floorToStep, fromUnits, units } from '../decimal.ts';
import type { Instrument } from '../contracts.ts';

const SCALE = 10n ** 18n;

/** The hedge for a cumulative lead fill, rounded down to the hedge's quantity step. */
export function proportionalHedge(hedgePlanned: string, leadPlanned: string, leadFilled: string, hedgeStep: string): string {
  return floorToStep(fromUnits(units(hedgePlanned) * units(leadFilled) / units(leadPlanned)), hedgeStep);
}

/** Splits whole steps evenly and gives leftover steps to the first parts. */
export function splitSteps(quantity: string, count: number, step: string): string[] | null {
  const unit = units(step), total = units(quantity), parts = BigInt(count);
  if (unit <= 0n || parts <= 0n || total % unit !== 0n) return null;
  const lots = total / unit;
  if (lots < parts) return null;
  const base = lots / parts, extra = lots % parts;
  return Array.from({ length: count }, (_, index) => fromUnits((base + (BigInt(index) < extra ? 1n : 0n)) * unit));
}

/** Book midpoint, truncated at 18 digits. */
export const midOf = (bid: string, ask: string): string => fromUnits((units(bid) + units(ask)) / 2n);

/**
 * The native quantity worth this notional at this price: notional ÷ (price × contract size), floored to the quantity step.
 * Zero when not even one step fits; the caller refuses quantities below the contract minimum.
 */
export function quantityForNotional(notional: string, price: string, instrument: Pick<Instrument, 'contractSize' | 'quantityStep'>): string {
  const perUnit = units(price) * units(instrument.contractSize) / SCALE, step = units(instrument.quantityStep);
  if (perUnit <= 0n || step <= 0n) throw new RangeError('价格、合约乘数或数量步长无效');
  const raw = units(notional) * SCALE / perUnit;
  return fromUnits(raw - raw % step);
}
