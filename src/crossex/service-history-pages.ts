import { ReadFailure } from './client.ts';
import { historyRowKey } from './history.ts';
import type { Ledger } from './ledger.ts';
import { parseSymbolInfo } from './pair.ts';
import type { HistoryKind, HistoryTruncatedReason, Order, Trade, Venue, HistoryPageReply, CrossExClient } from './types.ts';
import { reason, type ServiceReads } from './service-access.ts';

const HISTORY_PAGE_SIZE = 100;
const HISTORY_BATCH_PAGES = 5;
const HISTORY_BATCH_DEADLINE_MS = 12_000;
const HISTORY_MAX_CONCURRENCY = 3;
const HISTORY_MAX_PAGES_PER_STREAM = 50;
const HISTORY_MAX_ROWS_PER_KIND = 10_000;

export interface HistoryStreamCache<T extends Order | Trade> {
  venue: Venue;
  symbol: string;
  kind: HistoryKind;
  rows: Map<string, T>;
  loadedPages: number;
  nextPage: number;
  complete: boolean;
  hasMore: boolean;
  truncatedReason: HistoryTruncatedReason | null;
  error: string | null;
  overlapDetected: boolean;
  reportedTotal: number | null;
}

function emptyStream<T extends Order | Trade>(venue: Venue, symbol: string, kind: HistoryKind): HistoryStreamCache<T> {
  return {
    venue, symbol, kind, rows: new Map<string, T>(), loadedPages: 0, nextPage: 1,
    complete: false, hasMore: true, truncatedReason: null, error: null,
    overlapDetected: false, reportedTotal: null,
  };
}

function cloneStream<T extends Order | Trade>(source: HistoryStreamCache<T>): HistoryStreamCache<T> {
  return { ...source, rows: new Map(source.rows) };
}

type Stream = HistoryStreamCache<Order> | HistoryStreamCache<Trade>;
type CachedStreams = {
  orderStreams: Map<string, HistoryStreamCache<Order>>;
  tradeStreams: Map<string, HistoryStreamCache<Trade>>;
};

function createStreams(targetSyms: string[], baseCache: CachedStreams | null) {
  const orderStreams = new Map<string, HistoryStreamCache<Order>>();
  const tradeStreams = new Map<string, HistoryStreamCache<Trade>>();
  for (const sym of targetSyms) {
    const info = parseSymbolInfo(sym);
    if (!info) continue;
    orderStreams.set(
      sym,
      baseCache?.orderStreams.get(sym)
        ? cloneStream(baseCache.orderStreams.get(sym)!)
        : emptyStream<Order>(info.venue, sym, 'orders'),
    );
    tradeStreams.set(
      sym,
      baseCache?.tradeStreams.get(sym)
        ? cloneStream(baseCache.tradeStreams.get(sym)!)
        : emptyStream<Trade>(info.venue, sym, 'trades'),
    );
  }
  const countKindRows = (kind: HistoryKind) => {
    const map = kind === 'orders' ? orderStreams : tradeStreams;
    let sum = 0;
    for (const st of map.values()) sum += st.rows.size;
    return sum;
  };
  // Prioritize trades before orders so slow order endpoints cannot starve the primary trades view.
  const tasks: Array<HistoryStreamCache<Order> | HistoryStreamCache<Trade>> = [
    ...[...tradeStreams.values()],
    ...[...orderStreams.values()],
  ].filter(s => s.hasMore);
  return { orderStreams, tradeStreams, tasks, countKindRows };
}

