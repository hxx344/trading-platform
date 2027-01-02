import { DEFAULT_MAKER_PERCENT, defaultQualityBudget, pairTakerFees, validFeePercent, type QualityBudget, type TakerFeeVenue } from '../../../src/vendor/perpetual-fees.ts';
import { quoteCurrencyFx, type PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import { normalizedFunding8h, quoteIsFresh, quoteLegSpreadPercent, quotePriceTime, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualPriceMode } from '../../../src/vendor/perpetual-types.ts';

export interface FundingRoute {
  maker: 'long' | 'short';
  makerPercent: number;
  takerPercent: number;
  bookCostPct: number;
  feePct: number;
  totalCostPct: number;
  breakEvenHours: number | null;
  net24hPct: number;
}

export type FundingPayback =
  | { best: FundingRoute; alternative: FundingRoute; spread8hPct: number }
  | { best: null; reason: string };

interface PaybackInputs {
  budget?: QualityBudget;
  priceMode: PerpetualPriceMode;
  now: number;
  staleAfterMs: number;
  fx?: PerpetualFxSnapshot | null;
}

/** Equal leg notionals. Each small fill waits for L1 to replenish. No single-order
 * depth, basis convergence or guaranteed maker spread capture enters this model. */
export function estimateFundingPayback(
  row: PerpetualSpread,
  { budget = defaultQualityBudget, priceMode, now, staleAfterMs, fx }: PaybackInputs,
): FundingPayback {
  const { long, short } = row;
  if (priceMode !== 'book' || row.netUnavailableReason === 'mark') return { best: null, reason: '需盘口报价' };
  if (long.exchange === 'variational' || short.exchange === 'variational'
    || !quoteIsFresh(long, 'book', now, staleAfterMs) || !quoteIsFresh(short, 'book', now, staleAfterMs)
    || Math.abs(quotePriceTime(long, 'book') - quotePriceTime(short, 'book')) > 5_000) {
    return { best: null, reason: '盘口过期或不同步' };
  }
  const longSpread = quoteLegSpreadPercent(long), shortSpread = quoteLegSpreadPercent(short);
  if (longSpread === null || shortSpread === null) return { best: null, reason: '一档盘口无效' };
  const longRate = normalizedFunding8h(long, now), shortRate = normalizedFunding8h(short, now);
  if (longRate === null || shortRate === null) return { best: null, reason: '资金费率待更新' };
  const spread8hPct = (shortRate - longRate) * 100;
  const fees = pairTakerFees(row, budget.takerOverrides, now);
  if (fees.long.percent === null || fees.short.percent === null) return { best: null, reason: '手续费待核实' };

  // Each taker pays one full bid/ask spread across the two fills. Count the
  // bid/ask cost of converting both legs separately, even for the maker.
  let fxCost = 0;
  if (row.crossCurrency || long.quoteCurrency !== short.quoteCurrency) {
    const a = quoteCurrencyFx(long.quoteCurrency, fx, now), b = quoteCurrencyFx(short.quoteCurrency, fx, now);
    if (!a || !b) return { best: null, reason: '换算汇率待更新' };
    fxCost = quoteLegSpreadPercent(a)! + quoteLegSpreadPercent(b)!;
  }
  function route(maker: 'long' | 'short', takerPercent: number, takerSpread: number): FundingRoute | null {
    const venue = row[maker].exchange as TakerFeeVenue;
    const makerPercent = budget.makerOverrides?.[venue] ?? DEFAULT_MAKER_PERCENT;
    if (!validFeePercent(makerPercent)) return null;
    const feePct = 2 * (makerPercent + takerPercent);
    const bookCostPct = takerSpread + fxCost;
    const totalCostPct = feePct + bookCostPct;
    const breakEvenHours = spread8hPct > 0 ? 8 * totalCostPct / spread8hPct : null;
    const net24hPct = 3 * spread8hPct - totalCostPct;
    if (!Number.isFinite(net24hPct) || (breakEvenHours !== null && !Number.isFinite(breakEvenHours))) return null;
    return { maker, makerPercent, takerPercent, feePct, bookCostPct, totalCostPct, breakEvenHours, net24hPct };
  }
  const longMaker = route('long', fees.short.percent, shortSpread);
  const shortMaker = route('short', fees.long.percent, longSpread);
  if (!longMaker || !shortMaker) return { best: null, reason: '估算参数无效' };
  return longMaker.totalCostPct <= shortMaker.totalCostPct
    ? { best: longMaker, alternative: shortMaker, spread8hPct }
    : { best: shortMaker, alternative: longMaker, spread8hPct };
}
