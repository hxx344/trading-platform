import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ContractError, exactKeys } from '../contracts.ts';
import type { RunContext } from '../runtime.ts';
import type { ModuleHttp } from './module-routes.ts';
import { createVarScreenerFeed, MAX_STATS_RETRY_MS, type VarScreenerFeed, type VarScreenerOptions } from '../var-screener/feed.ts';
import type { VarScreenerView } from '../var-screener/model.ts';
import { readBounded } from './handoff-file.ts';

export interface VarScreenerViews {
  view(options?: { touch?: boolean }): VarScreenerView | null;
  setWatch(symbols: readonly string[]): { watching: string[]; limit: number } | null;
}

export function varScreenerHttp(views: () => VarScreenerViews | undefined): ModuleHttp {
  const available = (): VarScreenerViews => {
    const view = views();
    if (!view) throw new ContractError(404, 'not_found', '本服务没有开启 Var 标的筛选');
    return view;
  };
  const ready = <T>(view: T | null): T => {
    if (view === null) throw new ContractError(503, 'not_ready', 'Var 标的筛选正在启动');
    return view;
  };
  return {
    key: 'varScreener',
    enabled: () => views() !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/var-screener',
        handle({ url, access }) {
          const view = available();
          const onlyOpen = url.searchParams.get('onlyOpen');
          const compact = url.searchParams.get('compact');
          if (onlyOpen !== null && onlyOpen !== '0' && onlyOpen !== '1') throw new ContractError(400, 'invalid_query', 'onlyOpen 须为 0 或 1');
          if (compact !== null && compact !== '0' && compact !== '1') throw new ContractError(400, 'invalid_query', 'compact 须为 0 或 1');
          const raw = ready(view.view({ touch: access === 'session' }));
          let items = raw.items;
          if (onlyOpen === '1') items = items.filter(item => item.marketStatus !== 'closed');
          if (compact === '1') {
            items = items.map(item => {
              let externalFunding = item.externalFunding;
              if (externalFunding.length > 1) {
                const ref = item.fundingAnnualized ?? 0;
                let best = externalFunding[0]!;
                for (const candidate of externalFunding.slice(1)) {
                  if (Math.abs(candidate.annualized - ref) > Math.abs(best.annualized - ref)) best = candidate;
                }
                externalFunding = [best];
              }
              return { ...item, name: '', externalFunding };
            });
          }
          return { status: 200, body: items === raw.items ? raw : { ...raw, items } };
        },
      },
      {
        method: 'POST',
        path: '/api/var-screener/watch',
        async handle({ readJson }) {
          const view = available();
          const { symbols } = exactKeys(await readJson(), ['symbols']);
          if (
            !Array.isArray(symbols)
            || symbols.length > 20
            || symbols.some(item => typeof item !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/.test(item) || !item.replace(/-(?:PERP|SWAP)$/i, ''))
          ) {
            throw new ContractError(400, 'invalid_symbols', 'symbols 须为最多 20 个标的代码字符串的数组');
          }
          return { status: 200, body: ready(view.setWatch(symbols)) };
        },
      },
    ],
  };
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
