// 跨所资金费套利监控（fundingArb）独立监控服务封装（docs/funding-arb.md）。
import type { FeishuCard } from './feishu-card.ts';
import {
  createFundingArbFeed,
  type FundingArbFeedOptions,
  type FundingArbLoopContext,
} from '../funding-arb/feed.ts';
import type { FundingArbViews } from '../funding-arb/http.ts';

export type FundingArbServiceOptions = Omit<FundingArbFeedOptions, 'dir' | 'log'>;

export interface FundingArbServiceHooks {
  log: (line: string) => void;
  monitorRobotName?: string | null;
  monitorOutboxAvailable?: boolean;
  monitorNotify?: FundingArbFeedOptions['alertNotify'];
  monitorSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface FundingArbManager {
  historyUsage(): { hydrating: boolean; series: number };
  views: FundingArbViews;
  loop(context: FundingArbLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openFundingArb(
  dir: string,
  options: FundingArbServiceOptions,
  hooks: FundingArbServiceHooks,
): FundingArbManager {
  const feed = createFundingArbFeed({
    dir,
    log: hooks.log,
    alertRobotName: hooks.monitorRobotName ?? null,
    alertOutboxAvailable: hooks.monitorOutboxAvailable,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    ...options,
  });

  return {
    historyUsage: feed.historyUsage,
    views: {
      fundingIssues: feed.fundingIssues,
      retryFunding: feed.retryFunding,
      state: (query, opts) => feed.stateView(query, opts),
      overviewStatus: () => feed.overviewStatus(),
      detail: (assetKey, opts) => feed.detailView(assetKey, opts),
      refresh: signal => feed.refreshNow(signal),
      saveWatchlist: input => feed.saveWatchlist(input),
      deleteWatchlist: id => feed.deleteWatchlist(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
