import { VENUES, type Venue } from '../../src/core/venues.ts';
import { nativePairSupported } from '../../src/live/pepe-units.ts';
import { isNativeSymbol } from '../../src/live/native-symbol-rules.ts';
import type { NativePair } from '../../src/native-contracts.ts';

const isVenue = (value: string): value is Venue => VENUES.includes(value as Venue);

export function nativePair(symbol: string, longVenue: string, shortVenue: string): NativePair | null {
  return isNativeSymbol(symbol) && isVenue(longVenue) && isVenue(shortVenue) && longVenue !== shortVenue
    && nativePairSupported(symbol, longVenue, shortVenue)
    ? { symbol, longVenue, shortVenue }
    : null;
}

export function nativeSpreadHref(pair: NativePair): string {
  return `#/native-spread/${pair.symbol}/${pair.longVenue}/${pair.shortVenue}`;
}
