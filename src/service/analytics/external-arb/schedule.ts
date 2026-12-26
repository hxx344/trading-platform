import type { RunContext } from '../../../executor-module.ts';
import type { SyncCursorRecord } from './types.ts';

const INTERVAL_MS = 10 * 60_000;
const SOURCES = ['hyperliquid', 'binance', 'lighter', 'ethereum'] as const;
export type SyncSource = typeof SOURCES[number];
export const ALL_SOURCES: ReadonlySet<SyncSource> = new Set(SOURCES);

export function isCalibrationStreamKey(streamKey: string): boolean {
  return streamKey.startsWith('hl:calibration:') || streamKey.startsWith('lighter:pnl:')
    || streamKey.startsWith('variational:');
}

// 单个来源限流时，其他来源仍按自己的时刻采集。只保存调度时间，不持有账户或凭据。
export class AutoSyncSchedule {
  private readonly slots = SOURCES.map(source => ({ source, due: 0, failures: 0 }));
  private running = false;

  view() {
    if (!this.running) return undefined;
    return {
      nextAt: Math.min(...this.slots.map(s => s.due)) || null,
      retrying: this.slots.some(s => s.failures > 0),
    };
  }

  async run(
    context: RunContext,
    signal: AbortSignal,
    now: () => number,
    blockedUntil: () => number,
    sync: (sources: ReadonlySet<SyncSource>) => Promise<Map<SyncSource, number> | null>,
  ): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!context.stopped() && !signal.aborted) {
        const started = now();
        const wait = Math.max(blockedUntil(), Math.min(...this.slots.map(s => s.due))) - started;
        if (wait > 0) {
          await context.pause(Math.min(wait, INTERVAL_MS), signal);
          continue;
        }
        const due = this.slots.filter(slot => slot.due <= started);
        const failures = await sync(new Set(due.map(s => s.source)));
        if (!failures) continue; // 手动任务结束，重新检查冷却与到期来源。
        for (const slot of due) {
          const cooldown = failures.get(slot.source);
          if (cooldown === undefined) {
            slot.failures = 0;
            slot.due = started + INTERVAL_MS;
          } else {
            const delay = Math.min(INTERVAL_MS, 60_000 * 2 ** Math.min(slot.failures, 4));
            slot.failures++;
            slot.due = Math.max(cooldown, now() + delay);
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

// 各采集器会自行捕获接口错误并落库，Promise 正常完成并不代表所有流都成功。
export function recordStreamFailures(
  failed: Map<SyncSource, number>, streams: SyncCursorRecord[], started: number,
): void {
  for (const stream of streams) {
    if (stream.lastAttemptAt < started) continue;
    // 反赌狗校准流自带 30 分钟刷新门槛与冷却，不得触发来源级退避，以免放大成交与资金费增量的重读。
    if (isCalibrationStreamKey(stream.streamKey)) continue;
    if (stream.status !== 'error' && stream.status !== 'rate_limited' && stream.status !== 'partial') continue;
    const mapped = stream.venue === 'rh-lighter'
      ? 'lighter'
      : stream.venue === 'variational' || stream.venue === 'bsc'
        ? 'ethereum'
        : stream.venue;
    const source = SOURCES.find(s => s === mapped);
    if (source) failed.set(source, Math.max(failed.get(source) ?? 0, stream.cooldownUntil));
  }
}
