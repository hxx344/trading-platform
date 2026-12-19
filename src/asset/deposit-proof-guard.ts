// Shared rate-window, bounded idle-slot eviction, and unhandled-rejection-safe singleflight helpers
// for Gate, Binance, and Bitget deposit-proof sources.

export const MAX_DEPOSIT_CACHE_SLOTS = 256;
export const MAX_DEPOSIT_JOB_WAITERS = 16;

/** Sliding-window rate limiter returning true and recording `at` when within `maxPerWindow`. */
export function createDepositRateWindow(maxPerWindow: number, windowMs = 1000): (at: number) => boolean {
  const recent: number[] = [];
  return (at: number): boolean => {
    while (recent.length > 0 && at - recent[0]! >= windowMs) recent.shift();
    if (recent.length >= maxPerWindow) return false;
    recent.push(at);
    return true;
  };
}

/** Inserts or keeps `key` in `map`, evicting the oldest idle entry when `map.size >= maxSlots`. */
export function ensureBoundedDepositSlot<V>(
  map: Map<string, V>,
  key: string,
  create: () => NoInfer<V>,
  isIdle: (value: NoInfer<V>) => boolean,
  invalid: () => Error,
  maxSlots = MAX_DEPOSIT_CACHE_SLOTS,
): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  if (map.size >= maxSlots) {
    let victimKey: string | undefined;
    for (const [k, v] of map) {
      if (isIdle(v)) {
        victimKey = k;
        break;
      }
    }
    if (victimKey === undefined) throw invalid();
    map.delete(victimKey);
  }
  const created = create();
  map.set(key, created);
  return created;
}

/** Silences standalone background rejection on a shared singleflight promise when waiters abort or exceed cap. */
export function detachSharedWork<T>(work: Promise<T>): Promise<T> {
  work.catch(() => {});
  return work;
}
