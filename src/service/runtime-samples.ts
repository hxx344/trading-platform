import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import { METRICS_SAMPLE_MS, type MetricsSampleInput } from './metrics-history.ts';

// Fixed numeric projection for the system scope. Never keep whole metrics, paths or logs.
const CAPACITY = 1440;
const PAGE = 90;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;

export interface RuntimeCacheUsage {
  radar?: { symbols: number; points: number; bytes: number };
  funding?: { hydrating: boolean; series: number };
}

function point(ts: number, sample: MetricsSampleInput, usage?: RuntimeCacheUsage) {
  const memory = process.memoryUsage();
  const heap = getHeapStatistics();
  const runtime = sample.runtime?.executor;
  return {
    ts, uptimeSeconds: Math.floor(process.uptime()),
    rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal,
    externalBytes: memory.external, arrayBuffersBytes: memory.arrayBuffers,
    oldSpaceUsedBytes: getHeapSpaceStatistics().find(s => s.space_name === 'old_space')?.space_used_size ?? null,
    nativeContexts: heap.number_of_native_contexts, detachedContexts: heap.number_of_detached_contexts,
    activeResources: process.getActiveResourcesInfo().length,
    radarSymbols: num(usage?.radar?.symbols), radarPoints: num(usage?.radar?.points),
    radarArrayBytes: num(usage?.radar?.bytes), fundingSeries: num(usage?.funding?.series),
    fundingHydrating: usage?.funding ? Number(usage.funding.hydrating) : null,
    hostAvailableBytes: num(sample.memAvailBytes), p99Ms: num(sample.execLoopP99Ms),
    cpuPct: num(runtime?.cpuPct), spanMs: num(runtime?.spanMs), gcMs: num(runtime?.gcMs),
    gcCount: num(runtime?.gcCount), majorCount: num(runtime?.majorCount),
  };
}

export function createRuntimeSamples(now: () => number) {
  const points: ReturnType<typeof point>[] = [];
  return {
    append(sample: MetricsSampleInput, usage?: RuntimeCacheUsage) {
      const ts = sample.ts;
      if (ts === undefined || !Number.isSafeInteger(ts) || ts <= 0) return;
      const row = point(ts, sample, usage);
      // Wall-clock reversal starts a new ordered segment. Never page into future data.
      if (points.length && ts < points.at(-1)!.ts) points.length = 0;
      if (points.at(-1)?.ts === ts) points.pop();
      points.push(row);
      if (points.length > CAPACITY) points.shift();
    },
    page(before: number | null) {
      const at = now();
      const latest = points.at(-1)?.ts ?? null;
      let end = points.length;
      if (before !== null) while (end && points[end - 1]!.ts >= before) end--;
      const start = Math.max(0, end - PAGE);
      return {
        now: at, sampleIntervalMs: METRICS_SAMPLE_MS, latest,
        stale: latest === null || latest > at || at - latest > 2 * METRICS_SAMPLE_MS,
        points: points.slice(start, end), nextBefore: start ? points[start]!.ts : null,
      };
    },
  };
}
