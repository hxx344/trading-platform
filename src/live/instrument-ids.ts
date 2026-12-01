/** OKX contract IDs used by both public readers and the trading connector. */
import { NATIVE_BASES, nativeVenueSymbol } from '../native-spread/symbols.ts';
export const INSTRUMENT_IDS: Record<string, string> = { CLUSDT: 'CL-USDT-SWAP', BZUSDT: 'BZ-USDT-SWAP', SKHYUSDT: 'SKHY-USDT-SWAP', SKHYNIXUSDT: 'SKHYNIX-USDT-SWAP', XAUUSDT: 'XAU-USDT-SWAP',
  ...Object.fromEntries(NATIVE_BASES.map(base => [base + 'USDT', nativeVenueSymbol('okx', base)])) };
