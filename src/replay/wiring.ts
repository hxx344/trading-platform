// Service wiring for the offline historical replay & multi-strategy simulation module:
// - Keeps src/service/main.ts minimal (<= 10 lines)
// - Enforces single-flight / concurrency ceiling on POST /api/replay/run
// - Owns replay-sim.sqlite lifecycle and clean shutdown
import { ContractError } from '../contracts.ts';
import type { ExecutorModule } from '../executor-module.ts';
import { listReplayDatasets, loadReplayDataset } from './datasets.ts';
import { runReplaySimulation, type ReplayEngineLimits } from './engine.ts';
import { replayHttp, type ReplayHttpViews } from './http.ts';
import { openReplayStore, type ReplayStore } from './store.ts';
import { createReplayStrategy, validateExecutionParams, validateStrategyParams } from './strategies.ts';
import type { ReplayReport } from './types.ts';

export const DEFAULT_MAX_CONCURRENT_RUNS = 2;

export interface ReplaySimOptions {
  dir: string;
  log?: (line: string) => void;
  maxConcurrentRuns?: number;
  limits?: ReplayEngineLimits;
}

export interface ReplaySimRuntime {
  store: ReplayStore;
  views: ReplayHttpViews;
  module: ExecutorModule;
  close(): void;
}

export function openReplaySim(options: ReplaySimOptions): ReplaySimRuntime {
  const store = openReplayStore(options.dir, { log: options.log });
  const maxConcurrent = Math.max(1, options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS);
  let activeRuns = 0;

  const views: ReplayHttpViews = {
    datasets: () => listReplayDatasets(options.dir),
    async run(input, signal): Promise<ReplayReport> {
      if (activeRuns >= maxConcurrent) {
        throw new ContractError(429, 'replay_busy', `当前已有 ${activeRuns} 个离线回放任务在运行，请稍后重试`);
      }
      const { info, parsed } = loadReplayDataset(options.dir, input.datasetId);
      const execution = validateExecutionParams(input.execution, info.defaultExecution);
      const strategyParams = validateStrategyParams(input.strategy, input.strategyParams, parsed.meta.instruments);
      const strategy = createReplayStrategy(input.strategy, strategyParams);

      activeRuns++;
      try {
        const report = await runReplaySimulation({
          dataset: parsed,
          strategy,
          execution,
          strategyParams,
          limits: options.limits,
          signal,
        });
        store.save(report);
        return report;
      } finally {
        activeRuns--;
      }
    },
    runs: limit => ({
      runs: store.list(limit),
      storeError: store.error(),
    }),
    runById: id => store.get(id),
  };

  return {
    store,
    views,
    module: { http: replayHttp(views) },
    close: () => store.close(),
  };
}
