// Multi-venue lifecycle orchestrator for cex-wick (Gate + Bitget -> Binance).
// Provides isolated per-venue public/private streams, independent margin & WS outage guards,
// shared Binance edge feed & single-flight hedger, VenueSymbolKey L205 claims, and idempotent commands.
import { createHash } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type VenueConnector } from '../connector.ts';
import { ContractError, pageCursor, type AccountBinding, type PageCursor } from '../contracts.ts';
import { add, cmp, isZero, mul, sub } from '../decimal.ts';
import type { RunContext } from '../executor-module.ts';
import type { FetchLike } from '../live/http.ts';
import { PreflightError } from '../live/permissions.ts';
import type { WickAccount } from './account.ts';
import { BinanceBookFeed, type BinanceFeedHealth, type WebSocketFactory } from './binance-feed.ts';
import { type WickClaimReason, type WickL205Claims } from './claims.ts';
import { verifySharedBinanceMode, WickHedger } from './hedger.ts';
import { positionOrdersView, type WickOrderLeg, type WickPositionOrdersView } from './order-detail.ts';
import {
  assertWickReport,
  isTerminalOrderStatus,
  mergeOrderMonotonic,
  WickQuoter,
  type QuoteMarginBudgetInput,
  type QuoteSlotSummary,
} from './quoter.ts';
import { WickShadowRecorder, type WickRecordingSinkFactory, type WickRecordingStateMeta } from './recorder.ts';
import {
  queryWickRecordingExport,
  queryWickRecordingSessions,
  queryWickRecordingSummary,
  recordingDbPath,
  type WickRecordingExportQuery,
} from './recording-store.ts';
import { UniverseScanner, type L205ExclusionResult, type ScannerVenueApi } from './scanner.ts';
import { inspectLegacyAsterWickDb, maskAccountId, readLastAccount, writeLastAccount, type UnsettledDbReport } from './setup.ts';
import { openWickStore, wickCommandDigest, type WickStore, type WickTelemetrySummary } from './store.ts';
import {
  CATCH_VENUES,
  normalizeWickConfig,
  roleOfCatchClientOrderId,
  sanitizeErrorText,
  venueSymbolKey,
  type CatchVenueId,
  type SymbolContractRules,
  type UniverseSnapshot,
  type UniverseSymbolEntry,
  type VenueMarginBudgetSummary,
  type VenueSourceKind,
  type VenueSymbolKey,
  type WickCommandRecord,
  type WickConfig,
  type WickEngineStatus,
  type WickMarginBudgetSummary,
  type WickMode,
  type WickOrderRecord,
  type WickPersistedStatus,
  type WickPositionRecord,
  type WickRecordingExportResult,
  type WickRecordingSessionRow,
  type WickRecordingStatus,
  type WickRecordingSummary,
  type WickRecoveryNotice,
  type WickRuntimeStateRecord,
  type WickSymbolBudgetState,
} from './types.ts';
import { WickUnwinder } from './unwinder.ts';
import {
  CatchVenueOrderError,
  type CatchVenueAdapter,
  type CatchVenueFeed,
  type CatchVenuePrivateStream,
  type VenueAccountBalance,
  type VenueFeedHealth,
  type VenueOrderReport,
} from './venues/types.ts';

const WS_STABLE_RECOVERY_MS = 10_000;
const WS_WARMUP_MS = 5_000;
const VENUE_STREAM_WARMUP_MS = 15_000;
const PREFLIGHT_TIMEOUT_MS = 8_000;
const PREFLIGHT_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const SCAN_ERROR_RETRY_MS = 15_000;
const CLAIM_TOP_UP_MS = 5_000;
const RECONCILE_HEALTHY_MS = 15_000;
const RECONCILE_DEGRADED_MS = 5_000;
const BASIS_POLL_MS = 15_000;
const BALANCE_INTERVAL_MS = 30_000;
const FAST_BALANCE_REFRESH_MS = 5_000;
const BALANCE_STALE_FREEZE_MS = 120_000;
const BALANCE_STALE_FAILCLOSED_MS = 300_000;
const MARGIN_ENTER_BUFFER = 0.04;
const MARGIN_RETAIN_BUFFER = 0.02;
const MARGIN_GUARD_CLEAR_HYSTERESIS = 0.02;
const LEVERAGE_TRANSIENT_BACKOFF_MS = 30_000;
const LEVERAGE_REJECT_BACKOFF_MS = 120_000;
const LEVERAGE_LADDER = [20, 15, 10, 8, 5, 4, 3, 2, 1] as const;
const PRUNE_INTERVAL_MS = 3_600_000;
const DRAIN_MAX_WAIT_MS = 5_000;
const FAST_WAKE_DEBOUNCE_MS = 50;

function leverageCandidates(target: number): number[] {
  const t = Math.max(1, Math.trunc(target));
  const out = [t];
  for (const step of LEVERAGE_LADDER) {
    if (step < t) out.push(step);
  }
  return out;
}

function isLeverageLimitRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { kind?: unknown; venueCode?: unknown; message?: unknown };
  if (err.kind !== 'rejected' && err.kind !== 'not-sent') return false;
  const code = err.venueCode;
  if (code === -4028 || code === -2027 || code === '40778' || code === '40762' || code === '40808') return true;
  if (typeof err.message === 'string' && /leverage|杠杆|risk limit|cross_leverage_limit|max.*lev/i.test(err.message)) {
    return true;
  }
  return false;
}

function isTransientLeverageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  if ((error as { name?: unknown }).name === 'AbortError') return true;
  return !isLeverageLimitRejection(error) && (error as { kind?: unknown }).kind !== 'rejected';
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isHardPreflightError(error: unknown): boolean {
  if (error instanceof ContractError || error instanceof PreflightError) return true;
  if (error instanceof VenueError && (error.kind === 'rejected' || error.kind === 'not-sent')) return true;
  return false;
}

function livePositionFingerprint(positions: readonly WickPositionRecord[]): string {
  return positions
    .map(p => `${p.venue}:${p.id}:${p.symbol}:${p.status}:${p.catchQty}:${p.binanceQty}:${p.catchClosedQty}:${p.binanceClosedQty}`)
    .sort()
    .join('|');
}

