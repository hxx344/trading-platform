// Public Monitor operations. This process owns the venue sockets, abortable network reads, catalogs, rate limits and pagination.
import type { MarketOperations } from './protocol.ts';
import { createChainArbMarket } from '../chain-arb/read.ts';
import { isDepositVenue } from '../chain-arb/model.ts';
import { assertOkxDirectory } from '../chain-arb/okx-network.ts';
import { isObject } from '../contracts.ts';
import { createPerpetualFeed } from '../monitor/perpetual-feed.ts';
import { createMarketReaders } from '../monitor/market-readers.ts';
import { OIL_CANDLE_WINDOW_MS, marketRead } from '../monitor/market-contract.ts';
import { createExchangeReader } from '../monitor/exchanges.ts';
import { createSharedMarketReads } from '../monitor/shared-reads.ts';
import { createBinanceFundingGuard } from '../monitor/binance-funding-guard.ts';
import { perpetualQualityEnv } from '../monitor/quality-config.ts';
import { createVariationalFetch } from '../monitor/variational-transport.ts';
import type { PerpetualOptions } from '../monitor/perpetual.ts';
import { ANTHROPIC_LEG_KEYS, createBinanceGate, validateAnthropicQuote, type AnthropicCandleStarts, type AnthropicFetcher } from '../vendor/anthropic-market.mjs';
import { supportsExchange, type Exchange } from '../vendor/exchange-comparison.mjs';
import { validateHyperliquidHynixQuote } from '../vendor/hynix-market.mjs';
import { createPerpetualExecutionService } from '../vendor/perpetual-depth.mjs';
import { createPerpetualFundingReader } from '../vendor/perpetual-funding-reader.mjs';
import { createPerpetualMetricsReader } from '../vendor/perpetual-metrics-reader.mjs';
import { perpetualMetricsIdentity } from '../vendor/perpetual-market-metrics-service.mjs';
import { diffIpcPerpetualQuote, perpetualPriceIdentity, type IpcPerpetualQuotePatchTuple, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { confirmedListing, listingChanged } from '../vendor/perpetual-price-history.ts';
import { createPerpetualPriceReader } from '../vendor/perpetual-price-reader.mjs';
import { createFundamentalsClient } from '../vendor/perpetual-fundamentals.mjs';
import { fetchPositioning } from '../vendor/perpetual-positioning.mjs';
import { readVariationalPublicFunding, type VariationalFetcher } from '../vendor/variational-market.mjs';
import { anySignal } from '../any-signal.mjs';
import type { FundingRankingFeed } from '../funding-ranking/rank.ts';
import type { ExternalFundingSource } from '../var-screener/external-funding.ts';

const DAY = 86_400_000;
const LEGACY_ANT_BINANCE_ERROR = 'Binance 腿暂停，采集端须更新以读取 ANTUSDT 每股报价';
function fields(input: unknown, names: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !names.includes(key))) throw new Error('公开行情请求字段无效');
  return input as Record<string, unknown>;
}
function timestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('行情时间范围无效');
  return value;
}
function none(value: unknown): void { if (value !== null) throw new Error('公开行情请求字段无效'); }

