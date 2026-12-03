import type { CapabilityPresence, ModuleHost } from './module-capabilities.ts';
import type { ModuleHttp, ModuleRoute } from './module-routes.ts';
import type { ShellView } from './shell-view.ts';
import type { ModuleConfigKey } from './service/module-config.ts';
import type { SwitchKey } from './service/module-switch.ts';

export interface RunContext {
  /** True once shutdown has begun or the lease is gone. */
  stopped(): boolean;
  /** A wait that shutdown cuts short. */
  pause(ms: number): Promise<void>;
  /** Why the executor is currently unready, or null once it is ready. */
  notReady(): string | null;
}

export type ModuleShell =
  | { key: keyof ShellView['modules']; enabled?(): boolean | undefined }
  | { monitor(): ShellView['monitor'] };

/** The capabilities returned by a module factory after receiving its domain's dependencies. */
export interface ExecutorModule {
  http?: ModuleHttp;
  configKey?: ModuleConfigKey;
  switchKey?: SwitchKey;
  shell?: ModuleShell;
  run?(context: RunContext): Promise<void> | readonly Promise<void>[];
  beginStop?(): void;
  busy?(): string[];
}

/** HTTP, settings and shell identities are checked against the factory's actual bindings. */
export interface ExecutorModuleDeclaration {
  /** A named HTTP module has explicit routes unless declared as fallback-only. */
  readonly http?: string
    | { readonly key: string; readonly fallbackOnly: true }
    | { readonly key: string; readonly requiredRoute: Readonly<Pick<ModuleRoute, 'method' | 'path'>> };
  readonly configKey?: ModuleConfigKey;
  readonly switchKey?: SwitchKey;
  readonly shell?: keyof ShellView['modules'] | 'monitor';
  readonly run?: CapabilityPresence;
  readonly beginStop?: CapabilityPresence;
  readonly busy?: CapabilityPresence;
}

export interface ExecutorModuleRegistration {
  readonly owner: ModuleHost;
  readonly declaration: ExecutorModuleDeclaration;
  readonly bindings: ExecutorModule | undefined;
}

export function declareExecutorModule(owner: ModuleHost, declaration: ExecutorModuleDeclaration,
  bindings: ExecutorModule | undefined): ExecutorModuleRegistration {
  return { owner, declaration, bindings };
}
