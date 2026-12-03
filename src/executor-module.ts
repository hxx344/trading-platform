import type { ModuleHttp } from './module-routes.ts';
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

/** A module factory receives its own capabilities and returns this static contribution. */
export interface ExecutorModule {
  http?: ModuleHttp;
  configKey?: ModuleConfigKey;
  switchKey?: SwitchKey;
  shell?: ModuleShell;
  run?(context: RunContext): Promise<void> | readonly Promise<void>[];
  beginStop?(): void;
  busy?(): string[];
}
