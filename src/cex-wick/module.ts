// ExecutorModule entry for cex-wick (always mounted, modeled on src/mev/module.ts).
import type { ExecutorModule } from '../executor-module.ts';
import { cexWickHttp, type CexWickViews } from './http.ts';

export function cexWickModule(manager: {
  views: CexWickViews;
  loop: ExecutorModule['run'];
  beginStop: () => void;
}): ExecutorModule {
  return {
    http: cexWickHttp(manager.views),
    configKey: 'cexWick',
    shell: { key: 'cexWick' },
    run: manager.loop,
    beginStop: () => manager.beginStop(),
  };
}
