import type { ExecutorModule } from '../executor-module.ts';
import type { FundingArbManager } from '../service/funding-arb.ts';
import type { FundingArbFeed } from './feed.ts';
import { fundingArbHttp, fundingArbViews } from './http.ts';

export function fundingArbModule(
  fundingArb: Pick<FundingArbManager, 'views' | 'loop' | 'shutdown'> | FundingArbFeed | undefined,
): ExecutorModule {
  const views = fundingArb
    ? ('views' in fundingArb ? fundingArb.views : fundingArbViews(fundingArb))
    : undefined;
  return {
    http: fundingArbHttp(views),
    shell: { key: 'fundingArb', enabled: () => fundingArb !== undefined },
    ...(fundingArb ? { run: context => fundingArb.loop(context), beginStop: () => fundingArb.shutdown() } : {}),
  };
}
