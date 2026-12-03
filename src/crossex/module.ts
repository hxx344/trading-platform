import type { ExecutorModule } from '../executor-module.ts';
import { crossexSwitchBlockers, type CrossexSupervisor } from '../service/crossex.ts';
import type { Notifier } from '../service/feishu.ts';
import { crossexCategory } from '../service/feishu-alerts.ts';
import { crossexHttp, type CrossexHttpViews } from './module-http.ts';

type CrossexModuleSupervisor = Pick<CrossexSupervisor, 'loop' | 'runtime' | 'abort'> & { views: CrossexHttpViews };

export function crossexModule(supervisor: CrossexModuleSupervisor | undefined, notifier: Pick<Notifier, 'notify' | 'notifyOnce'>,
  log: (line: string) => void): ExecutorModule {
  const http = crossexHttp(supervisor?.views);
  return {
    http, configKey: 'crossex', switchKey: 'crossex',
    shell: { key: 'crossex', enabled: http.enabled },
    run: supervisor && (context => supervisor.loop(context, {
      notifyOnce: (key, text) => notifier.notifyOnce(key, text, crossexCategory(text)),
      notify: text => notifier.notify(text, crossexCategory(text)),
      log,
    })),
    beginStop: supervisor && (() => supervisor.abort()),
    busy: supervisor && (() => crossexSwitchBlockers(supervisor)),
  };
}
