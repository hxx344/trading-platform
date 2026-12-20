// Per-connection admission is advisory. The platform remains authoritative across clients.
const WINDOW = 60_000;
const BULK = /^\/api\/varlighter\/(?:ticks|signals|samples)(?:\?|$)/;
export const MAX_PAUSE_SECONDS = 300;
interface Bucket { capacity: number; recent: number[]; resumeAt: number }

export function parseRetryAfterSeconds(header: string | null | undefined, nowMs: number = Date.now(), fallback = 5): number {
  if (!header) return fallback;
  const trimmed = header.trim();
  if (!trimmed) return fallback;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(MAX_PAUSE_SECONDS, Math.max(1, Math.ceil(parsed))) : fallback;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - nowMs) / 1000);
    return delta > 0 ? Math.min(MAX_PAUSE_SECONDS, delta) : 1;
  }
  return fallback;
}

export function requestBudget(now: () => number = Date.now) {
  const bucket = (): Bucket => ({ capacity: 0, recent: [], resumeAt: 0 });
  const normal = bucket(), bulk = bucket();
  function trim(group: Bucket, time: number) {
    while (group.recent.length && group.recent[0] <= time - WINDOW) group.recent.shift();
  }
  return {
    configure(perMinute: unknown, bulkPerMinute: unknown) {
      for (const [group, n] of [[normal, perMinute], [bulk, bulkPerMinute]] as const) {
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) group.capacity = Math.min(n, 10_000);
      }
    },
    admit(path: string): number {
      const group = BULK.test(path) ? bulk : normal;
      const time = now();
      trim(group, time);
      const release = group.capacity && group.recent.length >= group.capacity ? group.recent[0] + WINDOW : 0;
      const wait = Math.max(group.resumeAt, release) - time;
      if (wait > 0) return Math.ceil(wait / 1000);
      if (group.capacity || path === '/api/read-token/self') {
        if (group.recent.length < 10_000) group.recent.push(time);
      }
      return 0;
    },
    pause(path: string, seconds: number) {
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const group = BULK.test(path) ? bulk : normal;
      group.resumeAt = Math.max(group.resumeAt, now() + Math.min(MAX_PAUSE_SECONDS, seconds) * 1000);
    },
    // Leave room for drill-downs. A full 13-source snapshot at 120/min reuses reads for 9s.
    reuseMs(sources: number) {
      if (!normal.capacity) return 5000;
      trim(normal, now());
      const pressure = normal.recent.length / normal.capacity;
      const fraction = pressure >= 0.85 ? 0.35 : 0.75;
      return Math.min(20_000, Math.max(5000, Math.ceil(sources * 60 / (normal.capacity * fraction)) * 1000));
    },
  };
}
