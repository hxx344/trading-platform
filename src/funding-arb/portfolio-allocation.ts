import { VENUE_SETTLE_ASSET } from '../contracts.ts';
import { units } from '../decimal.ts';
import {
  FUNDING_ARB_STRATEGY_DEFAULTS,
  buildDualDexAdlSplitPlan,
  isSyntheticSpotVenue,
  venueDisplayName,
  type FundingArbAdlSplitLegInput,
  type FundingArbAdlSplitPlan,
  type FundingArbEconomicsParams,
  type FundingArbOpportunityRow,
  type FundingArbStrategyParams,
  type FundingArbVenueId,
} from './types.ts';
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
  if (venue === 'entropy' || venue === 'hl-xyz' || venue === 'ostium' || venue === 'hl-spot' || venue === 'hl-staked') {
    return 'USDC';
  }
  if (venue === 'kraken') return 'USD';
  return VENUE_SETTLE_ASSET[venue];
}

function slots(account: FundingBudget, params: FundingArbEconomicsParams & Partial<FundingArbStrategyParams>, max: number) {
  try {
    const budget = units(account.budget.trim()), limit = units(account.notionalLimit.trim());
    const size = units(String(params.notional)), leverage = units(String(params.leverage)), buffer = units(String(params.bufferPct));
    if (budget <= 0n || limit <= 0n || size <= 0n || leverage <= 0n || buffer < 0n) return 0;
    if (isSyntheticSpotVenue(account.venue)) {
      const perpLev = units(String(params.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage));
      const spotBuf = units(String(params.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct));
      if (perpLev <= 0n || spotBuf < 0n) return 0;
      // 期现总资本占用 = size * (1 + 1/perpLev + spotBuf/100)：分子与分母同为 S^3 (10^54)，精确约分防 L208 缩放失真
      const denom = size * (perpLev * (units('100') + spotBuf) + units('100') * units('1'));
      if (denom <= 0n) return 0;
      const byCapital = (budget * perpLev * units('100')) / denom;
      return Math.min(max, Number(byCapital), Number(limit / size));
    }
    const byCapital = budget * leverage * 100n / (size * (units('100') + buffer));
    return Math.min(max, Number(byCapital), Number(limit / size));
  } catch { return 0; }
}

type Plan = { used: number[]; income: number; allocations: FundingAllocation[] };

