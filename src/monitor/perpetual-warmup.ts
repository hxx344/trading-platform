import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { normalizedFunding8h } from '../vendor/perpetual-spreads.ts';

// Called with the monitor's current, connection-checked live quotes. Choose
// contracts, not all directed combinations. Rates only decide collection order.
export function perpetualWarmup(quotes: readonly PerpetualQuote[], now: number) {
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
    eligible.push({ group, spread, pair });
  }
  eligible.sort((a, b) => b.spread - a.spread);
  return {
    quotes: eligible.flatMap(item => item.group),
    pairs: eligible.flatMap(item => item.pair ? [item.pair] : []).slice(0, 12),
  };
}
