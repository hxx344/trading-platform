import type { MarketClient } from '../market/ipc.ts';
import type { CandleRange } from '../vendor/crossex/candle-reader.mjs';
import { publicIdentity } from '../market/venue-protocol.ts';
import { AppError, validateBooks } from '../vendor/crossex/model.mjs';
import type { TerminalFeed } from '../vendor/crossex/terminal-feed.mjs';
import { anySignal } from '../any-signal.mjs';

export function remoteCrossexReaders(market: MarketClient) {
  const stopped = new AbortController();
  const signal = () => anySignal([stopped.signal], 25_000);
  const previousBooks = new Map<string, { lease: string; at: number }>();
  const call = <T>(op: string, input: unknown, request?: AbortSignal) => market.call<T>(op, input, request ? anySignal([request, signal()]) : signal()).catch(error => {
    const status = typeof error?.status === 'number' && error.status >= 400 && error.status <= 599 ? error.status : 503;
    throw new AppError('CrossEx 公开行情读取失败', status);
  });
  const depth = (op: string) => async (quote: Record<string, unknown>) => {
    const lease = market.epoch();
    const book = await call<Record<string, unknown>>(op, { quote: publicIdentity(quote) });
    if (!lease || market.epoch() !== lease || !book || ['exchange', 'symbol', 'base', 'quoteCurrency'].some(key => book[key] !== quote[key])) throw new AppError('CrossEx 深度连接或合约身份已变化', 503);
    const at = Date.now(), key = JSON.stringify([quote.exchange, quote.symbol]), previous = previousBooks.get(key);
    validateBooks([book, book], at);
    if (typeof book.at !== 'number' || previous && (book.at < previous.at || lease !== previous.lease && book.at === previous.at)) throw new AppError('CrossEx 深度来源时间回退或重复', 503);
    if (previousBooks.size >= 256 && !previous) {
      for (const [name, seen] of previousBooks) if (seen.at + 10000 < at) previousBooks.delete(name);
      if (previousBooks.size >= 256) throw new AppError('CrossEx 行情查询繁忙', 429);
    }
    previousBooks.set(key, { at: book.at, lease });
    return { ...book, at: book.at, isCurrent: () => market.epoch() === lease };
  };
  const publicFeed: TerminalFeed = {
    subscribe(symbol, listener) {
      return market.stream('crossex.terminal', { symbol }, { down: listener.down, data(value) {
        if (!value || typeof value !== 'object') return;
        const msg = value as Record<string, unknown>;
        if (msg.type === 'down') listener.down();
        else if (msg.type === 'frame') listener.data(msg.frame);
      } });
    },
    close() { stopped.abort(); },
  };
  const manualDepthReader = depth('crossex.manualDepth');
  return {
    marketOptions: { depthReader: depth('crossex.depth'), manualDepthReader,
      currentFundingReader: (quote: Record<string, unknown>) => call('crossex.currentFunding', { quote: publicIdentity(quote) }) },
    terminalOptions: { publicFeed, depthReader: manualDepthReader,
      candleReader: (quote: Record<string, unknown>, interval: string, request?: AbortSignal, range?: CandleRange) =>
        call('crossex.candles', { quote: publicIdentity(quote), interval, ...range }, request) },
  };
}
