import type { ExecutorModule } from '../executor-module.ts';
import type { FundingArbManager } from '../service/funding-arb.ts';
import { fundingArbHttp } from './http.ts';

export function fundingArbModule(
  fundingArb: Pick<FundingArbManager, 'views' | 'loop' | 'shutdown'> | undefined,
): ExecutorModule {
  return {
    http: fundingArbHttp(fundingArb?.views),
    shell: { key: 'fundingArb', enabled: () => fundingArb !== undefined },
    ...(fundingArb ? { run: context => fundingArb.loop(context), beginStop: () => fundingArb.shutdown() } : {}),
  };
}
