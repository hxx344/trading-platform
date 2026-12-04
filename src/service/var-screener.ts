// Standalone Var collector and route compatibility for tests and previews.
import type { VarFundingStatsQuery, VarViewQuery } from '../market/observer-protocol.ts';
import type { RunContext } from '../runtime.ts';
import { openStatsCooldown } from '../var-screener/cooldown.ts';
import { createVarScreenerFeed, type VarScreenerFeed, type VarScreenerOptions } from '../var-screener/feed.ts';
import type { FundingHistoryHours } from '../var-screener/model.ts';
import { filterVarScreenerView } from '../var-screener/view.ts';
import type { VarScreenerViews } from './observer-http.ts';

export { varScreenerHttp, type VarScreenerViews } from './observer-http.ts';

/** Construction only exposes capabilities. The service starts the collector after taking ownership. */
export function createVarScreenerModule(options: VarScreenerOptions, dir?: string) {
  let feed: VarScreenerFeed | null = null;
  const views = {
    view(query?: Partial<VarViewQuery>) {
      const raw = feed?.view(query);
      return raw ? filterVarScreenerView(raw, query) : null;
    },
    setWatch: symbols => feed?.setWatch(symbols) ?? null,
    fundingStats: (query: VarFundingStatsQuery) => feed?.fundingStats(query.window, { venue: query.venue, sufficientOnly: query.sufficientOnly }) ?? null,
    fundingHistory: (symbol: string, venue: string, hours: FundingHistoryHours) => feed?.fundingHistory(symbol, venue, hours) ?? null,
  } satisfies VarScreenerViews;
  return {
    views,
    listingDetail: (base: string) => feed?.listingDetail(base) ?? null,
    nativeBases: () => feed?.nativeBases() ?? null,
    async run(context: Pick<RunContext, 'stopped' | 'pause'>): Promise<void> {
      if (context.stopped()) return;
      if (feed) throw new Error('Var 标的筛选采集已启动');
      const cooldown = openStatsCooldown(dir, options.now ?? Date.now, options.log);
      const active = createVarScreenerFeed({ dir, ...options }, cooldown);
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
