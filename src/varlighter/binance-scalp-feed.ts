// 剥头皮专用 Binance 美股 U 本位永续行情源（docs/dexspread.md 第 49、55、56 节）：
// - 严格只收 Binance `fapi/v1/exchangeInfo` 中状态 TRADING、contractType === 'TRADIFI_PERPETUAL'、
//   underlyingType === 'EQUITY' 且计价与保证金同为 USDT/USDC（优先 USDT）的美股永续合约；
// - 仅对当前实盘活跃标的（持仓中或总开关开且已启用）维持多路并行 `wss://fstream.binance.com/public/ws` `<symbol>@bookTicker`，按 `u` 竞速去重（45s LIST_SUBSCRIPTIONS 核对、90s 静默重连）；
// - 维护有界 120s 历史与断档区间分段，并记录撮合→网关（E−T）与网关→本机（本机−E）延时拆分；始终使用 anySignal（L206）。
import { anySignal } from '../any-signal.mjs';
import { CONNECT_TIMEOUT_MS, TOP_MAX_AGE_MS, readJson, type FetchLike } from './feeds.ts';
import { createLatencyWindow, type LatencyDist } from './latency-window.ts';
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS, parseBinanceExchangeInfo } from './lead.ts';
import type { LowLatencySocket } from './low-latency-ws.ts';
import { KNOWN_KINDS, type MarketSpec } from './model.ts';
import type { TopQuote } from './recorder.ts';
import type { LeadRefCatalogEntry } from './views.ts';

export const SCALP_LEAD_CATALOG_TTL_MS = 10 * 60_000;
export const SCALP_LEAD_CATALOG_RETRY_MS = 30_000;
export const SCALP_LEAD_TOP_MAX_AGE_MS = TOP_MAX_AGE_MS;
export const SCALP_LEAD_RACE_CONNECTIONS = 3;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
const KEEPALIVE_MS = 45_000;
const SILENCE_MS = 90_000;
const SUBSCRIPTION_CONFIRM_MS = 2 * KEEPALIVE_MS;
const LIST_REPLY_MS = KEEPALIVE_MS;
const SUBSCRIBE_CHUNK = 50;
const HISTORY_MS = 120_000;
const STREAM_GAP_MS = 5_000;
const LIVE_SLACK_MS = 1_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const IP_CACHE_TTL_MS = 5 * 60_000;
export const BINANCE_FAPI_TIME = 'https://fapi.binance.com/fapi/v1/time';
export const SCALP_LEAD_LAG_WINDOW_MS = 5 * 60_000;
const LAG_SAMPLES = 4096;
/** 交易所时刻与本机相差超过这么多按脏数据丢弃，不进统计。 */
const LAG_MAX_ABS_MS = 10 * 60_000;
export const SCALP_LEAD_CLOCK_PROBE_MS = 60_000;
const CLOCK_TIMEOUT_MS = 5_000;
const CLOCK_KEEP = 10;
const EXCLUDED_SUBTYPE_RE = /pre.?launch|pre.?market|pre.?ipo|commodit|forex|index|indices/i;
const QUOTE_PRIORITY = (quote: string) => quote === 'USDT' ? 0 : quote === 'USDC' ? 1 : 9;

export interface ScalpTarget {
  pairKey: string;
  binanceSymbol: string;
  entropySymbol: string;
  entropyCoin: string;
  baseAsset: string;
  quoteAsset: string;
}

export interface TimedTopQuote extends TopQuote {
  at: number;
  /** 交易所撮合时间（`T`，缺失时用事件时间 `E`，仅在合法窗口内保留）。 */
  src?: number;
}

export type ScalpFeedConnect = (url: string, meta?: { slotIndex: number; ip?: string }) => LowLatencySocket;

/**
 * Binance 行情到达延迟（docs/dexspread.md 第 55、56 节）：
 * - rawMs 是本机接收时刻减撮合时刻 T（没有 T 用事件时刻 E），含两边时钟偏差；
 * - exchangeQueueMs 是 E − T（Binance 内部撮合到推送排队耗时，同一交易所时钟、不受时钟差影响）；
 * - wireRawMs 是本机接收时刻减事件时刻 E（含时钟差），wireAdjustedMs 是扣掉 clock.offsetMs 后的网络与本机接收耗时；
 * - adjustedMs = rawMs + clock.offsetMs 是扣掉时钟偏差后的总到达延迟。
 */
export interface BinanceScalpFeedLag {
  windowMs: number;
  rawMs: LatencyDist;
  clock: { offsetMs: number; rttMs: number; at: number } | null;
  clockError: string | null;
  adjustedMs: { p50: number; p90: number } | null;
  exchangeQueueMs?: LatencyDist;
  wireRawMs?: LatencyDist;
  wireAdjustedMs?: { p50: number; p90: number } | null;
}

export interface BinanceScalpFeedStatus {
  catalogAt: number | null;
  catalogOkAt: number | null;
  catalogError: string | null;
  connected: boolean;
  lastMessageAt: number | null;
  reconnects: number;
  lastError: string | null;
  targetCount: number;
  subscribedCount: number;
  connections?: number;
  targetConnections?: number;
  dedupDropped?: number;
  transport?: 'direct' | 'native';
  lag: BinanceScalpFeedLag;
}

export interface ScalpLeadLagSample {
  at: number;
  rawMs: number | null;
  queueMs: number | null;
  wireRawMs: number | null;
  clockOffsetMs: number | null;
}

export interface BinanceScalpFeedOptions {
  fetchImpl: FetchLike;
  connect: ScalpFeedConnect;
  connections?: number;
  resolveIps?: (host: string) => Promise<string[]>;
  now: () => number;
  monoNow?: () => number;
  stopSignal: AbortSignal;
  onTick?: (pairKey: string, binanceSymbol: string, top: TimedTopQuote, nowMs: number) => void;
  /** 仅挂单量变化、最优买卖价未变时的轻量心跳回调（用于到期平仓唤醒，不触发信号判断）。 */
  onHeartbeat?: (pairKey: string, binanceSymbol: string, top: TimedTopQuote, nowMs: number) => void;
  /** 任意已订阅标的一档价或挂单量更新时的原始回调（供预测挂单计算微价格/OFI）。 */
  onSymbolTick?: (binanceSymbol: string, top: TimedTopQuote, nowMs: number, priceChanged: boolean) => void;
  onTargetsChanged?: (targets: readonly ScalpTarget[]) => void;
  onLagSample?: (sample: ScalpLeadLagSample) => void;
  log?: (line: string) => void;
  exchangeInfoUrl?: string;
  wsUrl?: string;
  timeUrl?: string;
}

interface StreamSegment {
  start: number;
  end: number | null;
  noMerge?: boolean;
}

