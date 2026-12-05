// Lifecycle orchestrator for aster-wick: serialized command queue, durable rejection receipts,
// cold-start orphan fill recovery, non-blocking budget-safe schedulers, L205 real-time guards, and idempotent drain.
import { createHash } from 'node:crypto';
import type { AsterAccountBalance, AsterContractSummary, AsterDepth, AsterPremiumIndex, AsterTicker24h, LimitMarketRule, LimitOrderReport, LimitOrderRequest, MarketOrderRequest, OpenOrderSummary } from '../aster/trading.ts';
import type { VenueConnector } from '../connector.ts';
import { ContractError, pageCursor, type AccountBinding, type PageCursor } from '../contracts.ts';
import { isZero, sub } from '../decimal.ts';
import type { RunContext } from '../executor-module.ts';
import type { FetchLike } from '../live/http.ts';
import { BinanceBookFeed, type BinanceFeedHealth, type WebSocketFactory } from './binance-feed.ts';
import { WickHedger } from './hedger.ts';
import { isTerminalOrderStatus, mergeOrderMonotonic, WickQuoter, type QuoteSlotSummary } from './quoter.ts';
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
  type WickMode,
  type WickOrderRecord,
  type WickPositionRecord,
} from './types.ts';
import { WickUnwinder } from './unwinder.ts';

const WS_STABLE_RECOVERY_MS = 10_000;
const WS_WARMUP_MS = 5_000;
const RECONCILE_HEALTHY_MS = 15_000;
const RECONCILE_DEGRADED_MS = 5_000;
const BASIS_POLL_MS = 15_000;
const BALANCE_INTERVAL_MS = 30_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const DRAIN_MAX_WAIT_MS = 5_000;

export interface EngineAsterApi {
  allLimitRules(options: { signal: AbortSignal }): Promise<AsterContractSummary[]>;
  limitRule(symbol: string, options: { signal: AbortSignal }): Promise<LimitMarketRule>;
  tickers24h(options: { signal: AbortSignal }): Promise<AsterTicker24h[]>;
  premiumIndex(options: { signal: AbortSignal }): Promise<AsterPremiumIndex[]>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  placeMarket(accountId: string, request: MarketOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void }): Promise<{ missing: true } | LimitOrderReport>;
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
  /** Fast synchronous local SQLite L205 check (locks + native_spread_rules) evaluated every quote tick (P0-6). */
  readLocalL205Blocked?: () => Set<string>;
  isAsterStreamHealthy?: () => boolean;
  /** Optional L207 check invoked inside start() before starting a new session. */
  beforeStartCheck?: () => void;
  /** Optional L207 continuous integrity check evaluated before placing new quotes. */
  isCredentialsValid?: () => boolean;
  onAlert?: (category: 'aster-wick-fault' | 'aster-wick-progress', text: string) => void;
  fetchImpl?: FetchLike;
  wsFactory?: WebSocketFactory;
  now?: () => number;
  log?: (line: string) => void;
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
  busyReasons: string[];
  updatedAt: number;
}

