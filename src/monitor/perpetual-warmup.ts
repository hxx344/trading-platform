import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { normalizedFunding8h } from '../vendor/perpetual-spreads.ts';
import { matchesHighFdv, type FundamentalValuationInput } from '../vendor/perpetual-curated.ts';

// Called with the monitor's current, connection-checked live quotes. Choose
// contracts, not all directed combinations. Rates only decide collection order.
// When fundamentals are cached, Top-250 / high-FDV assets are warmed ahead of tail tokens.
export function perpetualWarmup(
  quotes: readonly PerpetualQuote[],
  now: number,
  peekFundamentals?: (base: string) => FundamentalValuationInput | null | undefined,
) {
  const groups = new Map<string, PerpetualQuote[]>();
  for (const q of quotes) {
    // A live mark is enough to schedule public data. It never substitutes
    // for a bid or ask when the UI evaluates an opportunity.
    const book = q.bid && q.ask && q.ask >= q.bid && q.bid > 0;
    if (!q.base || q.comparable === false || q.delisting || q.delistingAt
      || (!book && !(q.mark && q.mark > 0))) continue;
    const group = groups.get(q.base);
    if (group) group.push(q);
    else groups.set(q.base, [q]);
  }
  const eligible = [];
  for (const [base, group] of groups) {
    if (!group.some(q => q.exchange !== group[0].exchange)) continue;
    const rates = group.flatMap(q => {
      const rate = normalizedFunding8h(q, now);
      return rate === null ? [] : [{ q, rate }];
    }).sort((a, b) => a.rate - b.rate);
    const low = rates[0], high = rates.findLast(item => item.q.exchange !== low.q.exchange);
    const spread = low && high ? high.rate - low.rate : 0;
    const pair = low && high && spread > 0 ? {
      base, longKey: low.q.exchange + ':' + low.q.symbol, shortKey: high.q.exchange + ':' + high.q.symbol,
    } : null;
    const fund = peekFundamentals ? peekFundamentals(base) : null;
    const priority = fund && matchesHighFdv(fund, { maxMarketCapRank: 250, minFdvUsd: 1_000_000_000 }) ? 0 : 1;
    eligible.push({ group, spread, pair, priority });
  }
  eligible.sort((a, b) => a.priority - b.priority || b.spread - a.spread);
  return {
    quotes: eligible.flatMap(item => item.group),
    pairs: eligible.flatMap(item => item.pair ? [item.pair] : []).slice(0, 12),
  };
}
