import type { EngineHooks } from './portfolio.ts';
import { ContractError } from '../contracts.ts';
import { AccountDataError, makerBase, ReadFailure } from './client.ts';
import { readCredentials } from './credentials.ts';
import { analyzeCrossExHistory, type HistoryAnalysis } from './history.ts';
import { createOpeningScan, OPENING_ORDER_LIMIT } from './opening-history.ts';
import { readFundingHistory } from './funding-history.ts';
import { currentPair, unsettled } from './portfolio-risk.ts';
import { conflict, venues, type Ledger } from './ledger.ts';
import { accountPosFor, activeOwnedSymbols, canReadOpeningHistory, intentSymbol, legacyKoruSymbol, ownedQtyFor,
  pairKey, isTradingPair, resolvePair } from './pair.ts';
import {
  ALL_VENUES, isMakerMode, type Account, type CrossExHistoryPage, type HistoryQuery, type HistoryStreamStatus,
  type HistoryVenueFilter, type HistoryView, type Order, type Trade,
} from './types.ts';
import { repairs, fingerprint, type ServiceReads } from './service-access.ts';
import { historyWorkers, mergeHistoryStreams, type HistoryStreamCache } from './service-history-pages.ts';

const HISTORY_STALE_MS = 60_000;
const HISTORY_EVICT_MS = 10 * 60_000;
const ACCOUNT_OPEN_ORDERS_MAX_AGE_MS = 6_000;
const FUNDING_TIMEOUT_MS = 17_000;
const FUNDING_PAGE_MS = 4_000; // client.fundingPage 单页请求上限
const HISTORY_VIEWS = new Set<HistoryView>(['trades', 'pairs', 'unmatched']);
const HISTORY_VENUE_FILTERS = new Set<HistoryVenueFilter>(['ALL', ...ALL_VENUES]);
const HISTORY_PAGE_SIZES = new Set<number>([20, 50, 100]);

interface HistoryCache {
  bindingVersion: string;
  uid: string;
  bindingFingerprint: string;
  symbolsKey: string;
  loadedAt: number;
  lastAccessAt: number;
  orderStreams: Map<string, HistoryStreamCache<Order>>;
  tradeStreams: Map<string, HistoryStreamCache<Trade>>;
  mergedOrders: Order[];
  mergedTrades: Trade[];
  openOrdersIncluded: boolean;
  analysis: HistoryAnalysis;
}

function toStreamStatus<T extends Order | Trade>(stream: HistoryStreamCache<T>): HistoryStreamStatus {
  return {
    venue: stream.venue,
    kind: stream.kind,
    loadedPages: stream.loadedPages,
    loadedRows: stream.rows.size,
    complete: stream.complete,
    hasMore: stream.hasMore,
    truncatedReason: stream.truncatedReason,
    error: stream.error,
    overlapDetected: stream.overlapDetected,
    reportedTotal: stream.reportedTotal,
  };
}

interface HistoryOptions extends ServiceReads {
  hooks: Pick<EngineHooks, 'store' | 'id' | 'latest' | 'historySymbols'>;
  assertActive(): void;
  stopped(): boolean;
  latestAccount(): { account: Account; updatedAt: number } | null;
}

