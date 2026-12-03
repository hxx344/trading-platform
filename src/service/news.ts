// Standalone EQN collector and route compatibility for tests and previews.
import { createNewsFeed, type NewsFeed, type NewsOptions } from '../news/feed.ts';

export { newsHttp, type NewsViews } from './observer-http.ts';

/** 后台循环开始前 feed 为 null，接口答 503。 */
export interface NewsHolder { feed: NewsFeed | null }

export function newsViews(holder: NewsHolder) {
  return { flash: () => holder.feed?.flash() ?? null, moves: () => holder.feed?.moves() ?? null };
}

export async function newsLoop(holder: NewsHolder, options: NewsOptions, context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
  if (context.stopped()) return;
  const feed = createNewsFeed(options);
  holder.feed = feed;
  try { while (!context.stopped()) await context.pause(60_000); }
  finally { holder.feed = null; feed.close(); }
}
