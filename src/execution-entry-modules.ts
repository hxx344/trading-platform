import type { Market } from './contracts.ts';
import type { ExecutionEntryContext, ExecutionEntryModule } from './execution-entry-contracts.ts';
import { goldOilExecution } from './goldoil/execution-module.ts';
import { createHynixExecution, type HynixExecutionOptions } from './hynix/execution-module.ts';
import { createNativeExecutionModule, type NativeExecutionOptions } from './native-spread/execution-module.ts';
import { oilExecution } from './oil/execution-module.ts';

export type { GoldOilHeld } from './goldoil/held.ts';

export interface ExecutionEntryOptions extends HynixExecutionOptions, NativeExecutionOptions {}

export function createExecutionEntryModules(context: ExecutionEntryContext, options: ExecutionEntryOptions) {
  return {
    oil: oilExecution,
    hynix: createHynixExecution({ environment: context.environment }, { checkHynixRebalance: options.checkHynixRebalance }),
    native: createNativeExecutionModule(context, {
      nativeRules: options.nativeRules,
      nativeDepth: options.nativeDepth,
      checkExternalNativeConflict: options.checkExternalNativeConflict,
    }),
    goldoil: goldOilExecution,
  } satisfies Readonly<Record<Market, ExecutionEntryModule>>;
}