interface SubscriptionRequest {
  readonly id: number;
  readonly controlRequired: boolean;
  /** null 表示已由订阅 ACK、清单或有效盘口确认。 */
  confirmByMono: number | null;
}

interface FeedSlot {
  index: number;
  socket: LowLatencySocket | null;
  connected: boolean;
  lowLatency: boolean;
  connectingMono: number | null;
  lastMessageMono: number | null;
  nextListMono: number;
  attempt: number;
  retryAtMono: number;
  subscriptions: Map<string, SubscriptionRequest>;
  confirmDeadlineMono: number;
  retiredSymbols: Set<string>;
  quoteGaps: Map<string, { afterProbe: number; sourceFloor?: number; blockedAtMono?: number }>;
  listRequest: { id: number | null; deadlineMono: number } | null;
}

interface RecoveryBook {
  updateId: number | null;
  at: number;
  mono: number;
  publish(): void;
}

const createSlot = (index: number): FeedSlot => ({
  index, socket: null, connected: false, lowLatency: false, connectingMono: null, lastMessageMono: null,
  nextListMono: 0, attempt: 0, retryAtMono: -Infinity, subscriptions: new Map(), confirmDeadlineMono: Infinity,
  retiredSymbols: new Set(), quoteGaps: new Map(), listRequest: null,
});

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
const nonNeg = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};
const positiveInt = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || value.length > 20 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};
const cleanTickerKey = (symbol: string): string => symbol.toUpperCase().replace(/[._-]/g, '');
const cleanText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const isExcludedKind = (symbol: string): boolean => {
  const kind = KNOWN_KINDS[symbol] ?? KNOWN_KINDS[symbol.toUpperCase()];
  return kind === 'crypto' || kind === 'commodity' || kind === 'metal';
};

/** 仅放行 Binance TRADIFI_PERPETUAL + underlyingType === 'EQUITY' 的美股 U 本位永续，拒绝加密/港韩A/商品/外汇/盘前合约。 */
export function isBinanceUsEquityPerp(entry: LeadRefCatalogEntry): boolean {
  if (entry.contractType !== 'TRADIFI_PERPETUAL') return false;
  if (entry.underlyingType?.trim().toUpperCase() !== 'EQUITY') return false;
  if (entry.quoteAsset !== 'USDT' && entry.quoteAsset !== 'USDC') return false;
  if (entry.underlyingSubType?.some(sub => EXCLUDED_SUBTYPE_RE.test(sub))) return false;
  return true;
}

/** 把合规 Binance 美股永续目录与当前 Entropy（io:*）市场按标的代码对齐；USDT 优先，仅允许精确匹配或唯一去分隔符匹配。 */
export function matchBinanceUsEquityCatalog(
  catalog: readonly LeadRefCatalogEntry[],
  entropyMarkets: readonly MarketSpec[],
): ScalpTarget[] {
  const eligible = catalog
    .filter(isBinanceUsEquityPerp)
    .filter(entry => !isExcludedKind(entry.baseAsset))
    .sort((a, b) => QUOTE_PRIORITY(a.quoteAsset) - QUOTE_PRIORITY(b.quoteAsset) || a.symbol.localeCompare(b.symbol));
  if (!eligible.length || !entropyMarkets.length) return [];

  const exactByBase = new Map<string, LeadRefCatalogEntry>();
  const normalizedGroups = new Map<string, LeadRefCatalogEntry[]>();
  for (const entry of eligible) {
    const baseUpper = entry.baseAsset.toUpperCase();
    if (!exactByBase.has(baseUpper)) exactByBase.set(baseUpper, entry);
    const cleaned = cleanTickerKey(baseUpper);
    const list = normalizedGroups.get(cleaned) ?? [];
    list.push(entry);
    normalizedGroups.set(cleaned, list);
  }

  const entropyCleanCounts = new Map<string, number>();
  for (const market of entropyMarkets) {
    const k = cleanTickerKey(market.symbol);
    entropyCleanCounts.set(k, (entropyCleanCounts.get(k) ?? 0) + 1);
  }

  const matched: ScalpTarget[] = [];
  const usedPairs = new Set<string>();
  for (const market of entropyMarkets) {
    if (market.venue !== 'entropy') continue;
    const upperSym = market.symbol.toUpperCase();
    if (isExcludedKind(upperSym) || isExcludedKind(market.symbol)) continue;
    let chosen = exactByBase.get(upperSym);
    if (!chosen) {
      const cleaned = cleanTickerKey(upperSym);
      if ((entropyCleanCounts.get(cleaned) ?? 0) === 1) {
        const candidates = normalizedGroups.get(cleaned) ?? [];
        const uniqueBases = new Set(candidates.map(c => c.baseAsset.toUpperCase()));
        if (uniqueBases.size === 1) chosen = candidates[0];
      }
    }
    if (!chosen) continue;
    const pairKey = `binance:${chosen.symbol}|entropy:${market.symbol}`;
    if (usedPairs.has(pairKey)) continue;
    usedPairs.add(pairKey);
    matched.push({
      pairKey,
      binanceSymbol: chosen.symbol,
      entropySymbol: market.symbol,
      entropyCoin: market.coin ?? `io:${market.symbol}`,
      baseAsset: chosen.baseAsset,
      quoteAsset: chosen.quoteAsset,
    });
  }
  return matched.sort((a, b) => a.pairKey < b.pairKey ? -1 : a.pairKey > b.pairKey ? 1 : 0);
}

/** 从 Binance 目录中按标的代码匹配唯一领先合约（美股/ETF 走 TRADIFI_PERPETUAL + EQUITY，加密走 PERPETUAL）。 */
export function matchBinanceMakerEntry(
  catalog: readonly LeadRefCatalogEntry[],
  entropySymbol: string,
): LeadRefCatalogEntry | null {
  if (!catalog.length || !entropySymbol) return null;
  const upperSym = entropySymbol.trim().toUpperCase();
  const kind = KNOWN_KINDS[entropySymbol] ?? KNOWN_KINDS[upperSym];
  if (kind === 'metal' || kind === 'commodity') return null;
  const allowCrypto = kind === 'crypto';
  const eligible = catalog
    .filter(entry => allowCrypto
      ? entry.contractType === 'PERPETUAL' && !EXCLUDED_SUBTYPE_RE.test(entry.underlyingSubType?.join(' ') ?? '')
      : isBinanceUsEquityPerp(entry) && !isExcludedKind(entry.baseAsset))
    .sort((a, b) => QUOTE_PRIORITY(a.quoteAsset) - QUOTE_PRIORITY(b.quoteAsset) || a.symbol.localeCompare(b.symbol));
  if (!eligible.length) return null;
  const exact = eligible.find(entry => entry.baseAsset.toUpperCase() === upperSym);
  if (exact) return exact;
  const cleanedTarget = cleanTickerKey(upperSym);
  const byClean = eligible.filter(entry => cleanTickerKey(entry.baseAsset) === cleanedTarget);
  const uniqueBases = new Set(byClean.map(entry => entry.baseAsset.toUpperCase()));
  return uniqueBases.size === 1 ? byClean[0]! : null;
}

