import type { RunContext } from '../runtime.ts';
import type { ServiceViews } from '../http.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import type { ServiceConfig } from './config.ts';
import type { ModuleProbes } from './module-guard.ts';
import { registerModuleHttp, type ModuleHttp } from './module-routes.ts';
import { MODULE_CONFIG } from './module-config.ts';
import { SWITCH_KEYS, type SwitchKey } from './module-switch.ts';
import { newsHttp, newsLoop, newsViews, type NewsHolder } from './news.ts';
import { createVarScreenerModule, varScreenerHttp } from './var-screener.ts';

export interface ExecutorModule {
  http?: ModuleHttp;
  configKey?: (typeof MODULE_CONFIG)[number]['key'];
  switchKey?: SwitchKey;
  /** Existing API families keep their typed views and handlers. */
  views?: Pick<ServiceViews, 'oil' | 'hynix' | 'goldoil' | 'nativeSpread' | 'monitor' | 'asset' |
    'options' | 'crossex' | 'ondo' | 'varlighter' | 'mev' | 'fundingbook' | 'asterUnwind'>;
  run?(context: RunContext): Promise<void> | readonly Promise<void>[];
  beginStop?(): void;
  busy?(): string[];
}

/** Statically wired modules follow the executor's request and shutdown boundaries. */
export type ExecutorModuleManifest = Readonly<Record<string, ExecutorModule | undefined>>;

export function assembleExecutorModules(manifest: ExecutorModuleManifest) {
  const mounted: ExecutorModule[] = [];
  const views: ServiceViews = {};
  const moduleHttp: ModuleHttp[] = [];
  const probes: ModuleProbes = {};
  const switchOwners = new Set<SwitchKey>();
  for (const [key, module] of Object.entries(manifest)) {
    if (!module) continue;
    if (module.configKey !== undefined && !MODULE_CONFIG.some(entry => entry.key === module.configKey)) {
      throw new Error(`未知的模块配置键：${module.configKey}`);
    }
    if (module.switchKey !== undefined) {
      if (!SWITCH_KEYS.includes(module.switchKey)) throw new Error(`未知的模块开关键：${module.switchKey}`);
      if (module.configKey !== undefined && module.configKey !== module.switchKey) {
        throw new Error(`模块配置和开关键不一致：${key}`);
      }
    }
    mounted.push(module);
    if (module.views) {
      for (const view of Object.keys(module.views)) {
        if (Object.hasOwn(views, view)) throw new Error(`重复的模块视图：${view}`);
      }
      Object.assign(views, module.views);
    }
    if (module.http) moduleHttp.push(module.http);
    const switchKey = module.switchKey ?? (module.busy ? SWITCH_KEYS.find(valid => valid === key) : undefined);
    if (module.busy && switchKey === undefined) throw new Error(`停用检查对应未知模块：${key}`);
    if (switchKey !== undefined) {
      if (switchOwners.has(switchKey)) throw new Error(`重复的模块开关：${switchKey}`);
      switchOwners.add(switchKey);
      if (module.busy) probes[switchKey] = module.busy.bind(module);
    }
  }
  views.moduleHttp = registerModuleHttp(moduleHttp);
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
