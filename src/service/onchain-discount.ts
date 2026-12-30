// Top 100 链上折价与「砸盘 vs 超发」监控独立服务封装（docs/onchain-discount.md）。
import type { FeishuCard } from './feishu-card.ts';
import {
  createOnchainDiscountFeed,
  type OnchainDiscountFeedOptions,
  type OnchainDiscountLoopContext,
} from '../onchain-discount/feed.ts';
import type { OnchainDiscountViews } from '../onchain-discount/http.ts';

export type OnchainDiscountServiceOptions = Omit<
  OnchainDiscountFeedOptions,
  'dir' | 'log' | 'alertRobotName' | 'alertOutboxAvailable' | 'alertNotify' | 'alertSendTest'
>;

export interface OnchainDiscountServiceHooks {
  readonly log: (line: string) => void;
  readonly monitorRobotName?: string | null;
  readonly monitorOutboxAvailable?: boolean;
  readonly monitorNotify?: OnchainDiscountFeedOptions['alertNotify'];
  readonly monitorSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface OnchainDiscountManager {
  readonly views: OnchainDiscountViews;
  loop(context: OnchainDiscountLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openOnchainDiscount(
  dir: string,
  options: OnchainDiscountServiceOptions,
  hooks: OnchainDiscountServiceHooks,
): OnchainDiscountManager {
  const feed = createOnchainDiscountFeed({
    dir,
    log: hooks.log,
    alertRobotName: hooks.monitorRobotName ?? null,
    alertOutboxAvailable: hooks.monitorOutboxAvailable,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    ...options,
  });

  return {
    views: {
      state: () => feed.stateView(),
      detail: (id, range) => feed.detailView(id, range),
      refresh: (targetId, signal) => feed.refreshNow(targetId, signal),
      setSampling: enabled => feed.setSamplingEnabled(enabled),
      saveTarget: input => feed.saveTarget(input),
      deleteTarget: id => feed.deleteTarget(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
