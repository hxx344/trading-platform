import { nativeVenueSymbol } from '../live/native-symbols.ts';
import type { NativePair } from '../native-contracts.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';

export interface FundingSignal { gapPct: number; identity: string }
export type FundingQuoteReader = (exchange: string, symbol: string) => (Pick<PerpetualQuote,
  'exchange' | 'symbol' | 'base' | 'quoteCurrency' | 'multiplier' | 'collateralCurrency' | 'assetClass' | 'comparable'
  | 'historyIdentity' | 'listedAt' | 'delisting' | 'delistingAt' | 'fundingAt' | 'fundingRate' | 'fundingIntervalHours'
  | 'nextFundingAt' | 'bidAskAt'> & { rawBase?: string; contractKind?: string; settlementCurrency?: string }) | undefined;

/** Read both sides synchronously from the connected monitor. No REST fallback at the send boundary. */
export function fundingSignal(pair: NativePair, read: FundingQuoteReader, now: number): FundingSignal | null {
  const base = pair.symbol.slice(0, -4);
  const rates: number[] = [], identities: unknown[] = [];
  for (const venue of [pair.longVenue, pair.shortVenue]) {
    const symbol = nativeVenueSymbol(venue, pair.symbol);
    const q = read(venue, symbol);
    if (!q || q.exchange !== venue || q.symbol !== symbol || q.base !== base || (q.rawBase && q.rawBase !== base)
      || q.assetClass !== 'crypto' || q.comparable === false || q.delisting || (q.delistingAt ?? 0) > 0
      || !q.historyIdentity || (q.multiplier ?? 1) !== 1 || q.contractKind === 'quanto' || q.quoteCurrency !== 'USDT'
      || (q.collateralCurrency ?? 'USDT') !== 'USDT' || (q.settlementCurrency ?? 'USDT') !== 'USDT') return null;
    const { fundingAt, fundingRate, fundingIntervalHours: hours, nextFundingAt: next, bidAskAt } = q;
    if (!fundingAt || !bidAskAt || !next || !hours || fundingRate == null
      || ![fundingAt, bidAskAt, next, hours, fundingRate, now].every(Number.isFinite)
      || fundingAt > now + 1000 || now - fundingAt > 120_000 || bidAskAt > now + 1000 || now - bidAskAt > 30_000
      || hours < 1 || hours > 24 || next <= now || next - now > hours * 3_600_000 + 5_000 || Math.abs(fundingRate) > 1) return null;
    rates.push(fundingRate * 8760 / hours);
    identities.push([q.historyIdentity, q.listedAt ?? null]);
  }
  return { gapPct: (rates[1]! - rates[0]!) * 100, identity: JSON.stringify(identities) };
}
