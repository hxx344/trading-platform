import type { ExecutorModule } from '../executor-module.ts';
import type { ApyxManager } from '../service/apyx.ts';
import { apyxHttp } from './http.ts';

export function apyxModule(apyx: Pick<ApyxManager, 'views' | 'loop' | 'shutdown'> | undefined): ExecutorModule {
  return {
    http: apyxHttp(apyx?.views),
    shell: { key: 'apyx', enabled: () => apyx !== undefined },
    ...(apyx ? { run: context => apyx.loop(context), beginStop: () => apyx.shutdown() } : {}),
  };
}
