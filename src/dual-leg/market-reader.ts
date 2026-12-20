// Each market owns a reader with its own books and account snapshots. The service polls them independently.
import type { VenueConnector } from '../connector.ts';
import { CEX_VENUES, VENUE_NAMES, accountKey, checkQuoteFresh, parseAccountSnapshot, parseQuote, positionOf, type AccountBinding, type Venue } from '../contracts.ts';
import { sub } from '../decimal.ts';
import type { PushedBook, PushedBooks } from './pushed-books.ts';
import { MARKET_READ_MS, MARKET_TIMEOUT_MS, POSITIONS_READ_MS, POSITIONS_TIMEOUT_MS, QUOTE_FUTURE_MS, QUOTE_MAX_AGE_MS, boundedRead } from './read-timing.ts';

/** `receivedAt` is this host's receive time for a REST read and the venue's book time for a pushed one (`source`). */
export type BookSource = 'pushed' | 'rest';
export interface BookSlot { bid: string | null; ask: string | null; receivedAt: number | null; sourceAt?: number; source: BookSource | null; failedAt: number | null; error: string | null }
interface PositionSlot { long: Record<string, string> | null; short: Record<string, string> | null; openOrders: number | null; receivedAt: number | null; failedAt: number | null; error: string | null }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);

export type MarketReadConnector = Pick<VenueConnector, 'venue' | 'quote' | 'quoteCurrent' | 'account'>;

export interface MarketReadOptions {
  connectors: readonly MarketReadConnector[];
  accounts: readonly AccountBinding[];
  now?: () => number;
  quoteTimeoutMs?: number;
  positionsTimeoutMs?: number;
  /** A leg without a usable pushed book falls back to its connector. */
  pushed?: PushedBooks;
  marketEpoch?: () => string | null;
}

/**
 * The books of these contracts on each configured venue and the accounts' positions in them, read on demand; a failed read
 * keeps the last good value and records the failure for the views and rules.
 */
