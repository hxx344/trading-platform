// ExecutorModule entry for aster-wick (always mounted, modeled on src/mev/module.ts).
import type { ExecutorModule } from '../executor-module.ts';
import type { AsterWickManager } from '../service/aster-wick.ts';
import { asterWickHttp } from './http.ts';

export function asterWickModule(manager: Pick<AsterWickManager, 'views' | 'loop' | 'beginStop'>): ExecutorModule {
  return {
    http: asterWickHttp(manager.views),
    configKey: 'asterWick',
    shell: { key: 'asterWick' },
    run: ctx => manager.loop(ctx),
    beginStop: () => manager.beginStop(),
  };
}
