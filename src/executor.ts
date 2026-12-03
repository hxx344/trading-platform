import { createExecutorCore, type ExecutorOptions } from './legs/executor.ts';
import { nativePairPolicy, notionalPairPolicy } from './legs/pair-policy.ts';
import { oilPairPolicy } from './oil/execution-policy.ts';
import { hynixRebalancePolicy } from './hynix/execution-policy.ts';
import { createGoldOilHeld } from './goldoil/held.ts';

export { DEFAULT_BUDGETS, WriterLostError } from './legs/executor.ts';
export type * from './legs/executor.ts';
export type { GoldOilHeld } from './goldoil/held.ts';

/** Shared wiring for the service, the simulator and standalone executors. */
export function createExecutor(options: ExecutorOptions) {
  const { executor, history } = createExecutorCore(options, {
    pairs: { oil: oilPairPolicy, hynix: notionalPairPolicy, goldoil: notionalPairPolicy, native: nativePairPolicy },
    rebalance: hynixRebalancePolicy,
  });
  return Object.assign(executor, { goldoilHeld: createGoldOilHeld(history) });
}

export type Executor = ReturnType<typeof createExecutor>;
