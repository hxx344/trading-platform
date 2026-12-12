import { GOLD_SYMBOL, MARKET_SYMBOLS, OIL_SYMBOLS, marketOfSymbols, reject, type Market } from '../contracts.ts';
import type { Job, Preview } from './executor.ts';
import type { PairJobRecords, JobMarketFilter } from './job-history.ts';

function marketOfJob(job: { market?: 'native'; legs: readonly { symbol: string }[] }): Market {
  return job.market === 'native' ? 'native' : marketOfSymbols(job.legs.map(leg => leg.symbol));
}

// Historical rows have no market field except native. In particular an oil lead may belong to a gold-oil job.
const goldLeg = "EXISTS (SELECT 1 FROM json_each(jobs.json, '$.legs') WHERE json_extract(value, '$.symbol') = ?)";
const firstIn = (symbols: readonly string[]) => `json_extract(json, '$.legs[0].symbol') IN (${symbols.map(() => '?').join(', ')})`;
function marketCondition(market: Market): JobMarketFilter {
  switch (market) {
    case 'native': return { where: "json_extract(json, '$.market') = 'native'", params: [] };
    case 'goldoil': return { where: goldLeg, params: [GOLD_SYMBOL] };
    case 'oil': return { where: `${firstIn(OIL_SYMBOLS)} AND NOT ${goldLeg}`, params: [...OIL_SYMBOLS, GOLD_SYMBOL] };
    case 'hynix': return { where: firstIn(MARKET_SYMBOLS.hynix), params: MARKET_SYMBOLS.hynix };
    default: return reject('invalid_value', '交易品种无效');
  }
}

export const legacyPairRecords: PairJobRecords = {
  marketOfJob,
  marketCondition,
  jobFields(plan: Preview): Pick<Job, 'market' | 'nativeOpenCap' | 'nativeOpenFloor'> {
    return {
      ...(plan.intent.market === 'native' ? { market: 'native' } : {}),
      ...(!plan.rebalance && plan.nativeOpenCap ? { nativeOpenCap: plan.nativeOpenCap } : {}),
      ...(!plan.rebalance && plan.nativeOpenFloor ? { nativeOpenFloor: plan.nativeOpenFloor } : {}),
    };
  },
};
