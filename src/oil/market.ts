import { OIL_SYMBOLS } from '../contracts.ts';
import { sub } from '../decimal.ts';
import { createMarketReader, type BookSlot, type MarketReadOptions } from '../dual-leg/market-reader.ts';

const BZ = 'BZUSDT', CL = 'CLUSDT';

/**
 * Spreads in USDT per barrel. The live connectors list oil at contract size 1 (notional = quantity × contract size × price),
 * so a price is already per barrel and two prices subtract directly.
 * - same venue, BZ − CL: sell = BZ bid − CL ask (sell BZ, buy CL: what shorting the spread gets), buy = BZ ask − CL bid
 *   (what going long the spread costs).
 * - one contract across every two configured venues: first bid − second ask and second bid − first ask (reader.crossExchange).
 */
export function createOilMarket(options: MarketReadOptions) {
  const reader = createMarketReader({ ...options, symbols: OIL_SYMBOLS });
  const { venues, slot, book, oldest } = reader;
  const spread = (high: BookSlot, low: BookSlot) => high.error === null && low.error === null && high.bid !== null && low.ask !== null ? sub(high.bid, low.ask) : null;
  function view() {
    return {
      ...reader.header(),
      books: venues.flatMap(venue => OIL_SYMBOLS.map(symbol => book(venue, symbol))),
      sameExchange: venues.map(venue => {
        const bz = slot(venue, BZ), cl = slot(venue, CL);
        const valid = bz.error === null && cl.error === null;
        return { venue, sell: spread(bz, cl), buy: valid && bz.ask !== null && cl.bid !== null ? sub(bz.ask, cl.bid) : null, receivedAt: valid ? oldest(bz, cl) : null };
      }),
      crossExchange: reader.crossExchange(),
    };
  }
  return { refreshQuotes: reader.refreshQuotes, refreshPositions: reader.refreshPositions, view, positionsView: reader.positionsView };
}
export type OilMarket = ReturnType<typeof createOilMarket>;
