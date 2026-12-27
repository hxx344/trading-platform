import { VENUE_SETTLE_ASSET } from '../contracts.ts';
import { fromUnits, units } from '../decimal.ts';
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

type AllocationParams = FundingArbEconomicsParams & Partial<FundingArbStrategyParams>;

/**
 * 单账户在一组配对中的真实职责：
 * - `spot`：合成现货腿（hl-spot / hl-staked），本户持有现货名义额 + Spot USDC 热备盾；
 * - `spot-hedge`：与合成现货配对的永续空头腿，本户只放 `notional / perpLeverage` 保证金（热备盾已在现货户计提）；
 * - `perp`：普通永续双腿中的一腿，按通用 `notional / leverage * (1 + bufferPct/100)` 计提。
 */
export type FundingSlotRole = 'spot' | 'spot-hedge' | 'perp';
const ROLES: readonly FundingSlotRole[] = ['spot', 'spot-hedge', 'perp'];

export function fundingSlotRole(
  venue: FundingArbVenueId,
  pairedVenueOrSpot?: FundingArbVenueId | { pairedWithSpot?: boolean } | boolean | null,
): FundingSlotRole {
  if (isSyntheticSpotVenue(venue)) return 'spot';
  const pairedSpot = typeof pairedVenueOrSpot === 'boolean'
    ? pairedVenueOrSpot
    : typeof pairedVenueOrSpot === 'string'
      ? isSyntheticSpotVenue(pairedVenueOrSpot)
      : Boolean(pairedVenueOrSpot?.pairedWithSpot);
  return pairedSpot ? 'spot-hedge' : 'perp';
}

/** 单份占用本金的精确有理数（`num / den`，单位为 decimal units，即 USD × 10^18）；参数非法返回 null。 */
function slotCapitalRatio(role: FundingSlotRole, params: AllocationParams): { num: bigint; den: bigint } | null {
  try {
    const size = units(String(params.notional)), hundred = units('100');
    if (size <= 0n) return null;
    if (role === 'spot') {
      const spotBuf = units(String(params.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct));
      if (spotBuf < 0n) return null;
      return { num: size * (hundred + spotBuf), den: hundred };
    }
    if (role === 'spot-hedge') {
      const perpLev = units(String(params.perpLeverage ?? params.leverage));
      if (perpLev <= 0n) return null;
      return { num: size * units('1'), den: perpLev };
    }
    const leverage = units(String(params.leverage)), buffer = units(String(params.bufferPct));
    if (leverage <= 0n || buffer < 0n) return null;
    return { num: size * (hundred + buffer), den: leverage * 100n };
  } catch { return null; }
}

/**
 * 单账户单份槽位本金（USD），前后端共用同一口径：
 * - 合成现货户（`hl-spot` / `hl-staked`）：`notional * (1 + spotUsdcBufferPct / 100)`
 * - 与合成现货配对的永续空头户：`notional / (perpLeverage ?? leverage)`
 * - 普通永续双腿单户：`notional / leverage * (1 + bufferPct / 100)`
 * 现货户 + 配对空头户之和等于 `computeSpotPerpCapitalRequired`（当 `perpLeverage` 取策略参数时），消除永续保证金双计。
 */
export function accountSlotCapitalUsd(
  venue: FundingArbVenueId,
  params: AllocationParams,
  pairedVenueOrSpot?: FundingArbVenueId | { pairedWithSpot?: boolean } | boolean | null,
): number | null {
  const ratio = slotCapitalRatio(fundingSlotRole(venue, pairedVenueOrSpot), params);
  return ratio ? Number(fromUnits(ratio.num / ratio.den)) : null;
}

type RoleCounts = [number, number, number];
interface AccountCapacity {
  budget: bigint;
  maxCount: number;
  ratios: ({ num: bigint; den: bigint } | null)[];
  limit: number;
}

