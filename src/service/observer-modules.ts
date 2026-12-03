import type { ExecutorModule, RunContext } from '../executor-module.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import type { ServiceConfig } from './config.ts';
import { newsHttp, newsLoop, newsViews, type NewsHolder } from './news.ts';
import { createVarScreenerModule, varScreenerHttp } from './var-screener.ts';

interface ObserverOptions {
  config: Pick<ServiceConfig, 'news' | 'varScreener'>;
  dir: string;
  news?: NewsOptions;
  varScreener?: VarScreenerOptions;
  externalFunding: NonNullable<VarScreenerOptions['externalFunding']>;
}

/** The observers are constructed before trading wiring. They do not receive an executor, credentials or a store. */
export function prepareObserverModules({ config, dir, news, varScreener, externalFunding }: ObserverOptions) {
  const newsOptions = config.news === false ? undefined : news;
  const holder: NewsHolder = { feed: null };
  const newsView = newsOptions ? newsViews(holder) : undefined;
  const screener = config.varScreener !== false && varScreener
    ? createVarScreenerModule({ externalFunding, ...varScreener }, dir)
    : undefined;
  const newsRoutes = newsHttp(() => newsView);
  const screenerRoutes = varScreenerHttp(() => screener?.views);
  const modules = {
    news: {
      configKey: 'news', switchKey: 'news',
      http: newsRoutes,
      shell: { key: 'news', enabled: () => newsRoutes.enabled() },
      run: newsOptions ? (context: RunContext) => newsLoop(holder, newsOptions, context) : undefined,
    },
    varScreener: {
      configKey: 'varScreener', switchKey: 'varScreener',
      http: screenerRoutes,
      shell: { key: 'varScreener', enabled: () => screenerRoutes.enabled() || undefined },
      run: screener?.run,
    },
  } satisfies Record<string, ExecutorModule>;
  return {
    modules,
    varDirectory: screener && { listingDetail: screener.listingDetail, nativeBases: screener.nativeBases },
  };
}
