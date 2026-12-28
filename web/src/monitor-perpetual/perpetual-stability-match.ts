import type { FundingStabilityMetrics } from '../../../src/vendor/perpetual-funding-stability.ts';
import type { FundingWindowTotal } from '../../../src/vendor/perpetual-funding-history.ts';
import type { FundingStabilityFilter } from './perpetual-truth.ts';

// These decisions cover only closed settlements. A projected direction must
// still pass the current rate, listing, freshness and valid-days checks first.
type Decision = { ratio: number | null; lossDays: number | null; drawdown: number | null; maxStdAnn: number | null; pass: boolean };
const decisions = new WeakMap<FundingStabilityMetrics, Decision>();

function decide(metrics: FundingStabilityMetrics, days: 7 | 30, filter: FundingStabilityFilter) {
  const ratio = days === 30 ? filter.minPositiveRatio30d : filter.minPositiveRatio7d;
  const lossDays = days === 30 ? filter.maxLongestNegativeDays30d : null;
  const drawdown = days === 30 ? filter.maxDrawdown30dPercent : null;
  const maxStdAnn = days === 30 ? (filter.maxStdAnnPercent ?? null) : null;
  const prior = decisions.get(metrics);
  if (prior && prior.ratio === ratio && prior.lossDays === lossDays && prior.drawdown === drawdown && prior.maxStdAnn === maxStdAnn) return prior;
  const pass = (ratio === null || metrics.positiveRatio * 100 + 1e-9 >= ratio)
    && (lossDays === null || metrics.longestNegativeDays <= lossDays)
    && (drawdown === null || metrics.maxDrawdownPercent <= drawdown + 1e-9)
    && (maxStdAnn === null || (typeof metrics.stdAnnPercent === 'number' && Number.isFinite(metrics.stdAnnPercent) && metrics.stdAnnPercent <= maxStdAnn + 1e-9));
  const result = { ratio, lossDays, drawdown, maxStdAnn, pass };
  decisions.set(metrics, result);
  return result;
}

export function matchesSettledDays(metrics: FundingStabilityMetrics, days: 7 | 30, filter: FundingStabilityFilter) {
  return decide(metrics, days, filter).pass;
}

export function settledDecisions(value: FundingWindowTotal, filter?: FundingStabilityFilter) {
  const st = value.stability;
  if (!filter?.enabled || !st || st.status !== 'ready' || st.days === 3 || !st.forward || !st.reverse) return;
  return [decide(st.forward, st.days, filter), decide(st.reverse, st.days, filter)];
}

export function restoreSettledDecisions(value: FundingWindowTotal, saved: unknown) {
  const st = value.stability;
  if (!st || st.status !== 'ready' || st.days === 3 || !Array.isArray(saved) || saved.length !== 2) return;
  for (const [i, metrics] of [st.forward, st.reverse].entries()) {
    const item = saved[i];
    const maxStdAnn = item && Object.hasOwn(item, 'maxStdAnn') ? item.maxStdAnn : null;
    if (metrics && typeof item?.pass === 'boolean'
      && [item.ratio, item.lossDays, item.drawdown, maxStdAnn].every(n => n === null || Number.isFinite(n))) {
      decisions.set(metrics, { ratio: item.ratio, lossDays: item.lossDays, drawdown: item.drawdown, maxStdAnn, pass: item.pass });
    }
  }
}
