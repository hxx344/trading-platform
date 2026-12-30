import type { ExecutorModule, ExecutorModuleRegistration, RunContext } from '../executor-module.ts';
import { bindOwnedModuleCapabilities, isModuleCallback } from '../module-capabilities.ts';
import type { ShellView } from '../shell-view.ts';
import { registerModuleHttp, type ModuleHttp, type ModuleHttpContract } from '../module-routes.ts';
import { MODULE_CONFIG } from './module-config.ts';
import type { ModuleProbes } from './module-guard.ts';
import { SWITCH_KEYS, type SwitchKey } from './module-switch.ts';

export type ExecutorModuleManifest = Readonly<Record<string, ExecutorModuleRegistration>>;

export const SERVICE_MODULE_KEYS = [
  'oil', 'hynix', 'goldoil', 'native', 'variationalSession', 'monitor', 'fundingRanking', 'asset',
  'options', 'optionsIv', 'news', 'varScreener', 'dex', 'mev', 'fundingbook', 'apyx', 'capYt', 'tokenRegime', 'onchainDiscount', 'fundingArb', 'exdivArb', 'crossExKoru', 'dailyReport', 'cockpit', 'replay', 'analytics',
] as const;
export type ServiceModuleManifest = Readonly<Record<typeof SERVICE_MODULE_KEYS[number], ExecutorModuleRegistration>>;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const shellKeys = {
  oil: true, options: true, optionsIv: true, asset: true, news: true, varlighter: true,
  mev: true, fundingbook: true, nativeSpread: true, varScreener: true, apyx: true, capYt: true, exdivArb: true, crossExKoru: true, tokenRegime: true, onchainDiscount: true, fundingArb: true,
  dailyReport: true, analytics: true, replay: true,
} satisfies Record<keyof ShellView['modules'], true>;
const checks = {
  http: (value: unknown) => isObject(value) && typeof value.key === 'string' && isModuleCallback(value.enabled),
  configKey: (value: unknown) => MODULE_CONFIG.some(entry => entry.key === value),
  switchKey: (value: unknown) => SWITCH_KEYS.some(key => key === value),
  shell: (value: unknown) => isObject(value) && ('key' in value
    ? typeof value.key === 'string' && Object.hasOwn(shellKeys, value.key) && !('monitor' in value)
      && (value.enabled === undefined || isModuleCallback(value.enabled))
    : isModuleCallback(value.monitor)),
  run: isModuleCallback,
  beginStop: isModuleCallback,
  busy: isModuleCallback,
} satisfies Record<keyof ExecutorModule, (value: unknown) => boolean>;

function checkRegistration(key: string, registration: ExecutorModuleRegistration): ExecutorModule {
  if (!Object.hasOwn(registration, 'owner')) throw new Error(`执行模块 ${key} 缺少归属声明`);
  const { owner, declaration, bindings } = registration;
  const { http, configKey, switchKey, shell, ...lifecycle } = declaration;
  const supplied: ExecutorModule = bindings ?? {};
  const module = bindOwnedModuleCapabilities('executor', `执行模块 ${key}`, checks, {
    owner,
    capabilities: {
      http: http === undefined ? 'absent' : 'required',
      configKey: configKey === undefined ? 'absent' : 'required',
      switchKey: switchKey === undefined ? 'absent' : 'required',
      shell: shell === undefined ? 'absent' : 'required',
      ...lifecycle,
    },
  }, supplied);
  if (module.http) {
    const httpKey = typeof http === 'string' ? http : http?.key;
    if (module.http.key !== httpKey) throw new Error(`模块 HTTP 绑定与声明不一致：${key}`);
    const explicitRoutes = Array.isArray(module.http.routes) && module.http.routes.length > 0;
    const fallbackOnly = typeof http === 'object' && 'fallbackOnly' in http && http.fallbackOnly === true;
    if (!fallbackOnly && !explicitRoutes) throw new Error(`模块缺少明确声明的路由：${key}`);
    if (fallbackOnly && explicitRoutes) throw new Error(`模块多出未声明的路由：${key}`);
  }
  if (module.configKey !== configKey) throw new Error(`模块配置键绑定与声明不一致：${key}`);
  if (module.switchKey !== switchKey) throw new Error(`模块开关键绑定与声明不一致：${key}`);
  if (module.shell && ('key' in module.shell ? module.shell.key : 'monitor') !== shell) {
    throw new Error(`模块页面标志绑定与声明不一致：${key}`);
  }
  if (switchKey !== undefined && configKey !== undefined && configKey !== switchKey) {
    throw new Error(`模块配置和开关键不一致：${key}`);
  }
  if (module.busy && switchKey === undefined) throw new Error(`停用检查必须声明模块开关：${key}`);
  return module;
}

/** Statically wired modules follow the executor's request and shutdown boundaries. */
export function assembleExecutorModules(manifest: ExecutorModuleManifest, expectedKeys?: readonly string[]) {
  const entries = Object.entries(manifest);
  if (entries.length !== Reflect.ownKeys(manifest).length) throw new Error('执行模块声明只接受可枚举的字符串键');
  if (expectedKeys) {
    const declared = new Set(entries.map(([key]) => key));
    for (const key of expectedKeys) {
      if (!declared.has(key)) throw new Error(`缺少执行模块声明：${key}`);
    }
    for (const key of declared) {
      if (!expectedKeys.includes(key)) throw new Error(`未知的执行模块声明：${key}`);
    }
  }
  const contracts = new Map<string, ModuleHttpContract>();
  const mounted = entries.map(([key, entry]) => {
    const module = checkRegistration(key, entry);
    const { http } = entry.declaration;
    if (typeof http === 'object' && 'routeIdentities' in http) contracts.set(http.key, http);
    return module;
  });
  const moduleHttp = mounted.flatMap(module => module.http ? [module.http] : []);
  const http = registerModuleHttp(moduleHttp, contracts);
  const probes: ModuleProbes = {};
  const switchOwners = new Set<SwitchKey>();
  const shellFlags = new Map<keyof ShellView['modules'], () => boolean | undefined>();
  let monitorShell: (() => ShellView['monitor']) | undefined;
  for (const module of mounted) {
    if (module.shell && 'key' in module.shell) {
      const flag = module.shell;
      if (shellFlags.has(flag.key)) throw new Error(`重复的模块页面标志：${flag.key}`);
      shellFlags.set(flag.key, flag.enabled ? flag.enabled.bind(flag) : () => true);
    } else if (module.shell) {
      if (monitorShell) throw new Error('重复的行情监控页面范围');
      monitorShell = module.shell.monitor.bind(module.shell);
    }
    if (module.switchKey !== undefined) {
      const key = module.switchKey;
      if (switchOwners.has(key)) throw new Error(`重复的模块开关：${key}`);
      switchOwners.add(key);
      if (module.busy) probes[key] = module.busy.bind(module);
    }
  }
  return {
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
      return mounted.flatMap(module => module.run?.(context) ?? []);
    },
    beginStop() {
      const failures: unknown[] = [];
      for (const module of mounted) {
        try { module.beginStop?.(); } catch (error) { failures.push(error); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, '多个模块停止通知失败');
    },
  };
}
