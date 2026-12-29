// 币种阶段与见顶见底研判（tokenRegime）独立监控服务封装（docs/token-regime.md）。
import type { FeishuCard } from './feishu-card.ts';
import {
  createTokenRegimeFeed,
  type TokenRegimeFeedOptions,
  type TokenRegimeLoopContext,
  type TokenRegimeMarketMetricsSnapshot,
} from '../token-regime/feed.ts';
import type { TokenRegimeViews } from '../token-regime/http.ts';

export type TokenRegimeServiceOptions = Omit<TokenRegimeFeedOptions, 'dir' | 'log'>;

export interface TokenRegimeServiceHooks {
  log: (line: string) => void;
  monitorRobotName?: string | null;
  monitorOutboxAvailable?: boolean;
  monitorNotify?: TokenRegimeFeedOptions['alertNotify'];
  monitorSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface TokenRegimeManager {
  radarUsage(): { symbols: number; points: number; bytes: number };
  peekMarketMetrics(at?: number): TokenRegimeMarketMetricsSnapshot;
  views: TokenRegimeViews;
  loop(context: TokenRegimeLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openTokenRegime(
  dir: string,
  options: TokenRegimeServiceOptions,
  hooks: TokenRegimeServiceHooks,
): TokenRegimeManager {
  const feed = createTokenRegimeFeed({
    dir,
    log: hooks.log,
    alertRobotName: hooks.monitorRobotName ?? null,
    alertOutboxAvailable: hooks.monitorOutboxAvailable,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    ...options,
  });

  return {
    radarUsage: feed.radarUsage,
    peekMarketMetrics: at => feed.peekMarketMetrics(at),
    views: {
      state: opts => feed.stateView(opts),
      overviewStatus: () => feed.overviewStatus(),
      detail: (id, range, interval, opts) => feed.detailView(id, range, interval, opts),
      alphaControl: (query, opts) => feed.alphaControlView(query, opts),
      refreshAlphaControl: (input, signal) => feed.refreshAlphaControl(input, signal),
      search: (query, signal) => feed.searchCandidates(query, signal),
      refresh: (tokenId, signal) => feed.refreshNow(tokenId, signal),
      saveWatchedToken: input => feed.saveWatchedToken(input),
      deleteWatchedToken: id => feed.deleteWatchedToken(id),
      saveAddressTag: input => feed.saveAddressTag(input),
      deleteAddressTag: (chainId, address, tokenId) => feed.deleteAddressTag(chainId, address, tokenId),
      saveUnlockEvent: input => feed.saveUnlockEvent(input),
      deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    },
    loop: context => feed.loop(context),
    shutdown: () => feed.shutdown(),
    close: () => feed.close(),
  };
}
