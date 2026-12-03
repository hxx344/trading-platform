import type { ExecutorModule, RunContext } from '../executor-module.ts';
import type { ServiceViews } from '../http.ts';
import type { ShellView } from '../shell-view.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import type { ServiceConfig } from './config.ts';
import type { ModuleProbes } from './module-guard.ts';
import { registerModuleHttp, type ModuleHttp } from '../module-routes.ts';
import { MODULE_CONFIG } from './module-config.ts';
import { SWITCH_KEYS, type SwitchKey } from './module-switch.ts';
import { newsHttp, newsLoop, newsViews, type NewsHolder } from './news.ts';
import { createVarScreenerModule, varScreenerHttp } from './var-screener.ts';

interface LegacyExecutorModule extends ExecutorModule {
  /** Existing API families keep their typed views until their descriptors are mounted. */
  views?: Pick<ServiceViews, 'oil' | 'hynix' | 'goldoil' | 'nativeSpread' | 'monitor' | 'asset' |
    'options' | 'crossex' | 'ondo' | 'varlighter' | 'mev' | 'fundingbook' | 'asterUnwind'>;
}

/** Statically wired modules follow the executor's request and shutdown boundaries. */
export type ExecutorModuleManifest = Readonly<Record<string, LegacyExecutorModule | undefined>>;

export function assembleExecutorModules(manifest: ExecutorModuleManifest) {
  const mounted: [string, ExecutorModule][] = [];
  const views: ServiceViews = {};
  const moduleHttp: ModuleHttp[] = [];
  const probes: ModuleProbes = {};
  const switchOwners = new Set<SwitchKey>();
  const shellFlags = new Map<keyof ShellView['modules'], () => boolean | undefined>();
  let monitorShell: (() => ShellView['monitor']) | undefined;
  for (const [key, module] of Object.entries(manifest)) {
    if (!module) continue;
    mounted.push([key, module]);
    if (module.views) {
      for (const view of Object.keys(module.views)) {
        if (Object.hasOwn(views, view)) throw new Error(`重复的模块视图：${view}`);
      }
      Object.assign(views, module.views);
    }
    if (module.http) moduleHttp.push(module.http);
  }
  const http = registerModuleHttp(moduleHttp);
  for (const [key, module] of mounted) {
    if (module.configKey !== undefined && !MODULE_CONFIG.some(entry => entry.key === module.configKey)) {
      throw new Error(`未知的模块配置键：${module.configKey}`);
    }
    if (module.switchKey !== undefined && !SWITCH_KEYS.includes(module.switchKey)) {
      throw new Error(`未知的模块开关键：${module.switchKey}`);
    }
    if (module.shell && 'key' in module.shell) {
      const flag = module.shell;
      if (shellFlags.has(flag.key)) throw new Error(`重复的模块页面标志：${flag.key}`);
      shellFlags.set(flag.key, flag.enabled ? flag.enabled.bind(flag) : () => true);
    } else if (module.shell) {
      if (monitorShell) throw new Error('重复的行情监控页面范围');
      monitorShell = module.shell.monitor.bind(module.shell);
    }
    const switchKey = module.switchKey ?? (module.busy ? SWITCH_KEYS.find(valid => valid === key) : undefined);
    if (module.busy && switchKey === undefined) throw new Error(`停用检查对应未知模块：${key}`);
    if (switchKey !== undefined) {
      if (module.configKey !== undefined && module.configKey !== switchKey) throw new Error(`模块配置和开关键不一致：${key}`);
      if (switchOwners.has(switchKey)) throw new Error(`重复的模块开关：${switchKey}`);
      switchOwners.add(switchKey);
      if (module.busy) probes[switchKey] = module.busy.bind(module);
    }
  }
  views.moduleHttp = http;
  return {
    views,
    http,
    probes,
    shell(): { modules: Partial<ShellView['modules']>; monitor: ShellView['monitor'] } {
      const flags: Partial<ShellView['modules']> = {};
      for (const [key, enabled] of shellFlags) {
        const value = enabled();
        if (value !== undefined) flags[key] = value;
      }
      return { modules: flags, monitor: monitorShell?.() ?? null };
    },
    run(context: RunContext): Promise<void>[] {
      return mounted.flatMap(([, module]) => module.run?.(context) ?? []);
    },
    beginStop() {
      for (const [, module] of mounted) module.beginStop?.();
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