function applyPage(stream: Stream, reply: HistoryPageReply, pageNum: number, countKindRows: (kind: HistoryKind) => number) {
  stream.error = null;
  const { rawCount, foreignVenueCount, nonKoruCount, headers } = reply;
  const rowsMap = stream.rows as Map<string, Order | Trade>;
  const insertUpToCap = (items: readonly (Order | Trade)[]) => {
    let hitCap = false;
    for (const item of items) {
      const key = historyRowKey(item);
      if (rowsMap.has(key)) continue;
      if (countKindRows(stream.kind) >= HISTORY_MAX_ROWS_PER_KIND) {
        hitCap = true;
        break;
      }
      rowsMap.set(key, item);
    }
    return hitCap;
  };
  // L093: strict stop/completeness order for page >= 1.
  if (foreignVenueCount > 0 || nonKoruCount > 0) {
    insertUpToCap(reply.rows);
    stream.loadedPages = Math.max(stream.loadedPages, pageNum);
    stream.nextPage = pageNum + 1;
    stream.complete = false;
    stream.hasMore = false;
    stream.truncatedReason = 'filter-mismatch';
    return false;
  }
  const expectedOffset = (pageNum - 1) * HISTORY_PAGE_SIZE;
  const badOffset = headers.offset !== null && headers.offset !== expectedOffset;
  const badLimit = headers.limit !== null && (headers.limit < rawCount || (rawCount < HISTORY_PAGE_SIZE && headers.limit <= rawCount));
  const totalTooSmall = headers.total !== null && headers.total < expectedOffset + rawCount;
  if (headers.headerInvalid || headers.hasContentRange || badOffset || badLimit || totalTooSmall) {
    insertUpToCap(reply.rows);
    stream.loadedPages = Math.max(stream.loadedPages, pageNum);
    stream.nextPage = pageNum + 1;
    stream.complete = false;
    stream.hasMore = false;
    stream.truncatedReason = 'pagination-mismatch';
    return false;
  }
  if (headers.total !== null) stream.reportedTotal = headers.total;
  if (rawCount === 0) {
    stream.loadedPages = Math.max(stream.loadedPages, pageNum);
    stream.nextPage = pageNum + 1;
    if (headers.total === null || headers.total <= expectedOffset) {
      stream.complete = true;
      stream.hasMore = false;
      stream.truncatedReason = null;
    } else {
      stream.complete = false;
      stream.hasMore = false;
      stream.truncatedReason = 'pagination-mismatch';
    }
    return false;
  }
  const newItems: (Order | Trade)[] = [];
  let overlapped = 0;
  for (const item of reply.rows) {
    if (rowsMap.has(historyRowKey(item))) overlapped++;
    else newItems.push(item);
  }
  if (newItems.length === 0) {
    stream.overlapDetected = true;
    stream.loadedPages = Math.max(stream.loadedPages, pageNum);
    stream.nextPage = pageNum + 1;
    stream.complete = false;
    stream.hasMore = false;
    stream.truncatedReason = 'no-progress';
    return false;
  }
  if (overlapped > 0) stream.overlapDetected = true;
  if (countKindRows(stream.kind) + newItems.length > HISTORY_MAX_ROWS_PER_KIND) {
    stream.complete = false;
    stream.hasMore = false;
    stream.truncatedReason = 'memory-cap';
    return false;
  }
  for (const item of newItems) {
    rowsMap.set(historyRowKey(item), item);
  }
  stream.loadedPages = Math.max(stream.loadedPages, pageNum);
  stream.nextPage = pageNum + 1;
  if (rawCount < HISTORY_PAGE_SIZE) {
    if (headers.total === null || headers.total <= expectedOffset + rawCount) {
      stream.complete = true;
      stream.hasMore = false;
      stream.truncatedReason = null;
    } else {
      stream.complete = false;
      stream.hasMore = false;
      stream.truncatedReason = 'pagination-mismatch';
    }
    return false;
  }
  return true;
}

