import { ContractError } from '../contracts.ts';
import type { FundingRankingSnapshot } from '../market/funding-ranking-client.ts';
import type { ModuleHttp } from '../module-routes.ts';
import { disabledMonitor, guardMonitorReply, type MonitorControlReader } from '../monitor/http.ts';

export type FundingRankingReader = (signal: AbortSignal) => Promise<FundingRankingSnapshot>;

/** The executor forwards a read. The market service owns sampling and the checkpoint. */
export function fundingRankingHttp(readSnapshot: FundingRankingReader | undefined, monitor?: MonitorControlReader): ModuleHttp {
  return {
    key: 'fundingRanking',
    enabled: () => readSnapshot !== undefined,
    routes: [{
      method: 'GET',
      path: '/api/monitor/perpetual/funding-ranking',
      async handle(request) {
        if (monitor) {
          const state = monitor.state();
          if (!state.markets.includes('perpetual')) throw new ContractError(404, 'not_found', '不存在');
          const disabled = disabledMonitor(monitor, 'perpetual');
          if (disabled) return disabled;
          guardMonitorReply(request, monitor, 'perpetual', state.controls?.perpetual?.revision);
        }
        if (request.url.searchParams.size !== 0) throw new ContractError(400, 'invalid_query', '资金费率排行不接受查询参数');
        if (readSnapshot) {
          try { return { status: 200, body: await readSnapshot(request.signal) }; }
          catch { /* Connection, old market version or invalid snapshot. */ }
        }
        throw new ContractError(503, 'market_unavailable', '资金费率排行暂不可用');
      },
    }],
  };
}
