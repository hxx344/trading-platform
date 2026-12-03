import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import { createBookOperations } from './books.ts';
import { createFundingRankingData } from './funding-ranking-data.ts';
import { createMonitorData } from './monitor-data.ts';
import { createOptionData } from './options-data.ts';
import { createNewsOperations, createVarScreenerOperations } from './observer-data.ts';
import type { MarketOperations } from './protocol.ts';
import { createVenueFeeds } from './venue-feeds.ts';

/** Static IPC groups. Ranking shares the monitor feed, and both venue groups share one adapter. */
export function createMarketModules(
  directory: string | undefined,
  observers: { news?: NewsOptions; varScreener?: VarScreenerOptions } = {},
): Readonly<Record<string, MarketOperations>> {
  const venues = createVenueFeeds();
  const monitor = createMonitorData();
  return {
    books: createBookOperations(),
    options: createOptionData(),
    fundingRanking: createFundingRankingData({ feed: monitor.fundingFeed, directory }),
    monitor,
    news: createNewsOperations(observers.news),
    varScreener: createVarScreenerOperations(directory, { externalFunding: () => monitor.screenerFunding, ...observers.varScreener }),
    ondo: venues,
    crossex: venues,
  };
}
