import type { ExecutorModule } from '../executor-module.ts';
import type { FundingBookManager } from '../service/fundingbook.ts';
import { fundingBookHttp, type FundingBookHoldingsSource } from './http.ts';

export function fundingBookModule(book: Pick<FundingBookManager, 'views' | 'loop' | 'shutdown'>, holdings: FundingBookHoldingsSource = {}): ExecutorModule {
  return {
    http: fundingBookHttp(book.views, holdings),
    shell: { key: 'fundingbook' },
    run: context => book.loop(context),
    beginStop: () => book.shutdown(),
  };
}
