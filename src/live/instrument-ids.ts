/** OKX contract IDs used by both public readers and the trading connector. */
import { isNativeSymbol, NATIVE_BASES, nativeVenueSymbol } from '../native-spread/symbols.ts';
export const INSTRUMENT_IDS: Record<string, string> = { CLUSDT: 'CL-USDT-SWAP', BZUSDT: 'BZ-USDT-SWAP', SKHYUSDT: 'SKHY-USDT-SWAP', SKHYNIXUSDT: 'SKHYNIX-USDT-SWAP', XAUUSDT: 'XAU-USDT-SWAP',
  ...Object.fromEntries(NATIVE_BASES.map(base => [base + 'USDT', nativeVenueSymbol('okx', base)])) };
const DEDICATED_OKX_IDS: Record<string, string> = { CLUSDT: 'CL-USDT-SWAP', BZUSDT: 'BZ-USDT-SWAP', SKHYUSDT: 'SKHY-USDT-SWAP', SKHYNIXUSDT: 'SKHYNIX-USDT-SWAP', XAUUSDT: 'XAU-USDT-SWAP' };
export function okxInstrumentId(symbol: string, allowNative = false): string | null {
  if (Object.hasOwn(DEDICATED_OKX_IDS, symbol)) return DEDICATED_OKX_IDS[symbol]!;
  return allowNative && isNativeSymbol(symbol) ? nativeVenueSymbol('okx', symbol.slice(0, -4)) : null;
}
