// ExecutorModule entry for aster-wick.
import type { ExecutorModule } from '../executor-module.ts';
import type { WickEngine } from './engine.ts';
import { asterWickHttp } from './http.ts';

export function asterWickModule(engine: WickEngine | undefined): ExecutorModule {
  return {
    http: asterWickHttp(engine),
    configKey: 'asterWick',
    switchKey: 'asterWick',
    shell: { key: 'asterWick', enabled: () => engine !== undefined },
    run: engine ? ctx => engine.runLoop(ctx) : undefined,
    beginStop: engine ? () => engine.beginStop() : undefined,
    busy: engine ? () => engine.busy() : undefined,
  };
}
