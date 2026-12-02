/** Exact same-underlying USDT perpetuals on the native execution connectors. */
export const NATIVE_BASES = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'BCH', 'DOT', 'SUI'] as const;
export const NATIVE_SYMBOLS = NATIVE_BASES.map(base => base + 'USDT');
export const NATIVE_BASE_PATTERN = /^[A-Z0-9]{1,20}$/;
/** Dedicated oil/hynix/goldoil/anthropic contracts, cross-venue aliases (LUNA -> LUNA2 on OKX), and USDT itself are excluded. */
export const EXCLUDED_NATIVE_BASES = new Set(['USDT', 'CL', 'BZ', 'SKHY', 'SKHYNIX', 'XAU', 'ANT', 'LUNA']);
export function isNativeBase(base: string): boolean {
  return NATIVE_BASE_PATTERN.test(base) && !EXCLUDED_NATIVE_BASES.has(base) && !/^(?:10{3,7}|1M)[A-Z]/.test(base);
}
export function isNativeSymbol(symbol: string): boolean {
  return symbol.endsWith('USDT') && isNativeBase(symbol.slice(0, -4));
}
export function nativeBaseOf(symbol: string): string | null {
  return isNativeSymbol(symbol) ? symbol.slice(0, -4) : null;
}
export function nativeVenueSymbol(venue: string, base: string): string {
  return venue === 'okx' ? base + '-USDT-SWAP' : base + 'USDT';
}
