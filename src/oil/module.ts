import type { ExecutorModule } from '../executor-module.ts';
import { oilLoops, oilSwitchBlockers, type OilPnlRuntime, type OilRulesRuntime, type OilRuntime } from '../service/oil.ts';
import { oilHttp, type OilHttpViews } from './module-http.ts';

export interface OilModuleRuntime {
  oil: OilRuntime;
  views: OilHttpViews;
  execution: Parameters<typeof oilSwitchBlockers>[0];
  ledger: Parameters<typeof oilSwitchBlockers>[1];
  rules?: OilRulesRuntime;
  pnl?: OilPnlRuntime;
  hynixCheck?: () => void;
  notifyRuleBlocked(key: string, text: string): unknown;
  log(line: string): void;
}

export function oilModule(runtime: OilModuleRuntime | undefined): ExecutorModule {
  const http = oilHttp(runtime?.views);
  return {
    http, configKey: 'oil', switchKey: 'oil',
    shell: { key: 'oil', enabled: http.enabled },
    run: runtime && (context => oilLoops(runtime.oil, context, line => runtime.log(line), runtime.rules, runtime.pnl,
      runtime.hynixCheck, (key, text) => runtime.notifyRuleBlocked(key, text))),
    busy: runtime && (() => oilSwitchBlockers(runtime.execution, runtime.ledger, runtime.rules)),
  };
}
