import type { OwnedCapabilityDeclaration } from '../module-capabilities.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import { createBookOperations } from './books.ts';
import { createDeribitIvData } from './deribit-iv-data.ts';
import { createFundingRankingData } from './funding-ranking-data.ts';
import { bindMarketOperations } from './module-capabilities.ts';
import { createMonitorData } from './monitor-data.ts';
import { createOptionData } from './options-data.ts';
import { createNewsOperations, createVarScreenerOperations } from './observer-data.ts';
import type { MarketOperations } from './protocol.ts';
import { createVenueFeeds } from './venue-feeds.ts';

const readGroup = { owner: 'market', capabilities: { call: 'required' } } as const;
const feedGroup = { owner: 'market', capabilities: { call: 'required', stream: 'required', close: 'required' } } as const;
const marketModules = {
  books: readGroup,
  options: readGroup,
  deribitIv: readGroup,
  fundingRanking: { owner: 'market', capabilities: { call: 'required', close: 'required' } },
  monitor: feedGroup,
  news: feedGroup,
  varScreener: feedGroup,
  ondo: feedGroup,
  crossex: feedGroup,
} as const satisfies Record<string, OwnedCapabilityDeclaration<keyof MarketOperations>>;

/** Static IPC groups. Ranking shares the monitor feed, and both venue groups share one adapter. */
export function createMarketModules(
  directory: string | undefined,
  observers: { news?: NewsOptions; varScreener?: VarScreenerOptions } = {},
): Readonly<Record<string, MarketOperations>> {
  const books = bindMarketOperations('books', marketModules.books, createBookOperations());
  const options = bindMarketOperations('options', marketModules.options, createOptionData());
  const deribitIv = bindMarketOperations('deribitIv', marketModules.deribitIv, createDeribitIvData());
  const { fundingFeed, screenerFunding, ...monitorBindings } = createMonitorData();
  const monitor = bindMarketOperations('monitor', marketModules.monitor, monitorBindings);
  const fundingRanking = bindMarketOperations('fundingRanking', marketModules.fundingRanking,
    createFundingRankingData({ feed: fundingFeed, directory }));
  const news = bindMarketOperations('news', marketModules.news, createNewsOperations(observers.news));
  const varScreener = bindMarketOperations('varScreener', marketModules.varScreener,
    createVarScreenerOperations(directory, { externalFunding: () => screenerFunding, ...observers.varScreener }));
  const venues = createVenueFeeds();
  const ondo = bindMarketOperations('ondo', marketModules.ondo, venues);
  const crossex = bindMarketOperations('crossex', marketModules.crossex, venues);
  return { books, options, deribitIv, fundingRanking, monitor, news, varScreener, ondo, crossex };
}
