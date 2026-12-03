import type { ExecutorModule } from '../executor-module.ts';
import type { FundingBookManager } from '../service/fundingbook.ts';
import { fundingBookHttp } from './http.ts';

export function fundingBookModule(book: Pick<FundingBookManager, 'views' | 'loop' | 'shutdown'>): ExecutorModule {
  return {
    http: fundingBookHttp(book.views),
    shell: { key: 'fundingbook' },
    run: context => book.loop(context),
    beginStop: () => book.shutdown(),
  };
}
