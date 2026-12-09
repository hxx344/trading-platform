// Lifecycle orchestrator for aster-wick: serialized command queue, durable rejection receipts,
// cold-start orphan fill recovery, non-blocking budget-safe schedulers, L205 real-time guards, and idempotent drain.
import { readLastAccount } from './setup.ts';
import { createHash } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import type { AsterAccountBalance, AsterContractSummary, AsterDepth, AsterPremiumIndex, AsterTicker24h, BatchOrderItemResult, LimitMarketRule, LimitOrderReport, LimitOrderRequest, MarketOrderRequest, ModifyLimitOrderRequest, OpenOrderSummary } from '../aster/trading.ts';
import { VenueError, type VenueConnector } from '../connector.ts';
import { ContractError, pageCursor, type AccountBinding, type PageCursor } from '../contracts.ts';
import { cmp, isZero, mul, sub } from '../decimal.ts';
import type { RunContext } from '../executor-module.ts';
import type { FetchLike } from '../live/http.ts';
import { PreflightError } from '../live/permissions.ts';
import { AsterPublicFeed } from './aster-feed.ts';
import { claimKey, type WickClaimReason, type WickL205Claims } from './claims.ts';
import { BinanceBookFeed, type BinanceFeedHealth, type WebSocketFactory } from './binance-feed.ts';
import { WickHedger } from './hedger.ts';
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
import { UniverseScanner, type L205ExclusionResult } from './scanner.ts';
import { openWickStore, wickCommandDigest, type WickStore, type WickTelemetrySummary } from './store.ts';
import {
  normalizeWickConfig,
  sanitizeErrorText,
  WICK_ORDER_PREFIX,
  type UniverseSnapshot,
  type UniverseSymbolEntry,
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

const WS_STABLE_RECOVERY_MS = 10_000;
const WS_WARMUP_MS = 5_000;
const ASTER_STREAM_WARMUP_MS = 15_000;
const PREFLIGHT_TIMEOUT_MS = 8_000;
const PREFLIGHT_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const SCAN_ERROR_RETRY_MS = 15_000;
/** Running live symbols not granted yet are claimed again at most this often (docs/aster-wick.md 22.2). */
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

/** True ONLY for explicit exchange leverage-limit rejections; never matches transient/network/rate-limit/auth errors. */
function isLeverageLimitRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { kind?: unknown; venueCode?: unknown; message?: unknown };
  if (err.kind !== 'rejected') return false;
  const code = typeof err.venueCode === 'number' ? err.venueCode : null;
  if (code === -4028 || code === -2027) return true;
  if (code === -1130 && typeof err.message === 'string' && /leverage|杠杆/i.test(err.message)) return true;
  return false;
}

function isTransientLeverageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  if ((error as { name?: unknown }).name === 'AbortError') return true;
  return (error as { kind?: unknown }).kind !== 'rejected';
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
    .map(p => `${p.id}|${p.status}|${p.asterQty}|${p.asterClosedQty}|${p.binanceQty}|${p.binanceClosedQty}`)
    .sort()
    .join(';');
}

export interface EngineAsterApi {
  allLimitRules(options: { signal: AbortSignal }): Promise<AsterContractSummary[]>;
  limitRule(symbol: string, options: { signal: AbortSignal }): Promise<LimitMarketRule>;
  tickers24h(options: { signal: AbortSignal }): Promise<AsterTicker24h[]>;
  premiumIndex(options: { signal: AbortSignal }): Promise<AsterPremiumIndex[]>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  placeMarket(accountId: string, request: MarketOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  modifyLimit?(accountId: string, request: ModifyLimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  placeBatchLimit?(accountId: string, requests: readonly LimitOrderRequest[], options: { signal: AbortSignal; beforeSend: () => void }): Promise<BatchOrderItemResult[]>;
  modifyBatchLimit?(accountId: string, requests: readonly ModifyLimitOrderRequest[], options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<BatchOrderItemResult[]>;
  cancelAllOpenOrders?(accountId: string, symbol: string, options: { signal: AbortSignal; beforeSend: () => void }): Promise<void>;
  queryOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal }): Promise<LimitOrderReport | null>;
  allOpenOrdersDetailed(accountId: string, options: { signal: AbortSignal }): Promise<OpenOrderSummary[]>;
  positions(accountId: string, options: { signal: AbortSignal }): Promise<unknown>;
  accountBalance(accountId: string, options: { signal: AbortSignal }): Promise<AsterAccountBalance>;
  getPositionMode(accountId: string, options: { signal: AbortSignal }): Promise<'one-way' | 'hedge'>;
  setLeverage(accountId: string, symbol: string, leverage: number, options: { signal: AbortSignal }): Promise<{ symbol: string; leverage: number }>;
  subscribePrefixedOrders(prefix: string, listener: (accountId: string, row: LimitOrderReport) => void): () => void;
}

export interface WickEngineDeps {
  dataDir: string;
  asterAccountName: string;
  asterAccountId: string;
  binanceSource: 'oil' | 'dedicated';
  binanceBinding: AccountBinding;
  aster: EngineAsterApi;
  binance: VenueConnector;
  l205Check: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  /**
   * Same-account L205 arbiter when hedging on the oil Binance account (docs/aster-wick.md 22.2). With it, live quoting
   * only uses symbols the main thread granted, and every tick reads its pushed local L205 set (executor locks, active
   * native-spread rules, Apyx; fail closed when stale or failed). Absent for a dedicated Binance identity.
   */
  l205Claims?: WickL205Claims;
  isAsterStreamHealthy?: () => boolean;
  /** Optional L207 check invoked inside start() before starting a new session. */
  beforeStartCheck?: () => void;
  /** Optional L207 continuous integrity check evaluated before placing new quotes. */
  isCredentialsValid?: () => boolean;
  onAlert?: (category: 'aster-wick-fault' | 'aster-wick-progress', text: string) => void;
  fetchImpl?: FetchLike;
  wsFactory?: WebSocketFactory;
  /** Optional parallel Binance WS racing connection count per shard (1..4; defaults to 3 in production, 1 with custom wsFactory). */
  wsConnections?: number;
  asterWsFactory?: WebSocketFactory;
  now?: () => number;
  log?: (line: string) => void;
  /** Optional overrides for bounded cold-start preflight retries and Aster user-stream warmup (mainly for tests). */
  preflightRetryDelaysMs?: readonly number[];
  preflightTimeoutMs?: number;
  asterStreamWarmupMs?: number;
  /** When false (e.g. fresh generation spawned by page setup()), ignore and clear any persisted runtime intent. */
  allowAutoResume?: boolean;
  /** Optional custom recording sink factory (defaults to dedicated worker thread). */
  recordingSinkFactory?: (retentionMs: number) => WickRecordingSinkFactory;
  /** Called synchronously whenever the engine status changes (the worker thread pushes its state mirror on it). */
  onStateChange?: () => void;
}

export interface DailyStatsSummary {
  netPnlUsd: number;
  wins: number;
  losses: number;
  total: number;
  consecutiveLosses: number;
}

export interface WickStateView {
  status: WickEngineStatus;
  mode: WickMode;
  sessionId: string;
  configRevision: number;
  config: WickConfig;
  asterAccountName: string;
  asterAccountId: string;
  binanceSource: 'oil' | 'dedicated';
  binanceAccountId: string;
  binanceAccountMode: string;
  haltReason: string | null;
  pauseReason: string | null;
  lossCooldownUntil: number | null;
  recoveryNotice: WickRecoveryNotice | null;
  marginGuarded: boolean;
  wsOutageGuarded: boolean;
  asterStreamHealthy: boolean;
  feedHealth: BinanceFeedHealth;
  balances: {
    asterAvailableUsd: string | null;
    asterMarginUsd: string | null;
    asterFreeRatio: number | null;
    binanceAvailableUsd: string | null;
    binanceEquityUsd: string | null;
    updatedAt: number | null;
  };
  marginBudget: WickMarginBudgetSummary;
  exposure: {
    activeQuotesCount: number;
    activeQuotesNotionalUsd: number;
    openPositionsCount: number;
    openPositionsNotionalUsd: number;
    activePositionSymbols: string[];
    attentionCount: number;
  };
  todayStats: DailyStatsSummary;
  /** Always reports today's live realized stats even while viewing shadow mode (P1-4). */
  liveTodayStats: DailyStatsSummary;
  positions: WickPositionRecord[];
  activeQuotes: QuoteSlotSummary[];
  recording: WickRecordingStatus;
  busyReasons: string[];
  updatedAt: number;
}

/** How a numbered command records its caller (read back by the main thread's ledger reader, docs/aster-wick.md 18.3). */
export const wickSessionHash = (sessionId: string): string => createHash('sha256').update(sessionId).digest('hex');
const sessionHash = wickSessionHash;

function mapRejectionCode(error: ContractError): 'invalid_request' | 'precondition_failed' | 'not_permitted' {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403 || error.status === 401) return 'not_permitted';
  return 'precondition_failed';
}

export class WickEngine {
  private readonly asterAccountName: string;
  private readonly asterAccountId: string;
  private readonly binanceSource: 'oil' | 'dedicated';
  private readonly binanceBinding: AccountBinding;
  private readonly aster: EngineAsterApi;
  private readonly binance: VenueConnector;
  private readonly l205Claims: WickL205Claims | null;
  /** Symbols the arbiter granted this engine (its view of the main thread's claims; l205Claims only). */
  private readonly grantedClaims = new Set<string>();
  /** Claims requested but not answered yet; releases wait while any is in flight. */
  private claimInFlight = 0;
  private claimChain: Promise<unknown> = Promise.resolve();
  private lastClaimTopUpAt = 0;
  /** A loss-cooldown resume waits for its claim; consumed on the next tick of the same lifecycle generation. */
  private cooldownClaim: { gen: number; done: boolean } | null = null;
  private l205LocalFailing = false;
  private readonly isAsterStreamHealthy: () => boolean;
  private readonly beforeStartCheck?: () => void;
  private readonly isCredentialsValid?: () => boolean;
  private readonly notifyAlert: (category: 'aster-wick-fault' | 'aster-wick-progress', text: string) => void;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly preflightRetryDelaysMs: readonly number[];
  private readonly preflightTimeoutMs: number;
  private readonly asterStreamWarmupMs: number;
  private readonly allowAutoResume: boolean;
  private readonly recordingFile: string;

  readonly store: WickStore;
  readonly recorder: WickShadowRecorder;
  readonly feed: BinanceBookFeed;
  readonly asterFeed: AsterPublicFeed;
  readonly scanner: UniverseScanner;
  readonly quoter: WickQuoter;
  readonly hedger: WickHedger;
  readonly unwinder: WickUnwinder;

  private statusValue: WickEngineStatus = 'stopped';
  private readonly onStateChange: () => void;
  private get status(): WickEngineStatus { return this.statusValue; }
  private set status(next: WickEngineStatus) {
    if (next === this.statusValue) return;
    this.statusValue = next;
    try { this.onStateChange(); } catch { /* a mirror push never breaks the engine */ }
  }
  private mode: WickMode = 'shadow';
  private sessionSeq = 0;
  private sessionId = 'wk-s-0';
  private readGeneration = 0;
  private lifecycleGeneration = 0;
  private config: WickConfig;
  private configRevision: number;
  private haltReason: string | null = null;
  private pauseReason: string | null = null;
  private lossCooldownUntil: number | null = null;
  private recoveryNotice: WickRecoveryNotice | null = null;
  private marginGuarded = false;
  private wsOutageGuarded = false;
  private asterStreamStableSince: number | null = null;
  private asterStreamWarmupUntil: number | null = null;
  private universe: UniverseSnapshot = { scannedAt: 0, active: [], excluded: [], l205BlockedSymbols: [], error: null };
  private readonly universeBySymbol = new Map<string, UniverseSymbolEntry>();
  /** Tracks effective leverage confirmed on Aster per symbol (supports adaptive downgrade). */
  private readonly effectiveLeverageBySymbol = new Map<string, {
    targetLeverage: number;
    effectiveLeverage: number;
    degraded: boolean;
    confirmedAt: number;
  }>();
  private readonly leverageInFlight = new Set<string>();
  private readonly leverageBackoffUntil = new Map<string, number>();
  private readonly nakedSince = new Map<string, number>();
  private readonly shadowPositionSymbols = new Set<string>();
  private asterBalanceUpdatedAt: number | null = null;
  private venuePositionInitialMarginUsd: number | null = null;
  private venueOpenOrderInitialMarginUsd: number | null = null;
  private quoteMarginFactor: 1 | 2 = 1;
  private snapRetainCapUsd: number | null = null;
  private lastBudgetTrimAt = 0;
  private otherMarginDragUsd = 0;
  private lastFastBalanceRequestAt = 0;

  private balances: WickStateView['balances'] = {
    asterAvailableUsd: null,
    asterMarginUsd: null,
    asterFreeRatio: null,
    binanceAvailableUsd: null,
    binanceEquityUsd: null,
    updatedAt: null,
  };

  private stopCtrl = new AbortController();
  private unsubAsterOrders: (() => void) | null = null;
  private initialization: Promise<void> | null = null;
  private coldStartPhase = false;
  private coldStartWsFills = 0;
  private stopping = false;
  private dbClosed = false;
  private drainPromise: Promise<void> | null = null;

  /** Serializes all lifecycle mutations (start/pause/stop/emergencyCancel/forceUnwind) (P1-4). */
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private lifecycleActive = 0;
  /** Coalesces concurrent duplicate requestIds in flight (P1-4). */
  private readonly inFlightCommands = new Map<string, { operation: string; digest: string; sHash: string; promise: Promise<unknown> }>();