function capacity(account: FundingBudget, params: AllocationParams, max: number, allowSpotHedge: boolean): AccountCapacity {
  const none: AccountCapacity = { budget: 0n, maxCount: 0, ratios: [null, null, null], limit: 0 };
  try {
    const budget = units(account.budget.trim()), notionalLimit = units(account.notionalLimit.trim());
    const size = units(String(params.notional));
    if (budget <= 0n || notionalLimit <= 0n || size <= 0n) return none;
    const spot = isSyntheticSpotVenue(account.venue);
    const ratios = ROLES.map(role => {
      if (spot) return role === 'spot' ? slotCapitalRatio('spot', params) : null;
      if (role === 'spot') return null;
      if (role === 'spot-hedge' && !allowSpotHedge) return null;
      return slotCapitalRatio(role, params);
    });
    const maxCount = Math.min(max, Number(notionalLimit / size));
    // 份数上限按本户当前可实际承担的职责计；混合职责是否放得下由 fits() 按精确有理数校验。
    let byCapital = 0;
    for (const r of ratios) if (r) byCapital = Math.max(byCapital, Number((budget * r.den) / r.num));
    return { budget, maxCount, ratios, limit: Math.min(maxCount, byCapital) };
  } catch { return none; }
}

/** Σ counts[r] * num_r / den_r <= budget 的精确整数判定（同乘全部分母）。 */
function fits(cap: AccountCapacity, counts: RoleCounts) {
  if (counts[0] + counts[1] + counts[2] > cap.maxCount) return false;
  let den = 1n;
  for (let r = 0; r < 3; r++) if (counts[r]) { const q = cap.ratios[r]; if (!q) return false; den *= q.den; }
  let need = 0n;
  for (let r = 0; r < 3; r++) if (counts[r]) { const q = cap.ratios[r]!; need += BigInt(counts[r]) * q.num * (den / q.den); }
  return need <= cap.budget * den;
}

function capitalOf(cap: AccountCapacity, counts: RoleCounts) {
  let total = 0;
  for (let r = 0; r < 3; r++) {
    const q = cap.ratios[r];
    if (counts[r] && q) total += counts[r] * Number(fromUnits(q.num / q.den));
  }
  return total;
}

type Plan = { used: number[]; roles: RoleCounts[]; income: number; allocations: FundingAllocation[] };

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
  const hasUsdcSpotCapacity = estimates && accounts.some(a =>
    isSyntheticSpotVenue(a.venue) && capacity(a, params, max, false).limit > 0);
  const capacities = accounts.map(a =>
    capacity(a, params, max, hasUsdcSpotCapacity && !isSyntheticSpotVenue(a.venue) && settlementOf(a.venue) === 'USDC'));
  const limits = capacities.map(c => c.limit);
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
  const empty: Plan = { used: accounts.map(() => 0), roles: accounts.map((): RoleCounts => [0, 0, 0]), income: 0, allocations: [] };
  let states: Plan[] = [empty], truncated = false;
  const groups = Array.from(candidates.values(), g => Array.from(g.values()).sort((a, b) => b.row.economics.netUsd! - a.row.economics.netUsd!))
    .sort((a, b) => b[0].row.economics.netUsd! - a[0].row.economics.netUsd!);
  for (const group of groups) {
    const keyOf = (roles: readonly RoleCounts[]) => roles.map(r => r.join('.')).join(',');
    const next = new Map(states.map(s => [keyOf(s.roles), s]));
    for (const allocation of group) {
      const i = accounts.indexOf(allocation.long), j = accounts.indexOf(allocation.short);
      const ri = ROLES.indexOf(fundingSlotRole(allocation.row.longVenue, allocation.row.shortVenue));
      const rj = ROLES.indexOf(fundingSlotRole(allocation.row.shortVenue, allocation.row.longVenue));
      for (const state of states) {
        if (state.allocations.length >= max) continue;
        const roles = state.roles.map(r => r.slice() as RoleCounts);
        roles[i][ri]++; roles[j][rj]++;
        if (!fits(capacities[i], roles[i]) || !fits(capacities[j], roles[j])) continue;
        const used = state.used.slice();
        used[i]++; used[j]++;
        const key = keyOf(roles), income = state.income + allocation.row.economics.netUsd!;
        if ((next.get(key)?.income ?? -Infinity) < income) {
          next.set(key, { used, roles, income, allocations: [...state.allocations, allocation] });
        }
      }
    }
    if (next.size > 256) truncated = true;
    states = [...next.values()].sort((a, b) => b.income - a.income).slice(0, 256);
  }
  const adlSplits = buildPortfolioAdlSplits(rows, params, now);
  const best = states[0]!;
  /** 每户按实际职责累计的占用本金（USD），供前端展示，勿再用单一 notional/leverage 估算。 */
  const capitalUsed = best.roles.map((r, i) => capitalOf(capacities[i], r));
  return { used: best.used, income: best.income, allocations: best.allocations, capitalUsed, truncated, eligibleAssets: groups.length, limits, adlSplits };
}
