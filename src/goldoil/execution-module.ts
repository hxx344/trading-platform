import type { ExecutionEntryHistory, ExecutionEntryModule } from '../execution-entry-contracts.ts';
import { notionalPairPolicy } from '../legs/pair-policy.ts';
import { createGoldOilHeld } from './held.ts';

export const goldOilExecution = {
  pair: notionalPairPolicy,
  bindHistory(history: ExecutionEntryHistory) {
    return { api: { goldoilHeld: createGoldOilHeld(history) } };
  },
} satisfies ExecutionEntryModule;
