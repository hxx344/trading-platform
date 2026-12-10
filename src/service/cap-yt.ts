// Cap Pendle YT-stcUSD 独立监控服务封装（docs/cap-yt.md）。
import { createCapYtFeed, type CapYtFeedOptions, type CapYtLoopContext } from '../cap-yt/feed.ts';
import type { CapYtViews } from '../cap-yt/http.ts';

export type CapYtServiceOptions = Omit<CapYtFeedOptions, 'dir' | 'log'>;

export interface CapYtManager {
  views: CapYtViews;
  loop(context: CapYtLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openCapYt(dir: string, options: CapYtServiceOptions, hooks: { log: (line: string) => void }): CapYtManager {
  const feed = createCapYtFeed({
    dir,
    log: hooks.log,
    ...options,
  });

  return {
    views: {
      view: opts => feed.view(opts),
      history: (range, signal) => feed.history(range, signal),
      refresh: signal => feed.refreshNow(signal),
      saveCostBasis: (walletId, costUsd) => feed.saveCostBasis(walletId, costUsd),
      saveManualHedge: input => feed.saveManualHedge(input),
      deleteManualHedge: id => feed.deleteManualHedge(id),
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
