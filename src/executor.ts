import { createAsterExecution, DEFAULT_ASTER_EXECUTION_BUDGETS, type AsterExecutionBudgets, type AsterExecutionOptions } from './aster/execution-runtime.ts';
import type { ExecutionEntryBinding, ExecutionEntryHistory, ExecutionEntryModule } from './execution-entry-contracts.ts';
import { createExecutionEntryModules, type ExecutionEntryOptions } from './execution-entry-modules.ts';
import { createExecutorCore, DEFAULT_LEG_BUDGETS, type CoreExecutorOptions, type LegBudgets } from './legs/executor.ts';
import { legacyPairRecords } from './legs/legacy-pair-records.ts';
import type { PairExecutionPolicies } from './legs/pair-policy.ts';
import { singleFlight } from './legs/single-flight.ts';
import type { TradeRequestStatusReader } from './trade-request.ts';

export { WriterLostError } from './legs/executor.ts';
export type * from './legs/executor.ts';
export type { GoldOilHeld } from './execution-entry-modules.ts';

export interface Budgets extends LegBudgets, AsterExecutionBudgets {}
export const DEFAULT_BUDGETS: Readonly<Budgets> = Object.freeze({ ...DEFAULT_LEG_BUDGETS, ...DEFAULT_ASTER_EXECUTION_BUDGETS });

/** The passes the entry schedules apart. */
export type LoopName = 'jobs' | 'transfers' | 'adl';

export interface ExecutorOptions extends Omit<CoreExecutorOptions, 'budgets'>, AsterExecutionOptions, ExecutionEntryOptions {
  budgets?: Partial<Budgets>;
}

type ForwardedCoreOptions = Omit<CoreExecutorOptions, 'budgets' | 'environment'>;
const CORE_OPTION_KEYS = Object.keys({
  store: true,
  connectors: true,
  now: true,
  notionalLimits: true,
} satisfies Record<keyof ForwardedCoreOptions, true>) as (keyof ForwardedCoreOptions)[];

type BoundApi<Module, Hook extends 'bind' | 'bindHistory'> =
  Module extends Record<Hook, (...args: never[]) => { api: infer Api }> ? Api : never;
type UnionToIntersection<T> = (T extends unknown ? (value: T) => void : never) extends (value: infer Result) => void ? Result : never;

function bindExecutionEntryModules<Module extends ExecutionEntryModule>(modules: readonly Module[], core: ExecutionEntryBinding) {
  // Preserve each contribution's inferred method signatures on the original executor.
  const api = {} as object & UnionToIntersection<BoundApi<Module, 'bind'>>;
  const tradeRequests: TradeRequestStatusReader[] = [];
  for (const module of modules) {
    if (!module.bind) continue;
    const binding = module.bind(core);
    Object.assign(api, binding.api);
    if (binding.tradeRequests) tradeRequests.push(binding.tradeRequests);
  }
  return { api, tradeRequests };
}

function bindExecutionHistory<Module extends ExecutionEntryModule>(modules: readonly Module[], history: ExecutionEntryHistory) {
  const api = {} as object & UnionToIntersection<BoundApi<Module, 'bindHistory'>>;
  for (const module of modules) {
    if (module.bindHistory) Object.assign(api, module.bindHistory(history).api);
  }
  return api;
}

/** Shared wiring for the service, the simulator and standalone executors. */
export function createExecutor(options: ExecutorOptions) {
  const {
    environment = 'simulated', budgets: overrides = {},
    transfers, adl, positions, enableGuard, transferConfigGuard, adlOnlyEnabledPairs,
  } = options;
  // These options came from the enumerable remainder of the original input.
  const coreOptions = Object.fromEntries(CORE_OPTION_KEYS
    .filter(key => Object.prototype.propertyIsEnumerable.call(options, key))
    .map(key => [key, options[key]])) as ForwardedCoreOptions;
  // Undefined overrides keep the defaults in effect for all passes.
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
  const registry = createExecutionEntryModules({ store: coreOptions.store, connectors: coreOptions.connectors, environment }, options);
  const modules = Object.values(registry);
  const declarations: readonly ExecutionEntryModule[] = modules;
  const rebalances = declarations.flatMap(module => module.rebalance ?? []);
  if (rebalances.length !== 1) throw new Error('执行器须配置一个调平策略');
  const [{ policy, requireAuthority }] = rebalances;
  const lifecycles = declarations.flatMap(module => module.lifecycle ?? []);
  const pairs = Object.fromEntries(Object.entries(registry).map(([market, module]) => [market, module.pair])) as PairExecutionPolicies;
  const { executor, pairExecution, history, extensionApi: aster } = createExecutorCore({ ...coreOptions, environment, budgets }, {
    pairs, rebalance: policy, requireRebalanceAuthority: requireAuthority, records: legacyPairRecords,
  }, {
    accountChanged() { for (const lifecycle of lifecycles) lifecycle.accountChanged(); },
    jobFinalized(job) { for (const lifecycle of lifecycles) lifecycle.jobFinalized(job); },
    sendingStopped() { for (const lifecycle of lifecycles) lifecycle.sendingStopped(); },
    close() { for (const lifecycle of lifecycles) lifecycle.close(); },
  }, authority => createAsterExecution(authority, { environment, budgets, transfers, adl, positions, enableGuard, transferConfigGuard, adlOnlyEnabledPairs }));
  const { api, tradeRequests } = bindExecutionEntryModules(modules, { executor, pairExecution });
  // Run one pass in order for simulator callers; the service also schedules each pass independently.
  const { tickJobs } = executor;
  const { tickTransfers, tickAdl } = aster;
  const tick = singleFlight(async () => {
    await tickJobs();
    await tickTransfers();
    await tickAdl();
  });
  const executionTradeRequests: TradeRequestStatusReader = {
    writePaths: [
      '/api/confirm', '/api/four-leg/confirm',
      ...tradeRequests.flatMap(reader => reader.writePaths ?? []),
      /^\/api\/jobs\/[0-9a-f-]{36}\/(stop|acknowledge|adopt-strategy|confirm-not-created|release-strategy)$/i,
    ],
    operations: [
      'confirm', 'confirm-four-leg', 'stop', 'acknowledge', 'adopt-strategy', 'confirm-not-created', 'release-strategy',
      ...tradeRequests.flatMap(reader => reader.operations),
    ],
    read(key, context) {
      const reader = tradeRequests.find(reader => reader.operations.includes(key.operation));
      return reader ? reader.read(key, context) : executor.jobRequestStatus(key.operation, key.requestId, context.subject);
    },
  };
  const historyApi = bindExecutionHistory(modules, history);
  const execution = Object.assign(executor, api, aster, { tick, budgets });
  return Object.assign(execution, historyApi, {
    tradeRequestReaders: { execution: executionTradeRequests, aster: aster.asterTradeRequests },
  });
}

export type Executor = ReturnType<typeof createExecutor>;
