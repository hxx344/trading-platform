import { ContractError } from '../contracts.ts';
import type { FundingRankingSnapshot } from '../market/funding-ranking-client.ts';
import type { ModuleHttp } from './module-routes.ts';

export type FundingRankingReader = (signal: AbortSignal) => Promise<FundingRankingSnapshot>;

/** The executor forwards a read. The market service owns sampling and the checkpoint. */
export function fundingRankingHttp(readSnapshot: FundingRankingReader | undefined): ModuleHttp {
  return {
    key: 'fundingRanking',
    enabled: () => readSnapshot !== undefined,
    routes: [{
      method: 'GET',
      path: '/api/monitor/perpetual/funding-ranking',
      async handle({ url, signal }) {
        if (url.searchParams.size !== 0) throw new ContractError(400, 'invalid_query', '资金费率排行不接受查询参数');
        if (readSnapshot) {
          try { return { status: 200, body: await readSnapshot(signal) }; }
          catch { /* Connection, old market version or invalid snapshot. */ }
        }
        throw new ContractError(503, 'market_unavailable', '资金费率排行暂不可用');
      },
    }],
  };
}
