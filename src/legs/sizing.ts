import { floorToStep, fromUnits, units } from '../decimal.ts';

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
