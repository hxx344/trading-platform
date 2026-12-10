// Cap Pendle YT-stcUSD 独立监控服务封装（docs/cap-yt.md）。
import { createCapYtFeed, type CapYtFeedOptions, type CapYtLoopContext } from '../cap-yt/feed.ts';
import type { CapYtViews } from '../cap-yt/http.ts';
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
      history: (range, signal) => feed.history(range, signal),
      refresh: signal => feed.refreshNow(signal),
      saveCostBasis: (walletId, costUsd) => feed.saveCostBasis(walletId, costUsd),
      saveManualHedge: input => feed.saveManualHedge(input),
      deleteManualHedge: id => feed.deleteManualHedge(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
