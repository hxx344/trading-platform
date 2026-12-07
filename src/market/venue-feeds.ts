import type { MarketOperations } from './protocol.ts';
import { checkIdentity, fields, timestamp } from './venue-protocol.ts';
import { createPublicClients } from '../vendor/crossex/clients.mjs';
import { createFundingClient } from '../vendor/crossex/funding-client.mjs';
import { createCandleReader } from '../vendor/crossex/candle-reader.mjs';
import { INTERVALS, TERMINAL_SYMBOL, validCandleRange } from '../vendor/crossex/terminal-data.mjs';
import { createTerminalFeed } from '../vendor/crossex/terminal-feed.mjs';
import { anySignal } from '../any-signal.mjs';

interface VenueReaders {
  depth?: Pick<ReturnType<typeof createPublicClients>, 'loadManualDepth' | 'loadDepth'>;
  funding?: ReturnType<typeof createFundingClient>;
  candles?: ReturnType<typeof createCandleReader>;
  terminal?: ReturnType<typeof createTerminalFeed>;
  resolveLighter?: (symbol: string, signal: AbortSignal) => Promise<unknown>;
}

/** Public collection only. No account files, API credentials, URL input or trading transports are accepted. */
export function createVenueFeeds(readers: VenueReaders = {}): Required<MarketOperations> {
  const stopped = new AbortController();
  const fetcher: typeof fetch = (url, init) => fetch(url, { ...init, signal: init?.signal ? anySignal([stopped.signal, init.signal]) : stopped.signal });
  const clients = createPublicClients({ fetcher, signal: stopped.signal });
  const depths = readers.depth ?? clients, funding = readers.funding ?? createFundingClient({ fetcher, signal: stopped.signal });
  const candles = readers.candles ?? createCandleReader({ fetcher }), terminal = readers.terminal ?? createTerminalFeed();
  const subscriptions = new Set<() => void>();
  async function checkLighterMarket(q: Record<string, unknown>, signal: AbortSignal) {
    if (q.exchange !== 'lighter') return;
    // These feeds can return a market ID alone. Verify its native symbol before using the channel or candle endpoint.
    const resolved = await (readers.resolveLighter ?? clients.resolveManualQuote)(String(q.crossexSymbol), signal);
    const native = resolved as Record<string, unknown> | null;
    if (!native || native.symbol !== q.symbol || native.marketId !== q.marketId) throw new Error('Lighter 行情合约身份已变化');
  }
  async function read(op: string, input: unknown, signal: AbortSignal) {
    if (op === 'crossex.depth' || op === 'crossex.manualDepth') {
      const p = fields(input, ['quote']), manual = op === 'crossex.manualDepth';
      const quote = checkIdentity(p.quote, manual ? 'manual' : 'comparable');
      return manual ? depths.loadManualDepth(quote, signal) : depths.loadDepth(quote, signal);
    }
    if (op === 'crossex.candles') {
      const p = fields(input, ['quote', 'interval', 'from', 'to']), quote = checkIdentity(p.quote, 'manual');
      if (typeof p.interval !== 'string' || !Object.hasOwn(INTERVALS, p.interval)) throw new Error('不支持的 K 线周期');
      let range;
      if (p.from !== undefined || p.to !== undefined) {
        if (!timestamp(p.from) || !timestamp(p.to) || !validCandleRange(p.interval, p.from, p.to, Date.now())) throw new Error('K 线时间区间无效');
        range = { from: p.from, to: p.to };
      }
      await checkLighterMarket(quote, signal);
      return candles(quote, p.interval, signal, range);
    }
    if (op === 'crossex.currentFunding') {
      const p = fields(input, ['quote']), quote = checkIdentity(p.quote, 'either');
      await checkLighterMarket(quote, signal);
      return funding.current(quote, signal);
    }
    if (op === 'crossex.fundingHistory') {
      const p = fields(input, ['quote', 'from', 'to']), quote = checkIdentity(p.quote, 'comparable');
      if (!timestamp(p.from) || !timestamp(p.to) || p.from < 1e12 || p.from > p.to || p.to > Date.now()
        || p.to - p.from > 366 * 86_400_000) throw new Error('公开资金费时间区间无效');
      return funding.read(quote, p.from, p.to, signal);
    }
    throw new Error('未知公开行情操作');
  }
  return {
    async call(op, input, signal) {
      const active = anySignal([signal, stopped.signal]);
      active.throwIfAborted();
      const result = await read(op, input, active);
      active.throwIfAborted();
      return result;
    },
    stream(op, input, emit, signal) {
      signal.throwIfAborted(); stopped.signal.throwIfAborted();
      const send = (value: unknown) => { if (!signal.aborted && !stopped.signal.aborted) emit(value); };
      let release: () => void;
      if (op === 'crossex.terminal') {
        const p = fields(input, ['symbol']);
        if (typeof p.symbol !== 'string' || !TERMINAL_SYMBOL.test(p.symbol)) throw new Error('CrossEx 订阅合约无效');
        release = terminal.subscribe(p.symbol, { data(frame) { send({ type: 'frame', frame }); }, down() { send({ type: 'down' }); } });
      } else throw new Error('未知公开行情订阅');
      function stop() {
        signal.removeEventListener('abort', stop); subscriptions.delete(stop); release();
      }
      subscriptions.add(stop); signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted || stopped.signal.aborted) stop();
    },
    close() {
      stopped.abort();
      for (const stop of subscriptions) stop();
      terminal.close();
    },
  };
}
