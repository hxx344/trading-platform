import type { ExecutionEntryModule } from '../execution-entry-contracts.ts';
import { oilPairPolicy } from './execution-policy.ts';

export const oilExecution = {
  pair: oilPairPolicy,
} satisfies ExecutionEntryModule;
