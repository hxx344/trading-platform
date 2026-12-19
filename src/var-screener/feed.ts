// Var 标的筛选混合采集器（docs/var-screener.md）：
// 1) REST /metadata/v2/stats 每轮完成后至少等 30 秒拉取下一轮 OI 与三档点差，429 遵守 Retry-After；
// 2) 常驻 WS /market_status 实时感知全市场开/休市状态；
// 3) 按需 WS /prices 在页面查看期间订阅候选标的（最多 20 个 + BTC 哨兵）获取实时标记价与指数价。
import { anySignal } from '../any-signal.mjs';
import { markImmutableView } from '../read-view-server.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import {
  VAR_STATS_V2_URL, normalizeSymbol, parseVarStatsWithQuotes,
  type VarListingQuotes, type VarStatsListing, type VarStatsPlatformSummary, type VarStatsSnapshot,
} from '../vendor/variational-stats.ts';
import {
  createExternalFundingCollector,
  listingLookupKey,
  type ExternalFundingSource,
} from './external-funding.ts';
import { MAX_STATS_RETRY_MS } from './cooldown.ts';
import { bucketFloor, openVarFundingStore, type FundingBucketSample, type VarFundingStatsFilter, type VarFundingStatsResult } from './funding-store.ts';
import { VarScreenerHistory } from './history.ts';

export { MAX_STATS_RETRY_MS } from './cooldown.ts';
import {
  MAX_WATCH_SYMBOLS,
  QUOTE_STALE_MS,
  VALID_WATCH_SYMBOL,
  VAR_USER_AGENT,
  VAR_WS_MARKET_STATUS_URL,
  VAR_WS_PRICES_URL,
  buildLowPercentiles,
  instrumentCandidates,
  instrumentKeyOf,
  parseMarketStatusFrame,
  parsePriceFrame,
  parseSymbolFromInstrumentKey,
  type ConnectionState,
  type FundingHistoryHours,
  type FundingHistoryWindow,
  type MarketStatus,
  type VarInstrumentSpec,
  type VarPriceStateView,
  type VarScreenerHistoryView,
  type VarScreenerItem,
  type VarScreenerView,
} from './model.ts';
import { NATIVE_BASES, isDynamicNativeSymbol, knownEquityTickerOf } from '../live/native-symbols.ts';

