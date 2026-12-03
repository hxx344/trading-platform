import type { ExecutorModule } from '../executor-module.ts';
import type { Notifier } from '../service/feishu.ts';
import { optionsCategory } from '../service/feishu-alerts.ts';
import { optionsSwitchBlockers, type OptionsSupervisor } from '../service/options.ts';
import { optionsHttp, type OptionsHttpViews } from './module-http.ts';

type OptionsModuleSupervisor = Pick<OptionsSupervisor, 'loop' | 'running' | 'abort'> & { views: OptionsHttpViews };

export function optionsModule(supervisor: OptionsModuleSupervisor | undefined, notifier: Pick<Notifier, 'notify' | 'notifyOnce'>): ExecutorModule {
  const http = optionsHttp(supervisor?.views);
  return {
    http, configKey: 'options', switchKey: 'options',
    shell: { key: 'options', enabled: http.enabled },
    run: supervisor && (context => supervisor.loop(context, {
      notifyOnce: (key, text) => notifier.notifyOnce(key, text, optionsCategory(text)),
      notify: text => notifier.notify(text, optionsCategory(text)),
    })),
    beginStop: supervisor && (() => supervisor.abort()),
    busy: supervisor && (() => optionsSwitchBlockers(supervisor)),
  };
}
