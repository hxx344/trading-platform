import { reject, type Venue } from './contracts.ts';
import { createExecutorCore, type CoreExecutorOptions } from './legs/executor.ts';
import { legacyPairRecords } from './legs/legacy-pair-records.ts';
import { notionalPairPolicy } from './legs/pair-policy.ts';
import { oilPairPolicy } from './oil/execution-policy.ts';
import { hynixRebalancePolicy } from './hynix/execution-policy.ts';
import { createGoldOilHeld } from './goldoil/held.ts';
import { createNativeExecution } from './native-spread/executor-runtime.ts';
import { nativePairPolicy } from './native-spread/order-policy.ts';
import type { createNativeRules } from './native-spread/rules.ts';

export { DEFAULT_BUDGETS, WriterLostError } from './legs/executor.ts';
export type * from './legs/executor.ts';
export type { GoldOilHeld } from './goldoil/held.ts';

export interface ExecutorOptions extends CoreExecutorOptions {
  /** The process that owns native-spread accounts lends its rule journal to the standard execution entry point. */
  nativeRules?: typeof createNativeRules;
  /** Checks rule-owned positions on the bound account synchronously, including inside the confirm transaction. */
  checkHynixRebalance?: (venue: Venue, accountKey: string) => void;
}

/** Shared wiring for the service, the simulator and standalone executors. */
export function createExecutor({ nativeRules, checkHynixRebalance, environment = 'simulated', ...options }: ExecutorOptions) {
  // A standalone live executor can share an account while using a different data directory from the rule owner.
  const requireRebalanceAuthority = checkHynixRebalance ?? (() => {
    if (environment === 'mainnet') reject('rebalance_service_required', '手动调平需要核对实盘规则持仓，请使用正式服务的海力士页面', 409);
  });
  let native: ReturnType<typeof createNativeExecution>;
  const { executor, history, pairExecution } = createExecutorCore({ ...options, environment }, {
    pairs: {
      oil: oilPairPolicy,
      hynix: notionalPairPolicy,
      goldoil: notionalPairPolicy,
      native: { ...nativePairPolicy, checkManualOwnership: (plan, session) => native.checkManualOwnership(plan, session) },
    },
    rebalance: hynixRebalancePolicy, requireRebalanceAuthority, records: legacyPairRecords,
  }, {
    accountChanged: () => native.accountChanged(),
    jobFinalized: job => native.jobFinalized(job),
    sendingStopped: () => native.sendingStopped(),
    close: () => native.close(),
  });
  native = createNativeExecution({ db: options.store.db, connectors: options.connectors, environment, executor, pairExecution, createNativeRules: nativeRules });
  return Object.assign(executor, native.api, { goldoilHeld: createGoldOilHeld(history) });
}

export type Executor = ReturnType<typeof createExecutor>;
