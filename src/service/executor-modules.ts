import type { RunContext } from '../runtime.ts';
import type { ServiceViews } from '../http.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import type { ServiceConfig } from './config.ts';
import type { ModuleProbes } from './module-guard.ts';
import type { ModuleHttp } from './module-routes.ts';
import { SWITCH_KEYS } from './module-switch.ts';
import { newsHttp, newsLoop, newsViews, type NewsHolder } from './news.ts';
import { createVarScreenerModule, varScreenerHttp } from './var-screener.ts';

interface ExecutorModule {
  http?: ModuleHttp;
  /** Existing API families keep their typed views and handlers. */
  views?: ServiceViews;
  run?(context: RunContext): Promise<void> | readonly Promise<void>[];
  beginStop?(): void;
  busy?(): string[];
}

/** Statically wired modules follow the executor's request and shutdown boundaries. */
export function assembleExecutorModules(manifest: Record<string, ExecutorModule | undefined>) {
  const mounted = Object.values(manifest).filter(module => module !== undefined);
  const views: ServiceViews = {};
  const moduleHttp: ModuleHttp[] = [];
  for (const module of mounted) {
    Object.assign(views, module.views);
    if (module.http) moduleHttp.push(module.http);
  }
  views.moduleHttp = moduleHttp;
  const probes: ModuleProbes = {};
  for (const key of SWITCH_KEYS) {
    const module = manifest[key];
    if (module?.busy) probes[key] = module.busy.bind(module);
  }
  return {
    views,
    probes,
    run(context: RunContext): Promise<void>[] {
      return mounted.flatMap(module => module.run?.(context) ?? []);
    },
    beginStop() {
      for (const module of mounted) module.beginStop?.();
    },
  };
}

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
  const modules = {
    news: {
      http: newsHttp(() => newsView),
      run: newsOptions ? (context: RunContext) => newsLoop(holder, newsOptions, context) : undefined,
    },
    varScreener: {
      http: varScreenerHttp(() => screener?.views),
      run: screener?.run,
    },
  } satisfies Record<string, ExecutorModule>;
  return {
    modules,
    varDirectory: screener && { listingDetail: screener.listingDetail, nativeBases: screener.nativeBases },
  };
}
