import type { ExecutorModule } from '../executor-module.ts';
import type { Notifier } from '../service/feishu.ts';
import { optionsCategory } from '../service/feishu-alerts.ts';
import type { OptionsSupervisor } from '../service/options.ts';
import { optionsHttp, type OptionsHttpViews } from './module-http.ts';

type OptionsModuleRuntime = Pick<OptionsSupervisor, 'loop' | 'abort'> & {
  views: OptionsHttpViews;
  busy(): string[];
};

export function optionsModule(runtime: OptionsModuleRuntime | undefined, notifier: Pick<Notifier, 'notify' | 'notifyOnce'>): ExecutorModule {
  const http = optionsHttp(runtime?.views);
  return {
    http, configKey: 'options', switchKey: 'options',
    shell: { key: 'options', enabled: http.enabled },
    run: runtime && (context => runtime.loop(context, {
      notifyOnce: (key, text) => notifier.notifyOnce(key, text, optionsCategory(text)),
      notify: text => notifier.notify(text, optionsCategory(text)),
    })),
    beginStop: runtime && (() => runtime.abort()),
    busy: runtime && (() => runtime.busy()),
  };
}
