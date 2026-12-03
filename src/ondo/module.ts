import type { ExecutorModule, RunContext } from '../executor-module.ts';
import { ondoHttp, type OndoHttpViews } from './module-http.ts';

interface OndoModuleRuntime {
  views: OndoHttpViews;
  loop(context: RunContext): Promise<void>;
  switchBlockers(): string[];
}

export function ondoModule(runtime: OndoModuleRuntime | undefined): ExecutorModule {
  const http = ondoHttp(runtime?.views);
  return {
    http, configKey: 'ondo', switchKey: 'ondo',
    shell: { key: 'ondo', enabled: http.enabled },
    // The loop withdraws live orders during the normal drain.
    run: runtime && (context => runtime.loop(context)),
    busy: runtime && (() => runtime.switchBlockers()),
  };
}