export function buildPortfolioAdlSplits(
  rows: readonly FundingArbOpportunityRow[],
  params: FundingArbEconomicsParams & Partial<FundingArbStrategyParams>,
  now: number,
): FundingArbAdlSplitPlan[] {
  const minUsd = params.adlSplitMinUsd ?? FUNDING_ARB_STRATEGY_DEFAULTS.adlSplitMinUsd;
  if (!Number.isFinite(params.notional) || params.notional < minUsd) return [];

  const byAssetAndLong = new Map<string, {
    assetKey: string;
    symbol: string;
    execMode: 'taker' | 'maker';
    longLeg: FundingArbAdlSplitLegInput;
    hlRow: FundingArbOpportunityRow | null;
    ltRow: FundingArbOpportunityRow | null;
  }>();

  const extractShortLegInput = (r: FundingArbOpportunityRow): FundingArbAdlSplitLegInput => ({
    venue: r.shortVenue,
    venueName: venueDisplayName(r.shortVenue),
    contractSymbol: r.shortSymbol,
    annualized: r.shortAnn,
    marketStatus: r.shortMarketStatus,
    scaled: r.shortScaled,
    bid: r.shortBid,
    ask: r.shortAsk,
    spreadBps: r.cost.shortSpreadBps,
    takerFeeBps: r.cost.shortFeeBps !== null ? r.cost.shortFeeBps : null,
    volume24hUsd: r.liquidity?.shortVolume24hUsd ?? null,
    openInterestUsd: r.liquidity?.shortOpenInterestUsd ?? null,
    depthInsufficient: r.economics?.depthStatus === 'insufficient',
  });

  for (const r of rows) {
    if (r.anyClosed || r.longScaled || r.shortScaled) continue;
    if (!fresh(r.longBidAskAt, now, 60_000) || !fresh(r.shortBidAskAt, now, 60_000)) continue;
    const isHlShort = r.shortVenue === 'hyperliquid' || r.shortVenue === 'hl-xyz';
    const isLtShort = r.shortVenue === 'lighter';
    if (!isHlShort && !isLtShort) continue;
    if (r.longVenue === 'hyperliquid' || r.longVenue === 'hl-xyz' || r.longVenue === 'lighter') continue;

    const groupKey = `${r.assetKey}\0${r.longVenue}`;
    let grp = byAssetAndLong.get(groupKey);
    if (!grp) {
      grp = {
        assetKey: r.assetKey,
        symbol: r.symbol,
        execMode: r.cost.execMode,
        longLeg: {
          venue: r.longVenue,
          venueName: venueDisplayName(r.longVenue),
          contractSymbol: r.longSymbol,
          annualized: r.longAnn,
          marketStatus: r.longMarketStatus,
          scaled: r.longScaled,
          bid: r.longBid,
          ask: r.longAsk,
          spreadBps: r.cost.longSpreadBps,
          takerFeeBps: r.cost.longFeeBps !== null ? r.cost.longFeeBps : null,
          volume24hUsd: r.liquidity?.longVolume24hUsd ?? null,
          openInterestUsd: r.liquidity?.longOpenInterestUsd ?? null,
        },
        hlRow: null,
        ltRow: null,
      };
      byAssetAndLong.set(groupKey, grp);
    }
    if (isHlShort && (!grp.hlRow || r.netAnn > grp.hlRow.netAnn)) grp.hlRow = r;
    if (isLtShort && (!grp.ltRow || r.netAnn > grp.ltRow.netAnn)) grp.ltRow = r;
  }

  const bestPerAsset = new Map<string, FundingArbAdlSplitPlan>();
  for (const grp of byAssetAndLong.values()) {
    if (!grp.hlRow || !grp.ltRow) continue;
    const plan = buildDualDexAdlSplitPlan({
      assetKey: grp.assetKey,
      symbol: grp.symbol,
      notional: params.notional,
      holdingHours: params.holdingHours,
      execMode: grp.execMode,
      slippageBps: params.slippageBps,
      perpLeverage: params.perpLeverage,
      spotUsdcBufferPct: params.spotUsdcBufferPct,
      adlSplitMinUsd: minUsd,
      longLeg: grp.longLeg,
      hlShortLeg: extractShortLegInput(grp.hlRow),
      lighterShortLeg: extractShortLegInput(grp.ltRow),
    });
    if (!plan) continue;
    const prev = bestPerAsset.get(grp.assetKey);
    const curScore = plan.weightedNetCapitalApr ?? plan.weightedNetAprAfterCost ?? plan.weightedNetAnn;
    const prevScore = prev ? (prev.weightedNetCapitalApr ?? prev.weightedNetAprAfterCost ?? prev.weightedNetAnn) : -Infinity;
    if (!prev || curScore > prevScore) {
      bestPerAsset.set(grp.assetKey, plan);
    }
  }

  return [...bestPerAsset.values()].sort(
    (a, b) => (b.weightedNetUsd ?? -Infinity) - (a.weightedNetUsd ?? -Infinity) || b.weightedNetAnn - a.weightedNetAnn,
  );
}

/** One lot per asset, fixed at the scanner's tested size. A continuous solver would change
 * the probed market depth. Merge equivalent capacity states, bounding work on large scans. */
export function allocateFunding(rows: readonly FundingArbOpportunityRow[], accounts: readonly FundingBudget[],
  params: FundingArbEconomicsParams & Partial<FundingArbStrategyParams>, maxPairs: number, estimates: boolean, now: number) {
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
    const perpEstimated = e.status === 'estimated' && e.depthStatus === 'pending';
    const spotEstimated = isSyntheticSpotVenue(row.longVenue)
      && !isSyntheticSpotVenue(row.shortVenue)
      && e.depthStatus === 'unsupported'
      && e.identityVerified
      && row.longMarketStatus === 'open'
      && row.shortMarketStatus === 'open'
      && row.netAnn > 0
      && !row.stability?.directionFlipped
      && !(row.historyMeanAnn !== null && row.historyMeanAnn <= 0)
      && row.cost.complete
      && row.book.openSpreadBps !== null
      && row.book.closeSpreadBps !== null
      && !row.book.crossCurrency
      && e.longPayments !== null
      && e.shortPayments !== null;
    if (!verified && !(estimates && (perpEstimated || spotEstimated))) continue;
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
  const adlSplits = buildPortfolioAdlSplits(rows, params, now);
  return { ...states[0]!, truncated, eligibleAssets: groups.length, limits, adlSplits };
}
