// Cap Pendle YT-stcUSD 独立监控服务封装（docs/cap-yt.md）。
import { createCapYtFeed, type CapYtFeedOptions, type CapYtLoopContext } from '../cap-yt/feed.ts';
import type { CapYtViews } from '../cap-yt/http.ts';
import type { EvmCapRewardsRead } from '../asset/evm-wallets.ts';
import type { FeishuCard } from './feishu-card.ts';

export type CapYtServiceOptions = Omit<CapYtFeedOptions, 'dir' | 'log'>;

export interface CapYtServiceHooks {
  log: (line: string) => void;
  monitorRobotName?: string | null;
  monitorNotify?: (text: string, card?: FeishuCard) => boolean;
  monitorSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface CapYtManager {
  views: CapYtViews;
  /** Each asset EVM wallet's accrued `$CAP` (live extrapolated) and the CAP price, for the asset ledger; null before any Cap read. */
  capRewards(): EvmCapRewardsRead | null;
  loop(context: CapYtLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openCapYt(dir: string, options: CapYtServiceOptions, hooks: CapYtServiceHooks): CapYtManager {
  const feed = createCapYtFeed({
    dir,
    log: hooks.log,
    alertRobotName: hooks.monitorRobotName ?? null,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    ...options,
  });

  return {
    views: {
      view: opts => feed.view(opts),
      overviewStatus: () => feed.overviewStatus(),
      history: (range, signal, opts) => feed.history(range, signal, opts),
      refresh: signal => feed.refreshNow(signal),
      saveCostBasis: (walletId, costUsd) => feed.saveCostBasis(walletId, costUsd),
      saveManualHedge: input => feed.saveManualHedge(input),
      deleteManualHedge: id => feed.deleteManualHedge(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    },
    capRewards: () => {
      const snapshot = feed.view({ touch: false });
      // Only while the last Cap API read succeeded: a failed one freezes the holdings, and extrapolating them would drift.
      if (snapshot.stale || !snapshot.sources.asset.ok) return null;
      return {
        wallets: snapshot.wallets.filter(w => !w.error && !w.unreadable).map(w => ({ id: w.walletId, accruedCap: w.accruedCap })),
        priceUsd: snapshot.market.capPriceUsd,
        at: snapshot.generatedAt,
      };
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
