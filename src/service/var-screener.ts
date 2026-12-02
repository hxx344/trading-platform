// Var 标的筛选在服务里的接线（docs/var-screener.md）：后台循环开着时采集公开统计与市场状态，停服时关掉；
// 页面读 GET /api/var-screener 与同步关注列表 POST /api/var-screener/watch。
import { createVarScreenerFeed, type VarScreenerFeed, type VarScreenerOptions } from '../var-screener/feed.ts';
import type { VarScreenerView } from '../var-screener/model.ts';

/** 后台循环开始前 feed 为 null，接口答 503。 */
export interface VarScreenerHolder {
  feed: VarScreenerFeed | null;
}

export interface VarScreenerViews {
  view(options?: { touch?: boolean }): VarScreenerView | null;
  setWatch(symbols: readonly string[]): { watching: string[]; limit: number } | null;
}

export function varScreenerViews(holder: VarScreenerHolder): VarScreenerViews {
  return {
    view: options => holder.feed?.view(options) ?? null,
    setWatch: symbols => holder.feed?.setWatch(symbols) ?? null,
  };
}

export async function varScreenerLoop(
  holder: VarScreenerHolder,
  options: VarScreenerOptions,
  context: { stopped(): boolean; pause(ms: number): Promise<void> },
): Promise<void> {
  if (context.stopped()) return;
  holder.feed = createVarScreenerFeed(options);
  try {
    while (!context.stopped()) await context.pause(60_000);
  } finally {
    holder.feed.close();
  }
}
