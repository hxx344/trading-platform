import { bindOwnedModuleCapabilities, isModuleCallback } from '../module-capabilities.ts';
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
  const { state, enabled, readSnapshot } = bindOwnedModuleCapabilities('executor', '执行模块 fundingRanking 行情读取', {
    state: isModuleCallback, enabled: isModuleCallback, readSnapshot: isModuleCallback,
  }, { owner: 'executor', capabilities: {
    state: 'required', enabled: 'required', readSnapshot: 'optional',
  } }, { state: views.state, enabled: views.enabled, readSnapshot: readFundingRanking });
  const perp = runtime.perpetual;
  const live = {
    liveQuotes: () => perp.liveQuotes(),
    screenMeta: () => perp.screenMeta(),
    exchanges: () => perp.snapshot().exchanges,
  };
  return { monitor, fundingRanking: { http: fundingRankingHttp(readSnapshot, { state, enabled }, live) } };
}
