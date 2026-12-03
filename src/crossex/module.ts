import type { ExecutorModule } from '../executor-module.ts';
import type { CrossexSupervisor } from '../service/crossex.ts';
import type { Notifier } from '../service/feishu.ts';
import { crossexCategory } from '../service/feishu-alerts.ts';
import { crossexHttp, type CrossexHttpViews } from './module-http.ts';

type CrossexModuleRuntime = Pick<CrossexSupervisor, 'loop' | 'abort'> & {
  views: CrossexHttpViews;
  busy(): string[];
};

export function crossexModule(runtime: CrossexModuleRuntime | undefined, notifier: Pick<Notifier, 'notify' | 'notifyOnce'>,
  log: (line: string) => void): ExecutorModule {
  const http = crossexHttp(runtime?.views);
  return {
    http, configKey: 'crossex', switchKey: 'crossex',
    shell: { key: 'crossex', enabled: http.enabled },
    run: runtime && (context => runtime.loop(context, {
      notifyOnce: (key, text) => notifier.notifyOnce(key, text, crossexCategory(text)),
      notify: text => notifier.notify(text, crossexCategory(text)),
      log,
    })),
    beginStop: runtime && (() => runtime.abort()),
    busy: runtime && (() => runtime.busy()),
  };
}