export interface VarScreenerSocket {
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'close', listener: (event: { code?: unknown; reason?: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export interface VarScreenerOptions {
  dir?: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  connect?: (url: string) => VarScreenerSocket;
  now?: () => number;
  random?: () => number;
  log?: (line: string) => void;
  externalFunding?: () => ExternalFundingSource | null;
  externalFetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  externalFundingFallback?: boolean;
}

export interface VarListingDetail {
  listing: VarStatsListing;
  quotes: VarListingQuotes | null;
  marketStatus: MarketStatus;
  livePrice: VarPriceStateView;
  confirmedRwaKind?: 'equity' | 'etf' | null;
  fetchedAt: number;
}

export interface VarScreenerFeed {
  view(options?: { touch?: boolean }): VarScreenerView;
  setWatch(symbols: readonly string[]): { watching: string[]; limit: number };
  fundingStats(window: FundingHistoryWindow, filter?: VarFundingStatsFilter): VarFundingStatsResult;
  fundingHistory(symbol: string, venue: string, hours: FundingHistoryHours): VarScreenerHistoryView;
  listingDetail(base: string): VarListingDetail | null;
  cryptoBases(): string[];
  /** null until this instance has a public stats snapshot; the caller labels its built-in fallback. */
  nativeBases(): string[] | null;
  directory(): { fetchedAt: number; bases: readonly string[]; rows: VarListingDetail[] } | null;
  close(): void;
}

export const STATS_POLL_MS = 30_000;
export const STATS_TIMEOUT_MS = 10_000;
export const WS_OPEN_TIMEOUT_MS = 15_000;
export const PRICES_OPEN_TIMEOUT_MS = 10_000;
export const PRICES_SILENT_MS = 20_000;
export const LIVE_PRICE_STALE_MS = 60_000;
export const PRICES_IDLE_MS = 120_000;
export const MARKET_STATUS_SILENT_MS = 15 * 60_000;
export const UNSUPPORTED_TTL_MS = 3_600_000;
export const RETRY_MAX_MS = 60_000;
export const STABLE_MS = 30_000;

const MAX_FUTURE_SKEW_MS = 5_000;

const MAX_STATS_BYTES = 4_000_000;
const MAX_WS_FRAME_CHARS = 512 * 1024;
const UNSUPPORTED_PREFIX = 'unsupported instrument:';
const SENTINEL_SYMBOL = 'BTC';
const SENTINEL_SPEC: VarInstrumentSpec = {
  underlying: SENTINEL_SYMBOL,
  instrument_type: 'perpetual_future',
  settlement_asset: 'USDC',
  funding_interval_s: 3600,
};
const SENTINEL_KEY = instrumentKeyOf(SENTINEL_SPEC);

const EMPTY_PLATFORM: VarStatsPlatformSummary = {
  totalVolume24hUsd: null,
  cumulativeVolumeUsd: null,
  tvlUsd: null,
  totalOpenInterestUsd: null,
  numMarkets: null,
};

interface SymbolPriceEntry {
  fromSnapshot: boolean;
  candidates: VarInstrumentSpec[];
  attemptIndex: number;
  confirmedKey: string | null;
  lastTimestamp: string | null;
  markPrice: number | null;
  indexPrice: number | null;
  at: number | null;
  receivedAt: number | null;
  unsupportedUntil: number;
}

function clearEntryQuote(entry: SymbolPriceEntry): void {
  entry.lastTimestamp = null;
  entry.markPrice = null;
  entry.indexPrice = null;
  entry.at = null;
  entry.receivedAt = null;
}

function isTimestampFresh(at: number | null, currentNow: number, maxAgeMs: number): boolean {
  return at !== null && Number.isFinite(at) && currentNow - at <= maxAgeMs && at <= currentNow + MAX_FUTURE_SKEW_MS;
}

function livePriceExpiresAt(entry: SymbolPriceEntry): number | null {
  if (entry.markPrice === null || entry.receivedAt === null) return null;
  const rxExpiry = entry.receivedAt + LIVE_PRICE_STALE_MS;
  if (entry.at !== null && Number.isFinite(entry.at)) {
    return Math.min(rxExpiry, entry.at + LIVE_PRICE_STALE_MS);
  }
  return rxExpiry;
}

function isEntryLivePriceFresh(entry: SymbolPriceEntry | undefined, currentNow: number): boolean {
  if (!entry || entry.markPrice === null || entry.receivedAt === null) return false;
  if (!isTimestampFresh(entry.receivedAt, currentNow, LIVE_PRICE_STALE_MS)) return false;
  if (entry.at !== null && !isTimestampFresh(entry.at, currentNow, LIVE_PRICE_STALE_MS)) return false;
  return true;
}

function statsFailureMessage(error: unknown): string {
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) return error.message;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'Var 公开统计接口请求超时，稍后自动重试';
  }
  return 'Var 公开统计接口暂不可用，稍后自动重试';
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function createVarScreenerFeed({
  dir,
  fetchImpl = fetch,
  connect = url => new WebSocket(url),
  now = Date.now,
  random = Math.random,
  log = line => process.stderr.write(`${line}\n`),
  externalFunding,
  externalFetchImpl,
  externalFundingFallback = true,
}: VarScreenerOptions = {}, cooldown?: { until: number; save(deadline: number): void }): VarScreenerFeed {
  const stopped = new AbortController();
  const fundingStore = openVarFundingStore({ dir, now, log, asyncHydrate: true });
  let snapshot: VarStatsSnapshot | null = null;
  let listingExtKeys: (string | null)[] = [];
  let quotesBySymbol = new Map<string, VarListingQuotes>();
  const listingsByBase = new Map<string, VarStatsListing>();
  const extKeyByBase = new Map<string, string | null>();

  let lastPollBucketAt = -1;
  let lastPollAttemptAt = -Infinity;
  let settledPollBucketAt = -1;
  let directoryRevision = 0;
  let viewRevision = 0;
  let statusMapRevision = 0;
  let cachedDirectory: { rev: number; builtAt: number; validUntil: number; value: { fetchedAt: number; bases: string[]; rows: VarListingDetail[] } } | null = null;
  let cachedDefaultCandidates: { snap: VarStatsSnapshot | null; statusRev: number; builtAt: number; validUntil: number; list: string[] } | null = null;
  let cachedView: {
    viewRev: number;
    dirRev: number;
    extRef: ReturnType<typeof extCollector.snapshot>;
    histRev: number;
    fundingMetaKey: string;
    builtAt: number;
    validUntil: number;
    value: VarScreenerView;
  } | null = null;

  function recordFundingBucket(at: number, fromFallback = false): void {
    if (stopped.signal.aborted || !snapshot) return;
    if (at - snapshot.fetchedAt > STATS_POLL_MS * 3) return;
    const bucketAt = bucketFloor(at);
    if (!fromFallback) {
      if (settledPollBucketAt === bucketAt) return;
      if (lastPollBucketAt === bucketAt && at - lastPollAttemptAt < 2 * 60_000) return;
    }
    const ext = extCollector.snapshot();
    if (ext.byKey.size === 0) return;
    const batch: FundingBucketSample[] = [];
    for (const listing of listingsByBase.values()) {
      if (listing.fundingAnnualized === null) continue;
      const extKey = extKeyByBase.get(listing.symbol) ?? null;
      if (!extKey) continue;
      const entries = ext.byKey.get(extKey);
      if (!entries || entries.length === 0) continue;
      for (const entry of entries) {
        batch.push({
          symbol: listing.symbol,
          venue: entry.venue,
          varAnn: listing.fundingAnnualized,
          extAnn: entry.annualized,
          varSpreadBaseBps: listing.spreadBaseBps,
          varSpread1kBps: listing.spread1kBps,
          varSpread100kBps: listing.spread100kBps,
          extSpreadBps: entry.spreadBps ?? null,
          extTakerFeeBps: entry.takerFeeBps ?? null,
        });
      }
    }
    if (batch.length > 0) {
      const written = fundingStore.record(batch, at);
      if (!fromFallback) {
        const alreadyPolled = lastPollBucketAt === bucketAt;
        lastPollBucketAt = bucketAt;
        lastPollAttemptAt = at;
        if (alreadyPolled && written === 0) settledPollBucketAt = bucketAt;
      }
    }
  }

  const extCollector = createExternalFundingCollector({
    ...(externalFunding ? { source: externalFunding } : {}),
    ...(externalFetchImpl ? { fetchImpl: externalFetchImpl } : {}),
    now,
    log,
    enableFallback: externalFundingFallback,
    onFallbackUpdated: at => recordFundingBucket(at, true),
  });
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const later = (ms: number, run: () => void): ReturnType<typeof setTimeout> | undefined => {
    if (stopped.signal.aborted) return undefined;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped.signal.aborted) run();
    }, Math.max(0, ms));
    timer.unref?.();
    timers.add(timer);
    return timer;
  };
  const cancel = (timer: ReturnType<typeof setTimeout> | undefined) => {
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(timer);
  };

  const history = new VarScreenerHistory();
  let directoryBases: string[] | null = null;
  let restAt: number | null = null;
  let cooldownUntil = cooldown?.until ?? 0;
  let restError: string | null = cooldownUntil > now() ? 'Var 统计接口限流（429），等待重试' : null;
  let statsTimer: ReturnType<typeof setTimeout> | undefined;
  let statsReading = false;

  // ---- WS #1: /market_status ----
  const marketStatuses = new Map<string, MarketStatus>();
  const statusWs = {
    state: 'connecting' as ConnectionState,
    since: now(),
    lastMessageAt: null as number | null,
    reconnects: 0,
  };
  let statusSocket: VarScreenerSocket | null = null;
  let statusGen = 0;
  let statusAttempt = 0;
  let statusOpenedAt = 0;
  let statusDownSince: number | null = null;
  let statusOpenTimer: ReturnType<typeof setTimeout> | undefined;
  let statusSilentTimer: ReturnType<typeof setTimeout> | undefined;
  let statusRetryTimer: ReturnType<typeof setTimeout> | undefined;

  const setStatusState = (next: ConnectionState) => {
    if (statusWs.state !== next) {
      statusWs.state = next;
      statusWs.since = now();
      viewRevision++;
    }
  };

  function scheduleStatusSilence(id: number): void {
    cancel(statusSilentTimer);
    statusSilentTimer = later(MARKET_STATUS_SILENT_MS, () => {
      if (id !== statusGen || !statusSocket) return;
      try { statusSocket.close(); } catch { /* fall through */ }
      downStatus(id, null);
    });
  }

  function openStatusSocket(): void {
    if (stopped.signal.aborted) return;
    const id = ++statusGen;
    setStatusState(statusWs.reconnects === 0 && statusDownSince === null ? 'connecting' : 'retrying');
    let current: VarScreenerSocket;
    try { current = connect(VAR_WS_MARKET_STATUS_URL); }
    catch { downStatus(id, null); return; }
    statusSocket = current;
    const mine = () => id === statusGen && !stopped.signal.aborted;
    statusOpenTimer = later(WS_OPEN_TIMEOUT_MS, () => {
      if (mine() && statusWs.state !== 'open') {
        try { current.close(); } catch { /* ignore */ }
        downStatus(id, null);
      }
    });
    current.addEventListener('open', () => {
      if (!mine()) return;
      cancel(statusOpenTimer);
      statusOpenedAt = now();
      setStatusState('open');
      if (statusDownSince !== null) {
        log(`Var /market_status WS 已恢复（断开 ${Math.round((now() - statusDownSince) / 1_000)} 秒）`);
      }
      statusDownSince = null;
      scheduleStatusSilence(id);
    });
    current.addEventListener('message', event => {
      if (!mine()) return;
      statusWs.lastMessageAt = now();
      viewRevision++;
      scheduleStatusSilence(id);
      if (typeof event.data !== 'string' || event.data.length > MAX_WS_FRAME_CHARS) return;
      let parsed: unknown;
      try { parsed = JSON.parse(event.data); } catch { return; }
      const map = parseMarketStatusFrame(parsed);
      if (!map) return;
      let changed = map.size !== marketStatuses.size;
      if (!changed) {
        for (const [symbol, state] of map) {
          if (marketStatuses.get(symbol) !== state) { changed = true; break; }
        }
      }
      if (changed) {
        marketStatuses.clear();
        for (const [symbol, state] of map) marketStatuses.set(symbol, state);
        statusMapRevision++;
        directoryRevision++;
      }
    });
    current.addEventListener('error', () => { /* close follows */ });
    current.addEventListener('close', () => {
      if (mine()) downStatus(id, null);
    });
  }

  function downStatus(id: number, _code: number | null): void {
    if (id !== statusGen || stopped.signal.aborted) return;
    statusGen++;
    cancel(statusOpenTimer);
    cancel(statusSilentTimer);
    statusSocket = null;
    const wasOpen = statusWs.state === 'open';
    if (wasOpen && now() - statusOpenedAt >= STABLE_MS) statusAttempt = 0;
    statusWs.reconnects++;
    viewRevision++;
    if (statusDownSince === null) {
      statusDownSince = now();
      log(`Var /market_status WS ${wasOpen ? '已断开' : '连接失败'}，自动重连`);
    }
    setStatusState('retrying');
    const delay = Math.min(RETRY_MAX_MS, 1_000 * 2 ** statusAttempt++) * (0.8 + 0.4 * random());
    cancel(statusRetryTimer);
    statusRetryTimer = later(Math.round(delay), openStatusSocket);
  }

  // ---- WS #2: /prices（按需） ----
  const pricesWs = {
    active: false,
    state: 'closed' as ConnectionState,
    since: now(),
    lastTickAt: null as number | null,
    reconnects: 0,
  };
  let pricesSocket: VarScreenerSocket | null = null;
  let pricesGen = 0;
  let pricesAttempt = 0;
  let pricesOpenedAt = 0;
  let pricesLastSeen = 0;
  let pricesOpenTimer: ReturnType<typeof setTimeout> | undefined;
  let pricesWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let pricesRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let pricesIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let pricesFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  let lastViewerAt: number | null = null;
  let explicitWatch: string[] | null = null;
  let explicitWatchAt = 0;
  let watchingSymbols: string[] = [];

  /** 当前期望订阅与服务端活跃键集合（不含临时退避时统一用 key 映射）。 */
  const priceEntries = new Map<string, SymbolPriceEntry>();
  const desiredSpecs = new Map<string, VarInstrumentSpec>();
  const activeKeys = new Set<string>();

  const setPricesState = (next: ConnectionState) => {
    if (pricesWs.state !== next) {
      pricesWs.state = next;
      pricesWs.since = now();
      directoryRevision++;
      viewRevision++;
    }
  };

  function getOrCreateEntry(listing: VarStatsListing): SymbolPriceEntry {
    const existing = priceEntries.get(listing.symbol);
    const candidates = instrumentCandidates(listing.symbol, listing.category, listing.contractType);
    if (!existing) {
      const entry: SymbolPriceEntry = {
        fromSnapshot: true,
        candidates,
        attemptIndex: 0,
        confirmedKey: null,
        lastTimestamp: null,
        markPrice: null,
        indexPrice: null,
        at: null,
        receivedAt: null,
        unsupportedUntil: 0,
      };
      priceEntries.set(listing.symbol, entry);
      return entry;
    }
    if (!existing.fromSnapshot && candidates.length > 0) {
      existing.fromSnapshot = true;
      if (!existing.confirmedKey) {
        existing.candidates = candidates;
        existing.attemptIndex = 0;
      }
    } else if (existing.candidates.length === 0 && candidates.length > 0) {
      existing.candidates = candidates;
    }
    return existing;
  }

  function defaultCandidateSymbols(): string[] {
    if (!snapshot) return [];
    const currentNow = now();
    if (
      cachedDefaultCandidates
      && cachedDefaultCandidates.snap === snapshot
      && cachedDefaultCandidates.statusRev === statusMapRevision
      && currentNow >= cachedDefaultCandidates.builtAt
      && currentNow <= cachedDefaultCandidates.validUntil
    ) {
      return cachedDefaultCandidates.list;
    }
    const candidates: { symbol: string; oi: number; spread: number }[] = [];
    let validUntil = Infinity;
    for (const item of snapshot.listings) {
      const status = marketStatuses.get(item.symbol) ?? 'unknown';
      if (status === 'closed') continue;
      if (item.totalOiUsd === null || (item.spread1kBps === null && item.spreadBaseBps === null)) continue;
      if (item.quoteUpdatedAt !== null) {
        if (isTimestampFresh(item.quoteUpdatedAt, currentNow, QUOTE_STALE_MS)) {
          const edge = item.quoteUpdatedAt + QUOTE_STALE_MS;
          if (edge < validUntil) validUntil = edge;
        } else {
          if (item.quoteUpdatedAt > currentNow + MAX_FUTURE_SKEW_MS) {
            const edge = item.quoteUpdatedAt - MAX_FUTURE_SKEW_MS - 1;
            if (edge >= currentNow && edge < validUntil) validUntil = edge;
          }
          continue;
        }
      } else {
        continue;
      }
      const spread = item.spread1kBps ?? item.spreadBaseBps!;
      candidates.push({ symbol: item.symbol, oi: item.totalOiUsd, spread });
    }
    if (candidates.length === 0) {
      cachedDefaultCandidates = { snap: snapshot, statusRev: statusMapRevision, builtAt: currentNow, validUntil, list: [] };
      return [];
    }
    const oiRank = buildLowPercentiles(candidates.map(c => ({ id: c.symbol, value: c.oi })));
    const spRank = buildLowPercentiles(candidates.map(c => ({ id: c.symbol, value: c.spread })));
    candidates.sort((a, b) => {
      const scoreA = (oiRank.get(a.symbol)! + spRank.get(a.symbol)!) / 2;
      const scoreB = (oiRank.get(b.symbol)! + spRank.get(b.symbol)!) / 2;
      return scoreA - scoreB || a.spread - b.spread || a.oi - b.oi;
    });
    const out: string[] = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      if (seen.has(c.symbol)) continue;
      seen.add(c.symbol);
      out.push(c.symbol);
      if (out.length >= MAX_WATCH_SYMBOLS) break;
    }
    cachedDefaultCandidates = { snap: snapshot, statusRev: statusMapRevision, builtAt: currentNow, validUntil, list: out };
    return out;
  }

  function syncPriceSubscriptions(): void {
    const currentNow = now();
    const useExplicit = explicitWatch !== null && currentNow - explicitWatchAt <= PRICES_IDLE_MS;
    if (!useExplicit) explicitWatch = null;

    let targetList: string[];
    if (useExplicit) {
      targetList = explicitWatch!;
    } else {
      targetList = defaultCandidateSymbols();
    }

    // 过滤未上市或未入快照的无效代码（若 snapshot 尚未就绪则保留原 explicit 列表待快照到来后再收敛）。
    const listingBySymbol = new Map<string, VarStatsListing>();
    if (snapshot) {
      for (const item of snapshot.listings) {
        if (!listingBySymbol.has(item.symbol)) listingBySymbol.set(item.symbol, item);
      }
      targetList = targetList.filter(sym => listingBySymbol.has(sym));
    }
    const nextWatching = targetList.slice(0, MAX_WATCH_SYMBOLS);
    let stateChanged = nextWatching.length !== watchingSymbols.length
      || nextWatching.some((sym, idx) => sym !== watchingSymbols[idx]);
    watchingSymbols = nextWatching;

    const nextDesired = new Map<string, VarInstrumentSpec>();
    nextDesired.set(SENTINEL_KEY, SENTINEL_SPEC);

    for (const sym of watchingSymbols) {
      if (sym === SENTINEL_SYMBOL) continue;
      const listing = listingBySymbol.get(sym);
      const entry = listing
        ? getOrCreateEntry(listing)
        : priceEntries.get(sym) ?? (() => {
            const created: SymbolPriceEntry = {
              fromSnapshot: false,
              candidates: instrumentCandidates(sym, 'crypto', 'perpetual'),
              attemptIndex: 0,
              confirmedKey: null,
              lastTimestamp: null,
              markPrice: null,
              indexPrice: null,
              at: null,
              receivedAt: null,
              unsupportedUntil: 0,
            };
            priceEntries.set(sym, created);
            return created;
          })();
      if (entry.unsupportedUntil > currentNow) continue;
      if (entry.unsupportedUntil !== 0 && entry.unsupportedUntil <= currentNow) {
        entry.unsupportedUntil = 0;
        entry.attemptIndex = 0;
        entry.confirmedKey = null;
        clearEntryQuote(entry);
        stateChanged = true;
      }
      const spec = entry.confirmedKey
        ? entry.candidates.find(c => instrumentKeyOf(c) === entry.confirmedKey) ?? entry.candidates[entry.attemptIndex]
        : entry.candidates[entry.attemptIndex];
      if (spec) nextDesired.set(instrumentKeyOf(spec), spec);
    }

    const toUnsub: VarInstrumentSpec[] = [];
    const toSub: VarInstrumentSpec[] = [];
    for (const [key, spec] of desiredSpecs) {
      if (!nextDesired.has(key) && key !== SENTINEL_KEY) {
        toUnsub.push(spec);
        const removedSym = parseSymbolFromInstrumentKey(key);
        if (removedSym) {
          const removedEntry = priceEntries.get(removedSym);
          if (removedEntry) clearEntryQuote(removedEntry);
        }
      }
    }
    for (const [key, spec] of nextDesired) {
      if (!desiredSpecs.has(key)) {
        toSub.push(spec);
      }
    }

    if (toUnsub.length > 0 || toSub.length > 0) {
      stateChanged = true;
      desiredSpecs.clear();
      for (const [key, spec] of nextDesired) desiredSpecs.set(key, spec);
    }
    if (stateChanged) {
      directoryRevision++;
      viewRevision++;
    }

    if (pricesWs.state === 'open' && pricesSocket) {
      const sendRemove = toUnsub.filter(spec => activeKeys.has(instrumentKeyOf(spec)));
      if (sendRemove.length > 0) {
        try {
          pricesSocket.send(JSON.stringify({ action: 'unsubscribe', instruments: sendRemove }));
          for (const spec of sendRemove) activeKeys.delete(instrumentKeyOf(spec));
        } catch { /* close handler will recover */ }
      }
      const sendAdd = toSub.filter(spec => !activeKeys.has(instrumentKeyOf(spec)));
      if (sendAdd.length > 0) {
        try {
          pricesSocket.send(JSON.stringify({ action: 'subscribe', instruments: sendAdd }));
          for (const spec of sendAdd) activeKeys.add(instrumentKeyOf(spec));
        } catch { /* close handler will recover */ }
      }
    }
  }

  function clearAllLiveQuotes(): void {
    for (const entry of priceEntries.values()) clearEntryQuote(entry);
    pricesWs.lastTickAt = null;
    directoryRevision++;
    viewRevision++;
  }

  function sleepPricesSocket(): void {
    pricesGen++;
    cancel(pricesOpenTimer);
    cancel(pricesWatchdogTimer);
    cancel(pricesRetryTimer);
    cancel(pricesIdleTimer);
    cancel(pricesFallbackTimer);
    const sock = pricesSocket;
    pricesSocket = null;
    activeKeys.clear();
    clearAllLiveQuotes();
    if (sock) {
      try { sock.close(); } catch { /* ignore */ }
    }
    pricesWs.active = false;
    viewRevision++;
    setPricesState('closed');
    extCollector.sleep();
  }

  function scheduleIdleCheck(): void {
    cancel(pricesIdleTimer);
    pricesIdleTimer = later(PRICES_IDLE_MS + 500, () => {
      if (lastViewerAt !== null && now() - lastViewerAt >= PRICES_IDLE_MS) {
        sleepPricesSocket();
      } else if (pricesWs.active) {
        scheduleIdleCheck();
      }
    });
  }

  function schedulePricesWatchdog(id: number): void {
    cancel(pricesWatchdogTimer);
    pricesWatchdogTimer = later(PRICES_SILENT_MS, () => {
      if (id !== pricesGen || !pricesSocket) return;
      if (now() - pricesLastSeen >= PRICES_SILENT_MS) {
        try { pricesSocket.close(); } catch { /* ignore */ }
        downPrices(id);
      } else {
        schedulePricesWatchdog(id);
      }
    });
  }

  function openPricesSocket(): void {
    if (stopped.signal.aborted || !pricesWs.active) return;
    const id = ++pricesGen;
    setPricesState(pricesWs.reconnects === 0 ? 'connecting' : 'retrying');
    let current: VarScreenerSocket;
    try { current = connect(VAR_WS_PRICES_URL); }
    catch { downPrices(id); return; }
    pricesSocket = current;
    activeKeys.clear();
    const mine = () => id === pricesGen && !stopped.signal.aborted && pricesWs.active;
    pricesOpenTimer = later(PRICES_OPEN_TIMEOUT_MS, () => {
      if (mine() && pricesWs.state !== 'open') {
        try { current.close(); } catch { /* ignore */ }
        downPrices(id);
      }
    });
    current.addEventListener('open', () => {
      if (!mine()) return;
      cancel(pricesOpenTimer);
      pricesOpenedAt = pricesLastSeen = now();
      activeKeys.clear();
      // 先在 state 切换前同步 desiredSpecs，再一次性发送完整初始订阅，避免连接建立瞬间重复发帧。
      syncPriceSubscriptions();
      setPricesState('open');
      const all = [...desiredSpecs.values()];
      if (all.length > 0) {
        try {
          current.send(JSON.stringify({ action: 'subscribe', instruments: all }));
          for (const spec of all) activeKeys.add(instrumentKeyOf(spec));
        } catch { /* close follows */ }
      }
      schedulePricesWatchdog(id);
    });
    current.addEventListener('message', event => {
      if (!mine()) return;
      pricesLastSeen = now();
      schedulePricesWatchdog(id);
      const data = event.data;
      if (typeof data !== 'string' || data.length > MAX_WS_FRAME_CHARS) return;
      if (data.startsWith(UNSUPPORTED_PREFIX)) {
        const rawKey = data.slice(UNSUPPORTED_PREFIX.length).trim();
        activeKeys.delete(rawKey);
        desiredSpecs.delete(rawKey);
        const symbol = parseSymbolFromInstrumentKey(rawKey);
        if (symbol && symbol !== SENTINEL_SYMBOL) {
          const entry = priceEntries.get(symbol);
          if (entry) {
            if (entry.confirmedKey === rawKey) entry.confirmedKey = null;
            clearEntryQuote(entry);
            const idx = entry.candidates.findIndex(c => instrumentKeyOf(c) === rawKey);
            const nextIdx = (idx >= 0 ? idx : entry.attemptIndex) + 1;
            if (nextIdx < entry.candidates.length) {
              entry.attemptIndex = nextIdx;
              cancel(pricesFallbackTimer);
              pricesFallbackTimer = later(500, () => {
                if (pricesWs.active) syncPriceSubscriptions();
              });
            } else {
              entry.unsupportedUntil = now() + UNSUPPORTED_TTL_MS;
            }
            directoryRevision++;
            viewRevision++;
          }
        }
        return;
      }
      let raw: unknown;
      try { raw = JSON.parse(data); } catch { return; }
      const parsed = parsePriceFrame(raw, now());
      if (!parsed || parsed.kind === 'heartbeat') return;
      // 丢弃退订或降级后的在途晚到行情帧，防止重新污染条目缓存。
      if (!desiredSpecs.has(parsed.instrumentKey)) return;
      const entry = priceEntries.get(parsed.symbol) ?? (() => {
        const created: SymbolPriceEntry = {
          fromSnapshot: false,
          candidates: [],
          attemptIndex: 0,
          confirmedKey: parsed.instrumentKey,
          lastTimestamp: null,
          markPrice: null,
          indexPrice: null,
          at: null,
          receivedAt: null,
          unsupportedUntil: 0,
        };
        priceEntries.set(parsed.symbol, created);
        return created;
      })();
      entry.confirmedKey = parsed.instrumentKey;
      // 服务端会重复推同一 pricing.timestamp 的帧，去重避免伪造新鲜度。
      if (entry.lastTimestamp === parsed.timestamp) return;
      entry.lastTimestamp = parsed.timestamp;
      entry.markPrice = parsed.markPrice;
      entry.indexPrice = parsed.indexPrice;
      entry.at = parsed.at;
      entry.receivedAt = now();
      pricesWs.lastTickAt = entry.receivedAt;
      directoryRevision++;
      viewRevision++;
    });
    current.addEventListener('error', () => { /* close follows */ });
    current.addEventListener('close', () => {
      if (mine()) downPrices(id);
    });
  }

  function downPrices(id: number): void {
    if (id !== pricesGen || stopped.signal.aborted || !pricesWs.active) return;
    pricesGen++;
    cancel(pricesOpenTimer);
    cancel(pricesWatchdogTimer);
    pricesSocket = null;
    activeKeys.clear();
    clearAllLiveQuotes();
    const wasOpen = pricesWs.state === 'open';
    if (wasOpen && now() - pricesOpenedAt >= STABLE_MS) pricesAttempt = 0;
    pricesWs.reconnects++;
    viewRevision++;
    setPricesState('retrying');
    const delay = Math.min(RETRY_MAX_MS, 2_000 * 2 ** pricesAttempt++) * (0.8 + 0.4 * random());
    cancel(pricesRetryTimer);
    pricesRetryTimer = later(Math.round(delay), openPricesSocket);
  }

  function touchViewer(): void {
    if (stopped.signal.aborted) return;
    lastViewerAt = now();
    extCollector.touch();
    if (!pricesWs.active) {
      pricesWs.active = true;
      viewRevision++;
      pricesAttempt = 0;
      syncPriceSubscriptions();
      openPricesSocket();
    } else {
      syncPriceSubscriptions();
    }
    scheduleIdleCheck();
  }

  // ---- REST /metadata/v2/stats 轮询 ----
  async function pollStats(): Promise<void> {
    if (stopped.signal.aborted || statsReading) return;
    const wait = cooldownUntil - now();
    if (wait > 0) {
      statsTimer = later(wait, () => { void pollStats(); });
      return;
    }
    statsReading = true;
    const signal = anySignal([stopped.signal], STATS_TIMEOUT_MS);
    try {
      const response = await fetchImpl(VAR_STATS_V2_URL, {
        headers: { accept: 'application/json', 'user-agent': VAR_USER_AGENT },
        signal,
      });
      if (stopped.signal.aborted) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      if (response.status === 429) {
        const at = now();
        const header = response.headers.get('retry-after')?.trim() ?? '';
        const seconds = header ? Number(header) : NaN;
        // HTTP dates use GMT, including the legacy asctime form that omits its zone.
        const httpDate = header.endsWith('GMT') ? header : header + ' GMT';
        const requestedMs = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(httpDate) - at;
        const waitMs = Number.isNaN(requestedMs) ? STATS_POLL_MS : Math.min(MAX_STATS_RETRY_MS, Math.max(5_000, requestedMs));
        cooldownUntil = Math.ceil(at + waitMs);
        cooldown?.save(cooldownUntil);
        await response.body?.cancel().catch(() => {});
        restError = `Var 统计接口限流（429），${Math.ceil(waitMs / 1_000)} 秒后重试`;
        viewRevision++;
        return;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        restError = `Var 统计接口返回 ${response.status}`;
        viewRevision++;
        return;
      }
      const raw = await readJsonResponse(response, { maxBytes: MAX_STATS_BYTES, signal });
      if (stopped.signal.aborted) return;
      const { snapshot: parsed, quotesBySymbol: parsedQuotes } = parseVarStatsWithQuotes(raw, now());
      const parsedExtKeys = parsed.listings.map(listingLookupKey);
      snapshot = parsed;
      listingExtKeys = parsedExtKeys;
      quotesBySymbol = parsedQuotes;
      listingsByBase.clear();
      extKeyByBase.clear();
      directoryBases = null;
      restAt = parsed.fetchedAt;
      restError = null;
      directoryRevision++;
      viewRevision++;
      history.record(parsed.listings, parsed.fetchedAt);
      for (let i = 0; i < parsed.listings.length; i++) {
        const item = parsed.listings[i]!;
        if (listingsByBase.get(item.symbol)?.contractType !== 'perpetual') {
          listingsByBase.set(item.symbol, item);
          extKeyByBase.set(item.symbol, listingExtKeys[i] ?? null);
        }
        if (priceEntries.has(item.symbol)) getOrCreateEntry(item);
      }
      // P3-2: evict delisted & unwatched symbols from priceEntries so the map stays bounded over long uptime.
      const watchedNow = new Set(watchingSymbols);
      const pruneNow = now();
      for (const [sym, entry] of priceEntries) {
        if (sym === SENTINEL_SYMBOL || listingsByBase.has(sym) || watchedNow.has(sym)) continue;
        if (entry.unsupportedUntil > pruneNow) continue;
        priceEntries.delete(sym);
      }
      recordFundingBucket(parsed.fetchedAt);
      if (pricesWs.active) syncPriceSubscriptions();
    } catch (error) {
      if (stopped.signal.aborted) return;
      if (error instanceof ExchangeResponseError) {
        restError = error.code === 'response_limit'
          ? 'Var 统计响应过大'
          : error.code === 'invalid_data'
            ? 'Var 统计响应不是有效的 JSON'
            : statsFailureMessage(error);
      } else {
        restError = statsFailureMessage(error);
      }
      viewRevision++;
    } finally {
      statsReading = false;
      if (!stopped.signal.aborted) {
        const nextDelay = Math.max(STATS_POLL_MS, cooldownUntil - now());
        statsTimer = later(nextDelay, () => { void pollStats(); });
      }
    }
  }

  function buildPriceView(listing: VarStatsListing, currentNow: number, watched: boolean): VarPriceStateView {
    const entry = priceEntries.get(listing.symbol);
    const streamOpen = pricesWs.active && pricesWs.state === 'open';
    const subscribed = watched || listing.symbol === SENTINEL_SYMBOL;
    if (entry && entry.unsupportedUntil > currentNow) {
      return { state: 'unsupported', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null };
    }
    if (!streamOpen || !subscribed) {
      return { state: watched && pricesWs.active ? 'pending' : 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null };
    }
    if (entry && isEntryLivePriceFresh(entry, currentNow)) {
      const driftBps = listing.markPrice > 0 ? round2(((entry.markPrice! - listing.markPrice) / listing.markPrice) * 10_000) : null;
      return {
        state: 'live',
        markPrice: entry.markPrice,
        indexPrice: entry.indexPrice,
        at: entry.at,
        receivedAt: entry.receivedAt,
        driftBps,
      };
    }
    return { state: 'pending', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null };
  }

  function listingDetail(listing: VarStatsListing, fetchedAt: number, currentNow: number, watched: boolean): VarListingDetail {
    const confirmedKey = priceEntries.get(listing.symbol)?.confirmedKey ?? null;
    const confirmedRwaKind = confirmedKey?.startsWith('P-RWA/EQY-') ? 'equity'
      : confirmedKey?.startsWith('P-RWA/ETF-') ? 'etf'
      : null;
    return {
      listing,
      quotes: quotesBySymbol.get(listing.symbol) ?? null,
      marketStatus: marketStatuses.get(listing.symbol) ?? 'unknown',
      livePrice: buildPriceView(listing, currentNow, watched),
      confirmedRwaKind,
      fetchedAt,
    };
  }

  function getNativeBases(): string[] | null {
    if (!snapshot) return null;
    if (directoryBases) return directoryBases;
    const coreOrder = new Map<string, number>(NATIVE_BASES.map((base, idx) => [base, idx]));
    const out = new Set<string>(NATIVE_BASES);
    const dynamic: { symbol: string; vol: number }[] = [];
    for (const item of snapshot.listings) {
      if (out.has(item.symbol)) continue;
      if (item.contractType !== 'perpetual') continue;
      const isCrypto = item.category === 'crypto';
      const isVerifiedEquity = (item.category === 'equity' || item.category === 'etf') && knownEquityTickerOf(item.symbol) === item.symbol;
      if (!isCrypto && !isVerifiedEquity) continue;
      if (item.symbol.length > 16 || !isDynamicNativeSymbol(`${item.symbol}USDT`)) continue;
      out.add(item.symbol);
      dynamic.push({ symbol: item.symbol, vol: item.volume24hUsd ?? 0 });
    }
    dynamic.sort((a, b) => b.vol - a.vol || a.symbol.localeCompare(b.symbol));
    const core = [...NATIVE_BASES].sort((a, b) => (coreOrder.get(a) ?? 999) - (coreOrder.get(b) ?? 999));
    return directoryBases = [...core, ...dynamic.map(item => item.symbol)];
  }

  openStatusSocket();
  void pollStats();

  return {
    view(options?: { touch?: boolean }): VarScreenerView {
      if (options?.touch !== false) touchViewer();
      const currentNow = now();
      const ext = extCollector.snapshot();
      const histRev = history.revision();
      const fundingMeta = fundingStore.meta();
      const fundingMetaKey = `${fundingMeta.persisted ? 1 : 0}|${fundingMeta.bucketCount}|${fundingMeta.pairCount}|${fundingMeta.oldestAt ?? ''}|${fundingMeta.latestAt ?? ''}|${fundingMeta.error ?? ''}`;
      if (
        cachedView
        && cachedView.viewRev === viewRevision
        && cachedView.dirRev === directoryRevision
        && cachedView.extRef === ext
        && cachedView.histRev === histRev
        && cachedView.fundingMetaKey === fundingMetaKey
        && currentNow >= cachedView.builtAt
        && currentNow <= cachedView.validUntil
      ) {
        return cachedView.value;
      }

      const watchedSet = new Set(watchingSymbols);
      const listings = snapshot?.listings ?? [];
      const matchedExternalSet = new Set<string>();
      let openCount = 0;
      let closedCount = 0;
      for (const status of marketStatuses.values()) {
        if (status === 'open') openCount++;
        else if (status === 'closed') closedCount++;
      }

      let validUntil = history.validUntil(currentNow);
      const bound = (edge: number) => { if (edge >= currentNow && edge < validUntil) validUntil = edge; };
      const restStaleAfterMs = STATS_POLL_MS * 3;
      if (restAt !== null) {
        if (isTimestampFresh(restAt, currentNow, restStaleAfterMs)) bound(restAt + restStaleAfterMs);
        else if (restAt > currentNow + MAX_FUTURE_SKEW_MS) bound(restAt - MAX_FUTURE_SKEW_MS - 1);
      }

      const items: VarScreenerItem[] = listings.map((listing, idx) => {
        const stats = history.statsOf(listing.ticker, currentNow);
        const marketStatus = marketStatuses.get(listing.symbol) ?? 'unknown';
        const watched = watchedSet.has(listing.symbol);
        const extKey = listingExtKeys[idx] ?? null;
        const extFundingList = extKey ? (ext.byKey.get(extKey) ?? []) : [];
        if (extFundingList.length > 0) matchedExternalSet.add(listing.symbol);
        const quoteFresh = isTimestampFresh(listing.quoteUpdatedAt, currentNow, QUOTE_STALE_MS);
        if (listing.quoteUpdatedAt !== null) {
          if (quoteFresh) bound(listing.quoteUpdatedAt + QUOTE_STALE_MS);
          else if (listing.quoteUpdatedAt > currentNow + MAX_FUTURE_SKEW_MS) bound(listing.quoteUpdatedAt - MAX_FUTURE_SKEW_MS - 1);
        }
        return {
          ...listing,
          marketStatus,
          quoteStale: !quoteFresh,
          oiMedian24h: stats.oiMedian24h,
          spreadBaseMedian24h: stats.spreadBaseMedian24h,
          spread1kMedian24h: stats.spread1kMedian24h,
          spread100kMedian24h: stats.spread100kMedian24h,
          historySamples: stats.samples,
          watched,
          livePrice: buildPriceView(listing, currentNow, watched),
          externalFunding: extFundingList,
        };
      });

      const streamOpen = pricesWs.active && pricesWs.state === 'open';
      let confirmedCount = 0;
      let unsupportedCount = 0;
      for (const sym of watchingSymbols) {
        const entry = priceEntries.get(sym);
        if (!entry) continue;
        if (entry.unsupportedUntil > currentNow) {
          unsupportedCount++;
          bound(entry.unsupportedUntil - 1);
        } else if (streamOpen && isEntryLivePriceFresh(entry, currentNow)) {
          confirmedCount++;
          const exp = livePriceExpiresAt(entry);
          if (exp !== null) bound(exp);
        }
      }
      const sentinelEntry = priceEntries.get(SENTINEL_SYMBOL);
      if (sentinelEntry && streamOpen && isEntryLivePriceFresh(sentinelEntry, currentNow)) {
        const exp = livePriceExpiresAt(sentinelEntry);
        if (exp !== null) bound(exp);
      }

      const value = markImmutableView<VarScreenerView>({
        rest: {
          at: restAt,
          error: restError,
          staleAfterMs: restStaleAfterMs,
          stale: restAt !== null && !isTimestampFresh(restAt, currentNow, restStaleAfterMs),
        },
        marketStatusWs: {
          state: statusWs.state,
          since: statusWs.since,
          lastMessageAt: statusWs.lastMessageAt,
          reconnects: statusWs.reconnects,
          knownCount: marketStatuses.size,
          openCount,
          closedCount,
        },
        pricesWs: {
          active: pricesWs.active,
          state: pricesWs.state,
          since: pricesWs.since,
          lastTickAt: pricesWs.lastTickAt,
          reconnects: pricesWs.reconnects,
          watching: [...watchingSymbols],
          confirmedCount,
          unsupportedCount,
          limit: MAX_WATCH_SYMBOLS,
        },
        history: history.summary(currentNow),
        fundingHistory: fundingMeta,
        externalFunding: {
          ...ext.summary,
          matchedSymbols: matchedExternalSet.size,
        },
        platform: snapshot?.platform ?? EMPTY_PLATFORM,
        items,
      });
      cachedView = {
        viewRev: viewRevision,
        dirRev: directoryRevision,
        extRef: ext,
        histRev,
        fundingMetaKey,
        builtAt: currentNow,
        validUntil,
        value,
      };
      return value;
    },

    setWatch(symbols: readonly string[]): { watching: string[]; limit: number } {
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const raw of symbols) {
        const sym = normalizeSymbol(String(raw).trim().toUpperCase());
        if (!sym || !VALID_WATCH_SYMBOL.test(sym) || seen.has(sym)) continue;
        seen.add(sym);
        cleaned.push(sym);
        if (cleaned.length >= MAX_WATCH_SYMBOLS) break;
      }
      explicitWatch = cleaned;
      explicitWatchAt = now();
      touchViewer();
      return { watching: [...watchingSymbols], limit: MAX_WATCH_SYMBOLS };
    },

    fundingStats(window: FundingHistoryWindow, filter?: VarFundingStatsFilter): VarFundingStatsResult {
      return fundingStore.stats(window, undefined, filter);
    },

    fundingHistory(symbol: string, venue: string, hours: FundingHistoryHours): VarScreenerHistoryView {
      return fundingStore.history(symbol, venue, hours, now());
    },

    listingDetail(base: string): VarListingDetail | null {
      const matched = listingsByBase.get(base.trim().toUpperCase());
      return matched && snapshot ? listingDetail(matched, snapshot.fetchedAt, now(), watchingSymbols.includes(matched.symbol)) : null;
    },

    cryptoBases(): string[] {
      const coreOrder = new Map<string, number>(NATIVE_BASES.map((base, idx) => [base, idx]));
      const out = new Set<string>(NATIVE_BASES);
      const dynamic: { symbol: string; vol: number }[] = [];
      for (const item of snapshot?.listings ?? []) {
        if (out.has(item.symbol)) continue;
        if (item.category !== 'crypto' || item.contractType !== 'perpetual') continue;
        if (item.symbol.length > 16 || !isDynamicNativeSymbol(`${item.symbol}USDT`)) continue;
        out.add(item.symbol);
        dynamic.push({ symbol: item.symbol, vol: item.volume24hUsd ?? 0 });
      }
      dynamic.sort((a, b) => b.vol - a.vol || a.symbol.localeCompare(b.symbol));
      const core = [...NATIVE_BASES].sort((a, b) => (coreOrder.get(a) ?? 999) - (coreOrder.get(b) ?? 999));
      return [...core, ...dynamic.map(item => item.symbol)];
    },

    nativeBases(): string[] | null {
      const bases = getNativeBases();
      return bases && [...bases];
    },

    directory() {
      const bases = getNativeBases();
      if (!bases || !snapshot) return null;
      const currentNow = now();
      if (cachedDirectory && cachedDirectory.rev === directoryRevision && currentNow >= cachedDirectory.builtAt && currentNow < cachedDirectory.validUntil) {
        return cachedDirectory.value;
      }
      const { fetchedAt } = snapshot, watching = new Set(watchingSymbols);
      const streamOpen = pricesWs.active && pricesWs.state === 'open';
      let validUntil = Infinity;
      for (const [symbol, entry] of priceEntries) {
        if (entry.unsupportedUntil > currentNow && entry.unsupportedUntil < validUntil) {
          validUntil = entry.unsupportedUntil;
        }
        if (streamOpen && (watching.has(symbol) || symbol === SENTINEL_SYMBOL) && isEntryLivePriceFresh(entry, currentNow)) {
          const exp = livePriceExpiresAt(entry);
          if (exp !== null && exp + 1 < validUntil) {
            validUntil = exp + 1;
          }
        }
      }
      const rows = Array.from(listingsByBase.values(), listing => listingDetail(listing, fetchedAt, currentNow, watching.has(listing.symbol)));
      const value = { fetchedAt, bases, rows };
      cachedDirectory = { rev: directoryRevision, builtAt: currentNow, validUntil, value };
      return value;
    },

    close(): void {
      stopped.abort();
      extCollector.close();
      fundingStore.close();
      cancel(statsTimer);
      statusGen++;
      pricesGen++;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (statusSocket) {
        try { statusSocket.close(); } catch { /* ignore */ }
        statusSocket = null;
      }
      if (pricesSocket) {
        try { pricesSocket.close(); } catch { /* ignore */ }
        pricesSocket = null;
      }
      pricesWs.active = false;
      setStatusState('closed');
      setPricesState('closed');
    },
  };
}