export function createBinanceScalpFeed(options: BinanceScalpFeedOptions) {
  const { fetchImpl, connect, now, stopSignal, onTick, onHeartbeat, onSymbolTick, onTargetsChanged, onLagSample, log = () => {} } = options;
  const monoNow = options.monoNow ?? now;
  const exchangeInfoUrl = options.exchangeInfoUrl ?? BINANCE_FAPI_EXCHANGE_INFO;
  const wsUrl = options.wsUrl ?? BINANCE_FSTREAM_WS;
  const timeUrl = options.timeUrl ?? BINANCE_FAPI_TIME;
  const rawConn = options.connections ?? 1;
  const connectionCount = Number.isFinite(rawConn) ? Math.max(1, Math.min(4, Math.trunc(rawConn))) : 1;

  let started = false;
  let closed = false;
  let catalog: LeadRefCatalogEntry[] = [];
  let catalogAt: number | null = null;
  let catalogOkAt: number | null = null;
  let catalogAttemptAt = -Infinity;
  let catalogError: string | null = null;
  let inFlightCatalog: Promise<void> | null = null;

  let entropyMarkets: readonly MarketSpec[] = [];
  let currentTargets: ScalpTarget[] = [];
  let byPair = new Map<string, ScalpTarget>();
  let pairsByBinance = new Map<string, ScalpTarget[]>();
  let activePairFilter: Set<string> | null = null;
  let heldFallbackSymbols = new Set<string>();
  let makerExtraSymbols = new Set<string>();

  const slots = Array.from({ length: connectionCount }, (_, index) => createSlot(index));
  let gapRecovery: { original: FeedSlot; candidate: FeedSlot; symbol: string; deadlineMono: number; books: Map<string, RecoveryBook> } | null = null;
  let nextRecoveryRoute: number | null = null;
  let lastMessageAt: number | null = null;
  let reconnects = 0;
  let lastError: string | null = null;
  let reqId = 0;
  let dedupDropped = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  let resolvedIps: string[] = [];
  let resolvedIpsMono = -Infinity;
  let resolvingIps = false;

  const latestTops = new Map<string, TimedTopQuote>();
  const lastUpdateId = new Map<string, number>();
  const unresolvedQuoteGaps = new Set<string>();
  const history = new Map<string, TimedTopQuote[]>();
  const symbolSegments = new Map<string, StreamSegment[]>();

  const lagWindow = createLatencyWindow(SCALP_LEAD_LAG_WINDOW_MS, LAG_SAMPLES);
  const exchangeQueueWindow = createLatencyWindow(SCALP_LEAD_LAG_WINDOW_MS, LAG_SAMPLES);
  const wireLagWindow = createLatencyWindow(SCALP_LEAD_LAG_WINDOW_MS, LAG_SAMPLES);
  const clockProbes: { offsetMs: number; rttMs: number; at: number }[] = [];
  let bestClockOffset: number | null = null;
  let clockError: string | null = null;
  let clockInFlight = false;
  let lastClockProbeMono = -Infinity;
  let clockProbeId = 0;
  let clockEvidence: { id: number; serverTime: number } | null = null;
  let lastGapRecoveryMono = -Infinity;

  const streamParam = (symbol: string) => `${symbol.toLowerCase()}@bookTicker`;
  const activeSlot = (slot: FeedSlot): boolean => slot.connected && gapRecovery?.candidate !== slot;
  const connectedCount = (): number => slots.filter(activeSlot).length;

  const isSubscribed = (sym: string): boolean =>
    slots.some(slot => activeSlot(slot) && slot.subscriptions.get(sym)?.confirmByMono === null);

  function subscribedSymbolsSet(): Set<string> {
    const out = new Set<string>();
    for (const slot of slots) {
      if (!activeSlot(slot)) continue;
      for (const [sym, request] of slot.subscriptions) {
        if (request.confirmByMono === null) out.add(sym);
      }
    }
    return out;
  }

  function wantedSymbols(): string[] {
    if (activePairFilter === null) {
      const syms = new Set(currentTargets.map(t => t.binanceSymbol));
      for (const extra of makerExtraSymbols) {
        const normalized = extra.trim().toUpperCase();
        if (normalized) syms.add(normalized);
      }
      return [...syms].sort();
    }
    const syms = new Set<string>();
    for (const target of currentTargets) {
      if (activePairFilter.has(target.pairKey)) syms.add(target.binanceSymbol);
    }
    for (const extra of heldFallbackSymbols) {
      const normalized = extra.trim().toUpperCase();
      if (normalized) syms.add(normalized);
    }
    for (const extra of makerExtraSymbols) {
      const normalized = extra.trim().toUpperCase();
      if (normalized) syms.add(normalized);
    }
    return [...syms].sort();
  }

  function refreshIpsIfNeeded(): void {
    if (!options.resolveIps || closed || stopSignal.aborted) return;
    const mono = monoNow();
    if (resolvingIps) return;
    if (resolvedIps.length > 0 && mono - resolvedIpsMono < IP_CACHE_TTL_MS) return;
    if (resolvedIps.length === 0 && resolvedIpsMono > -Infinity && mono - resolvedIpsMono < SCALP_LEAD_CATALOG_RETRY_MS) return;
    let host = '';
    try { host = new URL(wsUrl).hostname; } catch { return; }
    if (!host) return;
    resolvingIps = true;
    void options.resolveIps(host).then(ips => {
      if (closed || stopSignal.aborted) return;
      resolvedIps = [...new Set(ips.filter(ip => typeof ip === 'string' && ip.trim() !== ''))];
      resolvedIpsMono = monoNow();
    }).catch(() => {
      if (!closed && !stopSignal.aborted) resolvedIpsMono = monoNow();
    }).finally(() => {
      resolvingIps = false;
    });
  }

  function reconnectSlot(slot: FeedSlot, reason: string, noMerge = false): void {
    reconnects++;
    dropSlot(slot, reason, true, noMerge);
  }

  function safeSend(slot: FeedSlot, payload: unknown): boolean {
    const socket = slot.socket;
    if (!socket) return false;
    try {
      if (socket.readyState !== 1) throw new Error('WebSocket 未处于已连接状态');
      socket.send(JSON.stringify(payload));
      return slot.socket === socket;
    } catch (error) {
      if (slot.socket === socket) reconnectSlot(slot, `发送失败：${cleanText(error)}`, true);
      return false;
    }
  }

  function sendChunks(slot: FeedSlot, method: 'SUBSCRIBE' | 'UNSUBSCRIBE', symbols: readonly string[]): boolean {
    for (let i = 0; i < symbols.length; i += SUBSCRIBE_CHUNK) {
      const chunk = symbols.slice(i, i + SUBSCRIBE_CHUNK);
      const id = ++reqId;
      if (method === 'SUBSCRIBE') {
        const confirmByMono = monoNow() + SUBSCRIPTION_CONFIRM_MS;
        slot.confirmDeadlineMono = Math.min(slot.confirmDeadlineMono, confirmByMono);
        for (const sym of chunk) {
          // The same socket can still deliver a ticker queued before an unsubscribe.
          slot.subscriptions.set(sym, { id, confirmByMono, controlRequired: slot.retiredSymbols.delete(sym) });
        }
      }
      if (!safeSend(slot, { method, params: chunk.map(streamParam), id })) return false;
    }
    return true;
  }

  function rescheduleList(slot: FeedSlot): void {
    // Keep the deadline so a frequently changing target set cannot defer verification indefinitely.
    if (slot.listRequest) slot.listRequest.id = null;
    slot.nextListMono = monoNow();
  }

  function updateConfirmDeadline(slot: FeedSlot): void {
    slot.confirmDeadlineMono = Infinity;
    for (const request of slot.subscriptions.values()) {
      if (request.confirmByMono !== null) slot.confirmDeadlineMono = Math.min(slot.confirmDeadlineMono, request.confirmByMono);
    }
  }

  function closeExpiredSubscriptions(slot: FeedSlot, mono: number): boolean {
    if (mono >= slot.confirmDeadlineMono) reconnectSlot(slot, 'Binance 订阅确认超时', true);
    else if (slot.listRequest && mono >= slot.listRequest.deadlineMono) reconnectSlot(slot, 'Binance 订阅清单核对超时', true);
    else return false;
    return true;
  }

  function syncSubscriptions(slot: FeedSlot, wanted: ReadonlySet<string>): void {
    const removed = [...slot.subscriptions.keys()].filter(sym => !wanted.has(sym));
    const added = [...wanted].filter(sym => !slot.subscriptions.has(sym));
    if (!removed.length && !added.length) return;

    // 清单只代表发出请求时的订阅集合。改订后按下一份清单核对。
    if (slot.listRequest) rescheduleList(slot);
    for (const sym of removed) {
      slot.subscriptions.delete(sym);
      slot.retiredSymbols.add(sym);
      if (gapRecovery?.candidate === slot) gapRecovery.books.delete(sym);
    }
    if (removed.length) updateConfirmDeadline(slot);
    if (!sendChunks(slot, 'UNSUBSCRIBE', removed)) return;
    sendChunks(slot, 'SUBSCRIBE', added);
  }

  function confirmSubscriptions(slot: FeedSlot, requests: Iterable<SubscriptionRequest>): void {
    for (const request of requests) request.confirmByMono = null;
    updateConfirmDeadline(slot);
    if (slot.confirmDeadlineMono === Infinity) slot.attempt = 0;
  }

  /** 返回当前槽位是否收到能证明连接仍有效的订阅控制响应。 */
  function handleSubscriptionReply(slot: FeedSlot, raw: Record<string, unknown>): boolean {
    const fault = raw.error ?? (typeof raw.code === 'number' ? raw : null);
    const details = isRecord(fault) ? fault.msg : fault;
    const error = fault === null ? null : cleanText(details ?? 'Binance 订阅控制失败');
    if (typeof raw.id !== 'number') {
      if (error !== null) lastError = error;
      return false;
    }

    const pendingList = slot.listRequest;
    if (pendingList?.id === raw.id) {
      if (error !== null) {
        reconnectSlot(slot, `Binance 订阅核对失败：${error}`, true);
        return false;
      }
      if (!Array.isArray(raw.result) || !raw.result.every(stream => typeof stream === 'string')) return false;
      slot.listRequest = null;
      const actual = new Set(raw.result.map(stream => stream.toLowerCase()));
      const wanted = [...slot.subscriptions.keys()];
      if (actual.size !== wanted.length || wanted.some(sym => !actual.has(streamParam(sym).toLowerCase()))) {
        reconnectSlot(slot, `Binance 订阅清单不符（连接 ${slot.index + 1}）`, true);
        return false;
      }
      confirmSubscriptions(slot, slot.subscriptions.values());
      return true;
    }

    if (error === null && raw.result !== null) return false;
    const pending = [...slot.subscriptions.values()].filter(request => request.id === raw.id && request.confirmByMono !== null);
    if (!pending.length) return false;
    if (error !== null) {
      reconnectSlot(slot, `Binance 订阅请求被拒绝：${error}`, true);
      return false;
    }
    confirmSubscriptions(slot, pending);
    return true;
  }

  function noteMessage(slot: FeedSlot, mono: number, at: number): void {
    slot.lastMessageMono = mono;
    if (activeSlot(slot)) lastMessageAt = at;
  }

  function closeOpenSegments(at: number, symbols?: readonly string[], noMerge = false): void {
    const keys = symbols ?? [...symbolSegments.keys()];
    for (const sym of keys) {
      const segs = symbolSegments.get(sym);
      const last = segs?.at(-1);
      if (!last) continue;
      if (last.end === null) last.end = at;
      if (noMerge) last.noMerge = true;
    }
  }

  function ensureSegmentOpen(sym: string, at: number): boolean {
    let segs = symbolSegments.get(sym);
    if (!segs) { segs = []; symbolSegments.set(sym, segs); }
    const last = segs.at(-1);
    if (last?.end === null) return false;
    if (last && !last.noMerge && at - last.end <= STREAM_GAP_MS) {
      last.end = null;
      return false;
    }
    segs.push({ start: at, end: null });
    return true;
  }

  function discardQuotes(symbols: readonly string[], noMerge = false): void {
    if (!symbols.length) return;
    closeOpenSegments(now(), symbols, noMerge);
    for (const sym of symbols) latestTops.delete(sym);
  }

  function dropSlot(slot: FeedSlot, reason: string | null, scheduleRetry: boolean, noMerge = false): void {
    const candidate = gapRecovery?.candidate === slot;
    if (candidate) {
      // The temporary connection is appended after the configured slots.
      slots.pop();
      gapRecovery = null;
    }
    const prev = slot.socket;
    const subscriptions = slot.subscriptions;
    const retiredSymbols = slot.retiredSymbols;
    slot.socket = null;
    slot.connected = false;
    slot.lowLatency = false;
    slot.connectingMono = null;
    slot.subscriptions = new Map();
    slot.confirmDeadlineMono = Infinity;
    slot.retiredSymbols = new Set();
    slot.quoteGaps = new Map();
    slot.listRequest = null;
    if (reason !== null) lastError = reason;
    if (prev) {
      prev.onopen = null;
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      try { prev.close(); } catch { /* 已关闭 */ }
    }
    const lost = candidate ? [] : [...subscriptions].filter(([sym, request]) => request.confirmByMono === null && !isSubscribed(sym));
    for (const [sym] of lost) {
      if (unresolvedQuoteGaps.has(sym)) continue;
      unresolvedQuoteGaps.add(sym);
      for (const peer of slots) {
        if (peer.subscriptions.has(sym) || peer.retiredSymbols.has(sym)) {
          // A control reply only confirms the subscription. This socket may still receive old matches.
          peer.quoteGaps.set(sym, { afterProbe: clockProbeId });
          if (gapRecovery?.candidate === peer) gapRecovery.books.delete(sym);
        }
      }
    }
    discardQuotes(lost.map(([sym]) => sym), noMerge);
    // Retain the sequence floor while a remaining socket could still deliver data from this subscription.
    for (const sym of [...subscriptions.keys(), ...retiredSymbols]) {
      if (slots.some(peer => peer.subscriptions.has(sym) || peer.retiredSymbols.has(sym))) continue;
      lastUpdateId.delete(sym);
      unresolvedQuoteGaps.delete(sym);
    }
    if (!candidate && scheduleRetry && !closed && !stopSignal.aborted && wantedSymbols().length > 0) {
      const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(slot.attempt, 5));
      slot.attempt++;
      slot.retryAtMono = monoNow() + delay;
    }
  }

  function canPublishRecoveryBook(sym: string, book: RecoveryBook, mono: number): boolean {
    return mono - book.mono <= SCALP_LEAD_TOP_MAX_AGE_MS
      && book.at >= (history.get(sym)?.at(-1)?.at ?? -Infinity)
      && (book.updateId ?? -Infinity) >= (lastUpdateId.get(sym) ?? -Infinity);
  }

  function takeOverRecoveredSlot(slot: FeedSlot, liveBook?: RecoveryBook): boolean {
    const recovery = gapRecovery;
    if (!recovery || recovery.candidate !== slot || slot.subscriptions.get(recovery.symbol)?.confirmByMono !== null) return false;
    const mono = monoNow();
    if (mono >= recovery.deadlineMono) return false;
    const at = now();
    if (currentTop(recovery.symbol, at) !== null) {
      dropSlot(slot, null, false);
      return false;
    }
    const original = slots.find(peer => peer !== slot && !peer.connected) ?? recovery.original;
    for (const [sym, request] of original.subscriptions) {
      if (request.confirmByMono !== null) continue;
      if (slot.subscriptions.get(sym)?.confirmByMono !== null) return false;
      if (currentTop(sym, at) === null) continue;
      const book = recovery.books.get(sym);
      if (!book || !canPublishRecoveryBook(sym, book, mono)) return false;
    }
    slots.pop();
    slot.index = original.index;
    slots[slots.indexOf(original)] = slot;
    gapRecovery = null;
    reconnects++;
    lastMessageAt = at;
    dropSlot(original, null, false);
    for (const book of recovery.books.values()) {
      if (book !== liveBook) book.publish();
    }
    return true;
  }

  function syncSockets(): void {
    if (closed || stopSignal.aborted || !started) return;
    refreshIpsIfNeeded();
    const wanted = wantedSymbols();
    if (!wanted.length) {
      closeOpenSegments(now(), undefined, true);
      for (const slot of slots) {
        if (slot.socket || slot.connected) dropSlot(slot, null, false);
        slot.attempt = 0;
        slot.retryAtMono = -Infinity;
      }
      latestTops.clear();
      lastUpdateId.clear();
      unresolvedQuoteGaps.clear();
      return;
    }

    const wantedSet = new Set(wanted);
    discardQuotes([...symbolSegments.keys()].filter(sym => !wantedSet.has(sym)), true);

    const mono = monoNow();
    for (const slot of slots) {
      if (!slot.socket) {
        if (mono >= slot.retryAtMono) openSlot(slot);
        continue;
      }
      if (slot.connected && !closeExpiredSubscriptions(slot, mono)) syncSubscriptions(slot, wantedSet);
    }
  }

  function openSlot(slot: FeedSlot, route = slot.index): void {
    const ip = resolvedIps.length > 0 ? resolvedIps[route % resolvedIps.length] : undefined;
    let ws: LowLatencySocket;
    try {
      ws = connect(wsUrl, { slotIndex: route, ...(ip ? { ip } : {}) });
    } catch (error) {
      lastError = cleanText(error);
      dropSlot(slot, lastError, true);
      return;
    }
    slot.socket = ws;
    slot.connectingMono = monoNow();
    slot.connected = false;
    slot.lowLatency = Boolean(ws.lowLatency);
    ws.onopen = () => {
      if (slot.socket !== ws || closed || stopSignal.aborted) return;
      slot.connected = true;
      slot.lowLatency = Boolean(ws.lowLatency);
      slot.connectingMono = null;
      const mono = monoNow();
      slot.lastMessageMono = mono;
      slot.nextListMono = mono + KEEPALIVE_MS;
      if (activeSlot(slot)) {
        lastMessageAt = now();
        lastError = null;
      }
      syncSubscriptions(slot, new Set(wantedSymbols()));
    };
    ws.onmessage = event => {
      if (slot.socket !== ws || closed || stopSignal.aborted) return;
      const mono = monoNow();
      if (closeExpiredSubscriptions(slot, mono) || typeof event.data !== 'string') return;
      const at = now();
      let raw: unknown;
      try { raw = JSON.parse(event.data); } catch { return; }
      if (!isRecord(raw)) return;
      if ('id' in raw || 'error' in raw || typeof raw.code === 'number') {
        if (handleSubscriptionReply(slot, raw)) {
          noteMessage(slot, mono, at);
          takeOverRecoveredSlot(slot);
        }
        return;
      }
      const data = typeof raw.stream === 'string' && isRecord(raw.data) ? raw.data : raw;
      handleTicker(data, mono, at);
    };
    function handleTicker(data: Record<string, unknown>, mono: number, at: number, replayed = false, clockOffset = bestClockOffset): void {
      const isSpotBook = data.e === undefined && data.u !== undefined && data.b !== undefined && data.a !== undefined;
      if (data.e !== 'bookTicker' && !isSpotBook) return;
      const sym = typeof data.s === 'string' ? data.s.trim().toUpperCase() : '';
      const request = slot.subscriptions.get(sym);
      if (!request) return;
      const bid = positive(data.b), ask = positive(data.a);
      if (!replayed) noteMessage(slot, mono, at);
      if (request.confirmByMono !== null && request.controlRequired) return;
      const updateId = positiveInt(data.u);
      const prevId = lastUpdateId.get(sym);
      if (bid === null || ask === null || ask < bid) {
        // 空侧或倒挂 bookTicker 必须立即撤销最新盘口并关闭连接段（L100），避免沿用旧价。
        if (updateId !== null && prevId !== undefined && updateId <= prevId) return;
        if (updateId !== null) lastUpdateId.set(sym, updateId);
        if (gapRecovery?.candidate === slot) gapRecovery.books.delete(sym);
        latestTops.delete(sym);
        closeOpenSegments(at, [sym], true);
        return;
      }
      const tMatch = positive(data.T);
      const tEvent = positive(data.E);
      const exchangeAt = tMatch ?? tEvent;
      const gap = slot.quoteGaps.get(sym);
      if (gap) {
        gap.blockedAtMono ??= mono;
        if (gap.sourceFloor === undefined && clockEvidence && clockEvidence.id > gap.afterProbe) gap.sourceFloor = clockEvidence.serverTime;
        if (gap.sourceFloor === undefined || tMatch === null || tMatch <= gap.sourceFloor) return;
      }
      const recovery = gapRecovery;
      if (recovery?.candidate === slot) {
        if (request.confirmByMono !== null) confirmSubscriptions(slot, [request]);
        const requiredId = Math.max(prevId ?? -Infinity, recovery.books.get(sym)?.updateId ?? -Infinity);
        let liveBook: RecoveryBook | undefined;
        if ((updateId ?? -Infinity) >= requiredId) {
          const book: RecoveryBook = {
            updateId, at, mono,
            publish() {
              if (slot.socket !== ws || closed || stopSignal.aborted || slot.subscriptions.get(sym) !== request
                  || !canPublishRecoveryBook(sym, book, monoNow())) return;
              handleTicker(data, mono, at, true, clockOffset);
            },
          };
          recovery.books.set(sym, book);
          liveBook = book;
        }
        if (!takeOverRecoveredSlot(slot, liveBook) || !liveBook || slot.subscriptions.get(sym) !== request) return;
      }
      if (prevId !== undefined && updateId === null && !latestTops.has(sym)) return;
      if (updateId !== null && prevId !== undefined && updateId <= prevId) {
        // A redundant ticker may confirm a standby slot while the symbol still has a live price.
        if (request.confirmByMono !== null && latestTops.has(sym)) confirmSubscriptions(slot, [request]);
        dedupDropped++;
        return;
      }
      if (request.confirmByMono !== null) confirmSubscriptions(slot, [request]);
      if (updateId !== null) lastUpdateId.set(sym, updateId);
      if (gap) gap.blockedAtMono = undefined;
      unresolvedQuoteGaps.delete(sym);

      const validExchangeAt = exchangeAt !== null && Math.abs(at - exchangeAt) <= LAG_MAX_ABS_MS ? exchangeAt : null;
      const bidQty = nonNeg(data.B), askQty = nonNeg(data.A);
      // feed.top() / topAt() 须保持旧契约字段集（不附带 src 破坏深比较）；Binance 撮合时间 src 仅透传给 maker onSymbolTick。
      const top: TimedTopQuote = {
        bid,
        ask,
        at,
        ...(bidQty !== null ? { bidQty } : {}),
        ...(askQty !== null ? { askQty } : {}),
      };
      let rawLag: number | null = null;
      let queueLag: number | null = null;
      let wireLag: number | null = null;
      if (exchangeAt !== null && Math.abs(at - exchangeAt) <= LAG_MAX_ABS_MS) {
        rawLag = at - exchangeAt;
        lagWindow.add(mono, rawLag);
      }
      if (tMatch !== null && tEvent !== null) {
        const queueMs = tEvent - tMatch;
        if (queueMs >= -1_000 && queueMs <= LAG_MAX_ABS_MS) {
          queueLag = queueMs;
          exchangeQueueWindow.add(mono, queueMs);
        }
      }
      if (tEvent !== null && Math.abs(at - tEvent) <= LAG_MAX_ABS_MS) {
        wireLag = at - tEvent;
        wireLagWindow.add(mono, wireLag);
      }
      if (onLagSample && (rawLag !== null || queueLag !== null || wireLag !== null)) {
        try {
          onLagSample({ at, rawMs: rawLag, queueMs: queueLag, wireRawMs: wireLag, clockOffsetMs: clockOffset });
        } catch { /* 观测回调绝不抛进行情热路径 */ }
      }

      const newSegment = ensureSegmentOpen(sym, at);
      const prevTop = latestTops.get(sym);
      const priceChanged = newSegment || !prevTop || prevTop.bid !== bid || prevTop.ask !== ask;
      latestTops.set(sym, top);
      let points = history.get(sym);
      if (!points) { points = []; history.set(sym, points); }
      const last = points.at(-1);
      if (newSegment || !last || last.bid !== bid || last.ask !== ask || at - last.at >= 1_000) {
        points.push(top);
        const cutoff = at - HISTORY_MS;
        while (points.length > 0 && points[0]!.at < cutoff) points.shift();
      }
      const list = pairsByBinance.get(sym);
      // Quotes received before the socket was active fill history without replaying trading signals.
      const cb = priceChanged ? onTick : onHeartbeat;
      if (list && cb && !replayed) {
        for (const target of list) {
          try {
            cb(target.pairKey, sym, top, at);
          } catch (error) {
            const msg = cleanText(error);
            lastError = `回调失败：${msg}`;
            log(`varlighter: 剥头皮 Binance ${sym} 回调异常：${msg}`);
          }
        }
      }
      if (onSymbolTick && !replayed) {
        try {
          const makerTop = validExchangeAt !== null ? { ...top, src: validExchangeAt } : top;
          onSymbolTick(sym, makerTop, at, priceChanged);
        } catch (error) {
          const msg = cleanText(error);
          lastError = `回调失败：${msg}`;
          log(`varlighter: 预测挂单 Binance ${sym} 回调异常：${msg}`);
        }
      }
    }
    ws.onerror = event => {
      if (slot.socket !== ws || closed) return;
      const msg = isRecord(event) && typeof event.message === 'string' ? event.message : 'WebSocket 错误';
      lastError = msg.slice(0, 160);
    };
    ws.onclose = () => {
      if (slot.socket !== ws) return;
      if (!closeExpiredSubscriptions(slot, monoNow())) reconnectSlot(slot, '连接关闭');
    };
  }

  function rebuildTargets(): void {
    const prevKeys = currentTargets.map(t => t.pairKey).join(',');
    currentTargets = matchBinanceUsEquityCatalog(catalog, entropyMarkets);
    byPair = new Map(currentTargets.map(t => [t.pairKey, t]));
    const nextByBin = new Map<string, ScalpTarget[]>();
    for (const target of currentTargets) {
      const list = nextByBin.get(target.binanceSymbol) ?? [];
      list.push(target);
      nextByBin.set(target.binanceSymbol, list);
    }
    pairsByBinance = nextByBin;
    syncSockets();
    if (onTargetsChanged && currentTargets.map(t => t.pairKey).join(',') !== prevKeys) {
      onTargetsChanged(currentTargets);
    }
  }

  async function refreshCatalog(force = false): Promise<void> {
    if (closed || stopSignal.aborted) return;
    if (inFlightCatalog) return inFlightCatalog;
    const tNow = now();
    if (!force) {
      if (catalogOkAt !== null && tNow - catalogOkAt < SCALP_LEAD_CATALOG_TTL_MS) return;
      if (catalogError !== null && tNow - catalogAttemptAt < SCALP_LEAD_CATALOG_RETRY_MS) return;
    }
    catalogAttemptAt = tNow;
    inFlightCatalog = (async () => {
      try {
        const signal = anySignal([stopSignal], CATALOG_TIMEOUT_MS);
        const raw = await readJson(fetchImpl, exchangeInfoUrl, signal, CATALOG_MAX_BYTES, {});
        if (closed || stopSignal.aborted) return;
        catalog = parseBinanceExchangeInfo(raw);
        const okAt = now();
        catalogAt = okAt;
        catalogOkAt = okAt;
        catalogError = null;
        rebuildTargets();
      } catch (error) {
        if (closed || stopSignal.aborted) return;
        catalogAt = now();
        catalogError = `Binance 目录失败：${cleanText(error)}`;
        log(`varlighter: 剥头皮 Binance 美股目录加载失败：${catalogError}`);
      } finally {
        inFlightCatalog = null;
      }
    })();
    return inFlightCatalog;
  }

  /** 估计时钟偏差，也帮助仍开放的连接识别断档后的报价。 */
  async function probeClock(): Promise<void> {
    if (clockInFlight || closed || stopSignal.aborted) return;
    clockInFlight = true;
    const id = ++clockProbeId;
    lastClockProbeMono = monoNow();
    try {
      const signal = anySignal([stopSignal], CLOCK_TIMEOUT_MS);
      // 两次探测相隔一分钟，连接早已被回收；先读一次把连接建好，只给第二次计时，否则建连时间会让偏差单向偏大。
      await readJson(fetchImpl, timeUrl, signal, 4096, {});
      if (closed || stopSignal.aborted) return;
      const sentMono = monoNow(), sentAt = now();
      const raw = await readJson(fetchImpl, timeUrl, signal, 4096, {});
      const rttMs = monoNow() - sentMono;
      if (closed || stopSignal.aborted) return;
      const serverTime = isRecord(raw) ? positive(raw.serverTime) : null;
      if (serverTime === null || !(rttMs >= 0)) throw new Error('应答没有 serverTime');
      clockEvidence = { id, serverTime };
      clockProbes.push({ offsetMs: serverTime - (sentAt + rttMs / 2), rttMs, at: now() });
      while (clockProbes.length > CLOCK_KEEP) clockProbes.shift();
      let bestProbe: { offsetMs: number; rttMs: number } | null = null;
      for (const probe of clockProbes) if (bestProbe === null || probe.rttMs < bestProbe.rttMs) bestProbe = probe;
      bestClockOffset = bestProbe ? bestProbe.offsetMs : null;
      clockError = null;
    } catch (error) {
      if (!closed && !stopSignal.aborted) clockError = `Binance 时间探测失败：${cleanText(error)}`;
    } finally {
      clockInFlight = false;
    }
  }

  function lagStatus(): BinanceScalpFeedLag {
    const mono = monoNow();
    const rawMs = lagWindow.view(mono);
    const exchangeQueueMs = exchangeQueueWindow.view(mono);
    const wireRawMs = wireLagWindow.view(mono);
    const best = clockProbes.reduce<{ offsetMs: number; rttMs: number; at: number } | null>(
      (min, probe) => min === null || probe.rttMs < min.rttMs ? probe : min,
      null,
    );
    const round1 = (value: number) => Math.round(value * 10) / 10;
    return {
      windowMs: SCALP_LEAD_LAG_WINDOW_MS,
      rawMs,
      clock: best ? { offsetMs: round1(best.offsetMs), rttMs: round1(best.rttMs), at: best.at } : null,
      clockError,
      adjustedMs: best && rawMs.p50 !== null && rawMs.p90 !== null
        ? { p50: round1(rawMs.p50 + best.offsetMs), p90: round1(rawMs.p90 + best.offsetMs) }
        : null,
      exchangeQueueMs,
      wireRawMs,
      wireAdjustedMs: best && wireRawMs.p50 !== null && wireRawMs.p90 !== null
        ? { p50: round1(wireRawMs.p50 + best.offsetMs), p90: round1(wireRawMs.p90 + best.offsetMs) }
        : null,
    };
  }

  function pruneHistory(at: number): void {
    const cutoff = at - HISTORY_MS;
    const sub = subscribedSymbolsSet();
    for (const [sym, points] of history) {
      while (points.length > 0 && points[0]!.at < cutoff) points.shift();
      if (!points.length && !sub.has(sym)) history.delete(sym);
    }
    for (const [sym, segs] of symbolSegments) {
      while (segs.length > 1 && segs[0]!.end !== null && segs[0]!.end! < cutoff) segs.shift();
      if (segs.length === 1 && segs[0]!.end !== null && segs[0]!.end! < cutoff) symbolSegments.delete(sym);
    }
  }

  function recoverBlockedQuote(tNow: number, mono: number): void {
    if (gapRecovery) {
      if (mono >= gapRecovery.deadlineMono || !wantedSymbols().includes(gapRecovery.symbol)
          || currentTop(gapRecovery.symbol, tNow) !== null) {
        dropSlot(gapRecovery.candidate, null, false);
      } else {
        takeOverRecoveredSlot(gapRecovery.candidate);
      }
      return;
    }
    // Keep original subscriptions running until one spare connection can take them over.
    if (mono - lastGapRecoveryMono < CONNECT_TIMEOUT_MS + BASE_BACKOFF_MS) return;
    for (const slot of slots) {
      if (!slot.connected) continue;
      for (const [sym, gap] of slot.quoteGaps) {
        if (gap.blockedAtMono === undefined || mono < gap.blockedAtMono + CLOCK_TIMEOUT_MS) continue;
        if (!slot.subscriptions.has(sym) || currentTop(sym, tNow) !== null) continue;
        lastGapRecoveryMono = mono;
        const candidate = createSlot(slot.index);
        const route = nextRecoveryRoute ?? slot.index;
        const routeCount = Math.max(connectionCount, resolvedIps.length);
        nextRecoveryRoute = (route + 1) % routeCount;
        slots.push(candidate);
        gapRecovery = { original: slot, candidate, symbol: sym, deadlineMono: mono + CONNECT_TIMEOUT_MS + SUBSCRIPTION_CONFIRM_MS, books: new Map() };
        openSlot(candidate, route);
        return;
      }
    }
  }

  function tick(): void {
    if (closed || stopSignal.aborted) return;
    const tNow = now();
    const mono = monoNow();
    pruneHistory(tNow);
    if (started && !inFlightCatalog) {
      const dueSuccess = catalogOkAt === null || tNow - catalogOkAt >= SCALP_LEAD_CATALOG_TTL_MS;
      const dueError = catalogError === null || tNow - catalogAttemptAt >= SCALP_LEAD_CATALOG_RETRY_MS;
      if (dueSuccess && dueError) void refreshCatalog(false);
    }
    for (const slot of slots) {
      if (slot.socket && !slot.connected && slot.connectingMono !== null && mono - slot.connectingMono > CONNECT_TIMEOUT_MS) {
        reconnectSlot(slot, '连接超时');
      } else if (slot.socket && slot.connected && !closeExpiredSubscriptions(slot, mono)) {
        if (slot.lastMessageMono !== null && mono - slot.lastMessageMono > SILENCE_MS) {
          reconnectSlot(slot, '长时间没有消息');
        } else if (slot.listRequest?.id == null && mono >= slot.nextListMono) {
          const id = ++reqId;
          slot.nextListMono = mono + KEEPALIVE_MS;
          slot.listRequest = { id, deadlineMono: slot.listRequest?.deadlineMono ?? mono + LIST_REPLY_MS };
          safeSend(slot, { method: 'LIST_SUBSCRIPTIONS', id });
        }
      }
    }
    recoverBlockedQuote(tNow, mono);
    const evidenceId = clockEvidence?.id ?? 0;
    const needsGapClock = slots.some(slot => [...slot.quoteGaps.values()].some(gap => gap.sourceFloor === undefined && evidenceId <= gap.afterProbe));
    if (connectedCount() > 0 && (needsGapClock || mono - lastClockProbeMono >= SCALP_LEAD_CLOCK_PROBE_MS)) void probeClock();
    syncSockets();
  }

  function start(): void {
    if (closed || started) return;
    started = true;
    if (!timer) {
      timer = setInterval(() => tick(), 1_000);
      timer.unref?.();
    }
    refreshIpsIfNeeded();
    void refreshCatalog(false);
    syncSockets();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    for (const slot of slots) dropSlot(slot, null, false);
  }

  function topAt(binanceSymbol: string, t: number): TimedTopQuote | null {
    const sym = binanceSymbol.toUpperCase();
    const segs = symbolSegments.get(sym);
    if (!segs?.length) return null;
    const liveEnd = (lastMessageAt === null ? t : Math.max(lastMessageAt, t)) + LIVE_SLACK_MS;
    let activeSeg: StreamSegment | null = null;
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i]!;
      const end = seg.end ?? liveEnd;
      if (seg.start <= t && (t < end || (t === end && !seg.noMerge))) { activeSeg = seg; break; }
    }
    if (!activeSeg) return null;
    const points = history.get(sym);
    if (!points?.length) return null;
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i]!;
      if (point.at > t) continue;
      if (point.at < activeSeg.start || t - point.at > SCALP_LEAD_TOP_MAX_AGE_MS) return null;
      return {
        bid: point.bid,
        ask: point.ask,
        at: point.at,
        ...(point.bidQty !== undefined ? { bidQty: point.bidQty } : {}),
        ...(point.askQty !== undefined ? { askQty: point.askQty } : {}),
      };
    }
    return null;
  }

  function currentTop(binanceSymbol: string, at = now()): TimedTopQuote | null {
    const sym = binanceSymbol.toUpperCase();
    if (!isSubscribed(sym)) return null;
    const top = latestTops.get(sym);
    if (!top || at - top.at > SCALP_LEAD_TOP_MAX_AGE_MS) return null;
    return top;
  }

  return {
    start,
    close,
    tick,
    refreshCatalog,
    setEntropyMarkets(markets: readonly MarketSpec[]): void {
      entropyMarkets = markets;
      rebuildTargets();
    },
    setActivePairs(pairKeys: readonly string[] | null, extraBinanceSymbols: readonly string[] = []): void {
      activePairFilter = pairKeys === null ? null : new Set(pairKeys);
      heldFallbackSymbols = new Set(extraBinanceSymbols.map(s => s.trim().toUpperCase()).filter(Boolean));
      syncSockets();
    },
    setMakerSymbols(binanceSymbols: readonly string[]): void {
      makerExtraSymbols = new Set(binanceSymbols.map(s => s.trim().toUpperCase()).filter(Boolean));
      syncSockets();
    },
    catalog: (): readonly LeadRefCatalogEntry[] => catalog,
    matchMakerSymbol(entropySymbol: string): LeadRefCatalogEntry | null {
      return matchBinanceMakerEntry(catalog, entropySymbol);
    },
    isWanted(binanceSymbol: string): boolean {
      const upper = binanceSymbol.trim().toUpperCase();
      return wantedSymbols().includes(upper);
    },
    isSubscribed,
    targets: (): readonly ScalpTarget[] => currentTargets,
    targetByPair: (pairKey: string): ScalpTarget | undefined => byPair.get(pairKey),
    top: currentTop,
    topAt,
    /** O(1) 轻量连接存活证明时刻（不触发 lagStatus 4096 样本排序，供预测挂单热路径调用）。 */
    streamAliveAt(at = now()): number | null {
      if (lastMessageAt === null || !slots.some(activeSlot)) return null;
      return Math.min(at, lastMessageAt);
    },
    status: (): BinanceScalpFeedStatus => {
      const conns = connectedCount();
      const targetConns = wantedSymbols().length > 0 ? connectionCount : 0;
      const transport: 'direct' | 'native' | undefined = conns > 0
        ? (slots.some(s => activeSlot(s) && s.lowLatency) ? 'direct' : 'native')
        : undefined;
      return {
        catalogAt,
        catalogOkAt,
        catalogError,
        connected: conns > 0,
        lastMessageAt,
        reconnects,
        lastError,
        targetCount: currentTargets.length,
        subscribedCount: subscribedSymbolsSet().size,
        connections: conns,
        targetConnections: targetConns,
        dedupDropped,
        ...(transport !== undefined ? { transport } : {}),
        lag: lagStatus(),
      };
    },
  };
}

export type BinanceScalpFeed = ReturnType<typeof createBinanceScalpFeed>;
