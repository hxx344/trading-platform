import type { Action, Venue } from '../contracts.ts';
import type { ExecutionEntryBinding, ExecutionEntryContext, ExecutionEntryModule } from '../execution-entry-contracts.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { createNativeExecution } from './executor-runtime.ts';
import { nativePairPolicy } from './order-policy.ts';
import type { createNativeRules } from './rules.ts';

export interface NativeExecutionOptions {
  /** The process that owns native-spread accounts lends its rule journal to the execution entry. */
  nativeRules?: typeof createNativeRules;
  /** Optional L205 reverse collision guard (e.g. cex-wick sharing the same Binance / Bitget account). */
  checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[], action?: Action) => void;
}

export function createNativeExecutionModule({ store, connectors, environment }: ExecutionEntryContext, { nativeRules, checkExternalNativeConflict }: NativeExecutionOptions) {
  let native: ReturnType<typeof createNativeExecution>;
  return {
    pair: {
      ...nativePairPolicy,
      checkManualOwnership: (plan, session) => native.checkManualOwnership(plan, session),
    },
    lifecycle: {
      accountChanged: () => native.accountChanged(),
      jobFinalized: job => native.jobFinalized(job),
      sendingStopped: () => native.sendingStopped(),
      close: () => native.close(),
    },
    bind({ executor, pairExecution }: ExecutionEntryBinding) {
      // Recovering native orders still needs the pair policy when no new rules can be created.
      native = createNativeExecution({ db: store.db, connectors, environment, executor, pairExecution, createNativeRules: nativeRules, checkExternalNativeConflict });
      const { api } = native;
      const tradeRequests: TradeRequestStatusReader = {
        writePaths: ['/api/native-spread/start', '/api/native-spread/stop'],
        operations: ['native-start', 'native-stop'],
        read({ operation, requestId }, { subject }) {
          return api.nativeTradeRequestStatus(operation, requestId, subject);
        },
      };
      return { api, tradeRequests };
    },
  } satisfies ExecutionEntryModule;
}