const sessionHash = (sessionId: string): string => createHash('sha256').update(sessionId).digest('hex');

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
  private readonly readLocalL205Blocked: () => Set<string>;
  private readonly isAsterStreamHealthy: () => boolean;
  private readonly beforeStartCheck?: () => void;
  private readonly isCredentialsValid?: () => boolean;
  private readonly notifyAlert: (category: 'aster-wick-fault' | 'aster-wick-progress', text: string) => void;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  readonly store: WickStore;
  readonly feed: BinanceBookFeed;
  readonly scanner: UniverseScanner;
  readonly quoter: WickQuoter;
  readonly hedger: WickHedger;
  readonly unwinder: WickUnwinder;

  private status: WickEngineStatus = 'stopped';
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
  private marginGuarded = false;
  private wsOutageGuarded = false;
  private asterStreamStableSince: number | null = null;
  private universe: UniverseSnapshot = { scannedAt: 0, active: [], excluded: [], l205BlockedSymbols: [], error: null };
  private readonly universeBySymbol = new Map<string, UniverseSymbolEntry>();
  /** Tracks `${symbol}:${leverage}` confirmed on Aster (P2-3). */
  private readonly leverageConfirmed = new Set<string>();
  private readonly nakedSince = new Map<string, number>();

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
  private initialized = false;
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

  constructor(deps: WickEngineDeps) {
    this.asterAccountName = deps.asterAccountName;
    this.asterAccountId = deps.asterAccountId;
    this.binanceSource = deps.binanceSource;
    this.binanceBinding = deps.binanceBinding;
    this.aster = deps.aster;
    this.binance = deps.binance;
    this.readLocalL205Blocked = deps.readLocalL205Blocked ?? (() => new Set());
    this.isAsterStreamHealthy = deps.isAsterStreamHealthy ?? (() => true);
    this.beforeStartCheck = deps.beforeStartCheck;
    this.isCredentialsValid = deps.isCredentialsValid;
    this.notifyAlert = deps.onAlert ?? (() => undefined);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (line => process.stderr.write(`[aster-wick] ${line}\n`));

    this.store = openWickStore(deps.dataDir, this.now);
    const loaded = this.store.getConfig();
    this.config = loaded.config;
    this.configRevision = loaded.revision;

    this.feed = new BinanceBookFeed({
      wsFactory: deps.wsFactory,
      now: this.now,
      onTick: (tick, momentum) => {
        if (!this.dbClosed && (this.status === 'running' || this.status === 'shadow')) {
          this.quoter.handleBookTick(tick, momentum, this.config, this.mode, !this.wsOutageGuarded && !this.marginGuarded, this.stopCtrl.signal);
        }
      },
      onOutage: reason => this.handleFeedOutage(reason),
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
      onFillOpened: (symbol, side) => {
        void this.quoter.cancelSymbol(symbol, this.mode, this.stopCtrl.signal, side).catch(err => {
          if (!this.dbClosed) this.log(`成交后撤同侧挂单异常：${sanitizeErrorText(err)}`);
        });
      },
      onHaltRequired: (reason, positionId) => this.enterHalted(`${reason} (仓位 ${positionId.slice(0, 8)})`),
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'aster-wick-fault' : 'aster-wick-progress', text),
      now: this.now,
    });

    this.quoter = new WickQuoter({
      asterAccountId: this.asterAccountId,
      aster: deps.aster,
      feed: this.feed,
      store: this.store,
      onFill: fill => {
        void this.hedger.handleAsterFill(fill, this.config, this.stopCtrl.signal).catch(err => {
          if (!this.dbClosed) this.log(`对冲处理未捕获异常：${sanitizeErrorText(err)}`);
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
      store: this.store,
      getUniverseEntry: symbol => this.universeBySymbol.get(symbol),
      onPositionClosed: pos => this.handlePositionClosed(pos),
      onHaltRequired: (reason, positionId) => this.enterHalted(`${reason} (仓位 ${positionId.slice(0, 8)})`),
      onAlert: (cat, text) => this.notifyAlert(cat === 'fault' ? 'aster-wick-fault' : 'aster-wick-progress', text),
      now: this.now,
    });
  }

  /**
   * Cold-start recovery (P0-1 / P0-4):
   * 1. Recover persisted `inflight`/`unknown` Binance hedges
   * 2. Reconcile ALL live exchange `wk-*` open orders (capture any partial/full fills during downtime BEFORE canceling)
   * 3. Reconcile ALL DB `closed_at IS NULL` live orders missing from `openOrders` via `queryOrder` (never blindly mark canceled!)
   * 4. Never auto-enter `running`
   */
  async initialize(signal: AbortSignal): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    // P0-4: Real Aster user-stream events are ALWAYS hardcoded to mode='live' (never this.mode!)
    this.unsubAsterOrders = this.aster.subscribePrefixedOrders(WICK_ORDER_PREFIX, (accountId, report) => {
      if (this.dbClosed || accountId.toLowerCase() !== this.asterAccountId.toLowerCase()) return;
      if (report.clientOrderId.startsWith(`${WICK_ORDER_PREFIX}u`)) {
        void this.unwinder.handleAsterUnwindUpdate(report, this.config, this.stopCtrl.signal, true).catch(err => {
          if (!this.dbClosed) this.log(`平仓推单处理未捕获异常：${sanitizeErrorText(err)}`);
        });
      } else {
        this.quoter.handleOrderUpdate(report, 'live', this.now());
      }
    });

    // 1. Verify unsettled Binance hedges
    const recovery = await this.hedger.recoverUnsettledHedges(signal).catch(error => {
      if (signal.aborted || this.stopping) return { checked: 0, resolved: 0, attentionCount: 0, requiresHalt: false };
      this.log(`冷启动对冲核验失败：${sanitizeErrorText(error)}`);
      return { checked: 0, resolved: 0, attentionCount: 1, requiresHalt: true };
    });
    if (signal.aborted || this.stopping) return;

    // 2. Inspect and cancel orphan live `wk-*` open orders, capturing any fills accrued before/during cancel
    let orphanFillsDetected = 0;
    const venueOpenIds = new Set<string>();
    let venueOpenReadOk = false;
    try {
      const openOrders = await this.aster.allOpenOrdersDetailed(this.asterAccountId, { signal });
      venueOpenReadOk = true;
      const orphans = openOrders.filter(o => o.clientOrderId.startsWith(WICK_ORDER_PREFIX));
      for (const orphan of orphans) {
        venueOpenIds.add(orphan.clientOrderId);
        // Cancel orphan and inspect returned report (or query on -2011)
        try {
          const cancelRes = await this.aster.cancelOrder(this.asterAccountId, orphan.symbol, orphan.clientOrderId, {
            signal, beforeSend: () => undefined,
          });
          let finalRep: LimitOrderReport | null = null;
          if ('missing' in cancelRes) {
            finalRep = await this.aster.queryOrder(this.asterAccountId, orphan.symbol, orphan.clientOrderId, { signal }).catch(() => null);
          } else {
            finalRep = cancelRes;
          }
          if (finalRep) {
            if (!isZero(finalRep.filledQuantity)) {
              orphanFillsDetected++;
              await this.ingestColdStartOrderFill(finalRep, signal);
            }
            if (isTerminalOrderStatus(finalRep.status)) {
              this.markOrderClosedSafe(finalRep.clientOrderId, finalRep.status);
            }
          } else if (!isZero(orphan.filledQuantity)) {
            orphanFillsDetected++;
            await this.ingestColdStartOrderFill({
              clientOrderId: orphan.clientOrderId,
              orderId: orphan.orderId,
              symbol: orphan.symbol,
              side: orphan.side,
              positionSide: orphan.positionSide,
              price: orphan.price,
              quantity: orphan.quantity,
              filledQuantity: orphan.filledQuantity,
              averagePrice: orphan.price,
              status: 'partially-filled',
              updateTime: this.now(),
            }, signal);
          }
        } catch (err) {
          this.log(`冷启动撤回遗留挂单 ${orphan.clientOrderId} 失败：${sanitizeErrorText(err)}`);
        }
      }
      if (orphans.length > 0) this.log(`冷启动核查并清理遗留 wk-* 挂单 ${orphans.length} 笔`);
    } catch (error) {
      if (signal.aborted || this.stopping) return;
      this.log(`冷启动读取遗留挂单失败：${sanitizeErrorText(error)}`);
    }
    if (signal.aborted || this.stopping) return;

    // 3. Reconcile DB open live orders that were NOT in venue openOrders (they may have filled while process was down!)
    const dbActive = this.store.listActiveOrders();
    let unresolvedLiveOrders = 0;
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
      try {
        const queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal });
        if (queried) {
          if (!isZero(queried.filledQuantity)) {
            orphanFillsDetected++;
            await this.ingestColdStartOrderFill(queried, signal);
          }
          if (isTerminalOrderStatus(queried.status)) {
            this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(ord.clientOrderId), {
              ...ord,
              exchangeOrderId: queried.orderId || ord.exchangeOrderId,
              filledQty: queried.filledQuantity,
              avgPrice: queried.averagePrice ?? ord.avgPrice,
              status: queried.status,
              updatedAt: this.now(),
              closedAt: this.now(),
            }));
          }
        } else {
          // Explicit -2013: order never existed or already purged without fill
          this.markOrderClosedSafe(ord.clientOrderId, 'canceled');
        }
      } catch {
        unresolvedLiveOrders++;
      }
    }

    if (signal.aborted || this.stopping) return;
    const attnCount = Math.max(recovery.attentionCount, this.store.listAttentionPositions().length);
    if (recovery.requiresHalt || attnCount > 0 || unresolvedLiveOrders > 0) {
      this.status = 'halted';
      this.haltReason = attnCount > 0
        ? `冷启动恢复检测到 ${attnCount} 笔待人工核对仓位`
        : `冷启动存在 ${unresolvedLiveOrders} 笔实盘遗留挂单无法确认终态，请核实后解除`;
      this.notifyAlert('aster-wick-fault', `【Aster 接针冷启动停机】${this.haltReason}，已保持 halted 等待人工核实`);
    } else if (this.store.listActivePositions('live').length > 0 || orphanFillsDetected > 0) {
      this.status = 'paused';
      this.mode = 'live';
      this.pauseReason = orphanFillsDetected > 0
        ? `冷启动补记停机窗口成交 ${orphanFillsDetected} 笔，已暂停开新单，请核实持仓`
        : '冷启动检测到在途实盘持仓，已暂停开新单，请确认是否继续运行或平仓';
      this.feed.setSymbols(this.store.listActivePositions('live').map(p => p.symbol));
      this.feed.start();
    } else {
      this.status = 'stopped';
    }
  }

  private async ingestColdStartOrderFill(report: LimitOrderReport, signal: AbortSignal): Promise<void> {
    const at = this.now();
    if (report.clientOrderId.startsWith(`${WICK_ORDER_PREFIX}u`)) {
      await this.unwinder.handleAsterUnwindUpdate(report, this.config, signal, true);
    } else {
      await this.hedger.handleAsterFill({
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice ?? report.price ?? '0',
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

  /** Background loop managed by ExecutorModule. */
  async runLoop(ctx: RunContext): Promise<void> {
    await this.initialize(this.stopCtrl.signal);
    while (!ctx.stopped() && !this.stopping) {
      const started = this.now();
      try {
        await this.stepOnce(this.stopCtrl.signal);
      } catch (error) {
        if (!this.stopping) this.log(`运行节拍异常：${sanitizeErrorText(error)}`);
      }
      const elapsed = this.now() - started;
      const waitMs = Math.max(150, 1_000 - elapsed);
      await ctx.pause(waitMs);
    }
    await this.drain();
  }

  beginStop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.lifecycleGeneration++;
    this.status = 'draining';
  }

  /** Idempotent single-flight drain (P1-4): concurrent callers await the same promise before DB closes. */
  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      this.stopping = true;
      this.lifecycleGeneration++;
      this.status = 'draining';
      const drainCtrl = new AbortController();
      const timer = setTimeout(() => drainCtrl.abort(), DRAIN_MAX_WAIT_MS);
      timer.unref?.();
      try {
        await Promise.allSettled([
          this.quoter.cancelAll(this.mode, drainCtrl.signal),
          this.unwinder.cancelAllMakerUnwinds(drainCtrl.signal),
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
    return { ok: true };
  }

  /**
   * Active live symbols guarded against same-account native-spread / manual collisions (L205 / P0-6).
   * Includes active live universe during `running` so Phase A->B cancel gaps never create a collision hole.
   */
  busySymbols(): Set<string> {
    const set = new Set<string>();
    if (this.mode === 'live') {
      for (const q of this.quoter.listSlotSummaries()) set.add(q.symbol);
      if (this.status === 'running') {
        for (const u of this.universe.active) set.add(u.symbol);
      }
    }
    if (!this.dbClosed) {
      for (const pos of this.store.listActivePositions('live')) set.add(pos.symbol);
      for (const pos of this.store.listAttentionPositions()) set.add(pos.symbol);
    }
    return set;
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
        if (!this.dbClosed && error instanceof ContractError && error.status >= 400 && error.status < 500 && error.code !== 'request_reused') {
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
    return this.runIdempotent('config', input.requestId, sessionId, { expectedRevision: input.expectedRevision, config: input.config }, 'aster-wick-config', () => {
      const normalized = normalizeWickConfig(input.config, this.config);
      const saved = this.store.saveConfig(normalized, input.expectedRevision, this.now());
      if (!saved) {
        throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前版本 ${this.configRevision}），请刷新后再保存`);
      }
      this.config = saved.config;
      this.configRevision = saved.revision;
      this.readGeneration++;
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
          const posMode = await this.aster.getPositionMode(this.asterAccountId, { signal: this.stopCtrl.signal });
          this.assertStartStillValid(myGen);
          if (posMode !== 'one-way') {
            throw new ContractError(409, 'position_mode_mismatch', 'Aster 专用账户当前为双向持仓模式，请先在 Aster 切换为单向持仓（One-Way / BOTH）后再启动实盘');
          }
          bal = await this.aster.accountBalance(this.asterAccountId, { signal: this.stopCtrl.signal });
          this.assertStartStillValid(myGen);
          if (!bal.canTrade) {
            throw new ContractError(409, 'account_cannot_trade', 'Aster 专用账户当前不可交易');
          }
          if (this.binanceSource === 'dedicated' && this.binance.preflight) {
            await this.binance.preflight(this.binanceBinding, { signal: this.stopCtrl.signal });
            this.assertStartStillValid(myGen);
          }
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
      await this.refreshUniverse(this.stopCtrl.signal).catch(err => {
        this.log(`启动选币扫描失败：${sanitizeErrorText(err)}`);
      });
      this.assertStartStillValid(myGen);
      // Include open position symbols (even if dropped from active universe) so unwinder keeps live feeds (Round-3 P2-2)
      this.feed.setSymbols([
        ...this.universe.active.map(u => u.symbol),
        ...this.store.listActivePositions().map(p => p.symbol),
      ]);
      this.feed.start();

      this.haltReason = null;
      this.mode = input.mode;
      this.status = input.mode === 'live' ? 'running' : 'shadow';
      this.pauseReason = null;
      this.lossCooldownUntil = null;
      this.wsOutageGuarded = false;
      this.sessionSeq++;
      this.sessionId = `wk-s-${this.sessionSeq}-${this.now()}`;
      this.readGeneration++;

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
      this.lossCooldownUntil = null;
      if (this.status === 'stopped' || this.status === 'paused') return { referenceId: this.sessionId, value: this.stateView() };
      const myGen = ++this.lifecycleGeneration;
      this.status = 'pausing';
      this.readGeneration++;
      await this.quoter.cancelAll(this.mode, this.stopCtrl.signal);
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      // Re-check halted/generation after await so concurrent enterHalted() is NEVER overwritten (Round-3 P1-2)
      this.assertNotInterrupted(myGen, '暂停');
      this.status = 'paused';
      this.pauseReason = '页面人工暂停开新单（在途持仓继续监控平仓）';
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
      await this.quoter.cancelAll(this.mode, this.stopCtrl.signal);
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      // Re-check halted/generation after await so concurrent enterHalted() is NEVER overwritten (Round-3 P1-2)
      this.assertNotInterrupted(myGen, '停止');
      const activeLive = this.store.listActivePositions('live');
      if (activeLive.length > 0) {
        this.status = 'paused';
        this.pauseReason = `已撤清全部接针挂单，但仍有 ${activeLive.length} 笔未平实盘持仓，请先强平或待其平仓完成后再完全停止`;
        return { referenceId: this.sessionId, value: this.stateView() };
      }
      // Keep running in paused mode if any live order failed cancel or remains non-terminal so stepOnce keeps sweeping/reconciling (Round-3 P0-1)
      const remainingLiveOrders = this.store.listActiveOrders('live').length;
      if (this.quoter.activeOrderCount() > 0 || remainingLiveOrders > 0) {
        this.status = 'paused';
        this.pauseReason = `仍有 ${Math.max(this.quoter.activeOrderCount(), remainingLiveOrders)} 笔实盘挂单未确认撤清，已保持暂停继续补撤与对账`;
        return { referenceId: this.sessionId, value: this.stateView() };
      }
      await this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal);
      if (this.stopping) return { referenceId: this.sessionId, value: this.stateView() };
      this.assertNotInterrupted(myGen, '停止');
      this.feed.stop();
      this.status = 'stopped';
      this.pauseReason = null;
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  emergencyCancel(input: { requestId: string; expectedSessionId: string; reason?: string }, sessionId: string): Promise<WickStateView> {
    return this.runIdempotent('emergency-cancel', input.requestId, sessionId, input, 'aster-wick-emergency', async () => {
      this.assertSessionMatch(input.expectedSessionId);
      this.lossCooldownUntil = null;
      this.lifecycleGeneration++;
      this.readGeneration++;
      this.status = 'draining';
      await Promise.allSettled([
        this.quoter.cancelAll(this.mode, this.stopCtrl.signal),
        this.unwinder.cancelAllMakerUnwinds(this.stopCtrl.signal),
      ]);
      // Always sweep live exchange `wk-*` open orders (not gated by UI `this.mode`, P0-4)
      try {
        const all = await this.aster.allOpenOrdersDetailed(this.asterAccountId, { signal: this.stopCtrl.signal });
        for (const o of all) {
          if (!o.clientOrderId.startsWith(WICK_ORDER_PREFIX)) continue;
          await this.aster.cancelOrder(this.asterAccountId, o.symbol, o.clientOrderId, {
            signal: this.stopCtrl.signal,
            beforeSend: () => undefined,
          }).catch(() => undefined);
        }
      } catch { /* best effort */ }
      this.status = 'halted';
      const safeReason = sanitizeErrorText(input.reason, 120) || '页面触发一键急停全撤';
      this.haltReason = safeReason;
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
        const updated = await this.unwinder.forceUnwind(input.positionId, this.config, this.stopCtrl.signal);
        return { referenceId: updated.id, value: updated };
      } catch (error) {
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
      marginGuarded: this.marginGuarded,
      wsOutageGuarded: this.wsOutageGuarded,
      asterStreamHealthy: this.isAsterStreamHealthy(),
      feedHealth: this.feed.health(),
      balances: this.balances,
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
      busyReasons: this.busy(),
      updatedAt: at,
    };
  }

  universeView(): UniverseSnapshot & { activeQuotes: QuoteSlotSummary[]; at: number } {
    const ema = this.quoter.getEmaBasisMap();
    const active = this.universe.active.map(u => ({
      ...u,
      emaBasisBps: ema.get(u.symbol) ?? u.emaBasisBps,
      momentumCoolingUntil: this.quoter.getMomentumCoolUntil(u.symbol),
    }));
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

  // ---- Internal loop steps (non-blocking slow jobs to preserve budget & 1s risk cadence, P1-1) --------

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
    this.status = 'halted';
    this.haltReason = safe;
    this.readGeneration++;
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
      void this.quoter.cancelAll('live', this.stopCtrl.signal).catch(err => {
        if (!this.dbClosed) this.log(`连亏暂停全撤异常：${sanitizeErrorText(err)}`);
      });
      this.notifyAlert('aster-wick-fault', `【Aster 接针连亏暂停】${this.pauseReason}，请检查基差或行情波动`);
    }
  }

  private applyAsterBalance(bal: AsterAccountBalance): void {
    const avail = Number(bal.availableBalance);
    const margin = Number(bal.totalMarginBalance);
    const ratio = Number.isFinite(avail) && Number.isFinite(margin) && margin > 0 ? avail / margin : null;
    this.balances = {
      ...this.balances,
      asterAvailableUsd: bal.availableBalance,
      asterMarginUsd: bal.totalMarginBalance,
      asterFreeRatio: ratio === null ? null : Number(ratio.toFixed(4)),
      updatedAt: bal.receivedAt,
    };
    this.marginGuarded = ratio !== null && ratio < this.config.minAsterFreeMarginRatio;
  }

  private async refreshUniverse(signal: AbortSignal): Promise<void> {
    if (this.scanInFlight) return;
    this.scanInFlight = true;
    const genBefore = this.readGeneration;
    try {
      const snap = await this.scanner.scan(this.config, this.quoter.getEmaBasisMap(), signal);
      if (genBefore !== this.readGeneration || this.dbClosed) return; // L089
      this.universe = snap;
      this.lastScanAt = snap.scannedAt;
      this.universeBySymbol.clear();
      for (const u of snap.active) this.universeBySymbol.set(u.symbol, u);
      if (this.status === 'running' || this.status === 'shadow') {
        const openPosSyms = this.store.listActivePositions().map(p => p.symbol);
        this.feed.setSymbols([...snap.active.map(u => u.symbol), ...openPosSyms]);
      }
      if (this.mode === 'live' && this.status === 'running') {
        await this.ensureLeverages(snap.active, signal);
      }
    } finally {
      this.scanInFlight = false;
    }
  }

  /** Ensure target leverage is confirmed on Aster before quoting each live symbol (P2-3). */
  private async ensureLeverages(entries: readonly UniverseSymbolEntry[], signal: AbortSignal): Promise<void> {
    const targetLev = this.config.leverage;
    for (const u of entries) {
      const key = `${u.symbol}:${targetLev}`;
      if (this.leverageConfirmed.has(key) || signal.aborted) continue;
      await this.aster.setLeverage(this.asterAccountId, u.symbol, targetLev, { signal }).then(() => {
        this.leverageConfirmed.add(key);
      }).catch(() => undefined);
    }
  }

  private async refreshBalances(signal: AbortSignal): Promise<void> {
    if (this.balanceInFlight) return;
    this.balanceInFlight = true;
    this.lastBalanceAt = this.now();
    try {
      const astBal = await this.aster.accountBalance(this.asterAccountId, { signal }).catch(() => null);
      if (astBal) this.applyAsterBalance(astBal);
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
      const dbOpen = this.store.listActiveOrders('live').filter(o => o.role === 'catch');
      if (dbOpen.length === 0) return;
      const venueOpen = await this.aster.allOpenOrdersDetailed(this.asterAccountId, { signal });
      const venueMap = new Map(venueOpen.map(o => [o.clientOrderId, o]));

      // Reconcile any stuck canceling/unknown slots first (P1-3)
      await this.quoter.reconcileStuckSlots(venueMap, signal);

      for (const local of dbOpen) {
        if (signal.aborted || this.dbClosed) return;
        const v = venueMap.get(local.clientOrderId);
        if (v) {
          if (v.filledQuantity !== local.filledQty) {
            const rep = await this.aster.queryOrder(this.asterAccountId, local.symbol, local.clientOrderId, { signal }).catch(() => null);
            if (rep) this.quoter.handleOrderUpdate(rep, 'live', this.now());
          }
        } else {
          // Disappeared from openOrders -> query final state to catch missed fills (always mode='live', P0-4)
          const rep = await this.aster.queryOrder(this.asterAccountId, local.symbol, local.clientOrderId, { signal }).catch(() => null);
          if (rep) this.quoter.handleOrderUpdate(rep, 'live', this.now());
        }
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

    if (this.status === 'paused' && this.lossCooldownUntil !== null && at >= this.lossCooldownUntil) {
      this.lossCooldownUntil = null;
      this.pauseReason = null;
      this.status = this.mode === 'live' ? 'running' : 'shadow';
    }

    // Sweep any lingering catch orders if paused/halted (belt-and-suspenders for Round-2 P0-1)
    if ((this.status === 'paused' || this.status === 'halted') && this.quoter.activeOrderCount() > 0) {
      await this.quoter.cancelAll(this.mode, signal).catch(err => {
        if (!this.dbClosed) this.log(`停机残留挂单清理异常：${sanitizeErrorText(err)}`);
      });
    }

    // 2. Non-blocking periodic universe scan (5m, P1-1)
    if (at - this.lastScanAt >= this.config.scanIntervalSec * 1_000 && !this.scanInFlight) {
      void this.refreshUniverse(signal).catch(err => {
        this.universe = { ...this.universe, error: sanitizeErrorText(err) };
      });
    }

    // 3. WS freshness & Aster user stream health with warmup & independent 10s stability (P2-2)
    const fh = this.feed.health();
    const warmingUp = fh.startedAt !== null && at - fh.startedAt < WS_WARMUP_MS && fh.lastMessageAt === null;
    const feedFresh = this.feed.isFresh(this.config.bookFreshnessMs);
    const asterStreamOk = this.mode === 'shadow' || this.isAsterStreamHealthy();
    if (asterStreamOk) {
      if (this.asterStreamStableSince === null) this.asterStreamStableSince = at;
    } else {
      this.asterStreamStableSince = null;
    }

    if (!warmingUp && (!feedFresh || !asterStreamOk)) {
      if (!this.wsOutageGuarded && (this.status === 'running' || this.status === 'shadow')) {
        this.wsOutageGuarded = true;
        await this.quoter.cancelAll(this.mode, signal);
        if (this.mode === 'live') {
          this.notifyAlert('aster-wick-fault', `【Aster 接针流中断保护】${!feedFresh ? 'Binance 行情流超期' : 'Aster 用户流断开'}，已撤回全部接针挂单`);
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

    // 6. Non-blocking batch basis/shadow depth poll (5 symbols every 15s = ~40 weight/min, P1-1)
    const basisCadence = this.mode === 'shadow' ? 5_000 : BASIS_POLL_MS;
    if ((this.status === 'running' || this.status === 'shadow') && at - this.lastBasisPollAt >= basisCadence && !this.basisPollInFlight) {
      this.basisPollInFlight = true;
      this.lastBasisPollAt = at;
      void this.quoter.pollShadowAndBasis(this.universe.active, this.mode, signal)
        .catch(error => { this.log(`基差与影子盘口轮询异常：${sanitizeErrorText(error)}`); })
        .finally(() => { this.basisPollInFlight = false; });
    }

    // 7. Quote management when running / shadow (with real-time local L205 check & leverage gate, P0-6 / P2-3)
    if (this.status === 'running' || this.status === 'shadow') {
      const activePositions = this.store.listActivePositions(this.mode);
      const openNotional = activePositions.reduce((s, p) => s + Number(p.asterQty) * Number(p.asterAvgPrice), 0);
      const activePosSymbols = new Set(activePositions.map(p => p.symbol));
      const overNotional = openNotional >= this.config.maxTotalNotionalUsd;
      const overSymbols = activePosSymbols.size >= this.config.maxActiveSymbols;
      const canOpenNew = !this.wsOutageGuarded && !this.marginGuarded && !overNotional && !overSymbols && !warmingUp;

      let localL205: Set<string>;
      try {
        localL205 = this.readLocalL205Blocked();
      } catch {
        // Fail closed on local L205 DB read error (P0-6 / D4)
        await this.quoter.cancelAll(this.mode, signal);
        return;
      }

      const blocked = new Set<string>([...this.universe.l205BlockedSymbols, ...localL205, ...activePosSymbols]);
      // In live mode, also block any symbol whose target leverage is not yet confirmed on Aster (P2-3)
      if (this.mode === 'live' && canOpenNew) {
        const lev = this.config.leverage;
        const missingLev = this.universe.active.filter(u => !blocked.has(u.symbol) && !this.leverageConfirmed.has(`${u.symbol}:${lev}`));
        if (missingLev.length > 0) {
          void this.ensureLeverages(missingLev.slice(0, 5), signal).catch(err => {
            if (!this.dbClosed) this.log(`设置杠杆异常：${sanitizeErrorText(err)}`);
          });
          for (const m of missingLev) blocked.add(m.symbol);
        }
      }

      await this.quoter.reconcileAll({
        universe: this.universe.active,
        config: this.config,
        mode: this.mode,
        canOpenNew,
        blockedSymbols: blocked,
        signal,
      });
    }
  }
}
