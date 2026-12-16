import { VENUE_SETTLE_ASSET } from '../contracts.ts';
import { units } from '../decimal.ts';
import type { FundingArbEconomicsParams, FundingArbOpportunityRow, FundingArbVenueId } from './types.ts';
import { fresh } from './portfolio.ts';

export interface FundingBudget {
  id: string;
  label: string;
  venue: FundingArbVenueId;
  /** Only a live, unambiguous native account can carry its plan to a native draft. */
  native: boolean;
  budget: string;
  notionalLimit: string;
  blocked: readonly string[];
}
export interface FundingAllocation {
  row: FundingArbOpportunityRow;
  long: FundingBudget;
  short: FundingBudget;
  canDraft: boolean;
}

export function settlementOf(venue: FundingArbVenueId) {
  if (venue === 'entropy') return 'USDC';
  if (venue === 'kraken') return 'USD';
  return VENUE_SETTLE_ASSET[venue];
}

function slots(account: FundingBudget, params: FundingArbEconomicsParams, max: number) {
  try {
    const budget = units(account.budget.trim()), limit = units(account.notionalLimit.trim());
    const size = units(String(params.notional)), leverage = units(String(params.leverage)), buffer = units(String(params.bufferPct));
    if (budget <= 0n || limit <= 0n || size <= 0n || leverage <= 0n || buffer < 0n) return 0;
    const byCapital = budget * leverage * 100n / (size * (units('100') + buffer));
    return Math.min(max, Number(byCapital), Number(limit / size));
  } catch { return 0; }
}

type Plan = { used: number[]; income: number; allocations: FundingAllocation[] };

/** One lot per asset, fixed at the scanner's tested size. A continuous solver would change
 * the probed market depth. Merge equivalent capacity states, bounding work on large scans. */
export function allocateFunding(rows: readonly FundingArbOpportunityRow[], accounts: readonly FundingBudget[],
  params: FundingArbEconomicsParams, maxPairs: number, estimates: boolean, now: number) {
  const max = Number.isInteger(maxPairs) && maxPairs >= 1 && maxPairs <= 20 ? maxPairs : 0;
  const limits = accounts.map(a => slots(a, params, max));
  const candidates = new Map<string, Map<string, FundingAllocation>>();
  const unique = (a: FundingBudget) => accounts.filter(b => b.venue === a.venue).length === 1;
  const matches = (venue: FundingArbVenueId, symbol: string) => accounts.filter((a, i) =>
    a.venue === venue && limits[i] > 0 && !a.blocked.includes(symbol));
  const multiplicity = new Map(accounts.map(a => [a.id, accounts.filter(b => b.id === a.id).length]));
  for (const row of rows) {
    const e = row.economics;
    if (!e || !e.netUsd || e.netUsd <= 0 || !Number.isFinite(e.netUsd)
      || e.holdingHours !== params.holdingHours || e.notional !== params.notional || e.leverage !== params.leverage
      || e.bufferPct !== params.bufferPct || e.slippageBps !== params.slippageBps
      || row.longVenue === row.shortVenue || row.longScaled || row.shortScaled || row.anyClosed
      || row.longQuoteCurrency !== row.shortQuoteCurrency || row.longQuoteCurrency !== settlementOf(row.longVenue)
      || row.shortQuoteCurrency !== settlementOf(row.shortVenue) || row.cost.execMode !== 'taker'
      || !fresh(row.longBidAskAt, now, 60_000) || !fresh(row.shortBidAskAt, now, 60_000)
      || !row.longNextFundingAt || row.longNextFundingAt <= now || !row.shortNextFundingAt || row.shortNextFundingAt <= now) continue;
    const verified = e.status === 'verified' && e.feasible && e.depthStatus === 'verified' && fresh(e.depthAt, now, 10_000);
    if (!verified && !(estimates && e.status === 'estimated' && e.depthStatus === 'pending')) continue;
    const longs = matches(row.longVenue, row.symbol), shorts = matches(row.shortVenue, row.symbol);
    for (const long of longs) for (const short of shorts) {
      if (multiplicity.get(long.id) !== 1 || multiplicity.get(short.id) !== 1) continue;
      const key = JSON.stringify([long.id, short.id].sort());
      const group = candidates.get(row.assetKey) ?? new Map<string, FundingAllocation>();
      const prior = group.get(key);
      if (!prior || prior.row.economics.netUsd! < e.netUsd) {
        const canDraft = verified && long.native && short.native && unique(long) && unique(short);
        group.set(key, { long, short, row, canDraft });
      }
      candidates.set(row.assetKey, group);
    }
  }
  const empty: Plan = { used: accounts.map(() => 0), income: 0, allocations: [] };
  let states: Plan[] = [empty], truncated = false;
  const groups = Array.from(candidates.values(), g => Array.from(g.values()).sort((a, b) => b.row.economics.netUsd! - a.row.economics.netUsd!))
    .sort((a, b) => b[0].row.economics.netUsd! - a[0].row.economics.netUsd!);
  for (const group of groups) {
    const next = new Map(states.map(s => [s.used.join(','), s]));
    for (const allocation of group) {
      const i = accounts.indexOf(allocation.long), j = accounts.indexOf(allocation.short);
      for (const state of states) {
        if (state.allocations.length >= max || state.used[i] >= limits[i] || state.used[j] >= limits[j]) continue;
        const used = state.used.slice();
        used[i]++; used[j]++;
        const key = used.join(','), income = state.income + allocation.row.economics.netUsd!;
        if ((next.get(key)?.income ?? -Infinity) < income) {
          next.set(key, { used, income, allocations: [...state.allocations, allocation] });
        }
      }
    }
    if (next.size > 256) truncated = true;
    states = [...next.values()].sort((a, b) => b.income - a.income).slice(0, 256);
  }
  return { ...states[0], truncated, eligibleAssets: groups.length, limits };
}
