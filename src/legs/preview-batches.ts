import { quantityForBarrels, splitBarrels } from '../barrels.ts';
import { ContractError, VENUE_NAMES, marketOfSymbols, reject, type Action, type BatchIntent, type Instrument, type Quote } from '../contracts.ts';
import { add, mul, sub } from '../decimal.ts';
import type { PlannedLeg } from '../executor.ts';
import { proportionalHedge, splitSteps } from './sizing.ts';

type PairLegs = [PlannedLeg, PlannedLeg];
type CheckQuantity = (leg: PlannedLeg, instrument: Instrument, quote: Quote, action: Action) => void;

/** A fit close tries fewer batches after a batch-size rejection. One batch uses the original quantities. */
export function fitBatches(legs: PairLegs, asked: BatchIntent, quotes: readonly Quote[], action: Action, checkQuantity: CheckQuantity): string[] | null {
  if (!asked.fit) return planBatches(legs, asked.count, quotes, action, checkQuantity);
  for (let count = asked.count; count > 1; count--) {
    try { return planBatches(legs, count, quotes, action, checkQuantity); }
    catch (error) { if (!(error instanceof ContractError) || error.code !== 'batch_size') throw error; }
  }
  return null;
}

/** The lead quantity of each batch. Both legs must pass order-size validation in every batch. */
function planBatches(legs: PairLegs, count: number, quotes: readonly Quote[], action: Action, checkQuantity: CheckQuantity): string[] {
  // Hynix and gold-oil hedge in their planned proportion. Only oil splits by common barrel steps.
  if (marketOfSymbols(legs.map(leg => leg.symbol)) !== 'oil') return planProportionalBatches(legs, count, quotes, action, checkQuantity);
  const barrels = mul(legs[0].quantity, legs[0].instrument.contractSize);
  const parts = splitBarrels(barrels, count, legs.map(leg => leg.instrument)) ?? reject('batch_size', `${barrels} 桶分不成 ${count} 批：每批须是两腿共同桶数步长的整数倍`);
  for (const part of parts) {
    legs.forEach((leg, index) => {
      const quantity = quantityForBarrels(part, leg.instrument) ?? reject('batch_size', `每批 ${part} 桶换算不成 ${VENUE_NAMES[leg.venue]} ${leg.symbol} 的整数步长`);
      try { checkQuantity({ ...leg, quantity }, leg.instrument, quotes[index] as Quote, action); }
      catch (error) {
        if (error instanceof ContractError) reject('batch_size', `分 ${count} 批后每批约 ${part} 桶：${error.message}`);
        throw error;
      }
    });
  }
  return parts.map(part => quantityForBarrels(part, legs[0].instrument) as string);
}

/** Each batch's hedge is the difference between cumulative targets at the end of consecutive lead batches. */
function planProportionalBatches(legs: PairLegs, count: number, quotes: readonly Quote[], action: Action, checkQuantity: CheckQuantity): string[] {
  const [lead, hedge] = legs, step = lead.instrument.quantityStep;
  const parts = splitSteps(lead.quantity, count, step) ?? reject('batch_size', `首腿 ${lead.quantity} 分不成 ${count} 批：每批至少一个数量步长 ${step}`);
  let done = '0', hedged = '0';
  parts.forEach((part, batch) => {
    done = add(done, part);
    const target = proportionalHedge(hedge.quantity, lead.quantity, done, hedge.instrument.quantityStep), hedgePart = sub(target, hedged);
    hedged = target;
    [part, hedgePart].forEach((quantity, index) => {
      try { checkQuantity({ ...legs[index]!, quantity }, legs[index]!.instrument, quotes[index] as Quote, action); }
      catch (error) {
        if (error instanceof ContractError) reject('batch_size', `分 ${count} 批后第 ${batch + 1} 批首腿 ${part}、对冲腿 ${hedgePart}：${error.message}`);
        throw error;
      }
    });
  });
  return parts;
}
