// EQN 快讯在服务里的接线（docs/news.md）：后台循环开着时连推送、按需轮询，停服时关掉；页面读 /api/news 与 /api/news/moves。
import { ContractError } from '../contracts.ts';
import { readTokenNewsView } from '../read-token.ts';
import type { ModuleHttp } from './module-routes.ts';
import { createNewsFeed, type FlashView, type MovesView, type NewsFeed, type NewsOptions } from '../news/feed.ts';

/** 后台循环开始前 feed 为 null，接口答 503。 */
export interface NewsHolder { feed: NewsFeed | null }

export interface NewsViews { flash(): FlashView | null; moves(): MovesView | null }

export function newsViews(holder: NewsHolder): NewsViews {
  return { flash: () => holder.feed?.flash() ?? null, moves: () => holder.feed?.moves() ?? null };
}

export function newsHttp(views: () => NewsViews | undefined): ModuleHttp {
  return {
    key: 'news',
    enabled: () => views() !== undefined,
    routes: (['/api/news', '/api/news/moves'] as const).map(path => ({
      method: 'GET',
      path,
      handle({ access }) {
        const current = views();
        if (!current) throw new ContractError(404, 'not_found', '本服务没有开启 EQN 快讯');
        const view = path === '/api/news' ? current.flash() : current.moves();
        if (!view) throw new ContractError(503, 'not_ready', 'EQN 快讯正在启动');
        return { status: 200, body: access === 'read-token' ? readTokenNewsView(view) : view };
      },
    })),
  };
}

export async function newsLoop(holder: NewsHolder, options: NewsOptions, context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
  if (context.stopped()) return;
  const feed = createNewsFeed(options);
  holder.feed = feed;
  try { while (!context.stopped()) await context.pause(60_000); }
  finally { holder.feed = null; feed.close(); }
}
