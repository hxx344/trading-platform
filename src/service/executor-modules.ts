import type { ExecutorModule, RunContext } from '../executor-module.ts';
import type { ShellView } from '../shell-view.ts';
import { registerModuleHttp, type ModuleHttp } from '../module-routes.ts';
import { MODULE_CONFIG } from './module-config.ts';
import type { ModuleProbes } from './module-guard.ts';
import { SWITCH_KEYS, type SwitchKey } from './module-switch.ts';

/** Statically wired modules follow the executor's request and shutdown boundaries. */
export type ExecutorModuleManifest = Readonly<Record<string, ExecutorModule | undefined>>;

export function assembleExecutorModules(manifest: ExecutorModuleManifest) {
  const mounted: [string, ExecutorModule][] = [];
  const moduleHttp: ModuleHttp[] = [];
  const probes: ModuleProbes = {};
  const switchOwners = new Set<SwitchKey>();
  const shellFlags = new Map<keyof ShellView['modules'], () => boolean | undefined>();
  let monitorShell: (() => ShellView['monitor']) | undefined;
  for (const [key, module] of Object.entries(manifest)) {
    if (!module) continue;
    mounted.push([key, module]);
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
      return mounted.flatMap(([, module]) => module.run?.(context) ?? []);
    },
    beginStop() {
      for (const [, module] of mounted) module.beginStop?.();
    },
  };
}
