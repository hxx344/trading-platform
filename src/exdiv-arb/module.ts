// ExecutorModule 入口（除息套利常驻模块，参照 src/aster-wick/module.ts）。
import type { ExecutorModule } from '../executor-module.ts';
import type { ExDivArbManager } from '../service/exdiv-arb.ts';
import { exdivArbHttp } from './http.ts';

export function exdivArbModule(manager: Pick<ExDivArbManager, 'engine' | 'degradedReason' | 'loop' | 'beginStop'>): ExecutorModule {
  return {
    http: exdivArbHttp(manager.engine, manager.degradedReason),
    shell: { key: 'exdivArb' },
    run: ctx => manager.loop(ctx),
    beginStop: () => manager.beginStop(),
  };
}
