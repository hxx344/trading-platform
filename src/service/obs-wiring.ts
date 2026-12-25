import { createRuntimeCounters } from '../core/runtime-metrics.ts';
import { createRuntimeSamples, type RuntimeCacheUsage } from './runtime-samples.ts';
// Minimal wiring module for observability Wave 2:
// 1. 60s persistent time-series metrics (metrics-history.sqlite) + REST 429/403 log telemetry + trend warnings
// 2. Cross-service log aggregation (executor + market + dex + control + mev-worker) + trace correlation + CSV/JSON export
// Strictly observes four-process isolation: never imports src/varlighter/* or src/mev-worker/server.ts.
import { join } from 'node:path';
import { dexLogs } from '../dex/ipc.ts';
import type { HostStatus } from '../host-status.ts';
import { marketLogs } from '../market/ipc.ts';
import type { PerpetualStatusView } from '../monitor/perpetual.ts';
import type { HealthWatch, ProcessHealth } from './health-watch.ts';
import {
  createLogAggregator,
  projectReadTokenLogs,
  type LogAggregator,
  type RemoteLogReader,
} from './log-aggregator.ts';
import {
  METRICS_HISTORY_FILE,
  METRICS_SAMPLE_MS,
  createMetricsSampler,
  createRestTelemetryTracker,
  metricsOpenError,
  openMetricsHistory,
  unavailableMetricsHistory,
  type MetricsHistory,
  type MetricsHistoryView,
  type MetricsRange,
} from './metrics-history.ts';
import type { LogFilter, LogSource, ServiceLog } from './service-log.ts';

export const REMOTE_LOG_SYNC_TICK_MS = 15_000;
const INITIAL_METRICS_WARMUP_MS = 2_000;

export interface ObservabilityWiringOptions {
  dataDir: string;
  readHost: () => Promise<HostStatus>;
  readCacheUsage?: () => RuntimeCacheUsage;
  health: Pick<HealthWatch, 'view'> & Partial<Pick<HealthWatch, 'counters' | 'observeControl'>>;
  perpetual?: () => PerpetualStatusView | null;
  serviceLog?: ServiceLog | null;
  marketSocketPath?: string;
  dexSocketPath?: string;
  controlLogs?: RemoteLogReader;
  mevWorkerLogs?: RemoteLogReader;
  now?: () => number;
  log?: (line: string) => void;
}

export interface ObservabilityLogQueryParams {
  filter: LogFilter;
  before: number | null;
  limit: number;
  q: string | null;
  source: LogSource | null;
  from: number | null;
  to: number | null;
  traceId: string | null;
  format: 'json' | 'csv' | null;
  access: 'session' | 'read-token';
}

export function createObservabilityWiring({
  dataDir,
  readHost,
  readCacheUsage,
  health,
  perpetual,
  serviceLog = null,
  marketSocketPath,
  dexSocketPath,
  controlLogs,
  mevWorkerLogs,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
}: ObservabilityWiringOptions) {
  const restTracker = createRestTelemetryTracker();
  const detachLogListener = serviceLog
    ? serviceLog.addListener(event => restTracker.observeLogLine(event.text, event.level))
    : () => {};

  const metricsFile = join(dataDir, METRICS_HISTORY_FILE);
  let metricsHistory: MetricsHistory | null = null;
  let metricsError: string | null = null;
  try {
    metricsHistory = openMetricsHistory({ file: metricsFile, now, log });
  } catch (error) {
    metricsError = metricsOpenError(error, metricsFile);
    log(`时序指标历史库无法打开，趋势图不可用（监控与交易照常）：${metricsError}`);
  }

  // Failed probes can retain a previous process snapshot for diagnostics. Never resample it as live.
  function freshProcess(probe: ProcessHealth | null | undefined) {
    if (!probe?.ok || probe.checkedAt === null) return null;
    const age = now() - probe.checkedAt;
    return age >= 0 && age < METRICS_SAMPLE_MS ? probe.process : null;
  }

  const runtime = metricsHistory ? createRuntimeCounters() : null;
  const samples = createRuntimeSamples(now);
  const collector = metricsHistory
    ? createMetricsSampler(metricsHistory, {
        dataDir,
        readHost,
        readCounters: () => {
          const view = health.view(), remote = health.counters?.();
          return { executor: runtime?.read(), market: freshProcess(view.market) ? remote?.market : null,
            dex: freshProcess(view.dex) ? remote?.dex : null, control: view.control?.ok ? remote?.control : null };
        },
        readMarketProcess: () => freshProcess(health.view().market),
        readDexProcess: () => freshProcess(health.view().dex),
        readPerpetual: perpetual,
        restTracker,
        now,
      })
    : null;

  const sampler = collector ? {
    async sampleOnce() {
      const sample = await collector.sampleOnce();
      try { samples.append(sample, readCacheUsage?.()); } catch { /* Missing diagnostics never stop collection. */ }
      return sample;
    },
  } : null;

  const remotes: Partial<Record<Exclude<LogSource, 'executor'>, RemoteLogReader>> = {};
  if (marketSocketPath) {
    remotes.market = ({ since, limit, signal }) => marketLogs(marketSocketPath, { since, limit, signal });
  }
  if (dexSocketPath) {
    remotes.dex = ({ since, limit, signal }) => dexLogs(dexSocketPath, { since, limit, signal });
  }
  if (controlLogs) remotes.control = controlLogs;
  if (mevWorkerLogs) remotes['mev-worker'] = mevWorkerLogs;

  const logAggregator: LogAggregator | null = serviceLog
    ? createLogAggregator({ serviceLog, remotes, now })
    : null;

  function metricsHistoryView(range: MetricsRange): MetricsHistoryView {
    if (!metricsHistory) return unavailableMetricsHistory(metricsError ?? '指标历史库未打开', range, now());
    return metricsHistory.query({ range });
  }

  async function logsQueryView(params: ObservabilityLogQueryParams, signal: AbortSignal): Promise<unknown> {
    if (!logAggregator) return null;
    const page = await logAggregator.query({
      filter: params.filter,
      before: params.before,
      limit: params.limit,
      q: params.q,
      source: params.source,
      from: params.from,
      to: params.to,
      traceId: params.traceId,
      format: params.format,
      access: params.access,
      signal,
    });
    if (params.access === 'read-token') {
      return projectReadTokenLogs(page);
    }
    return page;
  }

  function background(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void>[] {
    const loops: Promise<void>[] = [];
    if (sampler) {
      loops.push((async () => {
        await context.pause(INITIAL_METRICS_WARMUP_MS);
        while (!context.stopped()) {
          try { await sampler.sampleOnce(); }
          catch (error) { log(`时序指标采样出错：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`); }
          await context.pause(METRICS_SAMPLE_MS);
        }
      })());
    }
    if (logAggregator && Object.keys(remotes).length > 0) {
      loops.push((async () => {
        while (!context.stopped()) {
          try { await logAggregator.syncRemote(); }
          catch (error) { log(`跨进程日志同步出错：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`); }
          await context.pause(REMOTE_LOG_SYNC_TICK_MS);
        }
      })());
    }
    return loops;
  }

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    runtime?.close();
    detachLogListener();
    metricsHistory?.close();
  }

  return {
    observeControl: health.observeControl,
    metricsHistory: metricsHistoryView,
    runtimeMetrics: samples.page,
    ...(logAggregator ? { logsQuery: logsQueryView } : {}),
    restTracker,
    sampler,
    logAggregator,
    background,
    close,
  };
}
export type ObservabilityWiring = ReturnType<typeof createObservabilityWiring>;
