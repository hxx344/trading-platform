import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBounded } from '../service/handoff-file.ts';

export const MAX_STATS_RETRY_MS = 120_000;
export const statsRetryAt = (value: unknown, now: number): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > now && value <= now + MAX_STATS_RETRY_MS ? value : 0;

/** Both component versions use the same read format, in their respective private state directories. */
export function openStatsCooldown(dir: string | undefined, now: () => number, log: (line: string) => void = line => process.stderr.write(line + '\n')) {
  const path = dir && join(dir, 'var-screener-retry-at');
  function load(file: string | undefined): number {
    if (!file) return 0;
    try {
      const value = readBounded(file, 32)?.trim();
      if (value !== undefined) {
        const deadline = Number(value), time = now();
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(deadline) || deadline > time + MAX_STATS_RETRY_MS) {
          throw new Error('截止时间无效');
        }
        return statsRetryAt(deadline, time);
      }
    } catch (error) { log('Var 统计限流检查点读取失败：' + (error instanceof Error ? error.message : String(error))); }
    return 0;
  }
  let persisted = load(path);
  // A market-only rollback can publish the checkpoint while this executor is still mirroring IPC.
  let until = Math.max(persisted, load(path && path + '-handoff'));
  return {
    get until() { return statsRetryAt(until, now()); },
    save(deadline: number) {
      const time = now();
      if (!statsRetryAt(deadline, time) || deadline < statsRetryAt(until, time)) return;
      until = deadline;
      if (!path || persisted === deadline) return;
      const temp = path + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, String(until) + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
        persisted = deadline;
      } catch (error) {
        try { rmSync(temp, { force: true }); } catch { /* The next attempt uses a new temporary file. */ }
        log('Var 统计限流检查点保存失败：' + (error instanceof Error ? error.message : String(error)));
      }
    },
  };
}
