import { VenueError } from '../connector.ts';
import { isBookSymbol, parseQuote, type CexVenue, type Quote, type Venue } from '../contracts.ts';
import { binanceSymbol, PEPE_SYMBOL, perPepe } from './pepe-units.ts';
import { cmp } from '../decimal.ts';
import { exchange, type FetchLike } from './http.ts';
import { okxInstrumentId } from './instrument-ids.ts';
import { amount, list, millis, record, ShapeError } from './values.ts';

function isCexVenue(venue: Venue): venue is CexVenue {
  return venue === 'binance' || venue === 'bybit' || venue === 'okx';
}

const SAFE_SYMBOL = /^[A-Z0-9]{2,24}USDT$/;

export interface ReadPublicBookOptions {
  /** Connector already validated venue-specific read admission (e.g. Binance 1000* / 1M* multiplier crypto). */
  allowExtraSymbol?: boolean;
}

/** A signed account is never needed for these fixed public top-of-book endpoints. */
export async function readPublicBook(
  venue: Venue,
  symbol: string,
  signal: AbortSignal,
  fetchImpl: FetchLike = fetch,
  now = Date.now,
  timeoutMs = 8000,
  options?: ReadPublicBookOptions,
): Promise<Quote> {
  if (!isCexVenue(venue)) throw new VenueError('read-failed', `${venue} 不支持公开盘口读取`);
  const okxInstId = venue === 'okx' ? okxInstrumentId(symbol, true) : null;
  const symbolAllowed = options?.allowExtraSymbol ? SAFE_SYMBOL.test(symbol) : isBookSymbol(venue, symbol);
  if (!symbolAllowed || (venue === 'okx' && !okxInstId)) throw new VenueError('read-failed', `${symbol} 不在可读合约内`);
  const url = venue === 'binance' ? 'https://fapi.binance.com/fapi/v1/depth?' + new URLSearchParams({ symbol: binanceSymbol(symbol), limit: '5' })
    : venue === 'bybit' ? 'https://api.bybit.com/v5/market/orderbook?' + new URLSearchParams({ category: 'linear', symbol, limit: '1' })
    : 'https://www.okx.com/api/v5/market/books?' + new URLSearchParams({ instId: okxInstId!, sz: '1' });
  const reply = await exchange(fetchImpl, timeoutMs, { method: 'GET', url, maxBytes: 16_384 }, { signal });
  const receivedAt = now();
  if (reply.status !== 200) throw new VenueError('read-failed', `公开盘口请求失败（HTTP ${reply.status}）`);
  try {
    const value = record(reply.data, '盘口应答');
    let bid: string, ask: string, sourceTime: number;
    if (venue === 'binance') {
      const parseSide = (raw: unknown, name: string, descending: boolean): string => {
        const levels = list(raw, name, 20).map(pair => {
          const entry = list(pair, `${name}档位`, 4);
          if (entry.length < 2) throw new ShapeError(`${name}档位缺失`);
          const price = amount(entry[0], `${name}价`);
          amount(entry[1], `${name}量`);
          return price;
        });
        if (levels.length === 0) throw new ShapeError(`${name}为空`);
        for (let i = 1; i < levels.length; i++) {
          const order = cmp(levels[i]!, levels[i - 1]!);
          if (descending ? order >= 0 : order <= 0) throw new ShapeError(`${name}价格顺序无效`);
        }
        return levels[0]!;
      };
      bid = parseSide(value.bids, '买盘', true);
      ask = parseSide(value.asks, '卖盘', false);
      if (symbol === PEPE_SYMBOL) {
        if (value.s !== undefined && value.s !== binanceSymbol(symbol)) throw new ShapeError('Binance 盘口合约与请求不一致');
        bid = perPepe(bid);
        ask = perPepe(ask);
      }
      sourceTime = millis(value.E ?? value.T, '盘口时间');
    } else {
      const bybit = venue === 'bybit';
      if (bybit ? value.retCode !== 0 : value.code !== '0') throw new ShapeError('交易所未返回有效盘口');
      const book = bybit ? record(value.result, '盘口') : record(list(value.data, '盘口记录', 1)[0], '盘口');
      if (bybit ? book.s !== symbol : book.instId !== undefined && book.instId !== okxInstId) throw new ShapeError('盘口合约与请求不一致');
      const level = (side: unknown, name: string) => {
        const levels = list(side, name, 1), top = list(levels[0], name, bybit ? 2 : 4);
        if (levels.length !== 1 || top.length < 2) throw new ShapeError(`${name}缺失`);
        amount(top[1], name + '数量');
        return amount(top[0], name);
      };
      bid = level(bybit ? book.b : book.bids, '买一价'); ask = level(bybit ? book.a : book.asks, '卖一价');
      sourceTime = millis(book.ts, '盘口时间');
    }
    if (cmp(bid, ask) >= 0) throw new ShapeError('盘口交叉');
    return parseQuote({ venue, symbol, bid, ask, receivedAt, sourceTime, connectionGeneration: 0, sequence: null, complete: true }, venue, symbol);
  } catch (error) {
    if (error instanceof ShapeError) throw new VenueError('read-failed', `公开盘口应答无法使用：${error.message}`);
    throw error;
  }
}
