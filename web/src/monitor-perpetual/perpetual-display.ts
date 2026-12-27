// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-display.ts（提交 c84ba27）。改动：perpetual-types / spreads / fees / fx 的导入指向 src/vendor 的同名文件。
import type { PerpetualSnapshot } from '../../../src/vendor/perpetual-types.ts';

// Stream frames are already coalesced by the collector (normally one per second).
// Pace bursts only, without accelerating the much larger HTTP fallback reads.
export const PERPETUAL_DISPLAY_INTERVAL_MS = 200;
export const PERPETUAL_SNAPSHOT_POLL_MS = 20_000;

/** Keep the latest accumulated frame without delaying first paint or explicit refreshes. */
export function createPerpetualDisplay({ onData, interval = () => PERPETUAL_DISPLAY_INTERVAL_MS, now = () => performance.now(), schedule = (callback, delay) => setTimeout(callback, delay), cancel = timer => clearTimeout(timer as ReturnType<typeof setTimeout>) }: {
  onData: (snapshot: PerpetualSnapshot) => void;
  interval?: () => number;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (timer: unknown) => void;
}) {
  let latest: PerpetualSnapshot | null = null, publishedAt: number | null = null;
  let timer: unknown, stopped = false;
  const clear = () => { if (timer !== undefined) cancel(timer); timer = undefined; };
  const flush = () => {
    clear();
    if (stopped || !latest) return;
    const snapshot = latest;
    latest = null; publishedAt = now();
    onData(snapshot);
  };
  const reset = () => { clear(); latest = null; publishedAt = null; };
  const takePending = (): PerpetualSnapshot | null => {
    clear();
    const pending = latest;
    latest = null;
    return pending;
  };
  return {
    accept(snapshot: PerpetualSnapshot) {
      if (stopped) return;
      latest = snapshot;
      const wait = publishedAt === null ? 0 : interval() - (now() - publishedAt);
      if (wait <= 0) flush();
      else if (timer === undefined) timer = schedule(flush, wait);
    },
    flush,
    reset,
    takePending,
    stop() { stopped = true; reset(); },
  };
}
