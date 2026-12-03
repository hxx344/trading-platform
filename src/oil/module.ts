import type { ExecutorModule } from '../executor-module.ts';
import { oilLoops, type OilPnlRuntime, type OilRulesRuntime } from '../service/oil.ts';
import { oilHttp, type OilHttpViews } from './module-http.ts';

export interface OilModuleRuntime {
  markets: Parameters<typeof oilLoops>[0];
  views: OilHttpViews;
  rules?: Pick<OilRulesRuntime, 'tick' | 'notices' | 'noticeSent'>;
  pnl?: Pick<OilPnlRuntime, 'sample' | 'syncLedgers'>;
  hynixCheck?: () => void;
  busy(): string[];
  notifyRuleBlocked(key: string, text: string): unknown;
  log(line: string): void;
}

export function oilModule(runtime: OilModuleRuntime | undefined): ExecutorModule {
  const http = oilHttp(runtime?.views);
  return {
    http, configKey: 'oil', switchKey: 'oil',
    shell: { key: 'oil', enabled: http.enabled },
    run: runtime && (context => oilLoops(runtime.markets, context, line => runtime.log(line), runtime.rules, runtime.pnl,
      runtime.hynixCheck, (key, text) => runtime.notifyRuleBlocked(key, text))),
    busy: runtime && (() => runtime.busy()),
  };
}
