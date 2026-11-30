import { accountCurve, EQUITY_ROUND_MERGE_MS, sampleEquity, type AccountCurve } from './account-curves.ts';
import type { AccountCurveScope, VarLighterStore } from './store.ts';

interface EquityResult { venues: Map<string, AccountCurve>; combined: AccountCurve | null; complete: boolean }

/** 只缓存当前这组账户的展示点。窗口跨过最早有效快照、倒拨、采样或裁剪后需重算。 */
export function createAccountCurveReader(store: VarLighterStore, staleMs: number, cadenceMs: number) {
  let version: string | null = null, start = 0, first = Infinity, complete: boolean | null = null;
  const sampled = new Map<number, EquityResult>();

  return (scopes: AccountCurveScope[], since: number, limit: number): EquityResult => {
    const current = store.accountEquityVersion(scopes);
    if (current !== version || since < start || since > first) {
      version = current; start = since; first = Infinity; complete = null; sampled.clear();
    }
    if (!limit) {
      if (complete === null) {
        const bounds = scopes.map(scope => store.accountEquityBounds(scope, since));
        for (const bound of bounds) if (bound.first !== null) first = Math.min(first, bound.first);
        complete = false;
        if (bounds.length === 1) complete = bounds[0]!.first !== bounds[0]!.last;
        else if (bounds.length > 1 && bounds.every(b => b.first !== null && b.last !== null)) {
          const lower = Math.max(...bounds.map(b => b.first!)), upper = Math.min(...bounds.map(b => b.last! + staleMs));
          if (lower <= upper) complete = store.accountCompleteRounds(scopes, since, lower, upper, staleMs, EQUITY_ROUND_MERGE_MS).length >= 2;
        }
      }
      return { venues: new Map(), combined: null, complete };
    }
    const known = sampled.get(limit);
    if (known) return known;
    const venues = new Map<string, AccountCurve>();
    const series = scopes.map(scope => {
      const points = store.accountEquityPoints(scope, since);
      if (points.length) first = Math.min(first, points[0]!.t);
      const curve = accountCurve([points], staleMs, cadenceMs);
      venues.set(scope.venue, { coverage: curve.coverage, points: sampleEquity(curve.points, limit) });
      return points;
    });
    const summed = accountCurve(series, staleMs, cadenceMs);
    complete = summed.coverage.samples >= 2;
    const result = { venues, combined: { coverage: summed.coverage, points: sampleEquity(summed.points, limit) }, complete };
    if (sampled.size >= 4) sampled.delete(sampled.keys().next().value!);
    sampled.set(limit, result);
    return result;
  };
}