// 一批共用截止时间、并发游标和鉴权失败信号。原始回包的在途登记独立于页面缓存寿命。
export function historyWorkers(
  { book, reads, now }: Pick<ServiceReads, 'book' | 'reads' | 'now'>,
  api: CrossExClient, targetSyms: string[], baseCache: CachedStreams | null,
  currentBindingVersion: string, binding: NonNullable<Ledger['binding']>, sourceChanged: () => boolean,
) {
  const { orderStreams, tradeStreams, tasks, countKindRows } = createStreams(targetSyms, baseCache);
  const deadline = now() + HISTORY_BATCH_DEADLINE_MS;
  let abortAll = false;
  let authError: ReadFailure | null = null;
  let totalSuccessPages = 0;
  let firstNonAuthError: string | null = null;
  const staleRun = () => abortAll || sourceChanged();
  let cursor = 0;
  const runStream = async (stream: HistoryStreamCache<Order> | HistoryStreamCache<Trade>) => {
    for (let step = 0; step < HISTORY_BATCH_PAGES; step++) {
      if (staleRun()) return;
      if (countKindRows(stream.kind) >= HISTORY_MAX_ROWS_PER_KIND) {
        stream.complete = false;
        stream.hasMore = false;
        stream.truncatedReason = 'memory-cap';
        return;
      }
      if (stream.loadedPages >= HISTORY_MAX_PAGES_PER_STREAM) {
        stream.complete = false;
        stream.hasMore = false;
        stream.truncatedReason = 'page-limit';
        return;
      }
      if (now() >= deadline) {
        stream.complete = false;
        stream.hasMore = true;
        stream.truncatedReason = 'time-budget';
        return;
      }
      const pageNum = stream.nextPage;
      let reply;
      const pages = book.historyPages;
      let finish!: () => void;
      const wait = new Promise<void>(resolve => { finish = resolve; });
      pages.pending.add(wait);
      let captured = false;
      try {
        reply = await api.historyPage!(stream.kind, stream.venue, pageNum, stream.symbol, raw => {
          if (book.state.bindingVersion !== currentBindingVersion || book.state.binding?.uid !== binding.uid) return;
          reads.routerVeto(raw, stream.kind === 'trades', true);
          captured = true;
        });
      } catch (error) {
        if (staleRun()) return;
        if (error instanceof ReadFailure && error.auth) {
          authError = error;
          abortAll = true;
          return;
        }
        const msg = reason(error);
        if (!firstNonAuthError) firstNonAuthError = msg;
        stream.complete = false;
        stream.hasMore = true;
        stream.truncatedReason = 'error';
        stream.error = msg;
        return;
      } finally {
        // 分页早于第二轮核仓结束也不能漏掉失败，页面自身仍按原有规则展示已取回的部分。
        if (!reply || !captured) pages.failures++;
        pages.pending.delete(wait);
        finish();
      }
      if (staleRun()) return;
      totalSuccessPages++;
      if (!applyPage(stream, reply, pageNum, countKindRows)) return;
      if (stream.loadedPages >= HISTORY_MAX_PAGES_PER_STREAM) {
        stream.complete = false;
        stream.hasMore = false;
        stream.truncatedReason = 'page-limit';
        return;
      }
      if (now() >= deadline) {
        stream.complete = false;
        stream.hasMore = true;
        stream.truncatedReason = 'time-budget';
        return;
      }
      if (step === HISTORY_BATCH_PAGES - 1) {
        stream.complete = false;
        stream.hasMore = true;
        stream.truncatedReason = 'page-limit';
        return;
      }
    }
  };
  const worker = async () => {
    while (!abortAll && !staleRun()) {
      const idx = cursor++;
      if (idx >= tasks.length) return;
      await runStream(tasks[idx]);
    }
  };
  return {
    orderStreams, tradeStreams, tasks,
    run: () => Promise.all(Array.from({ length: Math.min(HISTORY_MAX_CONCURRENCY, tasks.length) }, worker)),
    result: () => ({ authError, totalSuccessPages, firstNonAuthError }),
  };
}

function compareDesc<T extends { at: number; id: string; venue: Venue }>(a: T, b: T) {
  return b.at - a.at || b.id.localeCompare(a.id) || a.venue.localeCompare(b.venue);
}

export function mergeHistoryStreams({ orderStreams, tradeStreams }: CachedStreams) {
  const dedupMerge = <T extends Order | Trade>(streamsMap: Map<string, HistoryStreamCache<T>>): T[] => {
    const seen = new Map<string, T>();
    for (const st of streamsMap.values()) {
      for (const item of st.rows.values()) {
        const k = historyRowKey(item);
        if (!seen.has(k)) seen.set(k, item);
      }
    }
    return [...seen.values()].sort(compareDesc);
  };
  const mergedOrders = dedupMerge(orderStreams);
  const mergedTrades = dedupMerge(tradeStreams);
  const ordersTruncated = [...orderStreams.values()].some(st => !st.complete);
  const tradesTruncated = [...tradeStreams.values()].some(st => !st.complete);
  const truncatedTailByVenue: Partial<Record<Venue, number>> = {};
  const truncatedTailBySymbol: Record<string, number> = {};
  for (const [sym, st] of tradeStreams) {
    if (!st.complete && st.rows.size > 0) {
      let streamMinAt = Infinity;
      for (const trade of st.rows.values()) {
        if (trade.at < streamMinAt) streamMinAt = trade.at;
      }
      if (Number.isFinite(streamMinAt)) {
        truncatedTailBySymbol[sym] = streamMinAt;
        const prev = truncatedTailByVenue[st.venue];
        truncatedTailByVenue[st.venue] = prev === undefined ? streamMinAt : Math.max(prev, streamMinAt);
      }
    }
  }
  return { mergedOrders, mergedTrades, ordersTruncated, tradesTruncated, truncatedTailByVenue, truncatedTailBySymbol };
}
