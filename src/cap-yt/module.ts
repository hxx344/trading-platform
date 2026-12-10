import type { ExecutorModule } from '../executor-module.ts';
import type { CapYtManager } from '../service/cap-yt.ts';
import { capYtHttp } from './http.ts';

export function capYtModule(capYt: Pick<CapYtManager, 'views' | 'loop' | 'shutdown'> | undefined): ExecutorModule {
  return {
    http: capYtHttp(capYt?.views),
    shell: { key: 'capYt', enabled: () => capYt !== undefined },
    ...(capYt ? { run: context => capYt.loop(context), beginStop: () => capYt.shutdown() } : {}),
  };
}
