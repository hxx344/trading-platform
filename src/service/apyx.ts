// Apyx 独立监控模块接入执行服务（docs/apyx.md）。
// 纯公开只读链上与行情监控，只写独立历史库 apyx.sqlite，不读取任何账户凭据或下单。
import { createApyxFeed, type ApyxFeedOptions, type ApyxLoopContext } from '../apyx/feed.ts';
import type { ApyxViews } from '../apyx/http.ts';

export type ApyxServiceOptions = Omit<ApyxFeedOptions, 'dir' | 'log'>;

interface Hooks {
  log: (line: string) => void;
}

export interface ApyxManager {
  views: ApyxViews;
  loop(context: ApyxLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

export function openApyx(dir: string, options: ApyxServiceOptions, hooks: Hooks): ApyxManager {
  const feed = createApyxFeed({ dir, ...options, log: hooks.log });
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    feed.close();
  };
  return {
    views: {
      view: opts => feed.view(opts),
      history: range => feed.history(range),
      refresh: signal => feed.refreshNow(signal),
    },
    shutdown(): void {
      feed.shutdown();
    },
    async loop(context: ApyxLoopContext): Promise<void> {
      try {
        await feed.loop(context);
      } finally {
        close();
      }
    },
    close,
  };
}
