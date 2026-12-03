import type { ExecutorModule } from '../executor-module.ts';
import type { MevManager } from '../service/mev.ts';
import { mevHttp } from './http.ts';

export function mevModule(mev: Pick<MevManager, 'views' | 'loop' | 'shutdown'>): ExecutorModule {
  return {
    http: mevHttp(mev.views),
    configKey: 'mev',
    shell: { key: 'mev' },
    run: context => mev.loop(context),
    beginStop: () => mev.shutdown(),
  };
}
