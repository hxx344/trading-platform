// Four-leg combined numbers on the oil page (docs/oil.md 14.1): the executable spread from a four-leg preview's books and
// the four legs' combined funding from the monitor's per-venue funding reads. Kept free of the DOM so tests import it.
import { externalQuoteStale, type ExchangeQuote } from '../../../src/vendor/exchange-comparison.mjs';

const HOURS_PER_YEAR = 8760;
const SHORT: Record<string, string> = { BZUSDT: 'BZ', CLUSDT: 'CL' };

/** A preview leg as the spread reads it: the order side and the book it was previewed against. */
export interface SpreadLeg { venue: string; symbol: string; orderSide: string; quote: { bid: string; ask: string } }
/** total: sold legs' bids minus bought legs' asks, per barrel; venues: each venue's BZ − CL at the prices it trades. */
export interface FourLegSpread { total: number; venues: { venue: string; buysSpread: boolean; value: number }[] }

const positive = (text: string): number | null => { const value = Number(text); return Number.isFinite(value) && value > 0 ? value : null; };

/** The spread the four legs lock in at the previewed touch; null when a venue lacks its BZ or CL leg or a usable quote. */
export function fourLegSpread(parts: readonly (readonly SpreadLeg[])[]): FourLegSpread | null {
  let total = 0;
  const venues: FourLegSpread['venues'] = [];
  for (const legs of parts) {
    const bz = legs.find(leg => leg.symbol === 'BZUSDT'), cl = legs.find(leg => leg.symbol === 'CLUSDT');
    if (!bz || !cl) return null;
    const traded = (leg: SpreadLeg) => positive(leg.orderSide === 'sell' ? leg.quote.bid : leg.quote.ask);
    const b = traded(bz), c = traded(cl);
    if (b === null || c === null) return null;
    venues.push({ venue: bz.venue, buysSpread: bz.orderSide === 'buy', value: b - c });
    total += (bz.orderSide === 'sell' ? b : -b) + (cl.orderSide === 'sell' ? c : -c);
  }
  return { total, venues };
}

/** A held leg as funding reads it: side is the position side (long pays a positive rate). */
export interface FundingLeg { venue: string; symbol: string; side: string }
export interface FundingRead { quote: ExchangeQuote | null; error: string }
export interface FundingLegResult { venue: string; symbol: string; side: string; rate: number; intervalHours: number; hourly: number }
export type FourLegFunding =
  | { ok: true; hourlyPerBarrel: number; annualized: number; legs: FundingLegResult[] }
  | { ok: false; reason: string };

/**
 * The four legs' funding per barrel per hour (+ received, − paid) and its simple annualized rate over the four legs' funding
 * prices, the monitor's exchange comparison rule (src/vendor/exchange-comparison.mjs calculateExchangeSpread) over four legs.
 */
export function fourLegFunding(legs: readonly FundingLeg[], read: (venue: string) => FundingRead, venueName: (venue: string) => string, now: number): FourLegFunding {
  const results: FundingLegResult[] = [];
  let hourly = 0, gross = 0;
  for (const leg of legs) {
    const name = `${venueName(leg.venue)} ${SHORT[leg.symbol] ?? leg.symbol}`;
    const { quote, error } = read(leg.venue);
    if (error || !quote) return { ok: false, reason: error || `${venueName(leg.venue)} 资金费读取中` };
    if (externalQuoteStale(quote, now)) return { ok: false, reason: `${venueName(leg.venue)} 资金费报价已过期` };
    const side = leg.symbol === 'BZUSDT' ? quote.left : leg.symbol === 'CLUSDT' ? quote.right : null;
    if (!side || side.fundingRate === null || side.fundingPrice === null || !side.fundingIntervalHours) return { ok: false, reason: `${name} 资金费率暂不可用` };
    const flow = (leg.side === 'short' ? 1 : -1) * side.fundingPrice * side.fundingRate / side.fundingIntervalHours;
    results.push({ venue: leg.venue, symbol: leg.symbol, side: leg.side, rate: side.fundingRate, intervalHours: side.fundingIntervalHours, hourly: flow });
    hourly += flow;
    gross += side.fundingPrice;
  }
  if (results.length !== 4 || !(gross > 0)) return { ok: false, reason: '四腿不完整' };
  return { ok: true, hourlyPerBarrel: hourly, annualized: hourly / gross * HOURS_PER_YEAR, legs: results };
}
