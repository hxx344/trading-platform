import { asterLedgerHttp, asterUnwindHttp } from '../src/aster/module-http.ts';
import type { Executor } from '../src/executor.ts';
import type { ExecutorViews } from '../src/http.ts';
import { registerModuleHttp, type ModuleHttp } from '../src/module-routes.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import type { RunOptions } from '../src/runtime.ts';
import { asterPageState } from '../src/service/aster-page.ts';
import { asterLedgerExecution, nativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import type { ShellView } from '../src/shell-view.ts';

export function demoHttp(executor: Executor, options: {
  modules?: readonly ModuleHttp[];
  flags?: Partial<ShellView['modules']>;
  monitor?: () => ShellView['monitor'];
  views?: ExecutorViews;
} = {}): Pick<RunOptions, 'moduleHttp' | 'shell' | 'views'> {
  const { modules = [], flags, monitor, views } = options;
  return {
    moduleHttp: registerModuleHttp([
      ...modules, asterLedgerHttp(asterLedgerExecution(executor), undefined), asterUnwindHttp(undefined),
      ...(modules.some(module => module.key === 'nativeSpread') ? [] : [nativeSpreadHttp(nativeSpreadExecution(executor), undefined)]),
    ]),
    shell: () => ({ modules: { ...(executor.nativeConfigured() ? { nativeSpread: true } : {}), ...flags }, monitor: monitor?.() ?? null }),
    views: { stateFields: asterPageState(executor), ...views },
  };
}
