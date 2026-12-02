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
export const isDynamicNativeSymbol = isNativeSymbol;
export function nativeBaseOf(symbol: string): string | null {
  return isNativeSymbol(symbol) ? symbol.slice(0, -4) : null;
}
export function normalizeNativeSymbol(raw: string): string | null {
  let clean = raw.trim().toUpperCase();
  if (!clean) return null;
  if (clean.endsWith('-USDT-SWAP')) clean = clean.slice(0, -'-USDT-SWAP'.length) + 'USDT';
  else if (clean.endsWith('-USD-PERP')) clean = clean.slice(0, -'-USD-PERP'.length) + 'USDT';
  else if (!clean.endsWith('USDT') && NATIVE_BASE_PATTERN.test(clean)) clean = clean + 'USDT';
  return isNativeSymbol(clean) ? clean : null;
}
export function nativeVenueSymbol(venue: string, baseOrSymbol: string): string {
  const base = baseOrSymbol.endsWith('USDT') && baseOrSymbol.length > 4 ? baseOrSymbol.slice(0, -4) : baseOrSymbol;
  if (venue === 'variational') return base;
  return venue === 'okx' ? base + '-USDT-SWAP' : base + 'USDT';
}
