import { VENUES, type Venue } from '../../src/contracts.ts';
import { parseNativeTicket, type NativePair } from '../../src/native-spread/model.ts';
import { NATIVE_SYMBOLS, nativeVenueSymbol } from '../../src/native-spread/symbols.ts';
import type { PerpetualSpread } from '../../src/vendor/perpetual-spreads.ts';

const venue = (value: string): value is Venue => VENUES.includes(value as Venue);
export function nativePair(symbol: string, longVenue: string, shortVenue: string): NativePair | null {
  return NATIVE_SYMBOLS.includes(symbol) && venue(longVenue) && venue(shortVenue) && longVenue !== shortVenue ? { symbol, longVenue, shortVenue } : null;
}
export function nativeOpportunity(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>): string | null {
  const pair = nativePair(row.base + 'USDT', row.long.exchange, row.short.exchange);
  if (!pair || [row.long, row.short].some(leg => leg.base !== row.base || leg.quoteCurrency !== 'USDT' || leg.symbol !== nativeVenueSymbol(leg.exchange, row.base)
    || leg.delisting || leg.comparable === false || (leg.multiplier ?? 1) !== 1 || leg.contractKind === 'quanto' || (leg.assetClass && leg.assetClass !== 'crypto'))) return null;
  return `#/native-spread/${pair.symbol}/${pair.longVenue}/${pair.shortVenue}`;
}
export interface NativeForm extends NativePair { mode: 'open' | 'close' | 'auto'; quantity: string; slippage: string; open: string; close: string; budget: string; rounds: string }
export function makeNativeTicket(form: NativeForm) {
  return parseNativeTicket({ symbol: form.symbol, longVenue: form.longVenue, shortVenue: form.shortVenue, action: form.mode === 'close' ? 'close' : 'open',
    quantity: form.quantity.trim(), slippageBps: Number(form.slippage), ...(form.mode === 'auto' ? { automation: {
      openPercent: form.open.trim(), closePercent: form.close.trim(), maxLegUsdt: form.budget.trim(), rounds: Number(form.rounds),
    } } : {}) });
}
