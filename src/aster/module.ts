import type { ExecutorModule, RunContext } from '../executor-module.ts';
import { asterLedgerHttp, asterUnwindHttp, type AsterLedgerHttpExecution } from './module-http.ts';
import type { UnwindViews } from './unwind.ts';

export function asterLedgerModule(execution: AsterLedgerHttpExecution, balanceHistory: Parameters<typeof asterLedgerHttp>[1]): ExecutorModule {
  return { http: asterLedgerHttp(execution, balanceHistory) };
}

export function asterUnwindModule(unwind: { views: Omit<UnwindViews, 'command'>; loop(context: RunContext): Promise<void>; beginStop(): void }): ExecutorModule {
  return {
    http: asterUnwindHttp(unwind.views),
    run: context => unwind.loop(context),
    beginStop: () => unwind.beginStop(),
  };
}