export function createMarketReader({ connectors, accounts, symbols, now = Date.now, quoteTimeoutMs = MARKET_TIMEOUT_MS, positionsTimeoutMs = POSITIONS_TIMEOUT_MS, pushed, marketEpoch }: MarketReadOptions & { symbols: readonly string[] }) {
  const venues = connectors.map(connector => connector.venue);
  const books = new Map<string, BookSlot>();
  const origins = new WeakMap<BookSlot, { epoch?: string | null; sourceTime: number }>();
  const pushedFor = (venue: Venue, symbol: string): PushedBook | null => {
    try { return pushed?.(venue, symbol) ?? null; } catch { return null; }
  };
  // Whether the source a pushed book came from still stands. Age alone does not end it: the next round reads the leg over
  // REST, and every user of a book applies its own age limit. A source that cannot tell is trusted only while it has a
  // usable book, and a lookup that throws counts as lost.
  const pushedLive = (venue: Venue, symbol: string): boolean => {
    try { return pushed?.live ? pushed.live(venue, symbol) : !!pushed?.(venue, symbol); } catch { return false; }
  };
  const slot = (venue: Venue, symbol: string): BookSlot => {
    const key = `${venue}:${symbol}`;
    let found = books.get(key);
    if (!found) { found = { bid: null, ask: null, receivedAt: null, source: null, failedAt: null, error: null }; books.set(key, found); }
    if (found.receivedAt !== null && !found.error) {
      const epochLost = marketEpoch !== undefined && (() => {
        const epoch = marketEpoch();
        return !epoch || origins.get(found)?.epoch !== epoch;
      })();
      if (epochLost || (found.source === 'pushed' && !pushedLive(venue, symbol))) {
        found.error = '原盘口来源已失效，等待新盘口';
      }
    }
    return found;
  };
  const positions = new Map<string, PositionSlot>(accounts.map(account => [accountKey(account), { long: null, short: null, openOrders: null, receivedAt: null, failedAt: null, error: null }]));
  let quotesReadAt: number | null = null, positionsReadAt: number | null = null;
  // A newer refresh owns its results, including failures, even when both rounds start in the same millisecond.
  let quoteRound = 0, positionRound = 0;

  async function refreshQuotes(): Promise<void> {
    const round = ++quoteRound;
    await Promise.all(connectors.flatMap(connector => symbols.map(async symbol => {
      const target = slot(connector.venue, symbol);
      // A push must reach the last source time, displayed timestamp and start of the last failed REST read.
      // A failing lookup counts as no pushed book. A failed REST read is dated when it started: a read that times out lands
      // MARKET_TIMEOUT_MS later, and dating it then would leave a pushed book only the half-second gap before the next round.
      const book = pushedFor(connector.venue, symbol);
      const epoch = marketEpoch?.();
      const earliestPushAt = Math.max(origins.get(target)?.sourceTime ?? -Infinity, target.receivedAt ?? -Infinity, target.failedAt ?? -Infinity);
      if (book && (!marketEpoch || epoch) && book.at >= earliestPushAt) {
        const effectiveAt = Math.min(book.at, now());
        origins.set(target, { epoch, sourceTime: book.at });
        Object.assign(target, { bid: book.bid, ask: book.ask, receivedAt: book.at, sourceAt: effectiveAt, source: 'pushed', error: null });
        return;
      }
      const startedAt = now();
      try {
        const response = await boundedRead(signal => connector.quote(symbol, { signal }), quoteTimeoutMs);
        if (round !== quoteRound) return;
        const quote = parseQuote(response, connector.venue, symbol);
        checkQuoteFresh(quote, now(), QUOTE_MAX_AGE_MS, QUOTE_FUTURE_MS);
        const freshEpoch = marketEpoch?.(), current = connector.quoteCurrent?.(quote);
        // A disconnected IPC client may acquire a connection during the read and vouch for that quote.
        const sameConnection = epoch === freshEpoch || (epoch === null && current === true);
        if (current === false || (marketEpoch && (!freshEpoch || !sameConnection))) throw new Error('行情连接已切换，等待新盘口');
        const sourceTime = quote.sourceTime ?? quote.receivedAt;
        const at = Math.min(sourceTime, quote.receivedAt);
        // Clamping a fast venue clock keeps the freshness window conservative but loses the original ordering.
        if (sourceTime < (origins.get(target)?.sourceTime ?? -Infinity) || at < (target.sourceAt ?? -Infinity)) {
          throw new Error('交易所返回了更早的盘口');
        }
        origins.set(target, { epoch: freshEpoch, sourceTime });
        Object.assign(target, { bid: quote.bid, ask: quote.ask, receivedAt: quote.receivedAt, sourceAt: at, source: 'rest', error: null });
      } catch (error) {
        if (round === quoteRound) Object.assign(target, { failedAt: startedAt, error: message(error) });
      }
    })));
    if (round === quoteRound) quotesReadAt = now();
  }

  async function refreshPositions(): Promise<void> {
    const round = ++positionRound;
    await Promise.all(accounts.map(async account => {
      const target = positions.get(accountKey(account))!, connector = connectors.find(item => item.venue === account.venue);
      try {
        if (!connector) throw new Error(`${VENUE_NAMES[account.venue]} 连接器不可用`);
        const response = await boundedRead(signal => connector.account(account, symbols, { signal }), positionsTimeoutMs);
        if (round !== positionRound) return;
        const snapshot = parseAccountSnapshot(response, account.venue);
        if (snapshot.accountId !== account.accountId) throw new Error(`${VENUE_NAMES[account.venue]} 账户真实身份与配置不一致`);
        const side = (which: 'long' | 'short') => Object.fromEntries(symbols.map(symbol => [symbol, positionOf(snapshot, symbol, which)]));
        Object.assign(target, { long: side('long'), short: side('short'), openOrders: snapshot.openOrders.filter(order => symbols.includes(order.symbol)).length, receivedAt: snapshot.receivedAt, error: null });
      } catch (error) {
        if (round === positionRound) Object.assign(target, { failedAt: now(), error: message(error) });
      }
    }));
    if (round === positionRound) positionsReadAt = now();
  }

  /** Account ids masked like every other page view. */
  function positionsView() {
    return {
      readAt: positionsReadAt, readEveryMs: POSITIONS_READ_MS, timeoutMs: positionsTimeoutMs,
      accounts: accounts.map(account => ({ venue: account.venue, accountId: account.accountId.length > 4 ? `***${account.accountId.slice(-4)}` : '***', accountMode: account.accountMode, ...positions.get(accountKey(account))! })),
    };
  }
  const header = () => ({ now: now(), readAt: quotesReadAt, readEveryMs: MARKET_READ_MS, timeoutMs: quoteTimeoutMs });
  const book = (venue: Venue, symbol: string) => ({ venue, symbol, ...slot(venue, symbol) });
  const oldest = (...slots: BookSlot[]): number | null => slots.some(item => item.receivedAt === null)
    ? null
    : Math.min(...slots.map(item => Math.min(item.sourceAt ?? (item.receivedAt as number), item.receivedAt as number)));
  /**
   * One contract across every two configured venues, in VENUES order (Binance–Bybit, Binance–OKX, Bybit–OKX):
   * firstOverSecond = first bid − second ask (sell on the first, buy on the second), secondOverFirst the other way.
   */
  const crossExchange = () => {
    const configured = CEX_VENUES.filter(venue => venues.includes(venue));
    const pairs = configured.flatMap((first, index) => configured.slice(index + 1).map(second => [first, second] as const));
    const spread = (high: BookSlot, low: BookSlot) => high.error === null && low.error === null && high.bid !== null && low.ask !== null ? sub(high.bid, low.ask) : null;
    return pairs.flatMap(([first, second]) => symbols.map(symbol => {
      const a = slot(first, symbol), b = slot(second, symbol);
      const valid = a.error === null && b.error === null;
      return { symbol, first, second, firstOverSecond: spread(a, b), secondOverFirst: spread(b, a), receivedAt: valid ? oldest(a, b) : null };
    }));
  };
  return { venues, symbols, slot, book, oldest, header, crossExchange, refreshQuotes, refreshPositions, positionsView };
}