  /** Non-blocking single-flight flags for slow background tasks (P1-1). */
  private scanInFlight = false;
  private balanceInFlight = false;
  private reconcileInFlight = false;
  private basisPollInFlight = false;
  private lastScanAt = 0;
  private lastReconcileAt = 0;
  private lastBalanceAt = 0;
  private lastBasisPollAt = 0;
  private lastPruneAt = 0;
  private lastAsterFeedConnected = false;
  private fastWakeRequested = false;
  private loopWakeResolve: (() => void) | null = null;
  private fastWakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: WickEngineDeps) {
    this.asterAccountName = deps.asterAccountName;
    this.asterAccountId = deps.asterAccountId;
    this.binanceSource = deps.binanceSource;
    this.binanceBinding = deps.binanceBinding;
    this.aster = deps.aster;
    this.binance = deps.binance;
    this.l205Claims = deps.l205Claims ?? null;
    this.isAsterStreamHealthy = deps.isAsterStreamHealthy ?? (() => true);
    this.beforeStartCheck = deps.beforeStartCheck;
    this.isCredentialsValid = deps.isCredentialsValid;
    this.notifyAlert = deps.onAlert ?? (() => undefined);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (line => process.stderr.write(`[aster-wick] ${line}\n`));
    this.preflightRetryDelaysMs = deps.preflightRetryDelaysMs ?? PREFLIGHT_RETRY_DELAYS_MS;
    this.preflightTimeoutMs = deps.preflightTimeoutMs ?? PREFLIGHT_TIMEOUT_MS;
    this.asterStreamWarmupMs = deps.asterStreamWarmupMs ?? ASTER_STREAM_WARMUP_MS;
    this.allowAutoResume = deps.allowAutoResume ?? true;
    this.onStateChange = deps.onStateChange ?? (() => undefined);

    this.store = openWickStore(deps.dataDir, this.now, {
      asterUser: this.asterAccountId, binanceSource: this.binanceSource, binanceAccountId: this.binanceBinding.accountId,
    }, readLastAccount(deps.dataDir));
    const loaded = this.store.getConfig();
    this.config = loaded.config;
    this.configRevision = loaded.revision;

    this.recordingFile = recordingDbPath(deps.dataDir);
    this.recorder = new WickShadowRecorder({
      dbFile: this.recordingFile,
      sinkFactory: deps.recordingSinkFactory,
      now: this.now,
      log: this.log,
    });
    this.recorder.syncConfigMeta(this.config);

    const recordShadowEvent = (ev: Parameters<WickShadowRecorder['recordEvent']>[0]): void => {
      if (!this.dbClosed && this.status === 'shadow' && this.mode === 'shadow') {
        this.recorder.recordEvent(ev);
      }
    };

    this.feed = new BinanceBookFeed({
      wsFactory: deps.wsFactory,
      ...(deps.wsConnections !== undefined ? { connections: deps.wsConnections } : {}),
      now: this.now,
      onTick: (tick, momentum) => {
        if (!this.dbClosed && (this.status === 'running' || this.status === 'shadow')) {
          if (this.status === 'shadow' && this.mode === 'shadow') {
            this.recorder.recordBinanceBook(tick, momentum);
          }
          this.quoter.handleBookTick(tick, momentum, this.config, this.mode, !this.wsOutageGuarded, this.stopCtrl.signal);
        }
      },
      onQtyHeartbeat: tick => {
        if (!this.dbClosed && this.status === 'shadow' && this.mode === 'shadow') {
          this.recorder.recordBinanceBook(tick);
        }
      },
      onOutage: reason => this.handleFeedOutage(reason),
    });

    this.asterFeed = new AsterPublicFeed({
      wsFactory: deps.asterWsFactory ?? deps.wsFactory,
      now: this.now,
      log: this.log,
      onBookTick: tick => {
        if (this.dbClosed || this.stopping) return;
        if (this.status !== 'running' && this.status !== 'shadow') return;
        if (this.status === 'shadow' && this.mode === 'shadow') {
          this.recorder.recordAsterBook(
            tick,
            this.feed.getBook(tick.symbol),
            this.quoter.getEmaBasisMap().get(tick.symbol) ?? 0,
            () => this.shadowStateMeta(tick.symbol),
          );
        }
        const allowShadowFill = this.status === 'shadow' && this.mode === 'shadow' && !this.wsOutageGuarded;
        this.quoter.handleAsterBookTicker(tick, this.config, this.mode, allowShadowFill);
        if (allowShadowFill) {
          this.unwinder.handleShadowAsterBookTicker(tick, this.config, this.stopCtrl.signal);
        }
      },
      onAggTrade: trade => {
        if (this.dbClosed || this.stopping) return;
        if (this.status !== 'shadow' || this.mode !== 'shadow') return;
        this.recorder.recordAsterTrade(
          trade,
          this.feed.getBook(trade.symbol),
          this.quoter.getEmaBasisMap().get(trade.symbol) ?? 0,
          () => this.shadowStateMeta(trade.symbol),
        );
        const allowShadowFill = !this.wsOutageGuarded;
        this.quoter.handleAsterAggTrade(trade, 'shadow', allowShadowFill);
        if (allowShadowFill) {
          this.unwinder.handleShadowAsterAggTrade(trade, this.config, this.stopCtrl.signal);
        }
      },
    });

    this.scanner = new UniverseScanner({
      aster: deps.aster,
      fetchImpl: deps.fetchImpl,
      l205Check: deps.l205Check,
      now: this.now,
    });

    this.hedger = new WickHedger({
      binance: deps.binance,
      binanceBinding: deps.binanceBinding,
      feed: this.feed,
      store: this.store,
      getRules: symbol => this.universeBySymbol.get(symbol)?.rules,
      onPositionRepriced: pos => this.handlePositionClosed(pos),
      onFillOpened: (symbol, side) => {
        if (this.mode === 'shadow') this.shadowPositionSymbols.add(symbol);
        else this.triggerFastBalanceRefresh(this.stopCtrl.signal);
        void this.quoter.cancelSymbol(symbol, this.mode, this.stopCtrl.signal, side).catch(err => {
          if (!this.dbClosed) this.log(`成交后撤同侧挂单异常：${sanitizeErrorText(err)}`);
        });
      },
      onRecordEvent: recordShadowEvent,
      onHaltRequired: (reason, positionId) => this.enterHalted(`${reason} (仓位 ${positionId.slice(0, 8)})`),
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'aster-wick-fault' : 'aster-wick-progress', text),
      now: this.now,
    });

    this.quoter = new WickQuoter({
      asterAccountId: this.asterAccountId,
      aster: deps.aster,
      feed: this.feed,
      getAsterBook: (symbol, maxAgeMs) => this.asterFeed.getBook(symbol, maxAgeMs),
      store: this.store,
      onRecordEvent: recordShadowEvent,
      onHaltRequired: reason => this.enterHalted(reason),
      canCancelAllOnSymbol: symbol =>
        !this.dbClosed
        && !this.store.listActivePositions('live').some(p => p.symbol === symbol)
        && !this.store.listActiveOrders('live').some(o => o.symbol === symbol && o.role !== 'catch'),
      onSlotReleased: () => this.requestFastWake(),
      onInsufficientMargin: symbol => this.handleInsufficientMarginReject(symbol),
      onBudgetTrimSettled: () => {
        this.lastBudgetTrimAt = this.now();
        this.triggerFastBalanceRefresh(this.stopCtrl.signal);
      },
      onFill: fill => {
        void this.hedger.handleAsterFill(fill, this.config, this.stopCtrl.signal).catch(err => {
          if (!this.dbClosed) this.enterHalted(`接针单 ${fill.clientOrderId} 待核对：${sanitizeErrorText(err)}`);
        });
      },
      now: this.now,
    });

    this.unwinder = new WickUnwinder({
      asterAccountId: this.asterAccountId,
      aster: deps.aster,
      binance: deps.binance,
      hedger: this.hedger,
      feed: this.feed,
      getAsterBook: (symbol, maxAgeMs) => this.asterFeed.getBook(symbol, maxAgeMs),
      store: this.store,
      getUniverseEntry: symbol => this.universeBySymbol.get(symbol),
      onPositionClosed: pos => {
        if (pos.mode === 'shadow') this.shadowPositionSymbols.delete(pos.symbol);
        this.handlePositionClosed(pos);
      },
      onRecordEvent: recordShadowEvent,
      onHaltRequired: (reason, positionId) => this.enterHalted(`${reason} (仓位 ${positionId.slice(0, 8)})`),
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'aster-wick-fault' : 'aster-wick-progress', text),
      now: this.now,
    });
  }

  /**
   * Cold-start recovery & persisted state resumption:
   * 1. Recover persisted `inflight`/`unknown` Binance hedges
   * 2. Reconcile ALL live exchange `wk-*` open orders (capture any partial/full fills during downtime BEFORE canceling)
   * 3. Reconcile ALL DB `closed_at IS NULL` live orders missing from `openOrders` via `queryOrder` (never blindly mark canceled!)
   * 4. Restore persisted runtime intent (`shadow`/`running`/`paused`/`halted`/`stopped`) ONLY when account identity,
   *    L207 credentials, reconciliation, risk limits, and live preflight all pass; fail closed on any anomaly.
   */
  async initialize(signal: AbortSignal): Promise<void> {
    if (!this.initialization) {
      this.coldStartPhase = true;
      this.coldStartWsFills = 0;
      this.initialization = this.initializeInner(signal).finally(() => { this.coldStartPhase = false; });
    }
    return this.initialization;
  }

  private async initializeInner(signal: AbortSignal): Promise<void> {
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

    // L207: verify disk credentials BEFORE issuing any signed external calls (hedger/openOrders/preflight)
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      const preLivePositions = this.store.listActivePositions('live');
      const preLiveOrders = [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders(), ...this.store.listUnsettledHedges().filter(h => h.mode === 'live')];
      const hadNonStoppedIntent = effectiveSaved !== null && effectiveSaved.desiredStatus !== 'stopped';
      if (hadNonStoppedIntent || preLivePositions.length > 0 || preLiveOrders.length > 0) {
        this.status = 'halted';
        this.mode = preLivePositions.length > 0 || preLiveOrders.length > 0 ? 'live' : (effectiveSaved?.desiredMode ?? 'live');
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.haltReason = '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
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
        this.notifyAlert('aster-wick-fault', `【Aster 接针凭据失效停机】${this.haltReason}`);
      } else {
        this.status = 'stopped';
      }
      return;
    }

    // Pre-warm Binance edge IPv4 pool in background while cold-start reconciliation runs
    void this.feed.warmIps();

    // Verify the signed Binance identity before WS callbacks, old-order recovery or any new hedge.
    const outstanding = this.store.listUnaccountedOrders()[0] ?? this.store.listActiveOrders('live')[0] ??
      this.store.listActivePositions('live')[0] ?? this.store.listUnsettledHedges().find(h => h.mode === 'live');
    if (outstanding) await this.hedger.verifyBinanceAccount(outstanding.symbol, signal);
    if (signal.aborted || this.stopping) return;

    // P0-4: Real Aster user-stream events are ALWAYS hardcoded to mode='live' (never this.mode!)
    this.unsubAsterOrders = this.aster.subscribePrefixedOrders(WICK_ORDER_PREFIX, (accountId, report) => {
      if (this.dbClosed || accountId.toLowerCase() !== this.asterAccountId.toLowerCase()) return;
      if (this.coldStartPhase && !isZero(report.filledQuantity)) {
        this.coldStartWsFills++;
      }
      if (report.clientOrderId.startsWith(`${WICK_ORDER_PREFIX}u`)) {
        void this.unwinder.handleAsterUnwindUpdate(report, this.config, this.stopCtrl.signal).catch(err => {
          if (!this.dbClosed) this.enterHalted(`平仓单 ${report.clientOrderId} 待核对：${sanitizeErrorText(err)}`);
        });
      } else {
        try { this.quoter.handleOrderUpdate(report, 'live', this.now()); }
        catch (err) { this.enterHalted(`接针单 ${report.clientOrderId} 待核对：${sanitizeErrorText(err)}`); }
      }
    });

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

    // 2. Inspect and cancel orphan live `wk-*` open orders, capturing any fills accrued before/during cancel
    let venueCheck = await this.reconcileVenueOpenOrders(signal, signal);
    if (signal.aborted || this.stopping) return;
    if (!venueCheck.venueOpenReadOk && wantsLiveResume) {
      if (this.isCredentialsValid && !this.isCredentialsValid()) {
        // Defer cleanly to L207 check below without making another signed request
      } else {
        const retryReadSignal = anySignal([signal], this.preflightTimeoutMs);
        venueCheck = await this.reconcileVenueOpenOrders(signal, retryReadSignal);
        if (signal.aborted || this.stopping) return;
      }
    }
    let orphanFillsDetected = venueCheck.orphanFillsDetected;
    let unresolvedLiveOrders = venueCheck.unresolvedCount;
    const { venueOpenIds, venueOpenReadOk } = venueCheck;

    // 3. Reconcile DB open live orders that were NOT in venue openOrders (they may have filled while process was down!)
    const pendingClosed = this.store.listUnaccountedOrders();
    const dbActive = [...this.store.listActiveOrders(), ...pendingClosed];
    for (const ord of dbActive) {
      if (ord.mode === 'shadow') {
        this.markOrderClosedSafe(ord.clientOrderId, 'canceled');
        continue;
      }
      if (venueOpenIds.has(ord.clientOrderId)) continue; // already handled above
      if (!venueOpenReadOk) {
        unresolvedLiveOrders++;
        continue;
      }
      if (this.isCredentialsValid && !this.isCredentialsValid()) {
        unresolvedLiveOrders++;
        break;
      }
      try {
        this.store.getOrder(ord.clientOrderId); // Check the stored owner before any signed lookup or cancel.
        if (await this.recoverStoredOrder(ord, signal)) {
          orphanFillsDetected++;
          if (ord.closedAt !== null) continue;
        }
        let queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal });
        if (queried) assertWickReport(queried, ord, ord.role, 'live');
        if (queried) {
          if (!isZero(queried.filledQuantity)) orphanFillsDetected++;
          await this.ingestColdStartOrder(queried, signal);
          if (!isTerminalOrderStatus(queried.status) && this.store.getOrder(ord.clientOrderId)?.closedAt === null) {
            // Order still open on exchange despite missing from earlier openOrders snapshot -> attempt cancel & verify terminal
            try {
              const cancelRes = await this.aster.cancelOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, {
                signal, beforeSend: () => undefined,
              });
              if ('missing' in cancelRes) {
                queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal });
              } else {
                queried = cancelRes;
              }
              if (queried) assertWickReport(queried, this.store.getOrder(ord.clientOrderId) ?? ord, ord.role, 'live');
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

    const at = this.now();
    const activeLivePositions = this.store.listActivePositions('live');
    const activeLiveOrders = [...this.store.listActiveOrders('live'), ...this.store.listUnaccountedOrders()];
    const allActivePositions = this.store.listActivePositions();
    const attnCount = Math.max(recovery.attentionCount, this.store.listAttentionPositions().length);
    const unsettledHedgesCount = this.store.listUnsettledHedges().length;
    const inFlightHedgesCount = this.hedger.activeInFlightCount();
    const hedgingLiveCount = activeLivePositions.filter(p => p.status === 'hedging').length;

    // Priority 1: Severe reconciliation anomalies, unresolved/open live orders, unsettled/in-flight hedges, or already halted -> halted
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
      this.haltReason = priorHaltReason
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
        this.notifyAlert('aster-wick-fault', `【Aster 接针冷启动停机】${this.haltReason}，已保持 halted 等待人工核实`);
      }
      return;
    }

    // Priority 2: L207 revoked/tampered credentials on disk (re-check after async Steps 1-3)
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      const hadNonStoppedIntent = effectiveSaved !== null && effectiveSaved.desiredStatus !== 'stopped';
      if (hadNonStoppedIntent || activeLivePositions.length > 0) {
        this.status = 'halted';
        this.mode = activeLivePositions.length > 0 ? 'live' : (effectiveSaved?.desiredMode ?? 'live');
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.haltReason = '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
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
        this.notifyAlert('aster-wick-fault', `【Aster 接针凭据失效停机】${this.haltReason}`);
      } else {
        this.status = 'stopped';
      }
      return;
    }

    // Priority 3: Engine was halted before shutdown -> never auto-clear halted
    if (effectiveSaved?.desiredStatus === 'halted') {
      this.status = 'halted';
      this.mode = effectiveSaved.desiredMode;
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.haltReason = effectiveSaved.haltReason || '停机前处于异常停机状态，请人工核实后重新启动';
      this.bumpSessionId();
      return;
    }

    // Priority 4: Unexpected live fills accrued during downtime or cold-start WS stream -> downgrade to paused(live)
    const totalDowntimeFills = orphanFillsDetected + this.coldStartWsFills;
    if (totalDowntimeFills > 0) {
      this.status = 'paused';
      this.mode = 'live';
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = `冷启动补记停机窗口成交 ${totalDowntimeFills} 笔，已暂停开新单，请核实持仓`;
      this.feed.setSymbols(this.store.listActivePositions('live').map(p => p.symbol));
      this.feed.start();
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
      this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${this.pauseReason}`);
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
        this.feed.setSymbols(activeLivePositions.map(p => p.symbol));
        this.feed.start();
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
            this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${msg}`);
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
            this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${msg}`);
          }
        }
      }
      return;
    }

    // Priority 6: Manual pause (no loss cooldown timer)
    if (effectiveSaved.desiredStatus === 'paused' && effectiveSaved.lossCooldownUntil === null) {
      const forcedLive = activeLivePositions.length > 0 && effectiveSaved.desiredMode !== 'live';
      this.status = 'paused';
      this.mode = forcedLive ? 'live' : effectiveSaved.desiredMode;
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = effectiveSaved.pauseReason ?? '服务重启后保持暂停开新单（在途持仓继续监控平仓）';
      if (allActivePositions.length > 0) {
        this.feed.setSymbols(allActivePositions.map(p => p.symbol));
        this.feed.start();
      }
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

    // Priority 7: Loss-cooldown pause still active (not yet expired)
    if (effectiveSaved.desiredStatus === 'paused' && effectiveSaved.lossCooldownUntil !== null && at < effectiveSaved.lossCooldownUntil) {
      if (effectiveSaved.desiredMode === 'live') {
        const preLiveFp = livePositionFingerprint(activeLivePositions);
        const preWsFills = this.coldStartWsFills;
        const preflight = await this.checkLiveColdStartGate(signal, venueOpenReadOk);
        if (signal.aborted || this.stopping) return;
        if (this.interceptLateColdStartAnomaly(effectiveSaved, preLiveFp, preWsFills)) return;
        if (!preflight.ok) {
          this.handleLiveColdStartBlocked(effectiveSaved, preflight.reason, this.store.listActivePositions('live'), preflight.credentialsRevoked);
          return;
        }
        this.applyAsterBalance(preflight.balance);
        this.status = 'paused';
        this.mode = 'live';
        this.haltReason = null;
        this.lossCooldownUntil = effectiveSaved.lossCooldownUntil;
        this.pauseReason = effectiveSaved.pauseReason ?? '连亏暂停冷却中，到期后将自动恢复实盘';
        this.wsOutageGuarded = false;
        this.asterStreamWarmupUntil = this.now() + this.asterStreamWarmupMs;
        this.lastScanAt = 0;
        this.feed.setSymbols(this.store.listActivePositions().map(p => p.symbol));
        this.feed.start();
        this.bumpSessionId();
        this.recoveryNotice = {
          kind: 'resumed',
          previousStatus: 'paused',
          previousMode: 'live',
          currentStatus: 'paused',
          message: '服务重启核验通过，仍在连亏冷却暂停期，到期后将自动恢复实盘',
          at: this.now(),
        };
        this.notifyAlert('aster-wick-progress', '【Aster 接针重启已恢复】服务重启核验通过，继续保持连亏冷却暂停，到期后自动恢复实盘');
        return;
      }
      // Shadow cooldown pause (defensive completeness)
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
      this.feed.setSymbols(allActivePositions.map(p => p.symbol));
      this.feed.start();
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

    // Priority 8: Resume shadow mode (either desiredStatus === 'shadow' or expired shadow cooldown)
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
      this.wsOutageGuarded = false;
      this.asterStreamWarmupUntil = null;
      this.lastScanAt = 0;
      this.syncPublicFeeds(allActivePositions.map(p => p.symbol), true);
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
      this.notifyAlert('aster-wick-progress', '【Aster 接针已自动恢复】服务重启核验通过，已恢复影子观测 (shadow)');
      return;
    }

    // Priority 9: Resume live running (either desiredStatus === 'running' or expired live loss cooldown)
    const preLiveFp = livePositionFingerprint(activeLivePositions);
    const preWsFills = this.coldStartWsFills;
    const preflight = await this.checkLiveColdStartGate(signal, venueOpenReadOk);
    if (signal.aborted || this.stopping) return;
    if (this.interceptLateColdStartAnomaly(effectiveSaved, preLiveFp, preWsFills)) return;
    if (!preflight.ok) {
      this.handleLiveColdStartBlocked(effectiveSaved, preflight.reason, this.store.listActivePositions('live'), preflight.credentialsRevoked);
      return;
    }

    if (this.l205Claims) {
      // The universe is normally empty here (the first scan claims it); claim whatever is already loaded (22.2 item 2).
      const denied = await this.requestClaims(this.universe.active.map(u => u.symbol), 'autoResume', signal);
      if (signal.aborted || this.stopping) return;
      this.applyClaimDenials(denied);
    }
    this.applyAsterBalance(preflight.balance);
    this.status = 'running';
    this.mode = 'live';
    this.pauseReason = null;
    this.haltReason = null;
    this.lossCooldownUntil = null;
    this.wsOutageGuarded = false;
    this.asterStreamWarmupUntil = this.now() + this.asterStreamWarmupMs;
    this.lastScanAt = 0;
    this.syncPublicFeeds(this.store.listActivePositions().map(p => p.symbol), true);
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
    this.notifyAlert('aster-wick-progress', '【Aster 接针已自动恢复】服务重启核验与实盘预检通过，已恢复实盘运行 (live)');
  }

  /** L091 post-await check for cold-start Priority 7/9: never overwrite concurrent halt/attention/unsettled hedges/position changes. */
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
      this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${reason}，已停机等待人工核实`);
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
        this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${reason}`);
        return true;
      }
      const reason = '冷启动预检期间检测到实盘成交或持仓变更，已暂停开新单等待人工核实';
      this.status = 'paused';
      this.mode = 'live';
      this.lossCooldownUntil = null;
      this.haltReason = null;
      this.pauseReason = reason;
      if (latestLivePos.length > 0) {
        this.feed.setSymbols(latestLivePos.map(p => p.symbol));
        this.feed.start();
      }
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
      this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${reason}`);
      return true;
    }
    return false;
  }

  private async reconcileVenueOpenOrders(signal: AbortSignal, openReadSignal: AbortSignal): Promise<{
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
      const openOrders = await this.aster.allOpenOrdersDetailed(this.asterAccountId, { signal: openReadSignal });
      venueOpenReadOk = true;
      const orphans = openOrders.filter(o => o.clientOrderId.startsWith(WICK_ORDER_PREFIX));
      for (const orphan of orphans) {
        if (signal.aborted || this.stopping) break;
        if (this.isCredentialsValid && !this.isCredentialsValid()) {
          unresolvedCount++;
          break;
        }
        venueOpenIds.add(orphan.clientOrderId);
        // Cancel orphan and strictly verify terminal status & accrued fills (L039 / L093 / L212)
        try {
          // Persist the observed identity before DELETE. A timeout or contradictory reply must leave it recoverable.
          const existing = this.store.getOrder(orphan.clientOrderId);
          const role = orphan.clientOrderId.startsWith('wk-u') ? 'unwind' : 'catch';
          assertWickReport(orphan, existing, role, 'live');
          if (existing) this.quoter.observeOpenOrder(orphan, existing);
          else this.store.upsertOrder(mergeOrderMonotonic(null, {
            clientOrderId: orphan.clientOrderId, exchangeOrderId: orphan.orderId, mode: 'live',
            role: orphan.clientOrderId.startsWith('wk-u') ? 'unwind' : 'catch', symbol: orphan.symbol, side: orphan.side,
            tier: 0, price: orphan.price ?? '0', qty: orphan.quantity, filledQty: orphan.filledQuantity, avgPrice: null,
            anchorPrice: orphan.price ?? '0', targetBps: 0,
            statusAt: orphan.updateTime ?? null, status: orphan.status, positionId: null, createdAt: this.now(), updatedAt: this.now(), closedAt: null,
          }));
          const cancelRes = await this.aster.cancelOrder(this.asterAccountId, orphan.symbol, orphan.clientOrderId, {
            signal, beforeSend: () => undefined,
          });
          let finalRep: LimitOrderReport | null = null;
          if ('missing' in cancelRes) {
            // A missing query is not a terminal receipt, even with an empty open-order snapshot.
            finalRep = await this.aster.queryOrder(this.asterAccountId, orphan.symbol, orphan.clientOrderId, { signal });
          } else {
            finalRep = cancelRes;
          }
          if (finalRep) assertWickReport(finalRep, this.store.getOrder(orphan.clientOrderId), role, 'live');
          if (finalRep) {
            if (!isZero(finalRep.filledQuantity)) orphanFillsDetected++;
            await this.ingestColdStartOrder(finalRep, signal);
          }
          if (this.store.getOrder(orphan.clientOrderId)?.closedAt == null) unresolvedCount++;
        } catch (err) {
          if (signal.aborted || this.stopping) break;
          unresolvedCount++;
          this.log(`冷启动撤回或核查遗留挂单 ${orphan.clientOrderId} 失败：${sanitizeErrorText(err)}`);
        }
      }
      if (orphans.length > 0) this.log(`冷启动核查并清理遗留 wk-* 挂单 ${orphans.length} 笔（未确认终态 ${unresolvedCount} 笔）`);
    } catch (error) {
      if (signal.aborted || this.stopping) return { venueOpenIds, venueOpenReadOk, orphanFillsDetected, unresolvedCount };
      this.log(`冷启动读取遗留挂单失败：${sanitizeErrorText(error)}`);
    }
    return { venueOpenIds, venueOpenReadOk, orphanFillsDetected, unresolvedCount };
  }

  private bumpSessionId(): void {
    this.sessionSeq++;
    this.sessionId = `wk-s-${this.sessionSeq}-${this.now()}`;
    this.readGeneration++;
  }

  private identityMatches(saved: WickRuntimeStateRecord): boolean {
    return saved.asterAccountId.toLowerCase() === this.asterAccountId.toLowerCase()
      && saved.binanceSource === this.binanceSource
      && saved.binanceAccountId === this.binanceBinding.accountId;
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
      asterAccountId: this.asterAccountId.toLowerCase(),
      binanceSource: this.binanceSource,
      binanceAccountId: this.binanceBinding.accountId,
      pauseReason: overrides && 'pauseReason' in overrides ? (overrides.pauseReason ?? null) : (desiredStatus === 'paused' ? this.pauseReason : null),
      haltReason: overrides && 'haltReason' in overrides ? (overrides.haltReason ?? null) : (desiredStatus === 'halted' ? this.haltReason : null),
      lossCooldownUntil: overrides && 'lossCooldownUntil' in overrides ? (overrides.lossCooldownUntil ?? null) : (desiredStatus === 'paused' ? this.lossCooldownUntil : null),
      updatedAt: this.now(),
    });
  }

  private async runLivePreflight(signal: AbortSignal, afterAwait?: () => void): Promise<AsterAccountBalance> {
    const posMode = await this.aster.getPositionMode(this.asterAccountId, { signal });
    afterAwait?.();
    if (posMode !== 'one-way') {
      throw new ContractError(409, 'position_mode_mismatch', 'Aster 专用账户当前为双向持仓模式，请先在 Aster 切换为单向持仓（One-Way / BOTH）后再启动实盘');
    }
    const bal = await this.aster.accountBalance(this.asterAccountId, { signal });
    afterAwait?.();
    if (!bal.canTrade) {
      throw new ContractError(409, 'account_cannot_trade', 'Aster 专用账户当前不可交易');
    }
    if (this.binanceSource === 'dedicated' && this.binance.preflight) {
      await this.binance.preflight(this.binanceBinding, { signal });
      afterAwait?.();
    }
    await this.hedger.verifyBinanceAccount('BTCUSDT', signal);
    afterAwait?.();
    return bal;
  }

  private assertColdStartCredentialsIntact(): void {
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      throw new ContractError(409, 'credentials_revoked', '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常');
    }
  }

  private async runLivePreflightWithRetry(signal: AbortSignal): Promise<AsterAccountBalance> {
    const totalAttempts = this.preflightRetryDelaysMs.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      if (signal.aborted || this.stopping) {
        throw new Error('aborted');
      }
      // L207: verify disk credentials BEFORE every signed preflight attempt
      this.assertColdStartCredentialsIntact();
      const attemptSignal = anySignal([signal], this.preflightTimeoutMs);
      try {
        return await this.runLivePreflight(attemptSignal, () => this.assertColdStartCredentialsIntact());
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
    venueOpenReadOk: boolean,
  ): Promise<{ ok: true; balance: AsterAccountBalance } | { ok: false; reason: string; credentialsRevoked?: boolean }> {
    if (this.isCredentialsValid && !this.isCredentialsValid()) {
      return { ok: false, reason: '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
    }
    if (!venueOpenReadOk) {
      return { ok: false, reason: '冷启动无法读取 Aster 活动挂单，无法确认无遗留委托' };
    }
    const today = this.todayStatsFor('live');
    if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
      return { ok: false, reason: `今日实盘累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}` };
    }
    try {
      const balance = await this.runLivePreflightWithRetry(signal);
      if (signal.aborted || this.stopping) {
        return { ok: false, reason: '服务正在停止' };
      }
      if (this.isCredentialsValid && !this.isCredentialsValid()) {
        return { ok: false, reason: '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
      }
      return { ok: true, balance };
    } catch (error) {
      if (
        (error instanceof ContractError && error.code === 'credentials_revoked')
        || (this.isCredentialsValid && !this.isCredentialsValid())
      ) {
        return { ok: false, reason: '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常', credentialsRevoked: true };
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
      const credReason = '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，冷启动已拒绝自动恢复并停机';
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
      this.notifyAlert('aster-wick-fault', `【Aster 接针凭据失效停机】${credReason}`);
      return;
    }

    this.mode = 'live';
    this.lossCooldownUntil = null;
    this.haltReason = null;
    if (activeLivePositions.length > 0) {
      this.status = 'paused';
      this.pauseReason = `重启自动恢复实盘被拦截（${reason}），因存在 ${activeLivePositions.length} 笔未平实盘持仓已暂停开新单`;
      this.feed.setSymbols(activeLivePositions.map(p => p.symbol));
      this.feed.start();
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
      'aster-wick-fault',
      `【Aster 接针重启恢复已拦截】${reason}，当前已保持${this.status === 'paused' ? '暂停开新单（监控在途持仓）' : '停止'}，请人工核查后重新启动`,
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
    if (activeLivePositions.length > 0) {
      this.feed.setSymbols(activeLivePositions.map(p => p.symbol));
      this.feed.start();
    }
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
    this.notifyAlert('aster-wick-fault', `【Aster 接针重启恢复已拦截】${this.pauseReason}`);
  }

  private async recoverStoredOrder(order: WickOrderRecord, signal: AbortSignal): Promise<boolean> {
    if (order.needsStatusCheck || !order.avgPrice || isZero(order.filledQty)) return false;
    if (cmp(order.accountedQty, order.filledQty) > 0) throw new Error('原单已记账数量大于已观察数量');
    const amount = mul(order.filledQty, order.avgPrice);
    if (cmp(order.accountedQty, order.filledQty) === 0 && order.accountedNotional != null && cmp(order.accountedNotional, amount) === 0) return false;
    const status = order.status === 'canceling' || order.status === 'unknown' ? 'partially-filled' : order.status;
    const reportAt = order.reportAt ?? order.updatedAt;
    if (order.role === 'catch') {
      await this.hedger.handleAsterFill({
        clientOrderId: order.clientOrderId, exchangeOrderId: order.exchangeOrderId, symbol: order.symbol, side: order.side,
        filledQty: order.filledQty, quantity: order.qty, avgPrice: order.avgPrice, status: order.status, statusAt: order.statusAt ?? null, reportAt, tradeTime: reportAt,
        receivedAt: this.now(), mode: 'live',
      }, this.config, signal);
    } else {
      if (!order.exchangeOrderId || !order.positionId) throw new Error('平仓原单缺少交易所编号或关联仓位');
      await this.unwinder.handleAsterUnwindUpdate({
        clientOrderId: order.clientOrderId, orderId: order.exchangeOrderId, symbol: order.symbol, side: order.side,
        quantity: order.qty, positionSide: 'BOTH', price: order.price, averagePrice: order.avgPrice,
        filledQuantity: order.filledQty, status, updateTime: reportAt,
      }, this.config, signal, true);
    }
    const settled = this.store.getOrder(order.clientOrderId);
    if (!settled || cmp(settled.accountedQty, order.filledQty) !== 0 || settled.accountedNotional == null ||
        cmp(settled.accountedNotional, amount) !== 0) throw new Error('原单数量或金额尚未记账');
    return true;
  }

  private async ingestColdStartOrder(report: LimitOrderReport, signal: AbortSignal): Promise<void> {
    const at = this.now();
    const unwind = report.clientOrderId.startsWith(`${WICK_ORDER_PREFIX}u`);
    assertWickReport(report, this.store.getOrder(report.clientOrderId), unwind ? 'unwind' : 'catch', 'live');
    if (unwind) {
      await this.unwinder.handleAsterUnwindUpdate(report, this.config, signal);
      const order = this.store.getOrder(report.clientOrderId);
      if (!order || cmp(order.accountedQty, report.filledQuantity) < 0) throw new Error('平仓原单成交待核对');
    } else {
      if (!this.quoter.observeCatchReport(report, 'live', at) || isZero(report.filledQuantity)) return;
      await this.hedger.handleAsterFill({
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity, quantity: report.quantity,
        avgPrice: report.averagePrice,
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

  /** Background loop managed by ExecutorModule. */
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
    this.cancelLoopWake();
  }

  /** Idempotent single-flight drain (P1-4): concurrent callers await the same promise before DB closes. */
  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      this.stopping = true;
      this.lifecycleGeneration++;
      this.status = 'draining';
      this.cancelLoopWake();
      const drainCtrl = new AbortController();
      const timer = setTimeout(() => drainCtrl.abort(), DRAIN_MAX_WAIT_MS);
      timer.unref?.();
      try {
        await Promise.allSettled([
          this.quoter.cancelAll(this.mode, drainCtrl.signal),
          this.unwinder.cancelAllMakerUnwinds(drainCtrl.signal, this.config),
        ]);
        const deadline = this.now() + DRAIN_MAX_WAIT_MS;
        while (this.hedger.activeInFlightCount() > 0 && this.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        // Wait briefly for any serialized lifecycle command to settle before closing SQLite
        await Promise.race([
          this.lifecycleQueue.catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, 1_000)),
        ]);
      } finally {
        clearTimeout(timer);
        this.stopCtrl.abort();
        this.unsubAsterOrders?.();
        this.unsubAsterOrders = null;
        this.feed.stop();
        this.asterFeed.stop();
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
    if (this.status === 'running') reasons.push('Aster 接针正在实盘运行');
    else if (this.status === 'shadow') reasons.push('Aster 接针正在影子模式运行');
    else if (this.status === 'paused') reasons.push('Aster 接针处于暂停状态（请先停止会话）');
    else if (this.status === 'pausing' || this.status === 'draining') reasons.push('Aster 接针正在撤单结清');
    if (this.hedger.activeInFlightCount() > 0) {
      reasons.push(`Aster 接针有 ${this.hedger.activeInFlightCount()} 笔在途 Binance 对冲`);
    }
    if (this.inFlightCommands.size > 0 || this.lifecycleActive > 0) {
      reasons.push('Aster 接针有正在执行的控制命令');
    }
    if (this.dbClosed) return reasons;
    const livePos = this.store.listActivePositions('live');
    if (livePos.length > 0) reasons.push(`Aster 接针有 ${livePos.length} 笔未平实盘持仓`);
    const attn = this.store.listAttentionPositions();
    if (attn.length > 0) reasons.push(`Aster 接针有 ${attn.length} 笔待人工核对仓位`);
    const liveOrders = this.store.listActiveOrders('live');
    if (liveOrders.length > 0) reasons.push(`Aster 接针有 ${liveOrders.length} 笔未终结实盘挂单`);
    const pending = this.store.listUnaccountedOrders();
    if (pending.length) reasons.push(`Aster 接针有 ${pending.length} 笔已终态但成交待记账的原单`);
    const unsettledHedges = this.store.listUnsettledHedges();
    if (unsettledHedges.length > 0) reasons.push(`Aster 接针有 ${unsettledHedges.length} 笔未结清 Binance 对冲单`);
    if (this.mode === 'live' && this.quoter.activeOrderCount() > 0 && liveOrders.length === 0) {
      reasons.push(`Aster 接针有 ${this.quoter.activeOrderCount()} 笔活动挂单`);
    }
    return reasons;
  }

  isHalted(): boolean {
    return this.status === 'halted';
  }

  /**
   * Checks whether this engine can safely be deactivated (reconfigure / remove credentials).
   * Permits `stopped`, and permits `halted` ONLY when live positions, attention items, live open orders,
   * unsettled/inflight hedges, active quotes, and in-flight commands are ALL zero (prevents halt deadlock).
   */
  deactivationBlockers(): string[] {
    if (this.stopping) return ['Aster 接针正在停止'];
    const reasons = this.busy();
    if (this.quoter.activeOrderCount() > 0 && !reasons.some(r => r.includes('挂单'))) {
      reasons.push(`Aster 接针有 ${this.quoter.activeOrderCount()} 笔活动挂单`);
    }
    return reasons;
  }

  /** Synchronous atomic check + stop-fence for manager hot-reconfigure / reset (closes start/config race). */
  tryBeginDeactivate(): { ok: true } | { ok: false; reasons: string[] } {
    const reasons = this.deactivationBlockers();
    if (reasons.length > 0) return { ok: false, reasons };
    this.stopping = true;
    this.lifecycleGeneration++;
    this.status = 'draining';
    this.cancelLoopWake();
    return { ok: true };
  }

  /**
   * Active live symbols guarded against same-account native-spread / manual collisions (L205 / P0-6).
   * Includes active live universe during `running` so Phase A->B cancel gaps never create a collision hole.
   */
  busySymbols(): Set<string> {
    const set = new Set<string>();
    if (this.mode === 'live') {
      // Any slot activity counts, also a place still being sent (no order yet) or a cancel awaiting its end (22.2 item 4).
      for (const symbol of this.quoter.activeSlotSymbols()) set.add(symbol);
      if (this.status === 'running') {
        for (const u of this.universe.active) set.add(u.symbol);
      }
    }
    if (!this.dbClosed) {
      for (const pos of this.store.listActivePositions('live')) set.add(pos.symbol);
      for (const pos of this.store.listAttentionPositions()) set.add(pos.symbol);
      for (const order of this.store.listUnaccountedOrders()) set.add(order.symbol);
    }
    return set;
  }

  // ---- Same-account L205 claims on the oil Binance account (docs/aster-wick.md 22.2) -----------------------------

  /** Symbols the ledger still has open (live positions, attention, unaccounted fills, open live orders, unsettled hedges). */
  private ledgerHeldSymbols(): Set<string> {
    const set = new Set<string>();
    if (this.dbClosed) return set;
    for (const pos of this.store.listActivePositions('live')) set.add(claimKey(pos.symbol));
    for (const pos of this.store.listAttentionPositions()) set.add(claimKey(pos.symbol));
    for (const order of this.store.listUnaccountedOrders()) set.add(claimKey(order.symbol));
    for (const order of this.store.listActiveOrders('live')) set.add(claimKey(order.symbol));
    for (const hedge of this.store.listUnsettledHedges()) if (hedge.mode === 'live') set.add(claimKey(hedge.symbol));
    return set;
  }

  /**
   * Called once the cold start is done, right before the main thread is told `ready`: the symbols this engine already
   * uses are held without a decision, and the engine counts them as granted. [] without an arbiter.
   */
  adoptForcedClaims(): string[] {
    if (!this.l205Claims) return [];
    const forced = this.ledgerHeldSymbols();
    for (const symbol of this.quoter.activeSlotSymbols()) forced.add(claimKey(symbol));
    for (const symbol of forced) this.grantedClaims.add(symbol);
    return [...forced].sort();
  }

  /** Symbols granted to this engine (for tests and the state mirror). */
  grantedClaimSymbols(): string[] {
    return [...this.grantedClaims].sort();
  }

  /**
   * Asks the arbiter for the symbols not granted yet; one claim at a time. Resolves with the refused ones and their
   * reasons; never rejects (an arbiter failure refuses everything).
   */
  private requestClaims(symbols: readonly string[], reason: WickClaimReason, signal: AbortSignal): Promise<Map<string, string>> {
    const claims = this.l205Claims;
    if (!claims) return Promise.resolve(new Map());
    const run = async (): Promise<Map<string, string>> => {
      const denied = new Map<string, string>();
      const want = [...new Set(symbols.map(claimKey))].filter(symbol => symbol && !this.grantedClaims.has(symbol));
      if (want.length === 0) return denied;
      this.claimInFlight++;
      try {
        const result = await claims.claim(want, reason, signal);
        for (const symbol of result.granted) this.grantedClaims.add(claimKey(symbol));
        for (const item of result.denied) denied.set(claimKey(item.symbol), item.reason);
      } catch (cause) {
        const why = `同账户占用申请失败：${sanitizeErrorText(cause, 120)}`;
        for (const symbol of want) if (!this.grantedClaims.has(symbol)) denied.set(symbol, why);
      } finally {
        this.claimInFlight--;
      }
      return denied;
    };
    const next = this.claimChain.then(run, run);
    this.claimChain = next.catch(() => undefined);
    return next;
  }

  /** The universe without the refused symbols, which move to the exclusions (category l205). */
  private withClaimDenials(snap: UniverseSnapshot, denied: Map<string, string>): UniverseSnapshot {
    if (denied.size === 0) return snap;
    const refused = (symbol: string) => denied.has(claimKey(symbol));
    const dropped = snap.active.filter(u => refused(u.symbol));
    if (dropped.length === 0) return snap;
    return {
      ...snap,
      active: snap.active.filter(u => !refused(u.symbol)),
      excluded: [
        ...snap.excluded.filter(e => !refused(e.symbol)),
        ...dropped.map(u => ({ symbol: u.symbol, reason: denied.get(claimKey(u.symbol))!, category: 'l205' as const })),
      ],
      l205BlockedSymbols: [...new Set([...snap.l205BlockedSymbols, ...dropped.map(u => u.symbol)])],
    };
  }

  private setUniverse(snap: UniverseSnapshot): void {
    this.universe = snap;
    this.universeBySymbol.clear();
    for (const u of snap.active) this.universeBySymbol.set(u.symbol, u);
  }

  /** Drops refused symbols from the current universe (after an asynchronous claim). */
  private applyClaimDenials(denied: Map<string, string>): void {
    if (denied.size === 0 || this.dbClosed) return;
    const next = this.withClaimDenials(this.universe, denied);
    if (next !== this.universe) this.setUniverse(next);
  }

  /** Symbols this engine must keep: running live universe, any slot activity, and the ledger's open items. */
  private claimsStillNeeded(): Set<string> {
    const keep = this.ledgerHeldSymbols();
    for (const symbol of this.quoter.activeSlotSymbols()) keep.add(claimKey(symbol));
    const resumeWaiting = this.cooldownClaim !== null && this.cooldownClaim.gen === this.lifecycleGeneration;
    if (this.mode === 'live' && (this.status === 'running' || resumeWaiting)) {
      for (const u of this.universe.active) keep.add(claimKey(u.symbol));
    }
    return keep;
  }

  /**
   * End of every tick: give back granted symbols nothing of this engine uses any more. Never while a claim or a
   * lifecycle command (start, pause, stop) is in progress, nor once the store is closed (the main thread then shrinks
   * the claims to the ledger itself).
   */
  private releaseUnneededClaims(): void {
    if (!this.l205Claims || this.grantedClaims.size === 0) return;
    if (this.claimInFlight > 0 || this.lifecycleActive > 0 || this.dbClosed) return;
    const keep = this.claimsStillNeeded();
    const release = [...this.grantedClaims].filter(symbol => !keep.has(symbol));
    if (release.length === 0) return;
    for (const symbol of release) this.grantedClaims.delete(symbol);
    this.l205Claims.release(release);
  }

  /**
   * A loss-cooldown resume on the shared account waits for its claim: the first tick sends it and stays paused, a
   * later tick of the same lifecycle generation resumes once it was answered (22.2 item 2). True without an arbiter.
   */
  private cooldownResumeClaimed(signal: AbortSignal): boolean {
    if (!this.l205Claims) return true;
    const gen = this.lifecycleGeneration;
    const current = this.cooldownClaim;
    if (current && current.gen === gen) return current.done;
    const state = { gen, done: false };
    this.cooldownClaim = state;
    void this.requestClaims(this.universe.active.map(u => u.symbol), 'cooldownResume', signal).then(denied => {
      if (this.lifecycleGeneration !== gen || this.cooldownClaim !== state) return;
      this.applyClaimDenials(denied);
      state.done = true;
    });
    return false;
  }

  /** The local L205 set of the shared account for this tick; throws when the reading is stale or failed. */
  private readLocalL205(): Set<string> {
    if (!this.l205Claims) return new Set();
    return new Set(this.l205Claims.localBlocked().keys());
  }

  // ---- Idempotent command & serialized lifecycle operations (P0-1 / P1-4) ----------------------------

  command(requestId: string, sessionId: string): WickCommandRecord | null {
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
    this.assertOpen();
    const digest = wickCommandDigest({ operation, payload });
    const sHash = sessionHash(sessionId);

    // 1. Coalesce concurrent identical in-flight requestId; reject mismatched concurrent reuse (P1-4)
    const inFlight = this.inFlightCommands.get(requestId);
    if (inFlight) {
      if (inFlight.operation !== operation || inFlight.digest !== digest || inFlight.sHash !== sHash) {
        return Promise.reject(new ContractError(409, 'request_reused', '该请求编号已被其他参数或会话占用'));
      }
      return inFlight.promise as Promise<T>;
    }

    // 2. Check durable command receipt
    const existing = this.store.getCommand(requestId);
    if (existing) {
      if (existing.operation !== operation || existing.digest !== digest || (existing.sessionDigest && existing.sessionDigest !== sHash)) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他参数或会话占用');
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
      // Re-check inside serialized lock in case same requestId settled while waiting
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
        // Persist deterministic 4xx refusal receipts so DomainTradeRecovery unblocks cleanly (Frontend P0-1)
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
    return this.runIdempotent('config', input.requestId, sessionId, { expectedRevision: input.expectedRevision, config: input.config }, 'aster-wick-config', async () => {
      const normalized = normalizeWickConfig(input.config, this.config);
      const prevConfig = this.config;
      const saved = this.store.saveConfig(normalized, input.expectedRevision, this.now());
      if (!saved) {
        throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前版本 ${this.configRevision}），请刷新后再保存`);
      }
      this.config = saved.config;
      this.configRevision = saved.revision;
      if (prevConfig.leverage !== saved.config.leverage) {
        this.effectiveLeverageBySymbol.clear();
        this.leverageBackoffUntil.clear();
      }
      if (
        prevConfig.minAsterFreeMarginRatio !== saved.config.minAsterFreeMarginRatio
        && this.balances.asterAvailableUsd !== null
        && this.balances.asterMarginUsd !== null
      ) {
        const avail = Number(this.balances.asterAvailableUsd);
        const margin = Number(this.balances.asterMarginUsd);
        const ratio = Number.isFinite(avail) && Number.isFinite(margin) && margin > 0 ? avail / margin : null;
        const skipRetainRatchet = (this.lastBudgetTrimAt > 0 && (this.asterBalanceUpdatedAt ?? 0) <= this.lastBudgetTrimAt)
          || this.quoter.hasUnsettledLiveSlots();
        this.reevaluateMarginGuard(avail, margin, ratio, skipRetainRatchet);
        if (this.mode === 'live' && this.status === 'running') {
          this.triggerFastBalanceRefresh(this.stopCtrl.signal);
        }
      }
      if (this.scannerConfigChanged(prevConfig, saved.config)) {
        this.lastScanAt = 0;
      }
      this.readGeneration++;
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
    return this.runIdempotent('start', input.requestId, sessionId, input, 'aster-wick-session', async () => {
      this.assertOpen();
      this.beforeStartCheck?.();
      const myGen = this.lifecycleGeneration;

      // Server-side revision & session verification to close confirm-dialog race window (Frontend P0-2)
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

      // P0-4 / Frontend P1-4 / Round-2 P1-6: never allow switching to shadow while live is active or holds open live positions/orders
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
        // Live preflight checks on both Aster and (for dedicated) Binance — wrap venue errors as 409 so rejected receipt persists (Round-2 P1-3)
        let bal: AsterAccountBalance;
        try {
          bal = await this.runLivePreflight(this.stopCtrl.signal, () => this.assertStartStillValid(myGen));
        } catch (error) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(409, 'preflight_failed', `实盘启动前检查失败：${sanitizeErrorText(error)}`);
        }
        this.applyAsterBalance(bal);
      }

      if (this.quoter.activeOrderCount() > 0) {
        await this.quoter.cancelAll(this.mode, this.stopCtrl.signal);
        this.assertStartStillValid(myGen);
      }

      // Refresh universe & start direct Binance WS BEFORE marking status running/shadow so stepOnce never fires a spurious outage alert (Round-2 P1-6)
      await this.refreshUniverse(this.stopCtrl.signal, input.mode === 'live' ? 'start' : null).catch(err => {
        this.log(`启动选币扫描失败：${sanitizeErrorText(err)}`);
      });
      this.assertStartStillValid(myGen);
      if (input.mode === 'live' && this.l205Claims) {
        // The scan may have been skipped (one already in flight) or failed and kept an older universe: claim what is
        // actually going live (22.2 item 2).
        const denied = await this.requestClaims(this.universe.active.map(u => u.symbol), 'start', this.stopCtrl.signal);
        this.assertStartStillValid(myGen);
        this.applyClaimDenials(denied);
      }
      if (input.mode === 'shadow') {
        if (
          this.status === 'running'
          || this.store.listActivePositions('live').length > 0
          || this.store.listActiveOrders('live').length > 0
          || this.quoter.activeOrderCount() > 0
        ) {
          throw new ContractError(409, 'live_active', '存在实盘运行态、未平实盘持仓或未撤清挂单，无法切换影子模式');
        }
      }
      if (this.store.listActiveOrders('live').length || this.store.listUnsettledHedges().length || this.store.listUnaccountedOrders().length) {
        throw new ContractError(409, 'orders_pending', '实盘原委托仍有未确认的终态或成交，请先核对');
      }

      // Include open position symbols (even if dropped from active universe) so unwinder keeps live feeds (Round-3 P2-2)
      this.syncPublicFeeds([
        ...this.universe.active.map(u => u.symbol),
        ...this.store.listActivePositions().map(p => p.symbol),
      ], true);

      if (input.mode === 'live') {
        await this.recorder.endSession('switch_to_live', this.now());
        this.effectiveLeverageBySymbol.clear();
        this.leverageBackoffUntil.clear();
        this.lastBudgetTrimAt = 0;
      } else {
        this.otherMarginDragUsd = 0;
      }
      this.haltReason = null;
      this.mode = input.mode;
      this.status = input.mode === 'live' ? 'running' : 'shadow';
      this.pauseReason = null;
      this.lossCooldownUntil = null;
      this.recoveryNotice = null;
      this.wsOutageGuarded = false;
      this.asterStreamWarmupUntil = null;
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
        'aster-wick-progress',
        `【Aster 接针已启动】模式：${input.mode === 'live' ? '实盘 (live)' : '影子观测 (shadow)'}，候选标的 ${this.universe.active.length} 个`,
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
    return this.runIdempotent('pause', input.requestId, sessionId, input, 'aster-wick-session', async () => {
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
      // Persist paused intent BEFORE async cancelAll so crash or SIGTERM mid-cancel never resumes running (L095)
      this.persistRuntimeState('paused', { pauseReason, lossCooldownUntil: null });
      await this.quoter.cancelAll(this.mode, this.stopCtrl.signal);
      // Check concurrent enterHalted() BEFORE stopping early-return (even if beginStop() set status='draining')
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '暂停');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      // Re-check halted/generation after await so concurrent enterHalted() is NEVER overwritten (Round-3 P1-2)
      this.assertNotInterrupted(myGen, '暂停');
      this.status = 'paused';
      this.pauseReason = pauseReason;
      this.recoveryNotice = null;
      this.asterFeed.stop();
      await this.recorder.endSession('pause', this.now());
      this.persistRuntimeState('paused');
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('stop', input.requestId, sessionId, input, 'aster-wick-session', async () => {
      this.assertSessionMatch(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于异常停机状态，不能通过停止解除停机，请核实异常后使用启动解除');
      }
      this.lossCooldownUntil = null;
      const myGen = ++this.lifecycleGeneration;
      this.status = 'pausing';
      this.readGeneration++;
      // Persist stop/pause intent BEFORE async cancelAll so crash or SIGTERM mid-cancel never resumes running (L095)
      const preHasLivePos = this.store.listActivePositions('live').length > 0;
      this.persistRuntimeState(preHasLivePos ? 'paused' : 'stopped', {
        mode: preHasLivePos ? 'live' : this.mode,
        pauseReason: preHasLivePos ? '已发起停止撤单，因存在未平实盘持仓保持暂停' : null,
        lossCooldownUntil: null,
      });
      await this.quoter.cancelAll(this.mode, this.stopCtrl.signal);
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '停止');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      // Re-check halted/generation after await so concurrent enterHalted() is NEVER overwritten (Round-3 P1-2)
      this.assertNotInterrupted(myGen, '停止');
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
      // Keep running in paused mode if any live order failed cancel or remains non-terminal so stepOnce keeps sweeping/reconciling (Round-3 P0-1)
      const remainingLiveOrders = this.store.listActiveOrders('live').length;
      if (this.quoter.activeOrderCount() > 0 || remainingLiveOrders > 0) {
        await this.recorder.endSession('stop', this.now());
        this.status = 'paused';
        if (remainingLiveOrders > 0) this.mode = 'live';
        this.pauseReason = `仍有 ${Math.max(this.quoter.activeOrderCount(), remainingLiveOrders)} 笔实盘挂单未确认撤清，已保持暂停继续补撤与对账`;
        this.recoveryNotice = null;
        this.persistRuntimeState('paused');
        return { referenceId: this.sessionId, value: this.stateView() };
      }
      await this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config);
      if (this.isHalted() || this.haltReason !== null) this.assertNotInterrupted(myGen, '停止');
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      this.assertNotInterrupted(myGen, '停止');
      this.feed.stop();
      this.asterFeed.stop();
      await this.recorder.endSession('stop', this.now());
      this.status = 'stopped';
      this.pauseReason = null;
      this.recoveryNotice = null;
      this.asterStreamWarmupUntil = null;
      this.persistRuntimeState('stopped');
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  emergencyCancel(input: { requestId: string; expectedSessionId: string; reason?: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('emergency-cancel', input.requestId, sessionId, input, 'aster-wick-emergency', async () => {
      this.assertSessionMatch(input.expectedSessionId);
      const safeReason = sanitizeErrorText(input.reason, 120) || '页面触发一键急停全撤';
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.haltReason = safeReason;
      this.recoveryNotice = null;
      this.asterStreamWarmupUntil = null;
      this.lifecycleGeneration++;
      this.readGeneration++;
      this.status = 'draining';
      this.asterFeed.stop();
      await this.recorder.endSession('emergency_cancel', this.now());
      // Persist halted intent immediately BEFORE async cancels so a crash or SIGTERM mid-cancel never resumes running
      this.persistRuntimeState('halted', { haltReason: safeReason, pauseReason: null, lossCooldownUntil: null });
      await Promise.allSettled([
        this.quoter.cancelAll(this.mode, this.stopCtrl.signal),
        this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal, this.config),
      ]);
      await this.reconcileVenueOpenOrders(this.stopCtrl.signal, this.stopCtrl.signal);
      this.status = 'halted';
      this.haltReason = safeReason;
      this.persistRuntimeState('halted');
      this.notifyAlert('aster-wick-fault', `【Aster 接针急停全撤】${safeReason}，所有 wk-* 挂单已发起撤销`);
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  forceUnwindPosition(input: { requestId: string; positionId: string; expectedSessionId: string }, sessionId: string): Promise<WickPositionRecord> {
    return this.runIdempotent('unwind', input.requestId, sessionId, input, 'aster-wick-position', async () => {
      this.assertOpen();
      this.beforeStartCheck?.();
      this.assertSessionMatch(input.expectedSessionId);
      this.readGeneration++;
      try {
        const pos = this.store.getPosition(input.positionId);
        if (pos?.mode === 'live') await this.hedger.verifyBinanceAccount(pos.symbol, this.stopCtrl.signal);
        this.beforeStartCheck?.();
        const updated = await this.unwinder.forceUnwind(input.positionId, this.config, this.stopCtrl.signal);
        return { referenceId: updated.id, value: updated };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(409, 'unwind_failed', sanitizeErrorText(error));
      }
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note: string }, sessionId: string): Promise<WickPositionRecord> {
    return this.runIdempotent('dismiss', input.requestId, sessionId, input, 'aster-wick-position', () => {
      this.assertOpen();
      this.readGeneration++;
      try {
        const closed = this.unwinder.dismissAttention(input.positionId, input.note);
        return { referenceId: closed.id, value: closed };
      } catch (error) {
        throw new ContractError(409, 'dismiss_failed', sanitizeErrorText(error));
      }
    });
  }

  // ---- Views -----------------------------------------------------------------------------------------

  stateView(): WickStateView {
    const at = this.now();
    const activePositions = this.dbClosed ? [] : this.store.listActivePositions();
    const openNotional = activePositions.reduce((s, p) => s + Number(p.asterQty) * Number(p.asterAvgPrice), 0);
    const activeSyms = [...new Set(activePositions.map(p => p.symbol))];
    const attentionCount = activePositions.filter(p => p.status === 'attention').length;
    const emptyStats: DailyStatsSummary = { netPnlUsd: 0, wins: 0, losses: 0, total: 0, consecutiveLosses: 0 };
    const liveTodayStats = this.dbClosed ? emptyStats : this.todayStatsFor('live', at);
    const todayStats = this.dbClosed ? emptyStats : this.mode === 'live' ? liveTodayStats : this.todayStatsFor('shadow', at);
    const livePositions = this.dbClosed ? [] : this.store.listActivePositions('live');
    const marginBudget = this.computeMarginBudgetSnapshot(livePositions, at).summary;
    return {
      status: this.status,
      mode: this.mode,
      sessionId: this.sessionId,
      configRevision: this.configRevision,
      config: this.config,
      asterAccountName: this.asterAccountName,
      asterAccountId: this.asterAccountId,
      binanceSource: this.binanceSource,
      binanceAccountId: this.binanceBinding.accountId,
      binanceAccountMode: this.binanceBinding.accountMode,
      haltReason: this.haltReason,
      pauseReason: this.pauseReason,
      lossCooldownUntil: this.lossCooldownUntil,
      recoveryNotice: this.recoveryNotice,
      marginGuarded: this.marginGuarded,
      wsOutageGuarded: this.wsOutageGuarded,
      asterStreamHealthy: this.isAsterStreamHealthy(),
      feedHealth: this.feed.health(),
      balances: this.balances,
      marginBudget,
      exposure: {
        activeQuotesCount: this.quoter.activeOrderCount(),
        activeQuotesNotionalUsd: Math.round(this.quoter.activeOrderNotionalUsd()),
        openPositionsCount: activePositions.length,
        openPositionsNotionalUsd: Math.round(openNotional),
        activePositionSymbols: activeSyms,
        attentionCount,
      },
      todayStats,
      liveTodayStats,
      positions: activePositions,
      activeQuotes: this.quoter.listSlotSummaries(),
      recording: this.recorder.status(),
      busyReasons: this.busy(),
      updatedAt: at,
    };
  }

  universeView(): UniverseSnapshot & { activeQuotes: QuoteSlotSummary[]; at: number } {
    const ema = this.quoter.getEmaBasisMap();
    const targetLev = this.config.leverage;
    const isLive = this.mode === 'live';
    const active = this.universe.active.map(u => {
      const levInfo = this.effectiveLeverageBySymbol.get(u.symbol);
      const confirmed = levInfo !== undefined && levInfo.targetLeverage === targetLev;
      const budgetState: WickSymbolBudgetState | undefined = isLive && this.status === 'running' && !confirmed
        ? 'leverage_pending'
        : this.quoter.getSymbolBudgetState(u.symbol);
      return {
        ...u,
        liveBasisBps: this.quoter.getFreshLiveBasisBps(u.symbol, this.universe.scannedAt) ?? u.liveBasisBps,
        basisPaused: this.quoter.isBasisPaused(u, this.config, this.universe.scannedAt),
        emaBasisBps: ema.get(u.symbol) ?? u.emaBasisBps,
        momentumCoolingUntil: this.quoter.getMomentumCoolUntil(u.symbol),
        effectiveLeverage: isLive ? (confirmed ? levInfo.effectiveLeverage : undefined) : targetLev,
        leverageDegraded: isLive && confirmed ? levInfo.degraded : false,
        budgetState,
      };
    });
    return {
      ...this.universe,
      active,
      activeQuotes: this.quoter.listSlotSummaries(),
      at: this.now(),
    };
  }

  historyView(options: { before?: PageCursor | null; limit: number; mode?: WickMode | 'all' }) {
    if (this.dbClosed) return { items: [] as WickPositionRecord[], nextBefore: null as string | null };
    const { items, hasMore } = this.store.listClosedPositions(options);
    const last = items.at(-1);
    const nextBefore = hasMore && last && last.closedAt !== null ? pageCursor(last.closedAt, last.id) : null;
    return { items, nextBefore };
  }

  positionOrdersView(
    positionId: string,
    query: { leg: WickOrderLeg; after: { at: number; id: string } | null; limit: number; mode: WickMode | null },
  ): WickPositionOrdersView {
    if (this.dbClosed) throw new ContractError(503, 'unavailable', 'Aster 接针数据库已关闭，暂不能查看委托明细');
    return positionOrdersView(this.store, positionId, query);
  }

  telemetryView(hours: number, mode: WickMode | 'all' = 'all'): WickTelemetrySummary {
    if (this.dbClosed) {
      return {
        hours, hedgeCount: 0, p50RoundTripMs: null, p90RoundTripMs: null, maxRoundTripMs: null,
        p50WsDelayMs: null, avgSlipBps: null, cancelCount: 0, momentumCancelCount: 0,
        gtxRejectCount: 0, wsOutageCount: 0, equityCurve: [], recentSamples: [],
      };
    }
    return this.store.telemetrySummary(hours, this.now(), mode);
  }

  recordingSummaryView(hours: number): WickRecordingSummary {
    const h = Math.max(1, Math.min(720, Number.isFinite(hours) ? Math.round(hours) : 24));
    const at = this.now();
    if (this.dbClosed) {
      return {
        exists: false,
        hours: h,
        fromAt: Math.max(0, at - h * 3_600_000),
        toAt: at,
        bytes: null,
        counts: { sessions: 0, books: 0, trades: 0, scans: 0, events: 0 },
        eventKinds: {},
        symbolsCount: 0,
        earliestAt: null,
        latestAt: null,
        topSymbols: [],
      };
    }
    return queryWickRecordingSummary(this.recordingFile, h, at);
  }

  recordingSessionsView(limit: number): WickRecordingSessionRow[] {
    if (this.dbClosed) return [];
    return queryWickRecordingSessions(this.recordingFile, limit);
  }

  recordingExportView(query: WickRecordingExportQuery): WickRecordingExportResult {
    if (this.dbClosed) return { table: query.table, items: [], nextAfter: null, hasMore: false };
    return queryWickRecordingExport(this.recordingFile, query);
  }

  // ---- Internal loop steps (non-blocking slow jobs to preserve budget & 1s risk cadence, P1-1) --------

  private scannerConfigChanged(prev: WickConfig, next: WickConfig): boolean {
    return prev.maxSymbols !== next.maxSymbols
      || prev.excludeTopCaps !== next.excludeTopCaps
      || prev.allowMultiplier !== next.allowMultiplier
      || prev.minAsterVol24hUsd !== next.minAsterVol24hUsd
      || prev.minBinanceVol24hUsd !== next.minBinanceVol24hUsd
      || prev.tierAMinDepth50BpsUsd !== next.tierAMinDepth50BpsUsd
      || prev.tierAMaxSlip5kBps !== next.tierAMaxSlip5kBps
      || prev.tierBMinDepth50BpsUsd !== next.tierBMinDepth50BpsUsd
      || prev.tierBMaxSlip2kBps !== next.tierBMaxSlip2kBps
      || prev.tierCMinDepth50BpsUsd !== next.tierCMinDepth50BpsUsd
      || prev.tierCMaxSlip500Bps !== next.tierCMaxSlip500Bps
      || (prev.tierC.notionalUsd > 0) !== (next.tierC.notionalUsd > 0)
      || prev.maxPriceDivergencePct !== next.maxPriceDivergencePct
      || prev.maxLiveBasisBps !== next.maxLiveBasisBps
      || prev.maxAbsFundingRatePct !== next.maxAbsFundingRatePct
      || prev.fundingFreezeMin !== next.fundingFreezeMin
      || prev.allowlist.join(',') !== next.allowlist.join(',')
      || prev.denylist.join(',') !== next.denylist.join(',');
  }

  private shadowStateMeta(symbol: string): WickRecordingStateMeta {
    const entry = this.universeBySymbol.get(symbol);
    return {
      cooling: this.quoter.getMomentumCoolUntil(symbol) !== null,
      basisPaused: entry ? this.quoter.isBasisPaused(entry, this.config, this.universe.scannedAt) : false,
      fundingPaused: entry?.fundingPaused ?? false,
      hasPosition: this.shadowPositionSymbols.has(symbol),
    };
  }

  private assertSessionMatch(expectedSessionId: string): void {
    if (!expectedSessionId || expectedSessionId !== this.sessionId) {
      throw new ContractError(409, 'session_conflict', `会话已变更（当前 ${this.sessionId}），请刷新页面后重试`);
    }
  }

  private todayStatsFor(mode: WickMode, at: number = this.now()): DailyStatsSummary {
    const nowDate = new Date(at);
    const utcDayStart = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
    return this.store.dailyClosedStats(utcDayStart, mode);
  }

  private handleFeedOutage(reason: string): void {
    if (this.dbClosed) return;
    const at = this.now();
    if (this.status === 'shadow' && this.mode === 'shadow') {
      this.recorder.markOutage('binance', reason, at);
    }
    this.store.insertTelemetry({
      at, mode: this.mode, kind: 'ws_outage', symbol: 'ALL',
      wsDelayMs: null, prepMs: null, roundTripMs: null, expectedSlipBps: null, actualSlipBps: null, note: sanitizeErrorText(reason),
    });
    if (this.status === 'running' || this.status === 'shadow') {
      if (!this.wsOutageGuarded) {
        this.wsOutageGuarded = true;
        void this.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(err => {
          if (!this.dbClosed) this.log(`行情断流全撤异常：${sanitizeErrorText(err)}`);
        });
        if (this.mode === 'live') {
          this.notifyAlert('aster-wick-fault', `【Aster 接针行情断流】${sanitizeErrorText(reason)}，已紧急撤回全部接针挂单，稳定 10 秒后恢复`);
        }
      }
    }
  }

  private enterHalted(reason: string): void {
    const safe = sanitizeErrorText(reason);
    if (this.status === 'halted' && this.haltReason) return;
    this.lifecycleGeneration++;
    this.lossCooldownUntil = null;
    this.pauseReason = null;
    this.status = 'halted';
    this.haltReason = safe;
    this.asterStreamWarmupUntil = null;
    this.asterFeed.stop();
    void this.recorder.endSession('halted', this.now());
    this.readGeneration++;
    this.persistRuntimeState('halted');
    void this.quoter.cancelAll(this.mode, this.stopCtrl.signal).catch(err => {
      if (!this.dbClosed) this.log(`停机全撤异常：${sanitizeErrorText(err)}`);
    });
  }

  private handlePositionClosed(pos: WickPositionRecord): void {
    if (pos.mode !== 'live' || this.dbClosed) return;
    const today = this.todayStatsFor('live');
    if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
      const reason = `当日实盘累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 超过上限 $${this.config.dailyLossLimitUsd}`;
      this.enterHalted(reason);
      this.notifyAlert('aster-wick-fault', `【Aster 接针触发日亏熔断】${reason}，已停机并全撤挂单`);
      return;
    }
    if (today.consecutiveLosses >= this.config.maxConsecutiveLosses && this.status === 'running') {
      this.lossCooldownUntil = this.now() + this.config.lossPauseMinutes * 60_000;
      this.status = 'paused';
      this.pauseReason = `连续 ${today.consecutiveLosses} 笔净亏，自动暂停 ${this.config.lossPauseMinutes} 分钟`;
      this.asterFeed.stop();
      this.persistRuntimeState('paused');
      void this.quoter.cancelAll('live', this.stopCtrl.signal).catch(err => {
        if (!this.dbClosed) this.log(`连亏暂停全撤异常：${sanitizeErrorText(err)}`);
      });
      this.notifyAlert('aster-wick-fault', `【Aster 接针连亏暂停】${this.pauseReason}，请检查基差或行情波动`);
    }
  }

  private effectiveLeverageFor(symbol: string): number | null {
    const entry = this.effectiveLeverageBySymbol.get(symbol);
    if (entry && entry.targetLeverage === this.config.leverage) return entry.effectiveLeverage;
    return null;
  }

  private computePositionMarginUsd(activePositions: readonly WickPositionRecord[]): number {
    let localPosMarginUsd = 0;
    for (const p of activePositions) {
      const remQty = Number(sub(p.asterQty, p.asterClosedQty));
      const px = Number(p.asterAvgPrice);
      if (!Number.isFinite(remQty) || remQty <= 0 || !Number.isFinite(px) || px <= 0) continue;
      const effLev = this.effectiveLeverageBySymbol.get(p.symbol)?.effectiveLeverage ?? Math.max(1, this.config.leverage);
      localPosMarginUsd += (remQty * px) / effLev;
    }
    return Math.max(this.venuePositionInitialMarginUsd ?? 0, localPosMarginUsd);
  }

  private computeMarginBudgetSnapshot(
    activePositions: readonly WickPositionRecord[],
    at: number,
  ): { input: QuoteMarginBudgetInput | null; summary: WickMarginBudgetSummary } {
    const isLiveActive = this.mode === 'live';
    const posMarginUsd = this.computePositionMarginUsd(activePositions);
    const activeLiveOrders = this.dbClosed || !isLiveActive ? [] : this.store.listActiveOrders('live');
    const effLevLookup = (sym: string): number | null => this.effectiveLeverageFor(sym);
    const occupiedSlotsOnly = this.quoter.computeOccupiedMarginUsd(this.quoteMarginFactor, effLevLookup);
    const occupiedWithDb = isLiveActive
      ? this.quoter.computeOccupiedMarginUsd(this.quoteMarginFactor, effLevLookup, activeLiveOrders)
      : occupiedSlotsOnly;
    const extraOccupiedMarginUsd = Math.max(0, occupiedWithDb - occupiedSlotsOnly);

    let degradedLeverageSymbols = 0;
    for (const u of this.universe.active) {
      const info = this.effectiveLeverageBySymbol.get(u.symbol);
      if (info && info.targetLeverage === this.config.leverage && info.degraded) {
        degradedLeverageSymbols++;
      }
    }
    const counts = this.quoter.getBudgetStateCounts();

    if (!isLiveActive) {
      return {
        input: null,
        summary: {
          active: false,
          enterBudgetUsd: 0,
          retainBudgetUsd: 0,
          occupiedQuoteMarginUsd: Number(occupiedWithDb.toFixed(2)),
          positionMarginUsd: Number(posMarginUsd.toFixed(2)),
          quoteMarginFactor: this.quoteMarginFactor,
          balanceStale: false,
          degradedLeverageSymbols,
          skippedSymbols: 0,
          trimmedSymbols: 0,
        },
      };
    }

    const equity = this.balances.asterMarginUsd !== null ? Number(this.balances.asterMarginUsd) : NaN;
    const avail = this.balances.asterAvailableUsd !== null ? Number(this.balances.asterAvailableUsd) : NaN;
    const hasValidBalance = Number.isFinite(equity) && equity > 0 && Number.isFinite(avail) && this.asterBalanceUpdatedAt !== null;
    const ageMs = this.asterBalanceUpdatedAt === null ? Infinity : Math.max(0, at - this.asterBalanceUpdatedAt);
    const balanceStale = !hasValidBalance || ageMs > BALANCE_STALE_FREEZE_MS;
    const failClosed = !hasValidBalance || ageMs > BALANCE_STALE_FAILCLOSED_MS;

    const r = this.config.minAsterFreeMarginRatio;
    const enterFloor = Math.min(0.98, r + MARGIN_ENTER_BUFFER);
    const retainFloor = Math.min(0.98, r + MARGIN_RETAIN_BUFFER);

    let enterBudgetUsd = 0;
    let retainBudgetUsd = 0;
    let allowNewPlaces = false;

    if (!failClosed) {
      const baseEnter = Math.max(0, equity * Math.max(0, 1 - enterFloor) - posMarginUsd - this.otherMarginDragUsd);
      const baseRetain = Math.max(0, equity * Math.max(0, 1 - retainFloor) - posMarginUsd - this.otherMarginDragUsd);
      if (this.marginGuarded) {
        allowNewPlaces = false;
        enterBudgetUsd = 0;
        retainBudgetUsd = this.snapRetainCapUsd === null ? 0 : Math.min(baseRetain, this.snapRetainCapUsd);
      } else if (balanceStale) {
        allowNewPlaces = false;
        enterBudgetUsd = 0;
        retainBudgetUsd = baseRetain;
      } else {
        allowNewPlaces = true;
        enterBudgetUsd = baseEnter;
        retainBudgetUsd = baseRetain;
      }
    }

    return {
      input: {
        enterBudgetUsd,
        retainBudgetUsd,
        allowNewPlaces,
        quoteMarginFactor: this.quoteMarginFactor,
        effectiveLeverageOf: effLevLookup,
        extraOccupiedMarginUsd,
      },
      summary: {
        active: true,
        enterBudgetUsd: Number(enterBudgetUsd.toFixed(2)),
        retainBudgetUsd: Number(retainBudgetUsd.toFixed(2)),
        occupiedQuoteMarginUsd: Number(occupiedWithDb.toFixed(2)),
        positionMarginUsd: Number(posMarginUsd.toFixed(2)),
        quoteMarginFactor: this.quoteMarginFactor,
        balanceStale,
        degradedLeverageSymbols,
        skippedSymbols: counts.skipped,
        trimmedSymbols: counts.trimmed,
      },
    };
  }

  private triggerFastBalanceRefresh(signal: AbortSignal): void {
    if (this.dbClosed || this.stopping || this.mode !== 'live' || this.balanceInFlight) return;
    const at = this.now();
    if (at - this.lastFastBalanceRequestAt < FAST_BALANCE_REFRESH_MS) return;
    this.lastFastBalanceRequestAt = at;
    void this.refreshBalances(signal).catch(err => {
      if (!this.dbClosed) this.log(`快速余额刷新异常：${sanitizeErrorText(err)}`);
    });
  }

  private handleInsufficientMarginReject(symbol: string): void {
    if (this.dbClosed || this.mode !== 'live') return;
    const prevFactor = this.quoteMarginFactor;
    const freeRatio = this.balances.asterFreeRatio;
    if (this.quoteMarginFactor === 1 && (freeRatio === null || freeRatio >= this.config.minAsterFreeMarginRatio)) {
      this.quoteMarginFactor = 2;
      this.log(`收到 ${symbol} 保证金不足(-2019)拒单，挂单保证金系数已自适应切换为 2x`);
    } else {
      this.log(`收到 ${symbol} 保证金不足(-2019)拒单（当前系数 ${prevFactor}x，可用率 ${freeRatio === null ? '-' : `${(freeRatio * 100).toFixed(1)}%`}），触发余额刷新`);
    }
    this.triggerFastBalanceRefresh(this.stopCtrl.signal);
  }

  private reevaluateMarginGuard(avail: number, margin: number, ratio: number | null, skipRetainRatchet = false): void {
    const r = this.config.minAsterFreeMarginRatio;
    const clearRatio = Math.min(0.98, r + MARGIN_GUARD_CLEAR_HYSTERESIS);
    if (ratio === null) {
      this.snapRetainCapUsd = this.marginGuarded ? 0 : null;
      return;
    }
    const wasGuarded = this.marginGuarded;
    if (this.marginGuarded) {
      if (ratio >= clearRatio) {
        this.marginGuarded = false;
        this.snapRetainCapUsd = null;
        return;
      }
    } else if (ratio < r) {
      this.marginGuarded = true;
    } else {
      this.snapRetainCapUsd = null;
      return;
    }

    // L054 anti-oscillation: latch a snapshot-based retain cap once per fresh balance snapshot
    const hardFloor = Math.max(0.05, r * 0.5);
    if (ratio < hardFloor) {
      this.snapRetainCapUsd = 0;
      return;
    }
    // Pre-trim balance snapshot arriving after a trim cancel must not double-subtract the same deficit from already-reduced occupancy.
    if (wasGuarded && skipRetainRatchet && this.snapRetainCapUsd !== null) {
      return;
    }
    const targetFreeUsd = margin * clearRatio;
    const deficitUsd = Math.max(0, targetFreeUsd - avail);
    const activeOrders = this.dbClosed ? [] : this.store.listActiveOrders('live');
    const occupiedAtSnap = this.quoter.computeOccupiedMarginUsd(
      this.quoteMarginFactor,
      sym => this.effectiveLeverageFor(sym),
      activeOrders,
    );
    this.snapRetainCapUsd = Math.max(0, occupiedAtSnap - deficitUsd);
  }

  private applyAsterBalance(bal: AsterAccountBalance, reqStartedAt = bal.receivedAt): void {
    const avail = Number(bal.availableBalance);
    const margin = Number(bal.totalMarginBalance);
    const ratio = Number.isFinite(avail) && Number.isFinite(margin) && margin > 0 ? avail / margin : null;
    this.asterBalanceUpdatedAt = bal.receivedAt;
    const posIm = bal.totalPositionInitialMargin !== undefined && bal.totalPositionInitialMargin !== null
      ? Number(bal.totalPositionInitialMargin)
      : NaN;
    this.venuePositionInitialMarginUsd = Number.isFinite(posIm) && posIm >= 0 ? posIm : null;
    const openIm = bal.totalOpenOrderInitialMargin !== undefined && bal.totalOpenOrderInitialMargin !== null
      ? Number(bal.totalOpenOrderInitialMargin)
      : NaN;
    this.venueOpenOrderInitialMarginUsd = Number.isFinite(openIm) && openIm >= 0 ? openIm : null;

    this.balances = {
      ...this.balances,
      asterAvailableUsd: bal.availableBalance,
      asterMarginUsd: bal.totalMarginBalance,
      asterFreeRatio: ratio === null ? null : Number(ratio.toFixed(4)),
      updatedAt: bal.receivedAt,
    };

    const unsettledSlots = this.quoter.hasUnsettledLiveSlots();
    const quoteMutatedAfterReq = this.quoter.getLastQuoteMutationAt() >= reqStartedAt;
    const isCleanBalanceSnapshot = !unsettledSlots && !quoteMutatedAfterReq;

    if (!this.dbClosed && isCleanBalanceSnapshot) {
      const activeOrders = this.store.listActiveOrders('live');
      if (this.mode === 'live' && this.venueOpenOrderInitialMarginUsd !== null) {
        const localSingleSided = this.quoter.computeOccupiedMarginUsd(
          1,
          sym => this.effectiveLeverageFor(sym),
          activeOrders,
        );
        const localTwoSided = this.quoter.computeOccupiedMarginUsd(
          2,
          sym => this.effectiveLeverageFor(sym),
          activeOrders,
        );
        if (localSingleSided >= 50) {
          const ratioIm = this.venueOpenOrderInitialMarginUsd / localSingleSided;
          if (this.quoteMarginFactor === 1 && localTwoSided >= localSingleSided * 1.4 && ratioIm >= 1.5) {
            this.quoteMarginFactor = 2;
            this.log(`Aster 挂单保证金(${this.venueOpenOrderInitialMarginUsd.toFixed(1)}) / 单边估算(${localSingleSided.toFixed(1)}) = ${ratioIm.toFixed(2)}x，系数校准为 2x`);
          } else if (
            this.quoteMarginFactor === 2
            && localTwoSided >= localSingleSided * 1.6
            && localTwoSided - localSingleSided >= 50
            && ratioIm <= 1.2
          ) {
            this.quoteMarginFactor = 1;
            this.log(`Aster 挂单保证金(${this.venueOpenOrderInitialMarginUsd.toFixed(1)}) / 单边估算(${localSingleSided.toFixed(1)}) = ${ratioIm.toFixed(2)}x，系数恢复为 1x`);
          }
        }
      }
      if (Number.isFinite(margin) && margin > 0 && Number.isFinite(avail)) {
        const activePositions = this.store.listActivePositions('live');
        const posMarginAtSnap = this.computePositionMarginUsd(activePositions);
        const occupiedAtSnap = this.quoter.computeOccupiedMarginUsd(
          this.quoteMarginFactor,
          sym => this.effectiveLeverageFor(sym),
          activeOrders,
        );
        const totalUsedByVenue = Math.max(0, margin - avail);
        this.otherMarginDragUsd = Math.max(0, totalUsedByVenue - posMarginAtSnap - occupiedAtSnap);
      }
    }

    const skipRetainRatchet = (this.lastBudgetTrimAt > 0 && reqStartedAt <= this.lastBudgetTrimAt) || unsettledSlots;
    this.reevaluateMarginGuard(avail, margin, ratio, skipRetainRatchet);
  }

  private syncPublicFeeds(symbols: readonly string[], ensureStarted: boolean): void {
    this.feed.setSymbols(symbols);
    this.asterFeed.setSymbols(symbols);
    if (this.mode === 'shadow') this.recorder.syncSymbols(symbols);
    if (ensureStarted) {
      if (this.feed.health().startedAt === null) this.feed.start();
      if (this.asterFeed.health().startedAt === null) this.asterFeed.start();
    }
  }

  private async refreshUniverse(signal: AbortSignal, claimReason: WickClaimReason | null = null): Promise<void> {
    if (this.scanInFlight) return;
    this.scanInFlight = true;
    const genBefore = this.readGeneration;
    try {
      let snap = await this.scanner.scan(this.config, this.quoter.getEmaBasisMap(), signal);
      if (genBefore !== this.readGeneration || this.dbClosed) return; // L089
      // On the shared oil Binance account a live universe takes effect only after the arbiter answered (22.2 item 2).
      const reason = claimReason ?? (this.mode === 'live' && this.status === 'running' ? 'scan' : null);
      if (this.l205Claims && reason) {
        const denied = await this.requestClaims(snap.active.map(u => u.symbol), reason, signal);
        if (genBefore !== this.readGeneration || this.dbClosed) return;
        snap = this.withClaimDenials(snap, denied);
      }
      this.setUniverse(snap);
      this.lastScanAt = snap.scannedAt;
      if (this.status === 'running' || this.status === 'shadow') {
        const openPosSyms = this.store.listActivePositions().map(p => p.symbol);
        const allSyms = [...snap.active.map(u => u.symbol), ...openPosSyms];
        this.feed.setSymbols(allSyms);
        this.asterFeed.setSymbols(allSyms);
        if (this.status === 'shadow' && this.mode === 'shadow') {
          this.recorder.syncSymbols(allSyms);
          this.recorder.recordUniverseScan(snap);
        }
      }
      if (this.mode === 'live' && this.status === 'running') {
        const activePosSymbols = new Set(this.store.listActivePositions('live').map(p => p.symbol));
        const levTargets = snap.active.filter(u => !activePosSymbols.has(u.symbol));
        await this.ensureLeverages(levTargets, signal);
      }
    } finally {
      this.scanInFlight = false;
    }
  }

  /** Ensure target leverage (or highest supported degraded rung) is confirmed on Aster before quoting each live symbol. */
  private async ensureLeverages(entries: readonly UniverseSymbolEntry[], signal: AbortSignal): Promise<void> {
    const targetLev = this.config.leverage;
    const shouldStop = (): boolean => (
      signal.aborted
      || this.dbClosed
      || this.stopping
      || this.status !== 'running'
      || this.mode !== 'live'
      || this.config.leverage !== targetLev
      || (this.isCredentialsValid !== undefined && !this.isCredentialsValid())
    );
    for (const u of entries) {
      if (shouldStop()) return;
      const key = `${u.symbol}:${targetLev}`;
      const at = this.now();
      const existing = this.effectiveLeverageBySymbol.get(u.symbol);
      if (
        (existing !== undefined && existing.targetLeverage === targetLev)
        || this.leverageInFlight.has(u.symbol)
        || (this.leverageBackoffUntil.get(key) ?? 0) > at
      ) {
        continue;
      }
      this.leverageInFlight.add(u.symbol);
      try {
        const candidates = leverageCandidates(targetLev);
        let confirmedLev: number | null = null;
        let stoppedEarly = false;
        for (const cand of candidates) {
          if (shouldStop()) {
            stoppedEarly = true;
            break;
          }
          try {
            const res = await this.aster.setLeverage(this.asterAccountId, u.symbol, cand, { signal });
            const actual = Number.isSafeInteger(res.leverage) && res.leverage >= 1 && res.leverage <= cand
              ? res.leverage
              : cand;
            confirmedLev = actual;
            break;
          } catch (err) {
            if (shouldStop()) {
              stoppedEarly = true;
              break;
            }
            if (isLeverageLimitRejection(err)) {
              continue; // explicit leverage-limit rejection -> step down to next lower rung
            }
            const backoffMs = isTransientLeverageError(err) ? LEVERAGE_TRANSIENT_BACKOFF_MS : LEVERAGE_REJECT_BACKOFF_MS;
            this.leverageBackoffUntil.set(key, this.now() + backoffMs);
            this.log(`${u.symbol} 设置杠杆 ${cand}x 失败（非杠杆上限拒单，不降档，${Math.round(backoffMs / 1000)}s 后重试）：${sanitizeErrorText(err)}`);
            stoppedEarly = true;
            break;
          }
        }
        if (confirmedLev !== null) {
          if (!shouldStop()) {
            const degraded = confirmedLev < targetLev;
            this.effectiveLeverageBySymbol.set(u.symbol, {
              targetLeverage: targetLev,
              effectiveLeverage: confirmedLev,
              degraded,
              confirmedAt: this.now(),
            });
            this.leverageBackoffUntil.delete(key);
            if (degraded) {
              this.log(`${u.symbol} 目标杠杆 ${targetLev}x 超出交易所上限，已自适应降档至 ${confirmedLev}x`);
            }
          }
        } else if (!stoppedEarly && !shouldStop()) {
          this.leverageBackoffUntil.set(key, this.now() + LEVERAGE_REJECT_BACKOFF_MS);
          this.log(`${u.symbol} 全部杠杆档位均被拒单（目标 ${targetLev}x），120s 后重试`);
        }
      } finally {
        this.leverageInFlight.delete(u.symbol);
      }
    }
  }

  private async refreshBalances(signal: AbortSignal): Promise<void> {
    if (this.balanceInFlight) return;
    this.balanceInFlight = true;
    const reqStartedAt = this.now();
    this.lastBalanceAt = reqStartedAt;
    try {
      const astBal = await this.aster.accountBalance(this.asterAccountId, { signal }).catch(() => null);
      if (astBal) this.applyAsterBalance(astBal, reqStartedAt);
      if (this.binance.accountBalance) {
        const bnBal = await this.binance.accountBalance(this.binanceBinding, { signal }).catch(() => null);
        if (bnBal) {
          this.balances = {
            ...this.balances,
            binanceAvailableUsd: bnBal.available,
            binanceEquityUsd: bnBal.equity,
            updatedAt: bnBal.receivedAt,
          };
        }
      }
    } finally {
      this.balanceInFlight = false;
    }
  }

  /** Fast naked-exposure check on remaining unclosed legs (runs every 1s synchronously on DB, Round-2 P0-3). */
  private checkNakedExposureWatchdog(at: number): void {
    if (this.dbClosed) return;
    for (const pos of this.store.listActivePositions('live')) {
      if (pos.status === 'attention') continue;
      const remAster = sub(pos.asterQty, pos.asterClosedQty);
      const remBin = sub(pos.binanceQty, pos.binanceClosedQty);
      const gap = sub(remAster, remBin);
      const gapUsd = Math.abs(Number(gap)) * Number(pos.asterAvgPrice);
      if (gapUsd > this.config.maxNakedExposureUsd) {
        const since = this.nakedSince.get(pos.id) ?? at;
        this.nakedSince.set(pos.id, since);
        if (at - since >= this.config.maxNakedDurationSec * 1_000) {
          const reason = `${pos.symbol} 裸露敞口 $${gapUsd.toFixed(0)} 超过 ${this.config.maxNakedDurationSec}s 未对冲`;
          this.store.upsertPosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: at });
          this.enterHalted(reason);
          this.notifyAlert('aster-wick-fault', `【Aster 接针裸露敞口熔断】${reason}，已停机请立即人工核对`);
        }
      } else {
        this.nakedSince.delete(pos.id);
      }
    }
  }

  /** Budget-friendly REST reconciliation fallback for missed Aster WS fills and stuck slots (P1-1 / P1-3). */
  private async reconcileLiveFallback(signal: AbortSignal): Promise<void> {
    if (this.reconcileInFlight || this.dbClosed) return;
    this.reconcileInFlight = true;
    this.lastReconcileAt = this.now();
    try {
      const pending = this.store.listUnaccountedOrders();
      const dbOpen = this.store.listActiveOrders('live');
      for (const order of pending) {
        if (signal.aborted || this.dbClosed) return;
        try { if (await this.recoverStoredOrder(order, signal)) continue; }
        catch (err) { this.enterHalted(`原单 ${order.clientOrderId} 待核对：${sanitizeErrorText(err)}`); }
        dbOpen.push(order);
      }
      if (dbOpen.length === 0 && !this.store.listActivePositions('live').length) return;
      const venueOpen = await this.aster.allOpenOrdersDetailed(this.asterAccountId, { signal });
      const venueMap = new Map(venueOpen.map(o => [o.clientOrderId, o]));
      // A venue row can contradict a fully accounted local cancellation, which is absent from dbOpen.
      const known = new Set(dbOpen.map(order => order.clientOrderId));
      for (const id of venueMap.keys()) {
        if (!id.startsWith(WICK_ORDER_PREFIX) || known.has(id)) continue;
        const local = this.store.getOrder(id);
        if (local?.mode === 'live') dbOpen.push(local);
      }

      // Reconcile any stuck canceling/unknown slots first (P1-3)
      await this.quoter.reconcileStuckSlots(venueMap, signal);

      for (const local of dbOpen) {
        if (signal.aborted || this.dbClosed) return;
        const v = venueMap.get(local.clientOrderId);
        if (v) {
          try { this.quoter.observeOpenOrder(v, local); }
          catch { this.enterHalted(`Aster 原单 ${local.clientOrderId} 的活动单身份不符`); continue; }
          if (cmp(v.filledQuantity, local.accountedQty) === 0) continue;
        }
        const rep = await this.aster.queryOrder(this.asterAccountId, local.symbol, local.clientOrderId, { signal }).catch(() => null);
        if (!rep) continue;
        if (rep.clientOrderId !== local.clientOrderId) {
          this.enterHalted(`Aster 原单 ${local.clientOrderId} 的查单回报身份不符`);
          continue;
        }
        if (local.role === 'unwind') await this.unwinder.handleAsterUnwindUpdate(rep, this.config, signal);
        else this.quoter.handleOrderUpdate(rep, 'live', this.now());
      }
    } catch { /* transient REST read failure */ }
    finally {
      this.reconcileInFlight = false;
    }
  }

  private async stepOnce(signal: AbortSignal): Promise<void> {
    if (this.dbClosed) return;
    const at = this.now();

    // 1. Synchronous 1s naked exposure guard (never blocked by slow scans, P1-1)
    this.checkNakedExposureWatchdog(at);

    if (at - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
      this.lastPruneAt = at;
      this.store.prune(at);
    }

    if (this.status === 'stopped') return;

    // L207: verify disk credentials remain intact across ALL non-stopped/non-draining states
    // (including already-halted ticks) BEFORE balance refresh, cooldown resume, reconciliation,
    // unwinding, or quote management so revoked in-memory keys are never reused on Tick 2+.
    if (this.status !== 'draining' && this.isCredentialsValid && !this.isCredentialsValid()) {
      if (this.status !== 'halted') {
        const reason = '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，已停机并撤回活动挂单';
        this.enterHalted(reason);
        this.notifyAlert('aster-wick-fault', `【Aster 接针凭据失效停机】${reason}`);
      }
      return;
    }

    if (at - this.lastBalanceAt >= BALANCE_INTERVAL_MS && !this.balanceInFlight) {
      void this.refreshBalances(signal).catch(err => {
        if (!this.dbClosed) this.log(`余额刷新异常：${sanitizeErrorText(err)}`);
      });
    }

    if (this.status === 'paused' && this.lossCooldownUntil !== null && at >= this.lossCooldownUntil && this.lifecycleActive === 0 && !this.stopping) {
      if (this.mode === 'live') {
        const attn = this.store.listAttentionPositions().length;
        const today = this.todayStatsFor('live', at);
        if (attn > 0) {
          this.enterHalted(`连亏冷却到期时存在 ${attn} 笔待人工核对仓位`);
          this.notifyAlert('aster-wick-fault', `【Aster 接针冷却恢复拦截】${this.haltReason}`);
          return;
        }
        if (today.netPnlUsd <= -this.config.dailyLossLimitUsd) {
          this.lifecycleGeneration++;
          this.readGeneration++;
          this.lossCooldownUntil = null;
          this.pauseReason = `连亏冷却到期，但今日实盘累计净亏 $${Math.abs(today.netPnlUsd).toFixed(2)} 已达上限 $${this.config.dailyLossLimitUsd}，已取消自动恢复`;
          this.persistRuntimeState('paused');
          this.notifyAlert('aster-wick-fault', `【Aster 接针冷却恢复拦截】${this.pauseReason}`);
        } else if (this.cooldownResumeClaimed(signal)) {
          this.cooldownClaim = null;
          this.lifecycleGeneration++;
          this.readGeneration++;
          this.lossCooldownUntil = null;
          this.pauseReason = null;
          this.status = 'running';
          // Always sync full universe + active positions into feed on cooldown resume (feed may already be running with subset symbols)
          this.syncPublicFeeds([...this.universe.active.map(u => u.symbol), ...this.store.listActivePositions().map(p => p.symbol)], true);
          this.persistRuntimeState('running');
        }
      } else {
        this.lifecycleGeneration++;
        this.readGeneration++;
        this.lossCooldownUntil = null;
        this.pauseReason = null;
        this.status = 'shadow';
        this.syncPublicFeeds([...this.universe.active.map(u => u.symbol), ...this.store.listActivePositions().map(p => p.symbol)], true);
        this.persistRuntimeState('shadow');
        void this.recorder.startSession({
          sessionId: this.sessionId,
          reason: 'cooldown_resume',
          configRevision: this.configRevision,
          config: this.config,
          at,
        });
      }
    }

    // Sweep any lingering catch orders if paused/halted (belt-and-suspenders for Round-2 P0-1, throttled to 5s per slot)
    if ((this.status === 'paused' || this.status === 'halted') && this.quoter.activeOrderCount() > 0) {
      await this.quoter.cancelAll(this.mode, signal, { repeatCooldownMs: 5_000 }).catch(err => {
        if (!this.dbClosed) this.log(`停机残留挂单清理异常：${sanitizeErrorText(err)}`);
      });
    }

    // 2. Non-blocking periodic universe scan (5m, P1-1; bounded 15s retry backoff on scan errors)
    if (at - this.lastScanAt >= this.config.scanIntervalSec * 1_000 && !this.scanInFlight) {
      void this.refreshUniverse(signal).catch(err => {
        const retryAt = this.now() - this.config.scanIntervalSec * 1_000 + SCAN_ERROR_RETRY_MS;
        this.lastScanAt = Math.max(this.lastScanAt, retryAt);
        this.universe = { ...this.universe, error: sanitizeErrorText(err) };
      });
    }

    // 3. WS freshness & Aster user stream health with warmup & independent 10s stability (P2-2)
    const fh = this.feed.health();
    const warmingUp = fh.startedAt !== null && at - fh.startedAt < WS_WARMUP_MS && fh.lastMessageAt === null;
    const feedFresh = this.feed.isFresh(this.config.bookFreshnessMs);
    const asterStreamOk = this.mode === 'shadow' || this.isAsterStreamHealthy();
    if (asterStreamOk) {
      this.asterStreamWarmupUntil = null;
      if (this.asterStreamStableSince === null) this.asterStreamStableSince = at;
    } else {
      this.asterStreamStableSince = null;
    }
    const asterWarmingUp = this.mode === 'live'
      && !asterStreamOk
      && this.asterStreamWarmupUntil !== null
      && at < this.asterStreamWarmupUntil;

    const binanceOutage = !warmingUp && !feedFresh;
    const asterOutage = !asterWarmingUp && !asterStreamOk;
    if (binanceOutage || asterOutage) {
      if (!this.wsOutageGuarded && (this.status === 'running' || this.status === 'shadow')) {
        this.wsOutageGuarded = true;
        if (this.status === 'shadow' && this.mode === 'shadow' && binanceOutage) {
          this.recorder.markOutage('binance', 'Binance 行情流超期', at);
        }
        await this.quoter.cancelAll(this.mode, signal);
        if (this.mode === 'live') {
          this.notifyAlert('aster-wick-fault', `【Aster 接针流中断保护】${binanceOutage ? 'Binance 行情流超期' : 'Aster 用户流断开'}，已撤回全部接针挂单`);
        }
      }
    } else if (this.wsOutageGuarded && feedFresh && asterStreamOk) {
      const binStable = fh.stableSince !== null && at - fh.stableSince >= WS_STABLE_RECOVERY_MS;
      const astStable = this.mode === 'shadow' || (this.asterStreamStableSince !== null && at - this.asterStreamStableSince >= WS_STABLE_RECOVERY_MS);
      if (binStable && astStable) {
        this.wsOutageGuarded = false;
      }
    }

    // 4. Adaptive budget-safe REST reconciliation fallback (15s healthy / 5s degraded or active live positions, P1-1)
    const hasLivePos = this.store.listActivePositions('live').length > 0;
    const reconcileCadence = this.wsOutageGuarded || hasLivePos ? RECONCILE_DEGRADED_MS : RECONCILE_HEALTHY_MS;
    if (at - this.lastReconcileAt >= reconcileCadence && !this.reconcileInFlight) {
      void this.reconcileLiveFallback(signal).catch(err => {
        if (!this.dbClosed) this.log(`兜底对账异常：${sanitizeErrorText(err)}`);
      });
    }

    // 5. Evaluate unwinding of hedged positions on fast 1s cadence
    if (this.status !== 'halted') {
      await this.unwinder.tick(this.config, signal);
    }

    // 6. Non-blocking batch basis/shadow depth fallback (15s normally; 5s in shadow only when Aster public WS is disconnected)
    const asterFeedConnected = this.asterFeed.health().connected;
    if (this.status === 'shadow' && this.mode === 'shadow' && this.lastAsterFeedConnected && !asterFeedConnected) {
      this.recorder.markOutage('aster', 'Aster 公开行情流断开', at);
    }
    this.lastAsterFeedConnected = asterFeedConnected;
    const basisCadence = !asterFeedConnected
      ? (this.mode === 'shadow' ? 5_000 : 10_000)
      : BASIS_POLL_MS;
    if ((this.status === 'running' || this.status === 'shadow') && at - this.lastBasisPollAt >= basisCadence && !this.basisPollInFlight) {
      this.basisPollInFlight = true;
      this.lastBasisPollAt = at;
      void this.quoter.pollShadowAndBasis(this.universe.active, this.mode, signal, this.config, this.universe.scannedAt)
        .catch(error => { this.log(`基差与影子盘口轮询异常：${sanitizeErrorText(error)}`); })
        .finally(() => { this.basisPollInFlight = false; });
    }

    // 7. Quote management when running / shadow (with real-time local L205 check & leverage gate, P0-6 / P2-3)
    if (this.status === 'running' || this.status === 'shadow') {
      const activePositions = this.store.listActivePositions(this.mode);
      if (this.mode === 'shadow') {
        this.shadowPositionSymbols.clear();
        for (const p of activePositions) this.shadowPositionSymbols.add(p.symbol);
      }
      const openNotional = activePositions.reduce((s, p) => s + Number(p.asterQty) * Number(p.asterAvgPrice), 0);
      const activePosSymbols = new Set(activePositions.map(p => p.symbol));
      const overNotional = openNotional >= this.config.maxTotalNotionalUsd;
      const overSymbols = activePosSymbols.size >= this.config.maxActiveSymbols;
      const canOpenNew = !this.wsOutageGuarded && !overNotional && !overSymbols && !warmingUp && !asterWarmingUp;

      let localL205: Set<string>;
      try {
        localL205 = this.readLocalL205();
        if (this.l205LocalFailing) {
          this.l205LocalFailing = false;
          this.log('同账户 L205 占用读取已恢复，继续挂单');
        }
      } catch (error) {
        // Fail closed on a failed or stale local L205 reading (P0-6 / D4; 22.2 item 5)
        if (!this.l205LocalFailing) {
          this.l205LocalFailing = true;
          this.log(`同账户 L205 占用读取失败，撤回全部接针挂单并暂停挂新单：${sanitizeErrorText(error)}`);
        }
        await this.quoter.cancelAll(this.mode, signal);
        return;
      }

      const blocked = new Set<string>([...this.universe.l205BlockedSymbols, ...localL205, ...activePosSymbols]);
      if (this.l205Claims && this.mode === 'live') {
        // Live quotes only on symbols the arbiter granted; the rest are claimed again, at most every 5 s (22.2).
        const missing = this.universe.active.filter(u => !this.grantedClaims.has(claimKey(u.symbol))).map(u => u.symbol);
        for (const symbol of missing) blocked.add(symbol);
        if (missing.length > 0 && this.status === 'running' && this.claimInFlight === 0 && at - this.lastClaimTopUpAt >= CLAIM_TOP_UP_MS) {
          this.lastClaimTopUpAt = at;
          void this.requestClaims(missing, 'scan', signal).then(denied => this.applyClaimDenials(denied));
        }
      }
      // In live mode, also block any symbol whose target/degraded leverage is not yet confirmed on Aster (P2-3)
      if (this.mode === 'live' && canOpenNew) {
        const lev = this.config.leverage;
        const missingLev = this.universe.active.filter(u => {
          if (blocked.has(u.symbol)) return false;
          const info = this.effectiveLeverageBySymbol.get(u.symbol);
          return !info || info.targetLeverage !== lev;
        });
        if (missingLev.length > 0) {
          const retryable = missingLev.filter(u => {
            const key = `${u.symbol}:${lev}`;
            return !this.leverageInFlight.has(u.symbol) && (this.leverageBackoffUntil.get(key) ?? 0) <= at;
          });
          if (retryable.length > 0) {
            void this.ensureLeverages(retryable.slice(0, 5), signal).catch(err => {
              if (!this.dbClosed) this.log(`设置杠杆异常：${sanitizeErrorText(err)}`);
            });
          }
          for (const m of missingLev) blocked.add(m.symbol);
        }
      }

      const marginBudgetSnapshot = this.mode === 'live'
        ? this.computeMarginBudgetSnapshot(activePositions, at)
        : null;
      const marginBudget: QuoteMarginBudgetInput | null = marginBudgetSnapshot?.input ?? null;

      await this.quoter.reconcileAll({
        universe: this.universe.active,
        universeScannedAt: this.universe.scannedAt,
        config: this.config,
        mode: this.mode,
        canOpenNew,
        blockedSymbols: blocked,
        marginBudget,
        signal,
      });
      if (this.status === 'shadow' && this.mode === 'shadow') {
        this.recorder.flush(this.now());
      }
    }
  }
}
