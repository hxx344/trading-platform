// ExecutorModule 入口（除息套利常驻模块，参照 src/aster-wick/module.ts）。
import type { ExecutorModule } from '../executor-module.ts';
import type { ExDivArbManager } from '../service/exdiv-arb.ts';
import { exdivArbHttp } from './http.ts';

type ExDivArbModuleManager = Pick<ExDivArbManager, 'engine' | 'degradedReason' | 'loop' | 'beginStop'>
  & Partial<Pick<ExDivArbManager, 'okxKoru' | 'okxKoruDegradedReason'>>;

export function exdivArbModule(manager: ExDivArbModuleManager | undefined): ExecutorModule {
  return {
    http: exdivArbHttp(
      manager?.engine,
      manager?.degradedReason ?? null,
      manager?.okxKoru,
      manager?.okxKoruDegradedReason ?? null,
    ),
    shell: { key: 'exdivArb', enabled: () => manager !== undefined },
    ...(manager ? {
      run: ctx => manager.loop(ctx),
      beginStop: () => manager.beginStop(),
    } : {}),
  };
}
