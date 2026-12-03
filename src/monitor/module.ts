import type { ExecutorModule } from '../executor-module.ts';
import { fundingRankingHttp, type FundingRankingReader } from '../service/funding-ranking.ts';
import { monitorLoops, monitorViews, stopMonitor, type MonitorRuntime } from '../service/monitor.ts';
import { monitorScopes } from '../shell-view.ts';
import { monitorHttp } from './http.ts';

export function monitorModules(
  runtime: MonitorRuntime | null | undefined,
  readFundingRanking?: FundingRankingReader,
): { monitor: ExecutorModule; fundingRanking?: ExecutorModule } {
  const views = runtime ? monitorViews(runtime) : undefined;
  const monitor: ExecutorModule = {
    http: monitorHttp(views),
    configKey: 'monitor',
    switchKey: 'monitor',
    shell: { monitor: () => monitorScopes(views?.state()) },
    run: runtime ? context => monitorLoops(runtime, context) : undefined,
    beginStop: runtime ? () => stopMonitor(runtime) : undefined,
  };
  if (!views || !runtime?.perpetual) return { monitor };
  const { state, enabled } = views;
  return { monitor, fundingRanking: { http: fundingRankingHttp(readFundingRanking, { state, enabled }) } };
}