function utcDayStart(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function mapRejectionCode(err: ContractError): WickCommandRecord['rejectionCode'] {
  if (err.status === 400) return 'invalid_request';
  if (err.status === 403 || err.status === 401) return 'not_permitted';
  return 'precondition_failed';
}

function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

export const wickSessionHash = sessionHash;

const emptyVenueFeedHealth = (venue: CatchVenueId): VenueFeedHealth => ({
  venue,
  connected: false,
  subscribedCount: 0,
  activeConnections: 0,
  startedAt: null,
  lastMessageAt: null,
  lastMessageAgeMs: null,
  outageCount: 0,
  lastError: null,
});

export interface WickEngineDeps {
  observeOnly?: boolean;
  dataDir: string;
  gateAccountName?: string | null;
  gateAccountId?: string | null;
  gateSource?: VenueSourceKind;
  bitgetAccountName?: string | null;
  bitgetAccountId?: string | null;
  bitgetSource?: VenueSourceKind;
  binanceSource: 'oil' | 'dedicated' | 'none';
  binanceBinding: AccountBinding | null;
  adapters: Partial<Record<CatchVenueId, CatchVenueAdapter>>;
  binance: VenueConnector;
  publicFeeds?: Partial<Record<CatchVenueId, CatchVenueFeed>>;
  privateStreams?: Partial<Record<CatchVenueId, CatchVenuePrivateStream>>;
  fetchImpl?: FetchLike;
  feed?: BinanceBookFeed;
  wsFactory?: WebSocketFactory;
  scanner?: UniverseScanner;
  l205Check?: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  l205Claims?: WickL205Claims;
  isVenueStreamHealthy?: (venue: CatchVenueId) => boolean;
  beforeStartCheck?: () => void;
  isCredentialsValid?: () => boolean;
  recordingSinkFactory?: (retentionMs: number) => WickRecordingSinkFactory;
  allowAutoResume?: boolean;
  preflightTimeoutMs?: number;
  preflightRetryDelaysMs?: readonly number[];
  venueStreamWarmupMs?: number;
  scannerTimeoutMs?: number;
  binanceBaseUrl?: string;
  onAlert?: (category: 'cex-wick-fault' | 'cex-wick-progress', text: string) => void;
  log?: (line: string) => void;
  onStateChange?: () => void;
  now?: () => number;
}

export interface DailyStatsSummary {
  dayStartUtc: number;
  mode: WickMode;
  trades: number;
  wins: number;
  losses: number;
  consecutiveLosses: number;
  netPnlUsd: number;
}

export interface VenueStateView {
  venue: CatchVenueId;
  configured: boolean;
  liveReady: boolean;
  enabled: boolean;
  accountName: string | null;
  accountId: string | null;
  source: VenueSourceKind | null;
  availableUsd: string | null;
  marginUsd: string | null;
  freeRatio: number | null;
  balanceUpdatedAt: number | null;
  streamHealthy: boolean;
  wsOutageGuarded: boolean;
  marginGuarded: boolean;
  publicFeedHealth: VenueFeedHealth;
  privateStreamHealth: {
    connected: boolean;
    lastMessageAt: number | null;
    lastError: string | null;
    reconnectCount: number;
  };
  activeOrders: number;
  activeOrderNotionalUsd: number;
  openPositions: number;
  dailyStats: DailyStatsSummary;
  budgetSummary: VenueMarginBudgetSummary;
  pausedReason: string | null;
}

export interface WickStateView {
  observeOnly: boolean;
  mode: WickMode;
  status: WickEngineStatus;
  sessionId: string;
  readGeneration: number;
  configRevision: number;
  config: WickConfig;
  haltReason: string | null;
  pauseReason: string | null;
  lossCooldownUntil: number | null;
  recoveryNotice: WickRecoveryNotice | null;
  legacyAsterNotice: UnsettledDbReport | null;
  wsOutageGuarded: boolean;
  marginGuarded: boolean;
  account: {
    gateName: string | null;
    gateAccountIdMasked: string | null;
    gateSource: VenueSourceKind | null;
    bitgetName: string | null;
    bitgetAccountIdMasked: string | null;
    bitgetSource: VenueSourceKind | null;
    binanceSource: 'oil' | 'dedicated' | 'none';
    binanceAccountIdMasked: string | null;
  };
  venues: Record<CatchVenueId, VenueStateView>;
  balances: {
    binanceAvailableUsd: string | null;
    binanceEquityUsd: string | null;
    updatedAt: number | null;
    byVenue: Record<CatchVenueId, {
      availableUsd: string | null;
      marginUsd: string | null;
      freeRatio: number | null;
      updatedAt: number | null;
    }>;
  };
  health: {
    binanceFeed: BinanceFeedHealth;
    byVenue: Record<CatchVenueId, VenueFeedHealth & { privateConnected: boolean }>;
  };
  universe: {
    scannedAt: number;
    activeCount: number;
    totalCandidates: number;
    l205BlockedCount: number;
    l205BlockedSymbols: string[];
    error: string | null;
    venueErrors: Partial<Record<CatchVenueId, string>>;
    byVenueCount: Record<CatchVenueId, number>;
  };
  activeQuotes: QuoteSlotSummary[];
  positions: WickPositionRecord[];
  attentionPositions: WickPositionRecord[];
  dailyStats: DailyStatsSummary;
  todayStats: { live: DailyStatsSummary; shadow: DailyStatsSummary };
  marginBudget: WickMarginBudgetSummary;
  recording: WickRecordingStatus;
  updatedAt: number;
}

export interface WickHistoryView {
  items: WickPositionRecord[];
  hasMore: boolean;
  mode: WickMode | 'all';
  venue: CatchVenueId | 'all';
  nextBefore: string | null;
}

interface VenueBalanceRead {
  sequence: number;
  receivedAt: number;
  balance: VenueAccountBalance;
}
type VenueBalanceReads = Partial<Record<CatchVenueId, VenueBalanceRead>>;

interface VenueRuntime {
  venue: CatchVenueId;
  adapter: CatchVenueAdapter;
  publicFeed: CatchVenueFeed;
  privateStream: CatchVenuePrivateStream | null;
  quoter: WickQuoter;
  unsubOrders: (() => void) | null;
  streamHealthy: boolean;
  wsOutageGuarded: boolean;
  streamStableSince: number | null;
  streamWarmupUntil: number | null;
  marginGuarded: boolean;
  availableUsd: string | null;
  marginUsd: string | null;
  freeRatio: number | null;
  balanceUpdatedAt: number | null;
  balanceRequested: number;
  balanceApplied: number;
  venuePositionIMUsd: number | null;
  venueOpenOrderIMUsd: number | null;
  quoteMarginFactor: 1 | 2;
  snapRetainCapUsd: number | null;
  lastBudgetTrimAt: number;
  otherMarginDragUsd: number;
  pausedReason: string | null;
}

export class WickEngine {
  readonly dataDir: string;
  readonly store: WickStore;
  readonly feed: BinanceBookFeed;
  readonly scanner: UniverseScanner;
  readonly hedger: WickHedger;
  readonly unwinder: WickUnwinder;
  readonly recorder: WickShadowRecorder;

  private readonly observeOnly: boolean;
  private readonly gateAccountName: string | null;
  private readonly gateAccountId: string | null;
  private readonly gateSource: VenueSourceKind;
  private readonly bitgetAccountName: string | null;
  private readonly bitgetAccountId: string | null;
  private readonly bitgetSource: VenueSourceKind;
  private readonly binanceSource: 'oil' | 'dedicated' | 'none';
  private readonly binanceBinding: AccountBinding | null;
  private readonly adapters: Partial<Record<CatchVenueId, CatchVenueAdapter>>;
  private readonly binance: VenueConnector;
  private readonly venueRuntimes = new Map<CatchVenueId, VenueRuntime>();
  private readonly l205Claims: WickL205Claims | null;
  private readonly isVenueStreamHealthy?: (venue: CatchVenueId) => boolean;
  private readonly beforeStartCheck?: () => void;
  private readonly isCredentialsValid?: () => boolean;
  private readonly allowAutoResume: boolean;
  private readonly preflightTimeoutMs: number;
  private readonly preflightRetryDelaysMs: readonly number[];
  private readonly venueStreamWarmupMs: number;
  private readonly onAlert?: (category: 'cex-wick-fault' | 'cex-wick-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly onStateChange: () => void;
  private readonly now: () => number;

  private mode: WickMode = 'shadow';
  private status: WickEngineStatus = 'stopped';
  private sessionSeq = 0;
  private sessionId: string;
  private readGeneration = 0;
  private lifecycleGeneration = 0;
  private config: WickConfig;
  private configRevision: number;
  private haltReason: string | null = null;
  private pauseReason: string | null = null;
  private lossCooldownUntil: number | null = null;
  private recoveryNotice: WickRecoveryNotice | null = null;
  private legacyAsterNotice: UnsettledDbReport | null = null;
  private binanceOutageGuarded = false;
  private binanceStableSince: number | null = null;
  private universe: UniverseSnapshot = { scannedAt: 0, active: [], excluded: [], l205BlockedSymbols: [], error: null };
  private readonly universeByKey = new Map<VenueSymbolKey, UniverseSymbolEntry>();
  private readonly effectiveLeverageByKey = new Map<VenueSymbolKey, {
    targetLeverage: number;
    effectiveLeverage: number;
    degraded: boolean;
    confirmedAt: number;
  }>();
  private readonly leverageInFlight = new Set<VenueSymbolKey>();
  private readonly leverageBackoffUntil = new Map<VenueSymbolKey, number>();
  private readonly nakedSince = new Map<string, number>();
  private readonly shadowPositionKeys = new Set<VenueSymbolKey>();
  private readonly heldClaims = new Set<VenueSymbolKey>();

  private binanceAvailableUsd: string | null = null;
  private binanceEquityUsd: string | null = null;
  private balancesUpdatedAt: number | null = null;
  private lastFastBalanceRequestAt = 0;

  private stopCtrl = new AbortController();
  private initialization: Promise<void> | null = null;
  private coldStartPhase = false;
  private coldStartWsFills = 0;
  private cooldownResume: AbortController | null = null;
  private stopping = false;
  private dbClosed = false;
  private drainPromise: Promise<void> | null = null;

  private lifecycleQueue: Promise<void> = Promise.resolve();
  private lifecycleActive = 0;
  private readonly inFlightCommands = new Map<string, { operation: string; digest: string; sHash: string; promise: Promise<unknown> }>();

  private scanInFlight = false;
  private balanceInFlight = false;
  private reconcileInFlight = false;
  private reconcileVenueFlip = false;
  private basisPollInFlight = false;
  private lastScanAt = 0;
  private lastClaimTopUpAt = 0;
  private lastReconcileAt = 0;
  /** 最近一次进入 halted 的时刻；停机后的撤单巡检要让开停机当下发出的那次全撤。 */
  private haltedAt = 0;
  private readonly haltSweepLogged = new Map<string, { pending: number; at: number }>();
  private haltCredentialsAlerted = false;
  private lastBalanceAt = 0;
  private lastBasisPollAt = 0;
  private lastPruneAt = 0;
  private lastBinanceConnected = false;
  private fastWakeRequested = false;
  private fastWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private loopWakeResolve: (() => void) | null = null;

  constructor(deps: WickEngineDeps) {
    this.observeOnly = Boolean(deps.observeOnly || deps.binanceSource === 'none');
    if (!this.observeOnly && (deps.binanceSource === 'none' || !deps.binanceBinding)) {
      throw new ContractError(400, 'invalid_binance_binding', '实盘引擎必须提供有效的 Binance 账户绑定');
    }
    this.dataDir = deps.dataDir;
    this.gateAccountName = this.observeOnly ? null : (deps.gateAccountName ?? null);
    this.gateAccountId = this.observeOnly ? null : (deps.gateAccountId ?? null);
    this.gateSource = deps.gateSource ?? 'dedicated';
    this.bitgetAccountName = this.observeOnly ? null : (deps.bitgetAccountName ?? null);
    this.bitgetAccountId = this.observeOnly ? null : (deps.bitgetAccountId ?? null);
    this.bitgetSource = deps.bitgetSource ?? 'dedicated';
    this.binanceSource = this.observeOnly ? 'none' : deps.binanceSource;
    this.binanceBinding = this.observeOnly ? null : deps.binanceBinding;
    this.adapters = { ...deps.adapters };
    this.binance = deps.binance;
    this.l205Claims = this.observeOnly ? null : (deps.l205Claims ?? null);
    this.isVenueStreamHealthy = deps.isVenueStreamHealthy;
    this.beforeStartCheck = deps.beforeStartCheck;
    this.isCredentialsValid = this.observeOnly ? undefined : deps.isCredentialsValid;
    this.allowAutoResume = deps.allowAutoResume ?? false;
    this.preflightTimeoutMs = deps.preflightTimeoutMs ?? PREFLIGHT_TIMEOUT_MS;
    this.preflightRetryDelaysMs = deps.preflightRetryDelaysMs ?? PREFLIGHT_RETRY_DELAYS_MS;
    this.venueStreamWarmupMs = deps.venueStreamWarmupMs ?? VENUE_STREAM_WARMUP_MS;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (() => undefined);
    this.onStateChange = deps.onStateChange ?? (() => undefined);
    this.now = deps.now ?? Date.now;
    this.sessionId = `cw-s-0-${this.now()}`;

    if (this.observeOnly) {
      this.store = openWickStore(this.dataDir, this.now, undefined, null, { shadowOnly: true });
    } else {
      const account: WickAccount = {
        gateAccountId: this.gateAccountId,
        gateSource: this.gateSource,
        bitgetAccountId: this.bitgetAccountId,
        bitgetSource: this.bitgetSource,
        binanceSource: this.binanceSource as 'oil' | 'dedicated',
        binanceAccountId: this.binanceBinding!.accountId,
      };
      this.store = openWickStore(this.dataDir, this.now, account, readLastAccount(this.dataDir));
      writeLastAccount(this.dataDir, account);
    }
    const cfgRow = this.store.getConfig();
    this.config = cfgRow.config;
    this.configRevision = cfgRow.revision;

    this.recorder = new WickShadowRecorder({
      dbFile: recordingDbPath(this.dataDir),
      sinkFactory: deps.recordingSinkFactory,
      now: this.now,
      log: line => this.log(line),
    });
    this.recorder.syncConfigMeta(this.config);

    this.feed = deps.feed ?? new BinanceBookFeed({
      wsFactory: deps.wsFactory,
      now: this.now,
    });

    const scannerVenues: Partial<Record<CatchVenueId, ScannerVenueApi>> = {};
    for (const venue of CATCH_VENUES) {
      const adapter = this.adapters[venue];
      if (adapter) scannerVenues[venue] = adapter;
    }

    this.scanner = deps.scanner ?? new UniverseScanner({
      venues: scannerVenues,
      fetchImpl: deps.fetchImpl,
      now: this.now,
      timeoutMs: deps.scannerTimeoutMs,
      binanceBaseUrl: deps.binanceBaseUrl,
      l205Check: deps.l205Check ?? (async () => ({ blockedFor: () => null, blockedSymbols: [] })),
    });

    this.hedger = new WickHedger({
      assertCredentialsIntact: () => this.assertCredentialsIntact(),
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      feed: this.feed,
      store: this.store,
      getRules: (venue, symbol) => this.resolveRules(venue, symbol),
      sharedBinance: () => this.sharesLiveBinance(this.status === 'running' ? this.config : null),
      onFillOpened: (venue, symbol) => {
        if (this.mode === 'shadow') this.shadowPositionKeys.add(venueSymbolKey(venue, symbol));
        this.requestFastWake();
      },
      onPositionRepriced: () => this.onStateChange(),
      onRecordEvent: ev => this.recorder.recordEvent(ev),
      onHaltRequired: (reason, posId) => {
        this.log(`对冲触发异常停机 (${posId})：${reason}`);
        this.enterHalted(reason);
      },
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'cex-wick-fault' : 'cex-wick-progress', text),
      now: this.now,
    });

    this.unwinder = new WickUnwinder({
      assertCredentialsIntact: () => this.assertCredentialsIntact(),
      adapters: this.adapters,
      binance: this.binance,
      hedger: this.hedger,
      feed: this.feed,
      getVenueBook: (venue, symbol, maxAgeMs) => this.venueRuntimes.get(venue)?.publicFeed.getBook(symbol, maxAgeMs) ?? null,
      store: this.store,
      getUniverseEntry: (venue, symbol) => this.universeByKey.get(venueSymbolKey(venue, symbol)),
      onPositionClosed: pos => {
        this.nakedSince.delete(pos.id);
        this.shadowPositionKeys.delete(venueSymbolKey(pos.venue, pos.symbol));
        if (pos.mode === 'live') {
          this.releaseLeverageAfterPositionClose(pos.venue, pos.symbol);
          this.triggerFastBalanceRefresh(this.stopCtrl.signal);
        }
        this.checkConsecutiveLossesAndLimit(pos.mode);
        this.onStateChange();
      },
      onRecordEvent: ev => this.recorder.recordEvent(ev),
      onHaltRequired: (reason, posId) => {
        this.log(`平仓触发异常停机 (${posId})：${reason}`);
        this.enterHalted(reason);
      },
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'cex-wick-fault' : 'cex-wick-progress', text),
      now: this.now,
    });

    for (const venue of CATCH_VENUES) {
      const adapter = this.adapters[venue];
      if (!adapter) continue;

      const quoter = new WickQuoter({
        assertCredentialsIntact: () => this.assertCredentialsIntact(),
        venue,
        adapter,
        feed: this.feed,
        getVenueBook: (sym, maxAgeMs) => this.venueRuntimes.get(venue)?.publicFeed.getBook(sym, maxAgeMs) ?? null,
        store: this.store,
        onFill: fill => {
          if (this.dbClosed) return;
          if (this.status === 'shadow' && fill.mode === 'live') {
            this.enterHalted(`影子模式期间检测到 ${venue.toUpperCase()} 实盘成交（${fill.clientOrderId}），已强制停机并拦截实盘对冲`);
            return;
          }
          if (fill.mode === 'live' && (this.isHalted() || this.haltReason !== null || this.status === 'draining' || this.stopping)) {
            // Live fills are still hedged for safety even if halting/draining unless DB is closed.
          }
          this.requestFastWake();
          void this.hedger.handleCatchFill(fill, this.config, this.stopCtrl.signal).then(() => {
            if (!this.dbClosed) {
              this.syncFeedSubscriptions();
              this.onStateChange();
            }
          }).catch(err => {
            this.log(`${venue.toUpperCase()} 对冲队列异常：${sanitizeErrorText(err)}`);
          });
        },
        onRecordEvent: ev => this.recorder.recordEvent(ev),
        onHaltRequired: reason => this.enterHalted(reason),
        canCancelAllOnSymbol: sym => !this.hasOpenPositionOn(venue, sym),
        onInsufficientMargin: () => this.onVenueInsufficientMargin(venue),
        onBudgetTrimSettled: () => {
          if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
            this.triggerFastBalanceRefresh(this.stopCtrl.signal);
          }
        },
        onSlotReleased: () => {
          this.releaseUnneededClaims();
        },
        now: this.now,
      });

      const stateMeta = (sym: string): WickRecordingStateMeta => {
        const entry = this.universeByKey.get(venueSymbolKey(venue, sym));
        const cool = quoter.getMomentumCoolUntil(sym);
        return {
          cooling: cool !== null && this.now() < cool,
          basisPaused: entry ? quoter.isBasisPaused(entry, this.config, this.universe.scannedAt) : false,
          fundingPaused: Boolean(entry?.fundingPaused),
          hasPosition: this.hasOpenPositionOn(venue, sym),
        };
      };

      const publicFeed = deps.publicFeeds?.[venue] ?? adapter.createPublicFeed({
        log: line => this.log(line),
        onBookTick: tick => {
          if (this.dbClosed || (this.status !== 'running' && this.status !== 'shadow')) return;
          const rt = this.venueRuntimes.get(venue);
          quoter.handleVenueBookTicker(tick, this.config);
          if (this.status === 'shadow') {
            const bin = this.feed.getBook(tick.symbol, this.config.symbolBookFreshnessMs);
            const entry = this.universeByKey.get(venueSymbolKey(venue, tick.symbol));
            const ema = quoter.getEmaBasisMap().get(tick.symbol) ?? entry?.emaBasisBps ?? 0;
            this.recorder.recordVenueBook(tick, bin, ema, () => stateMeta(tick.symbol));
          }
          void rt;
        },
        onTrade: trade => {
          if (this.dbClosed) return;
          if (this.status === 'shadow') {
            const bin = this.feed.getBook(trade.symbol, this.config.symbolBookFreshnessMs);
            const entry = this.universeByKey.get(venueSymbolKey(venue, trade.symbol));
            const ema = quoter.getEmaBasisMap().get(trade.symbol) ?? entry?.emaBasisBps ?? 0;
            this.recorder.recordVenueTrade(trade, bin, ema, () => stateMeta(trade.symbol));
          }
          const allowShadow = this.status === 'shadow' && this.mode === 'shadow' && this.config.venues[venue].enabled && !this.binanceOutageGuarded && !this.venueOutageBlocked(venue);
          if (this.mode === 'shadow' && (this.status === 'shadow' || this.status === 'paused')) {
            this.unwinder.handleShadowVenueTrade(trade, this.config, this.stopCtrl.signal);
          }
          quoter.handleVenueTrade(trade, this.mode, allowShadow);
        },
      });

      const privateStream = this.observeOnly
        ? null
        : (deps.privateStreams?.[venue] ?? (adapter.createPrivateStream ? adapter.createPrivateStream({
            log: line => this.log(line),
            onState: (connected, reason) => {
              const rt = this.venueRuntimes.get(venue);
              if (!rt) return;
              rt.streamHealthy = connected;
              if (!connected && reason && this.mode === 'live' && this.status === 'running') {
                this.log(`${venue.toUpperCase()} 私有流断开：${reason}`);
              }
              this.onStateChange();
            },
          }) : null));

      this.venueRuntimes.set(venue, {
        venue,
        adapter,
        publicFeed,
        privateStream,
        quoter,
        unsubOrders: null,
        streamHealthy: deps.isVenueStreamHealthy ? deps.isVenueStreamHealthy(venue) : false,
        wsOutageGuarded: false,
        streamStableSince: null,
        streamWarmupUntil: null,
        marginGuarded: false,
        availableUsd: null,
        marginUsd: null,
        freeRatio: null,
        balanceUpdatedAt: null,
        balanceRequested: 0,
        balanceApplied: 0,
        venuePositionIMUsd: null,
        venueOpenOrderIMUsd: null,
        quoteMarginFactor: 1,
        snapRetainCapUsd: null,
        lastBudgetTrimAt: 0,
        otherMarginDragUsd: 0,
        pausedReason: null,
      });
    }

    this.feed.setOnTick((tick, momentum) => {
      if (this.dbClosed) return;
      if (this.status === 'shadow') {
        this.recorder.recordBinanceBook(tick, momentum);
      }
      if (this.status !== 'running' && this.status !== 'shadow') return;
      for (const rt of this.venueRuntimes.values()) {
        rt.quoter.handleBookTick(tick, momentum, this.config, this.mode, this.canVenueQuote(rt), this.stopCtrl.signal);
      }
    });
  }

  private resolveRules(venue: CatchVenueId, symbol: string): SymbolContractRules | undefined {
    return this.universeByKey.get(venueSymbolKey(venue, symbol))?.rules;
  }

  private hasOpenPositionOn(venue: CatchVenueId, symbol: string): boolean {
    if (this.dbClosed) return false;
    return this.store.listActivePositions().some(p => p.venue === venue && p.symbol === symbol);
  }

  private venueOutageBlocked(rtOrVenue: VenueRuntime | CatchVenueId): boolean {
    const rt = typeof rtOrVenue === 'string' ? this.venueRuntimes.get(rtOrVenue) : rtOrVenue;
    if (!rt) return true;
    return rt.wsOutageGuarded;
  }

  private canVenueQuote(rt: VenueRuntime): boolean {
    if (this.stopping || this.dbClosed) return false;
    if (this.status !== 'running' && this.status !== 'shadow') return false;
    if (!this.config.venues[rt.venue].enabled) return false;
    if (this.binanceOutageGuarded || rt.wsOutageGuarded) return false;
    if (this.lossCooldownUntil !== null && this.now() < this.lossCooldownUntil) return false;
    if (this.mode === 'live' && rt.marginGuarded) return false;
    return true;
  }

  private syncFeedSubscriptions(): void {
    if (this.dbClosed) return;
    const allPos = this.store.listActivePositions();
    const binanceSymbols = new Set<string>(['BTCUSDT']);
    const recordingKeys: VenueSymbolKey[] = [];

    for (const [venue, rt] of this.venueRuntimes.entries()) {
      const syms = new Set<string>();
      const enabled = this.config.venues[venue].enabled && (this.status === 'running' || this.status === 'shadow');
      if (enabled) {
        for (const u of this.universe.active) {
          if (u.venue === venue) {
            syms.add(u.symbol);
            binanceSymbols.add(u.symbol);
            recordingKeys.push(u.venueKey);
          }
        }
      }
      for (const pos of allPos) {
        if (pos.venue === venue) {
          syms.add(pos.symbol);
          binanceSymbols.add(pos.symbol);
          recordingKeys.push(venueSymbolKey(venue, pos.symbol));
        }
      }
      for (const s of rt.quoter.activeSlotSymbols()) {
        syms.add(s);
        binanceSymbols.add(s);
      }
      const list = [...syms];
      rt.publicFeed.setSymbols(list);
      if (list.length > 0 && (this.status === 'running' || this.status === 'shadow' || allPos.some(p => p.venue === venue))) {
        rt.publicFeed.start();
      }
    }

    this.feed.setSymbols([...binanceSymbols]);
    if (this.status === 'running' || this.status === 'shadow' || allPos.length > 0) {
      this.feed.start();
    }
    this.recorder.syncSymbols(recordingKeys);
  }

  private startLivePrivateStreams(): void {
    for (const rt of this.venueRuntimes.values()) {
      rt.privateStream?.start();
    }
  }

  private stopLivePrivateStreams(): void {
    for (const rt of this.venueRuntimes.values()) {
      rt.privateStream?.stop();
    }
  }

  private stopAllVenuePublicFeeds(): void {
    for (const rt of this.venueRuntimes.values()) {
      rt.publicFeed.stop();
    }
  }

  private enabledConfiguredVenues(config = this.config): VenueRuntime[] {
    const out: VenueRuntime[] = [];
    for (const venue of CATCH_VENUES) {
      const rt = this.venueRuntimes.get(venue);
      if (rt && config.venues[venue].enabled) out.push(rt);
    }
    return out;
  }

  private sharesLiveBinance(config: WickConfig | null): boolean {
    // Turning a venue off does not retire its open positions, orders, fills awaiting accounting or hedge requests.
    const venues = new Set(config ? this.enabledConfiguredVenues(config).map(rt => rt.venue) : []);
    if (venues.size > 1) return true;
    for (const row of this.store.listActivePositions('live')) venues.add(row.venue);
    for (const row of this.store.listActiveOrders('live')) venues.add(row.venue);
    for (const row of this.store.listUnaccountedOrders()) venues.add(row.venue);
    for (const row of this.store.listUnsettledHedges()) if (row.mode === 'live') venues.add(row.venue);
    if (this.mode === 'live') {
      for (const rt of this.venueRuntimes.values()) {
        if (rt.quoter.activeSlotSymbols().size) venues.add(rt.venue);
      }
    }
    return venues.size > 1;
  }

  async initialize(signal: AbortSignal): Promise<void> {
    if (!this.initialization) {
      this.coldStartPhase = true;
      this.coldStartWsFills = 0;
      this.initialization = this.initializeInner(signal).finally(() => { this.coldStartPhase = false; });
    }
    return this.initialization;
  }

  private async initializeInner(signal: AbortSignal): Promise<void> {
    // Non-blocking read-only check of legacy aster-wick.sqlite (docs/cex-wick.md §2.3)
    this.legacyAsterNotice = inspectLegacyAsterWickDb(this.dataDir);
    if (this.legacyAsterNotice.unsettled) {
      const summary = this.legacyAsterNotice.reasons.join('；');
      this.log(`检测到旧 aster-wick.sqlite 存在未结清记录（仅供人工核对，已保留不自动迁移）：${summary}`);
      this.notifyAlert('cex-wick-fault', `【旧 Aster 接针账本待核对】${summary}（旧库已完整保留，未影响 CEX 接针启动）`);
    }

    const rawSaved = this.store.getRuntimeState();
    if (!this.allowAutoResume && rawSaved !== null) {
      this.store.clearRuntimeState();
    }
    const saved = this.allowAutoResume ? rawSaved : null;
    const identityMismatch = saved !== null && !this.identityMatches(saved);
    const effectiveSaved = identityMismatch ? null : saved;
    if (identityMismatch) {
      this.log('冷启动检测到持久化运行态与当前账户配置不一致，已忽略旧账户自动恢复意图');
    }

    if (this.observeOnly) {
      const at = this.now();
      for (const hedge of this.store.listUnsettledHedges()) {
        if (hedge.mode === 'shadow') {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: at, error: '冷启动清理未结影子对冲' });
        }
      }
      for (const ord of this.store.listActiveOrders('shadow')) {
        this.markOrderClosedSafe(ord.clientOrderId, 'canceled');
      }
      const leftoverLive = this.store.listActivePositions('live').length > 0
        || this.store.listActiveOrders('live').length > 0
        || this.store.listUnaccountedOrders().length > 0
        || this.store.listUnsettledHedges().some(h => h.mode === 'live')
        || this.store.listAttentionPositions().some(p => p.mode === 'live');
      if (leftoverLive) {
        throw new ContractError(409, 'unsettled_live_ledger', '本地账本存在未结清实盘记录，禁止在免 API 观察模式下继续运行');
      }
      if (saved && (saved.desiredMode === 'live' || saved.desiredStatus === 'running')) {
        this.status = 'stopped';
        this.mode = 'shadow';
        this.pauseReason = null;
        this.haltReason = null;
        this.lossCooldownUntil = null;
        this.persistRuntimeState('stopped', { mode: 'shadow' });
        if (saved.desiredStatus !== 'stopped') {
          this.recoveryNotice = {
            kind: 'blocked',
            previousStatus: saved.desiredStatus,
            previousMode: saved.desiredMode,
            currentStatus: 'stopped',
            message: '停机前为实盘模式，当前处于免 API 观察模式，已拦截自动恢复并保持停止',
            at,
          };
        }
        return;
      }
      if (!effectiveSaved || effectiveSaved.desiredStatus === 'stopped') {
        this.status = 'stopped';
        this.mode = 'shadow';
        this.pauseReason = null;
        this.haltReason = null;
        this.lossCooldownUntil = null;
        if (identityMismatch) {
          this.persistRuntimeState('stopped', { mode: 'shadow' });
        }
        return;
      }
      if (effectiveSaved.desiredStatus === 'halted') {
        this.status = 'halted';
        this.mode = 'shadow';
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.haltReason = effectiveSaved.haltReason || '停机前处于异常停机状态，请人工核实后重新启动模拟盘';
        this.bumpSessionId();
        return;
      }
      if (effectiveSaved.desiredStatus === 'paused') {
        const allActivePositions = this.store.listActivePositions('shadow');
        this.status = 'paused';
        this.mode = 'shadow';
        this.haltReason = null;
        if (effectiveSaved.lossCooldownUntil !== null && at < effectiveSaved.lossCooldownUntil) {
          this.lossCooldownUntil = effectiveSaved.lossCooldownUntil;
          this.pauseReason = effectiveSaved.pauseReason ?? '服务重启后保持冷却暂停';
          this.lastScanAt = 0;
          void this.feed.warmIps();
          this.syncFeedSubscriptions();
          this.bumpSessionId();
          this.recoveryNotice = {
            kind: 'resumed',
            previousStatus: 'paused',
            previousMode: 'shadow',
            currentStatus: 'paused',
            message: '服务重启后继续保持冷却暂停，到期后将自动恢复影子观测',
            at,
          };
        } else {
          this.lossCooldownUntil = null;
          this.pauseReason = effectiveSaved.pauseReason ?? '服务重启后保持暂停开新单（在途持仓继续监控平仓）';
          if (allActivePositions.length > 0) {
            void this.feed.warmIps();
            this.syncFeedSubscriptions();
          }
          this.bumpSessionId();
          this.recoveryNotice = {
            kind: 'resumed',
            previousStatus: 'paused',
            previousMode: 'shadow',
            currentStatus: 'paused',
            message: '服务重启后已保持停机前的暂停开新单状态（在途持仓继续监控平仓）',
            at,
          };
        }
        return;
      }
      // Resume shadow in observeOnly mode
      this.status = 'shadow';
      this.mode = 'shadow';
      this.pauseReason = null;
      this.haltReason = null;
      this.lossCooldownUntil = null;
      this.binanceOutageGuarded = false;
      this.resetVenueStreamGuards(null);
      this.lastScanAt = 0;
      void this.feed.warmIps();
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState('shadow', { mode: 'shadow' });
      await this.recorder.startSession({
        sessionId: this.sessionId,
        reason: 'cold_start_resume',
        configRevision: this.configRevision,
        config: this.config,
        at,
      });
      this.recoveryNotice = {
        kind: 'resumed',
        previousStatus: effectiveSaved.desiredStatus,
        previousMode: 'shadow',
        currentStatus: 'shadow',
        message: '服务重启核验通过，已自动恢复免 API 观察模式（shadow）',
        at,
      };
      this.notifyAlert('cex-wick-progress', '【CEX 接针已自动恢复】服务重启核验通过，已恢复免 API 观察模式 (shadow)');
      return;
    }

    // L207: verify disk credentials BEFORE issuing any signed external calls
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      const preLivePositions = this.store.listActivePositions('live');
      const preLiveOrders = [
        ...this.store.listActiveOrders('live'),
        ...this.store.listUnaccountedOrders(),
        ...this.store.listUnsettledHedges().filter(h => h.mode === 'live'),
      ];
      const hadNonStoppedIntent = effectiveSaved !== null && effectiveSaved.desiredStatus !== 'stopped';
      if (hadNonStoppedIntent || preLivePositions.length > 0 || preLiveOrders.length > 0) {
        this.status = 'halted';
        this.mode = preLivePositions.length > 0 || preLiveOrders.length > 0 ? 'live' : (effectiveSaved?.desiredMode ?? 'live');
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.haltReason = '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
        this.bumpSessionId();
        this.persistRuntimeState('halted');
        if (effectiveSaved && effectiveSaved.desiredStatus !== 'stopped' && effectiveSaved.desiredStatus !== 'halted') {
          this.recoveryNotice = {
            kind: 'blocked',
            previousStatus: effectiveSaved.desiredStatus,
            previousMode: effectiveSaved.desiredMode,
            currentStatus: 'halted',
            message: `重启前为「${this.persistedLabel(effectiveSaved)}」，但凭据文件校验未通过，已拦截自动恢复并停机`,
            at: this.now(),
          };
        }
        this.notifyAlert('cex-wick-fault', `【CEX 接针凭据失效停机】${this.haltReason}`);
      } else {
        this.status = 'stopped';
      }
      return;
    }

    void this.feed.warmIps();

    const outstanding = this.store.listUnaccountedOrders()[0]
      ?? this.store.listActiveOrders('live')[0]
      ?? this.store.listActivePositions('live')[0]
      ?? this.store.listUnsettledHedges().find(h => h.mode === 'live');
    if (outstanding) await this.hedger.verifyBinanceAccount(outstanding.symbol, signal);
    if (signal.aborted || this.stopping) return;

    // 私有订阅可能同步送来停机期间的平仓成交。先冻结有反向旧仓的标的，仍照常记账和撤单。
    const held = this.opposingLiveSymbols();
    this.unwinder.holdLiveUnwinds(held);

    // P0-4: Real private order reports are ALWAYS hardcoded to mode='live'
    for (const [venue, rt] of this.venueRuntimes.entries()) {
      rt.unsubOrders = rt.adapter.subscribePrefixedOrders(rt.adapter.orderPrefix, report => {
        if (this.dbClosed || report.venue !== venue) return;
        if (this.coldStartPhase && !isZero(report.filledQuantity)) {
          this.coldStartWsFills++;
        }
        const role = roleOfCatchClientOrderId(venue, report.clientOrderId);
        if (role === 'unwind') {
          void this.unwinder.handleVenueUnwindUpdate(venue, report, this.config, this.stopCtrl.signal).catch(err => {
            if (!this.dbClosed) this.enterHalted(`${venue.toUpperCase()} 平仓单 ${report.clientOrderId} 待核对：${sanitizeErrorText(err)}`);
          });
        } else {
          try { rt.quoter.handleOrderUpdate(report, 'live', this.now()); }
          catch (err) { this.enterHalted(`${venue.toUpperCase()} 接针单 ${report.clientOrderId} 待核对：${sanitizeErrorText(err)}`); }
        }
      });
    }

    // 1. Verify unsettled Binance hedges
    const recovery = await this.hedger.recoverUnsettledHedges(signal).catch(error => {
      if (signal.aborted || this.stopping) return { checked: 0, resolved: 0, attentionCount: 0, requiresHalt: false };
      this.log(`冷启动对冲核验失败：${sanitizeErrorText(error)}`);
      return { checked: 0, resolved: 0, attentionCount: 1, requiresHalt: true };
    });
    if (signal.aborted || this.stopping) return;

    const wantsLiveResume = effectiveSaved !== null && (
      effectiveSaved.desiredStatus === 'running'
      || (effectiveSaved.desiredStatus === 'paused' && effectiveSaved.desiredMode === 'live' && effectiveSaved.lossCooldownUntil !== null)
    );

    // 2. Inspect and cancel orphan live orders across all configured venues
    const venueOpenChecks = await Promise.all(
      [...this.venueRuntimes.values()].map(async rt => {
        let check = await this.reconcileVenueOpenOrders(rt, signal, signal);
        if (!check.venueOpenReadOk && wantsLiveResume && !signal.aborted && !this.stopping) {
          if (!this.isCredentialsValid || this.isCredentialsValid()) {
            const retrySignal = anySignal([signal], this.preflightTimeoutMs);
            check = await this.reconcileVenueOpenOrders(rt, signal, retrySignal);
          }
        }
        return check;
      }),
    );
    if (signal.aborted || this.stopping) return;

    const venueOpenIds = new Set<string>();
    const venueOpenReadOkMap = new Map<CatchVenueId, boolean>();
    let orphanFillsDetected = 0;
    let unresolvedLiveOrders = 0;
    for (const res of venueOpenChecks) {
      venueOpenReadOkMap.set(res.venue, res.venueOpenReadOk);
      for (const id of res.venueOpenIds) venueOpenIds.add(id);
      orphanFillsDetected += res.orphanFillsDetected;
      unresolvedLiveOrders += res.unresolvedCount;
    }

    // 3. Reconcile DB active/unaccounted live orders missing from openOrders snapshot
    const pendingClosed = this.store.listUnaccountedOrders();
    const dbActive = [...this.store.listActiveOrders(), ...pendingClosed];
    for (const ord of dbActive) {
      if (ord.mode === 'shadow') {
        this.markOrderClosedSafe(ord.clientOrderId, 'canceled');
        continue;
      }
      if (venueOpenIds.has(`${ord.venue}:${ord.clientOrderId}`)) continue;
      if (!venueOpenReadOkMap.get(ord.venue)) {
        unresolvedLiveOrders++;
        continue;
      }
      if (this.isCredentialsValid && !this.isCredentialsValid()) {
        unresolvedLiveOrders++;
        break;
      }
      const rt = this.venueRuntimes.get(ord.venue);
      if (!rt) {
        unresolvedLiveOrders++;
        continue;
      }
      try {
        this.store.getOrder(ord.clientOrderId);
        if (await this.recoverStoredOrder(ord, signal)) {
          orphanFillsDetected++;
          if (ord.closedAt !== null) continue;
        }
        let queried = await rt.adapter.queryOrder(ord.symbol, ord.clientOrderId, { signal, orderId: ord.exchangeOrderId });
        if (queried) assertWickReport(queried, ord, ord.venue, ord.role, 'live');
        if (queried) {
          if (!isZero(queried.filledQuantity)) orphanFillsDetected++;
          await this.ingestColdStartOrder(queried, signal);
          if (!isTerminalOrderStatus(queried.status) && this.store.getOrder(ord.clientOrderId)?.closedAt === null) {
            try {
              const cancelRes = await rt.adapter.cancelOrder(ord.symbol, ord.clientOrderId, {
                signal, beforeSend: () => this.beforeCancel(ord.clientOrderId, ord.role), orderId: queried.orderId || ord.exchangeOrderId,
              });
              if ('missing' in cancelRes) {
                queried = await rt.adapter.queryOrder(ord.symbol, ord.clientOrderId, { signal, orderId: queried.orderId || ord.exchangeOrderId });
              } else {
                queried = cancelRes;
              }
              if (queried) assertWickReport(queried, this.store.getOrder(ord.clientOrderId) ?? ord, ord.venue, ord.role, 'live');
              if (queried) {
                if (!isZero(queried.filledQuantity)) orphanFillsDetected++;
                await this.ingestColdStartOrder(queried, signal);
              }
            } catch {
              unresolvedLiveOrders++;
              continue;
            }
          }
          if (this.store.getOrder(ord.clientOrderId)?.closedAt == null) unresolvedLiveOrders++;
        } else {
          unresolvedLiveOrders++;
        }
      } catch {
        unresolvedLiveOrders++;
      }
    }

    if (signal.aborted || this.stopping) return;

    const opposingRisk = await this.checkOpposingLiveHedges(held, signal);
    if (signal.aborted || this.stopping) return;
    const at = this.now();
    const activeLivePositions = this.store.listActivePositions('live');
    const activeLiveOrders = [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders()];
    const allActivePositions = this.store.listActivePositions();
    const attnCount = Math.max(recovery.attentionCount, this.store.listAttentionPositions().length);
    const unsettledHedgesCount = this.store.listUnsettledHedges().length;
    const inFlightHedgesCount = this.hedger.activeInFlightCount();
    const hedgingLiveCount = activeLivePositions.filter(p => p.status === 'hedging').length;

    // Priority 1: Severe reconciliation anomalies -> halted
    if (
      this.status === 'halted'
      || recovery.requiresHalt
      || attnCount > 0
      || unresolvedLiveOrders > 0
      || activeLiveOrders.length > 0
      || unsettledHedgesCount > 0
      || inFlightHedgesCount > 0
      || hedgingLiveCount > 0
    ) {
      const priorHaltReason = this.status === 'halted' ? this.haltReason : null;
      this.status = 'halted';
      this.mode = (
        activeLivePositions.length > 0
        || activeLiveOrders.length > 0
        || unresolvedLiveOrders > 0
        || unsettledHedgesCount > 0
        || inFlightHedgesCount > 0
      ) ? 'live' : (effectiveSaved?.desiredMode ?? 'live');
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.haltReason = priorHaltReason ?? opposingRisk
        ?? (attnCount > 0
          ? `冷启动恢复检测到 ${attnCount} 笔待人工核对仓位`
          : unsettledHedgesCount > 0 || inFlightHedgesCount > 0 || hedgingLiveCount > 0
            ? `冷启动检测到未结清或在途实盘对冲（${Math.max(unsettledHedgesCount, inFlightHedgesCount, hedgingLiveCount)} 笔），请人工核实后解除`
            : `冷启动存在 ${Math.max(unresolvedLiveOrders, activeLiveOrders.length)} 笔实盘遗留挂单无法确认终态，请核实后解除`);
      this.bumpSessionId();
      this.persistRuntimeState('halted');
      if (effectiveSaved && effectiveSaved.desiredStatus !== 'stopped' && effectiveSaved.desiredStatus !== 'halted') {
        this.recoveryNotice = {
          kind: 'blocked',
          previousStatus: effectiveSaved.desiredStatus,
          previousMode: effectiveSaved.desiredMode,
          currentStatus: 'halted',
          message: `重启前为「${this.persistedLabel(effectiveSaved)}」，但${this.haltReason}，已拦截自动恢复并停机`,
          at,
        };
      }
      if (!priorHaltReason) {
        this.notifyAlert('cex-wick-fault', `【CEX 接针冷启动停机】${this.haltReason}，已保持 halted 等待人工核实`);
      }
      return;
    }

    // Priority 2: L207 revoked/tampered credentials on disk
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      const hadNonStoppedIntent = effectiveSaved !== null && effectiveSaved.desiredStatus !== 'stopped';
      if (hadNonStoppedIntent || activeLivePositions.length > 0) {
        this.status = 'halted';
        this.mode = activeLivePositions.length > 0 ? 'live' : (effectiveSaved?.desiredMode ?? 'live');
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.haltReason = '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
        this.bumpSessionId();
        this.persistRuntimeState('halted');
        if (effectiveSaved && effectiveSaved.desiredStatus !== 'stopped' && effectiveSaved.desiredStatus !== 'halted') {
          this.recoveryNotice = {
            kind: 'blocked',
            previousStatus: effectiveSaved.desiredStatus,
            previousMode: effectiveSaved.desiredMode,
            currentStatus: 'halted',
            message: `重启前为「${this.persistedLabel(effectiveSaved)}」，但凭据文件校验未通过，已拦截自动恢复并停机`,
            at,
          };
        }
        this.notifyAlert('cex-wick-fault', `【CEX 接针凭据失效停机】${this.haltReason}`);
      } else {
        this.status = 'stopped';
      }
      return;
    }

    // Priority 3: halted before shutdown
    if (effectiveSaved?.desiredStatus === 'halted') {
      this.status = 'halted';
      this.mode = effectiveSaved.desiredMode;
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.haltReason = effectiveSaved.haltReason || '停机前处于异常停机状态，请人工核实后重新启动';
      this.bumpSessionId();
      return;
    }

    // Priority 4: Unexpected live fills accrued during downtime -> paused(live)
    const totalDowntimeFills = orphanFillsDetected + this.coldStartWsFills;
    if (totalDowntimeFills > 0) {
      this.status = 'paused';
      this.mode = 'live';
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = `冷启动补记停机窗口成交 ${totalDowntimeFills} 笔，已暂停开新单，请核实持仓`;
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState('paused');
      if (effectiveSaved && (effectiveSaved.desiredStatus === 'running' || effectiveSaved.desiredStatus === 'shadow' || effectiveSaved.lossCooldownUntil !== null)) {
        this.recoveryNotice = {
          kind: 'blocked',
          previousStatus: effectiveSaved.desiredStatus,
          previousMode: effectiveSaved.desiredMode,
          currentStatus: 'paused',
          message: `重启前为「${this.persistedLabel(effectiveSaved)}」，但${this.pauseReason}`,
          at,
        };
      }
      this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${this.pauseReason}`);
      return;
    }

    // Priority 5: No valid intent or intent was stopped
    if (!effectiveSaved || effectiveSaved.desiredStatus === 'stopped') {
      if (activeLivePositions.length > 0) {
        this.status = 'paused';
        this.mode = 'live';
        this.lossCooldownUntil = null;
        this.haltReason = null;
        this.pauseReason = '冷启动检测到在途实盘持仓，已暂停开新单，请确认是否继续运行或平仓';
        this.syncFeedSubscriptions();
        this.bumpSessionId();
        if (identityMismatch) {
          this.persistRuntimeState('paused');
          if (saved && saved.desiredStatus !== 'stopped' && saved.desiredStatus !== 'halted') {
            const msg = '检测到账户或对冲腿配置已变更，已忽略原账户运行态并因在途实盘持仓保持暂停开新单';
            this.recoveryNotice = {
              kind: 'blocked',
              previousStatus: saved.desiredStatus,
              previousMode: saved.desiredMode,
              currentStatus: 'paused',
              message: msg,
              at,
            };
            this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${msg}`);
          }
        }
      } else {
        this.status = 'stopped';
        this.mode = effectiveSaved?.desiredMode ?? 'shadow';
        this.pauseReason = null;
        this.haltReason = null;
        this.lossCooldownUntil = null;
        if (identityMismatch) {
          this.persistRuntimeState('stopped');
          if (saved && saved.desiredStatus !== 'stopped' && saved.desiredStatus !== 'halted') {
            const msg = '检测到账户或对冲腿配置已变更，已忽略原账户的运行状态并保持停止，请核对后手动启动';
            this.recoveryNotice = {
              kind: 'blocked',
              previousStatus: saved.desiredStatus,
              previousMode: saved.desiredMode,
              currentStatus: 'stopped',
              message: msg,
              at,
            };
            this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${msg}`);
          }
        }
      }
      return;
    }

    // Priority 6: Manual pause
    if (effectiveSaved.desiredStatus === 'paused' && effectiveSaved.lossCooldownUntil === null) {
      const forcedLive = activeLivePositions.length > 0 && effectiveSaved.desiredMode !== 'live';
      this.status = 'paused';
      this.mode = forcedLive ? 'live' : effectiveSaved.desiredMode;
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = effectiveSaved.pauseReason ?? '服务重启后保持暂停开新单（在途持仓继续监控平仓）';
      if (allActivePositions.length > 0) this.syncFeedSubscriptions();
      this.bumpSessionId();
      if (forcedLive) this.persistRuntimeState('paused');
      this.recoveryNotice = {
        kind: 'resumed',
        previousStatus: 'paused',
        previousMode: effectiveSaved.desiredMode,
        currentStatus: 'paused',
        message: '服务重启后已保持停机前的暂停开新单状态（在途持仓继续监控平仓）',
        at,
      };
      return;
    }

    // Priority 7: Loss-cooldown pause still active
    if (effectiveSaved.desiredStatus === 'paused' && effectiveSaved.lossCooldownUntil !== null && at < effectiveSaved.lossCooldownUntil) {
      if (effectiveSaved.desiredMode === 'live') {
        const preLiveFp = livePositionFingerprint(activeLivePositions);
        const preWsFills = this.coldStartWsFills;
        const preflight = await this.checkLiveColdStartGate(signal, venueOpenReadOkMap);
        if (signal.aborted || this.stopping) return;
        if (this.interceptLateColdStartAnomaly(effectiveSaved, preLiveFp, preWsFills)) return;
        if (!preflight.ok) {
          this.handleLiveColdStartBlocked(effectiveSaved, preflight.reason, this.store.listActivePositions('live'), preflight.credentialsRevoked);
          return;
        }
        this.applyVenueBalances(preflight.balances);
        this.status = 'paused';
        this.mode = 'live';
        this.haltReason = null;
        this.lossCooldownUntil = effectiveSaved.lossCooldownUntil;
        this.pauseReason = effectiveSaved.pauseReason ?? '连亏暂停冷却中，到期后将自动恢复实盘';
        this.binanceOutageGuarded = false;
        this.resetVenueStreamGuards(this.now() + this.venueStreamWarmupMs);
        this.lastScanAt = 0;
        this.startLivePrivateStreams();
        this.syncFeedSubscriptions();
        this.bumpSessionId();
        this.recoveryNotice = {
          kind: 'resumed',
          previousStatus: 'paused',
          previousMode: 'live',
          currentStatus: 'paused',
          message: '服务重启核验通过，仍在连亏冷却暂停期，到期后将自动恢复实盘',
          at: this.now(),
        };
        this.notifyAlert('cex-wick-progress', '【CEX 接针重启已恢复】服务重启核验通过，继续保持连亏冷却暂停，到期后自动恢复实盘');
        return;
      }
      if (activeLivePositions.length > 0 || activeLiveOrders.length > 0) {
        this.blockShadowDueToLiveOpen(effectiveSaved, activeLivePositions, at);
        return;
      }
      this.status = 'paused';
      this.mode = 'shadow';
      this.haltReason = null;
      this.lossCooldownUntil = effectiveSaved.lossCooldownUntil;
      this.pauseReason = effectiveSaved.pauseReason ?? '服务重启后保持冷却暂停';
      this.lastScanAt = 0;
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.recoveryNotice = {
        kind: 'resumed',
        previousStatus: 'paused',
        previousMode: 'shadow',
        currentStatus: 'paused',
        message: '服务重启后继续保持冷却暂停，到期后将自动恢复影子观测',
        at,
      };
      return;
    }

    // Priority 8 & 9: Resume shadow or live
    const resumeTargetMode: WickMode = effectiveSaved.desiredStatus === 'shadow'
      ? 'shadow'
      : effectiveSaved.desiredStatus === 'running'
        ? 'live'
        : effectiveSaved.desiredMode;

    if (resumeTargetMode === 'shadow') {
      if (activeLivePositions.length > 0 || activeLiveOrders.length > 0) {
        this.blockShadowDueToLiveOpen(effectiveSaved, activeLivePositions, at);
        return;
      }
      this.status = 'shadow';
      this.mode = 'shadow';
      this.pauseReason = null;
      this.haltReason = null;
      this.lossCooldownUntil = null;
      this.binanceOutageGuarded = false;
      this.resetVenueStreamGuards(null);
      this.lastScanAt = 0;
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState('shadow');
      await this.recorder.startSession({
        sessionId: this.sessionId,
        reason: 'cold_start_resume',
        configRevision: this.configRevision,
        config: this.config,
        at,
      });
      this.recoveryNotice = {
        kind: 'resumed',
        previousStatus: effectiveSaved.desiredStatus,
        previousMode: effectiveSaved.desiredMode,
        currentStatus: 'shadow',
        message: '服务重启核验通过，已自动恢复影子观测（shadow）',
        at,
      };
      this.notifyAlert('cex-wick-progress', '【CEX 接针已自动恢复】服务重启核验通过，已恢复影子观测 (shadow)');
      return;
    }

    // Priority 9: Resume live running
    const preLiveFp = livePositionFingerprint(activeLivePositions);
    const preWsFills = this.coldStartWsFills;
    const preflight = await this.checkLiveColdStartGate(signal, venueOpenReadOkMap);
    if (signal.aborted || this.stopping) return;
    if (this.interceptLateColdStartAnomaly(effectiveSaved, preLiveFp, preWsFills)) return;
    if (!preflight.ok) {
      this.handleLiveColdStartBlocked(effectiveSaved, preflight.reason, this.store.listActivePositions('live'), preflight.credentialsRevoked);
      return;
    }

    if (this.l205Claims) {
      const denied = await this.requestClaims(this.universe.active.map(u => u.venueKey), 'autoResume', signal);
      if (signal.aborted || this.stopping) return;
      this.applyClaimDenials(denied);
    }
    this.applyVenueBalances(preflight.balances);
    this.status = 'running';
    this.mode = 'live';
    this.pauseReason = null;
    this.haltReason = null;
    this.lossCooldownUntil = null;
    this.binanceOutageGuarded = false;
    this.resetVenueStreamGuards(this.now() + this.venueStreamWarmupMs);
    this.lastScanAt = 0;
    this.startLivePrivateStreams();
    this.syncFeedSubscriptions();
    this.bumpSessionId();
    this.persistRuntimeState('running');
    this.recoveryNotice = {
      kind: 'resumed',
      previousStatus: effectiveSaved.desiredStatus,
      previousMode: effectiveSaved.desiredMode,
      currentStatus: 'running',
      message: '服务重启核验与实盘预检全部通过，已自动恢复实盘运行（live）',
      at: this.now(),
    };
    this.notifyAlert('cex-wick-progress', '【CEX 接针已自动恢复】服务重启核验与实盘预检通过，已恢复实盘运行 (live)');
  }

  private resetVenueStreamGuards(warmupUntil: number | null): void {
    for (const rt of this.venueRuntimes.values()) {
      rt.wsOutageGuarded = false;
      rt.streamWarmupUntil = warmupUntil;
      rt.pausedReason = null;
    }
  }

  private interceptLateColdStartAnomaly(
    saved: WickRuntimeStateRecord,
    preLiveFingerprint: string,
    preWsFills: number,
  ): boolean {
    const at = this.now();
    if (this.status === 'halted') {
      const reason = this.haltReason || '冷启动预检期间触发异常停机';
      this.mode = 'live';
      this.haltReason = reason;
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.bumpSessionId();
      this.persistRuntimeState('halted');
      this.recoveryNotice = {
        kind: 'blocked',
        previousStatus: saved.desiredStatus,
        previousMode: saved.desiredMode,
        currentStatus: 'halted',
        message: `重启前为「${this.persistedLabel(saved)}」，但预检期间触发停机（${reason}），已拦截自动恢复`,
        at,
      };
      return true;
    }
    const attn = this.store.listAttentionPositions();
    const liveOrders = this.store.listActiveOrders('live');
    const latestLivePos = this.store.listActivePositions('live');
    const unsettledHedges = this.store.listUnsettledHedges().length;
    const inFlightHedges = this.hedger.activeInFlightCount();
    const hedgingPos = latestLivePos.filter(p => p.status === 'hedging').length;
    if (attn.length > 0 || liveOrders.length > 0 || unsettledHedges > 0 || inFlightHedges > 0 || hedgingPos > 0) {
      const reason = attn.length > 0
        ? `冷启动预检期间检测到 ${attn.length} 笔待人工核对仓位`
        : unsettledHedges > 0 || inFlightHedges > 0 || hedgingPos > 0
          ? `冷启动预检期间检测到未结清或在途实盘对冲（${Math.max(unsettledHedges, inFlightHedges, hedgingPos)} 笔）`
          : `冷启动预检期间检测到 ${liveOrders.length} 笔未终结实盘挂单`;
      this.mode = 'live';
      this.enterHalted(reason);
      this.bumpSessionId();
      this.recoveryNotice = {
        kind: 'blocked',
        previousStatus: saved.desiredStatus,
        previousMode: saved.desiredMode,
        currentStatus: 'halted',
        message: `重启前为「${this.persistedLabel(saved)}」，但${reason}，已拦截自动恢复并停机`,
        at,
      };
      this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${reason}，已停机等待人工核实`);
      return true;
    }
    if (livePositionFingerprint(latestLivePos) !== preLiveFingerprint || this.coldStartWsFills > preWsFills) {
      const today = this.todayStatsFor('live', at);
      if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
        const reason = `冷启动预检期间发生实盘成交且当日累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}`;
        this.mode = 'live';
        this.enterHalted(reason);
        this.bumpSessionId();
        this.recoveryNotice = {
          kind: 'blocked',
          previousStatus: saved.desiredStatus,
          previousMode: saved.desiredMode,
          currentStatus: 'halted',
          message: `重启前为「${this.persistedLabel(saved)}」，但${reason}，已拦截自动恢复并停机`,
          at,
        };
        this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${reason}`);
        return true;
      }
      const reason = '冷启动预检期间检测到实盘成交或持仓变更，已暂停开新单等待人工核实';
      this.status = 'paused';
      this.mode = 'live';
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = reason;
      if (latestLivePos.length > 0) this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState('paused');
      this.recoveryNotice = {
        kind: 'blocked',
        previousStatus: saved.desiredStatus,
        previousMode: saved.desiredMode,
        currentStatus: 'paused',
        message: `重启前为「${this.persistedLabel(saved)}」，但${reason}`,
        at,
      };
      this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${reason}`);
      return true;
    }
    return false;
  }

  private async reconcileVenueOpenOrders(rt: VenueRuntime, signal: AbortSignal, openReadSignal: AbortSignal): Promise<{
    venue: CatchVenueId;
    venueOpenIds: Set<string>;
    venueOpenReadOk: boolean;
    orphanFillsDetected: number;
    unresolvedCount: number;
  }> {
    const venueOpenIds = new Set<string>();
    let venueOpenReadOk = false;
    let orphanFillsDetected = 0;
    let unresolvedCount = 0;
    try {
      const openOrders = await rt.adapter.allOpenOrdersDetailed({ signal: openReadSignal });
      venueOpenReadOk = true;
      const orphans = openOrders.filter(o => o.clientOrderId.startsWith(rt.adapter.orderPrefix));
      for (const orphan of orphans) {
        if (signal.aborted || this.stopping) break;
        if (this.isCredentialsValid && !this.isCredentialsValid()) {
          unresolvedCount++;
          break;
        }
        venueOpenIds.add(`${rt.venue}:${orphan.clientOrderId}`);
        try {
          const existing = this.store.getOrder(orphan.clientOrderId);
          const role = roleOfCatchClientOrderId(rt.venue, orphan.clientOrderId);
          if (!role) continue;
          assertWickReport(orphan, existing, rt.venue, role, 'live');
          if (existing) rt.quoter.observeOpenOrder(orphan, existing);
          else this.store.upsertOrder(mergeOrderMonotonic(null, {
            clientOrderId: orphan.clientOrderId, exchangeOrderId: orphan.orderId, venue: rt.venue, mode: 'live',
            role, symbol: orphan.symbol, side: orphan.side,
            tier: 1, price: orphan.price ?? '0', qty: orphan.quantity, filledQty: orphan.filledQuantity, avgPrice: null,
            feeUsd: null,
            anchorPrice: orphan.price ?? '0', targetBps: 0,
            statusAt: orphan.updateTime ?? null, status: orphan.status, positionId: null,
            createdAt: this.now(), updatedAt: this.now(), closedAt: null,
          }));
          const cancelRes = await rt.adapter.cancelOrder(orphan.symbol, orphan.clientOrderId, {
            signal, beforeSend: () => this.beforeCancel(orphan.clientOrderId, role), orderId: orphan.orderId,
          });
          let finalRep: VenueOrderReport | null = null;
          if ('missing' in cancelRes) {
            finalRep = await rt.adapter.queryOrder(orphan.symbol, orphan.clientOrderId, { signal, orderId: orphan.orderId });
          } else {
            finalRep = cancelRes;
          }
          if (finalRep) assertWickReport(finalRep, this.store.getOrder(orphan.clientOrderId), rt.venue, role, 'live');
          if (finalRep) {
            if (!isZero(finalRep.filledQuantity)) orphanFillsDetected++;
            await this.ingestColdStartOrder(finalRep, signal);
          }
          if (this.store.getOrder(orphan.clientOrderId)?.closedAt == null) unresolvedCount++;
        } catch (err) {
          if (signal.aborted || this.stopping) break;
          unresolvedCount++;
          this.log(`冷启动撤回或核查 ${rt.venue.toUpperCase()} 遗留挂单 ${orphan.clientOrderId} 失败：${sanitizeErrorText(err)}`);
        }
      }
      if (orphans.length > 0) this.log(`冷启动核查并清理 ${rt.venue.toUpperCase()} 遗留挂单 ${orphans.length} 笔（未确认终态 ${unresolvedCount} 笔）`);
    } catch (error) {
      if (signal.aborted || this.stopping) {
        return { venue: rt.venue, venueOpenIds, venueOpenReadOk, orphanFillsDetected, unresolvedCount };
      }
      this.log(`冷启动读取 ${rt.venue.toUpperCase()} 遗留挂单失败：${sanitizeErrorText(error)}`);
    }
    return { venue: rt.venue, venueOpenIds, venueOpenReadOk, orphanFillsDetected, unresolvedCount };
  }

  private bumpSessionId(): void {
    this.sessionSeq++;
    this.sessionId = `cw-s-${this.sessionSeq}-${this.now()}`;
    this.readGeneration++;
  }

  private identityMatches(saved: WickRuntimeStateRecord): boolean {
    if (this.observeOnly) {
      return saved.binanceSource === 'none'
        && saved.binanceAccountId === ''
        && !saved.gateAccountId
        && !saved.bitgetAccountId;
    }
    const gateMatch = (saved.gateAccountId ?? '') === (this.gateAccountId ?? '')
      && (!this.gateAccountId || saved.gateSource === this.gateSource);
    const bitgetMatch = (saved.bitgetAccountId ?? '') === (this.bitgetAccountId ?? '')
      && (!this.bitgetAccountId || saved.bitgetSource === this.bitgetSource);
    return gateMatch
      && bitgetMatch
      && saved.binanceSource === this.binanceSource
      && saved.binanceAccountId === (this.binanceBinding?.accountId ?? '');
  }

  private persistedLabel(saved: Pick<WickRuntimeStateRecord, 'desiredStatus' | 'desiredMode' | 'lossCooldownUntil'>): string {
    if (saved.desiredStatus === 'running') return '实盘运行';
    if (saved.desiredStatus === 'shadow') return '影子观测';
    if (saved.desiredStatus === 'paused') return saved.lossCooldownUntil !== null ? '连亏冷却暂停' : '暂停开新单';
    if (saved.desiredStatus === 'halted') return '异常停机';
    return '已停止';
  }

  private persistRuntimeState(
    desiredStatus: WickPersistedStatus,
    overrides?: { mode?: WickMode; pauseReason?: string | null; haltReason?: string | null; lossCooldownUntil?: number | null },
  ): void {
    if (this.dbClosed) return;
    this.store.saveRuntimeState({
      desiredStatus,
      desiredMode: overrides?.mode ?? this.mode,
      gateAccountId: this.gateAccountId,
      gateSource: this.gateSource,
      bitgetAccountId: this.bitgetAccountId,
      bitgetSource: this.bitgetSource,
      binanceSource: this.binanceSource,
      binanceAccountId: this.binanceBinding?.accountId ?? '',
      pauseReason: overrides && 'pauseReason' in overrides ? (overrides.pauseReason ?? null) : (desiredStatus === 'paused' ? this.pauseReason : null),
      haltReason: overrides && 'haltReason' in overrides ? (overrides.haltReason ?? null) : (desiredStatus === 'halted' ? this.haltReason : null),
      lossCooldownUntil: overrides && 'lossCooldownUntil' in overrides ? (overrides.lossCooldownUntil ?? null) : (desiredStatus === 'paused' ? this.lossCooldownUntil : null),
      updatedAt: this.now(),
    });
  }

  private opposingLiveSymbols(): Set<string> {
    const positions = this.store.listActivePositions('live');
    const unsettled = new Set(this.store.listUnsettledHedges().filter(h => h.mode === 'live' && h.role === 'hedge').map(h => h.positionId));
    const exposed = (p: WickPositionRecord) => cmp(p.binanceQty, p.binanceClosedQty) > 0 || unsettled.has(p.id);
    return new Set(positions.filter(p => positions.some(other =>
      p.symbol === other.symbol && p.venue !== other.venue && p.direction !== other.direction
      && exposed(p) && exposed(other),
    )).map(p => p.symbol));
  }

  /** Paused engines still unwind positions. Old one-way ledgers may claim independent opposing legs that no longer exist. */
  private async checkOpposingLiveHedges(held: Set<string>, signal: AbortSignal): Promise<string | null> {
    const symbols = [...new Set([...held, ...this.opposingLiveSymbols()])];
    if (!symbols.length) return null;
    this.unwinder.holdLiveUnwinds(symbols);
    const positions = this.store.listActivePositions('live');
    const readSignal = anySignal([signal], this.preflightTimeoutMs);
    const snapshot = this.binanceBinding && (!this.isCredentialsValid || this.isCredentialsValid())
      ? await this.binance.account(this.binanceBinding, symbols, { signal: readSignal }).catch(() => null)
      : null;
    let blocked: string | null = null;
    for (const symbol of symbols) {
      if (this.stopping || signal.aborted) return blocked;
      const group = this.store.listActivePositions('live').filter(p => p.symbol === symbol);
      const expected = { long: '0', short: '0' };
      for (const p of group) {
        const side = p.direction === 'long_catch' ? 'short' : 'long';
        expected[side] = add(expected[side], sub(p.binanceQty, p.binanceClosedQty));
      }
      if (snapshot?.venue === 'binance' && snapshot.accountId === this.binanceBinding?.accountId
        && snapshot.positionModes?.[symbol] === 'hedge'
        && (!this.isCredentialsValid || this.isCredentialsValid())
        && !this.store.listUnsettledHedges().some(h => h.mode === 'live' && h.symbol === symbol)
        && livePositionFingerprint(group) === livePositionFingerprint(positions.filter(p => p.symbol === symbol))
        && (['long', 'short'] as const).every(side =>
          cmp(snapshot.positions.find(p => p.symbol === symbol && p.side === side)?.quantity ?? '0', expected[side]) === 0)) {
        await this.unwinder.finishLiveVerification(symbol, true, this.config, signal);
        continue;
      }
      const reason = `Binance ${symbol} 未核实双向持仓与双所反向对冲账本一致（应有多 ${expected.long}、空 ${expected.short}），请核对双腿后处理`;
      this.store.tx(() => {
        for (const pos of group) {
          if (pos.status === 'attention') continue;
          this.store.upsertPosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
        }
      });
      await this.unwinder.finishLiveVerification(symbol, false, this.config, signal);
      blocked ??= reason;
    }
    return blocked;
  }

  private async runLivePreflight(
    signal: AbortSignal, afterAwait?: () => void, config = this.config,
  ): Promise<VenueBalanceReads> {
    if (this.observeOnly || !this.binanceBinding) {
      throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，请先配置 Gate / Bitget 与 Binance 实盘账户凭据后再启动实盘');
    }
    const enabled = this.enabledConfiguredVenues(config);
    if (enabled.length === 0) {
      throw new ContractError(400, 'no_venue_enabled', 'Gate 和 Bitget 接针开关均已关闭或未配置账户，请至少启用一个已配场馆后再启动实盘');
    }
    const out: VenueBalanceReads = {};
    for (const rt of enabled) {
      const posMode = await rt.adapter.getPositionMode({ signal });
      afterAwait?.();
      if (posMode !== 'one-way') {
        throw new ContractError(409, 'position_mode_mismatch', `${rt.venue.toUpperCase()} 账户当前为双向持仓模式，请先切换为单向持仓（One-Way）后再启动实盘`);
      }
      const read = await this.readVenueBalance(rt, signal);
      afterAwait?.();
      // 现有场馆仍在报价，不能等整批预检通过才保护。候选场馆待配置提交后再用新阈值。
      if (this.mode === 'live' && this.config.venues[rt.venue].enabled) this.applySingleVenueBalance(rt, read);
      else out[rt.venue] = read;
      if (!read.balance.canTrade) {
        throw new ContractError(409, 'account_cannot_trade', `${rt.venue.toUpperCase()} 账户当前不可交易`);
      }
    }
    if (this.binanceSource === 'dedicated' && this.binance.preflight) {
      await this.binance.preflight(this.binanceBinding, { signal });
      afterAwait?.();
    }
    await this.hedger.verifyBinanceAccount('BTCUSDT', signal);
    afterAwait?.();
    if (this.sharesLiveBinance(config)) {
      await verifySharedBinanceMode(this.binance, this.binanceBinding, signal);
      afterAwait?.();
    }
    return out;
  }

  private assertCredentialsIntact(): void {
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      throw new ContractError(409, 'credentials_revoked', '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常');
    }
  }

  private beforeCancel(clientOrderId: string, role: WickOrderRecord['role']): void {
    this.assertCredentialsIntact();
    if (role === 'unwind') this.unwinder.recordLiveAttempt(clientOrderId);
  }

  private async runLivePreflightWithRetry(signal: AbortSignal): Promise<VenueBalanceReads> {
    const totalAttempts = this.preflightRetryDelaysMs.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      if (signal.aborted || this.stopping) throw new Error('aborted');
      this.assertCredentialsIntact();
      const attemptSignal = anySignal([signal], this.preflightTimeoutMs);
      try {
        return await this.runLivePreflight(attemptSignal, () => {
          attemptSignal.throwIfAborted();
          this.assertCredentialsIntact();
        });
      } catch (error) {
        lastError = error;
        if (signal.aborted || this.stopping) throw error;
        if (isHardPreflightError(error)) throw error;
        if (attempt < this.preflightRetryDelaysMs.length) {
          const delayMs = this.preflightRetryDelaysMs[attempt]!;
          this.log(`冷启动实盘预检第 ${attempt + 1}/${totalAttempts} 次瞬时失败，${delayMs}ms 后重试：${sanitizeErrorText(error)}`);
          await sleepWithSignal(delayMs, signal);
        }
      }
    }
    throw lastError;
  }

  private async checkLiveColdStartGate(
    signal: AbortSignal,
    venueOpenReadOkMap: ReadonlyMap<CatchVenueId, boolean>,
  ): Promise<{ ok: true; balances: VenueBalanceReads } | { ok: false; reason: string; credentialsRevoked?: boolean }> {
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      return { ok: false, reason: '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
    }
    const enabled = this.enabledConfiguredVenues();
    if (enabled.length === 0) {
      return { ok: false, reason: '所有已配置接针场馆均被禁用' };
    }
    for (const rt of enabled) {
      if (!venueOpenReadOkMap.get(rt.venue)) {
        return { ok: false, reason: `冷启动无法读取 ${rt.venue.toUpperCase()} 活动挂单，无法确认无遗留委托` };
      }
    }
    const today = this.todayStatsFor('live');
    if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
      return { ok: false, reason: `今日实盘累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}` };
    }
    try {
      const balances = await this.runLivePreflightWithRetry(signal);
      if (signal.aborted || this.stopping) return { ok: false, reason: '服务正在停止' };
      if (this.isCredentialsValid && !this.isCredentialsValid()) {
        return { ok: false, reason: '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
      }
      return { ok: true, balances };
    } catch (error) {
      if (
        (error instanceof ContractError && error.code === 'credentials_revoked')
        || (this.isCredentialsValid && !this.isCredentialsValid())
      ) {
        return { ok: false, reason: '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
      }
      return { ok: false, reason: `实盘启动前检查失败：${sanitizeErrorText(error)}` };
    }
  }

  private handleLiveColdStartBlocked(
    saved: WickRuntimeStateRecord,
    reason: string,
    activeLivePositions: readonly WickPositionRecord[],
    credentialsRevoked = false,
  ): void {
    const at = this.now();
    const credRevoked = credentialsRevoked || (this.isCredentialsValid !== undefined && !this.isCredentialsValid());
    if (credRevoked) {
      const credReason = '磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
      this.status = 'halted';
      this.mode = 'live';
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.haltReason = credReason;
      this.bumpSessionId();
      this.persistRuntimeState('halted');
      this.recoveryNotice = {
        kind: 'blocked',
        previousStatus: saved.desiredStatus,
        previousMode: saved.desiredMode,
        currentStatus: 'halted',
        message: `重启前为「${this.persistedLabel(saved)}」，但${credReason}`,
        at,
      };
      this.notifyAlert('cex-wick-fault', `【CEX 接针凭据失效停机】${credReason}`);
      return;
    }

    this.mode = 'live';
    this.lossCooldownUntil = null;
    this.haltReason = null;
    if (activeLivePositions.length > 0) {
      this.status = 'paused';
      this.pauseReason = `重启自动恢复实盘被拦截（${reason}），因存在 ${activeLivePositions.length} 笔未平实盘持仓已暂停开新单`;
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState('paused');
    } else {
      this.status = 'stopped';
      this.pauseReason = null;
      this.bumpSessionId();
      this.persistRuntimeState('stopped');
    }
    this.recoveryNotice = {
      kind: 'blocked',
      previousStatus: saved.desiredStatus,
      previousMode: saved.desiredMode,
      currentStatus: this.status,
      message: `重启前为「${this.persistedLabel(saved)}」，但${reason}，已拦截自动恢复并${this.status === 'paused' ? '暂停开新单（监控在途持仓）' : '保持停止'}`,
      at,
    };
    this.notifyAlert(
      'cex-wick-fault',
      `【CEX 接针重启恢复已拦截】${reason}，当前已保持${this.status === 'paused' ? '暂停开新单（监控在途持仓）' : '停止'}，请人工核查后重新启动`,
    );
  }

  private blockShadowDueToLiveOpen(
    saved: WickRuntimeStateRecord,
    activeLivePositions: readonly WickPositionRecord[],
    at: number,
  ): void {
    this.status = 'paused';
    this.mode = 'live';
    this.lossCooldownUntil = null;
    this.haltReason = null;
    this.pauseReason = '冷启动检测到未结清实盘持仓或挂单，已拒绝自动恢复影子观测并切入实盘暂停';
    if (activeLivePositions.length > 0) this.syncFeedSubscriptions();
    this.bumpSessionId();
    this.persistRuntimeState('paused');
    this.recoveryNotice = {
      kind: 'blocked',
      previousStatus: saved.desiredStatus,
      previousMode: saved.desiredMode,
      currentStatus: 'paused',
      message: this.pauseReason,
      at,
    };
    this.notifyAlert('cex-wick-fault', `【CEX 接针重启恢复已拦截】${this.pauseReason}`);
  }

  private async recoverStoredOrder(order: WickOrderRecord, signal: AbortSignal): Promise<boolean> {
    if (order.needsStatusCheck || !order.avgPrice || isZero(order.filledQty)) return false;
    if (cmp(order.accountedQty, order.filledQty) > 0) throw new Error('原单已记账数量大于已观察数量');
    const amount = mul(order.filledQty, order.avgPrice);
    if (cmp(order.accountedQty, order.filledQty) === 0 && order.accountedNotional != null && cmp(order.accountedNotional, amount) === 0) return false;
    const status = order.status === 'canceling' || order.status === 'unknown' ? 'partially-filled' : order.status;
    const reportAt = order.reportAt ?? order.updatedAt;
    if (order.role === 'catch') {
      await this.hedger.handleCatchFill({
        venue: order.venue,
        clientOrderId: order.clientOrderId,
        exchangeOrderId: order.exchangeOrderId,
        symbol: order.symbol,
        side: order.side,
        filledQty: order.filledQty,
        quantity: order.qty,
        avgPrice: order.avgPrice,
        feeUsd: order.feeUsd ?? null,
        status: order.status,
        statusAt: order.statusAt ?? null,
        reportAt,
        tradeTime: reportAt,
        receivedAt: this.now(),
        mode: 'live',
      }, this.config, signal);
    } else {
      if (!order.exchangeOrderId || !order.positionId) throw new Error('平仓原单缺少交易所编号或关联仓位');
      await this.unwinder.handleVenueUnwindUpdate(order.venue, {
        venue: order.venue,
        clientOrderId: order.clientOrderId,
        orderId: order.exchangeOrderId,
        symbol: order.symbol,
        side: order.side,
        quantity: order.qty,
        positionSide: 'BOTH',
        price: order.price,
        averagePrice: order.avgPrice,
        filledQuantity: order.filledQty,
        feeUsd: order.feeUsd ?? null,
        status,
        updateTime: reportAt,
      }, this.config, signal, true);
    }
    const settled = this.store.getOrder(order.clientOrderId);
    if (!settled || cmp(settled.accountedQty, order.filledQty) !== 0 || settled.accountedNotional == null
      || cmp(settled.accountedNotional, amount) !== 0) {
      throw new Error('原单数量或金额尚未记账');
    }
    return true;
  }

  private async ingestColdStartOrder(report: VenueOrderReport, signal: AbortSignal): Promise<void> {
    const at = this.now();
    const role = roleOfCatchClientOrderId(report.venue, report.clientOrderId);
    if (!role) throw new Error(`未知接针委托角色：${report.clientOrderId}`);
    assertWickReport(report, this.store.getOrder(report.clientOrderId), report.venue, role, 'live');
    if (role === 'unwind') {
      await this.unwinder.handleVenueUnwindUpdate(report.venue, report, this.config, signal);
      const order = this.store.getOrder(report.clientOrderId);
      if (!order || cmp(order.accountedQty, report.filledQuantity) < 0) throw new Error('平仓原单成交待核对');
    } else {
      const rt = this.venueRuntimes.get(report.venue);
      if (!rt || !rt.quoter.observeCatchReport(report, 'live', at) || isZero(report.filledQuantity)) return;
      await this.hedger.handleCatchFill({
        venue: report.venue,
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity,
        quantity: report.quantity,
        avgPrice: report.averagePrice,
        feeUsd: report.feeUsd ?? null,
        reportAt: report.updateTime,
        status: report.status,
        tradeTime: report.tradeTime ?? report.updateTime ?? at,
        receivedAt: at,
        mode: 'live',
      }, this.config, signal);
    }
  }

  private markOrderClosedSafe(clientOrderId: string, status: WickOrderRecord['status']): void {
    const cur = this.store.getOrder(clientOrderId);
    if (!cur) return;
    const at = this.now();
    this.store.upsertOrder(mergeOrderMonotonic(cur, { ...cur, status, updatedAt: at, closedAt: at }));
  }

  private requestFastWake(): void {
    if (this.stopping || this.dbClosed) return;
    if (this.status !== 'running' && this.status !== 'shadow') return;
    this.fastWakeRequested = true;
    if (!this.loopWakeResolve || this.fastWakeTimer) return;
    this.fastWakeTimer = setTimeout(() => {
      this.fastWakeTimer = null;
      const wake = this.loopWakeResolve;
      this.loopWakeResolve = null;
      wake?.();
    }, FAST_WAKE_DEBOUNCE_MS);
    this.fastWakeTimer.unref?.();
  }

  private cancelLoopWake(): void {
    if (this.fastWakeTimer) {
      clearTimeout(this.fastWakeTimer);
      this.fastWakeTimer = null;
    }
    const wake = this.loopWakeResolve;
    this.loopWakeResolve = null;
    wake?.();
  }

  private async waitLoopTick(ctx: RunContext, waitMs: number): Promise<void> {
    if (ctx.stopped() || this.stopping) return;
    let wake!: () => void;
    const wakePromise = new Promise<void>(resolve => { wake = resolve; });
    this.loopWakeResolve = wake;
    if (this.fastWakeRequested && !this.fastWakeTimer && waitMs > FAST_WAKE_DEBOUNCE_MS) {
      this.fastWakeTimer = setTimeout(() => {
        this.fastWakeTimer = null;
        if (this.loopWakeResolve === wake) this.loopWakeResolve = null;
        wake();
      }, FAST_WAKE_DEBOUNCE_MS);
      this.fastWakeTimer.unref?.();
    }
    try {
      await Promise.race([ctx.pause(waitMs), wakePromise]);
    } finally {
      if (this.loopWakeResolve === wake) this.loopWakeResolve = null;
      if (this.fastWakeTimer) {
        clearTimeout(this.fastWakeTimer);
        this.fastWakeTimer = null;
      }
    }
  }

  async runLoop(ctx: RunContext): Promise<void> {
    await this.initialize(this.stopCtrl.signal);
    while (!ctx.stopped() && !this.stopping) {
      this.fastWakeRequested = false;
      const started = this.now();
      try {
        await this.stepOnce(this.stopCtrl.signal);
      } catch (error) {
        if (!this.stopping) this.log(`运行节拍异常：${sanitizeErrorText(error)}`);
      }
      try {
        this.releaseUnneededClaims();
      } catch (error) {
        if (!this.stopping) this.log(`同账户占用释放异常：${sanitizeErrorText(error)}`);
      }
      const elapsed = this.now() - started;
      const waitMs = this.fastWakeRequested ? FAST_WAKE_DEBOUNCE_MS : Math.max(150, 1_000 - elapsed);
      await this.waitLoopTick(ctx, waitMs);
    }
    await this.drain();
  }

  beginStop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.lifecycleGeneration++;
    this.status = 'draining';
    this.cooldownResume?.abort();
    this.cancelLoopWake();
  }

  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      this.stopping = true;
      this.lifecycleGeneration++;
      this.status = 'draining';
      this.cooldownResume?.abort();
      this.cancelLoopWake();
      const drainCtrl = new AbortController();
      const timer = setTimeout(() => drainCtrl.abort(), DRAIN_MAX_WAIT_MS);
      timer.unref?.();
      try {
        await Promise.allSettled([
          ...[...this.venueRuntimes.values()].map(rt => rt.quoter.cancelAll(this.mode, drainCtrl.signal)),
          this.unwinder.cancelAllMakerUnwinds(drainCtrl.signal, this.config),
        ]);
        const deadline = this.now() + DRAIN_MAX_WAIT_MS;
        while (this.hedger.activeInFlightCount() > 0 && this.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        await Promise.race([
          this.lifecycleQueue.catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, 1_000)),
        ]);
      } finally {
        clearTimeout(timer);
        this.stopCtrl.abort();
        for (const rt of this.venueRuntimes.values()) {
          rt.unsubOrders?.();
          rt.unsubOrders = null;
          rt.publicFeed.stop();
          rt.privateStream?.stop();
        }
        this.feed.stop();
        await this.recorder.endSession('drain').catch(() => undefined);
        this.status = 'stopped';
        if (!this.dbClosed) {
          this.dbClosed = true;
          this.store.close();
        }
      }
    })();
    return this.drainPromise;
  }

  // ---- Module switch & L205 integration hooks --------------------------------------------------------

  busy(): string[] {
    const reasons: string[] = [];
    if (this.status === 'running') reasons.push('CEX 接针正在实盘运行');
    else if (this.status === 'shadow') reasons.push('CEX 接针正在影子模式运行');
    else if (this.status === 'paused') reasons.push('CEX 接针处于暂停状态（请先停止会话）');
    else if (this.status === 'pausing' || this.status === 'draining') reasons.push('CEX 接针正在撤单结清');
    if (this.hedger.activeInFlightCount() > 0) {
      reasons.push(`CEX 接针有 ${this.hedger.activeInFlightCount()} 笔在途 Binance 对冲`);
    }
    if (this.inFlightCommands.size > 0 || this.lifecycleActive > 0) {
      reasons.push('CEX 接针有正在执行的控制命令');
    }
    if (this.dbClosed) return reasons;
    const livePos = this.store.listActivePositions('live');
    if (livePos.length > 0) reasons.push(`CEX 接针有 ${livePos.length} 笔未平实盘持仓`);
    const attn = this.store.listAttentionPositions();
    if (attn.length > 0) reasons.push(`CEX 接针有 ${attn.length} 笔待人工核对仓位`);
    const liveOrders = this.store.listActiveOrders('live');
    if (liveOrders.length > 0) reasons.push(`CEX 接针有 ${liveOrders.length} 笔未终结实盘挂单`);
    const pending = this.store.listUnaccountedOrders();
    if (pending.length) reasons.push(`CEX 接针有 ${pending.length} 笔已终态但成交待记账的原单`);
    const unsettledHedges = this.store.listUnsettledHedges();
    if (unsettledHedges.length > 0) reasons.push(`CEX 接针有 ${unsettledHedges.length} 笔未结清 Binance 对冲单`);
    for (const rt of this.venueRuntimes.values()) {
      if (this.mode === 'live' && rt.quoter.activeOrderCount() > 0 && liveOrders.filter(o => o.venue === rt.venue).length === 0) {
        reasons.push(`${rt.venue.toUpperCase()} 接针仍有活动实盘挂单`);
      }
    }
    return reasons;
  }

  busySymbols(): { binance: Set<string>; gate: Set<string>; bitget: Set<string> } {
    const binance = new Set<string>();
    const gate = new Set<string>();
    const bitget = new Set<string>();
    const addKey = (venue: CatchVenueId, symbol: string): void => {
      const sym = symbol.trim().toUpperCase();
      if (!sym) return;
      binance.add(sym);
      if (venue === 'gate') gate.add(sym);
      else bitget.add(sym);
    };
    if (this.dbClosed) return { binance, gate, bitget };
    for (const o of [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders()]) {
      addKey(o.venue, o.symbol);
    }
    for (const p of [...this.store.listActivePositions('live'), ...this.store.listAttentionPositions()]) {
      addKey(p.venue, p.symbol);
    }
    for (const h of this.store.listUnsettledHedges()) {
      if (h.mode === 'live') addKey(h.venue, h.symbol);
    }
    if (this.mode === 'live') {
      for (const [venue, rt] of this.venueRuntimes.entries()) {
        for (const s of rt.quoter.activeSlotSymbols()) addKey(venue, s);
      }
    }
    return { binance, gate, bitget };
  }

  isHalted(): boolean {
    return this.status === 'halted';
  }

  deactivationBlockers(): string[] {
    if (this.status === 'stopped' && !this.hasLiveOpenExposure()) return [];
    const out = this.busy();
    if (this.status === 'halted') out.push(`CEX 接针处于异常停机（${this.haltReason ?? '需核实'}），请先核实处理`);
    return out.length > 0 ? out : ['CEX 接针尚未停止'];
  }

  tryBeginDeactivate(): boolean {
    if (this.status !== 'stopped' || this.hasLiveOpenExposure() || this.lifecycleActive > 0) return false;
    this.beginStop();
    return true;
  }

  private hasLiveOpenExposure(): boolean {
    if (this.dbClosed) return false;
    let quoterActive = false;
    for (const rt of this.venueRuntimes.values()) {
      if (rt.quoter.activeOrderCount() > 0) { quoterActive = true; break; }
    }
    return this.store.listActivePositions('live').length > 0
      || this.store.listAttentionPositions().length > 0
      || this.store.listActiveOrders('live').length > 0
      || this.store.listUnaccountedOrders().length > 0
      || this.store.listUnsettledHedges().length > 0
      || this.hedger.activeInFlightCount() > 0
      || (this.mode === 'live' && quoterActive);
  }

  // ---- Claims (L205) ---------------------------------------------------------------------------------

  private neededClaimKeys(): Set<VenueSymbolKey> {
    const out = new Set<VenueSymbolKey>();
    if (!this.l205Claims || this.dbClosed) return out;
    const isLiveActive = this.status === 'running'
      || (this.status === 'paused' && this.mode === 'live' && this.lossCooldownUntil !== null);
    if (isLiveActive) {
      for (const u of this.universe.active) {
        if (this.config.venues[u.venue].enabled) out.add(u.venueKey);
      }
    }
    for (const [venue, rt] of this.venueRuntimes.entries()) {
      if (this.mode === 'live') {
        for (const s of rt.quoter.activeSlotSymbols()) out.add(venueSymbolKey(venue, s));
      }
    }
    for (const p of [...this.store.listActivePositions('live'), ...this.store.listAttentionPositions()]) {
      out.add(venueSymbolKey(p.venue, p.symbol));
    }
    for (const o of [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders()]) {
      out.add(venueSymbolKey(o.venue, o.symbol));
    }
    return out;
  }

  private async requestClaims(
    keys: readonly VenueSymbolKey[],
    reason: WickClaimReason,
    signal: AbortSignal,
  ): Promise<Map<VenueSymbolKey, string>> {
    const denied = new Map<VenueSymbolKey, string>();
    if (!this.l205Claims) return denied;
    const unique = [...new Set(keys)];
    if (unique.length === 0) return denied;
    const result = await this.l205Claims.claim(unique, reason, signal);
    for (const g of result.granted) this.heldClaims.add(g);
    for (const d of result.denied) {
      denied.set(d.key, d.reason);
      this.heldClaims.delete(d.key);
    }
    return denied;
  }

  private releaseUnneededClaims(): void {
    if (!this.l205Claims) return;
    const needed = this.neededClaimKeys();
    const toRelease: VenueSymbolKey[] = [];
    for (const held of this.heldClaims) {
      if (!needed.has(held)) toRelease.push(held);
    }
    if (toRelease.length > 0) {
      this.l205Claims.release(toRelease);
      for (const k of toRelease) this.heldClaims.delete(k);
    }
  }

  private applyClaimDenials(denied: ReadonlyMap<VenueSymbolKey, string>): void {
    if (denied.size === 0 || this.universe.active.length === 0) return;
    const nextActive: UniverseSymbolEntry[] = [];
    const nextExcluded = [...this.universe.excluded];
    const blocked = new Set(this.universe.l205BlockedSymbols);
    for (const u of this.universe.active) {
      const reason = denied.get(u.venueKey);
      if (reason) {
        this.universeByKey.delete(u.venueKey);
        blocked.add(u.symbol);
        nextExcluded.push({ venue: u.venue, symbol: u.symbol, reason, category: 'l205' });
      } else {
        nextActive.push(u);
      }
    }
    this.universe = {
      ...this.universe,
      active: nextActive,
      excluded: nextExcluded,
      l205BlockedSymbols: [...blocked].sort(),
    };
    this.readGeneration++;
  }

  adoptForcedClaims(): VenueSymbolKey[] {
    if (this.dbClosed) return [];
    const out = new Set<VenueSymbolKey>();
    for (const o of [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders()]) {
      out.add(venueSymbolKey(o.venue, o.symbol));
    }
    for (const p of [...this.store.listActivePositions('live'), ...this.store.listAttentionPositions()]) {
      out.add(venueSymbolKey(p.venue, p.symbol));
    }
    if (this.mode === 'live') {
      for (const [venue, rt] of this.venueRuntimes.entries()) {
        for (const s of rt.quoter.activeSlotSymbols()) out.add(venueSymbolKey(venue, s));
      }
    }
    for (const k of out) this.heldClaims.add(k);
    return [...out].sort();
  }

  // ---- Views & Queries -------------------------------------------------------------------------------

  private todayStatsFor(targetMode: WickMode, at = this.now(), venue?: CatchVenueId): DailyStatsSummary {
    const dayStartUtc = utcDayStart(at);
    const raw = this.dbClosed
      ? { netPnlUsd: 0, wins: 0, losses: 0, total: 0, consecutiveLosses: 0 }
      : this.store.dailyClosedStats(dayStartUtc, targetMode, venue);
    return {
      dayStartUtc,
      mode: targetMode,
      trades: raw.total,
      wins: raw.wins,
      losses: raw.losses,
      consecutiveLosses: raw.consecutiveLosses,
      netPnlUsd: raw.netPnlUsd,
    };
  }

  private computeVenueBudgetSummary(rt: VenueRuntime): {
    input: QuoteMarginBudgetInput | null;
    summary: VenueMarginBudgetSummary;
  } {
    const venue = rt.venue;
    const venueCfg = this.config.venues[venue];
    const active = this.mode === 'live' && venueCfg.enabled && (this.status === 'running' || this.status === 'paused');
    const counts = rt.quoter.getBudgetStateCounts();
    let degradedCount = 0;
    for (const [vk, info] of this.effectiveLeverageByKey.entries()) {
      if (vk.startsWith(`${venue}:`) && info.degraded) degradedCount++;
    }
    const activeOrders = this.dbClosed ? [] : this.store.listActiveOrders('live', venue);
    const effectiveLeverageOf = (sym: string): number | null | undefined => {
      const info = this.effectiveLeverageByKey.get(venueSymbolKey(venue, sym));
      return info ? info.effectiveLeverage : venueCfg.leverage;
    };
    const occupied = rt.quoter.computeOccupiedMarginUsd(rt.quoteMarginFactor, effectiveLeverageOf, activeOrders);
    const positionMarginUsd = rt.venuePositionIMUsd ?? 0;

    if (!active || rt.availableUsd === null || rt.marginUsd === null) {
      return {
        input: null,
        summary: {
          venue,
          active,
          enterBudgetUsd: null,
          retainBudgetUsd: null,
          occupiedQuoteMarginUsd: occupied,
          positionMarginUsd,
          quoteMarginFactor: rt.quoteMarginFactor,
          balanceStale: this.isVenueBalanceStale(rt),
          degradedLeverageSymbols: degradedCount,
          skippedSymbols: counts.skipped,
          trimmedSymbols: counts.trimmed,
        },
      };
    }

    const totalMargin = Number(rt.marginUsd);
    const freeAvail = Number(rt.availableUsd);
    const ownOccupiedOnExchange = rt.venueOpenOrderIMUsd !== null
      ? rt.venueOpenOrderIMUsd
      : Math.max(0, occupied - (rt.venuePositionIMUsd ?? 0) * 0);
    const netFreeCapacity = Number.isFinite(totalMargin) && Number.isFinite(freeAvail)
      ? freeAvail + (rt.venueOpenOrderIMUsd ?? occupied)
      : occupied;
    const minFreeRatio = venueCfg.minFreeMarginRatio;
    const enterReserveRatio = Math.min(0.95, minFreeRatio + MARGIN_ENTER_BUFFER);
    const retainReserveRatio = Math.min(0.95, minFreeRatio + MARGIN_RETAIN_BUFFER);
    const rawEnter = Math.max(0, netFreeCapacity - totalMargin * enterReserveRatio);
    const rawRetain = Math.max(rawEnter, netFreeCapacity - totalMargin * retainReserveRatio);
    const stale = this.isVenueBalanceStale(rt);
    const failClosed = this.isVenueBalanceFailClosed(rt);
    const enterBudgetUsd = rt.marginGuarded || stale ? 0 : rawEnter;
    const retainBudgetUsd = failClosed ? 0 : rt.snapRetainCapUsd !== null ? Math.min(rawRetain, rt.snapRetainCapUsd) : rawRetain;

    void ownOccupiedOnExchange;
    return {
      input: {
        enterBudgetUsd,
        retainBudgetUsd,
        allowNewPlaces: !rt.marginGuarded && !stale,
        quoteMarginFactor: rt.quoteMarginFactor,
        effectiveLeverageOf,
        onBudgetTrim: () => { rt.lastBudgetTrimAt = this.now(); },
      },
      summary: {
        venue,
        active,
        enterBudgetUsd,
        retainBudgetUsd,
        occupiedQuoteMarginUsd: occupied,
        positionMarginUsd,
        quoteMarginFactor: rt.quoteMarginFactor,
        balanceStale: stale,
        degradedLeverageSymbols: degradedCount,
        skippedSymbols: counts.skipped,
        trimmedSymbols: counts.trimmed,
      },
    };
  }

  private buildVenueStateView(venue: CatchVenueId, allPositions: readonly WickPositionRecord[]): VenueStateView {
    const rt = this.venueRuntimes.get(venue);
    const accountName = venue === 'gate' ? this.gateAccountName : this.bitgetAccountName;
    const accountId = venue === 'gate' ? maskAccountId(this.gateAccountId) : maskAccountId(this.bitgetAccountId);
    const source = rt ? (venue === 'gate' ? this.gateSource : this.bitgetSource) : null;
    if (!rt) {
      return {
        venue,
        configured: false,
        liveReady: false,
        enabled: false,
        accountName: null,
        accountId: null,
        source: null,
        availableUsd: null,
        marginUsd: null,
        freeRatio: null,
        balanceUpdatedAt: null,
        streamHealthy: false,
        wsOutageGuarded: false,
        marginGuarded: false,
        publicFeedHealth: emptyVenueFeedHealth(venue),
        privateStreamHealth: { connected: false, lastMessageAt: null, lastError: null, reconnectCount: 0 },
        activeOrders: 0,
        activeOrderNotionalUsd: 0,
        openPositions: 0,
        dailyStats: this.todayStatsFor(this.mode, this.now(), venue),
        budgetSummary: {
          venue,
          active: false,
          enterBudgetUsd: null,
          retainBudgetUsd: null,
          occupiedQuoteMarginUsd: 0,
          positionMarginUsd: 0,
          quoteMarginFactor: 1,
          balanceStale: false,
          degradedLeverageSymbols: 0,
          skippedSymbols: 0,
          trimmedSymbols: 0,
        },
        pausedReason: null,
      };
    }

    const { summary } = this.computeVenueBudgetSummary(rt);
    const pubHealth = rt.publicFeed.health();
    const privateHealth = rt.privateStream?.health() ?? {
      connected: this.observeOnly ? false : (this.isVenueStreamHealthy ? this.isVenueStreamHealthy(venue) : false),
      lastMessageAt: null,
      lastError: null,
      reconnectCount: 0,
    };
    const streamHealthy = (this.observeOnly || this.mode === 'shadow')
      ? pubHealth.connected
      : (this.isVenueStreamHealthy ? this.isVenueStreamHealthy(venue) : (rt.privateStream ? rt.privateStream.isConnected() : rt.streamHealthy));

    return {
      venue,
      configured: true,
      liveReady: !this.observeOnly,
      enabled: this.config.venues[venue].enabled,
      accountName,
      accountId: accountId || null,
      source: this.observeOnly ? null : source,
      availableUsd: rt.availableUsd,
      marginUsd: rt.marginUsd,
      freeRatio: rt.freeRatio,
      balanceUpdatedAt: rt.balanceUpdatedAt,
      streamHealthy,
      wsOutageGuarded: rt.wsOutageGuarded,
      marginGuarded: rt.marginGuarded,
      publicFeedHealth: pubHealth,
      privateStreamHealth: privateHealth,
      activeOrders: rt.quoter.activeOrderCount(),
      activeOrderNotionalUsd: rt.quoter.activeOrderNotionalUsd(),
      openPositions: allPositions.filter(p => p.venue === venue && p.status !== 'attention').length,
      dailyStats: this.todayStatsFor(this.mode, this.now(), venue),
      budgetSummary: summary,
      pausedReason: rt.pausedReason,
    };
  }

  stateView(): WickStateView {
    const at = this.now();
    const positions = this.dbClosed ? [] : this.store.listActivePositions();
    const attention = this.dbClosed ? [] : this.store.listAttentionPositions();
    const gateView = this.buildVenueStateView('gate', positions);
    const bitgetView = this.buildVenueStateView('bitget', positions);
    const activeQuotes = [...this.venueRuntimes.values()].flatMap(rt => rt.quoter.listSlotSummaries());
    const binHealth = this.feed.health();

    const configuredViews = [gateView, bitgetView].filter(v => v.configured && v.enabled);
    const anyWsOutage = this.binanceOutageGuarded || configuredViews.some(v => v.wsOutageGuarded);
    const anyMarginGuarded = configuredViews.some(v => v.marginGuarded);

    let enterSum = 0;
    let retainSum = 0;
    let hasBudget = false;
    let occSum = 0;
    let posImSum = 0;
    let anyStale = false;
    let degradedSum = 0;
    let skippedSum = 0;
    let trimmedSum = 0;
    for (const v of [gateView, bitgetView]) {
      const b = v.budgetSummary;
      occSum += b.occupiedQuoteMarginUsd;
      posImSum += b.positionMarginUsd;
      degradedSum += b.degradedLeverageSymbols;
      skippedSum += b.skippedSymbols;
      trimmedSum += b.trimmedSymbols;
      if (b.active && b.enterBudgetUsd !== null && b.retainBudgetUsd !== null) {
        hasBudget = true;
        enterSum += b.enterBudgetUsd;
        retainSum += b.retainBudgetUsd;
        if (b.balanceStale) anyStale = true;
      }
    }

    const activeGateCount = this.universe.active.filter(u => u.venue === 'gate').length;
    const activeBitgetCount = this.universe.active.filter(u => u.venue === 'bitget').length;

    return {
      observeOnly: this.observeOnly,
      mode: this.mode,
      status: this.status,
      sessionId: this.sessionId,
      readGeneration: this.readGeneration,
      configRevision: this.configRevision,
      config: this.config,
      haltReason: this.haltReason,
      pauseReason: this.pauseReason,
      lossCooldownUntil: this.lossCooldownUntil,
      recoveryNotice: this.recoveryNotice,
      legacyAsterNotice: this.legacyAsterNotice,
      wsOutageGuarded: anyWsOutage,
      marginGuarded: anyMarginGuarded,
      account: {
        gateName: this.gateAccountName,
        gateAccountIdMasked: maskAccountId(this.gateAccountId) || null,
        gateSource: !this.observeOnly && this.venueRuntimes.has('gate') ? this.gateSource : null,
        bitgetName: this.bitgetAccountName,
        bitgetAccountIdMasked: maskAccountId(this.bitgetAccountId) || null,
        bitgetSource: !this.observeOnly && this.venueRuntimes.has('bitget') ? this.bitgetSource : null,
        binanceSource: this.binanceSource,
        binanceAccountIdMasked: this.observeOnly ? null : maskAccountId(this.binanceBinding?.accountId),
      },
      venues: { gate: gateView, bitget: bitgetView },
      balances: {
        binanceAvailableUsd: this.binanceAvailableUsd,
        binanceEquityUsd: this.binanceEquityUsd,
        updatedAt: this.balancesUpdatedAt,
        byVenue: {
          gate: {
            availableUsd: gateView.availableUsd,
            marginUsd: gateView.marginUsd,
            freeRatio: gateView.freeRatio,
            updatedAt: gateView.balanceUpdatedAt,
          },
          bitget: {
            availableUsd: bitgetView.availableUsd,
            marginUsd: bitgetView.marginUsd,
            freeRatio: bitgetView.freeRatio,
            updatedAt: bitgetView.balanceUpdatedAt,
          },
        },
      },
      health: {
        binanceFeed: binHealth,
        byVenue: {
          gate: { ...gateView.publicFeedHealth, privateConnected: gateView.privateStreamHealth.connected },
          bitget: { ...bitgetView.publicFeedHealth, privateConnected: bitgetView.privateStreamHealth.connected },
        },
      },
      universe: {
        scannedAt: this.universe.scannedAt,
        activeCount: this.universe.active.length,
        totalCandidates: this.universe.active.length + this.universe.excluded.length,
        l205BlockedCount: this.universe.l205BlockedSymbols.length,
        l205BlockedSymbols: this.universe.l205BlockedSymbols,
        error: this.universe.error,
        venueErrors: this.universe.venueErrors ?? {},
        byVenueCount: { gate: activeGateCount, bitget: activeBitgetCount },
      },
      activeQuotes,
      positions,
      attentionPositions: attention,
      dailyStats: this.todayStatsFor(this.mode, at),
      todayStats: {
        live: this.todayStatsFor('live', at),
        shadow: this.todayStatsFor('shadow', at),
      },
      marginBudget: {
        active: hasBudget,
        enterBudgetUsd: hasBudget ? enterSum : null,
        retainBudgetUsd: hasBudget ? retainSum : null,
        occupiedQuoteMarginUsd: occSum,
        positionMarginUsd: posImSum,
        balanceStale: anyStale,
        degradedLeverageSymbols: degradedSum,
        skippedSymbols: skippedSum,
        trimmedSymbols: trimmedSum,
        byVenue: { gate: gateView.budgetSummary, bitget: bitgetView.budgetSummary },
      },
      recording: this.recorder.status(),
      updatedAt: at,
    };
  }

  universeView(): UniverseSnapshot {
    const scannedAt = this.universe.scannedAt;
    const active = this.universe.active.map(u => {
      const rt = this.venueRuntimes.get(u.venue);
      const q = rt?.quoter;
      const emaBasis = q?.getEmaBasisMap().get(u.symbol);
      const liveBasis = q?.getFreshLiveBasisBps(u.symbol, scannedAt);
      const basisPaused = q ? q.isBasisPaused(u, this.config, scannedAt) : u.basisPaused;
      const lev = this.effectiveLeverageByKey.get(u.venueKey);
      const budgetState: WickSymbolBudgetState | undefined = q?.getSymbolBudgetState(u.symbol)
        ?? (this.mode === 'live' && rt && this.config.venues[u.venue].enabled && !lev ? 'leverage_pending' : undefined);
      return {
        ...u,
        liveBasisBps: liveBasis ?? u.liveBasisBps,
        emaBasisBps: emaBasis ?? u.emaBasisBps,
        basisPaused,
        momentumCoolingUntil: q?.getMomentumCoolUntil(u.symbol) ?? u.momentumCoolingUntil,
        effectiveLeverage: lev?.effectiveLeverage ?? null,
        leverageDegraded: lev?.degraded ?? false,
        budgetState,
      };
    });
    return { ...this.universe, active };
  }

  historyView(options: { before?: PageCursor | null; limit?: number; mode?: WickMode | 'all'; venue?: CatchVenueId | 'all' } = {}): WickHistoryView {
    const mode = options.mode ?? 'all';
    const venue = options.venue ?? 'all';
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    if (this.dbClosed) return { items: [], hasMore: false, mode, venue, nextBefore: null };
    const page = this.store.listClosedPositions({ before: options.before ?? null, limit, mode, venue });
    const last = page.items[page.items.length - 1];
    return {
      items: page.items,
      hasMore: page.hasMore,
      mode,
      venue,
      nextBefore: page.hasMore && last ? pageCursor(last.closedAt ?? last.updatedAt, last.id) : null,
    };
  }

  telemetryView(hours = 24, mode: WickMode | 'all' = 'all'): WickTelemetrySummary {
    if (this.dbClosed) {
      const emptyMetrics = {
        hedgeCount: 0, p50RoundTripMs: null, p90RoundTripMs: null, maxRoundTripMs: null,
        p50WsDelayMs: null, avgSlipBps: null, avgAdverseSelectionBps: null,
        cancelCount: 0, momentumCancelCount: 0, gtxRejectCount: 0, wsOutageCount: 0,
      };
      return { hours, ...emptyMetrics, byVenue: { gate: { ...emptyMetrics }, bitget: { ...emptyMetrics } }, equityCurve: [], recentSamples: [] };
    }
    return this.store.telemetrySummary(hours, this.now(), mode);
  }

  recordingSummaryView(hours = 24): WickRecordingSummary {
    return queryWickRecordingSummary(recordingDbPath(this.dataDir), hours, this.now());
  }

  recordingSessionsView(limit = 30): WickRecordingSessionRow[] {
    return queryWickRecordingSessions(recordingDbPath(this.dataDir), limit);
  }

  recordingExportView(query: WickRecordingExportQuery): WickRecordingExportResult {
    return queryWickRecordingExport(recordingDbPath(this.dataDir), query);
  }

  positionOrdersView(
    positionId: string,
    query: { leg: WickOrderLeg; after: { at: number; id: string } | null; limit: number; mode: WickMode | null },
  ): WickPositionOrdersView {
    if (this.dbClosed) throw new ContractError(503, 'stopping', '服务正在停止，暂不受理新请求');
    return positionOrdersView(this.store, positionId, query);
  }

  // ---- Idempotent Control API ------------------------------------------------------------------------

  private assertSessionMatch(expectedSessionId: string): void {
    if (expectedSessionId !== this.sessionId) {
      throw new ContractError(409, 'session_conflict', `会话已变更（当前 ${this.sessionId}），请刷新页面后再试`);
    }
  }

  getCommandReceipt(requestId: string, sessionId: string): WickCommandRecord | null {
    if (this.dbClosed) return null;
    const row = this.store.getCommand(requestId);
    if (!row) return null;
    if (row.sessionDigest && row.sessionDigest !== sessionHash(sessionId)) return null;
    return row;
  }

  private assertOpen(): void {
    if (this.dbClosed || this.stopping) throw new ContractError(503, 'stopping', '服务正在停止，暂不受理新请求');
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    this.lifecycleActive++;
    const prev = this.lifecycleQueue;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    this.lifecycleQueue = prev.then(() => gate, () => gate);
    return (async () => {
      await prev;
      try { return await work(); }
      finally {
        this.lifecycleActive--;
        release();
      }
    })();
  }

  private runIdempotent<T>(
    operation: string,
    requestId: string,
    sessionId: string,
    payload: unknown,
    referenceKind: string,
    work: () => Promise<{ referenceId: string; value: T }> | { referenceId: string; value: T },
    serialize = true,
  ): Promise<T> {
    if (this.dbClosed || this.stopping) {
      return Promise.reject(new ContractError(503, 'stopping', '服务正在停止，暂不受理新请求'));
    }
    const digest = wickCommandDigest({ operation, payload });
    const sHash = sessionHash(sessionId);

    const inFlight = this.inFlightCommands.get(requestId);
    if (inFlight) {
      if (inFlight.operation !== operation || inFlight.digest !== digest || inFlight.sHash !== sHash) {
        return Promise.reject(new ContractError(409, 'request_reused', '该请求编号已被其他参数或会话占用'));
      }
      return inFlight.promise as Promise<T>;
    }

    const existing = this.store.getCommand(requestId);
    if (existing) {
      if (existing.operation !== operation || existing.digest !== digest || (existing.sessionDigest && existing.sessionDigest !== sHash)) {
        return Promise.reject(new ContractError(409, 'request_reused', '该请求编号已被其他参数或会话占用'));
      }
      if (!existing.sessionDigest) this.store.bindCommandSession(requestId, sHash);
      if (existing.state === 'rejected') {
        const errBody = JSON.parse(existing.responseJson) as { status?: number; code?: string; message?: string };
        return Promise.reject(new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '请求已拒绝'));
      }
      return Promise.resolve(JSON.parse(existing.responseJson) as T);
    }

    const execute = async (): Promise<T> => {
      this.assertOpen();
      const again = this.store.getCommand(requestId);
      if (again) {
        if (again.operation !== operation || again.digest !== digest || (again.sessionDigest && again.sessionDigest !== sHash)) {
          throw new ContractError(409, 'request_reused', '该请求编号已被其他参数或会话占用');
        }
        if (again.state === 'rejected') {
          const errBody = JSON.parse(again.responseJson) as { status?: number; code?: string; message?: string };
          throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '请求已拒绝');
        }
        return JSON.parse(again.responseJson) as T;
      }

      try {
        const { referenceId, value } = await work();
        if (!this.dbClosed) {
          this.store.saveCommand({
            requestId,
            operation,
            digest,
            state: 'accepted',
            rejectionCode: null,
            referenceKind,
            referenceId,
            acceptedAt: this.now(),
            responseJson: JSON.stringify(value),
            sessionDigest: sHash,
          });
        }
        return value;
      } catch (error) {
        if (!this.dbClosed && error instanceof ContractError && error.status >= 400 && error.status < 500 && error.code !== 'request_reused' && error.code !== 'unwind_busy') {
          try {
            this.store.saveCommand({
              requestId,
              operation,
              digest,
              state: 'rejected',
              rejectionCode: mapRejectionCode(error),
              referenceKind,
              referenceId: 'rejected',
              acceptedAt: this.now(),
              responseJson: JSON.stringify({ status: error.status, code: error.code, message: error.message }),
              sessionDigest: sHash,
            });
          } catch { /* ignore duplicate save race */ }
        }
        throw error;
      }
    };

    const promise = serialize ? this.runSerialized(execute) : execute();
    const entry = { operation, digest, sHash, promise };
    this.inFlightCommands.set(requestId, entry);
    const cleanup = () => {
      if (this.inFlightCommands.get(requestId) === entry) this.inFlightCommands.delete(requestId);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  saveConfig(input: { requestId: string; expectedRevision: number; config: unknown }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('config', input.requestId, sessionId, { expectedRevision: input.expectedRevision, config: input.config }, 'cex-wick-config', async () => {
      const normalized = normalizeWickConfig(input.config, this.config);
      const prevConfig = this.config;
      if (input.expectedRevision !== this.configRevision) {
        throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前版本 ${this.configRevision}），请刷新后再保存`);
      }
      let balances: VenueBalanceReads | undefined;
      const enabling = this.enabledConfiguredVenues(normalized).some(rt => !prevConfig.venues[rt.venue].enabled);
      if (enabling && !this.observeOnly && this.status !== 'shadow' && (this.mode === 'live' || this.status === 'stopped')) {
        const gen = this.lifecycleGeneration;
        this.assertStartStillValid(gen);
        try {
          if (this.mode === 'live' && (this.status === 'running' || this.lossCooldownUntil !== null)) {
            const signal = anySignal([this.stopCtrl.signal], this.preflightTimeoutMs);
            balances = await this.runLivePreflight(signal, () => this.assertStartStillValid(gen), normalized);
          } else if (this.binanceBinding && this.sharesLiveBinance(normalized)) {
            await verifySharedBinanceMode(this.binance, this.binanceBinding, anySignal([this.stopCtrl.signal], this.preflightTimeoutMs));
          }
          this.assertStartStillValid(gen);
        } catch (error) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(409, 'preflight_failed', `启用接针场馆前检查失败：${sanitizeErrorText(error)}`);
        }
      }
      const saved = this.store.saveConfig(normalized, input.expectedRevision, this.now());
      if (!saved) {
        throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前版本 ${this.configRevision}），请刷新后再保存`);
      }
      this.config = saved.config;
      this.configRevision = saved.revision;
      if (balances) this.applyVenueBalances(balances);

      for (const venue of CATCH_VENUES) {
        const prevVenueCfg = prevConfig.venues[venue];
        const nextVenueCfg = saved.config.venues[venue];
        if (prevVenueCfg.leverage !== nextVenueCfg.leverage) {
          for (const vk of [...this.effectiveLeverageByKey.keys()]) {
            if (vk.startsWith(`${venue}:`)) this.effectiveLeverageByKey.delete(vk);
          }
          for (const vk of [...this.leverageBackoffUntil.keys()]) {
            if (vk.startsWith(`${venue}:`)) this.leverageBackoffUntil.delete(vk);
          }
        }
        const rt = this.venueRuntimes.get(venue);
        if (rt) {
          if (prevVenueCfg.enabled && !nextVenueCfg.enabled) {
            await rt.quoter.cancelAll(this.mode, this.stopCtrl.signal);
          }
          if (prevVenueCfg.minFreeMarginRatio !== nextVenueCfg.minFreeMarginRatio
            && rt.availableUsd !== null && rt.marginUsd !== null) {
            const avail = Number(rt.availableUsd);
            const margin = Number(rt.marginUsd);
            const ratio = Number.isFinite(avail) && Number.isFinite(margin) && margin > 0 ? avail / margin : null;
            const skipRetainRatchet = (rt.lastBudgetTrimAt > 0 && (rt.balanceUpdatedAt ?? 0) <= rt.lastBudgetTrimAt)
              || rt.quoter.hasUnsettledLiveSlots();
            this.reevaluateVenueMarginGuard(rt, avail, margin, ratio, skipRetainRatchet);
            if (this.mode === 'live' && this.status === 'running') {
              this.triggerFastBalanceRefresh(this.stopCtrl.signal);
            }
          }
        }
      }

      if (this.scannerConfigChanged(prevConfig, saved.config)) {
        this.lastScanAt = 0;
      }
      this.readGeneration++;
      this.syncFeedSubscriptions();
      await this.recorder.updateConfig({
        sessionId: this.sessionId,
        configRevision: this.configRevision,
        config: this.config,
        shadowRunning: this.status === 'shadow' && this.mode === 'shadow',
        at: this.now(),
      });
      return { referenceId: `rev-${saved.revision}`, value: this.stateView() };
    });
  }

  start(
    input: { requestId: string; mode: WickMode; confirmLive?: boolean; clearHalt?: boolean; expectedRevision?: number; expectedSessionId?: string },
    sessionId: string,
  ): Promise<WickStateView> {
    // 冷却预检占用队列时，急停可越过排队中的启动，且不会轮转会话。请求必须绑定入队时的代数。
    const myGen = this.lifecycleGeneration;
    const duringEmergency = [...this.inFlightCommands.values()].some(c => c.operation === 'emergency-cancel');
    return this.runIdempotent('start', input.requestId, sessionId, input, 'cex-wick-session', async () => {
      this.assertOpen();
      if (duringEmergency) throw new ContractError(409, 'interrupted', '急停撤单尚未完成，请等待撤单结束后再启动');
      if (this.observeOnly && input.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，请先配置 Gate / Bitget 与 Binance 实盘账户凭据后再启动实盘');
      }
      this.assertStartStillValid(myGen);

      if (input.expectedRevision !== undefined && input.expectedRevision !== this.configRevision) {
        throw new ContractError(409, 'revision_conflict', `风控配置已更新至修订 #${this.configRevision}，请刷新核对后再启动`);
      }
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== this.sessionId) {
        throw new ContractError(409, 'session_conflict', `会话已变更（当前 ${this.sessionId}），请刷新核对后再启动`);
      }

      if (this.status === 'halted') {
        if (!input.clearHalt) throw new ContractError(409, 'halted', `当前处于异常停机状态（${this.haltReason ?? '需人工核实'}），请核实后勾选解除停机`);
        if (this.store.listAttentionPositions().length > 0) {
          throw new ContractError(409, 'attention_pending', '仍有待人工核对（attention）仓位，请先核实归档后再启动');
        }
      }

      if (this.enabledConfiguredVenues().length === 0) {
        throw new ContractError(400, 'no_venue_enabled', 'Gate 和 Bitget 接针开关均已关闭或未配置账户，请至少启用一个已配场馆后再启动');
      }

      if (input.mode === 'shadow') {
        if (this.status === 'running') {
          throw new ContractError(409, 'live_active', '当前正在实盘运行，请先停止实盘后再切换影子观测');
        }
        const livePos = this.store.listActivePositions('live');
        if (livePos.length > 0) {
          throw new ContractError(409, 'live_positions_open', `仍有 ${livePos.length} 笔未平实盘持仓，无法切换影子模式`);
        }
        const liveOrders = this.store.listActiveOrders('live');
        if (liveOrders.length > 0) {
          throw new ContractError(409, 'live_orders_open', `仍有 ${liveOrders.length} 笔未终结实盘挂单，无法切换影子模式`);
        }
      }

      if (input.mode === 'live') {
        if (!input.confirmLive) {
          throw new ContractError(400, 'confirm_required', '启动实盘模式须勾选风险确认');
        }
        if (this.store.listAttentionPositions().length > 0) {
          throw new ContractError(409, 'attention_pending', '存在待人工核对仓位，无法启动实盘');
        }
        const today = this.todayStatsFor('live');
        if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
          throw new ContractError(409, 'daily_loss_limit', `今日实盘已实现亏损 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}`);
        }
        let bals: VenueBalanceReads;
        try {
          bals = await this.runLivePreflight(this.stopCtrl.signal, () => this.assertStartStillValid(myGen));
        } catch (error) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(409, 'preflight_failed', `实盘启动前检查失败：${sanitizeErrorText(error)}`);
        }
        this.applyVenueBalances(bals);
      }

      await Promise.all([...this.venueRuntimes.values()].map(async rt => {
        if (rt.quoter.activeOrderCount() > 0) {
          await rt.quoter.cancelAll(this.mode, this.stopCtrl.signal);
        }
      }));
      this.assertStartStillValid(myGen);

      await this.refreshUniverse(this.stopCtrl.signal, input.mode === 'live' ? 'start' : null).catch(err => {
        this.log(`启动选币扫描失败：${sanitizeErrorText(err)}`);
      });
      this.assertStartStillValid(myGen);
      if (input.mode === 'live' && this.l205Claims) {
        const denied = await this.requestClaims(this.universe.active.map(u => u.venueKey), 'start', this.stopCtrl.signal);
        this.assertStartStillValid(myGen);
        this.applyClaimDenials(denied);
      }
      if (input.mode === 'shadow') {
        let quoterCount = 0;
        for (const rt of this.venueRuntimes.values()) quoterCount += rt.quoter.activeOrderCount();
        if (
          this.status === 'running'
          || this.store.listActivePositions('live').length > 0
          || this.store.listActiveOrders('live').length > 0
          || quoterCount > 0
        ) {
          throw new ContractError(409, 'live_active', '存在实盘运行态、未平实盘持仓或未撤清挂单，无法切换影子模式');
        }
      }
      if (this.store.listActiveOrders('live').length || this.store.listUnsettledHedges().length || this.store.listUnaccountedOrders().length) {
        throw new ContractError(409, 'orders_pending', '实盘原委托仍有未确认的终态或成交，请先核对');
      }

      if (input.mode === 'live') {
        await this.recorder.endSession('switch_to_live', this.now());
        this.assertStartStillValid(myGen);
        this.effectiveLeverageByKey.clear();
        this.leverageBackoffUntil.clear();
        for (const rt of this.venueRuntimes.values()) rt.lastBudgetTrimAt = 0;
        this.startLivePrivateStreams();
      } else {
        this.stopLivePrivateStreams();
        for (const rt of this.venueRuntimes.values()) rt.otherMarginDragUsd = 0;
      }

      this.assertStartStillValid(myGen);
      this.haltReason = null;
      this.mode = input.mode;
      this.status = input.mode === 'live' ? 'running' : 'shadow';
      this.pauseReason = null;
      this.lossCooldownUntil = null;
      this.recoveryNotice = null;
      this.binanceOutageGuarded = false;
      this.resetVenueStreamGuards(null);
      void this.feed.warmIps();
      this.syncFeedSubscriptions();
      this.bumpSessionId();
      this.persistRuntimeState(this.status);
      if (input.mode === 'shadow') {
        await this.recorder.startSession({
          sessionId: this.sessionId,
          reason: 'shadow_start',
          configRevision: this.configRevision,
          config: this.config,
          at: this.now(),
        });
        if (this.universe.scannedAt > 0) {
          this.recorder.recordUniverseScan(this.universe);
        }
      }

      this.notifyAlert(
        'cex-wick-progress',
        `【CEX 接针已启动】模式：${input.mode === 'live' ? '实盘 (live)' : '影子观测 (shadow)'}，候选标的 ${this.universe.active.length} 个（Gate ${this.universe.active.filter(u => u.venue === 'gate').length} / Bitget ${this.universe.active.filter(u => u.venue === 'bitget').length}）`,
      );
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  private assertStartStillValid(expectedGen: number): void {
    if (this.stopping || this.dbClosed || this.lifecycleGeneration !== expectedGen) {
      throw new ContractError(409, 'interrupted', '启动过程已被停机或急停指令中断');
    }
    this.beforeStartCheck?.();
  }

  private assertNotInterrupted(expectedGen: number, label: string): void {
    if (this.status === 'halted' || this.lifecycleGeneration !== expectedGen) {
      throw new ContractError(409, 'halted', `${label}期间状态已变更（${this.haltReason ?? this.status}），请刷新核对`);
    }
  }

  pause(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('pause', input.requestId, sessionId, input, 'cex-wick-session', async () => {
      this.assertSessionMatch(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于异常停机状态，不能暂停，请先核实异常后重新启动');
      }
      const hadCooldown = this.lossCooldownUntil !== null;
      this.lossCooldownUntil = null;
      if (this.status === 'stopped') return { referenceId: this.sessionId, value: this.stateView() };
      const pauseReason = '页面人工暂停开新单（在途持仓继续监控平仓）';
      if (this.status === 'paused') {
        if (hadCooldown) {
          this.pauseReason = pauseReason;
          this.recoveryNotice = null;
          this.persistRuntimeState('paused', { pauseReason, lossCooldownUntil: null });
        }
        return { referenceId: this.sessionId, value: this.stateView() };
      }
      const myGen = ++this.lifecycleGeneration;
      this.status = 'pausing';
      this.readGeneration++;
      this.persistRuntimeState('paused', { pauseReason, lossCooldownUntil: null });
      await Promise.all([...this.venueRuntimes.values()].map(rt => rt.quoter.cancelAll(this.mode, this.stopCtrl.signal)));
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '暂停');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      this.assertNotInterrupted(myGen, '暂停');
      this.status = 'paused';
      this.pauseReason = pauseReason;
      this.recoveryNotice = null;
      await this.recorder.endSession('pause', this.now());
      this.persistRuntimeState('paused');
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('stop', input.requestId, sessionId, input, 'cex-wick-session', async () => {
      this.assertSessionMatch(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于异常停机状态，不能通过停止解除停机，请核实异常后使用启动解除');
      }
      this.lossCooldownUntil = null;
      const myGen = ++this.lifecycleGeneration;
      this.status = 'pausing';
      this.readGeneration++;
      const preHasLivePos = this.store.listActivePositions('live').length > 0;
      this.persistRuntimeState(preHasLivePos ? 'paused' : 'stopped', {
        mode: preHasLivePos ? 'live' : this.mode,
        pauseReason: preHasLivePos ? '已发起停止撤单，因存在未平实盘持仓保持暂停' : null,
        lossCooldownUntil: null,
      });
      await Promise.all([...this.venueRuntimes.values()].map(rt => rt.quoter.cancelAll(this.mode, this.stopCtrl.signal)));
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '停止');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      this.assertNotInterrupted(myGen, '停止');

      if (this.mode === 'shadow') {
        await this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config);
        this.unwinder.closeShadowPositionsOnStop();
        this.shadowPositionKeys.clear();
      }

      const activeLive = this.store.listActivePositions('live');
      if (activeLive.length > 0) {
        await this.recorder.endSession('stop', this.now());
        this.status = 'paused';
        this.mode = 'live';
        this.pauseReason = `已撤清全部接针挂单，但仍有 ${activeLive.length} 笔未平实盘持仓，请先强平或待其平仓完成后再完全停止`;
        this.recoveryNotice = null;
        this.persistRuntimeState('paused');
        return { referenceId: this.sessionId, value: this.stateView() };
      }

      const remainingLiveOrders = this.store.listActiveOrders('live').length;
      const unsettledLiveHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live').length;
      const unaccountedLiveOrders = this.store.listUnaccountedOrders().filter(o => o.mode === 'live').length;
      let activeQuoterOrders = 0;
      for (const rt of this.venueRuntimes.values()) activeQuoterOrders += rt.quoter.activeOrderCount();
      if (activeQuoterOrders > 0 || remainingLiveOrders > 0 || unsettledLiveHedges > 0 || unaccountedLiveOrders > 0) {
        await this.recorder.endSession('stop', this.now());
        this.status = 'paused';
        this.mode = this.observeOnly ? 'shadow' : 'live';
        this.pauseReason = unsettledLiveHedges > 0 || unaccountedLiveOrders > 0
          ? `仍有 ${unsettledLiveHedges} 笔未结对冲或 ${unaccountedLiveOrders} 笔待记账实盘委托，已保持暂停等待核对后再停`
          : `仍有 ${Math.max(activeQuoterOrders, remainingLiveOrders)} 笔${this.observeOnly ? '模拟' : '实盘'}挂单未确认撤清，已保持暂停继续补撤与对账`;
        this.recoveryNotice = null;
        this.persistRuntimeState('paused');
        return { referenceId: this.sessionId, value: this.stateView() };
      }

      await this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config);
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '停止');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      this.assertNotInterrupted(myGen, '停止');

      this.feed.stop();
      this.stopAllVenuePublicFeeds();
      this.stopLivePrivateStreams();
      await this.recorder.endSession('stop', this.now());
      this.status = 'stopped';
      this.pauseReason = null;
      this.recoveryNotice = null;
      this.resetVenueStreamGuards(null);
      this.persistRuntimeState('stopped');
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  emergencyCancel(input: { requestId: string; expectedSessionId?: string; reason?: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('emergency-cancel', input.requestId, sessionId, input, 'cex-wick-session', async () => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== this.sessionId) {
        throw new ContractError(409, 'session_conflict', `会话已变更（当前 ${this.sessionId}），请刷新核对`);
      }
      const generation = ++this.lifecycleGeneration;
      this.lossCooldownUntil = null;
      this.readGeneration++;
      const cancelMode = this.mode;
      const customNote = input.reason ? sanitizeErrorText(input.reason, 80) : '';
      const label = customNote ? `手动急停撤单（${customNote}）` : '手动急停撤单';
      // 先关闭报价入口，等待撤单期间仍走暂停态的对账和减险。撤单失败也不能恢复运行。
      if (this.status !== 'halted' && this.status !== 'stopped') {
        this.status = 'paused';
        this.pauseReason = `${label}，已暂停开新单，撤单结果待核对`;
        this.recoveryNotice = null;
        if (this.store.listActivePositions('live').length > 0) this.mode = 'live';
      }
      if (this.status !== 'halted') this.persistRuntimeState(this.status);
      this.cooldownResume?.abort();
      this.onStateChange();
      const cancellations = await Promise.allSettled([
        ...[...this.venueRuntimes.values()].map(rt => rt.quoter.cancelAll(cancelMode, this.stopCtrl.signal)),
        this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config),
      ]);
      if (!this.stopping && !this.dbClosed) await this.recorder.endSession('emergency_cancel', this.now());
      // 停服可能在任一路撤单或录制收尾期间关闭账本，不能据此确认撤清。
      if (this.stopping || this.dbClosed
        || cancellations.some(r => r.status === 'rejected' || (r.value && r.value.failed > 0))
        || this.store.listActiveOrders(cancelMode).length > 0) {
        const reason = '急停后仍有撤单结果待核对，请检查两所挂单和持仓';
        this.notifyAlert('cex-wick-fault', `【CEX 接针紧急撤单】${reason}`);
        throw new ContractError(409, 'cancel_pending', reason);
      }
      if (this.status === 'paused' && this.lifecycleGeneration === generation) {
        this.pauseReason = `${label}，已撤回挂单并暂停开新单，核对持仓后可手动启动`;
        this.readGeneration++;
        this.persistRuntimeState('paused');
      }
      this.notifyAlert('cex-wick-fault', '【CEX 接针紧急撤单】已撤回挂单，请核对两所持仓后再启动');
      return { referenceId: this.sessionId, value: this.stateView() };
    }, this.cooldownResume === null); // 自动恢复在等外部预检时，急停须使用原会话立即撤单。
  }

  forceUnwindPosition(input: { requestId: string; positionId: string; expectedSessionId?: string }, sessionId: string): Promise<WickPositionRecord> {
    return this.runIdempotent('unwind', input.requestId, sessionId, input, 'cex-wick-position', async () => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== this.sessionId) {
        throw new ContractError(409, 'session_conflict', `会话已变更（当前 ${this.sessionId}），请刷新核对`);
      }
      const updated = await this.unwinder.forceUnwind(input.positionId, this.config, this.stopCtrl.signal);
      this.onStateChange();
      return { referenceId: updated.id, value: updated };
    }, false);
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: string }, sessionId: string): Promise<WickPositionRecord> {
    return this.runIdempotent('dismiss', input.requestId, sessionId, input, 'cex-wick-position', async () => {
      const updated = this.unwinder.dismissAttention(input.positionId, input.note ?? '');
      this.onStateChange();
      return { referenceId: updated.id, value: updated };
    });
  }

  // ---- Main Step Loop & Risk Guards ------------------------------------------------------------------

  async stepOnce(signal: AbortSignal): Promise<void> {
    if (this.dbClosed || this.stopping || signal.aborted) return;
    const at = this.now();

    if (this.status === 'halted') {
      this.sweepWhileHalted(at, signal);
      return;
    }
    if (this.status === 'stopped' || this.status === 'pausing' || this.status === 'draining') {
      return;
    }

    // 1. Prune old telemetry & commands hourly
    if (at - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
      this.lastPruneAt = at;
      try { this.store.prune(at); } catch { /* ignore */ }
    }

    // 2. Check loss-cooldown expiry (auto-resume shadow/live if expired)
    if (this.status === 'paused' && this.lossCooldownUntil !== null && at >= this.lossCooldownUntil) {
      // Serialize automatic resume with venue changes so an old preflight cannot authorize a new configuration.
      if (this.cooldownResume) return;
      const generation = this.lifecycleGeneration;
      const deadline = this.lossCooldownUntil;
      const resume = this.cooldownResume = new AbortController();
      const resumeSignal = anySignal([signal, this.stopCtrl.signal, resume.signal]);
      try {
        await this.runSerialized(() => this.handleCooldownExpiry(resumeSignal, at, generation, deadline));
      } finally {
        this.cooldownResume = null;
      }
      const afterCooldown = this.status as WickEngineStatus;
      if (afterCooldown !== 'running' && afterCooldown !== 'shadow') return;
    }

    // 3. Re-check live credential integrity if configured (L207)
    if (this.mode === 'live' && this.isCredentialsValid && !this.isCredentialsValid()) {
      this.enterHalted('磁盘上的 CEX 接针凭据文件已被移除、改写或权限异常，实盘已强制停机');
      return;
    }

    // 4. Naked exposure watchdog
    this.checkNakedExposure(at);
    if ((this.status as WickEngineStatus) === 'halted') return;

    // 5. Paused state: keep unwinding active positions & reconciling stuck slots
    if (this.status === 'paused') {
      await this.unwinder.tick(this.config, signal);
      const reconcileInterval = this.mode === 'live' ? RECONCILE_DEGRADED_MS : RECONCILE_HEALTHY_MS;
      if (this.mode === 'live' && at - this.lastReconcileAt >= reconcileInterval && !this.reconcileInFlight) {
        this.reconcileInFlight = true;
        void this.reconcileLiveState(signal).finally(() => { this.reconcileInFlight = false; });
      }
      if (this.mode === 'live' && at - this.lastBalanceAt >= BALANCE_INTERVAL_MS && !this.balanceInFlight) {
        this.balanceInFlight = true;
        void this.refreshBalances(signal).finally(() => { this.balanceInFlight = false; });
      }
      this.recorder.flush(at);
      this.onStateChange();
      return;
    }

    // 6. Active mode (running or shadow): evaluate WS health (Binance global + per-venue independent)
    this.evaluateOutageGuards(at);

    // 7. Refresh universe scan periodically
    const scanIntervalMs = this.config.scanIntervalSec * 1_000;
    const scanDue = this.universe.scannedAt === 0
      ? (this.lastScanAt === 0 || at - this.lastScanAt >= SCAN_ERROR_RETRY_MS)
      : (at - this.universe.scannedAt >= scanIntervalMs && at - this.lastScanAt >= SCAN_ERROR_RETRY_MS);
    if (scanDue && !this.scanInFlight) {
      this.scanInFlight = true;
      void this.refreshUniverse(signal, this.mode === 'live' ? 'scan' : null)
        .catch(err => { this.log(`选币扫描异常：${sanitizeErrorText(err)}`); })
        .finally(() => {
          this.scanInFlight = false;
          this.onStateChange();
        });
    } else if (this.mode === 'live' && this.l205Claims && at - this.lastClaimTopUpAt >= CLAIM_TOP_UP_MS) {
      const missing = this.universe.active
        .filter(u => this.config.venues[u.venue].enabled && !this.heldClaims.has(u.venueKey))
        .map(u => u.venueKey);
      if (missing.length > 0) {
        this.lastClaimTopUpAt = at;
        void this.requestClaims(missing, 'scan', signal).then(denied => {
          this.applyClaimDenials(denied);
        }).catch(() => undefined);
      }
    }

    // 8. Refresh live balances & leverage per venue
    if (this.mode === 'live') {
      const hasAnyStale = this.enabledConfiguredVenues().some(rt => this.isVenueBalanceStale(rt));
      const balanceEvery = hasAnyStale ? FAST_BALANCE_REFRESH_MS : BALANCE_INTERVAL_MS;
      if (at - this.lastBalanceAt >= balanceEvery && !this.balanceInFlight) {
        this.balanceInFlight = true;
        void this.refreshBalances(signal).finally(() => { this.balanceInFlight = false; });
      }
      this.ensureEffectiveLeverageForActiveUniverse(signal, at);
    }

    // 9. Poll EMA basis across active symbols
    if (at - this.lastBasisPollAt >= BASIS_POLL_MS && !this.basisPollInFlight) {
      this.basisPollInFlight = true;
      void Promise.allSettled(
        this.enabledConfiguredVenues().map(rt => rt.quoter.pollBasis(this.universe.active, signal, this.config, this.universe.scannedAt)),
      ).finally(() => {
        this.lastBasisPollAt = this.now();
        this.basisPollInFlight = false;
      });
    }

    // 10. Compute global cap remaining & reconcile quotes independently per enabled venue
    await this.reconcileAllVenues(signal);

    // 11. Unwind open positions & flush shadow recorder
    await this.unwinder.tick(this.config, signal);
    if (this.status === 'shadow') {
      this.recorder.flush(at);
    }

    // 12. Periodic live reconciliation
    if (this.mode === 'live') {
      const anyDegraded = this.binanceOutageGuarded || this.enabledConfiguredVenues().some(rt => rt.wsOutageGuarded);
      const reconcileInterval = anyDegraded ? RECONCILE_DEGRADED_MS : RECONCILE_HEALTHY_MS;
      if (at - this.lastReconcileAt >= reconcileInterval && !this.reconcileInFlight) {
        this.reconcileInFlight = true;
        void this.reconcileLiveState(signal).finally(() => { this.reconcileInFlight = false; });
      }
    }

    this.onStateChange();
  }

  private async reconcileAllVenues(signal: AbortSignal): Promise<void> {
    const activePositions = this.store.listActivePositions(this.mode);
    const openPosNotional = activePositions.reduce((sum, p) => {
      const n = Number(p.catchQty) * Number(p.catchAvgPrice);
      return sum + (Number.isFinite(n) ? n : 0);
    }, 0);
    const activePosCount = activePositions.length;

    const enabled = this.enabledConfiguredVenues();
    this.reconcileVenueFlip = !this.reconcileVenueFlip;
    const orderedEnabled = this.reconcileVenueFlip && enabled.length > 1
      ? [...enabled].reverse()
      : enabled;

    const blockedByVenue = new Map<CatchVenueId, Set<string>>();
    for (const rt of enabled) blockedByVenue.set(rt.venue, new Set<string>());
    for (const p of activePositions) blockedByVenue.get(p.venue)?.add(p.symbol);
    for (const ex of this.universe.excluded) {
      if (ex.category === 'l205' && ex.venue !== 'shared') blockedByVenue.get(ex.venue)?.add(ex.symbol);
    }
    if (this.mode === 'live') {
      for (const rt of enabled) {
        for (const u of this.universe.active) {
          if (u.venue !== rt.venue) continue;
          const lev = this.effectiveLeverageByKey.get(u.venueKey);
          if (!lev) blockedByVenue.get(rt.venue)!.add(u.symbol);
        }
      }
    }

    for (const rt of orderedEnabled) {
      if (signal.aborted || this.dbClosed) break;
      let siblingQuoteNotional = 0;
      let siblingQuoteSymbols = 0;
      for (const other of enabled) {
        if (other === rt) continue;
        siblingQuoteNotional += other.quoter.activeOrderNotionalUsd();
        siblingQuoteSymbols += other.quoter.activeSlotSymbols().size;
      }
      const globalRemainingNotionalUsd = Math.max(0, this.config.maxTotalNotionalUsd - openPosNotional - siblingQuoteNotional);
      const globalRemainingActiveSymbols = Math.max(0, this.config.maxActiveSymbols - activePosCount - siblingQuoteSymbols);
      const { input } = this.computeVenueBudgetSummary(rt);
      const marginBudget: QuoteMarginBudgetInput | null = input
        ? { ...input, globalRemainingNotionalUsd, globalRemainingActiveSymbols }
        : this.mode === 'shadow'
          ? {
            enterBudgetUsd: this.config.venues[rt.venue].maxTotalNotionalUsd,
            retainBudgetUsd: this.config.venues[rt.venue].maxTotalNotionalUsd,
            allowNewPlaces: true,
            quoteMarginFactor: 1,
            effectiveLeverageOf: () => this.config.venues[rt.venue].leverage,
            globalRemainingNotionalUsd,
            globalRemainingActiveSymbols,
          }
          : null;

      try {
        await rt.quoter.reconcileAll({
          universe: this.universe.active,
          universeScannedAt: this.universe.scannedAt,
          config: this.config,
          mode: this.mode,
          canOpenNew: this.canVenueQuote(rt),
          blockedSymbols: blockedByVenue.get(rt.venue) ?? new Set(),
          marginBudget,
          signal,
        });
      } catch (err) {
        this.log(`${rt.venue.toUpperCase()} 调度协调异常（已隔离）：${sanitizeErrorText(err, 160)}`);
      }
    }
  }

  private evaluateOutageGuards(at: number): void {
    const binHealth = this.feed.health();
    const binConnected = binHealth.connected && this.feed.isFresh(this.config.bookFreshnessMs * 3);

    // Track Binance feed transitions
    if (binConnected && !this.lastBinanceConnected) {
      this.binanceStableSince = at;
    } else if (!binConnected) {
      this.binanceStableSince = null;
    }
    this.lastBinanceConnected = binConnected;

    const warmupDone = binHealth.startedAt === null || at - binHealth.startedAt >= WS_WARMUP_MS;
    if (!binConnected && warmupDone && !this.binanceOutageGuarded && (binHealth.startedAt !== null || binHealth.outageCount > 0)) {
      this.binanceOutageGuarded = true;
      this.log('Binance 行情断流或过期，已暂停双场馆新接针挂单并紧急撤单');
      this.recorder.markOutage('binance', binHealth.lastError ?? 'binance_ws_outage', at);
      for (const rt of this.venueRuntimes.values()) {
        rt.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(() => undefined);
      }
    } else if (this.binanceOutageGuarded && binConnected && this.binanceStableSince !== null && at - this.binanceStableSince >= WS_STABLE_RECOVERY_MS) {
      this.binanceOutageGuarded = false;
      this.log('Binance 行情已稳定恢复，解除全局 WS 断流保护');
    }

    // Per-venue independent WS outage guard (single-venue fault isolation!)
    for (const rt of this.venueRuntimes.values()) {
      const venueEnabled = this.config.venues[rt.venue].enabled;
      if (!venueEnabled) {
        rt.wsOutageGuarded = false;
        rt.pausedReason = null;
        continue;
      }
      const pubHealth = rt.publicFeed.health();
      const pubOk = pubHealth.connected;
      const privOk = this.mode === 'shadow'
        ? true
        : (this.isVenueStreamHealthy
          ? this.isVenueStreamHealthy(rt.venue)
          : (rt.privateStream ? rt.privateStream.isConnected() : true));
      const bothOk = pubOk && privOk;

      const inWarmup = rt.streamWarmupUntil !== null && at < rt.streamWarmupUntil;
      if (bothOk) {
        if (rt.streamStableSince === null) rt.streamStableSince = at;
        if (rt.wsOutageGuarded && at - rt.streamStableSince >= WS_STABLE_RECOVERY_MS) {
          rt.wsOutageGuarded = false;
          rt.pausedReason = null;
          this.log(`${rt.venue.toUpperCase()} WS 流已稳定恢复，单独恢复该场馆接针报价`);
        }
      } else {
        rt.streamStableSince = null;
        if (!inWarmup && !rt.wsOutageGuarded && (pubHealth.lastMessageAt !== null || this.mode === 'live')) {
          rt.wsOutageGuarded = true;
          rt.pausedReason = !pubOk ? `${rt.venue.toUpperCase()} 公共行情流断开` : `${rt.venue.toUpperCase()} 私有订单流断开`;
          this.log(`${rt.pausedReason}，已仅暂停 ${rt.venue.toUpperCase()} 新报价（其余场馆继续运行）`);
          this.recorder.markOutage(rt.venue, rt.pausedReason, at);
          rt.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(() => undefined);
        }
      }
    }
  }

  private async handleCooldownExpiry(signal: AbortSignal, at: number, generation: number, deadline: number): Promise<void> {
    const current = () => !signal.aborted && !this.stopping && !this.dbClosed && this.lifecycleGeneration === generation
      && this.status === 'paused' && this.lossCooldownUntil === deadline;
    if (!current() || this.store.getRuntimeState()?.desiredStatus === 'halted') return;
    if (this.mode === 'live') {
      try {
        const bals = await this.runLivePreflightWithRetry(signal);
        if (!current()) return;
        this.applyVenueBalances(bals);
        if (this.l205Claims) {
          const denied = await this.requestClaims(this.universe.active.map(u => u.venueKey), 'cooldownResume', signal);
          if (!current()) return;
          this.applyClaimDenials(denied);
        }
      } catch (err) {
        if (!current()) return;
        this.lossCooldownUntil = null;
        this.pauseReason = `连亏冷却到期，但实盘预检未通过：${sanitizeErrorText(err)}`;
        this.persistRuntimeState('paused');
        this.notifyAlert('cex-wick-fault', `【CEX 接针自动恢复失败】${this.pauseReason}`);
        return;
      }
    } else {
      await this.recorder.startSession({
        sessionId: this.sessionId,
        reason: 'cooldown_resume',
        configRevision: this.configRevision,
        config: this.config,
        at,
      });
    }
    if (!current()) return;
    this.lossCooldownUntil = null;
    this.status = this.mode === 'live' ? 'running' : 'shadow';
    if (this.mode === 'live') this.startLivePrivateStreams();
    this.pauseReason = null;
    this.haltReason = null;
    this.syncFeedSubscriptions();
    this.bumpSessionId();
    this.persistRuntimeState(this.status);
    this.notifyAlert('cex-wick-progress', `【CEX 接针连亏冷却结束】已自动恢复${this.mode === 'live' ? '实盘运行' : '影子观测'}`);
  }

  private checkNakedExposure(at: number): void {
    if (this.mode !== 'live' || this.dbClosed) return;
    const active = this.store.listActivePositions('live');
    const seenIds = new Set<string>();
    for (const pos of active) {
      if (pos.status === 'hedging' || pos.status === 'attention' || pos.status === 'closed') continue;
      seenIds.add(pos.id);
      const openDiff = sub(sub(pos.catchQty, pos.catchClosedQty), sub(pos.binanceQty, pos.binanceClosedQty));
      const absDiff = cmp(openDiff, '0') < 0 ? sub('0', openDiff) : openDiff;
      const diffUsd = Number(absDiff) * Number(pos.catchAvgPrice);
      if (Number.isFinite(diffUsd) && diffUsd > this.config.maxNakedExposureUsd) {
        const since = this.nakedSince.get(pos.id) ?? at;
        if (!this.nakedSince.has(pos.id)) this.nakedSince.set(pos.id, at);
        if (at - since >= this.config.maxNakedDurationSec * 1_000) {
          this.enterHalted(
            `${pos.venue.toUpperCase()} ${pos.symbol} 裸露净差约 $${diffUsd.toFixed(1)} 持续 ${Math.round((at - since) / 1000)}s 超过上限 $${this.config.maxNakedExposureUsd}`,
          );
          return;
        }
      } else {
        this.nakedSince.delete(pos.id);
      }
    }
    for (const key of [...this.nakedSince.keys()]) {
      if (!seenIds.has(key)) this.nakedSince.delete(key);
    }
  }

  private checkConsecutiveLossesAndLimit(mode: WickMode): void {
    if (mode !== this.mode || this.status === 'halted' || this.dbClosed) return;
    const at = this.now();
    const today = this.todayStatsFor(mode, at);
    if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
      this.enterHalted(
        `${mode === 'live' ? '实盘' : '影子'}当日累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}`,
      );
      return;
    }
    if (today.consecutiveLosses >= this.config.maxConsecutiveLosses && this.status === 'running') {
      const coolUntil = at + this.config.lossPauseMinutes * 60_000;
      this.status = 'paused';
      this.lossCooldownUntil = coolUntil;
      this.pauseReason = `实盘连续亏损 ${today.consecutiveLosses} 笔，进入 ${this.config.lossPauseMinutes} 分钟冷却暂停`;
      this.persistRuntimeState('paused');
      for (const rt of this.venueRuntimes.values()) {
        void rt.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(() => undefined);
      }
      this.notifyAlert('cex-wick-fault', `【CEX 接针连亏暂停】${this.pauseReason}`);
    }
  }

  async refreshUniverse(signal: AbortSignal, claimReason: WickClaimReason | null = null): Promise<UniverseSnapshot> {
    this.lastScanAt = this.now();
    const prevEmaBasis = new Map<VenueSymbolKey, number>();
    for (const [venue, rt] of this.venueRuntimes.entries()) {
      for (const [sym, ema] of rt.quoter.getEmaBasisMap().entries()) {
        prevEmaBasis.set(venueSymbolKey(venue, sym), ema);
      }
    }
    let next = await this.scanner.scan(this.config, prevEmaBasis, signal);
    if (next.venueErrors) {
      for (const [venue, err] of Object.entries(next.venueErrors)) {
        if (err) this.log(`选币扫描异常（${venue.toUpperCase()}）：${err}`);
      }
    }
    if (claimReason && this.mode === 'live' && this.l205Claims && next.active.length > 0) {
      const keys = next.active.filter(u => this.config.venues[u.venue].enabled).map(u => u.venueKey);
      const denied = await this.requestClaims(keys, claimReason, signal);
      if (denied.size > 0) {
        const filteredActive: UniverseSymbolEntry[] = [];
        const excluded = [...next.excluded];
        const blocked = new Set(next.l205BlockedSymbols);
        for (const u of next.active) {
          const reason = denied.get(u.venueKey);
          if (reason) {
            blocked.add(u.symbol);
            excluded.push({ venue: u.venue, symbol: u.symbol, reason, category: 'l205' });
          } else {
            filteredActive.push(u);
          }
        }
        next = { ...next, active: filteredActive, excluded, l205BlockedSymbols: [...blocked].sort() };
      }
    }

    this.universe = next;
    this.universeByKey.clear();
    for (const u of next.active) {
      this.universeByKey.set(u.venueKey, u);
      const q = this.venueRuntimes.get(u.venue)?.quoter;
      if (q && q.getEmaBasisMap().get(u.symbol) === undefined) {
        q.observeVenueMid(u.symbol, u.catchMid, u.binanceMid);
      }
    }
    this.readGeneration++;
    this.syncFeedSubscriptions();
    if (this.status === 'shadow') {
      this.recorder.recordUniverseScan(next);
    }
    return next;
  }

  private scannerConfigChanged(a: WickConfig, b: WickConfig): boolean {
    if (
      a.scanIntervalSec !== b.scanIntervalSec
      || a.excludeTopCaps !== b.excludeTopCaps
      || a.allowMultiplier !== b.allowMultiplier
      || a.minBinanceVol24hUsd !== b.minBinanceVol24hUsd
      || a.maxPriceDivergencePct !== b.maxPriceDivergencePct
      || a.maxLiveBasisBps !== b.maxLiveBasisBps
      || a.maxAbsFundingRatePct !== b.maxAbsFundingRatePct
      || a.fundingFreezeMin !== b.fundingFreezeMin
      || a.allowlist.join(',') !== b.allowlist.join(',')
      || a.denylist.join(',') !== b.denylist.join(',')
    ) {
      return true;
    }
    for (const venue of CATCH_VENUES) {
      const va = a.venues[venue];
      const vb = b.venues[venue];
      if (
        va.enabled !== vb.enabled
        || va.maxSymbols !== vb.maxSymbols
        || va.minVol24hUsd !== vb.minVol24hUsd
        || va.minDepth50BpsUsd !== vb.minDepth50BpsUsd
        || va.maxSpreadBps !== vb.maxSpreadBps
        || va.minTrades24h !== vb.minTrades24h
      ) {
        return true;
      }
    }
    return false;
  }

  // ---- Per-Venue Balances, Margin Guard & Adaptive Leverage -------------------------------------------

  private isVenueBalanceStale(rt: VenueRuntime): boolean {
    if (this.mode !== 'live') return false;
    if (rt.balanceUpdatedAt === null) return true;
    return this.now() - rt.balanceUpdatedAt >= BALANCE_STALE_FREEZE_MS;
  }

  private isVenueBalanceFailClosed(rt: VenueRuntime): boolean {
    if (this.mode !== 'live') return false;
    if (rt.balanceUpdatedAt === null) return true;
    return this.now() - rt.balanceUpdatedAt >= BALANCE_STALE_FAILCLOSED_MS;
  }

  private async readVenueBalance(rt: VenueRuntime, signal: AbortSignal): Promise<VenueBalanceRead> {
    const sequence = ++rt.balanceRequested;
    const balance = await rt.adapter.accountBalance({ signal });
    return { sequence, receivedAt: this.now(), balance };
  }

  private applyVenueBalances(bals: VenueBalanceReads): void {
    for (const venue of CATCH_VENUES) {
      const read = bals[venue];
      const rt = this.venueRuntimes.get(venue);
      if (rt && read) this.applySingleVenueBalance(rt, read);
    }
  }

  private applySingleVenueBalance(rt: VenueRuntime, read: VenueBalanceRead): boolean {
    // 预检和独立刷新可能交错，甚至同毫秒返回。只有已应用的更新请求能使当前读数失效。
    if (read.sequence <= rt.balanceApplied) return false;
    rt.balanceApplied = read.sequence;
    const { balance: bal, receivedAt: at } = read;
    this.balancesUpdatedAt = Math.max(this.balancesUpdatedAt ?? 0, at);
    const avail = Number(bal.availableBalance);
    const margin = Number(bal.totalMarginBalance);
    const ratio = Number.isFinite(avail) && Number.isFinite(margin) && margin > 0 ? avail / margin : null;
    rt.availableUsd = bal.availableBalance;
    rt.marginUsd = bal.totalMarginBalance;
    rt.freeRatio = ratio;
    rt.balanceUpdatedAt = at;
    if (bal.totalPositionInitialMargin !== null && bal.totalPositionInitialMargin !== undefined) {
      const posIm = Number(bal.totalPositionInitialMargin);
      if (Number.isFinite(posIm)) rt.venuePositionIMUsd = posIm;
    }
    if (bal.totalOpenOrderInitialMargin !== null && bal.totalOpenOrderInitialMargin !== undefined) {
      const openIm = Number(bal.totalOpenOrderInitialMargin);
      if (Number.isFinite(openIm)) rt.venueOpenOrderIMUsd = openIm;
    }
    const skipRetainRatchet = (rt.lastBudgetTrimAt > 0 && at <= rt.lastBudgetTrimAt) || rt.quoter.hasUnsettledLiveSlots();
    this.reevaluateVenueMarginGuard(rt, avail, margin, ratio, skipRetainRatchet);
    return true;
  }

  private reevaluateVenueMarginGuard(
    rt: VenueRuntime,
    avail: number,
    margin: number,
    ratio: number | null,
    skipRetainRatchet: boolean,
  ): void {
    const minFree = this.config.venues[rt.venue].minFreeMarginRatio;
    if (ratio === null || !Number.isFinite(ratio)) {
      rt.marginGuarded = true;
      return;
    }
    if (!rt.marginGuarded && ratio < minFree) {
      rt.marginGuarded = true;
      rt.pausedReason = `${rt.venue.toUpperCase()} 可用保证金占比 ${(ratio * 100).toFixed(1)}% 低于下限 ${(minFree * 100).toFixed(1)}%`;
      this.log(`${rt.pausedReason}，已仅暂停 ${rt.venue.toUpperCase()} 新接针报价并撤清该场馆挂单`);
      void rt.quoter.cancelAll('live', this.stopCtrl.signal).catch(() => undefined);
    } else if (rt.marginGuarded && ratio >= minFree + MARGIN_GUARD_CLEAR_HYSTERESIS) {
      rt.marginGuarded = false;
      if (rt.pausedReason?.includes('可用保证金占比')) rt.pausedReason = null;
      this.log(`${rt.venue.toUpperCase()} 可用保证金恢复至 ${(ratio * 100).toFixed(1)}%，解除该场馆保证金保护`);
    }
    if (!skipRetainRatchet && rt.marginGuarded) {
      rt.snapRetainCapUsd = Math.max(0, avail - margin * (minFree + MARGIN_RETAIN_BUFFER));
    } else if (!rt.marginGuarded) {
      rt.snapRetainCapUsd = null;
    }
  }

  private onVenueInsufficientMargin(venue: CatchVenueId): void {
    const rt = this.venueRuntimes.get(venue);
    if (!rt || this.mode !== 'live') return;
    rt.quoteMarginFactor = 2;
    this.triggerFastBalanceRefresh(this.stopCtrl.signal);
  }

  private triggerFastBalanceRefresh(signal: AbortSignal): void {
    const at = this.now();
    if (this.balanceInFlight || at - this.lastFastBalanceRequestAt < FAST_BALANCE_REFRESH_MS) return;
    this.lastFastBalanceRequestAt = at;
    this.balanceInFlight = true;
    void this.refreshBalances(signal).finally(() => { this.balanceInFlight = false; });
  }

  private async refreshBalances(signal: AbortSignal): Promise<void> {
    if (this.observeOnly || !this.binanceBinding || this.dbClosed || this.stopping || signal.aborted) return;
    const binanceBinding = this.binanceBinding;
    this.lastBalanceAt = this.now();
    const enabled = this.enabledConfiguredVenues();

    await Promise.allSettled([
      ...enabled.map(async rt => {
        try {
          const [sequence, positions, openOrders] = await Promise.all([
            this.readVenueBalance(rt, signal).then(read => {
              if (signal.aborted || this.stopping || this.dbClosed) return null;
              return this.applySingleVenueBalance(rt, read) ? read.sequence : null;
            }),
            rt.adapter.positions({ signal }).catch(err => {
              this.log(`刷新 ${rt.venue.toUpperCase()} 持仓保证金明细失败：${sanitizeErrorText(err)}`);
              return null;
            }),
            rt.adapter.allOpenOrdersDetailed({ signal }).catch(() => null),
          ]);
          // 明细可晚于新一轮预检或刷新，只补齐本次余额对应的保证金。
          if (signal.aborted || this.stopping || this.dbClosed || sequence !== rt.balanceApplied) return;
          const posIm = positions?.reduce((sum, p) => {
            const qty = Math.abs(Number(p.amount));
            const px = Number(p.markPrice || p.entryPrice);
            const lev = this.effectiveLeverageByKey.get(venueSymbolKey(rt.venue, p.symbol))?.effectiveLeverage ?? this.config.venues[rt.venue].leverage;
            return sum + (Number.isFinite(qty) && Number.isFinite(px) && qty > 0 && px > 0 ? (qty * px) / Math.max(1, lev) : 0);
          }, 0);
          if (posIm !== undefined) rt.venuePositionIMUsd = posIm;
          if (openOrders) {
            let ownOpenIm = 0;
            for (const o of openOrders) {
              if (!o.clientOrderId.startsWith(rt.adapter.orderPrefix)) continue;
              const n = Number(o.price ?? '0') * Number(o.quantity);
              const lev = this.effectiveLeverageByKey.get(venueSymbolKey(rt.venue, o.symbol))?.effectiveLeverage ?? this.config.venues[rt.venue].leverage;
              if (Number.isFinite(n) && n > 0) ownOpenIm += n / Math.max(1, lev);
            }
            rt.venueOpenOrderIMUsd = ownOpenIm;
          }
          if (positions?.length === 0 && rt.availableUsd !== null && Number(rt.availableUsd) > 0 && rt.freeRatio !== null && rt.freeRatio >= this.config.venues[rt.venue].minFreeMarginRatio + MARGIN_ENTER_BUFFER) {
            rt.quoteMarginFactor = 1;
          }
        } catch (err) {
          this.log(`刷新 ${rt.venue.toUpperCase()} 余额失败：${sanitizeErrorText(err)}`);
        }
      }),
      (async () => {
        try {
          if (this.binance.accountBalance) {
            const bal = await this.binance.accountBalance(binanceBinding, { signal });
            if (!signal.aborted && !this.stopping && bal.venue === 'binance') {
              this.binanceAvailableUsd = bal.available;
              this.binanceEquityUsd = bal.equity;
              this.balancesUpdatedAt = this.now();
            }
          }
        } catch (err) {
          this.log(`刷新 Binance 余额失败：${sanitizeErrorText(err)}`);
        }
      })(),
    ]);
  }

  private ensureEffectiveLeverageForActiveUniverse(signal: AbortSignal, at: number): void {
    for (const u of this.universe.active) {
      const rt = this.venueRuntimes.get(u.venue);
      if (!rt || !this.config.venues[u.venue].enabled) continue;
      const targetLev = this.config.venues[u.venue].leverage;
      const current = this.effectiveLeverageByKey.get(u.venueKey);
      if (current && current.targetLeverage === targetLev) continue;
      if (this.leverageInFlight.has(u.venueKey)) continue;
      const backoffUntil = this.leverageBackoffUntil.get(u.venueKey);
      if (backoffUntil !== undefined && at < backoffUntil) continue;

      this.leverageInFlight.add(u.venueKey);
      void this.configureSymbolLeverage(rt, u.symbol, u.venueKey, targetLev, signal).finally(() => {
        this.leverageInFlight.delete(u.venueKey);
      });
    }
  }

  private async configureSymbolLeverage(
    rt: VenueRuntime,
    symbol: string,
    vKey: VenueSymbolKey,
    targetLeverage: number,
    signal: AbortSignal,
  ): Promise<void> {
    const candidates = leverageCandidates(targetLeverage);
    let lastError: unknown = null;
    for (const candidate of candidates) {
      if (signal.aborted || this.stopping) return;
      try {
        const res = await rt.adapter.setLeverage(symbol, candidate, { signal, beforeSend: () => this.assertCredentialsIntact() });
        const confirmed = res.leverage;
        this.effectiveLeverageByKey.set(vKey, {
          targetLeverage,
          effectiveLeverage: confirmed,
          degraded: confirmed < targetLeverage,
          confirmedAt: this.now(),
        });
        this.leverageBackoffUntil.delete(vKey);
        if (confirmed < targetLeverage) {
          this.log(`${rt.venue.toUpperCase()} ${symbol} 目标 ${targetLeverage}x 被挡位限制，已自动降级为 ${confirmed}x`);
        }
        return;
      } catch (err) {
        lastError = err;
        if (isLeverageLimitRejection(err)) continue;
        if (isTransientLeverageError(err)) {
          this.leverageBackoffUntil.set(vKey, this.now() + LEVERAGE_TRANSIENT_BACKOFF_MS);
          return;
        }
        break;
      }
    }
    this.leverageBackoffUntil.set(vKey, this.now() + LEVERAGE_REJECT_BACKOFF_MS);
    this.log(`${rt.venue.toUpperCase()} ${symbol} 设置杠杆 ${targetLeverage}x 失败：${sanitizeErrorText(lastError)}`);
  }

  private releaseLeverageAfterPositionClose(venue: CatchVenueId, symbol: string): void {
    const vk = venueSymbolKey(venue, symbol);
    const info = this.effectiveLeverageByKey.get(vk);
    const target = this.config.venues[venue].leverage;
    if (info && info.targetLeverage !== target) {
      this.effectiveLeverageByKey.delete(vk);
      this.leverageBackoffUntil.delete(vk);
    }
  }

  private async reconcileLiveState(signal: AbortSignal): Promise<void> {
    if (this.dbClosed || this.stopping || signal.aborted) return;
    this.lastReconcileAt = this.now();
    await Promise.allSettled(
      [...this.venueRuntimes.values()].map(async rt => {
        try {
          const openList = await rt.adapter.allOpenOrdersDetailed({ signal });
          if (this.stopping || signal.aborted) return;
          this.assertCredentialsIntact();
          const openMap = new Map(openList.filter(o => o.clientOrderId.startsWith(rt.adapter.orderPrefix)).map(o => [o.clientOrderId, o]));
          await rt.quoter.reconcileStuckSlots(openMap, signal);

          const dbOpen = this.store.listActiveOrders('live', rt.venue);
          for (const ord of dbOpen) {
            if (signal.aborted || this.stopping) break;
            if (openMap.has(ord.clientOrderId)) continue;
            if (this.now() - ord.updatedAt < 5_000) continue;
            this.assertCredentialsIntact();
            try {
              const queried = await rt.adapter.queryOrder(ord.symbol, ord.clientOrderId, { signal, orderId: ord.exchangeOrderId });
              if (queried) {
                const role = roleOfCatchClientOrderId(rt.venue, ord.clientOrderId);
                if (role === 'unwind') {
                  await this.unwinder.handleVenueUnwindUpdate(rt.venue, queried, this.config, signal);
                } else {
                  rt.quoter.handleOrderUpdate(queried, 'live', this.now());
                }
              }
            } catch { /* retry next reconcile cycle */ }
          }
        } catch { /* ignore transient reconcile failure */ }
      }),
    );
  }

  private canSweepHalted(signal: AbortSignal): boolean {
    if (this.status !== 'halted' || this.mode !== 'live' || this.stopping || signal.aborted) return false;
    if (!this.isCredentialsValid || this.isCredentialsValid()) return true;
    if (!this.haltCredentialsAlerted) {
      this.haltCredentialsAlerted = true;
      const reason = 'CEX 接针凭据已失效或变更，停机巡检暂停，请立即人工核对挂单、成交与两腿持仓';
      this.log(reason);
      this.notifyAlert('cex-wick-fault', reason);
    }
    return false;
  }

  /**
   * 实盘停机后的只减险巡检：停机时那一次全撤可能正好失败（停机原因常常就是场馆异常），
   * 所以按降级对账的节奏继续核对挂单与成交，并重发撤单直到全部落地：报价器槽位里的接针单、
   * 账本上仍活动但没有槽位的接针单（停机后重启、冷启动那次撤单失败的遗留）、平仓 maker 挂单
   *（平仓器还在跟踪的由它撤；撤单失败后已被它放弃跟踪的，按账本里的原编号撤）。
   * 不恢复报价，不主动推进平仓；撤销回报里带出的成交仍按原路径入账并配平 Binance 腿。
   */
  private sweepWhileHalted(at: number, signal: AbortSignal): void {
    if (this.reconcileInFlight || !this.canSweepHalted(signal)) return;
    if (at - this.haltedAt < RECONCILE_DEGRADED_MS || at - this.lastReconcileAt < RECONCILE_DEGRADED_MS) return;
    this.reconcileInFlight = true;
    void (async () => {
      await this.reconcileLiveState(signal);
      for (const rt of this.venueRuntimes.values()) {
        if (!this.canSweepHalted(signal)) return;
        let pending = 0;
        let lastError: string | null = null;
        if (rt.quoter.activeOrderCount() > 0) {
          pending += (await rt.quoter.cancelAll('live', signal, { repeatCooldownMs: RECONCILE_DEGRADED_MS })).failed;
        }
        const slotted = new Set(rt.quoter.listSlotSummaries().map(slot => slot.clientOrderId));
        for (const order of this.store.listActiveOrders('live', rt.venue)) {
          if (!this.canSweepHalted(signal)) return;
          const role = roleOfCatchClientOrderId(rt.venue, order.clientOrderId);
          if (slotted.has(order.clientOrderId) || !role) continue;
          try {
            if (role === 'unwind') {
              await this.unwinder.sweepHaltedOrder(order.clientOrderId, this.config, signal, 2 * RECONCILE_DEGRADED_MS);
            } else {
              const res = await rt.adapter.cancelOrder(order.symbol, order.clientOrderId, {
                signal, beforeSend: () => this.beforeCancel(order.clientOrderId, role), orderId: order.exchangeOrderId,
              });
              const final = 'missing' in res
                ? await rt.adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId })
                : res;
              if (final) await this.ingestColdStartOrder(final, signal);
            }
          } catch (error) {
            lastError = sanitizeErrorText(error);
          }
          if (this.store.getOrder(order.clientOrderId)?.closedAt == null) pending++;
        }
        if (!this.canSweepHalted(signal)) return;
        // 数量变化时或每分钟记一次，场馆长时间不确认时不刷屏。
        const last = this.haltSweepLogged.get(rt.venue);
        if (pending > 0 && (!last || last.pending !== pending || at - last.at >= 60_000)) {
          this.haltSweepLogged.set(rt.venue, { pending, at });
          this.log(`${rt.venue.toUpperCase()} 停机后仍有 ${pending} 笔接针或平仓挂单未确认撤销，继续核对并重撤${lastError ? `（最近一次错误：${lastError}）` : ''}`);
        } else if (pending === 0) this.haltSweepLogged.delete(rt.venue);
      }
    })().catch(error => {
      if (!this.stopping) this.log(`停机后撤单巡检异常：${sanitizeErrorText(error)}`);
    }).finally(() => {
      this.reconcileInFlight = false;
      if (!this.dbClosed) this.onStateChange();
    });
  }

  private enterHalted(reason: string): void {
    if (this.dbClosed) return;
    const safeReason = sanitizeErrorText(reason, 200);
    if (this.status === 'halted') {
      this.haltReason = this.haltReason || safeReason;
      return;
    }
    this.lifecycleGeneration++;
    this.status = 'halted';
    this.haltedAt = this.now();
    this.haltSweepLogged.clear();
    this.haltCredentialsAlerted = false;
    this.cooldownResume?.abort();
    this.lossCooldownUntil = null;
    this.pauseReason = null;
    this.haltReason = safeReason;
    this.readGeneration++;
    this.persistRuntimeState('halted');
    for (const rt of this.venueRuntimes.values()) {
      void rt.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(() => undefined);
    }
    void this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config).catch(() => undefined);
    void this.recorder.endSession('halt', this.now()).catch(() => undefined);
    this.notifyAlert('cex-wick-fault', `【CEX 接针异常停机】${safeReason}`);
    this.onStateChange();
  }

  private notifyAlert(category: 'cex-wick-fault' | 'cex-wick-progress', text: string): void {
    try { this.onAlert?.(category, text); } catch { /* ignore */ }
  }
}
