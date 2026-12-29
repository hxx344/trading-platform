// 币种阶段与见顶见底研判（tokenRegime）采集调度器与状态聚合（docs/token-regime.md）。
// - L049 双频轮询（页面 120s 内有查看 60s，后台空闲 120s，扣除本轮耗时）；
// - L089 写操作（观察池/标签/解锁）递增 writeEpoch，在途轮询不覆写已提交编辑，写后即时重算；
// - L206 使用 anySignal 组合停机信号与超时；L214 续录保护交由 store 层执行。
import { RadarHistory } from './radar-history.ts';
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import { markImmutableView } from '../read-view-server.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import { untilAborted } from '../until-aborted.ts';
import { createOnchainTracker, HEAD_FRESH_MS, ONCHAIN_HEAD_FUTURE_SKEW_MS, transferTags } from './onchain.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { annualizedFundingPct, isFreshPerpTime, normalizeFunding } from './perp.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import {
  createTokenRegimeAlertEngine,
  type TokenRegimeAlertEvalInput,
  type TokenRegimeAlertsView,
} from './alerts.ts';
import type { AlphaControlClients } from './alpha-control-clients.ts';
import type { AlphaControlRefreshResult, AlphaControlStateView } from './alpha-control-rules.ts';
import {
  createAlphaControlScanner,
  type AlphaControlStateQuery,
} from './alpha-control-scanner.ts';
import {
  createTokenRegimeClients,
  dexBindingKey,
  type BinanceOiBatch,
  type BulkMarketVenueRow,
  type DexTokenBatchResult,
  type TokenRegimeClients,
  type VenueHistoryRequest,
  type VenuePerpHistoryResult,
} from './clients.ts';
import {
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  sanitizeTokenRegimeError,
  shortHex,
  TOKEN_REGIME_CHAIN_META,
  type TokenRegimeChainId,
} from './contracts.ts';
import {
  createTokenRegimeStore,
  type SaveAddressTagInput,
  type SaveUnlockEventInput,
  type SaveWatchedTokenInput,
  type TokenRegimeStore,
} from './store.ts';
import {
  applyRegimeDebounce,
  classifyRadarTags,
  compareSameVenueOi,
  evaluateTokenRegime,
  type AddressTagRecord,
  type DetailTimeRange,
  type DexPoolEntry,
  type DexSampleRecord,
  type HolderSnapshotRecord,
  type LiveVenueFundingQuote,
  type OverlaySeriesPoint,
  type PerpBarSample,
  type PerpHistoryInterval,
  type RadarRowView,
  type RegimeDebounceState,
  type RegimeEvaluationResult,
  type SearchCandidateResult,
  type SourceHealthItem,
  type TokenRegimeDetailView,
  type TokenRegimePhase,
  type TokenRegimeRefreshResult,
  type TokenRegimeSamplingChange,
  type TokenRegimeStateView,
  type ValuationSampleRecord,
  type WatchedTokenRecord,
  type WatchedTokenSummaryView,
} from './types.ts';

export const TOKEN_REGIME_ACTIVE_POLL_MS = 60_000;
export const TOKEN_REGIME_IDLE_POLL_MS = 120_000;
export const TOKEN_REGIME_ACTIVE_VIEWER_TTL_MS = 120_000;
export const TOKEN_REGIME_REFRESH_COOLDOWN_MS = 10_000;
const HOLDER_REFRESH_MS = 10 * 60_000;
const VALUATION_REFRESH_MS = 15 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const DEX_BUCKET_MS = 5 * 60_000;
const DEX_FRESH_MS = 5 * 60_000;
const VALUATION_FRESH_MS = 20 * 60_000;

export interface TokenRegimeLoopContext {
  stopped(): boolean;
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface TokenRegimeFeedOptions {
  dir?: string;
  clients?: TokenRegimeClients;
  alphaClients?: AlphaControlClients | null;
  alphaSilent?: boolean;
  alphaDiscoveryIntervalMs?: number;
  alphaDeepScanIntervalMs?: number;
  alphaManualRefreshCooldownMs?: number;
  store?: TokenRegimeStore;
  perpetualQuotes?: () => readonly PerpetualQuote[];
  alertRobotName?: string | null;
  alertOutboxAvailable?: boolean;
  alertNotify?: (text: string, card?: FeishuCard, eventKeys?: readonly string[]) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  activePollMs?: number;
  idlePollMs?: number;
  activeViewerTtlMs?: number;
  refreshCooldownMs?: number;
  debounceRounds?: number;
}

export interface TokenRegimeOverviewStatus {
  storageAvailable: boolean;
  samplingEnabled: boolean;
  kpis: { watchedCount: number };
}

export interface TokenRegimeBulkAssetMetric {
  symbol: string;
  totalOiUsd: number | null;
  totalVolume24hUsd: number | null;
  venueOiUsd: Readonly<Record<string, number>>;
  venueVolume24hUsd: Readonly<Record<string, number>>;
  fdvUsd: number | null;
  marketCapUsd: number | null;
}

export interface TokenRegimeMarketMetricsSnapshot {
  revision: number;
  validUntil: number;
  byBase: ReadonlyMap<string, TokenRegimeBulkAssetMetric>;
}

export interface TokenRegimeFeed {
  stateView(options?: { touch?: boolean }): TokenRegimeStateView;
  radarUsage(): { symbols: number; points: number; bytes: number };
  overviewStatus(): TokenRegimeOverviewStatus;
  peekMarketMetrics(at?: number): TokenRegimeMarketMetricsSnapshot;
  detailView(id: string, range: DetailTimeRange, interval: PerpHistoryInterval, options?: { touch?: boolean }): TokenRegimeDetailView;
  alphaControlView(query?: AlphaControlStateQuery, options?: { touch?: boolean }): AlphaControlStateView;
  refreshAlphaControl(input?: { alphaKey?: string | null }, signal?: AbortSignal): Promise<AlphaControlRefreshResult>;
  searchCandidates(query: string, signal?: AbortSignal): Promise<SearchCandidateResult>;
  refreshNow(target?: string | null | TokenRegimeSamplingChange, signal?: AbortSignal): Promise<TokenRegimeRefreshResult>;
  pollOnce(signal?: AbortSignal, options?: { targetTokenId?: string | null; forceSlow?: boolean }): Promise<TokenRegimeStateView>;
  saveWatchedToken(input: SaveWatchedTokenInput): TokenRegimeStateView;
  deleteWatchedToken(id: string): TokenRegimeStateView;
  saveAddressTag(input: SaveAddressTagInput): TokenRegimeStateView;
  deleteAddressTag(chainId: TokenRegimeChainId, address: string, tokenId: string | null): TokenRegimeStateView;
  saveUnlockEvent(input: SaveUnlockEventInput): TokenRegimeStateView;
  deleteUnlockEvent(id: string): TokenRegimeStateView;
  alertsView(): TokenRegimeAlertsView;
  saveAlerts(body: unknown): TokenRegimeAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
  loop(context: TokenRegimeLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

interface TokenRuntimeState {
  debounce: RegimeDebounceState;
  /** 同合约已见资金费率水位，历史接口短时失败时也不能拿乱序旧值判断坍塌。 */
  fundingWatermarks: Map<string, number>;
  evaluation: RegimeEvaluationResult;
  lastVenueErrors: Record<string, string | null>;
  lastHolderAt: number;
  lastValuationAt: number;
  valuationSlug: string | null;
  valuationError: string | null;
  lastPerp4hSyncAt: number;
  /** 交易所明确确认无合约时不再反复回补，四小时后允许重新探测。 */
  notListedUntil: Map<string, number>;
}

function buildDexSample(token: WatchedTokenRecord, batch: DexTokenBatchResult, sampledAt: number): DexSampleRecord {
  const unique = new Map<string, DexPoolEntry>();
  for (const ch of token.chains) {
    const addr = normalizeEvmAddress(ch.tokenAddress);
    // 兼容离线预览的旧地址键，只采纳链与绑定相符的池，绝不沿用地址级合计。
    const group = batch.byAddress.get(dexBindingKey(ch)) ?? batch.byAddress.get(addr);
    for (const pool of group?.pools ?? []) {
      if (pool.chainId !== ch.chainId || (pool.tokenAddress && normalizeEvmAddress(pool.tokenAddress) !== addr)) continue;
      const pairAddress = normalizeEvmAddress(pool.pairAddress);
      const id = `${pool.chainId}:${pairAddress}`;
      if (pairAddress && !unique.has(id)) unique.set(id, { ...pool, pairAddress, tokenAddress: addr });
    }
  }
  // Top 5 作用于该币全部已绑定链的并集。详情、合计和 FDV 候选始终来自同一批池。
  const pools = [...unique.values()].sort((a, b) =>
    b.liquidityUsd - a.liquidityUsd || a.chainId - b.chainId || a.pairAddress.localeCompare(b.pairAddress),
  ).slice(0, 5);
  const totals = {
    liquidityUsd: 0, volumeM5: 0, volumeH1: 0, volumeH6: 0, volumeH24: 0,
    buysM5: 0, sellsM5: 0, buysH1: 0, sellsH1: 0, buysH24: 0, sellsH24: 0,
  };
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
    totals[key] = pools.reduce((sum, pool) => sum + pool[key], 0);
  }
  const { liquidityUsd, volumeH1, buysH1, sellsH1 } = totals;
  return {
    tokenId: token.id,
    bucketAt: Math.floor(sampledAt / DEX_BUCKET_MS) * DEX_BUCKET_MS,
    sampledAt,
    ...totals,
    sellShareH1: buysH1 + sellsH1 > 0 ? sellsH1 / (buysH1 + sellsH1) : null,
    buySellRatioH1: sellsH1 > 0 ? buysH1 / sellsH1 : null,
    turnoverToLiqH1: liquidityUsd > 0 ? volumeH1 / liquidityUsd : null,
    pools,
  };
}

function rangeMs(range: DetailTimeRange): number {
  if (range === '24h') return 86_400_000;
  if (range === '3d') return 3 * 86_400_000;
  if (range === '7d') return 7 * 86_400_000;
  return 30 * 86_400_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function radarFunding(rates: readonly number[], changes: Pick<RadarRowView, 'oiChange15mPct' | 'oiChange1hPct' | 'change15mPct' | 'change1hPct'>) {
  const fundingRate8h = median(rates);
  const fundingAnnualizedPct = annualizedFundingPct(fundingRate8h);
  const fundingSpreadAnnPct = rates.length >= 2
    ? annualizedFundingPct(Math.max(...rates))! - annualizedFundingPct(Math.min(...rates))! : null;
  const funding = { fundingRate8h, fundingAnnualizedPct, fundingSpreadAnnPct, fundingVenueCount: rates.length };
  const { tags, intensity } = classifyRadarTags({ ...changes, ...funding });
  return { ...funding, tags, intensity };
}

function compareRadarRows(a: RadarRowView, b: RadarRowView): number {
  return b.intensity - a.intensity || (b.oiUsd ?? 0) - (a.oiUsd ?? 0) || a.symbol.localeCompare(b.symbol);
}

function historyContract(exchange: string, symbol: string): string {
  return exchange === 'okx' ? `${symbol}-USDT-SWAP` : `${symbol}USDT`;
}

function findPriorBucket<T extends { bucketTs: number }>(
  list: readonly T[], targetMs: number, toleranceMs: number, activeBucketTs: number,
): T | null {
  const len = list.length;
  if (len === 0) return null;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.bucketTs < activeBucketTs) lo = mid + 1;
    else hi = mid;
  }
  const end = lo;
  if (end === 0) return null;
  lo = 0;
  hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.bucketTs < targetMs) lo = mid + 1;
    else hi = mid;
  }
  let best: T | null = null;
  let diff = Infinity;
  if (lo > 0) {
    let idx = lo - 1;
    const tsVal = list[idx]!.bucketTs;
    while (idx > 0 && list[idx - 1]!.bucketTs === tsVal) idx--;
    const d = targetMs - tsVal;
    if (d <= toleranceMs) {
      diff = d;
      best = list[idx]!;
    }
  }
  if (lo < end) {
    const right = list[lo]!;
    const d = right.bucketTs - targetMs;
    if (d <= toleranceMs && d < diff) {
      best = right;
    }
  }
  return best;
}

function rememberStoredFunding(
  watermarks: Map<string, number>, symbol: string, bars: readonly PerpBarSample[], at: number,
): void {
  for (const b of bars) {
    if (b.fundingRate8h === null || !isFreshPerpTime(b.fundingAt, at)) continue;
    const key = `${b.exchange}:${historyContract(b.exchange, symbol)}`;
    watermarks.set(key, Math.max(b.fundingAt, watermarks.get(key) ?? 0));
  }
}

function applyCurrentFunding(
  bars: PerpBarSample[],
  quotes: readonly LiveVenueFundingQuote[],
  symbol: string,
  step: number,
  now: number,
  watermarks: Map<string, number>,
): void {
  const last = bars.at(-1);
  if (!last) return;
  const contract = historyContract(last.exchange, symbol);
  const key = `${last.exchange}:${contract}`;
  const minimum = watermarks.get(key) ?? 0;
  const valid = (ts: number | null | undefined): ts is number =>
    isFreshPerpTime(ts, now) && ts >= minimum && Math.floor(ts / step) * step === last.bucketTs;
  // 客户端可能已用 premiumIndex 填过末桶。两路均须在落库前校验，缺历史的轮次也可能已观察到更新的费率。
  const active = last.bucketTs === Math.floor(now / step) * step;
  let selected = last;
  if ((active || last.fundingAt != null) && last.fundingRate8h !== null && !valid(last.fundingAt)) {
    selected = { ...last, fundingRate8h: null, fundingAt: null };
  }
  const quote = quotes.find(q => q.exchange === last.exchange && q.symbol === contract);
  if (active && quote && quote.fundingRate8h !== null && valid(quote.fundingAt)
    && quote.fundingAt >= (selected.fundingAt ?? 0)) {
    selected = { ...last, fundingRate8h: quote.fundingRate8h, fundingAt: quote.fundingAt };
  }
  if (selected.fundingRate8h !== null && valid(selected.fundingAt)) watermarks.set(key, selected.fundingAt);
  bars[bars.length - 1] = selected;
}

