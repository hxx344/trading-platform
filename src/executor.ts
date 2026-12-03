import { createExecutorCore, type CoreExecutorOptions } from './legs/executor.ts';
import { nativePairPolicy, notionalPairPolicy } from './legs/pair-policy.ts';
import { oilPairPolicy } from './oil/execution-policy.ts';
import { hynixRebalancePolicy } from './hynix/execution-policy.ts';
import { createGoldOilHeld } from './goldoil/held.ts';

import { createNativeExecution } from './native-spread/executor-runtime.ts';
import type { createNativeRules } from './native-spread/rules.ts';

export { DEFAULT_BUDGETS, WriterLostError } from './legs/executor.ts';
export type * from './legs/executor.ts';
export type { GoldOilHeld } from './goldoil/held.ts';

/** Shared wiring for the service, the simulator and standalone executors. */
export interface ExecutorOptions extends CoreExecutorOptions {
  /** The process that owns native-spread accounts lends its rule journal to the standard execution entry point. */
  nativeRules?: typeof createNativeRules;
}

export function createExecutor({ nativeRules, ...options }: ExecutorOptions) {
  let native: ReturnType<typeof createNativeExecution>;
  const { executor, history, pairExecution } = createExecutorCore(options, {
    pairs: { oil: oilPairPolicy, hynix: notionalPairPolicy, goldoil: notionalPairPolicy, native: nativePairPolicy },
    rebalance: hynixRebalancePolicy,
  }, {
    checkPairOwnership: (plan, session) => native.checkPairOwnership(plan, session),
    accountChanged: () => native.accountChanged(),
    jobFinalized: job => native.jobFinalized(job),
    sendingStopped: () => native.sendingStopped(),
    close: () => native.close(),
  });
  native = createNativeExecution({ db: options.store.db, connectors: options.connectors, environment: options.environment ?? 'simulated', executor, pairExecution, createNativeRules: nativeRules });
  return Object.assign(executor, native.api, { goldoilHeld: createGoldOilHeld(history) });
}

export type Executor = ReturnType<typeof createExecutor>;
