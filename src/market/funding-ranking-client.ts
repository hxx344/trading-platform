import { FUNDING_RANKING_OPERATION, parseFundingRankingSnapshot, type FundingRankingSnapshot } from '../funding-ranking/snapshot.ts';
import { MarketError, type MarketClient } from './ipc.ts';

export type { FundingRankingSnapshot } from '../funding-ranking/snapshot.ts';

export async function readFundingRankingSnapshot(market: Pick<MarketClient, 'call'>, signal?: AbortSignal): Promise<FundingRankingSnapshot> {
  try {
    return parseFundingRankingSnapshot(await market.call<unknown>(FUNDING_RANKING_OPERATION, null, signal));
  } catch (error) {
    // v0.164.0 and earlier do not have the fundingRanking operation group.
    if (error instanceof MarketError && error.status === 404) throw new MarketError('行情服务版本暂不支持资金费率排行');
    throw error;
  }
}