export function createServiceHistory(options: HistoryOptions) {
  const { book, ready, dir, client, connected, currentActivePair, now, blocked,
    hooks, assertActive, stopped, latestAccount } = options;
  function readRecentExecutions() { return book.recentExecutions(10_000); }
  let historyEpoch = 0, fundingEpoch = 0;
  let openingCache: {
    revision: number; lastAccess: number; scan: ReturnType<typeof createOpeningScan>;
    flight?: Promise<void>;
  } | null = null;
  let historyCache: HistoryCache | null = null;
  let historyInflight: { bindingVersion: string; epoch: number; symbolsKey: string; mode: 'initial' | 'refresh' | 'loadMore'; promise: Promise<HistoryCache> } | null = null;
  function clearAccountHistory() {
    historyEpoch++;
    historyCache = null;
    historyInflight = null;
  }
  function clearHistoryCache() {
    fundingEpoch++;
    openingCache = null;
    clearAccountHistory();
  }

  let fundingBusy = false;
  async function fundingHistory(key: string, bindingVersion: string, days: number, before?: number) {
    await ready;
    const ledger = book.state, pair = currentPair(ledger);
    const start = now(), to = before ?? start, from = to - days * 86400000 + 1;
    const epoch = fundingEpoch;
    if (!pair || !isTradingPair(pair) || key !== pairKey(pair) || !ledger.binding ||
        ![7, 30, 90].includes(days) || !Number.isSafeInteger(to) || to > start || from <= 0) {
      throw new ContractError(409, 'funding_scope_changed', '配对或查询范围已变化，请刷新');
    }
    const snapshot = hooks.latest();
    const account = snapshot?.uid === ledger.binding.uid && snapshot.at <= start && start - snapshot.at < 6000 ? snapshot : null;
    const symbols = [pair.legA.symbol, pair.legB.symbol];
    const holdings = (state: Ledger, live: Account | null) => JSON.stringify(symbols.map(symbol => [
      ownedQtyFor(state, symbol), !!state.sharedSymbols?.includes(symbol),
      live && accountPosFor(live, symbol), live && makerBase(live)?.positionsBySymbol[symbol],
    ]));
    const initial = holdings(ledger, account);
    let pending = false;
    function check() {
      assertActive();
      const current = book.state, selected = currentPair(current);
      if (book.blocked || hooks.store.rows.get(hooks.id)?.state !== current || epoch !== fundingEpoch ||
          current.bindingVersion !== bindingVersion || current.binding?.uid !== ledger.binding?.uid ||
          current.bindingExecFloor !== ledger.bindingExecFloor || current.job?.id !== ledger.job?.id ||
          !selected || pairKey(selected) !== key) {
        throw new ContractError(409, 'funding_read_changed', '配对、任务或账户已变化，请刷新资金费');
      }
      connected();
      if (now() - start > FUNDING_TIMEOUT_MS) throw new ContractError(504, 'funding_timeout', '资金费账单查询超时，请稍后刷新或缩短查询区间');
      // 同户其他组的进度与本组账单无关。待核或同量换仓时只显示流水，本次读取不再恢复归属。
      const live = account ? hooks.latest() : null;
      pending ||= unsettled(current) || !!current.leverage || current.job?.status === 'review' ||
        (!!account && live?.uid !== account.uid) || holdings(current, live ?? null) !== initial;
    }
    check();
    if (fundingBusy) throw new ContractError(409, 'funding_busy', '正在核对配对资金费，请稍后再试');
    fundingBusy = true;
    try {
      const result = await readFundingHistory({ api: client(), pair, ledger, scope: hooks.id, account,
        // 最后一页返回后再取全部组的成交，包含查账期间同合约的新证据。
        get executions() { return readRecentExecutions().groups; },
        ownershipPending: () => pending, canReadMore: () => now() - start < FUNDING_TIMEOUT_MS - FUNDING_PAGE_MS,
        from, to, observedAt: start, check }, 'display');
      check();
      if (pending && !result.ownershipPending) throw new ContractError(409, 'funding_read_changed', '持仓已变化，请刷新资金费');
      return result;
    } catch (error) {
      if (error instanceof ReadFailure && error.auth) {
        if (book.state.bindingVersion === bindingVersion) clearHistoryCache();
        throw new ContractError(502, 'crossex_auth_failed', 'CrossEx 鉴权失败，请核对连接');
      }
      if (error instanceof ContractError) throw error;
      if (error instanceof ReadFailure && error.transient) {
        throw new ContractError(502, 'funding_history_unavailable', '交易所资金费账单暂时不可用，请稍后刷新账单');
      }
      if (error instanceof ReadFailure && error.reason === 'http') {
        throw new ContractError(502, 'funding_history_rejected', '交易所拒绝资金费查询，请核对查询区间与账户权限');
      }
      if (error instanceof AccountDataError || error instanceof ReadFailure) {
        throw new ContractError(502, 'funding_history_invalid', '资金费流水或历史持仓的账户、响应格式无法核对');
      }
      throw new ContractError(502, 'funding_history_failed', '资金费账单核对失败，请稍后刷新账单');
    } finally {
      fundingBusy = false;
    }
  }

  async function openingHistory(jobId: string, bindingVersion: string, page: number, refresh: boolean) {
    await ready;
    assertActive();
    const { binding, job } = book.state;
    if (!binding || !job || job.id !== jobId || book.state.bindingVersion !== bindingVersion ||
        book.state.inBatch || !canReadOpeningHistory(job)) throw conflict('开仓任务或账户已变化，请刷新');
    if (!Number.isInteger(page) || page < 1 || page > 200) throw conflict('成交页码无效');
    // Recheck the locked UID and on-disk fingerprint even when serving a finished scan.
    try { connected(); } catch (error) { openingCache = null; throw error; }
    if (!openingCache || openingCache.revision !== book.revision ||
        (!openingCache.flight && (refresh || now() - openingCache.lastAccess >= HISTORY_EVICT_MS))) {
      openingCache = {
        revision: book.revision, lastAccess: now(),
        scan: createOpeningScan(job, book.currentExecutions(OPENING_ORDER_LIMIT + 1)),
      };
    }
    const entry = openingCache;
    const current = () => {
      if (entry !== openingCache || entry.revision !== book.revision || stopped()) return false;
      connected();
      return true;
    };
    try {
      if (!entry.flight) {
        entry.flight = entry.scan.advance(client(), current, now).finally(() => { entry.flight = undefined; });
      }
      await entry.flight;
      assertActive();
      if (!current()) throw conflict('开仓任务或账户已变化，请刷新');
      entry.lastAccess = now();
      return entry.scan.result(bindingVersion, page);
    } catch (error) {
      if (openingCache === entry) openingCache = null;
      if (error instanceof ReadFailure && error.auth) {
        if (book.state.bindingVersion === bindingVersion) clearHistoryCache();
        throw new ContractError(502, 'crossex_auth_failed', 'CrossEx 鉴权失败，请核对连接');
      }
      if (error instanceof ContractError) throw error;
      throw new ContractError(502, 'opening_history_failed', '本次开仓成交补查失败，请稍后重试');
    }
  }

  function historyTargetSymbols(): string[] {
    const syms = new Set<string>(venues.map(legacyKoruSymbol));
    for (const symbol of hooks.historySymbols()) syms.add(symbol);
    const activeP = currentActivePair();
    syms.add(activeP.legA.symbol);
    syms.add(activeP.legB.symbol);
    for (const sym of activeOwnedSymbols(book.state)) syms.add(sym);
    if (book.state.job?.plan) {
      const jp = resolvePair(book.state.job.plan);
      syms.add(jp.legA.symbol);
      syms.add(jp.legB.symbol);
    }
    if (book.state.rebalance?.pending) {
      syms.add(book.state.rebalance.pending.pair.legA.symbol);
      syms.add(book.state.rebalance.pending.pair.legB.symbol);
      syms.add(intentSymbol(book.state.rebalance.pending.intent));
    }
    return [...syms];
  }
  function readValidHistoryCache(binding: NonNullable<Ledger['binding']>, currentBindingVersion: string, symbolsKey: string): HistoryCache | null {
    if (!historyCache) return null;
    const at = now();
    if (historyCache.bindingVersion !== currentBindingVersion
      || historyCache.uid !== binding.uid
      || historyCache.bindingFingerprint !== binding.fingerprint) {
      clearHistoryCache();
      return null;
    }
    if (historyCache.symbolsKey !== symbolsKey || at - historyCache.lastAccessAt >= HISTORY_EVICT_MS) {
      clearAccountHistory();
      return null;
    }
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      clearHistoryCache();
      throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      clearHistoryCache();
      throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    }
    return historyCache;
  }

  function sliceHistoryCache(
    cache: HistoryCache,
    view: HistoryView,
    venue: HistoryVenueFilter,
    page: number,
    pageSize: 20 | 50 | 100,
    resetFromStart: boolean,
  ): CrossExHistoryPage {
    const filteredTrades = venue === 'ALL' ? cache.mergedTrades : cache.mergedTrades.filter(t => t.venue === venue);
    const filteredPairs = venue === 'ALL'
      ? cache.analysis.pairs
      : cache.analysis.pairs.filter(p => p.gate.venue === venue || p.short.venue === venue || p.shortVenue === venue);
    const filteredUnmatched = venue === 'ALL'
      ? cache.analysis.unmatched
      : cache.analysis.unmatched.filter(u => u.venue === venue);
    const counts = {
      trades: filteredTrades.length,
      pairs: filteredPairs.length,
      unmatched: filteredUnmatched.length,
    };
    const totalItems = counts[view];
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const start = (safePage - 1) * pageSize;
    const end = start + pageSize;
    const streams = [
      ...[...cache.orderStreams.values()].map(s => toStreamStatus(s)),
      ...[...cache.tradeStreams.values()].map(s => toStreamStatus(s)),
    ];
    return {
      bindingVersion: cache.bindingVersion,
      loadedAt: cache.loadedAt,
      stale: now() - cache.loadedAt >= HISTORY_STALE_MS,
      resetFromStart,
      openOrdersIncluded: cache.openOrdersIncluded,
      view,
      venue,
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
      counts,
      summary: cache.analysis.summary,
      streams,
      complete: streams.every(s => s.complete),
      canLoadMore: streams.some(s => s.hasMore),
      overlapDetected: streams.some(s => s.overlapDetected),
      trades: view === 'trades' ? filteredTrades.slice(start, end) : [],
      pairs: view === 'pairs' ? filteredPairs.slice(start, end) : [],
      unmatched: view === 'unmatched' ? filteredUnmatched.slice(start, end) : [],
    };
  }

  async function history(rawQuery: HistoryQuery = {}, _subject = ''): Promise<CrossExHistoryPage> {
    await ready;
    const view = rawQuery.view ?? 'trades';
    const venue = rawQuery.venue ?? 'ALL';
    const page = rawQuery.page ?? 1;
    const pageSize = rawQuery.pageSize ?? 50;
    const refresh = Boolean(rawQuery.refresh);
    const loadMore = Boolean(rawQuery.loadMore);
    if (!HISTORY_VIEWS.has(view)) throw new ContractError(400, 'invalid_param', 'view 仅支持 trades、pairs 或 unmatched');
    if (!HISTORY_VENUE_FILTERS.has(venue)) throw new ContractError(400, 'invalid_param', 'venue 参数无效');
    if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new ContractError(400, 'invalid_param', 'page 须为 1 至 10000 的整数');
    if (!HISTORY_PAGE_SIZES.has(pageSize)) throw new ContractError(400, 'invalid_param', 'pageSize 仅支持 20、50 或 100');
    if (refresh && loadMore) throw new ContractError(400, 'invalid_param', 'refresh 与 loadMore 不能同时开启');
    const binding = book.state.binding;
    const currentBindingVersion = book.state.bindingVersion;
    if (rawQuery.bindingVersion !== undefined && rawQuery.bindingVersion !== currentBindingVersion) {
      throw conflict('账户连接已变化，请刷新后重试');
    }
    if (!binding) throw conflict('尚未连接专用 Gate CrossEx 账户');
    const targetSyms = historyTargetSymbols();
    const symbolsKey = [...targetSyms].sort().join(',');
    if (historyInflight && historyInflight.symbolsKey !== symbolsKey) clearAccountHistory();
    const historySourceChanged = (expectedEpoch: number) => stopped() ||
      expectedEpoch !== historyEpoch || book.state.bindingVersion !== currentBindingVersion;
    const assertHistoryScope = (expectedEpoch: number) => {
      if (historySourceChanged(expectedEpoch) || historyTargetSymbols().sort().join(',') !== symbolsKey) {
        throw conflict('账户连接或服务状态已变化，请重试');
      }
    };
    const reqMode: 'initial' | 'refresh' | 'loadMore' = refresh ? 'refresh' : loadMore ? 'loadMore' : 'initial';
    // Wait out an in-flight batch of a different mode so refresh never reuses loadMore and loadMore never inherits refresh's 502.
    while (historyInflight && historyInflight.bindingVersion === currentBindingVersion && historyInflight.epoch === historyEpoch && historyInflight.mode !== reqMode) {
      const priorFlight = historyInflight;
      await priorFlight.promise.catch(() => {});
      assertHistoryScope(priorFlight.epoch);
    }
    const cached = readValidHistoryCache(binding, currentBindingVersion, symbolsKey);
    if (cached && !refresh && !loadMore) {
      cached.lastAccessAt = now();
      return sliceHistoryCache(cached, view, venue, page, pageSize, false);
    }
    const resetFromStart = loadMore && !cached;
    if (loadMore && cached) {
      const hasAnyMore = [...cached.orderStreams.values(), ...cached.tradeStreams.values()].some(s => s.hasMore);
      if (!hasAnyMore) {
        cached.lastAccessAt = now();
        return sliceHistoryCache(cached, view, venue, page, pageSize, false);
      }
    }
    const epoch = historyEpoch;
    let activeFlight = historyInflight;
    if (!activeFlight || activeFlight.bindingVersion !== currentBindingVersion || activeFlight.epoch !== epoch ||
        activeFlight.symbolsKey !== symbolsKey || activeFlight.mode !== reqMode) {
      const baseCache = refresh ? null : cached;
      const loadBatch = async (): Promise<HistoryCache> => {
        assertActive();
        const api = client();
        if (!api.historyPage) throw conflict('当前连接不支持分页查询历史记录');
        const workers = historyWorkers(options, api, targetSyms, baseCache, currentBindingVersion, binding, () => historySourceChanged(epoch));
        const { orderStreams, tradeStreams, tasks } = workers;
        await workers.run();
        const { authError, totalSuccessPages, firstNonAuthError } = workers.result();
        // 鉴权依据是当前绑定和代次。合约集合变更不能让鉴权失败的缓存重新生效。
        if (authError && !historySourceChanged(epoch)) {
          clearHistoryCache();
          throw new ContractError(502, 'crossex_auth_failed', authError.message);
        }
        assertHistoryScope(epoch);
        let creds: ReturnType<typeof readCredentials>;
        try { creds = readCredentials(dir); } catch {
          clearHistoryCache();
          throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
        }
        if (!creds || fingerprint(creds) !== binding.fingerprint) {
          clearHistoryCache();
          throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
        }
        if (refresh && totalSuccessPages === 0 && cached) {
          throw new ContractError(502, 'history_refresh_failed', firstNonAuthError ?? 'CrossEx 历史记录刷新失败，已保留旧快照');
        }
        if (loadMore && baseCache && totalSuccessPages === 0 && tasks.length > 0 && (firstNonAuthError !== null || tasks.every(s => s.hasMore))) {
          throw new ContractError(502, 'history_load_more_failed', firstNonAuthError ?? 'CrossEx 继续加载失败，已保留原记录');
        }
        if (!baseCache && totalSuccessPages === 0 && tasks.length > 0) {
          throw new ContractError(502, 'history_load_failed', firstNonAuthError ?? 'CrossEx 历史记录读取失败，请稍后重试');
        }
        const { mergedOrders, mergedTrades, ordersTruncated, tradesTruncated, truncatedTailByVenue, truncatedTailBySymbol } =
          mergeHistoryStreams(workers);
        const live = hooks.latest();
        const acct = live && live.uid === binding.uid ? { account: live, updatedAt: live.at } : latestAccount();
        const checkedAt = now();
        // Only cold start and refresh advance loadedAt; loadMore preserves the original snapshot timestamp (L049).
        const loadedAt = baseCache ? baseCache.loadedAt : checkedAt;
        const openOrdersIncluded = Boolean(acct && acct.updatedAt <= checkedAt && checkedAt - acct.updatedAt < ACCOUNT_OPEN_ORDERS_MAX_AGE_MS);
        const openOrders = openOrdersIncluded && acct ? acct.account.openOrders : [];
        const analysis = analyzeCrossExHistory(mergedOrders, mergedTrades, {
          repairBatches: blocked() ? undefined : repairs(readRecentExecutions().groups, mergedOrders),
          ordersTruncated,
          tradesTruncated,
          truncatedTailByVenue,
          truncatedTailBySymbol,
          openOrders,
          makerJob: [...hooks.store.rows.values()].some(r => isMakerMode(r.state.job?.plan.mode)),
        });
        const nextCache: HistoryCache = {
          bindingVersion: currentBindingVersion,
          uid: binding.uid,
          bindingFingerprint: binding.fingerprint,
          symbolsKey,
          loadedAt,
          lastAccessAt: checkedAt,
          orderStreams,
          tradeStreams,
          mergedOrders,
          mergedTrades,
          openOrdersIncluded,
          analysis,
        };
        assertHistoryScope(epoch);
        historyCache = nextCache;
        return nextCache;
      };
      const promise = loadBatch().finally(() => {
        if (historyInflight?.promise === promise) historyInflight = null;
      });
      activeFlight = { bindingVersion: currentBindingVersion, epoch, symbolsKey, mode: reqMode, promise };
      historyInflight = activeFlight;
    }
    await activeFlight.promise;
    assertHistoryScope(epoch);
    const activeCache = readValidHistoryCache(binding, currentBindingVersion, symbolsKey);
    if (!activeCache) throw conflict('账户连接或服务状态已变化，请重试');
    if (activeCache === historyCache) activeCache.lastAccessAt = now();
    return sliceHistoryCache(activeCache, view, venue, resetFromStart ? 1 : page, pageSize, resetFromStart);
  }

  return { history, openingHistory, fundingHistory, clearHistoryCache };
}
