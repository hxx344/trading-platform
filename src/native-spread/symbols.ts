/** Exact same-underlying USDT perpetuals on the native execution connectors. */
export const NATIVE_BASES = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'BCH', 'DOT', 'SUI'] as const;
export const NATIVE_SYMBOLS = NATIVE_BASES.map(base => base + 'USDT');
export function nativeVenueSymbol(venue: string, base: string): string {
  return venue === 'okx' ? base + '-USDT-SWAP' : base + 'USDT';
}
