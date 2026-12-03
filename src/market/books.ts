import { bindMarketOperations } from './module-capabilities.ts';
import { CEX_VENUES, exactKeys, isBookSymbol, oneOf, reject } from '../contracts.ts';
import type { FetchLike } from '../live/http.ts';
import { readPublicBook } from '../live/public-books.ts';
import { MarketError, type MarketOperations } from './protocol.ts';

export { readPublicBook };

export function createBookOperations(fetchImpl?: FetchLike): MarketOperations {
  return bindMarketOperations('books', { call: 'required' }, {
    async call(op, input, signal) {
      if (op !== 'books.quote') throw new MarketError('未知盘口读取', 404);
      const body = exactKeys(input, ['venue', 'symbol']);
      const venue = oneOf(body.venue, CEX_VENUES, '交易所');
      if (typeof body.symbol !== 'string' || !isBookSymbol(venue, body.symbol)) return reject('invalid_value', '合约无效');
      return readPublicBook(venue, body.symbol, signal, fetchImpl);
    },
  });
}