export function createTokenRegimeFeed(options: TokenRegimeFeedOptions = {}): TokenRegimeFeed {
  const now = options.now ?? (() => Date.now());
  const log = options.log;
  const store = options.store ?? createTokenRegimeStore({ dir: options.dir, log });
  const clients = options.clients ?? createTokenRegimeClients({ now });
  const recordedCooldowns = store.oiVenueCooldowns(now());
  clients.restoreVenueCooldowns?.(recordedCooldowns);
  const tracker = createOnchainTracker(store, clients, now);
  const activePollMs = options.activePollMs ?? TOKEN_REGIME_ACTIVE_POLL_MS;
  const idlePollMs = options.idlePollMs ?? TOKEN_REGIME_IDLE_POLL_MS;
  const activeViewerTtlMs = options.activeViewerTtlMs ?? TOKEN_REGIME_ACTIVE_VIEWER_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? TOKEN_REGIME_REFRESH_COOLDOWN_MS;
  const debounceRounds = options.debounceRounds ?? 2;

  const alerts = createTokenRegimeAlertEngine({
    store,
    robotName: options.alertRobotName ?? null,
    outboxAvailable: options.alertOutboxAvailable,
    notify: options.alertNotify,
    sendTest: options.alertSendTest,
    now,
    log,
  });

  const stopController = new AbortController();
  let samplingController = new AbortController();
  let searchController = new AbortController();
  let catchUpController: AbortController | null = null;
  let stopped = false;
  let closed = false;
  let writeEpoch = 0;
  let stateVersion = 0;
  let cachedStateView: {
    key: string;
    builtAt: number;
    validUntil: number;
    value: TokenRegimeStateView;
  } | null = null;
  const cachedAlphaControlViews = new Map<string, {
    builtAt: number;
    validUntil: number;
    value: AlphaControlStateView;
  }>();
  let cachedAlphaBaseKey = '';
  let alphaBgTask: Promise<void> | null = null;
  let lastViewerAt = 0;
  let lastManualRefreshAt = 0;
  let lastPruneAt = 0;
  let lastPollAt: number | null = null;
  let inflightPoll: { job: Promise<boolean>; target: string | null; forceSlow: boolean } | null = null;
  let resumeTokenId: string | null = null;

  const ringBySymbol = new Map<string, RadarHistory>();
  // 最新公开批量 REST 衍生品快照（按 base 索引）
  let bulkRowsByBase = new Map<string, BulkMarketVenueRow[]>();
  let marketMetricsRevision = 0;
  let marketMetricsSnapshotSeq = 0;
  let cachedMarketMetrics: {
    revision: number;
    writeEpoch: number;
    storeRevision: number;
    evalAt: number;
    validUntil: number;
    snapshot: TokenRegimeMarketMetricsSnapshot;
  } | null = null;
  let perpSourceMode: 'monitor_perpetual' | 'public_rest_fallback' = 'public_rest_fallback';
  let radarRows: RadarRowView[] = [];
  // Keep per-venue rates only for rows crossing a settlement before the normal five-minute expiry.
  // These inputs stay private to the published snapshot. A pure read never publishes another sample.
  const radarSettlements = new WeakMap<RadarRowView, { rate: number; expiresAt: number }[]>();
  let sourceHealth: SourceHealthItem[] = [];
  const runtimeByTokenId = new Map<string, TokenRuntimeState>();

  // 测试隔离护栏：调用方注入自定义 clients 替身且未显式提供 alphaClients 时静默零外网，零破坏既有离线单测。
  const alphaSilent = options.alphaSilent === true
    || options.alphaClients === null
    || (options.clients !== undefined && options.alphaClients === undefined);
  const alphaScanner = createAlphaControlScanner({
    store,
    clients: options.alphaClients,
    silent: alphaSilent,
    getPerpSnapshot: () => ({
      bulkRowsByBase,
      livePerpQuotes: options.perpetualQuotes?.() ?? [],
    }),
    getWatchedLinkage: () => ({
      watchedTokens: store.listWatchedTokens(),
      unlockEvents: store.listUnlockEvents(),
    }),
    onCandidateDiscovered: (record, at) => {
      alerts.evaluateAlphaCandidate(record, at);
    },
    onOldWashoutDiscovered: (record, at) => {
      alerts.evaluateAlphaOldWashout(record, at);
    },
    now,
    log,
    ...(options.alphaDiscoveryIntervalMs !== undefined ? { discoveryIntervalMs: options.alphaDiscoveryIntervalMs } : {}),
    ...(options.alphaDeepScanIntervalMs !== undefined ? { deepScanIntervalMs: options.alphaDeepScanIntervalMs } : {}),
    ...(options.alphaManualRefreshCooldownMs !== undefined ? { manualRefreshCooldownMs: options.alphaManualRefreshCooldownMs } : {}),
  });

  function buildAlphaControlView(query: AlphaControlStateQuery | undefined, at: number): AlphaControlStateView {
    const st = store.status();
    const samplingEnabled = store.samplingEnabled();
    const baseKey = `${alphaScanner.version()}|${writeEpoch}|${store.revision()}|${samplingEnabled ? 1 : 0}|${st.degraded ? 1 : 0}|${st.error ?? ''}`;
    if (baseKey !== cachedAlphaBaseKey) {
      cachedAlphaControlViews.clear();
      cachedAlphaBaseKey = baseKey;
    }
    const minAge = typeof query?.minAgeDays === 'number' && Number.isFinite(query.minAgeDays) ? query.minAgeDays : null;
    const maxAge = typeof query?.maxAgeDays === 'number' && Number.isFinite(query.maxAgeDays) ? query.maxAgeDays : null;
    const verdict = query?.verdict ?? null;
    const queryKey = `${minAge ?? ''}|${maxAge ?? ''}|${verdict ?? ''}`;
    const hit = cachedAlphaControlViews.get(queryKey);
    if (hit && at >= hit.builtAt && at <= hit.validUntil) {
      return hit.value;
    }
    const raw = alphaScanner.stateView(query);
    const view = markImmutableView<AlphaControlStateView>(raw);
    let validUntil = at + 60_000;
    for (const s of raw.sources) {
      if (s.cooldownUntil !== null && s.cooldownUntil > at && s.cooldownUntil - 1 < validUntil) {
        validUntil = s.cooldownUntil - 1;
      }
    }
    if (cachedAlphaControlViews.size >= 16) {
      const oldest = cachedAlphaControlViews.keys().next().value;
      if (oldest !== undefined) cachedAlphaControlViews.delete(oldest);
    }
    cachedAlphaControlViews.set(queryKey, { builtAt: at, validUntil, value: view });
    return view;
  }

  function getOrInitRuntime(tokenId: string, symbol: string): TokenRuntimeState {
    let rt = runtimeByTokenId.get(tokenId);
    if (!rt) {
      const history = store.listRegimeHistory(tokenId, 1);
      const latest = history[0];
      // 重启后在首次雷达、详情或采样之前恢复两个粒度的同合约水位，避免向空桶补入更早的费率。
      const at = now();
      const fundingWatermarks = new Map<string, number>();
      for (const interval of ['1h', '4h'] as const) {
        const recent = store.queryPerpBars(tokenId, interval, at - 5 * 3_600_000, at);
        rememberStoredFunding(fundingWatermarks, symbol, recent, at);
      }
      rt = {
        fundingWatermarks,
        debounce: {
          confirmed: latest?.toRegime ?? 'insufficient_data',
          confirmedSince: latest?.switchedAt ?? null,
          pendingCandidate: null,
          pendingCount: 0,
        },
        evaluation: {
          candidate: latest?.toRegime ?? 'insufficient_data',
          urgentDistribution: false,
          evidences: latest?.evidences ?? [],
          primaryEvidence: latest?.evidences[0]?.summary ?? '样本积累中，等待首轮四维数据采样。',
        },
        lastVenueErrors: {},
        lastHolderAt: 0,
        lastValuationAt: 0,
        valuationSlug: null,
        valuationError: null,
        lastPerp4hSyncAt: 0,
        notListedUntil: new Map(),
      };
      runtimeByTokenId.set(tokenId, rt);
    }
    return rt;
  }

  function buildTagLookup(tokenId: string): Map<string, AddressTagRecord> {
    const tags = store.listAddressTags(tokenId);
    const map = new Map<string, AddressTagRecord>();
    // 优先级：当前币种 manual > 全局 manual > builtin
    const rank = (t: AddressTagRecord) => (t.source === 'builtin' ? 1 : t.tokenId ? 3 : 2);
    for (const tag of tags) {
      const key = `${tag.chainId}:${normalizeEvmAddress(tag.address)}`;
      const existing = map.get(key);
      if (!existing || rank(tag) >= rank(existing)) {
        map.set(key, tag);
      }
    }
    return map;
  }

  function liveQuotesForSymbol(
    symbol: string,
    at: number,
    tokenId: string | undefined,
    live: readonly PerpetualQuote[] = options.perpetualQuotes?.() ?? [],
    expiries?: Map<string, number>,
  ): LiveVenueFundingQuote[] {
    const cleanSym = normalizeSymbol(symbol);
    const byVenue = new Map<string, LiveVenueFundingQuote>();
    const rows = (bulkRowsByBase.get(cleanSym) ?? []).filter(row => isFreshPerpTime(row.updatedAt, at));

    for (const q of live) {
      if (q.comparable === false || q.delisting === true || normalizeSymbol(q.base || '') !== cleanSym
        || !isFreshPerpTime(q.receivedAt, at)) continue;
      // 目录和历史按合约取数，避免为同所 USDC 合约附上 USDT 的持仓和费率。
      const rest = rows.find(r => r.exchange === q.exchange);
      if (rest && rest.symbol !== q.symbol && q.exchange !== 'hyperliquid') continue;
      const funding = normalizeFunding(q.fundingRate, q.fundingIntervalHours, 'monitor', q.fundingAt, at, q.nextFundingAt, q.nextFundingAtUpdatedAt, q.fundingVenueAt);
      const existing = byVenue.get(q.exchange);
      if (existing && (existing.fundingRate8h !== null || funding.fundingRate8h === null)) continue;
      // 增量推送中价格和费率分别更新。新费率不会延长旧标记价或盘口的寿命。
      const sourceAt = q.sourceTime ?? q.receivedAt;
      const markAt = q.markAt ?? sourceAt, lastAt = q.lastAt ?? sourceAt;
      const bidAt = q.bidAt ?? q.bidAskAt ?? sourceAt, askAt = q.askAt ?? q.bidAskAt ?? sourceAt;
      const mark = isFreshPerpTime(markAt, at) ? q.mark : null;
      const bid = isFreshPerpTime(bidAt, at) ? q.bid : null;
      const ask = isFreshPerpTime(askAt, at) ? q.ask : null;
      const last = isFreshPerpTime(lastAt, at) ? q.last : null;
      const mid = bid !== null && ask !== null ? (bid + ask) / 2 : null;
      const price = mark ?? mid ?? last;
      const priceAt = mark !== null ? markAt : mid !== null ? Math.min(bidAt, askAt) : last !== null ? lastAt : q.receivedAt;
      expiries?.set(q.exchange, fundingRateExpiresAt(q.fundingAt, q.fundingIntervalHours, q.nextFundingAt, q.nextFundingAtUpdatedAt, q.fundingVenueAt));
      byVenue.set(q.exchange, {
        exchange: q.exchange,
        symbol: q.symbol,
        price,
        bid,
        ask,
        mark,
        ...funding,
        oiCoin: null,
        oiUsd: null,
        volume24hUsd: null,
        updatedAt: priceAt,
      });
    }

    for (const row of rows) {
      const existing = byVenue.get(row.exchange);
      // REST 原值、周期、折算结果和观察时刻必须整组使用；来源不完整时不反推原值或周期。
      const fundingAt = row.fundingAt === undefined ? row.updatedAt : row.fundingAt;
      const expiresAt = fundingRateExpiresAt(fundingAt, row.fundingIntervalHours ?? null, row.nextFundingAt);
      const fresh = isFreshPerpTime(fundingAt, at) && at < expiresAt;
      const fundingRate8h = fresh ? row.fundingRate8h : null;
      const quote: LiveVenueFundingQuote = existing ?? {
        exchange: row.exchange,
        symbol: row.symbol,
        price: row.price,
        bid: null,
        ask: null,
        mark: row.price,
        fundingRateRaw: null,
        fundingIntervalHours: null,
        fundingRate8h: null,
        fundingAnnualizedPct: null,
        fundingSource: null,
        fundingAt: null,
        oiCoin: null,
        oiUsd: null,
        volume24hUsd: null,
        updatedAt: row.updatedAt,
      };
      // 比较费率自身的来源时间。同刻沿用 monitor，价格或 OI 的新到达不能让较旧费率胜出。
      const newer = fundingRate8h !== null && fundingAt !== null && fundingAt > (quote.fundingAt ?? 0);
      if (newer || (quote.fundingRate8h === null && (fundingRate8h !== null || !existing || row.fundingRateRaw != null))) {
        expiries?.set(row.exchange, expiresAt);
        quote.fundingRateRaw = fresh ? row.fundingRateRaw ?? null : null;
        quote.fundingIntervalHours = row.fundingIntervalHours ?? null;
        quote.fundingSource = row.fundingSource ?? null;
        quote.fundingAt = fresh && (quote.fundingRateRaw !== null || fundingRate8h !== null) ? fundingAt : null;
        quote.fundingRate8h = fundingRate8h;
        quote.fundingAnnualizedPct = annualizedFundingPct(fundingRate8h);
      }
      if (quote.price === null && row.price !== null) {
        quote.price = row.price;
        quote.updatedAt = row.updatedAt;
      }
      quote.oiCoin = row.oiCoin;
      quote.oiUsd = row.oiUsd;
      quote.oiContracts = row.oiContracts;
      quote.contractSize = row.contractSize;
      quote.volume24hUsd = row.volume24hUsd;
      byVenue.set(row.exchange, quote);
    }
    const watermarks = tokenId ? getOrInitRuntime(tokenId, cleanSym).fundingWatermarks : undefined;
    if (watermarks) {
      for (const q of byVenue.values()) {
        if (q.fundingAt !== null && q.fundingAt < (watermarks.get(`${q.exchange}:${q.symbol}`) ?? 0)) {
          q.fundingRate8h = null;
          q.fundingAnnualizedPct = null;
        }
      }
    }
    return [...byVenue.values()].sort((a, b) => (b.oiUsd ?? 0) - (a.oiUsd ?? 0) || a.exchange.localeCompare(b.exchange));
  }

  function buildRadarRows(at: number, binanceOiMap: BinanceOiBatch, phase: 'preview' | 'publish'): RadarRowView[] {
    const bucket = Math.floor(at / 60_000) * 60_000;
    if (phase === 'publish') {
      for (const [symbol, ring] of ringBySymbol) {
        ring.trim(bucket);
        if (!ring.length) ringBySymbol.delete(symbol);
      }
    }
    const watchedBySym = new Map<string, string[]>();
    for (const w of store.listWatchedTokens()) {
      const symbol = normalizeSymbol(w.symbol);
      watchedBySym.set(symbol, [...(watchedBySym.get(symbol) ?? []), w.id]);
    }

    const live = options.perpetualQuotes?.() ?? [];
    const liveValid = live.filter(q => q.comparable !== false && q.delisting !== true && isFreshPerpTime(q.receivedAt, at));

    const byBase = new Map<string, PerpetualQuote[]>();
    for (const q of liveValid) {
      const sym = normalizeSymbol(q.base || '');
      if (!sym) continue;
      const list = byBase.get(sym) ?? [];
      list.push(q);
      byBase.set(sym, list);
    }
    const out: RadarRowView[] = [];
    const expiries = phase === 'publish' ? new Map<string, number>() : undefined;
    for (const symbol of new Set([...byBase.keys(), ...bulkRowsByBase.keys()])) {
      const monitor = byBase.get(symbol) ?? [];
      const tokenIds = watchedBySym.get(symbol) ?? [];
      const tokenId = tokenIds.at(-1);
      expiries?.clear();
      const quotes = liveQuotesForSymbol(symbol, at, tokenId, monitor, expiries);
      if (!quotes.length) continue;
      const assetClass = monitor.find(q => q.assetClass && q.assetClass !== 'crypto')?.assetClass?.toLowerCase()
        ?? (symbol.startsWith('EQUITY:') ? 'equity' : 'crypto');
      const validPrices = quotes.map(q => q.price).filter((p): p is number => p !== null && Number.isFinite(p) && p > 0);
      const price = median(validPrices);
      const rates = quotes.map(q => q.fundingRate8h).filter((r): r is number => r !== null);
      const rest = (bulkRowsByBase.get(symbol) ?? []).filter(r => isFreshPerpTime(r.updatedAt, at));
      const changes = rest.map(r => r.change24hPct).filter((r): r is number => r !== null);
      const oiByVenue: Record<string, number> = {};
      let oiPrimaryVenue: string | null = null, primaryUsd = -1;
      let oiUsd: number | null = null, volume24hUsd: number | null = null;
      let pairedOiUsd = 0, pairedVolumeUsd = 0;
      let oiSourceAt = at;
      for (const q of quotes) {
        const volume = q.volume24hUsd;
        if (volume !== null && volume >= 0) volume24hUsd = (volume24hUsd ?? 0) + volume;
        const binanceOi = q.exchange === 'binance' ? binanceOiMap.get(symbol) : undefined;
        let coins = q.oiCoin;
        if (typeof binanceOi === 'number') {
          coins = binanceOi;
        } else if (binanceOi && binanceOi.symbol === q.symbol && isFreshPerpTime(binanceOi.observedAt, at)) {
          coins = binanceOi.oiCoin;
          oiSourceAt = binanceOi.observedAt;
        }
        if (coins === null || coins < 0 || !Number.isFinite(coins)) continue;
        oiByVenue[q.exchange] = coins;
        const usd = q.oiUsd ?? (q.price !== null && q.price > 0 ? coins * q.price : null);
        if (usd === null || usd < 0 || !Number.isFinite(usd)) continue;
        oiUsd = (oiUsd ?? 0) + usd;
        if (usd > primaryUsd) {
          primaryUsd = usd;
          oiPrimaryVenue = q.exchange;
        }
        // 比率两侧仅使用 OI 与成交额均已知的交易所；单列合计仍各自展示全部可用值。
        if (volume !== null && volume >= 0) {
          pairedOiUsd += usd;
          pairedVolumeUsd += volume;
        }
      }
      if (phase === 'publish') {
        // 单币刷新也会发布全市场雷达。非目标观察币虽不拉历史，已发布的各合约费率同样不能倒退。
        for (const id of tokenIds) {
          const watermarks = getOrInitRuntime(id, symbol).fundingWatermarks;
          for (const q of quotes) {
            if (q.fundingRate8h === null || !isFreshPerpTime(q.fundingAt, at)) continue;
            const key = `${q.exchange}:${q.symbol}`;
            watermarks.set(key, Math.max(q.fundingAt, watermarks.get(key) ?? 0));
          }
        }
        let ring = ringBySymbol.get(symbol);
        if (!ring) ringBySymbol.set(symbol, ring = new RadarHistory());
        ring.publish(bucket, price, oiByVenue);
      }
      const ring = ringBySymbol.get(symbol);
      const p5 = ring?.near(at - 5 * 60_000, 3 * 60_000);
      const p15 = ring?.near(at - 15 * 60_000, 5 * 60_000);
      const p1h = ring?.near(at - 3_600_000, 15 * 60_000);
      const p4h = ring?.near(at - 4 * 3_600_000, 30 * 60_000);

      const pctChg = (prev: number | null | undefined) =>
        price !== null && prev !== null && prev !== undefined && prev > 0 ? ((price - prev) / prev) * 100 : null;

      const oi15m = p15 ? compareSameVenueOi(p15.oiByVenue, oiByVenue).changePct : null;
      const oi1h = p1h ? compareSameVenueOi(p1h.oiByVenue, oiByVenue).changePct : null;
      const oi4h = p4h ? compareSameVenueOi(p4h.oiByVenue, oiByVenue).changePct : null;

      const change5mPct = pctChg(p5?.price);
      const change15mPct = pctChg(p15?.price);
      const change1hPct = pctChg(p1h?.price);
      const change4hPct = pctChg(p4h?.price);
      const change24hPct = median(changes);

      const changesForTags = { oiChange15mPct: oi15m, oiChange1hPct: oi1h, change15mPct, change1hPct };
      const row: RadarRowView = {
        symbol,
        assetClass,
        price,
        change5mPct,
        ...changesForTags,
        change4hPct,
        change24hPct,
        ...radarFunding(rates, changesForTags),
        oiCoin: oiPrimaryVenue ? oiByVenue[oiPrimaryVenue] : null,
        oiUsd,
        oiPrimaryVenue,
        oiChange4hPct: oi4h,
        volume24hUsd,
        oiToVolume24h: pairedVolumeUsd > 0 ? pairedOiUsd / pairedVolumeUsd : null,
        venues: quotes.map(q => q.exchange).sort(),
        watchedTokenId: tokenId ?? null,
        // 雷达缓存为整行，参与合计的 REST OI/成交额、价格和费率任一过期即撤下。
        updatedAt: Math.min(at, oiSourceAt, ...rest.map(r => r.updatedAt), ...quotes.map(q => q.updatedAt),
          ...quotes.map(q => q.fundingRate8h !== null ? q.fundingAt ?? at : at)),
      };
      if (expiries && quotes.some(q => q.fundingRate8h !== null && (expiries.get(q.exchange) ?? Infinity) <= row.updatedAt + 300_000)) {
        radarSettlements.set(row, quotes.flatMap(q => q.fundingRate8h === null ? [] : [
          { rate: q.fundingRate8h, expiresAt: expiries.get(q.exchange) ?? Infinity },
        ]));
      }
      out.push(row);
    }

    out.sort(compareRadarRows);
    if (phase === 'publish') perpSourceMode = liveValid.length > 0 ? 'monitor_perpetual' : 'public_rest_fallback';
    return out;
  }

  function dexAt(token: WatchedTokenRecord, at: number): DexSampleRecord | null {
    if (token.chains.length === 0) return null;
    const sample = store.getLatestDexSample(token.id, at, at - DEX_FRESH_MS - DEX_BUCKET_MS);
    return sample && sample.sampledAt <= at && at - sample.sampledAt <= DEX_FRESH_MS ? sample : null;
  }

  // DEX 回退仅在读取时计算，避免旧池 FDV 随 15 分钟估值缓存继续参与研判。
  function valuationAt(
    token: WatchedTokenRecord, at: number, dex: DexSampleRecord | null, quotes: readonly LiveVenueFundingQuote[],
  ): ValuationSampleRecord | null {
    const cached = store.getLatestValuationSample(token.id, at - VALUATION_FRESH_MS - VALUATION_REFRESH_MS);
    const val = cached && cached.sampledAt <= at && at - cached.sampledAt <= VALUATION_FRESH_MS ? cached : null;
    if (val && val.fdvUsd !== null && val.fdvUsd > 0) return val;
    const priced = quotes.filter(q => q.price !== null && q.price > 0);
    const livePrice = median(priced.map(q => q.price!));
    const supplyFdv = token.totalSupply !== null && livePrice !== null ? token.totalSupply * livePrice : null;
    const pool = supplyFdv === null ? dex?.pools.find(p => p.fdvUsd !== null && p.fdvUsd > 0) : undefined;
    const fdvUsd = supplyFdv ?? pool?.fdvUsd ?? null;
    if (fdvUsd === null || !Number.isFinite(fdvUsd) || fdvUsd <= 0) return val;
    const tvlUsd = val?.tvlUsd ?? null;
    const fdvPool = pool && dex ? {
      chainId: pool.chainId, tokenAddress: pool.tokenAddress, pairAddress: pool.pairAddress, sampledAt: dex.sampledAt,
    } : undefined;
    const source = fdvPool
      ? `DexScreener ${TOKEN_REGIME_CHAIN_META[fdvPool.chainId].short} 池 ${shortHex(fdvPool.pairAddress)}`
      : '总供应量 × 实时价';
    const fdvAt = fdvPool?.sampledAt ?? Math.min(...priced.map(q => q.updatedAt));
    return {
      tokenId: token.id,
      bucketAt: val?.bucketAt ?? (fdvPool ? dex!.bucketAt : fdvAt),
      sampledAt: val ? Math.min(val.sampledAt, fdvAt) : fdvAt,
      tvlUsd,
      fdvUsd,
      mcapUsd: val?.mcapUsd ?? null,
      tvlFdvRatio: tvlUsd !== null ? tvlUsd / fdvUsd : null,
      source: `${val ? val.source + ' · ' : ''}FDV 来自 ${source}`,
      fdvPool,
    };
  }

  function aggregateBarsByBucket(bars: readonly PerpBarSample[]): Array<{
    bucketTs: number;
    price: number | null;
    oiByVenue: Record<string, number>;
    fundingByVenue: Record<string, number>;
  }> {
    const byTs = new Map<number, { prices: number[]; oiByVenue: Record<string, number>; fundingByVenue: Record<string, number> }>();
    for (const b of bars) {
      let g = byTs.get(b.bucketTs);
      if (!g) {
        g = { prices: [], oiByVenue: {}, fundingByVenue: {} };
        byTs.set(b.bucketTs, g);
      }
      if (b.closePrice !== null && Number.isFinite(b.closePrice) && b.closePrice > 0) g.prices.push(b.closePrice);
      if (b.oiCoin !== null && Number.isFinite(b.oiCoin) && b.oiCoin >= 0) g.oiByVenue[b.exchange] = b.oiCoin;
      if (b.fundingRate8h !== null && Number.isFinite(b.fundingRate8h)) g.fundingByVenue[b.exchange] = b.fundingRate8h;
    }
    return [...byTs.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([bucketTs, g]) => ({
        bucketTs,
        price: median(g.prices),
        oiByVenue: g.oiByVenue,
        fundingByVenue: g.fundingByVenue,
      }));
  }

  function evaluateAndSyncToken(token: WatchedTokenRecord, at: number, emitAlerts: boolean): WatchedTokenSummaryView {
    const rt = getOrInitRuntime(token.id, token.symbol);
    const liveQuotes = store.samplingEnabled() && token.enabled ? liveQuotesForSymbol(token.symbol, at, token.id) : [];
    const livePrices = liveQuotes.map(q => q.price).filter((p): p is number => p !== null && p > 0);
    const activeHour = Math.floor(at / 3_600_000) * 3_600_000;
    const active4h = Math.floor(at / 14_400_000) * 14_400_000;
    const bars1h = store.queryPerpBars(token.id, '1h', at - 30 * 86_400_000, at);
    const buckets1h = aggregateBarsByBucket(bars1h);
    const bars4h = store.queryPerpBars(token.id, '4h', at - 30 * 86_400_000, at);
    const buckets4h = aggregateBarsByBucket(bars4h);
    const latestBucket = buckets1h.at(-1);
    const currentBucket = latestBucket && latestBucket.bucketTs >= activeHour ? latestBucket : null;
    const price = median(livePrices) ?? currentBucket?.price ?? null;

    // 14d 区间位置（合并 4h 长窗与 1h 近窗，按时间戳去重并扣除跨多日断采黑洞）与短均线
    const window14dStart = at - 14 * 86_400_000;
    const priceByTs14d = new Map<number, number>();
    for (const b of buckets4h) {
      if (b.bucketTs >= window14dStart && b.price !== null) priceByTs14d.set(b.bucketTs, b.price);
    }
    for (const b of buckets1h) {
      if (b.bucketTs >= window14dStart && b.price !== null) priceByTs14d.set(b.bucketTs, b.price);
    }
    if (price !== null) priceByTs14d.set(at, price);

    let pricePercentile14d: number | null = null;
    let drawdownFromHighPct: number | null = null;
    let gainFromLowPct: number | null = null;
    let priceSpanDays: number | null = null;
    if (priceByTs14d.size >= 4 && price !== null) {
      const sortedTs = [...priceByTs14d.keys()].sort((a, b) => a - b);
      let low = Infinity;
      let high = -Infinity;
      for (const p of priceByTs14d.values()) {
        if (p < low) low = p;
        if (p > high) high = p;
      }
      const minTs = sortedTs[0]!;
      const maxTs = sortedTs[sortedTs.length - 1]!;
      const BLACKOUT_GAP_MS = 3 * 86_400_000;
      let coveredSpanMs = maxTs - minTs;
      for (let i = 1; i < sortedTs.length; i++) {
        const gap = sortedTs[i]! - sortedTs[i - 1]!;
        if (gap > BLACKOUT_GAP_MS) coveredSpanMs -= gap;
      }
      pricePercentile14d = high > low ? ((price - low) / (high - low)) * 100 : 50;
      drawdownFromHighPct = high > 0 ? Math.max(0, ((high - price) / high) * 100) : 0;
      gainFromLowPct = low > 0 ? ((price - low) / low) * 100 : 0;
      priceSpanDays = Math.min(14, Math.max(0, coveredSpanMs / 86_400_000));
    }

    const b1h = findPriorBucket(buckets1h, at - 3_600_000, 90 * 60_000, activeHour);
    const b4h = findPriorBucket(buckets1h, at - 4 * 3_600_000, 2 * 3_600_000, activeHour)
      ?? findPriorBucket(buckets4h, at - 4 * 3_600_000, 3 * 3_600_000, active4h);
    const b24h = findPriorBucket(buckets1h, at - 24 * 3_600_000, 4 * 3_600_000, activeHour)
      ?? findPriorBucket(buckets4h, at - 24 * 3_600_000, 6 * 3_600_000, active4h);
    const b7d = findPriorBucket(buckets1h, at - 7 * 86_400_000, 12 * 3_600_000, activeHour)
      ?? findPriorBucket(buckets4h, at - 7 * 86_400_000, 12 * 3_600_000, active4h);

    const pctDiff = (prev: number | null | undefined) =>
      price !== null && prev !== null && prev !== undefined && prev > 0 ? ((price - prev) / prev) * 100 : null;

    const change1hPct = pctDiff(b1h?.price);
    const change24hPct = pctDiff(b24h?.price);
    const change7dPct = pctDiff(b7d?.price);

    const last24Prices = buckets1h.slice(-24).map(b => b.price).filter((p): p is number => p !== null);
    const shortMa = last24Prices.length >= 4 ? last24Prices.reduce((s, v) => s + v, 0) / last24Prices.length : null;
    const aboveShortMa = shortMa !== null && price !== null ? price >= shortMa : null;

    // 同集合按币 OI 比较（实时 oiByVenue 与历史桶比对，缺失腿绝不计入）
    const oiNowByVenue: Record<string, number> = { ...(currentBucket?.oiByVenue ?? {}) };
    for (const q of liveQuotes) {
      if (q.oiCoin !== null && q.oiCoin >= 0) oiNowByVenue[q.exchange] = q.oiCoin;
    }
    const cmp1h = compareSameVenueOi(b1h?.oiByVenue ?? {}, oiNowByVenue);
    const cmp4h = compareSameVenueOi(b4h?.oiByVenue ?? {}, oiNowByVenue);
    const cmp24h = compareSameVenueOi(b24h?.oiByVenue ?? {}, oiNowByVenue);
    const oiSharedVenues = cmp24h.sharedVenues.length > 0
      ? cmp24h.sharedVenues
      : cmp4h.sharedVenues.length > 0
        ? cmp4h.sharedVenues
        : cmp1h.sharedVenues.length > 0
          ? cmp1h.sharedVenues
          : Object.keys(oiNowByVenue).sort();
    const oiCoinTotal = oiSharedVenues.length > 0
      ? oiSharedVenues.reduce((sum, v) => sum + (oiNowByVenue[v] ?? 0), 0)
      : null;

    // 跨小时仍可能收到 5 分钟以内的旧费率。仅用活动小时内且不早于同合约已见值的快照比较。
    // 水位从持久化的 1h/4h 桶恢复；读接口使用副本，不推进运行态。
    const watermarks = emitAlerts ? rt.fundingWatermarks : new Map(rt.fundingWatermarks);
    rememberStoredFunding(watermarks, token.symbol, bars1h, at);
    rememberStoredFunding(watermarks, token.symbol, bars4h, at);
    const fundingQuotes = liveQuotes.filter(q => {
      const key = `${q.exchange}:${q.symbol}`;
      if (q.fundingRate8h === null || q.fundingAt === null || q.fundingAt < activeHour
        || q.fundingAt >= activeHour + 3_600_000 || q.fundingAt < (watermarks.get(key) ?? 0)) return false;
      watermarks.set(key, q.fundingAt);
      return true;
    });
    const liveFundings = fundingQuotes.map(q => q.fundingRate8h!);
    const liveAnns = fundingQuotes.map(q => q.fundingAnnualizedPct!);
    const fundingRate8h = median(liveFundings);
    const fundingAnnualizedPct = annualizedFundingPct(fundingRate8h);
    const fundingSpreadAnnPct = liveAnns.length >= 2 ? Math.max(...liveAnns) - Math.min(...liveAnns) : null;

    // 前 4h 资金费率均值（供费率坍塌判断）
    const prev4hByVenue = new Map<string, number[]>();
    for (const b of bars1h) {
      if (b.bucketTs < activeHour - 4 * 3_600_000 || b.bucketTs >= activeHour
        || b.fundingRate8h === null || !Number.isFinite(b.fundingRate8h)) continue;
      if (b.fundingAt != null && (b.fundingAt < b.bucketTs || b.fundingAt >= b.bucketTs + 3_600_000)) continue;
      const arr = prev4hByVenue.get(b.exchange) ?? [];
      arr.push(b.fundingRate8h);
      prev4hByVenue.set(b.exchange, arr);
    }
    // 阶段和告警均按同一合约比较，不能让新增的低费率场所拉低“当前”而虚构坍塌。
    const venueFunding = fundingQuotes.map(q => {
      const hist = q.symbol === historyContract(q.exchange, token.symbol) ? prev4hByVenue.get(q.exchange) : null;
      const avg = hist?.length ? hist.reduce((s, v) => s + v, 0) / hist.length : null;
      return { exchange: q.exchange, current8h: q.fundingRate8h, prev4hAvg8h: avg };
    });
    const comparable = venueFunding.filter(f => f.current8h !== null && f.prev4hAvg8h !== null);
    const fundingPrev4hAvg8h = median(comparable.map(f => f.prev4hAvg8h!));
    const comparableFunding8h = median(comparable.map(f => f.current8h!));

    const holderSnaps = store.getLatestHolderSnapshots(token.id);
    const top10HolderPct = holderSnaps.find(h => h.top10Pct !== null && at >= h.capturedAt
      && at - h.capturedAt <= 2 * HOLDER_REFRESH_MS)?.top10Pct ?? null;

    // DEX 最新与 24h 深度变化
    const latestDex = dexAt(token, at);
    const earliestDex = latestDex ? dexAt(token, latestDex.sampledAt - 86_400_000) : null;
    const dexLiqChg24h =
      latestDex && earliestDex && earliestDex.liquidityUsd > 0
        ? ((latestDex.liquidityUsd - earliestDex.liquidityUsd) / earliestDex.liquidityUsd) * 100
        : null;

    // 估值与真假解锁日历
    const latestVal = valuationAt(token, at, latestDex, liveQuotes);
    const unlocks = store.listUnlockEvents(token.id);
    let realUnlock7dTokens = 0;
    let realUnlock7dPct: number | null = null;
    let nominalUnlock7dTokens = 0;
    const realRecipients = new Set<string>();
    for (const u of unlocks) {
      if (u.unlockAt < at || u.unlockAt > at + 7 * 86_400_000) continue;
      if (u.pressureClass === 'external_real') {
        realUnlock7dTokens += u.amountTokens;
        if (u.pctCirculating !== null) realUnlock7dPct = (realUnlock7dPct ?? 0) + u.pctCirculating;
        if (u.recipientAddress) realRecipients.add(normalizeEvmAddress(u.recipientAddress));
      } else {
        nominalUnlock7dTokens += u.amountTokens;
      }
    }
    const { coverage: flowCoverage, window } = tracker.read(token, at, [...realRecipients], emitAlerts);
    const day = flowCoverage.complete24h ? window : null;
    const hour = flowCoverage.complete1h ? window : null;
    const cexNetInflow24hUsd = day ? day.inflow24h - day.outflow24h : null;
    const cexNetInflow1hUsd = hour ? hour.inflow1h - hour.outflow1h : null;
    const evalRes = evaluateTokenRegime({
      symbol: token.symbol,
      now: at,
      price,
      pricePercentile14d,
      priceSpanDays,
      drawdownFromHighPct,
      gainFromLowPct,
      change1hPct,
      change24hPct,
      change7dPct,
      aboveShortMa,
      historyBarsCount: Math.max(buckets1h.length, buckets4h.length),
      oiSharedVenues,
      oiChange1hPct: cmp1h.changePct,
      oiChange4hPct: cmp4h.changePct,
      oiChange24hPct: cmp24h.changePct,
      fundingRate8h,
      fundingPrev4hAvg8h,
      comparableFunding8h,
      fundingSpreadAnnPct,
      fundingVenueCount: liveAnns.length,
      hasOnchainBinding: token.chains.length > 0,
      flowCoverage,
      cexInflow24hUsd: day?.inflow24h ?? null,
      cexNetInflow24hUsd,
      cexInflow1hUsd: hour?.inflow1h ?? null,
      mmOrTreasuryInflow24hUsd: day?.mmOrTreasury24h ?? null,
      internalCexRebalanceCount24h: day?.internalCount24h ?? null,
      top10HolderPct,
      dexSellShareH1: latestDex?.sellShareH1 ?? null,
      dexLiquidityChange24hPct: dexLiqChg24h,
      tvlFdvRatio: latestVal?.tvlFdvRatio ?? null,
      realUnlock7dTokens,
      realUnlock7dPct,
      nominalUnlock7dTokens,
      realUnlockRecipientOutflowUsd: day?.recipient24h ?? null,
    });

    // 仅在后台采样/显式刷新轮（emitAlerts=true）推进防抖与落盘阶段迁移历史，避免读接口提前击穿防抖或吞掉飞书切换告警。
    if (emitAlerts) {
      const prevSince = rt.debounce.confirmedSince;
      const debounced = applyRegimeDebounce(rt.debounce, evalRes, at, debounceRounds);
      rt.evaluation = evalRes;
      let localSwitch: TokenRegimeAlertEvalInput['regimeSwitch'] = null;

      if (debounced.switched && debounced.fromRegime && debounced.toRegime) {
        const { config } = store.getAlertConfig();
        const configured = !!(options.alertRobotName && options.alertNotify);
        const watched = config.enabled && config.regimeSwitchEnabled && config.watchRegimes.includes(debounced.toRegime);
        const prevDurationMs = prevSince !== null ? Math.max(0, at - prevSince) : null;
        const saved = store.appendRegimeHistory({
          tokenId: token.id,
          fromRegime: debounced.fromRegime,
          toRegime: debounced.toRegime,
          switchedAt: at,
          evidences: evalRes.evidences,
        }, watched && configured ? { price, prevDurationMs } : undefined);
        // 历史和待交付标记在同一 INSERT 中成功后，才允许内存阶段前进。
        if (saved) {
          rt.debounce = debounced.next;
          if (watched && !configured) localSwitch = {
            from: saved.fromRegime, to: saved.toRegime, prevDurationMs, evidences: saved.evidences,
          };
        }
      } else rt.debounce = debounced.next;

      alerts.evaluateToken({
        tokenId: token.id,
        symbol: token.symbol,
        now: at,
        price,
        regimeSwitch: localSwitch,
        recentTransfers: hour?.largeTransfers ?? [],
        flowAsOf: flowCoverage.through,
        cexInflow1hNetUsd: cexNetInflow1hUsd,
        oiNowByVenue,
        oi1hAgoByVenue: b1h?.oiByVenue ?? {},
        oi4hAgoByVenue: b4h?.oiByVenue ?? {},
        venueFunding,
      });
    }

    const fdvUsd = latestVal?.fdvUsd ?? null;
    const tvlUsd = latestVal?.tvlUsd ?? null;
    const tvlFdvRatio = latestVal?.tvlFdvRatio ?? null;

    return {
      id: token.id,
      symbol: token.symbol,
      displayName: token.displayName,
      llamaSlug: token.llamaSlug,
      totalSupply: token.totalSupply,
      notes: token.notes,
      enabled: token.enabled,
      chains: token.chains,
      regime: rt.debounce.confirmed,
      candidateRegime: evalRes.candidate,
      pendingCount: rt.debounce.pendingCount,
      regimeSince: rt.debounce.confirmedSince,
      primaryEvidence: evalRes.primaryEvidence,
      evidences: evalRes.evidences,
      price,
      change24hPct,
      fundingRate8h,
      fundingAnnualizedPct,
      oiCoinTotal,
      oiSharedVenues,
      oiChange24hPct: cmp24h.changePct,
      cexNetInflow24hUsd,
      flowCoverage,
      cexNetInflow1hUsd,
      cexInflow1hUsd: hour?.inflow1h ?? null,
      cexOutflow1hUsd: hour?.outflow1h ?? null,
      cexInflow24hUsd: day?.inflow24h ?? null,
      cexOutflow24hUsd: day?.outflow24h ?? null,
      internalRebalanceCount24h: day?.internalCount24h ?? null,
      dexSellShareH1: latestDex?.sellShareH1 ?? null,
      dexBuySellRatioH1: latestDex?.buySellRatioH1 ?? null,
      tvlUsd,
      fdvUsd,
      tvlFdvRatio,
      upcomingRealUnlock7dTokens: realUnlock7dTokens,
      upcomingRealUnlock7dPct: realUnlock7dPct,
      updatedAt: Math.max(0, ...liveQuotes.map(q => q.updatedAt), latestBucket?.bucketTs ?? 0,
        latestDex?.sampledAt ?? 0, latestVal?.sampledAt ?? 0, flowCoverage.through ?? 0),
    };
  }

  function valuationHealth(watched: WatchedTokenRecord[], at: number): SourceHealthItem {
    const targets = watched.filter(t => t.enabled && t.llamaSlug);
    const attempts: number[] = [];
    const errors: string[] = [];
    const cooldownUntil = clients.getCooldownSnapshot().defillama ?? null;
    for (const token of targets) {
      const rt = runtimeByTokenId.get(token.id);
      if (!rt?.lastValuationAt || rt.valuationSlug !== token.llamaSlug) {
        errors.push(`${token.symbol} 尚未采样`);
        continue;
      }
      attempts.push(rt.lastValuationAt);
      if (rt.valuationError) errors.push(`${token.symbol} · ${rt.valuationError}`);
      else if (rt.lastValuationAt > at || at - rt.lastValuationAt > VALUATION_FRESH_MS) errors.push(`${token.symbol} 估值已过期`);
    }
    if (targets.length && cooldownUntil && cooldownUntil > at) errors.push('DefiLlama 冷却中');
    return {
      key: 'defillama', label: 'DefiLlama 估值',
      at: attempts.length ? Math.min(...attempts) : null,
      ok: !errors.length, degraded: errors.length > 0, cooldownUntil,
      detail: !targets.length ? '暂无启用的估值协议' : errors.length ? '部分估值不可用' : '协议估值采样正常',
      error: errors.slice(0, 3).join('，') || null,
    };
  }

  function buildStateView(at: number): TokenRegimeStateView {
    const st = store.status();
    const samplingEnabled = store.samplingEnabled();
    const alertSummary = alerts.summary();
    const cacheKey = `${writeEpoch}|${stateVersion}|${alphaScanner.version()}|${store.revision()}|${samplingEnabled ? 1 : 0}|${st.degraded ? 1 : 0}|${st.error ?? ''}|${perpSourceMode}|${lastPollAt ?? ''}|${alertSummary.enabled ? 1 : 0}|${alertSummary.activeRuleCount}|${alertSummary.recent24hCount}`;
    if (
      cachedStateView
      && cachedStateView.key === cacheKey
      && at >= cachedStateView.builtAt
      && at <= cachedStateView.validUntil
    ) {
      return cachedStateView.value;
    }

    const watched = store.listWatchedTokens();
    let validUntil = Infinity;
    const boundExpiry = (edge: number) => { if (edge >= at && edge < validUntil) validUntil = edge; };
    const currentRadar: RadarRowView[] = [];
    let rerank = false;
    for (const row of radarRows) {
      if (!isFreshPerpTime(row.updatedAt, at)) continue;
      boundExpiry(row.updatedAt + 5 * 60_000);
      const observations = radarSettlements.get(row);
      if (observations) {
        const active = observations.filter(item => at < item.expiresAt);
        for (const item of active) boundExpiry(item.expiresAt - 1);
        if (active.length !== observations.length) {
          currentRadar.push({ ...row, ...radarFunding(active.map(item => item.rate), row) });
          rerank = true;
          continue;
        }
      }
      currentRadar.push(row);
    }
    if (rerank) currentRadar.sort(compareRadarRows);
    const summaries = watched.map(t => evaluateAndSyncToken(t, at, false));
    const highRiskOrSqueezeCount = summaries.filter(
      s => s.regime === 'distribution_warning' || s.regime === 'accumulation_squeeze',
    ).length;

    const bound = summaries.filter(s => s.enabled && s.chains.length);
    const incomplete = bound.filter(s => !s.flowCoverage.complete24h);
    const through = bound.map(s => s.flowCoverage.through);
    const gaps = watched.filter(t => t.enabled).flatMap(t => store.perpOiGaps(t.id, at)
      .map(g => `${t.symbol} · ${g.exchange} ${g.interval} 缺 ${g.missing} 桶`));
    const sources: SourceHealthItem[] = [
      ...sourceHealth.map(s => s.at !== null && at - s.at > 5 * 60_000
        ? { ...s, ok: false, degraded: true, detail: '上次采样已过期' } : s),
      valuationHealth(watched, at),
      {
        key: 'history_oi', label: '历史持仓量 OI', at: lastPollAt, cooldownUntil: null,
        ok: !gaps.length, degraded: gaps.length > 0,
        detail: gaps.length ? `近 30 天 ${gaps.length} 组 OI 覆盖不足` : '近 30 天已存 K 线无 OI 缺口',
        error: gaps.slice(0, 4).join('，') || null,
      },
      {
        key: 'onchain',
        label: '链上转账 RPC',
        ok: !incomplete.length,
        degraded: incomplete.length > 0,
        at: through.length && through.every(t => t !== null) ? Math.min(...through) : null,
        cooldownUntil: null,
        detail: bound.length ? `${bound.length - incomplete.length}/${bound.length} 币完整覆盖 24h` : '暂无启用的链合约',
        error: incomplete.slice(0, 3).map(s => `${s.symbol} · ${s.flowCoverage.detail}`).join('，') || null,
      },
      {
        key: 'sqlite',
        label: '独立 SQLite',
        ok: !st.degraded,
        degraded: st.degraded,
        at,
        cooldownUntil: null,
        detail: st.degraded ? '内存只读降级（写接口 503）' : 'token-regime.sqlite WAL 正常',
        error: st.error,
      },
    ];

    for (const s of sourceHealth) {
      if (s.at !== null && at - s.at <= 5 * 60_000) boundExpiry(s.at + 5 * 60_000);
    }
    if (watched.length > 0) {
      // 有观察币时，实时永续报价、估值过期、DefiLlama 冷却结束或小时桶推进会导致视图变化，均须纳入缓存过期边界。
      const nextHour = (Math.floor(at / 3_600_000) + 1) * 3_600_000 - 1;
      boundExpiry(nextHour);
      const defillamaCooldown = clients.getCooldownSnapshot().defillama ?? null;
      if (defillamaCooldown && defillamaCooldown > at) boundExpiry(defillamaCooldown - 1);
      for (const summary of summaries) {
        const through = summary.flowCoverage.through;
        if (through === null) continue;
        if (through > at + ONCHAIN_HEAD_FUTURE_SKEW_MS) {
          boundExpiry(through - ONCHAIN_HEAD_FUTURE_SKEW_MS - 1);
        } else if (at - through <= HEAD_FRESH_MS) {
          boundExpiry(through + HEAD_FRESH_MS);
        }
      }
      for (const token of watched) {
        for (const ch of token.chains) {
          const cursor = store.getOnchainCursor(ch.chainId, ch.tokenAddress);
          if (cursor?.coveredTo && cursor.coveredTo > at + ONCHAIN_HEAD_FUTURE_SKEW_MS) {
            boundExpiry(cursor.coveredTo - ONCHAIN_HEAD_FUTURE_SKEW_MS - 1);
          }
        }
        if (!token.enabled || !token.llamaSlug) continue;
        const rt = runtimeByTokenId.get(token.id);
        if (!rt?.lastValuationAt || rt.valuationSlug !== token.llamaSlug || rt.valuationError) continue;
        if (rt.lastValuationAt > at) boundExpiry(rt.lastValuationAt - 1);
        else if (at - rt.lastValuationAt <= VALUATION_FRESH_MS) boundExpiry(rt.lastValuationAt + VALUATION_FRESH_MS);
      }
      if (samplingEnabled && options.perpetualQuotes) boundExpiry(at + 1_000);
    }

    const alphaView = buildAlphaControlView(undefined, at);
    if (alphaView.counts.total > 0) boundExpiry(at + 60_000);

    const view = markImmutableView<TokenRegimeStateView>({
      generatedAt: at,
      lastPollAt,
      samplingEnabled,
      storageAvailable: !st.degraded,
      storageError: st.error,
      perpSourceMode,
      sources,
      kpis: {
        radarCandidateCount: currentRadar.filter(r => r.tags.length > 0).length,
        watchedCount: summaries.length,
        watchedLimit: 20,
        highRiskOrSqueezeCount,
        alerts24hCount: alertSummary.recent24hCount,
        alphaCandidate45_90Count: alphaView.counts.candidateInDefaultWindow,
      },
      radar: currentRadar.slice(0, 120),
      watchlist: summaries,
      alerts: alertSummary,
    });
    cachedStateView = { key: cacheKey, builtAt: at, validUntil, value: view };
    return view;
  }

  function syncVenueCooldowns() {
    const snapshot = clients.getCooldownSnapshot();
    // 限流源可能是批量请求或没有缺口的常规小页，不能依赖本轮回补计划是否包含该所。
    for (const exchange of ['binance', 'okx', 'bybit']) {
      const until = snapshot[`venue:${exchange}`] ?? 0;
      if (until > (recordedCooldowns[exchange] ?? 0) && store.extendOiVenueCooldown(exchange, until)) {
        recordedCooldowns[exchange] = until;
      }
    }
    return snapshot;
  }

  async function syncPerpHistory(
    token: WatchedTokenRecord, rt: TokenRuntimeState, interval: '1h' | '4h',
    regular: boolean, signal: AbortSignal, interrupted: () => boolean,
  ): Promise<VenuePerpHistoryResult[]> {
    const at = now();
    const step = interval === '1h' ? 3_600_000 : 4 * 3_600_000;
    const active = Math.floor(at / step) * step;
    const increment = interval === '1h' ? 24 : 12;
    const before = store.perpOiGaps(token.id, at).filter(g => g.interval === interval);
    const plan = new Map<string, VenueHistoryRequest>();
    const cooldowns = clients.getCooldownSnapshot();
    for (const exchange of ['binance', 'okx', 'bybit']) {
      const until = rt.notListedUntil.get(`${exchange}:${interval}`);
      const unlisted = (until ?? 0) > at;
      if (unlisted && !bulkRowsByBase.get(token.symbol)?.some(row => row.exchange === exchange)) continue;
      const cold = store.getMaxPerpBucketTs(token.id, exchange, interval) === null;
      const gap = before.find(g => g.exchange === exchange);
      const request: VenueHistoryRequest = { limit: cold && until === undefined ? 100 : increment };
      // 以库中实际缺失的 OI 调度。仅活动桶尚无 OI 时等下次常规刷新，不扩大请求。
      if (gap && gap.oldest < active && !unlisted && gap.retryAt <= at && (cooldowns[`venue:${exchange}`] ?? 0) <= at) {
        // 同一页长期缺失时仍给后续缺口预留机会，扫到末尾回到最早缺口。
        const through = Math.min(active, gap.nextStart + 99 * step);
        request.gaps = store.queryPerpBars(token.id, interval, gap.nextStart, through)
          .filter(b => b.exchange === exchange && b.oiCoin === null);
        request.oiOnly = !regular;
      }
      if (regular || request.gaps?.length) plan.set(exchange, request);
    }
    if (!plan.size) return [];
    const limit = Math.max(...[...plan.values()].map(r => r.gaps?.length ? 100 : r.limit));
    const results = await clients.fetchTokenPerpHistory(token.id, token.symbol, interval, limit, signal, plan);
    const updatedCooldowns = syncVenueCooldowns();
    if (interrupted()) return [];
    const live = liveQuotesForSymbol(token.symbol, now(), token.id);
    let conclusive = false;
    for (const result of results) {
      const request = plan.get(result.exchange);
      if (!request) continue;
      if (interval === '1h') rt.lastVenueErrors[result.exchange] = result.error;
      const key = `${result.exchange}:${interval}`;
      if (result.notListed) rt.notListedUntil.set(key, at + 4 * 3_600_000);
      if (result.ok) rt.notListedUntil.delete(key);
      if (result.ok) conclusive = true;
      const bars = result.bars.filter(b => b.interval === interval && b.exchange === result.exchange && b.tokenId === token.id);
      if (!result.ok || !bars.length) continue;
      if (!request.oiOnly) applyCurrentFunding(bars, live, token.symbol, step, now(), rt.fundingWatermarks);
      store.upsertPerpBars(bars, {
        allowHistoricalBackfill: request.limit === 100, oiOnly: request.oiOnly,
      });
    }
    if (interval === '4h' && regular && conclusive) rt.lastPerp4hSyncAt = at;
    const after = store.perpOiGaps(token.id, now()).filter(g => g.interval === interval);
    for (const [exchange, request] of plan) {
      const prev = before.find(g => g.exchange === exchange);
      const gap = after.find(g => g.exchange === exchange);
      if (!gap) {
        if (prev?.attempts) store.recordOiRetry(token.id, exchange, interval, null);
        continue;
      }
      if (!request.gaps?.length && prev) continue;
      const venueUntil = updatedCooldowns[`venue:${exchange}`] ?? 0;
      const attempts = prev && gap.missing >= prev.missing ? Math.min(9, prev.attempts + 1) : 1;
      const backoff = Math.min(4 * 3_600_000, 60_000 * 2 ** (attempts - 1));
      store.recordOiRetry(token.id, exchange, interval, {
        attempts, retryAt: Math.max(now() + backoff, venueUntil),
        scanAfter: request.gaps?.at(-1)?.bucketTs ?? 0, venueUntil,
      });
    }
    return results;
  }

  async function runPoll(opts: { targetTokenId?: string | null; forceSlow?: boolean } = {}): Promise<boolean> {
    const startEpoch = writeEpoch;
    const at = now();
    const pollSignal = anySignal([stopController.signal, samplingController.signal], 45_000);
    const interrupted = () => pollSignal.aborted || writeEpoch !== startEpoch;
    const health: SourceHealthItem[] = [];
    const incomplete = () => {
      if (writeEpoch === startEpoch && pollSignal.aborted && !stopped) {
        sourceHealth = [...sourceHealth.filter(s => s.key !== 'poll'), {
          key: 'poll', label: '采样进度', ok: false, degraded: true, at: now(), cooldownUntil: null,
          detail: '本轮超时，部分数据未更新', error: '已保留完成的样本，下轮继续采集',
        }];
        stateVersion++;
      }
      return false;
    };
    // 网络持续超时时仍需定期清理已落库样本。
    if (at - lastPruneAt >= PRUNE_INTERVAL_MS) {
      store.pruneAndCheckpoint(at);
      lastPruneAt = at;
    }

    // 1. 全市场批量衍生品 + 雷达更新
    const bulkRes = await clients.fetchBulkPerpMarkets(pollSignal);
    syncVenueCooldowns();
    if (interrupted()) return incomplete();
    const nextBulk = new Map<string, BulkMarketVenueRow[]>();
    for (const r of bulkRes.rows) {
      const arr = nextBulk.get(r.base) ?? [];
      arr.push(r);
      nextBulk.set(r.base, arr);
    }
    bulkRowsByBase = nextBulk;
    marketMetricsRevision++;

    const liveCount = (options.perpetualQuotes?.() ?? []).filter(q =>
      q.comparable !== false && q.delisting !== true && isFreshPerpTime(q.receivedAt, now())).length;
    health.push({
      key: 'monitor_perpetual',
      label: '11 所实时永续',
      ok: liveCount > 0 || bulkRes.rows.length > 0,
      degraded: liveCount === 0,
      at,
      cooldownUntil: null,
      detail: liveCount > 0 ? `复用平台内存快照（${liveCount} 条）` : '公开 REST 兜底模式',
      error: null,
    });

    const bulkOkCount = Object.values(bulkRes.venueStatus).filter(v => v.ok).length;
    const bulkTotal = Math.max(1, Object.keys(bulkRes.venueStatus).length);
    const bulkErrors = Object.entries(bulkRes.venueStatus)
      .filter(([, v]) => !v.ok && v.error)
      .map(([k, v]) => `${k}:${v.error}`);
    health.push({
      key: 'bulk_perp',
      label: '全市场按币 OI 批量',
      ok: bulkOkCount > 0,
      degraded: bulkOkCount < bulkTotal,
      at,
      cooldownUntil: null,
      detail: `${bulkOkCount}/${bulkTotal} 所正常`,
      error: bulkErrors.length > 0 ? bulkErrors.join('；') : null,
    });

    // 先初筛一轮，挑出 Top 20 候选币和观察池币种补查 Binance 单币 OI
    const preliminary = buildRadarRows(now(), new Map(), 'preview');
    const watchedList = store.listWatchedTokens().filter(t => t.enabled);
    const targetTokens = opts.targetTokenId
      ? watchedList.filter(t => t.id === opts.targetTokenId)
      : watchedList;
    const resume = !opts.targetTokenId && resumeTokenId ? targetTokens.findIndex(t => t.id === resumeTokenId) : -1;
    if (resume > 0) targetTokens.push(...targetTokens.splice(0, resume));

    const binanceOiTargets = [
      ...new Set([
        ...targetTokens.map(t => t.symbol),
        ...preliminary.filter(r => r.tags.length > 0).slice(0, 20).map(r => r.symbol),
      ]),
    ].slice(0, 20);
    const bnOiMap = await clients.fetchBinanceOpenInterestBatch(binanceOiTargets, pollSignal).catch(() => new Map<string, number>());
    syncVenueCooldowns();
    if (interrupted()) return incomplete();
    radarRows = buildRadarRows(now(), bnOiMap, 'publish');

    // 2. DexScreener 批量合包（所有观察币链合约一次合并请求）
    const allChainAddrs = targetTokens.flatMap(t => t.chains);
    const dexRequestedAt = now();
    let dexBatchErr: string | null = null;
    if (allChainAddrs.length > 0) {
      const dexBatch = await clients.fetchDexScreenerBatch(allChainAddrs, pollSignal);
      if (interrupted()) return incomplete();
      dexBatchErr = dexBatch.error;
      // 任一分包失败都不能用半批池覆盖完整记录。成功且池为空时写空记录，使先前的快照失效。
      if (dexBatchErr === null && writeEpoch === startEpoch) {
        for (const token of targetTokens) {
          if (token.chains.length > 0) store.upsertDexSample(buildDexSample(token, dexBatch, dexRequestedAt));
        }
      }
    }
    health.push({
      key: 'dexscreener',
      label: 'DexScreener DEX',
      ok: dexBatchErr === null,
      degraded: dexBatchErr !== null,
      at: allChainAddrs.length > 0 ? dexRequestedAt : null,
      cooldownUntil: clients.getCooldownSnapshot().dexscreener ?? null,
      detail: allChainAddrs.length > 0 ? `批量合包 ${allChainAddrs.length} 合约` : '观察池暂无链合约',
      error: dexBatchErr,
    });

    // 3. 观察池各币四维采集（衍生品历史、链上大额转所 & 持仓快照、DefiLlama 估值）
    let completed = 0;

    for (const token of targetTokens) {
      if (interrupted()) break;
      const rt = getOrInitRuntime(token.id, token.symbol);

      // 两种粒度分别调度。4h 未到期时仅对需要修补的交易所读 OI，不能推进正常采样时钟。
      const histRes = await syncPerpHistory(token, rt, '1h', true, pollSignal, interrupted);
      if (interrupted()) break;
      const refresh4h = !rt.lastPerp4hSyncAt || !!opts.forceSlow || at - rt.lastPerp4hSyncAt >= 4 * 3_600_000;
      await syncPerpHistory(token, rt, '4h', refresh4h, pollSignal, interrupted);
      if (interrupted()) break;
      const liveQ = liveQuotesForSymbol(token.symbol, now(), token.id);

      const curPrice = median(liveQ.map(q => q.price).filter((p): p is number => p !== null && p > 0))
        ?? histRes.find(v => v.ok && v.bars.at(-1)?.bucketTs === Math.floor(at / 3_600_000) * 3_600_000)?.bars.at(-1)?.closePrice
        ?? null;

      // b) 链上大额转账扫描 & 持仓快照
      const tagMap = buildTagLookup(token.id);
      for (const ch of token.chains) {
        if (interrupted()) break;
        await tracker.scan(token.id, ch, tagMap, curPrice, pollSignal, interrupted);
        if (interrupted()) break;
        // 持仓快照慢轮询（10 分钟或手动强制）
        if (opts.forceSlow || at - rt.lastHolderAt >= HOLDER_REFRESH_MS) {
          const recentTx = store.queryOnchainTransfers(token.id, at - 7 * 86_400_000, 100);
          const fallbackAddrs = new Set<string>();
          for (const tag of store.listAddressTags(token.id)) {
            if (tag.chainId === ch.chainId) fallbackAddrs.add(tag.address);
          }
          for (const tx of recentTx) {
            if (tx.chainId === ch.chainId) {
              fallbackAddrs.add(tx.fromAddress);
              fallbackAddrs.add(tx.toAddress);
            }
          }
          const hRes = await clients.fetchHolders({
            chainId: ch.chainId,
            tokenAddress: ch.tokenAddress,
            decimals: ch.decimals,
            customBlockscoutUrl: ch.blockscoutBaseUrl,
            fallbackAddresses: [...fallbackAddrs],
            signal: pollSignal,
          });
          if (interrupted()) break;
          if (hRes.ok) {
            const entries = hRes.holders.map(h => {
              const t = tagMap.get(`${ch.chainId}:${normalizeEvmAddress(h.address)}`) ?? null;
              return {
                address: h.address,
                shortAddress: shortHex(h.address),
                balanceTokens: h.balanceTokens,
                sharePct: h.sharePct,
                tagType: t?.tagType ?? null,
                label: t?.label ?? null,
                exchangeName: t?.exchangeName ?? null,
                tagSource: t?.source ?? null,
              };
            });
            const sumTop = (n: number) => {
              const slice = entries.slice(0, n).filter(e => e.sharePct !== null);
              return slice.length > 0 ? slice.reduce((s, e) => s + (e.sharePct ?? 0), 0) : null;
            };
            const snap: HolderSnapshotRecord = {
              tokenId: token.id,
              chainId: ch.chainId,
              tokenAddress: ch.tokenAddress,
              capturedAt: at,
              sourceMode: hRes.sourceMode,
              top10Pct: sumTop(10),
              top20Pct: sumTop(20),
              totalSupply: hRes.totalSupply,
              holders: entries,
            };
            store.upsertHolderSnapshot(snap);
          }
        }
      }
      if (interrupted()) break;
      if (opts.forceSlow || at - rt.lastHolderAt >= HOLDER_REFRESH_MS) {
        rt.lastHolderAt = at;
      }

      // c) DefiLlama 估值（15 分钟或手动强制）
      const cooling = token.llamaSlug && (clients.getCooldownSnapshot().defillama ?? 0) > now();
      if (!cooling && (opts.forceSlow || token.llamaSlug !== rt.valuationSlug || at - rt.lastValuationAt >= VALUATION_REFRESH_MS)) {
        const firstChain = token.chains[0] ?? null;
        const valuationRequestedAt = now();
        const valRes = await clients.fetchLlamaValuation(
          token.llamaSlug,
          firstChain ? { chainId: firstChain.chainId, tokenAddress: firstChain.tokenAddress } : null,
          pollSignal,
        );
        if (interrupted()) break;
        rt.valuationSlug = token.llamaSlug;
        rt.valuationError = valRes.ok ? null : valRes.error || '估值请求失败';
        if (valRes.ok) {
          const fdvPrice = median(liveQ.map(q => q.price).filter((p): p is number => p !== null && p > 0)) ?? valRes.priceUsd ?? null;
          const fdvUsd = valRes.fdvUsd
            ?? (token.totalSupply !== null && fdvPrice !== null ? token.totalSupply * fdvPrice : null);
          const tvlFdvRatio = valRes.tvlUsd !== null && fdvUsd !== null && fdvUsd > 0 ? valRes.tvlUsd / fdvUsd : null;
          store.upsertValuationSample({
            tokenId: token.id,
            bucketAt: Math.floor(valuationRequestedAt / VALUATION_REFRESH_MS) * VALUATION_REFRESH_MS,
            sampledAt: valuationRequestedAt,
            tvlUsd: valRes.tvlUsd,
            fdvUsd,
            mcapUsd: valRes.mcapUsd,
            tvlFdvRatio,
            source: valRes.fdvUsd === null && fdvUsd !== null ? `${valRes.source} · FDV 来自总供应量 × 价格` : valRes.source,
          });
          marketMetricsRevision++;
        }
        rt.lastValuationAt = valuationRequestedAt;
      }

      // d) 阶段状态机评估 + 告警触发（L089：若期间用户删改观察池配置，立即放弃过时轮次的写入与告警）
      if (interrupted()) break;
      evaluateAndSyncToken(token, now(), true);
      completed++;
    }

    if (interrupted()) {
      if (!opts.targetTokenId && writeEpoch === startEpoch && pollSignal.aborted && !stopped) {
        // 下轮先做未完成的币。若第一个币耗尽整轮预算，先让下一币获得机会。
        resumeTokenId = targetTokens[Math.max(1, completed)]?.id ?? null;
      }
      return incomplete();
    }
    if (!opts.targetTokenId) resumeTokenId = null;
    if (opts.targetTokenId) {
      // 单币刷新覆盖了全部启用的链绑定时，DEX 状态可以更新，但全量轮询超时仍保留。
      const allDexCovered = watchedList.every(t => !t.chains.length || t.id === opts.targetTokenId);
      const previousDex = sourceHealth.find(s => s.key === 'dexscreener');
      const dexIndex = health.findIndex(s => s.key === 'dexscreener');
      if (!allDexCovered && !health[dexIndex].degraded) {
        health[dexIndex] = previousDex?.at != null ? previousDex : {
          ...health[dexIndex], at: null, ok: false, degraded: true, detail: '等待全部启用合约完成 DEX 采样',
        };
      }
      health.push(...sourceHealth.filter(s => s.key === 'poll'));
    }
    sourceHealth = health;
    lastPollAt = at;
    stateVersion++;
    return true;
  }

  async function pollCompleted(signal?: AbortSignal, pollOpts?: { targetTokenId?: string | null; forceSlow?: boolean }): Promise<boolean> {
    if (!store.samplingEnabled() || stopped) return false;
    const target = pollOpts?.targetTokenId ?? null;
    const forceSlow = !!pollOpts?.forceSlow;
    if (target !== null && !store.getWatchedToken(target)?.enabled) return false;
    if (inflightPoll && ((inflightPoll.target !== null && inflightPoll.target !== target)
      || (forceSlow && !inflightPoll.forceSlow))) return false;
    if (!inflightPoll) {
      catchUpController?.abort();
      const generation = samplingController.signal;
      const job = untilAborted(runPoll(pollOpts), generation).catch(error => {
        if (generation.aborted) return false;
        throw error;
      }).finally(() => {
        if (inflightPoll?.job === job) inflightPoll = null;
      });
      inflightPoll = { job, target, forceSlow };
    }
    return signal ? untilAborted(inflightPoll.job, signal) : inflightPoll.job;
  }

  async function pollOnce(signal?: AbortSignal, pollOpts?: { targetTokenId?: string | null; forceSlow?: boolean }): Promise<TokenRegimeStateView> {
    await pollCompleted(signal, pollOpts);
    return buildStateView(now());
  }

  // 大跨度中断和快速出块的链可能在两次市场轮询之间新增超过 120 块。
  // 空闲期间只调度有积压的合约和 BSC，每轮仍限三片。手动或定时全量采样优先。
  async function catchUpBetweenPolls(context: TokenRegimeLoopContext, waitMs: number) {
    if (inflightPoll) return;
    const epoch = writeEpoch;
    const deadline = now() + waitMs;
    const controller = new AbortController();
    catchUpController = controller;
    const signal = anySignal([controller.signal, stopController.signal, samplingController.signal], waitMs);
    const interrupted = () => signal.aborted || context.stopped() || epoch !== writeEpoch || !store.samplingEnabled();
    try {
      for (let i = 0; i < Math.floor(waitMs / 15_000) && !interrupted(); i++) {
        const pending = store.listWatchedTokens().filter(t => t.enabled).flatMap(token =>
          token.chains.filter(ch => {
            const cursor = store.getOnchainCursor(ch.chainId, ch.tokenAddress);
            return cursor?.tokenId === token.id && !cursor.lastError && (cursor.truncated || ch.chainId === 56);
          }).map(ch => ({ token, ch })));
        if (!pending.length || deadline - now() < 17_000) break;
        await context.pause(15_000, signal);
        for (const { token, ch } of pending) {
          if (interrupted()) return;
          const price = median(liveQuotesForSymbol(token.symbol, now(), token.id).map(q => q.price)
            .filter((p): p is number => p !== null && p > 0));
          await tracker.scan(token.id, ch, buildTagLookup(token.id), price, signal, interrupted);
        }
      }
    } catch (error) {
      if (!interrupted()) log?.(`token-regime: 补扫失败：${sanitizeTokenRegimeError(error)}`);
    } finally {
      catchUpController = null;
    }
  }

  function interruptSampling(tokenId?: string): void {
    samplingController.abort();
    samplingController = new AbortController();
    inflightPoll = null;
    if (tokenId === undefined) {
      sourceHealth = [];
      lastPollAt = null;
      stateVersion++;
      searchController.abort();
      searchController = new AbortController();
    }
    for (const [id, rt] of runtimeByTokenId) {
      if (tokenId === undefined || tokenId === id) {
        rt.debounce = { ...rt.debounce, pendingCandidate: null, pendingCount: 0 };
      }
    }
  }

  function reclassifyAfterTagChange(tokenId: string): void {
    const tagMap = buildTagLookup(tokenId);
    store.reclassifyTransfersForToken(tokenId, row => ({ ...row, ...transferTags(tagMap, row) }));
  }

  return {
    stateView(opts) {
      const at = now();
      if (opts?.touch) lastViewerAt = at;
      return buildStateView(at);
    },

    alphaControlView(query, opts) {
      const at = now();
      if (opts?.touch) lastViewerAt = at;
      return buildAlphaControlView(query, at);
    },

    async refreshAlphaControl(input, signal) {
      const at = now();
      lastViewerAt = at;
      const targetAlphaKey = input?.alphaKey?.trim() || null;
      if (!store.samplingEnabled() || stopped) {
        return {
          refreshed: false,
          cooldownRemainingMs: 0,
          targetAlphaKey,
          state: buildAlphaControlView(undefined, at),
        };
      }
      const res = await alphaScanner.refreshNow({ alphaKey: targetAlphaKey, signal });
      return {
        ...res,
        state: buildAlphaControlView(undefined, now()),
      };
    },

    radarUsage() {
      let points = 0, bytes = 0;
      for (const ring of ringBySymbol.values()) {
        points += ring.length;
        bytes += ring.byteLength;
      }
      return { symbols: ringBySymbol.size, points, bytes };
    },

    overviewStatus(): TokenRegimeOverviewStatus {
      const st = store.status();
      return {
        storageAvailable: !st.degraded,
        samplingEnabled: store.samplingEnabled(),
        kpis: { watchedCount: store.listWatchedTokens().length },
      };
    },

    peekMarketMetrics(at = now()): TokenRegimeMarketMetricsSnapshot {
      const storeRev = store.revision();
      if (
        cachedMarketMetrics
        && cachedMarketMetrics.revision === marketMetricsRevision
        && cachedMarketMetrics.writeEpoch === writeEpoch
        && cachedMarketMetrics.storeRevision === storeRev
        && at >= cachedMarketMetrics.evalAt
        && at <= cachedMarketMetrics.validUntil
      ) {
        return cachedMarketMetrics.snapshot;
      }
      const PERP_FRESH_WINDOW_MS = 5 * 60_000;
      const FUTURE_SKEW_MS = 5_000;
      let validUntil = at + 15_000;
      const mutable = new Map<string, {
        symbol: string;
        oiSum: number;
        hasOi: boolean;
        volSum: number;
        hasVol: boolean;
        venueOiUsd: Record<string, number>;
        venueVolume24hUsd: Record<string, number>;
        fdvUsd: number | null;
        marketCapUsd: number | null;
        valSampledAt: number;
      }>();

      const ensureEntry = (sym: string) => {
        let entry = mutable.get(sym);
        if (!entry) {
          entry = {
            symbol: sym,
            oiSum: 0,
            hasOi: false,
            volSum: 0,
            hasVol: false,
            venueOiUsd: {},
            venueVolume24hUsd: {},
            fdvUsd: null,
            marketCapUsd: null,
            valSampledAt: -1,
          };
          mutable.set(sym, entry);
        }
        return entry;
      };

      for (const [base, rows] of bulkRowsByBase) {
        const clean = normalizeSymbol(base);
        if (!clean) continue;
        for (const r of rows) {
          if (!isFreshPerpTime(r.updatedAt, at)) continue;
          const edge = r.updatedAt + PERP_FRESH_WINDOW_MS;
          if (edge >= at && edge < validUntil) validUntil = edge;
          const entry = ensureEntry(clean);
          const ex = r.exchange.toLowerCase();
          if (r.oiUsd !== null && Number.isFinite(r.oiUsd) && r.oiUsd >= 0) {
            if (!(ex in entry.venueOiUsd) || r.oiUsd > entry.venueOiUsd[ex]!) {
              const prev = entry.venueOiUsd[ex] ?? 0;
              entry.venueOiUsd[ex] = r.oiUsd;
              entry.oiSum += r.oiUsd - prev;
              entry.hasOi = true;
            }
          }
          if (r.volume24hUsd !== null && Number.isFinite(r.volume24hUsd) && r.volume24hUsd >= 0) {
            if (!(ex in entry.venueVolume24hUsd) || r.volume24hUsd > entry.venueVolume24hUsd[ex]!) {
              const prev = entry.venueVolume24hUsd[ex] ?? 0;
              entry.venueVolume24hUsd[ex] = r.volume24hUsd;
              entry.volSum += r.volume24hUsd - prev;
              entry.hasVol = true;
            }
          }
        }
      }

      if (!store.status().degraded) {
        for (const token of store.listWatchedTokens()) {
          if (!token.enabled) continue;
          // 排除未绑定公开协议标识且手工自定义 totalSupply 的链上小币，防止同名冲突污染永续标的估值
          if (token.totalSupply !== null && !token.llamaSlug) continue;
          const clean = normalizeSymbol(token.symbol);
          if (!clean) continue;
          const val = store.getLatestValuationSample(token.id);
          if (!val) continue;
          if (val.sampledAt > at + FUTURE_SKEW_MS || at - val.sampledAt > VALUATION_FRESH_MS) continue;
          const edge = val.sampledAt + VALUATION_FRESH_MS;
          if (edge >= at && edge < validUntil) validUntil = edge;
          const hasFdv = val.fdvUsd !== null && Number.isFinite(val.fdvUsd) && val.fdvUsd > 0;
          const hasMcap = val.mcapUsd !== null && Number.isFinite(val.mcapUsd) && val.mcapUsd > 0;
          if (!hasFdv && !hasMcap) continue;
          const entry = ensureEntry(clean);
          // 仅在整组估值样本时间更新时原子替换，避免跨多条同 symbol 观察记录半边拼合 fdvUsd 与 marketCapUsd
          if (val.sampledAt > entry.valSampledAt) {
            entry.valSampledAt = val.sampledAt;
            entry.fdvUsd = hasFdv ? val.fdvUsd : null;
            entry.marketCapUsd = hasMcap ? val.mcapUsd : null;
          }
        }
      }

      const byBase = new Map<string, TokenRegimeBulkAssetMetric>();
      for (const [sym, e] of mutable) {
        byBase.set(sym, {
          symbol: sym,
          totalOiUsd: e.hasOi ? e.oiSum : null,
          totalVolume24hUsd: e.hasVol ? e.volSum : null,
          venueOiUsd: e.venueOiUsd,
          venueVolume24hUsd: e.venueVolume24hUsd,
          fdvUsd: e.fdvUsd,
          marketCapUsd: e.marketCapUsd,
        });
      }
      const rev = ++marketMetricsSnapshotSeq;
      const snapshot: TokenRegimeMarketMetricsSnapshot = {
        revision: rev,
        validUntil,
        byBase,
      };
      cachedMarketMetrics = {
        revision: marketMetricsRevision,
        writeEpoch,
        storeRevision: storeRev,
        evalAt: at,
        validUntil,
        snapshot,
      };
      return snapshot;
    },

    detailView(id, range, interval, opts) {
      const at = now();
      if (opts?.touch) lastViewerAt = at;
      const token = store.getWatchedToken(id);
      if (!token) {
        throw new ContractError(404, 'not_found', `观察池中未找到币种 ${id}`);
      }
      const summary = evaluateAndSyncToken(token, at, false);
      const fromMs = at - rangeMs(range);
      // 优先取指定粒度，若该粒度尚未落盘则回落 1h 历史以便立即可复盘，并透出实际生效粒度
      let effectiveInterval: PerpHistoryInterval = interval;
      let bars = store.queryPerpBars(token.id, interval, fromMs, at);
      if (bars.length === 0 && interval !== '1h') {
        const fallbackBars = store.queryPerpBars(token.id, '1h', fromMs, at);
        if (fallbackBars.length > 0) {
          bars = fallbackBars;
          effectiveInterval = '1h';
        }
      }
      const aggregated = aggregateBarsByBucket(bars);
      const venueSet = new Set<string>();
      for (const b of aggregated) {
        for (const v of Object.keys(b.oiByVenue)) venueSet.add(v);
      }
      const oiVenues = [...venueSet].sort();

      // 选取同集合基线（全序列中出现最多的稳定交易所组合，或首尾共同集合），单趟游标 O(B + H) 映射阶段
      const historyAsc = [...store.listRegimeHistory(token.id, 100)].reverse();
      let histCursor = 0;
      let activeRegime: TokenRegimePhase | null = historyAsc[0]?.fromRegime ?? summary.regime;
      const sharedInHistory = summary.oiSharedVenues.filter(v => venueSet.has(v));
      const targetVenues = sharedInHistory.length > 0 ? sharedInHistory : oiVenues;

      const series: OverlaySeriesPoint[] = aggregated.map(b => {
        while (histCursor < historyAsc.length && historyAsc[histCursor]!.switchedAt <= b.bucketTs) {
          activeRegime = historyAsc[histCursor]!.toRegime;
          histCursor++;
        }
        const oiByVenue: Record<string, number | null> = {};
        const fundingByVenue: Record<string, number | null> = { ...b.fundingByVenue };
        let sameSetSum = 0;
        let sameSetCount = 0;
        for (const v of oiVenues) {
          oiByVenue[v] = b.oiByVenue[v] ?? null;
          fundingByVenue[v] = b.fundingByVenue[v] ?? null;
        }
        for (const v of targetVenues) {
          if (typeof b.oiByVenue[v] === 'number') {
            sameSetSum += b.oiByVenue[v]!;
            sameSetCount++;
          }
        }
        const fVals = Object.values(b.fundingByVenue);
        return {
          time: b.bucketTs,
          price: b.price,
          oiCoinSameSet: targetVenues.length > 0 && sameSetCount === targetVenues.length ? sameSetSum : null,
          oiByVenue,
          fundingRate8h: median(fVals),
          fundingByVenue,
          regime: activeRegime,
        };
      });

      const rt = getOrInitRuntime(token.id, token.symbol);
      const perpQuotes = store.samplingEnabled() && token.enabled ? liveQuotesForSymbol(token.symbol, at, token.id) : [];
      const dex = dexAt(token, at);
      const valuation = valuationAt(token, at, dex, perpQuotes);
      const bars1h = store.queryPerpBars(token.id, '1h', at - 26 * 3_600_000, at);
      const activeHour = Math.floor(at / 3_600_000) * 3_600_000;
      const oiGaps = store.perpOiGaps(token.id, at);
      const perpVenueCoverage = ['binance', 'okx', 'bybit'].map(ex => {
        const error = [rt.lastVenueErrors[ex], ...oiGaps.filter(g => g.exchange === ex)
          .map(g => `${g.interval} 历史 OI 覆盖不足，缺 ${g.missing} 桶`)].filter(Boolean).join('；') || null;
        const exBars = bars1h.filter(b => b.exchange === ex && b.oiCoin !== null && b.oiCoin >= 0 && Number.isFinite(b.oiCoin));
        const latest = exBars.at(-1);
        const currentOi = latest && latest.bucketTs >= activeHour ? latest.oiCoin : null;
        const liveOi = perpQuotes.find(q => q.exchange === ex)?.oiCoin ?? currentOi;
        const findNear = (target: number, tol: number) => findPriorBucket(exBars, target, tol, activeHour)?.oiCoin ?? null;
        const pct = (prev: number | null) => (liveOi !== null && prev !== null && prev > 0 ? ((liveOi - prev) / prev) * 100 : null);
        return {
          exchange: ex,
          available: liveOi !== null && !error,
          oiCoin: liveOi,
          oiChange1hPct: pct(findNear(at - 3_600_000, 90 * 60_000)),
          oiChange4hPct: pct(findNear(at - 4 * 3_600_000, 2 * 3_600_000)),
          oiChange24hPct: pct(findNear(at - 24 * 3_600_000, 4 * 3_600_000)),
          lastBarAt: latest?.bucketTs ?? null,
          error,
        };
      });

      const transfers = store.queryOnchainTransfers(token.id, fromMs, 150, at);
      // 合并标签展示到持仓榜
      const tagMap = buildTagLookup(token.id);
      const holders = store.getLatestHolderSnapshots(token.id).map(snap => ({
        ...snap,
        holders: snap.holders.map(h => {
          const t = tagMap.get(`${snap.chainId}:${normalizeEvmAddress(h.address)}`) ?? null;
          return {
            ...h,
            tagType: t?.tagType ?? h.tagType,
            label: t?.label ?? h.label,
            exchangeName: t?.exchangeName ?? h.exchangeName,
            tagSource: t?.source ?? h.tagSource,
          };
        }),
      }));

      const unlocks = store.listUnlockEvents(token.id);
      let real7 = 0, real30 = 0, nom7 = 0, nom30 = 0;
      let real7Pct: number | null = null;
      let real30Pct: number | null = null;
      for (const u of unlocks) {
        if (u.unlockAt < at) continue;
        const in7 = u.unlockAt <= at + 7 * 86_400_000;
        const in30 = u.unlockAt <= at + 30 * 86_400_000;
        if (!in30) continue;
        if (u.pressureClass === 'external_real') {
          real30 += u.amountTokens;
          if (u.pctCirculating !== null) real30Pct = (real30Pct ?? 0) + u.pctCirculating;
          if (in7) {
            real7 += u.amountTokens;
            if (u.pctCirculating !== null) real7Pct = (real7Pct ?? 0) + u.pctCirculating;
          }
        } else {
          nom30 += u.amountTokens;
          if (in7) nom7 += u.amountTokens;
        }
      }

      return {
        generatedAt: at,
        token: summary,
        range,
        interval,
        effectiveInterval,
        series,
        oiVenues,
        regimeHistory: store.listRegimeHistory(token.id, 30),
        perpQuotes,
        perpVenueCoverage,
        onchain: {
          holders,
          transfers,
          internalRebalanceCount24h: summary.internalRebalanceCount24h,
          cexInflow1hUsd: summary.cexInflow1hUsd,
          cexOutflow1hUsd: summary.cexOutflow1hUsd,
          cexNetInflow1hUsd: summary.cexNetInflow1hUsd,
          cexNetInflow24hUsd: summary.cexNetInflow24hUsd,
          tags: store.listAddressTags(token.id),
          cursors: store.listOnchainCursorsForToken(token.id).map(c => ({
            chainId: c.chainId,
            tokenAddress: c.tokenAddress,
            lastBlock: c.lastBlock,
            coveredFrom: c.coveredFrom ?? null,
            coveredTo: c.coveredTo ?? null,
            endpointLabel: c.endpointLabel ?? null,
            truncated: Boolean(c.truncated),
            lastScanAt: c.lastScanAt,
            lastError: c.lastError,
          })),
        },
        dex,
        valuation: {
          latest: valuation,
          unlocks,
          realUnlock7dTokens: real7,
          realUnlock30dTokens: real30,
          realUnlock7dPct: real7Pct,
          realUnlock30dPct: real30Pct,
          nominalUnlock7dTokens: nom7,
          nominalUnlock30dTokens: nom30,
        },
      };
    },

    async searchCandidates(query, signal) {
      if (!store.samplingEnabled() || stopped) throw new ContractError(409, 'sampling_paused', '后台采样已暂停，恢复后可检索外部候选');
      return await clients.searchCandidates(query, anySignal([signal, stopController.signal, searchController.signal]));
    },

    async refreshNow(target: string | null | TokenRegimeSamplingChange = null, signal?: AbortSignal): Promise<TokenRegimeRefreshResult> {
      const at = now();
      lastViewerAt = at;
      if (target !== null && typeof target === 'object') {
        // 先持久化，再让旧轮次失效。已提交的样本保留，恢复时不会复用旧轮次或跨暂停累积确认次数。
        if (store.saveSampling(target, at)) {
          writeEpoch++;
          interruptSampling(target.tokenId);
          if (target.tokenId === undefined) alphaScanner.notifySamplingChanged(target.samplingEnabled);
          else alphaScanner.notifyWriteEpochChanged();
        }
        return { refreshed: false, cooldownRemainingMs: 0, state: buildStateView(at) };
      }
      if (!store.samplingEnabled() || stopped) {
        return { refreshed: false, cooldownRemainingMs: 0, state: buildStateView(at) };
      }
      const elapsed = at - lastManualRefreshAt;
      if (lastManualRefreshAt > 0 && elapsed < refreshCooldownMs) {
        return {
          refreshed: false,
          cooldownRemainingMs: refreshCooldownMs - elapsed,
          state: buildStateView(at),
        };
      }
      lastManualRefreshAt = at;
      const generation = samplingController.signal;
      const completed = await pollCompleted(signal, { targetTokenId: target, forceSlow: true });
      return { refreshed: completed && !generation.aborted, cooldownRemainingMs: 0, state: buildStateView(now()) };
    },

    pollOnce,

    saveWatchedToken(input) {
      const at = now();
      const normalizedSym = normalizeSymbol(input.symbol);
      const prevId = input.id?.trim() || (normalizedSym ? normalizedSym.toLowerCase() : '');
      const prevChains = prevId ? store.getWatchedToken(prevId)?.chains ?? null : null;
      const saved = store.saveWatchedToken(input, at);
      const chainSig = (chains: readonly { chainId: number; tokenAddress: string; decimals: number; blockscoutBaseUrl: string | null }[] | null) =>
        (chains ?? [])
          .map(c => `${c.chainId}:${normalizeEvmAddress(c.tokenAddress)}:${c.decimals}:${c.blockscoutBaseUrl ?? ''}`)
          .sort()
          .join('|');
      if (prevChains !== null && chainSig(prevChains) !== chainSig(saved.chains)) {
        const rt = runtimeByTokenId.get(saved.id);
        if (rt) rt.lastHolderAt = 0;
      }
      writeEpoch++;
      alphaScanner.notifyWriteEpochChanged();
      if (input.enabled === false) interruptSampling(saved.id);
      return buildStateView(at);
    },

    deleteWatchedToken(id) {
      const at = now();
      writeEpoch++;
      store.deleteWatchedToken(id);
      runtimeByTokenId.delete(id);
      alphaScanner.notifyWriteEpochChanged();
      return buildStateView(at);
    },

    saveAddressTag(input) {
      if (!isSupportedChainId(input.chainId) || !isValidEvmAddress(input.address) || !isValidAddressTagType(input.tagType)) {
        throw new ContractError(400, 'invalid_input', '地址标签参数无效');
      }
      const at = now();
      writeEpoch++;
      store.editAddressTags(() => store.saveAddressTag(input, at), input.tokenId, reclassifyAfterTagChange);
      alphaScanner.notifyWriteEpochChanged();
      return buildStateView(at);
    },

    deleteAddressTag(chainId, address, tokenId) {
      const at = now();
      writeEpoch++;
      store.editAddressTags(() => store.deleteAddressTag(chainId, address, tokenId), tokenId, reclassifyAfterTagChange);
      alphaScanner.notifyWriteEpochChanged();
      return buildStateView(at);
    },

    saveUnlockEvent(input) {
      if (!isValidUnlockCategory(input.category)) {
        throw new ContractError(400, 'invalid_input', '解锁类别无效');
      }
      const at = now();
      writeEpoch++;
      store.saveUnlockEvent(input, at);
      alphaScanner.notifyWriteEpochChanged();
      return buildStateView(at);
    },

    deleteUnlockEvent(id) {
      const at = now();
      writeEpoch++;
      store.deleteUnlockEvent(id);
      alphaScanner.notifyWriteEpochChanged();
      return buildStateView(at);
    },

    alertsView() {
      return alerts.view();
    },

    saveAlerts(body) {
      writeEpoch++;
      return alerts.saveConfig(body);
    },

    testAlert() {
      return alerts.sendTestCard();
    },

    async loop(context) {
      while (!stopped && !context.stopped()) {
        if (!store.samplingEnabled()) {
          await context.pause(idlePollMs);
          continue;
        }
        const started = now();
        try {
          await pollOnce(stopController.signal);
        } catch (error) {
          if (!stopped && !context.stopped()) {
            log?.(`token-regime: 轮询失败：${sanitizeTokenRegimeError(error)}`);
          }
        }
        if (stopped || context.stopped()) break;
        // 独立慢速分层调度（L049）：不占用 runPoll 45s 预算，受 sampling.enabled 与停机信号控制
        if (store.samplingEnabled() && !alphaScanner.isSilent() && !alphaBgTask) {
          const task = alphaScanner.tick(stopController.signal)
            .then(() => undefined)
            .catch(error => {
              if (!stopped && !context.stopped() && !stopController.signal.aborted) {
                log?.(`token-regime/alpha-control: 后台扫描失败：${sanitizeTokenRegimeError(error)}`);
              }
            })
            .finally(() => {
              if (alphaBgTask === task) alphaBgTask = null;
            });
          alphaBgTask = task;
        }
        const active = now() - lastViewerAt < activeViewerTtlMs;
        const targetInterval = active ? activePollMs : idlePollMs;
        // L049：扣除本轮请求耗时，保证稳定周期
        const elapsed = Math.max(0, now() - started);
        const waitMs = Math.max(2_000, targetInterval - elapsed);
        const remainingUntil = now() + waitMs;
        if (waitMs >= 17_000) await catchUpBetweenPolls(context, waitMs);
        const remaining = remainingUntil - now();
        if (!stopped && !context.stopped() && remaining > 0) await context.pause(remaining);
      }
    },

    shutdown() {
      if (stopped) return;
      stopped = true;
      alphaScanner.shutdown();
      stopController.abort(new Error('token-regime shutdown'));
    },

    close() {
      if (closed) return;
      closed = true;
      this.shutdown();
      store.close();
      void clients.close().catch(() => {});
      void alphaScanner.close().catch(() => {});
    },
  };
}