/** Tests can stand in for individual public venues without opening an account or a database. */
export function createMonitorData({ fetchImpl, now = Date.now, log = (line: string) => process.stderr.write(`${line}\n`), WebSocketImpl,
  perpetual: options = {}, variationalFetch = createVariationalFetch(), env = process.env,
}: { fetchImpl?: AnthropicFetcher; now?: () => number; log?: (line: string) => void; WebSocketImpl?: typeof WebSocket;
  perpetual?: PerpetualOptions; variationalFetch?: VariationalFetcher; env?: Record<string, string | undefined> } = {}): Required<MarketOperations> & { fundingFeed: FundingRankingFeed; screenerFunding: ExternalFundingSource } {
  const gate = createBinanceGate(), fundingGuard = createBinanceFundingGuard({ now }), common = { now, ...(fetchImpl ? { fetchImpl } : {}) };
  const chain = createChainArbMarket({ now, fetchImpl, WebSocketImpl });
  const feedFetch = fundingGuard.wrapFetch(options.fetchImpl ?? fetchImpl ?? fetch, { priority: 'high', mode: 'response' });
  const feed = createPerpetualFeed({ ...common, log, ...options, fetchImpl: feedFetch });
  const stopped = new AbortController(), subscriptions = new Set<() => void>();
  // The cards, the comparison and the collector live in this process, so they share what they would each read (monitor/shared-reads.ts).
  const shared = createSharedMarketReads({ ...common, gate, fundingGuard, quote: feed.quote, signal: stopped.signal });
  const readers = createMarketReaders({ ...common, gate, fundingGuard, shared, lifetime: stopped.signal });
  const exchanges = createExchangeReader({ ...common, log, gate, fundingGuard, shared, oilQuote: () => null, hynixQuote: () => null, ...(WebSocketImpl ? { WebSocketImpl } : {}) });
  const source = (fetcher = fetchImpl) => ({ clock: now, ...(fetcher ? { fetchImpl: fetcher } : {}) });
  const metric = createPerpetualMetricsReader(source(options.metrics?.fetchImpl));
  const fundingFetch = fundingGuard.wrapFetch(options.fundingHistory?.fetchImpl ?? fetchImpl ?? fetch, { priority: 'background', mode: 'response' });
  const funding = createPerpetualFundingReader({ clock: now, fetchImpl: fundingFetch, requestSpacingMs: 350, wideHistory: true });
  const price = createPerpetualPriceReader({ ...source(options.priceHistory?.fetchImpl), requestSpacingMs: 350 });
  const aux = options.quality;
  const fundamentals = aux?.fundamentals ?? createFundamentalsClient({ ...source(aux?.fetchImpl), ...perpetualQualityEnv(env, log), syncTopMarkets: true });
  let execution: ReturnType<typeof createPerpetualExecutionService> | null = null;

  function roundTime(input: unknown): number {
    const at = timestamp(input);
    if (Math.abs(now() - at) > 180_000) throw new Error('回补轮次时间无效');
    return at;
  }
  function range(input: Record<string, unknown>, at: number) {
    const start = timestamp(input.start), end = input.end === undefined ? at : timestamp(input.end);
    if (start > end || end > at) throw new Error('回补范围无效');
    return { start, end };
  }
  function contract(p: Record<string, unknown>, identity = perpetualPriceIdentity) {
    const market = typeof p.exchange === 'string' && typeof p.symbol === 'string' ? feed.market(p.exchange, p.symbol) : undefined;
    if (!market || typeof p.identity !== 'string' || p.identity !== identity(market)) throw new Error('行情合约目录或身份已变化');
    return market;
  }
  async function read(op: string, input: unknown, signal: AbortSignal): Promise<unknown> {
    switch (op) {
      case 'monitor.perpetual.depositCatalog':
      case 'monitor.perpetual.depositBook': {
        const catalog = op === 'monitor.perpetual.depositCatalog';
        const { venue, directory, params, scanning } = fields(input, catalog ? ['venue', 'directory'] : ['venue', 'directory', 'params', 'scanning']);
        if (!isDepositVenue(venue)) throw new Error('交易所不支持实际充值地址核验');
        if (venue === 'okx') assertOkxDirectory(directory, now());
        else if (directory !== null) throw new Error('该行情不接受账户目录');
        const wallet = venue === 'okx' ? directory as import('../chain-arb/okx-network.ts').OkxDirectory : undefined;
        if (catalog) return chain.chainArbCatalog(venue, signal, wallet);
        if (typeof scanning !== 'boolean' || !isObject(params) || (params.venue ?? 'gate') !== venue) throw new Error('行情交易所不一致');
        return chain.chainArbBook(params, signal, wallet, scanning);
      }
      case 'monitor.anthropic.ANTUSDT.quote': none(input); return readers.anthropicQuote(signal);
      case 'monitor.anthropic.quote': {
        none(input);
        const quote = await readers.anthropicQuote(signal);
        return validateAnthropicQuote({ ...quote, binance: null, errors: { ...quote.errors, binance: LEGACY_ANT_BINANCE_ERROR } });
      }
      case 'monitor.oil.quote': none(input); return readers.oilQuote(signal);
      // The Hyperliquid mids: the comparison's Hyperliquid row, and the main quote of executors older than M-2h.
      case 'monitor.hynix.quote': none(input); return readers.hynixQuote(signal);
      case 'monitor.hynix.binance.quote': none(input); return readers.hynixBinanceQuote(signal);
      case 'monitor.hynix.binance.candles': {
        const p = fields(input, ['start', 'end']);
        return readers.hynixBinanceCandles(timestamp(p.start), timestamp(p.end), signal);
      }
      case 'monitor.goldoil.quote': none(input); return readers.goldOilQuote(signal);
      case 'monitor.goldoil.listing': none(input); return readers.goldOilListing(signal);
      case 'monitor.goldoil.candles': {
        // The reader checks the range again (aligned bars, at most one 14-day window, closed by now).
        const p = fields(input, ['start', 'end']), start = timestamp(p.start), end = timestamp(p.end);
        if (end <= start || end > now() || end - start > OIL_CANDLE_WINDOW_MS) throw new Error('金油比 K 线回补范围无效');
        return readers.goldOilCandles(start, end, signal);
      }
      case 'monitor.anthropic.ANTUSDT.candles':
      case 'monitor.anthropic.candles': {
        const p = fields(input, ['starts', 'at', 'ends']), at = roundTime(p.at);
        const starts = fields(p.starts, [...ANTHROPIC_LEG_KEYS]) as AnthropicCandleStarts;
        const ends = p.ends === undefined ? undefined : fields(p.ends, [...ANTHROPIC_LEG_KEYS]) as AnthropicCandleStarts;
        for (const key of ANTHROPIC_LEG_KEYS) {
          const end = ends ? timestamp(ends[key]) : at;
          if (timestamp(starts[key]) > end || end > at) throw new Error('K 线回补范围无效');
        }
        if (op === 'monitor.anthropic.ANTUSDT.candles') return readers.anthropicCandles(starts, at, signal, ends);
        // 旧采集端会按旧合约股数换算。只取其余三腿，Binance 不返回价格，也不推进回补检查点。
        const legacyEnds = { xyz: at, io: at, rh: at, ...ends, binance: starts.binance };
        const batch = await readers.anthropicCandles(starts, at, signal, legacyEnds);
        return { ...batch, errors: { ...batch.errors, binance: LEGACY_ANT_BINANCE_ERROR } };
      }
      case 'monitor.oil.candles': {
        const p = fields(input, ['start', 'end']), start = timestamp(p.start), end = timestamp(p.end);
        if (end <= start || end > now() || end - start > OIL_CANDLE_WINDOW_MS) throw new Error('原油 K 线回补范围无效');
        return readers.oilCandles(start, end, signal);
      }
      case 'monitor.hynix.candles': {
        const p = fields(input, ['start', 'at', 'end']), at = roundTime(p.at), { start, end } = range(p, at);
        return readers.hynixCandles(start, at, signal, p.end === undefined ? undefined : end);
      }
      case 'monitor.variational.marks': none(input); return exchanges.publicVariational();
      case 'monitor.variational.funding': none(input); return readVariationalPublicFunding({ clock: now, fetcher: variationalFetch, signal });
      case 'monitor.exchange.quote':
      case 'monitor.exchange.historyLeg': {
        const p = fields(input, op.endsWith('.quote') ? ['market', 'exchange', 'hynix'] : ['market', 'exchange', 'side', 'range']);
        if ((p.market !== 'hynix' && p.market !== 'oil') || typeof p.exchange !== 'string' || p.exchange === 'variational' || !supportsExchange(p.market, p.exchange)) throw new Error('不支持的交易所');
        const exchange = p.exchange as Exchange;
        if (op.endsWith('.historyLeg')) {
          const bounds = fields(p.range, ['from', 'to']), from = timestamp(bounds.from), to = timestamp(bounds.to);
          if ((p.side !== 'left' && p.side !== 'right') || from > to || to > now() || to - from > (p.market === 'oil' && exchange === 'binance' ? 400 : 60) * DAY) throw Error('资金费回补范围无效');
          return exchanges.rawFunding(p.market, exchange, p.side, { from, to }, signal);
        }
        const saved = p.hynix == null ? null : fields(p.hynix, ['source', 'fetchedAt', 'adr', 'ordinary', 'equivalent', 'spread', 'premium', 'status', 'staleAfterMs', 'lastAttemptAt', 'lastError']);
        const quote = saved ? { ...validateHyperliquidHynixQuote(saved), status: saved.status === 'live' ? 'live' as const : 'snapshot' as const } : null;
        return exchanges.quote(p.market, exchange, quote);
      }
      case 'monitor.perpetual.capabilities': none(input); return { quotePatches: 1, backgroundBooks: 1, fundingWindows: 1 };
      case 'monitor.perpetual.fx':
      case 'monitor.perpetual.books':
      case 'monitor.perpetual.backgroundBooks': {
        if (!execution) throw Object.assign(new Error('合约价差采集未运行'), { status: 503 });
        if (op.endsWith('.fx')) { none(input); return execution.fx(); }
        const { legs } = fields(input, ['legs']);
        if (!Array.isArray(legs) || legs.length !== 2) throw new Error('需要两个公开合约');
        const keys = legs.map(leg => {
          const key = fields(leg, ['exchange', 'symbol', 'identity']);
          if (typeof key.exchange !== 'string' || typeof key.symbol !== 'string' || typeof key.identity !== 'string') throw new Error('公开合约身份无效');
          return { exchange: key.exchange, symbol: key.symbol, identity: key.identity };
        });
        return op.endsWith('.backgroundBooks') ? execution.backgroundBooks(keys) : execution.books(keys);
      }
      case 'monitor.perpetual.metrics': {
        const p = fields(input, ['exchange', 'symbol', 'identity', 'readerState']), market = contract(p, perpetualMetricsIdentity);
        const reading = await marketRead(() => metric(market, { readerState: p.readerState, signal }));
        return { reading, cached: metric.cachedUntil?.(market) ?? [], retryAt: metric.retryAt(market) };
      }
      case 'monitor.perpetual.fundingPage':
      case 'monitor.perpetual.funding':
      case 'monitor.perpetual.price': {
        const page = op.endsWith('.fundingPage'), p = fields(input, page ? ['exchange', 'symbol', 'identity', 'listedAt', 'range', 'cursor'] : ['exchange', 'symbol', 'identity', 'listedAt', 'range']);
        const market = contract(p), bounds = fields(p.range, ['from', 'to']);
        const priceRead = op.endsWith('.price'), listed = confirmedListing(market.listedAt, now());
        // 旧客户端未传上市日时以请求开始时的目录为准。资金费须严格核对未知↔已知的切换。
        const expected = p.listedAt === undefined ? listed : !priceRead && p.listedAt === null ? null : timestamp(p.listedAt);
        const changed = (current: number | null) => priceRead ? listingChanged(expected, current) : expected !== current;
        if (changed(listed)) throw new Error('行情合约目录或身份已变化');
        const window = { from: timestamp(bounds.from), to: timestamp(bounds.to) };
        let result;
        if (priceRead) result = await price(market, window, { signal });
        else if (!page) {
          if (market.exchange === 'bitget') throw new Error('Bitget 资金费需逐页读取');
          result = await funding(market, window, { signal });
        } else {
          const cursor = p.cursor === null ? null : fields(p.cursor, ['page', 'before']);
          result = await funding.bitgetPage(market, window, cursor && { page: timestamp(cursor.page), before: timestamp(cursor.before) }, { signal });
        }
        if (changed(confirmedListing(contract(p).listedAt, now()))) throw new Error('行情合约目录或身份已变化');
        return result;
      }
      case 'monitor.perpetual.positioning': {
        const p = fields(input, ['exchange', 'symbol', 'identity']);
        const quote = typeof p.exchange === 'string' && typeof p.symbol === 'string' ? feed.quote(p.exchange, p.symbol) : null;
        if (!quote || !quote.historyIdentity || quote.historyIdentity !== p.identity) throw new Error('行情合约目录或身份已变化');
        return (aux?.positioningFetch ?? fetchPositioning)(quote, { ...source(aux?.fetchImpl), signal, now: now() });
      }
      case 'monitor.perpetual.fundamentals': {
        const { bases } = fields(input, ['bases']);
        if (!Array.isArray(bases) || bases.length > 32_768 || bases.some(base => typeof base !== 'string' || base.length > 160)) throw new Error('基本面币种列表无效');
        await fundamentals.refresh(bases, { signal });
        return bases.map(base => ({ description: fundamentals.describe(base), value: fundamentals.get(base) ?? null, expiresAt: fundamentals.expiresAt ? fundamentals.expiresAt(base) ?? 0 : now() + 30 * 60_000 }));
      }
      default: throw new Error('未知公开行情操作');
    }
  }
  const operations: Required<MarketOperations> = {
    async call(op, input, signal) {
      const life = anySignal([signal, stopped.signal]); life.throwIfAborted();
      const result = await marketRead(() => read(op, input, life));
      life.throwIfAborted();
      return result;
    },
    stream(op, input, emit, signal) {
      none(input);
      if (op !== 'monitor.perpetual.quotes' && op !== 'monitor.perpetual.quotePatches') throw new Error('未知公开行情订阅');
      signal.throwIfAborted(); stopped.signal.throwIfAborted();
      if (!execution) execution = createPerpetualExecutionService({ ...source(), getQuote: feed.quote, getMarket: feed.market, ...options.execution });
      const patchMode = op === 'monitor.perpetual.quotePatches';
      const sentQuotes = patchMode ? new Map<string, PerpetualQuote>() : null;
      const sentFunding = patchMode ? new Map<string, number>() : null;
      const sentBookTimes = patchMode ? new Map<string, [number, number]>() : null;
      const sameBookTime = (a: [number, number] | null | undefined, b: [number, number] | null): boolean =>
        a === b || (a !== null && a !== undefined && b !== null && a[0] === b[0] && a[1] === b[1]);
      const release = feed.subscribe(event => {
        if (signal.aborted || stopped.signal.aborted) return;
        if (!patchMode) {
          emit(event);
          return;
        }
        if (event.type === 'reset') {
          sentQuotes!.clear();
          sentBookTimes!.clear(); sentFunding!.clear();
          emit(event);
          return;
        }
        if (event.type === 'invalidate') {
          for (const key of event.book) sentBookTimes!.delete(key);
          for (const key of event.funding) sentFunding!.delete(key);
          emit(event);
          return;
        }
        if (event.type !== 'quotes') {
          emit(event);
          return;
        }
        const patches: IpcPerpetualQuotePatchTuple[] = [];
        for (let i = 0; i < event.quotes.length; i++) {
          const quote = event.quotes[i]!;
          const bookTime = event.bookTimes[i] ?? null;
          const fundingTime = event.fundingTimes?.[i] ?? null;
          const key = `${quote.exchange}:${quote.symbol}`;
          const prevQuote = sentQuotes!.get(key);
          const prevBookTime = sentBookTimes!.get(key) ?? null;
          const prevFundingTime = sentFunding!.get(key) ?? null;
          const diff = diffIpcPerpetualQuote(prevQuote, quote);
          if (!diff.hasChanges && prevQuote !== undefined && sameBookTime(prevBookTime, bookTime) && prevFundingTime === fundingTime) continue;
          sentQuotes!.set(key, quote);
          if (bookTime === null) sentBookTimes!.delete(key); else sentBookTimes!.set(key, bookTime);
          if (fundingTime === null) sentFunding!.delete(key); else sentFunding!.set(key, fundingTime);
          patches.push([key, diff.set, diff.unset, bookTime, fundingTime]);
        }
        for (const key of event.removed) {
          sentQuotes!.delete(key);
          sentBookTimes!.delete(key); sentFunding!.delete(key);
        }
        if (patches.length > 0 || event.removed.length > 0) {
          emit({ type: 'quotePatches', patches, removed: event.removed });
        }
      });
      function end() {
        signal.removeEventListener('abort', end); subscriptions.delete(end); release();
        sentQuotes?.clear(); sentBookTimes?.clear(); sentFunding?.clear();
        if (!subscriptions.size) { execution?.stop(); execution = null; metric.stop(); }
      }
      subscriptions.add(end); signal.addEventListener('abort', end, { once: true });
      if (signal.aborted || stopped.signal.aborted) end();
    },
    close() {
      chain.closeChainArb();
      stopped.abort();
      for (const end of subscriptions) end();
      exchanges.stop(); feed.close();
    },
  };
  return {
    ...operations,
    fundingFeed: { read: feed.fundingView, retain: () => feed.subscribe(() => {}) },
    // Ranking's retain() alone does not represent a running executor monitor.
    screenerFunding: { running: () => subscriptions.size > 0, quotes: feed.liveFundingQuotes },
  };
}
