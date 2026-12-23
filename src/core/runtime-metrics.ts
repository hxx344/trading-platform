import { randomUUID } from 'node:crypto';
import { constants, performance, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks';

export const SERVICES = ['executor', 'market', 'dex', 'control'] as const;
export type MetricService = typeof SERVICES[number];
export const CONTROL_COUNTERS_HEADER = 'x-trading-platform-runtime-counters';

// Private IPC only. No PID, environment, heap contents or per-event history.
export interface RuntimeCounters {
  instance: string;
  at: number;
  mono: number;
  cpuUs: number;
  gcCount: number | null;
  majorCount: number | null;
  gcMs: number | null;
}

export interface RuntimePoint {
  cpuPct: number;
  gcCount: number | null;
  majorCount: number | null;
  gcMs: number | null;
  gcPct: number | null;
  spanMs: number;
}

export type RuntimeSeries = Partial<Record<MetricService, RuntimePoint>>;

export function createRuntimeCounters() {
  const instance = randomUUID();
  let count = 0, major = 0, duration = 0;
  let observer: PerformanceObserver | undefined;
  function accumulate(entries: PerformanceEntry[]) {
    for (const entry of entries) {
      const kind = (entry as PerformanceEntry & { detail?: { kind?: number } }).detail?.kind;
      // Incremental steps and weak callbacks are not additional collections.
      if (kind !== constants.NODE_PERFORMANCE_GC_MAJOR && kind !== constants.NODE_PERFORMANCE_GC_MINOR) continue;
      if (kind === constants.NODE_PERFORMANCE_GC_MAJOR) major++;
      count++;
      duration += entry.duration;
    }
  }
  try {
    const supported: unknown = Reflect.get(PerformanceObserver, 'supportedEntryTypes');
    if (Array.isArray(supported) && supported.includes('gc')) {
      observer = new PerformanceObserver(list => accumulate(list.getEntries()));
      observer.observe({ entryTypes: ['gc'] });
    }
  } catch {
    observer?.disconnect();
    observer = undefined;
  }
  return {
    read(): RuntimeCounters | null {
      try {
        if (observer) accumulate(observer.takeRecords());
        const usage = process.cpuUsage();
        return { instance, at: Date.now(), mono: performance.now(), cpuUs: usage.user + usage.system,
          gcCount: observer ? count : null, majorCount: observer ? major : null, gcMs: observer ? duration : null };
      } catch { return null; }
    },
    close() { observer?.disconnect(); observer = undefined; },
  };
}

export function countersFrom(value: unknown): RuntimeCounters | null {
  if (!value || typeof value !== 'object') return null;
  const { instance, at, mono, cpuUs, gcCount, majorCount, gcMs } = value as RuntimeCounters;
  if (typeof instance !== 'string' || !instance.length || instance.length > 64 || !Number.isSafeInteger(at) || at < 0
    || !Number.isFinite(mono) || mono < 0 || !Number.isSafeInteger(cpuUs) || cpuUs < 0) return null;
  if (gcCount !== null || majorCount !== null || gcMs !== null) {
    if (gcCount === null || majorCount === null || gcMs === null || !Number.isSafeInteger(gcCount)
      || !Number.isSafeInteger(majorCount) || majorCount < 0 || gcCount < majorCount || !Number.isFinite(gcMs) || gcMs < 0) return null;
  }
  return { instance, at, mono, cpuUs, gcCount, majorCount, gcMs };
}

// Advance only at the history cadence. Status requests and reconnects must not drain a counter.
export function createRuntimeDeltas(periodMs: number) {
  const last = new Map<MetricService, RuntimeCounters>();
  return (service: MetricService, value: unknown, now: number): RuntimePoint | null => {
    const current = countersFrom(value);
    if (!current || current.at > now || now - current.at >= periodMs) { last.delete(service); return null; }
    const previous = last.get(service);
    last.set(service, current);
    if (!previous || previous.instance !== current.instance || current.at <= previous.at || current.cpuUs < previous.cpuUs) return null;
    const spanMs = current.mono - previous.mono;
    if (spanMs < periodMs / 2 || spanMs > periodMs * 1.5 || current.at - previous.at > periodMs * 1.5) return null;
    const point: RuntimePoint = {
      spanMs, cpuPct: (current.cpuUs - previous.cpuUs) / (10 * spanMs),
      gcCount: null, majorCount: null, gcMs: null, gcPct: null,
    };
    if (current.gcCount !== null && previous.gcCount !== null && current.majorCount !== null && previous.majorCount !== null
      && current.gcMs !== null && previous.gcMs !== null) {
      const gcCount = current.gcCount - previous.gcCount, majorCount = current.majorCount - previous.majorCount;
      const gcMs = current.gcMs - previous.gcMs;
      if (majorCount >= 0 && gcCount >= majorCount && gcMs >= 0) {
        Object.assign(point, { gcCount, majorCount, gcMs, gcPct: gcMs * 100 / spanMs });
      }
    }
    return point;
  };
}
