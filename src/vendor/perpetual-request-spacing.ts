import { setTimeout as pause } from 'node:timers/promises';

/** Concurrent history reads share the gap between starts on each host, including after a delayed timer wakes. */
export function createHistoryRequestSpacing(spacingMs: number) {
  const lastStart = new Map<string, number>();
  return async (url: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (spacingMs <= 0) return;
    const host = new URL(url).host;
    for (;;) {
      const now = performance.now(), remaining = (lastStart.get(host) ?? -Infinity) + spacingMs - now;
      if (remaining <= 0) { lastStart.set(host, now); return; }
      try { await pause(Math.ceil(remaining), undefined, { signal }); }
      catch (error) { signal?.throwIfAborted(); throw error; }
      signal?.throwIfAborted();
    }
  };
}
