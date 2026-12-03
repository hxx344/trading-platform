import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunContext } from '../runtime.ts';
import { createVarScreenerFeed, MAX_STATS_RETRY_MS, type VarScreenerFeed, type VarScreenerOptions } from '../var-screener/feed.ts';
import type { VarScreenerView } from '../var-screener/model.ts';
import { readBounded } from './handoff-file.ts';

export interface VarScreenerViews {
  view(options?: { touch?: boolean }): VarScreenerView | null;
  setWatch(symbols: readonly string[]): { watching: string[]; limit: number } | null;
}

/** A restart must respect a confirmed public REST Retry-After. Market data is always reacquired. */
function openStatsCooldown(dir: string, now: number, log: (line: string) => void) {
  const path = join(dir, 'var-screener-retry-at');
  let until = 0;
  try {
    const value = readBounded(path, 32);
    if (value !== null) {
      const deadline = Number(value.trim());
      if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(deadline) || deadline > now + MAX_STATS_RETRY_MS) {
        throw new Error('截止时间无效');
      }
      if (deadline > now) until = deadline;
    }
  } catch (error) { log(`Var 统计限流检查点读取失败：${error instanceof Error ? error.message : String(error)}`); }
  return {
    until,
    save(deadline: number) {
      const temp = path + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, String(deadline) + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
      } catch (error) {
        try { rmSync(temp, { force: true }); } catch { /* The next attempt uses a new temporary file. */ }
        log(`Var 统计限流检查点保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** Construction only exposes capabilities. The service starts the collector after taking ownership. */
export function createVarScreenerModule(options: VarScreenerOptions, dir?: string) {
  let feed: VarScreenerFeed | null = null;
  const views: VarScreenerViews = {
    view: query => feed?.view(query) ?? null,
    setWatch: symbols => feed?.setWatch(symbols) ?? null,
  };
  return {
    views,
    listingDetail: (base: string) => feed?.listingDetail(base) ?? null,
    nativeBases: () => feed?.nativeBases() ?? null,
    async run(context: Pick<RunContext, 'stopped' | 'pause'>): Promise<void> {
      if (context.stopped()) return;
      if (feed) throw new Error('Var 标的筛选采集已启动');
      const log = options.log ?? (line => process.stderr.write(`${line}\n`));
      const cooldown = dir ? openStatsCooldown(dir, (options.now ?? Date.now)(), log) : undefined;
      const active = createVarScreenerFeed(options, cooldown);
      feed = active;
      try {
        while (!context.stopped()) await context.pause(60_000);
      } finally {
        feed = null;
        active.close();
      }
    },
  };
}
