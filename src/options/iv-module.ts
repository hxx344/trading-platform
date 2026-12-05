import type { ExecutorModule } from '../executor-module.ts';
import { optionsIvHttp, type OptionsIvHttpViews } from './iv-http.ts';

export interface OptionsIvModuleRuntime {
  views: OptionsIvHttpViews;
  loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void>;
  abort(): void;
}

export function optionsIvModule(runtime: OptionsIvModuleRuntime | undefined): ExecutorModule {
  const http = optionsIvHttp(runtime?.views);
  return {
    http,
    // Return undefined when disabled so shell.modules matches existing default-key assertions (like varScreener).
    shell: { key: 'optionsIv', enabled: () => http.enabled() || undefined },
    run: runtime && (context => runtime.loop(context)),
    beginStop: runtime && (() => runtime.abort()),
  };
}
