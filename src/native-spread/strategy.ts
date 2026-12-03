import { meetsThreshold, spreadPrices, type NativeBooks } from '../native-contracts.ts';

/** Decides whether an already validated pair of books meets the immediate opening threshold. */
export function decideNativeOpen(books: NativeBooks, openPercent: string) {
  if (!meetsThreshold('open', books, openPercent)) return null;
  return { action: 'open' as const, reason: 'open_threshold' as const, bounds: spreadPrices('open', books) };
}
