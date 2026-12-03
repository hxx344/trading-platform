import { createAsterExecution, DEFAULT_ASTER_EXECUTION_BUDGETS, type AsterExecutionBudgets, type AsterExecutionOptions } from './aster/execution-runtime.ts';
import { reject, type Venue } from './contracts.ts';
import { createExecutorCore, DEFAULT_LEG_BUDGETS, type CoreExecutorOptions, type LegBudgets } from './legs/executor.ts';
import { legacyPairRecords } from './legs/legacy-pair-records.ts';
import { notionalPairPolicy } from './legs/pair-policy.ts';
import { singleFlight } from './legs/single-flight.ts';
import { oilPairPolicy } from './oil/execution-policy.ts';
import { hynixRebalancePolicy } from './hynix/execution-policy.ts';
import { createGoldOilHeld } from './goldoil/held.ts';
import { createNativeExecution } from './native-spread/executor-runtime.ts';
import { nativePairPolicy } from './native-spread/order-policy.ts';
import type { createNativeRules } from './native-spread/rules.ts';
import type { TradeRequestStatusReader } from './trade-request.ts';

export { WriterLostError } from './legs/executor.ts';
export type * from './legs/executor.ts';
export type { GoldOilHeld } from './goldoil/held.ts';

export interface Budgets extends LegBudgets, AsterExecutionBudgets {}
export const DEFAULT_BUDGETS: Readonly<Budgets> = Object.freeze({ ...DEFAULT_LEG_BUDGETS, ...DEFAULT_ASTER_EXECUTION_BUDGETS });

/** The passes the entry schedules apart. */
export type LoopName = 'jobs' | 'transfers' | 'adl';

export interface ExecutorOptions extends Omit<CoreExecutorOptions, 'budgets'>, AsterExecutionOptions {
  budgets?: Partial<Budgets>;
  /** The process that owns native-spread accounts lends its rule journal to the standard execution entry point. */
  nativeRules?: typeof createNativeRules;
  /** Checks rule-owned positions on the bound account synchronously, including inside the confirm transaction. */
  checkHynixRebalance?: (venue: Venue, accountKey: string) => void;
}

/** Shared wiring for the service, the simulator and standalone executors. */
export function createExecutor({
  nativeRules, checkHynixRebalance, environment = 'simulated', budgets: overrides = {},
  transfers, adl, positions, enableGuard, transferConfigGuard, adlOnlyEnabledPairs, ...options
}: ExecutorOptions) {
  // Undefined overrides keep the defaults in effect for all passes.
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
  // A standalone live executor can share an account while using a different data directory from the rule owner.
  const requireRebalanceAuthority = checkHynixRebalance ?? (() => {
    if (environment === 'mainnet') reject('rebalance_service_required', '手动调平需要核对实盘规则持仓，请使用正式服务的海力士页面', 409);
  });
  let native: ReturnType<typeof createNativeExecution>;
  const { executor, history, pairExecution, extensionApi: aster } = createExecutorCore({ ...options, environment, budgets }, {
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
  }, authority => createAsterExecution(authority, { environment, budgets, transfers, adl, positions, enableGuard, transferConfigGuard, adlOnlyEnabledPairs }));
  native = createNativeExecution({ db: options.store.db, connectors: options.connectors, environment, executor, pairExecution, createNativeRules: nativeRules });
  // Run one pass in order for simulator callers; the service also schedules each pass independently.
  const { tickJobs } = executor;
  const { tickTransfers, tickAdl } = aster;
  const tick = singleFlight(async () => {
    await tickJobs();
    await tickTransfers();
    await tickAdl();
  });
  const executionTradeRequests: TradeRequestStatusReader = {
    writePaths: ['/api/confirm', '/api/four-leg/confirm', '/api/native-spread/start', '/api/native-spread/stop',
      /^\/api\/jobs\/[0-9a-f-]{36}\/(stop|acknowledge|adopt-strategy|confirm-not-created|release-strategy)$/i],
    operations: ['confirm', 'confirm-four-leg', 'stop', 'acknowledge', 'adopt-strategy', 'confirm-not-created', 'release-strategy', 'native-start', 'native-stop'],
    read({ requestId, operation }, { subject }) {
      return operation === 'native-start' || operation === 'native-stop'
        ? native.api.nativeTradeRequestStatus(operation, requestId, subject)
        : executor.jobRequestStatus(operation, requestId, subject);
    },
  };
  return Object.assign(executor, native.api, aster, {
    tick, budgets, goldoilHeld: createGoldOilHeld(history),
    tradeRequestReaders: { execution: executionTradeRequests, aster: aster.asterTradeRequests },
  });
}

export type Executor = ReturnType<typeof createExecutor>;
