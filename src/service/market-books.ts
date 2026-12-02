import { VenueError, type VenueConnector } from '../connector.ts';
import { BOOK_SYMBOLS, parseQuote, type CexVenue } from '../contracts.ts';
import type { MarketClient } from '../market/ipc.ts';

/** Binds each normalized quote to the local lifetime of the private connection that supplied it. */
export function useMarketBooks(connector: VenueConnector, client: MarketClient): void {
  let lastEpoch: string | null = null, generation = 0;
  const fallbackQuote = connector.quote.bind(connector);
  const inBookCatalog = (venue: string, symbol: string): boolean =>
    (venue === 'binance' || venue === 'bybit' || venue === 'okx') && BOOK_SYMBOLS[venue as CexVenue].includes(symbol);
  connector.quote = async (symbol, options) => {
    if (!inBookCatalog(connector.venue, symbol)) return fallbackQuote(symbol, options);
    const quote = parseQuote(await client.call('books.quote', { venue: connector.venue, symbol }, options.signal), connector.venue, symbol);
    const epoch = client.epoch();
    if (epoch === null || quote.sourceTime === null) throw new VenueError('read-failed', '缺少可核验的交易所盘口');
    if (epoch !== lastEpoch) { lastEpoch = epoch; generation++; }
    return { ...quote, connectionGeneration: generation };
  };
  connector.quoteCurrent = quote => !inBookCatalog(quote.venue, quote.symbol)
    || (lastEpoch !== null && lastEpoch === client.epoch() && quote.connectionGeneration === generation);
}
