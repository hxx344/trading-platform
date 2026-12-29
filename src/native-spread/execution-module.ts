import type { Action, Venue } from '../contracts.ts';
import type { ExecutionEntryBinding, ExecutionEntryContext, ExecutionEntryModule } from '../execution-entry-contracts.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { createNativeExecution } from './executor-runtime.ts';
import { protectedExecution } from './execution-price.ts';
import type { NativeDepth } from './execution-depth.ts';
import { nativePairPolicy } from './order-policy.ts';
import type { createNativeRules } from './rules.ts';

export interface NativeExecutionOptions {
  /** The process that owns native-spread accounts lends its rule journal to the execution entry. */
  nativeRules?: typeof createNativeRules;
  nativeDepth?: NativeDepth;
  /** Optional L205 reverse collision guard for peer modules sharing the same exchange account. */
  checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[], action?: Action) => void;
}

export function createNativeExecutionModule({ store, connectors, environment }: ExecutionEntryContext, { nativeRules, checkExternalNativeConflict, nativeDepth }: NativeExecutionOptions) {
  let native: ReturnType<typeof createNativeExecution>;
  return {
    pair: {
      ...nativePairPolicy,
      orders: {
        ...nativePairPolicy.orders!,
        executionQuote: nativeDepth?.read, ownsQuote: nativeDepth?.owns, verifyQuote: nativeDepth?.verify, latestQuote: nativeDepth?.latest,
        checkExecution: (job, books, increase) => {
          native.checkIncreaseOwnership(job.legs, increase);
          const execution = protectedExecution(job, books, nativeDepth);
          if (!execution || !job.legs[0].nativeIncrease) return execution;
          return { ...execution, verify() { native.checkIncreaseOwnership(job.legs, increase); execution.verify(); } };
        },
      },
      checkManualOwnership: (plan, session) => native.checkManualOwnership(plan, session),
      single: {
        confirm: (leg, plan) => native.single.confirm(leg, plan),
        guard: (leg, plan, id) => native.single.guard(leg, plan, id),
      },
    },
    lifecycle: {
      accountChanged: () => native.accountChanged(),
      jobFinalized: job => native.jobFinalized(job),
      sendingStopped: () => native.sendingStopped(),
      close: () => { nativeDepth?.close(); native.close(); },
    },
    bind({ executor, pairExecution }: ExecutionEntryBinding) {
      // Recovering native orders still needs the pair policy when no new rules can be created.
      native = createNativeExecution({ db: store.db, connectors, environment, executor, pairExecution, createNativeRules: nativeRules, nativeDepth, checkExternalNativeConflict });
      const { api } = native;
      const tradeRequests: TradeRequestStatusReader = {
        writePaths: ['/api/native-spread/start', '/api/native-spread/stop', '/api/native-spread/pause', '/api/native-spread/rule-control'],
        operations: ['native-start', 'native-stop', 'native-pause', 'native-rule-control'],
        read({ operation, requestId }, { subject }) {
          return api.nativeTradeRequestStatus(operation, requestId, subject);
        },
      };
      return { api, tradeRequests };
    },
  } satisfies ExecutionEntryModule;
}
