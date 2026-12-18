import { quoteIsFresh, quotePrice, type PerpetualFilters, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualPriceMode, PerpetualQuote } from '../../../src/vendor/perpetual-types.ts';

/** A marked spread has no executable net figure. Normalise restored preferences as well as both selectors. */
export function rankingBasis(filters: PerpetualFilters): PerpetualFilters {
  return filters.priceMode === 'mark' && filters.sortBy === 'net' ? { ...filters, sortBy: 'gross' } : filters;
}

/** The frozen spread uses the conversion at fxAt, even if a newer rate is received later. */
export function staleConversion(row: Pick<PerpetualSpread, 'fxAdjusted' | 'fxAt'>, now: number, staleAfterMs?: number) {
  if (!row.fxAdjusted) return false;
  const limit = Math.min(180_000, staleAfterMs ?? 0);
  return !Number.isFinite(limit) || limit <= 0 || !row.fxAt || !Number.isFinite(row.fxAt)
    || row.fxAt > now + 5_000 || now - row.fxAt > limit;
}

/** Var funding pairs can use a mark in place of an absent book. A fresh funding update cannot renew that price. */
export function fundingReferencePrice(quote: PerpetualQuote, mode: PerpetualPriceMode, side: 'buy' | 'sell', now: number, staleAfterMs: number) {
  const source = quotePrice(quote, mode, side) === null ? 'mark' : mode;
  const at = source === 'book' ? quote.bidAskAt : quote.markAt;
  if (at == null || at > now + 5_000) return null;
  return quoteIsFresh(quote, source, now, staleAfterMs) ? quotePrice(quote, source, side) : null;
}
