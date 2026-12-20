// Copied from project_aggregation modules/asset/lib/refresh-loop.ts at 0014655, unchanged apart from formatting.
type EventSource = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
type RefreshOptions = {
  page: EventSource & { readonly hidden: boolean };
  view: EventSource;
  enabled: () => boolean;
  onActivity: (active: boolean) => void;
  refresh: () => void;
  intervalMs?: number;
  minDelayMs?: number;
  now?: () => number;
};

/** Keep the one-minute sync alive while the page is shown and online; deduct elapsed refresh duration and coalesce overlaps (L049). */
export function startRefreshLoop({
  page,
  view,
  enabled,
  onActivity,
  refresh,
  intervalMs = 60_000,
  minDelayMs = 1_000,
  now = Date.now,
}: RefreshOptions) {
  let active = false;
  let stopped = false;
  let inFlight = false;
  let pendingReconnect = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearScheduled = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = (delayMs: number) => {
    clearScheduled();
    if (stopped || !active) return;
    timer = setTimeout(() => {
      timer = undefined;
      runCycle(false);
    }, Math.max(0, delayMs));
  };

  const finishCycle = (startedAt: number) => {
    inFlight = false;
    if (stopped || !active) {
      pendingReconnect = false;
      return;
    }
    if (pendingReconnect) {
      pendingReconnect = false;
      schedule(minDelayMs);
      return;
    }
    const elapsed = Math.max(0, now() - startedAt);
    schedule(Math.max(minDelayMs, intervalMs - elapsed));
  };

  const runCycle = (isImmediateRestore: boolean) => {
    if (stopped || !active) return;
    clearScheduled();
    if (inFlight) {
      if (isImmediateRestore) pendingReconnect = true;
      return;
    }
    pendingReconnect = false;
    inFlight = true;
    const startedAt = now();
    let result: unknown;
    try {
      result = refresh();
    } catch (error) {
      finishCycle(startedAt);
      throw error;
    }
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined).finally(() => {
        finishCycle(startedAt);
      });
    } else {
      finishCycle(startedAt);
    }
  };

  const synchronize = (event?: Event) => {
    if (stopped) return;
    const previous = active;
    active = enabled();
    onActivity(active);
    if (!active) {
      pendingReconnect = false;
      clearScheduled();
      return;
    }
    const restored = Boolean(
      event && (
        ['focus', 'pageshow', 'online'].includes(event.type)
        || (event.type === 'visibilitychange' && !page.hidden)
      ),
    );
    if (!previous || restored) {
      runCycle(!previous);
    } else if (timer === undefined && !inFlight) {
      schedule(intervalMs);
    }
  };

  page.addEventListener('visibilitychange', synchronize);
  for (const type of ['online', 'offline', 'focus', 'pageshow']) view.addEventListener(type, synchronize);
  synchronize();
  return {
    synchronize,
    stop() {
      stopped = true;
      active = false;
      pendingReconnect = false;
      clearScheduled();
      onActivity(false);
      page.removeEventListener('visibilitychange', synchronize);
      for (const type of ['online', 'offline', 'focus', 'pageshow']) view.removeEventListener(type, synchronize);
    },
  };
}
