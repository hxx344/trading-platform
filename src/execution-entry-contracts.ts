import type { Environment } from './contracts.ts';
import type { CoreExecutorOptions, createExecutorCore } from './legs/executor.ts';
import type { PairExecutionPolicy } from './legs/pair-policy.ts';
import type { TradeRequestStatusReader } from './trade-request.ts';

type Core = ReturnType<typeof createExecutorCore>;
export type ExecutionEntryBinding = Pick<Core, 'executor' | 'pairExecution'>;
export type ExecutionEntryHistory = Core['history'];
export type ExecutionEntryLifecycle = Parameters<typeof createExecutorCore>[2];

export interface ExecutionEntryContext {
  readonly store: CoreExecutorOptions['store'];
  readonly connectors: CoreExecutorOptions['connectors'];
  readonly environment: Environment;
}

type CorePolicies = Parameters<typeof createExecutorCore>[1];
export interface ExecutionEntryModule {
  readonly pair: PairExecutionPolicy;
  readonly rebalance?: {
    readonly policy: CorePolicies['rebalance'];
    readonly requireAuthority: CorePolicies['requireRebalanceAuthority'];
  };
  readonly lifecycle?: ExecutionEntryLifecycle;
  bindHistory?(history: ExecutionEntryHistory): { api: object };
  bind?(core: ExecutionEntryBinding): {
    api: object;
    tradeRequests?: TradeRequestStatusReader;
  };
}
