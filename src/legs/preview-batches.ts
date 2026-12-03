import { ContractError, reject, type Action, type BatchIntent, type Instrument, type Quote } from '../contracts.ts';
import type { PlannedLeg } from './executor.ts';
import type { Pair, SplitPairBatches } from './pair-policy.ts';

type CheckQuantity = (leg: PlannedLeg, instrument: Instrument, quote: Quote, action: Action) => void;

/** A fit close tries fewer batches after a batch-size rejection. One batch uses the original quantities. */
export function fitBatches(legs: Pair<PlannedLeg>, asked: BatchIntent, quotes: Pair<Quote>, action: Action, split: SplitPairBatches, checkQuantity: CheckQuantity): string[] | null {
  const plan = (count: number): string[] => split(legs, count).map(batch => {
    legs.forEach((leg, index) => {
      try { checkQuantity({ ...leg, quantity: batch.quantities[index]! }, leg.instrument, quotes[index]!, action); }
      catch (error) {
        if (error instanceof ContractError) reject('batch_size', `${batch.description}：${error.message}`);
        throw error;
      }
    });
    return batch.quantities[0];
  });
  if (!asked.fit) return plan(asked.count);
  for (let count = asked.count; count > 1; count--) {
    try { return plan(count); }
    catch (error) { if (!(error instanceof ContractError) || error.code !== 'batch_size') throw error; }
  }
  return null;
}
