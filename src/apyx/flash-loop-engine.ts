// Apyx apyUSD 单块原子循环贷执行引擎编排门面（R3，Wave 4 结构拆分，零交易语义变更）。
// 具体实现按职责拆分在 src/apyx/flash-loop/{types,receipt-events,hedger,context,wallet-rpc,pricing-gates,open-loop,exit-keeper,reconcile-tx,settlement,lifecycle,views-resume}.ts。
import { reviewedPendingDelta, reviewFrozenStrc, type StrcReviewInput } from './strc-review.ts';
import type { VenueConnector } from '../connector.ts';
import type { AccountBinding, PageCursor } from '../contracts.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import type { ApyxDailyRealized } from './daily-realized.ts';
import { idleAutoResumeView } from './exec-types.ts';
import type { SubmitFlashLoopTxResult } from './flash-loop-builder.ts';
import { estimateAccruedMorphoDebt } from './flash-loop-math.ts';
import type { FlashLoopReceipt as RpcTxReceipt, LoopSettlement } from './flash-loop-receipt.ts';
import type { DirectQuoteProvider } from './flash-loop-router.ts';
import { ApyxFlashLoopStore } from './flash-loop-store.ts';
import type { FlashLoopCommandRecord, FlashLoopConfigState, FlashLoopPositionRecord, FlashLoopTxFinalityState, FlashLoopTxRecord } from './flash-loop-store.ts';
import type { ApyxAutoResumeView, FlashLoopMode, FlashLoopRouterPreference, FlashLoopRuntimeIntent, FlashLoopStatus, FlashLoopWalletFingerprint } from './flash-loop-types.ts';
import type { FailoverFlashLoopRpc, FlashLoopOnchainStatus, FlashLoopOwnerCalldataReply, FlashLoopWalletFile } from './flash-loop-wallet.ts';
import type { BlockHeadInfo, BlockHeadWatcher, BlockHeadWatcherStatus, CurveSwapLogEvent, WebSocketConstructor } from './flash-loop-watcher.ts';
import type { FlashLoopEngineHost } from './flash-loop/context.ts';
import { clearBundleNullCounter as fn_clearBundleNullCounter, deloopTxTargetsPosition as fn_deloopTxTargetsPosition, evaluateActivePositionExits as fn_evaluateActivePositionExits, executeDeLoopInternal as fn_executeDeLoopInternal, executeEmergencyDeLeverage as fn_executeEmergencyDeLeverage, executeOperatorRepayInternal as fn_executeOperatorRepayInternal, parseBundleNullState as fn_parseBundleNullState, recordSubmitOutcome as fn_recordSubmitOutcome, revertUnwindingTargets as fn_revertUnwindingTargets, runHealthFactorKeeper as fn_runHealthFactorKeeper } from './flash-loop/exit-keeper.ts';
import { FlashLoopStrcHedger } from './flash-loop/hedger.ts';
import { busy as fn_busy, busySymbols as fn_busySymbols, cancelAutoResume as fn_cancelAutoResume, close as fn_close, command as fn_command, dismissPosition as fn_dismissPosition, drain as fn_drain, enqueueLifecycle as fn_enqueueLifecycle, enqueueTxWork as fn_enqueueTxWork, isHighFreqNeeded as fn_isHighFreqNeeded, liveTestOpen as fn_liveTestOpen, loop as fn_loop, maintenanceTick as fn_maintenanceTick, manualDeLoop as fn_manualDeLoop, manualTrigger as fn_manualTrigger, pause as fn_pause, preemptInFlightLiveTestOpens as fn_preemptInFlightLiveTestOpens, resetConsecutiveReverts as fn_resetConsecutiveReverts, resetSupplyBaseline as fn_resetSupplyBaseline, resetVaultRatePeak as fn_resetVaultRatePeak, saveConfig as fn_saveConfig, scheduleHalt as fn_scheduleHalt, setLastKnownCappedCr as fn_setLastKnownCappedCr, shutdown as fn_shutdown, start as fn_start, stop as fn_stop, tick as fn_tick, triggerHalt as fn_triggerHalt, vaultEmergencyPause as fn_vaultEmergencyPause } from './flash-loop/lifecycle.ts';
import { evaluateBlock as fn_evaluateBlock, executeOpenLoop as fn_executeOpenLoop, onBlockHead as fn_onBlockHead, onCurveSwapLog as fn_onCurveSwapLog, onMevShareHint as fn_onMevShareHint } from './flash-loop/open-loop.ts';
import { canOpenNewLoop as fn_canOpenNewLoop, checkFundamentalAnomalies as fn_checkFundamentalAnomalies, checkOpenSafetyGates as fn_checkOpenSafetyGates, computeStrcDrop5mPct as fn_computeStrcDrop5mPct, debtForOpening as fn_debtForOpening, deriveMarketContext as fn_deriveMarketContext, liveTestPreview as fn_liveTestPreview, openingDebtReserve as fn_openingDebtReserve, openingStrcAtSign as fn_openingStrcAtSign, quotePreview as fn_quotePreview, sampleStrcPrice as fn_sampleStrcPrice, sumObserveCol18 as fn_sumObserveCol18 } from './flash-loop/pricing-gates.ts';
import type { SaleAllocation } from './flash-loop/receipt-events.ts';
import { convergeSiblingNonceInflight as fn_convergeSiblingNonceInflight, fetchCanonicalConfirmedReceipt as fn_fetchCanonicalConfirmedReceipt, handleReorgedTx as fn_handleReorgedTx, hasReorgLedgerHold as fn_hasReorgLedgerHold, reconcilePendingTxs as fn_reconcilePendingTxs, reconcileTipConfirmedFinality as fn_reconcileTipConfirmedFinality, retainReorgConflict as fn_retainReorgConflict, runReconcilePendingTxs as fn_runReconcilePendingTxs } from './flash-loop/reconcile-tx.ts';
import { applyArchivedDebtRepay as fn_applyArchivedDebtRepay, archivedRepayPositions as fn_archivedRepayPositions, computeHedgePnlUsdc as fn_computeHedgePnlUsdc, deferLoopEvidence as fn_deferLoopEvidence, finishSaleUnwind as fn_finishSaleUnwind, handleConfirmedTx as fn_handleConfirmedTx, hasCompleteHedgeFills as fn_hasCompleteHedgeFills, positionBelongsToMarket as fn_positionBelongsToMarket, provedSale as fn_provedSale, provedSaleCash as fn_provedSaleCash, reconcileOnchainPositionConservation as fn_reconcileOnchainPositionConservation, recordedTxMarket as fn_recordedTxMarket, recoverOnBoot as fn_recoverOnBoot, rememberSaleUnwinds as fn_rememberSaleUnwinds, repaymentAllocationIssue as fn_repaymentAllocationIssue, resumePositionUnwind as fn_resumePositionUnwind, retryPendingHedgingPositions as fn_retryPendingHedgingPositions, retrySaleUnwinds as fn_retrySaleUnwinds, settledPnl as fn_settledPnl, settlementFor as fn_settlementFor, tryFinalizePosition as fn_tryFinalizePosition } from './flash-loop/settlement.ts';
import { AUTO_RESUME_BACKOFF_MS, AUTO_RESUME_CRASH_WINDOW_MS, AUTO_RESUME_MAX_ATTEMPTS, AUTO_RESUME_MAX_CRASHES_IN_WINDOW, AUTO_RESUME_MAX_DOWNTIME_MS, AUTO_RESUME_MAX_WAIT_MS, BUNDLE_NULL_MIN_INTERVAL_MS, defaultSleep, idleWatcherStatus, openingBasis } from './flash-loop/types.ts';
import type { ActiveFlashLoopMarketMeta, ApyxFlashLoopEngineDeps, FlashLoopHaltKind, FlashLoopHistoryView, FlashLoopLiveTestPreview, FlashLoopLoopContext, FlashLoopQuoteSnapshot, FlashLoopStateView, OperatorRepayTxContext, ReorgPositionSnapshot } from './flash-loop/types.ts';
import { blockAutoResume as fn_blockAutoResume, clearLiveAutoResumeIfAny as fn_clearLiveAutoResumeIfAny, clearPendingAutoResumeAndIntent as fn_clearPendingAutoResumeAndIntent, computeLiveBlockers as fn_computeLiveBlockers, dailyRealized as fn_dailyRealized, historyView as fn_historyView, initAutoResumeFromDisk as fn_initAutoResumeFromDisk, overviewState as fn_overviewState, persistRuntimeIntent as fn_persistRuntimeIntent, stateView as fn_stateView, tryAutoResume as fn_tryAutoResume } from './flash-loop/views-resume.ts';
import { activeMarketMeta as fn_activeMarketMeta, checkL205StatusReadOnly as fn_checkL205StatusReadOnly, checkLiveMarketConfigMismatch as fn_checkLiveMarketConfigMismatch, createExecutionRpc as fn_createExecutionRpc, currentWalletFingerprint as fn_currentWalletFingerprint, ensureWalletOnDisk as fn_ensureWalletOnDisk, findForeignLiveState as fn_findForeignLiveState, hedgeActiveForCurrentConfig as fn_hedgeActiveForCurrentConfig, operatorAddress as fn_operatorAddress, ownerCalldata as fn_ownerCalldata, persistAliveHeartbeat as fn_persistAliveHeartbeat, pruneReceiptSearches as fn_pruneReceiptSearches, readFreshLatestBlockNumber as fn_readFreshLatestBlockNumber, readSelfLedger as fn_readSelfLedger, readWalletOnchainSnapshotReadOnly as fn_readWalletOnchainSnapshotReadOnly, recordVerifiedHttpBlock as fn_recordVerifiedHttpBlock, refreshL205Status as fn_refreshL205Status, refreshTrackedUnlocks as fn_refreshTrackedUnlocks, refreshWalletOnchainState as fn_refreshWalletOnchainState, releaseL205Activation as fn_releaseL205Activation, reloadWalletFromDisk as fn_reloadWalletFromDisk, resetBlockHeightState as fn_resetBlockHeightState, resetWallet as fn_resetWallet, resolveEffectiveWsUrl as fn_resolveEffectiveWsUrl, resolveEthPriceUsd as fn_resolveEthPriceUsd, resolvePositionMarketIdLower as fn_resolvePositionMarketIdLower, rotateOperator as fn_rotateOperator, setupWallet as fn_setupWallet, startBlockWatcher as fn_startBlockWatcher, startMevShareStream as fn_startMevShareStream, stopBlockWatcher as fn_stopBlockWatcher, stopMevShareStream as fn_stopMevShareStream, syncHealedWatermark as fn_syncHealedWatermark, trackUnlockReceipt as fn_trackUnlockReceipt, updateWalletRpc as fn_updateWalletRpc, vaultAddress as fn_vaultAddress, walletAddresses as fn_walletAddresses, walletFingerprintMatches as fn_walletFingerprintMatches } from './flash-loop/wallet-rpc.ts';
import type { ApyxL205Coordinator, ApyxL205ParticipantLedger } from './l205-coordinator.ts';
import type { MevShareHintEvent, MevShareStream, MevShareStreamStatus } from './mev-share.ts';
import type { ApyxSnapshotView } from './model.ts';
import { createEthMainnetRpc } from './wallet.ts';
import type { ApyxReceiptSearches } from './wallet.ts';

export { FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS, FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS } from './flash-loop/types.ts';
export type {
  ActiveFlashLoopMarketMeta,
  ApyxFlashLoopEngineDeps,
  FlashLoopEmergencyPauseState,
  FlashLoopHaltKind,
  FlashLoopHistoryView,
  FlashLoopLiveTestCloseLtvCheck,
  FlashLoopLiveTestCloseTopUpCheck,
  FlashLoopLiveTestCloseUnwindCheck,
  FlashLoopLiveTestGuardCheck,
  FlashLoopLiveTestOpenHedgeCheck,
  FlashLoopLiveTestPreview,
  FlashLoopLoopContext,
  FlashLoopQuoteSnapshot,
  FlashLoopRouteCandidateView,
  FlashLoopSizingPlanView,
  FlashLoopStateView,
  SerializedBlockHeadInfo,
  SerializedBlockHeadWatcherStatus,
  SerializedFlashLoopOnchainStatus,
  SerializedFlashLoopPositionState,
  SerializedFlashLoopVaultState,
} from './flash-loop/types.ts';
export { parseReceiptMorphoBorrowEvent, parseReceiptMorphoRepayEvent, parseReceiptMorphoWithdrawCollateralEvent } from './flash-loop/receipt-events.ts';
export { FlashLoopStrcHedger } from './flash-loop/hedger.ts';
export type { BuilderEndpointResult } from './flash-loop-builder.ts';

export class ApyxFlashLoopEngine {
  readonly store: ApyxFlashLoopStore;
  private readonly dataDir: string;
  private readonly getMonitorSnapshot: () => ApyxSnapshotView;
  private readonly binance?: VenueConnector;
  private readonly binanceBinding?: AccountBinding;
  private readonly l205Coordinator?: ApyxL205Coordinator;
  private readonly otherWallets: () => readonly string[];
  private readonly readLocalL205?: () => ReadonlyMap<string, string>;
  private readonly peerBusySymbols?: () => ReadonlySet<string>;
  private readonly customRpcFactory?: (url: string, signal: AbortSignal) => RpcClient;
  private readonly makeRpc: (url: string, signal: AbortSignal) => RpcClient;
  private readonly fetchImpl?: FetchLike;
  private readonly WebSocketImpl?: WebSocketConstructor;
  private readonly directQuote?: DirectQuoteProvider;
  private readonly paraswapBaseUrl?: string;
  private readonly pendleBaseUrl?: string;
  private readonly getEthPriceUsd?: () => number | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onWakeFeed?: () => void;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly autoResumeMaxAttempts: number;
  private readonly autoResumeMaxWaitMs: number;
  private readonly autoResumeBackoffMs: readonly number[];
  private readonly autoResumeMaxDowntimeMs: number;
  private readonly autoResumeMaxCrashesInWindow: number;
  private readonly autoResumeCrashWindowMs: number;
  private readonly bundleNullMinIntervalMs: number;
  private readonly hedger: FlashLoopStrcHedger;
  private l205Unregister: (() => void) | null = null;
  private l205ActivationToken: symbol | null = null;
  private configState: FlashLoopConfigState;
  private mode: FlashLoopMode = 'observe';
  private status: FlashLoopStatus = 'stopped';
  private sessionId: string | null = null;
  private sessionSeq = 0;
  private controlEpoch = 0;
  private walletEpoch = 0;
  private haltReason: string | null = null;
  private haltKind: FlashLoopHaltKind | null = null;
  private lastError: string | null = null;
  private lastBlockNumber: number | null = null;
  private lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } | null = null;
  private lastBlockHead: BlockHeadInfo | null = null;
  private lastConsumedBlockHeadHash: string | null = null;
  private readonly lastFarDeadlineAlertAt = new Map<string, number>();
  private lastTickAt: number | null = null;
  private lastExecAt = 0;
  private lastAliveWriteAt = 0;
  private lastKeeperAlertAt = 0;
  private keeperLocalFailStreak = 0;
  private keeperLocalBackoffUntil = 0;
  private lastSwapTriggerAt = 0;
  private cooldownUntil: number | null = null;
  private simConsecutiveReverts = 0;
  private lastKnownCappedCr: number | null = null;
  private apyVaultRatePeak: number | null = null;
  private apxSupplyBaseline: number | null = null;
  private readonly receiptSearches: ApyxReceiptSearches = new Map();
  private readonly tipOrphanedTxIds = new Set<string>();
  private readonly restoredSaleUnwinds = new Set<string>();
  private readonly tipProbeFailedTxIds = new Set<string>();
  private cachedFailoverRpc: { urlsKey: string; rpc: FailoverFlashLoopRpc } | null = null;
  private emergencyDeLoopInFlight = false;
  private mevShareInFlight = false;
  private readonly mevShareSeenHints = new Map<string, number>();
  private lastMevShareAttemptAt = 0;
  private bootRecovered = false;
  private nextHedgeRecheckAt = 0;
  private bootRecoveryError: string | null = null;
  private bootRecoveryPromise: Promise<void> | null = null;
  private wallet: FlashLoopWalletFile | null = null;
  private walletError: string | null = null;
  private onchainStatus: FlashLoopOnchainStatus | null = null;
  private onchainError: string | null = null;
  private lastWalletPollAt = 0;
  private readonly vaultSeenHeight = new Map<string, { height: number; observedAtMs: number }>();
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private lastUnlockRefreshAt = 0;
  private strcSamples: Array<{ at: number; price: number; venue: string }> = [];
  private latestQuote: FlashLoopQuoteSnapshot | null = null;
  private confirmedBinanceAccountKey: string | null = null;
  private pendingAutoResume: {
    intent: FlashLoopRuntimeIntent;
    createdAt: number;
    attempts: number;
    nextAttemptAt: number;
    lastError: string | null;
    canceled?: boolean;
  } | null = null;
  private autoResumeView: ApyxAutoResumeView = idleAutoResumeView();
  private watcher: BlockHeadWatcher | null = null;
  private watcherStatus: BlockHeadWatcherStatus = idleWatcherStatus(false);
  private mevShareStream: MevShareStream | null = null;
  private mevShareStatus: MevShareStreamStatus | null = null;
  private blockEvalInFlight: Promise<void> | null = null;
  private pendingBlockNumber: number | null = null;
  private tickInFlight: Promise<void> | null = null;
  private rotatingOperator = false;
  private maintenanceInFlight = 0;
  private inFlightLiveTestOpenCount = 0;
  private readonly liveTestOpenAbortCtrls = new Set<AbortController>();
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private txExecQueue: Promise<unknown> = Promise.resolve();
  private reconcileQueue: Promise<void> = Promise.resolve();
  private inFlightCommands = new Map<string, { subject: string; operation: string; payloadHash: string; promise: Promise<unknown> }>();
  private pendingHalts = new Set<Promise<void>>();
  private readonly loopStopCtrl = new AbortController();
  private readonly ioStopCtrl = new AbortController();
  private autoResumeAttemptCtrl: AbortController | null = null;
  private draining = false;
  private drained = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;
  private readonly eng: FlashLoopEngineHost;

  constructor(deps: ApyxFlashLoopEngineDeps) {
    this.dataDir = deps.dataDir;
    this.getMonitorSnapshot = deps.getMonitorSnapshot;
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding;
    this.l205Coordinator = deps.l205Coordinator;
    this.otherWallets = deps.otherWallets ?? (() => []);
    this.readLocalL205 = deps.readLocalL205;
    this.peerBusySymbols = deps.peerBusySymbols;
    this.fetchImpl = deps.fetchImpl;
    this.WebSocketImpl = deps.WebSocketImpl;
    this.directQuote = deps.directQuote;
    this.paraswapBaseUrl = deps.paraswapBaseUrl;
    this.pendleBaseUrl = deps.pendleBaseUrl;
    this.getEthPriceUsd = deps.getEthPriceUsd;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onWakeFeed = deps.onWakeFeed;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-flash-loop] ${line}\n`));
    this.autoResumeMaxAttempts = deps.autoResumeMaxAttempts ?? AUTO_RESUME_MAX_ATTEMPTS;
    this.autoResumeMaxWaitMs = deps.autoResumeMaxWaitMs ?? AUTO_RESUME_MAX_WAIT_MS;
    this.autoResumeBackoffMs = deps.autoResumeBackoffMs && deps.autoResumeBackoffMs.length > 0
      ? deps.autoResumeBackoffMs
      : AUTO_RESUME_BACKOFF_MS;
    this.autoResumeMaxDowntimeMs = deps.autoResumeMaxDowntimeMs ?? AUTO_RESUME_MAX_DOWNTIME_MS;
    this.autoResumeMaxCrashesInWindow = deps.autoResumeMaxCrashesInWindow ?? AUTO_RESUME_MAX_CRASHES_IN_WINDOW;
    this.autoResumeCrashWindowMs = deps.autoResumeCrashWindowMs ?? AUTO_RESUME_CRASH_WINDOW_MS;
    this.bundleNullMinIntervalMs = deps.bundleNullMinIntervalMs ?? BUNDLE_NULL_MIN_INTERVAL_MS;
    this.customRpcFactory = deps.createRpcClient;
    this.makeRpc = deps.createRpcClient ?? ((url, signal) => createEthMainnetRpc(url, { fetchImpl: deps.fetchImpl, signal }));

    this.store = ApyxFlashLoopStore.openInDir(this.dataDir);
    this.configState = this.store.loadConfig(this.now, unknownKeys => {
      this.log(`读取持久化循环贷配置时忽略未知字段（向前/回滚兼容）：${unknownKeys.join(', ')}`);
    });
    this.lastKnownCappedCr = this.store.getLastKnownCappedCr();
    const savedSupplyBaseline = this.store.getMeta('apx_supply_baseline');
    if (savedSupplyBaseline !== null) {
      const parsed = Number(savedSupplyBaseline);
      if (Number.isFinite(parsed) && parsed > 0) this.apxSupplyBaseline = parsed;
    }
    this.haltReason = this.store.getMeta('halt_reason');
    const savedHaltKind = this.store.getMeta('halt_kind');
    const savedHaltMode = this.store.getMeta('halt_mode');
    this.haltKind = this.haltReason !== null
      ? (savedHaltKind === 'ops' ? 'ops' : 'security')
      : null;
    if (this.haltReason !== null) {
      this.status = 'halted';
    }

    this.hedger = new FlashLoopStrcHedger({
      store: this.store,
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      l205Coordinator: this.l205Coordinator,
      readSelfLedger: key => this.readSelfLedger(key),
      now: this.now,
      sleep: this.sleep,
      onAlert: this.onAlert,
      onHaltNeeded: (reason, kind = 'security') => { this.scheduleHalt(reason, kind); },
      log: this.log,
      finalUnwindMaxSpreadBps: deps.finalUnwindMaxSpreadBps,
    });

    this.eng = this.buildHost();

    if (this.l205Coordinator) {
      this.l205Unregister = this.l205Coordinator.registerParticipant({
        engineId: 'flash_loop',
        reviewPending: (key, client, remote, self) => reviewedPendingDelta(this.store, key, client, remote, self),
        accountKey: () => this.hedger.accountKey(),
        readLedger: key => this.readSelfLedger(key),
        rememberHedgeRemoteId: (key, clientOrderId, remoteId) => this.store.rememberHedgeRemoteId(key, clientOrderId, remoteId),
        isExternallyBusy: () => this.busySymbols().has(APYX_HEDGE_SYMBOL),
      });
    }

    this.reloadWalletFromDisk();
    // P1 #4（docs/apyx.md:563）：进程重启后保留持久化熔断状态；若为运维级熔断（haltKind='ops'）且非 observe 隔离态，
    // 依据持久化 halt_mode 或既有实盘持仓恢复 Keeper 只减不开资格，避免重启后静默降级为 observe-only！
    if (this.status === 'halted' && this.haltKind === 'ops') {
      if (savedHaltMode === 'live') {
        this.mode = 'live';
      } else if (savedHaltMode !== 'observe' && this.wallet !== null && this.store.listActivePositions('live').length > 0) {
        this.mode = 'live';
      }
    }
    this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
    this.initAutoResumeFromDisk();
  }

  private buildHost(): FlashLoopEngineHost {
    const self = this;
    return {
      get store() { return self.store; },
      get dataDir() { return self.dataDir; },
      get getMonitorSnapshot() { return self.getMonitorSnapshot; },
      get binance() { return self.binance; },
      get binanceBinding() { return self.binanceBinding; },
      get l205Coordinator() { return self.l205Coordinator; },
      get otherWallets() { return self.otherWallets; },
      get readLocalL205() { return self.readLocalL205; },
      get peerBusySymbols() { return self.peerBusySymbols; },
      get customRpcFactory() { return self.customRpcFactory; },
      get makeRpc() { return self.makeRpc; },
      get fetchImpl() { return self.fetchImpl; },
      get WebSocketImpl() { return self.WebSocketImpl; },
      get directQuote() { return self.directQuote; },
      get paraswapBaseUrl() { return self.paraswapBaseUrl; },
      get pendleBaseUrl() { return self.pendleBaseUrl; },
      get getEthPriceUsd() { return self.getEthPriceUsd; },
      get now() { return self.now; },
      get sleep() { return self.sleep; },
      get onWakeFeed() { return self.onWakeFeed; },
      get onAlert() { return self.onAlert; },
      get log() { return self.log; },
      get autoResumeMaxAttempts() { return self.autoResumeMaxAttempts; },
      get autoResumeMaxWaitMs() { return self.autoResumeMaxWaitMs; },
      get autoResumeBackoffMs() { return self.autoResumeBackoffMs; },
      get autoResumeMaxDowntimeMs() { return self.autoResumeMaxDowntimeMs; },
      get autoResumeMaxCrashesInWindow() { return self.autoResumeMaxCrashesInWindow; },
      get autoResumeCrashWindowMs() { return self.autoResumeCrashWindowMs; },
      get bundleNullMinIntervalMs() { return self.bundleNullMinIntervalMs; },
      get hedger() { return self.hedger; },
      get l205Unregister() { return self.l205Unregister; }, set l205Unregister(v) { self.l205Unregister = v; },
      get l205ActivationToken() { return self.l205ActivationToken; }, set l205ActivationToken(v) { self.l205ActivationToken = v; },
      get configState() { return self.configState; }, set configState(v) { self.configState = v; },
      get mode() { return self.mode; }, set mode(v) { self.mode = v; },
      get status() { return self.status; }, set status(v) { self.status = v; },
      get sessionId() { return self.sessionId; }, set sessionId(v) { self.sessionId = v; },
      get sessionSeq() { return self.sessionSeq; }, set sessionSeq(v) { self.sessionSeq = v; },
      get controlEpoch() { return self.controlEpoch; }, set controlEpoch(v) { self.controlEpoch = v; },
      get walletEpoch() { return self.walletEpoch; }, set walletEpoch(v) { self.walletEpoch = v; },
      get haltReason() { return self.haltReason; }, set haltReason(v) { self.haltReason = v; },
      get haltKind() { return self.haltKind; }, set haltKind(v) { self.haltKind = v; },
      get lastError() { return self.lastError; }, set lastError(v) { self.lastError = v; },
      get lastBlockNumber() { return self.lastBlockNumber; }, set lastBlockNumber(v) { self.lastBlockNumber = v; },
      get lastVerifiedHttpBlock() { return self.lastVerifiedHttpBlock; }, set lastVerifiedHttpBlock(v) { self.lastVerifiedHttpBlock = v; },
      get lastBlockHead() { return self.lastBlockHead; }, set lastBlockHead(v) { self.lastBlockHead = v; },
      get lastConsumedBlockHeadHash() { return self.lastConsumedBlockHeadHash; }, set lastConsumedBlockHeadHash(v) { self.lastConsumedBlockHeadHash = v; },
      get lastFarDeadlineAlertAt() { return self.lastFarDeadlineAlertAt; },
      get lastTickAt() { return self.lastTickAt; }, set lastTickAt(v) { self.lastTickAt = v; },
      get lastExecAt() { return self.lastExecAt; }, set lastExecAt(v) { self.lastExecAt = v; },
      get lastAliveWriteAt() { return self.lastAliveWriteAt; }, set lastAliveWriteAt(v) { self.lastAliveWriteAt = v; },
      get lastKeeperAlertAt() { return self.lastKeeperAlertAt; }, set lastKeeperAlertAt(v) { self.lastKeeperAlertAt = v; },
      get keeperLocalFailStreak() { return self.keeperLocalFailStreak; }, set keeperLocalFailStreak(v) { self.keeperLocalFailStreak = v; },
      get keeperLocalBackoffUntil() { return self.keeperLocalBackoffUntil; }, set keeperLocalBackoffUntil(v) { self.keeperLocalBackoffUntil = v; },
      get lastSwapTriggerAt() { return self.lastSwapTriggerAt; }, set lastSwapTriggerAt(v) { self.lastSwapTriggerAt = v; },
      get cooldownUntil() { return self.cooldownUntil; }, set cooldownUntil(v) { self.cooldownUntil = v; },
      get simConsecutiveReverts() { return self.simConsecutiveReverts; }, set simConsecutiveReverts(v) { self.simConsecutiveReverts = v; },
      get lastKnownCappedCr() { return self.lastKnownCappedCr; }, set lastKnownCappedCr(v) { self.lastKnownCappedCr = v; },
      get apyVaultRatePeak() { return self.apyVaultRatePeak; }, set apyVaultRatePeak(v) { self.apyVaultRatePeak = v; },
      get apxSupplyBaseline() { return self.apxSupplyBaseline; }, set apxSupplyBaseline(v) { self.apxSupplyBaseline = v; },
      get receiptSearches() { return self.receiptSearches; },
      get tipOrphanedTxIds() { return self.tipOrphanedTxIds; },
      get restoredSaleUnwinds() { return self.restoredSaleUnwinds; },
      get tipProbeFailedTxIds() { return self.tipProbeFailedTxIds; },
      get cachedFailoverRpc() { return self.cachedFailoverRpc; }, set cachedFailoverRpc(v) { self.cachedFailoverRpc = v; },
      get emergencyDeLoopInFlight() { return self.emergencyDeLoopInFlight; }, set emergencyDeLoopInFlight(v) { self.emergencyDeLoopInFlight = v; },
      get mevShareInFlight() { return self.mevShareInFlight; }, set mevShareInFlight(v) { self.mevShareInFlight = v; },
      get mevShareSeenHints() { return self.mevShareSeenHints; },
      get lastMevShareAttemptAt() { return self.lastMevShareAttemptAt; }, set lastMevShareAttemptAt(v) { self.lastMevShareAttemptAt = v; },
      get bootRecovered() { return self.bootRecovered; }, set bootRecovered(v) { self.bootRecovered = v; },
      get nextHedgeRecheckAt() { return self.nextHedgeRecheckAt; }, set nextHedgeRecheckAt(v) { self.nextHedgeRecheckAt = v; },
      get bootRecoveryError() { return self.bootRecoveryError; }, set bootRecoveryError(v) { self.bootRecoveryError = v; },
      get bootRecoveryPromise() { return self.bootRecoveryPromise; }, set bootRecoveryPromise(v) { self.bootRecoveryPromise = v; },
      get wallet() { return self.wallet; }, set wallet(v) { self.wallet = v; },
      get walletError() { return self.walletError; }, set walletError(v) { self.walletError = v; },
      get onchainStatus() { return self.onchainStatus; }, set onchainStatus(v) { self.onchainStatus = v; },
      get onchainError() { return self.onchainError; }, set onchainError(v) { self.onchainError = v; },
      get lastWalletPollAt() { return self.lastWalletPollAt; }, set lastWalletPollAt(v) { self.lastWalletPollAt = v; },
      get vaultSeenHeight() { return self.vaultSeenHeight; },
      get l205BlockedReason() { return self.l205BlockedReason; }, set l205BlockedReason(v) { self.l205BlockedReason = v; },
      get lastL205CheckAt() { return self.lastL205CheckAt; }, set lastL205CheckAt(v) { self.lastL205CheckAt = v; },
      get lastUnlockRefreshAt() { return self.lastUnlockRefreshAt; }, set lastUnlockRefreshAt(v) { self.lastUnlockRefreshAt = v; },
      get strcSamples() { return self.strcSamples; }, set strcSamples(v) { self.strcSamples = v; },
      get latestQuote() { return self.latestQuote; }, set latestQuote(v) { self.latestQuote = v; },
      get confirmedBinanceAccountKey() { return self.confirmedBinanceAccountKey; }, set confirmedBinanceAccountKey(v) { self.confirmedBinanceAccountKey = v; },
      get pendingAutoResume() { return self.pendingAutoResume; }, set pendingAutoResume(v) { self.pendingAutoResume = v; },
      get autoResumeView() { return self.autoResumeView; }, set autoResumeView(v) { self.autoResumeView = v; },
      get watcher() { return self.watcher; }, set watcher(v) { self.watcher = v; },
      get watcherStatus() { return self.watcherStatus; }, set watcherStatus(v) { self.watcherStatus = v; },
      get mevShareStream() { return self.mevShareStream; }, set mevShareStream(v) { self.mevShareStream = v; },
      get mevShareStatus() { return self.mevShareStatus; }, set mevShareStatus(v) { self.mevShareStatus = v; },
      get blockEvalInFlight() { return self.blockEvalInFlight; }, set blockEvalInFlight(v) { self.blockEvalInFlight = v; },
      get pendingBlockNumber() { return self.pendingBlockNumber; }, set pendingBlockNumber(v) { self.pendingBlockNumber = v; },
      get tickInFlight() { return self.tickInFlight; }, set tickInFlight(v) { self.tickInFlight = v; },
      get rotatingOperator() { return self.rotatingOperator; }, set rotatingOperator(v) { self.rotatingOperator = v; },
      get maintenanceInFlight() { return self.maintenanceInFlight; }, set maintenanceInFlight(v) { self.maintenanceInFlight = v; },
      get inFlightLiveTestOpenCount() { return self.inFlightLiveTestOpenCount; }, set inFlightLiveTestOpenCount(v) { self.inFlightLiveTestOpenCount = v; },
      get liveTestOpenAbortCtrls() { return self.liveTestOpenAbortCtrls; },
      get lifecycleQueue() { return self.lifecycleQueue; }, set lifecycleQueue(v) { self.lifecycleQueue = v; },
      get txExecQueue() { return self.txExecQueue; }, set txExecQueue(v) { self.txExecQueue = v; },
      get reconcileQueue() { return self.reconcileQueue; }, set reconcileQueue(v) { self.reconcileQueue = v; },
      get inFlightCommands() { return self.inFlightCommands; }, set inFlightCommands(v) { self.inFlightCommands = v; },
      get pendingHalts() { return self.pendingHalts; }, set pendingHalts(v) { self.pendingHalts = v; },
      get loopStopCtrl() { return self.loopStopCtrl; },
      get ioStopCtrl() { return self.ioStopCtrl; },
      get autoResumeAttemptCtrl() { return self.autoResumeAttemptCtrl; }, set autoResumeAttemptCtrl(v) { self.autoResumeAttemptCtrl = v; },
      get draining() { return self.draining; }, set draining(v) { self.draining = v; },
      get drained() { return self.drained; }, set drained(v) { self.drained = v; },
      get drainPromise() { return self.drainPromise; }, set drainPromise(v) { self.drainPromise = v; },
      get closed() { return self.closed; }, set closed(v) { self.closed = v; },
      activeMarketMeta: (forMode?: FlashLoopMode) => self.activeMarketMeta(forMode),
      hedgeActiveForCurrentConfig: (forMode?: FlashLoopMode) => self.hedgeActiveForCurrentConfig(forMode),
      checkLiveMarketConfigMismatch: () => self.checkLiveMarketConfigMismatch(),
      resolvePositionMarketIdLower: (pos: FlashLoopPositionRecord) => self.resolvePositionMarketIdLower(pos),
      releaseL205Activation: () => self.releaseL205Activation(),
      readSelfLedger: (accountKey: string) => self.readSelfLedger(accountKey),
      persistAliveHeartbeat: (force?: boolean) => self.persistAliveHeartbeat(force),
      pruneReceiptSearches: () => self.pruneReceiptSearches(),
      currentWalletFingerprint: () => self.currentWalletFingerprint(),
      walletFingerprintMatches: (expected: FlashLoopWalletFingerprint | null) => self.walletFingerprintMatches(expected),
      persistRuntimeIntent: (desiredStatus: 'running' | 'paused') => self.persistRuntimeIntent(desiredStatus),
      clearPendingAutoResumeAndIntent: (resetView?: boolean) => self.clearPendingAutoResumeAndIntent(resetView),
      clearLiveAutoResumeIfAny: () => self.clearLiveAutoResumeIfAny(),
      blockAutoResume: (intent: FlashLoopRuntimeIntent | null, reason: string, attempts?: number) => self.blockAutoResume(intent, reason, attempts),
      initAutoResumeFromDisk: () => self.initAutoResumeFromDisk(),
      scheduleHalt: (reason: string, kind?: FlashLoopHaltKind, modeOverride?: FlashLoopMode) => self.scheduleHalt(reason, kind, modeOverride),
      triggerHalt: (reason: string, kind?: FlashLoopHaltKind, modeOverride?: FlashLoopMode) => self.triggerHalt(reason, kind, modeOverride),
      setLastKnownCappedCr: (cr: number | null) => self.setLastKnownCappedCr(cr),
      resetVaultRatePeak: (overridePeak?: number | null) => self.resetVaultRatePeak(overridePeak),
      resetSupplyBaseline: (overrideSupply?: number | null) => self.resetSupplyBaseline(overrideSupply),
      resolveEthPriceUsd: () => self.resolveEthPriceUsd(),
      resolveEffectiveWsUrl: () => self.resolveEffectiveWsUrl(),
      operatorAddress: () => self.operatorAddress(),
      vaultAddress: () => self.vaultAddress(),
      walletAddresses: () => self.walletAddresses(),
      isHighFreqNeeded: () => self.isHighFreqNeeded(),
      busy: () => self.busy(),
      busySymbols: () => self.busySymbols(),
      preemptInFlightLiveTestOpens: () => self.preemptInFlightLiveTestOpens(),
      command: (requestId: string, subject: string) => self.command(requestId, subject),
      recordVerifiedHttpBlock: (blockNumber: number, observedAtMs?: number) => self.recordVerifiedHttpBlock(blockNumber, observedAtMs),
      resetBlockHeightState: (clearOnchain?: boolean) => self.resetBlockHeightState(clearOnchain),
      syncHealedWatermark: (newHeight: number, observedAtMs: number) => self.syncHealedWatermark(newHeight, observedAtMs),
      ensureWalletOnDisk: (expected: FlashLoopWalletFile) => self.ensureWalletOnDisk(expected),
      reloadWalletFromDisk: () => self.reloadWalletFromDisk(),
      enqueueLifecycle: <T>(fn: () => Promise<T>) => self.enqueueLifecycle(fn),
      enqueueTxWork: <T>(fn: () => Promise<T>) => self.enqueueTxWork(fn),
      stopBlockWatcher: () => self.stopBlockWatcher(),
      stopMevShareStream: () => self.stopMevShareStream(),
      startMevShareStream: () => self.startMevShareStream(),
      startBlockWatcher: () => self.startBlockWatcher(),
      onCurveSwapLog: (event: CurveSwapLogEvent) => self.onCurveSwapLog(event),
      onMevShareHint: (hint: MevShareHintEvent) => self.onMevShareHint(hint),
      onBlockHead: (blockNumber: number, head?: BlockHeadInfo) => self.onBlockHead(blockNumber, head),
      recoverOnBoot: (signal: AbortSignal) => self.recoverOnBoot(signal),
      resumePositionUnwind: (pos: FlashLoopPositionRecord, signal: AbortSignal) => self.resumePositionUnwind(pos, signal),
      provedSale: (pos: FlashLoopPositionRecord, hash?: string | null, closed?: string, marketIdOverride?: string) => self.provedSale(pos, hash, closed, marketIdOverride),
      rememberSaleUnwinds: () => self.rememberSaleUnwinds(),
      retrySaleUnwinds: (signal: AbortSignal, positionIds?: string[], urgent?: boolean) => self.retrySaleUnwinds(signal, positionIds, urgent),
      finishSaleUnwind: (pos: FlashLoopPositionRecord) => self.finishSaleUnwind(pos),
      findForeignLiveState: (targetVaultLower: string) => self.findForeignLiveState(targetVaultLower),
      createExecutionRpc: (wallet: FlashLoopWalletFile | null, signal: AbortSignal) => self.createExecutionRpc(wallet, signal),
      refreshWalletOnchainState: (signal: AbortSignal, force?: boolean, minBlockNumber?: number, allowHeadReuse?: boolean) => self.refreshWalletOnchainState(signal, force, minBlockNumber, allowHeadReuse),
      readWalletOnchainSnapshotReadOnly: (signal: AbortSignal) => self.readWalletOnchainSnapshotReadOnly(signal),
      refreshL205Status: (signal: AbortSignal, force?: boolean) => self.refreshL205Status(signal, force),
      checkL205StatusReadOnly: (signal: AbortSignal) => self.checkL205StatusReadOnly(signal),
      sampleStrcPrice: (snap: ApyxSnapshotView, signal: AbortSignal, forMode?: FlashLoopMode, readOnly?: boolean) => self.sampleStrcPrice(snap, signal, forMode, readOnly),
      openingStrcAtSign: (snap: ApyxSnapshotView) => self.openingStrcAtSign(snap),
      computeStrcDrop5mPct: () => self.computeStrcDrop5mPct(),
      deriveMarketContext: (snap: ApyxSnapshotView, strcOverride?: number | null, forMode?: FlashLoopMode, strcFromBinance?: boolean, onchainOverride?: FlashLoopOnchainStatus | null) => self.deriveMarketContext(snap, strcOverride, forMode, strcFromBinance, onchainOverride),
      checkFundamentalAnomalies: (snap: ApyxSnapshotView, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, readOnly?: boolean) => self.checkFundamentalAnomalies(snap, ctx, readOnly),
      evaluateBlock: (blockNumber: number, signal: AbortSignal) => self.evaluateBlock(blockNumber, signal),
      readFreshLatestBlockNumber: (rpc: RpcClient, fallback: number, allowLowerForHeal?: boolean) => self.readFreshLatestBlockNumber(rpc, fallback, allowLowerForHeal),
      checkOpenSafetyGates: (snap: ApyxSnapshotView, strcFresh: boolean, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, nowMs: number, options: { checkOpportunity: boolean; forMevShare?: boolean; forMode?: FlashLoopMode; routerPreferenceOverride?: FlashLoopRouterPreference; binanceAccountConfirmed?: boolean; readOnly?: boolean; onchainStatusOverride?: FlashLoopOnchainStatus | null; onchainErrorOverride?: string | null; l205BlockedReasonOverride?: string | null }) => self.checkOpenSafetyGates(snap, strcFresh, ctx, nowMs, options),
      canOpenNewLoop: (snap: ApyxSnapshotView, strcFresh: boolean, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, nowMs: number) => self.canOpenNewLoop(snap, strcFresh, ctx, nowMs),
      evaluateActivePositionExits: (blockNumber: number, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, signal: AbortSignal, expectedEpoch: number, expectedSessionId: string | null) => self.evaluateActivePositionExits(blockNumber, ctx, signal, expectedEpoch, expectedSessionId),
      executeEmergencyDeLeverage: (params: {
    blockNumber: number;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    reason: string;
    signal: AbortSignal;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    keeperMode: boolean;
  }) => self.executeEmergencyDeLeverage(params),
      runHealthFactorKeeper: (signal: AbortSignal) => self.runHealthFactorKeeper(signal),
      executeOpenLoop: (params: {
    blockNumber: number;
    snap: ApyxSnapshotView;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    routerPreference: FlashLoopRouterPreference;
    equityUsdc: number;
    expectedEpoch: number;
    expectedSessionId: string | null;
    signal: AbortSignal;
    submitSignal?: AbortSignal;
    manual: boolean;
    targetMode?: FlashLoopMode;
    minEquityRawOverride?: bigint;
    minEquityLabelOverride?: string;
    standaloneLiveTest?: boolean;
    recheckL205BeforeSign?: () => void;
    mevShareHint?: MevShareHintEvent;
    markDispatched?: () => void;
  }) => self.executeOpenLoop(params),
      executeDeLoopInternal: (params: {
    blockNumber: number;
    positionId: string | null;
    closeAll: boolean;
    repaySharesOverride?: bigint;
    withdrawApyOverride?: bigint;
    ratioPreview?: { closeRatioPct: number; snapshot: string };
    /** P0 #2：按真实路由报价计算还债份额，把卖出所得全部用于还债并严验严格降 LTV（严禁推高 LTV 或触发 TotalLtvExceeded）。 */
    repayFromSwapProceeds?: boolean;
    /** P0 #1：可选平仓后投影 LTV 硬约束（休市路径要求平后投影 LTV 严格低于 offHoursSafeLtvPct）。 */
    postLtvGuard?: {
      morphoOraclePrice?: bigint | null;
      cappedCr?: number | null;
      projectionAnchorCr?: number | null;
      maxPostProjectedLtvBps?: number | null;
    };
    routerPreference: FlashLoopRouterPreference;
    signal: AbortSignal;
    reason: string;
    throwOnError: boolean;
    allowedMode?: FlashLoopMode;
    manual?: boolean;
    keeperMode?: boolean;
    urgent?: boolean;
    emergencyFee?: boolean;
    maxSlippageBpsOverride?: number;
    blockSpanOverride?: number;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    expectedConfigRevision?: number;
    onErrorCode?: (code: string) => void;
    markDispatched?: () => void;
  }) => self.executeDeLoopInternal(params),
      executeOperatorRepayInternal: (params: {
    blockNumber: number;
    repayAssets: bigint;
    repayShares: bigint;
    maxAssetsIn: bigint;
    reason: string;
    signal: AbortSignal;
    keeperMode: boolean;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
  }) => self.executeOperatorRepayInternal(params),
      recordSubmitOutcome: (params: {
    txRec: FlashLoopTxRecord;
    submitRes: SubmitFlashLoopTxResult;
    rejectedErrorFallback: string;
    unknownErrorFallback: string;
    revertDeloopTargets: boolean;
  }) => self.recordSubmitOutcome(params),
      deloopTxTargetsPosition: (tx: FlashLoopTxRecord, positionId: string) => self.deloopTxTargetsPosition(tx, positionId),
      revertUnwindingTargets: (tx: FlashLoopTxRecord, nowMs: number) => self.revertUnwindingTargets(tx, nowMs),
      clearBundleNullCounter: (txId: string) => self.clearBundleNullCounter(txId),
      parseBundleNullState: (txId: string) => self.parseBundleNullState(txId),
      reconcilePendingTxs: (signal: AbortSignal) => self.reconcilePendingTxs(signal),
      runReconcilePendingTxs: (signal: AbortSignal) => self.runReconcilePendingTxs(signal),
      convergeSiblingNonceInflight: (confirmedTx: FlashLoopTxRecord, finalizedBlockHash: string | null, nowMs: number) => self.convergeSiblingNonceInflight(confirmedTx, finalizedBlockHash, nowMs),
      fetchCanonicalConfirmedReceipt: (rpc: RpcClient, txHash: string, sender: string, finalCheck: {
      blockNumber: number;
      blockHash: string;
      gasUsed?: string | null;
      effectiveGasPrice?: string | null;
    }, acceptReceipt?: (receipt: RpcTxReceipt) => boolean) => self.fetchCanonicalConfirmedReceipt(rpc, txHash, sender, finalCheck, acceptReceipt),
      reconcileTipConfirmedFinality: (signal: AbortSignal) => self.reconcileTipConfirmedFinality(signal),
      hasReorgLedgerHold: (targetIds: ReadonlySet<string>, vault: string, market: string) => self.hasReorgLedgerHold(targetIds, vault, market),
      retainReorgConflict: (tx: FlashLoopTxRecord, vault: string, marketId: string, targetIds: ReadonlySet<string>, conflicts: FlashLoopTxRecord[], reason: string) => self.retainReorgConflict(tx, vault, marketId, targetIds, conflicts, reason),
      handleReorgedTx: (tx: FlashLoopTxRecord, outcome: 'reverted' | 'replaced', finalizedBlockHash: string | null, replacementTxHash: string | null, reason: string, signal: AbortSignal) => self.handleReorgedTx(tx, outcome, finalizedBlockHash, replacementTxHash, reason, signal),
      reconcileOnchainPositionConservation: (signal: AbortSignal) => self.reconcileOnchainPositionConservation(signal),
      recordedTxMarket: (tx: FlashLoopTxRecord) => self.recordedTxMarket(tx),
      positionBelongsToMarket: (pos: FlashLoopPositionRecord, vault: string, marketId: string) => self.positionBelongsToMarket(pos, vault, marketId),
      archivedRepayPositions: (vault: string, marketId: string) => self.archivedRepayPositions(vault, marketId),
      repaymentAllocationIssue: (ctx: Partial<OperatorRepayTxContext> | null, snapshots: ReorgPositionSnapshot[] | null, archived: { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] }, paid: bigint, burned: bigint) => self.repaymentAllocationIssue(ctx, snapshots, archived, paid, burned),
      applyArchivedDebtRepay: (pos: FlashLoopPositionRecord, before: ReorgPositionSnapshot, paid: bigint, burned: bigint, decimals: number, now: number) => self.applyArchivedDebtRepay(pos, before, paid, burned, decimals, now),
      deferLoopEvidence: (tx: FlashLoopTxRecord, proof: LoopSettlement | null, blockNumber: number, blockHash: string) => self.deferLoopEvidence(tx, proof, blockNumber, blockHash),
      settlementFor: (tx: FlashLoopTxRecord, receipt: RpcTxReceipt) => self.settlementFor(tx, receipt),
      handleConfirmedTx: (tx: FlashLoopTxRecord, receipt: RpcTxReceipt, blockNumber: number, blockHash: string, gasUsed: bigint | null, effectiveGasPrice: bigint | null, feeEth: number | null, rpc: RpcClient, signal: AbortSignal, initialFinality?: FlashLoopTxFinalityState, finalizedBlockHash?: string | null) => self.handleConfirmedTx(tx, receipt, blockNumber, blockHash, gasUsed, effectiveGasPrice, feeEth, rpc, signal, initialFinality, finalizedBlockHash),
      computeHedgePnlUsdc: (pos: FlashLoopPositionRecord) => self.computeHedgePnlUsdc(pos),
      provedSaleCash: (pos: FlashLoopPositionRecord) => self.provedSaleCash(pos),
      hasCompleteHedgeFills: (pos: FlashLoopPositionRecord) => self.hasCompleteHedgeFills(pos),
      settledPnl: (pos: FlashLoopPositionRecord, cash: number | null) => self.settledPnl(pos, cash),
      tryFinalizePosition: (positionId: string, forceShortOnly: boolean) => self.tryFinalizePosition(positionId, forceShortOnly),
      debtForOpening: (bookDebt: bigint | undefined, accrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null, blocksAhead?: number, forMode?: FlashLoopMode) => self.debtForOpening(bookDebt, accrual, blocksAhead, forMode),
      openingDebtReserve: (forMode?: FlashLoopMode) => self.openingDebtReserve(forMode),
      sumObserveCol18: () => self.sumObserveCol18(),
      saveConfig: (input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string) => self.saveConfig(input, subject),
      start: (input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string) => self.start(input, subject),
      pause: (input: { requestId: string; expectedSessionId: unknown }, subject: string) => self.pause(input, subject),
      stop: (input: { requestId: string; expectedSessionId: unknown }, subject: string) => self.stop(input, subject),
      cancelAutoResume: () => self.cancelAutoResume(),
      manualTrigger: (input: {
    requestId: string;
    expectedSessionId: unknown;
    confirmWallet: unknown;
    routerPreference?: unknown;
    equityUsdc?: unknown;
  }, subject: string) => self.manualTrigger(input, subject),
      liveTestOpen: (input: {
    requestId: string;
    expectedRevision: unknown;
    confirmWallet: unknown;
    equityUsdc: unknown;
    routerPreference?: unknown;
    confirmBinanceAccount?: unknown;
    expectedSessionId?: unknown;
  }, subject: string) => self.liveTestOpen(input, subject),
      liveTestPreview: (body: unknown, signal?: AbortSignal) => self.liveTestPreview(body, signal),
      manualDeLoop: (input: {
    requestId: string;
    confirmWallet: unknown;
    expectedSessionId?: unknown;
    positionId?: unknown;
    closeAll?: unknown;
    repayShares?: unknown;
    withdrawApy?: unknown;
    withdrawApyRaw?: unknown;
    closeRatioPct?: unknown;
    expectedCloseSnapshot?: unknown;
    routerPreference?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string) => self.manualDeLoop(input, subject),
      dismissPosition: (input: { requestId: string; positionId: string; note?: unknown }, subject: string) => self.dismissPosition(input, subject),
      vaultEmergencyPause: (input: { requestId: string; confirmWallet: unknown }, subject: string) => self.vaultEmergencyPause(input, subject),
      resetConsecutiveReverts: (input: { requestId: string; confirmWallet: unknown }, subject: string) => self.resetConsecutiveReverts(input, subject),
      quotePreview: (body: unknown, signal?: AbortSignal) => self.quotePreview(body, signal),
      setupWallet: (body: unknown) => self.setupWallet(body),
      rotateOperator: (body: unknown) => self.rotateOperator(body),
      updateWalletRpc: (body: unknown) => self.updateWalletRpc(body),
      resetWallet: (body: unknown) => self.resetWallet(body),
      ownerCalldata: (body: unknown) => self.ownerCalldata(body),
      trackUnlockReceipt: (body: unknown, signal?: AbortSignal) => self.trackUnlockReceipt(body, signal),
      refreshTrackedUnlocks: (signal: AbortSignal) => self.refreshTrackedUnlocks(signal),
      computeLiveBlockers: () => self.computeLiveBlockers(),
      stateView: () => self.stateView(),
      historyView: (options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }) => self.historyView(options),
      loop: (context: FlashLoopLoopContext) => self.loop(context),
      retryPendingHedgingPositions: (signal: AbortSignal) => self.retryPendingHedgingPositions(signal),
      maintenanceTick: (signal?: AbortSignal) => self.maintenanceTick(signal),
      tryAutoResume: (parentSignal: AbortSignal) => self.tryAutoResume(parentSignal),
      tick: (signal?: AbortSignal) => self.tick(signal),
      shutdown: () => self.shutdown(),
      drain: () => self.drain(),
      close: () => self.close(),
    };
  }

  private activeMarketMeta(forMode?: FlashLoopMode): ActiveFlashLoopMarketMeta { return fn_activeMarketMeta(this.eng, forMode); }
  private hedgeActiveForCurrentConfig(forMode?: FlashLoopMode): boolean { return fn_hedgeActiveForCurrentConfig(this.eng, forMode); }
  private checkLiveMarketConfigMismatch(): string | null { return fn_checkLiveMarketConfigMismatch(this.eng); }
  private resolvePositionMarketIdLower(pos: FlashLoopPositionRecord): string { return fn_resolvePositionMarketIdLower(this.eng, pos); }
  private releaseL205Activation(): void { return fn_releaseL205Activation(this.eng); }
  private readSelfLedger(accountKey: string): ApyxL205ParticipantLedger { return fn_readSelfLedger(this.eng, accountKey); }
  private persistAliveHeartbeat(force?: boolean): void { return fn_persistAliveHeartbeat(this.eng, force); }
  private pruneReceiptSearches(): void { return fn_pruneReceiptSearches(this.eng); }
  private currentWalletFingerprint(): FlashLoopWalletFingerprint | null { return fn_currentWalletFingerprint(this.eng); }
  private walletFingerprintMatches(expected: FlashLoopWalletFingerprint | null): boolean { return fn_walletFingerprintMatches(this.eng, expected); }
  private persistRuntimeIntent(desiredStatus: 'running' | 'paused'): void { return fn_persistRuntimeIntent(this.eng, desiredStatus); }
  private clearPendingAutoResumeAndIntent(resetView?: boolean): void { return fn_clearPendingAutoResumeAndIntent(this.eng, resetView); }
  private clearLiveAutoResumeIfAny(): void { return fn_clearLiveAutoResumeIfAny(this.eng); }
  private blockAutoResume(intent: FlashLoopRuntimeIntent | null, reason: string, attempts?: number): void { return fn_blockAutoResume(this.eng, intent, reason, attempts); }
  private initAutoResumeFromDisk(): void { return fn_initAutoResumeFromDisk(this.eng); }
  private scheduleHalt(reason: string, kind?: FlashLoopHaltKind, modeOverride?: FlashLoopMode): void { return fn_scheduleHalt(this.eng, reason, kind, modeOverride); }
  private triggerHalt(reason: string, kind?: FlashLoopHaltKind, modeOverride?: FlashLoopMode): Promise<void> { return fn_triggerHalt(this.eng, reason, kind, modeOverride); }
  private setLastKnownCappedCr(cr: number | null): void { return fn_setLastKnownCappedCr(this.eng, cr); }
  resetVaultRatePeak(overridePeak?: number | null): { previousPeak: number | null; peak: number | null } { return fn_resetVaultRatePeak(this.eng, overridePeak); }
  resetSupplyBaseline(overrideSupply?: number | null): Promise<{ previousSupply: number | null; baselineSupply: number | null }> { return fn_resetSupplyBaseline(this.eng, overrideSupply); }
  private resolveEthPriceUsd(): number { return fn_resolveEthPriceUsd(this.eng); }
  private resolveEffectiveWsUrl(): string | null { return fn_resolveEffectiveWsUrl(this.eng); }
  operatorAddress(): string | null { return fn_operatorAddress(this.eng); }
  vaultAddress(): string | null { return fn_vaultAddress(this.eng); }
  walletAddresses(): string[] { return fn_walletAddresses(this.eng); }
  isHighFreqNeeded(): boolean { return fn_isHighFreqNeeded(this.eng); }
  busy(): string[] { return fn_busy(this.eng); }
  busySymbols(): ReadonlySet<string> { return fn_busySymbols(this.eng); }
  command(requestId: string, subject: string): FlashLoopCommandRecord | null { return fn_command(this.eng, requestId, subject); }
  reviewStrc(input: StrcReviewInput, subject: string) { return reviewFrozenStrc(this.eng, 'flash_loop', input, subject); }
  private recordVerifiedHttpBlock(blockNumber: number, observedAtMs?: number): boolean { return fn_recordVerifiedHttpBlock(this.eng, blockNumber, observedAtMs); }
  private resetBlockHeightState(clearOnchain?: boolean): void { return fn_resetBlockHeightState(this.eng, clearOnchain); }
  private syncHealedWatermark(newHeight: number, observedAtMs: number): void { return fn_syncHealedWatermark(this.eng, newHeight, observedAtMs); }
  private ensureWalletOnDisk(expected: FlashLoopWalletFile): FlashLoopWalletFile | null { return fn_ensureWalletOnDisk(this.eng, expected); }
  private reloadWalletFromDisk(): void { return fn_reloadWalletFromDisk(this.eng); }
  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> { return fn_enqueueLifecycle(this.eng, fn); }
  private enqueueTxWork<T>(fn: () => Promise<T>): Promise<T> { return fn_enqueueTxWork(this.eng, fn); }
  private stopBlockWatcher(): void { return fn_stopBlockWatcher(this.eng); }
  private stopMevShareStream(): void { return fn_stopMevShareStream(this.eng); }
  private startMevShareStream(): void { return fn_startMevShareStream(this.eng); }
  private startBlockWatcher(): void { return fn_startBlockWatcher(this.eng); }
  private onCurveSwapLog(event: CurveSwapLogEvent): void { return fn_onCurveSwapLog(this.eng, event); }
  private onMevShareHint(hint: MevShareHintEvent): Promise<void> { return fn_onMevShareHint(this.eng, hint); }
  private onBlockHead(blockNumber: number, head?: BlockHeadInfo): void { return fn_onBlockHead(this.eng, blockNumber, head); }
  recoverOnBoot(signal: AbortSignal): Promise<void> { return fn_recoverOnBoot(this.eng, signal); }
  private resumePositionUnwind(pos: FlashLoopPositionRecord, signal: AbortSignal): Promise<void> { return fn_resumePositionUnwind(this.eng, pos, signal); }
  private provedSale(pos: FlashLoopPositionRecord, hash?: string | null, closed?: string, marketIdOverride?: string): { key: string; allocation: SaleAllocation | null } | null { return fn_provedSale(this.eng, pos, hash, closed, marketIdOverride); }
  private rememberSaleUnwinds(): void { return fn_rememberSaleUnwinds(this.eng); }
  private retrySaleUnwinds(signal: AbortSignal, positionIds?: string[], urgent?: boolean): Promise<void> { return fn_retrySaleUnwinds(this.eng, signal, positionIds, urgent); }
  private finishSaleUnwind(pos: FlashLoopPositionRecord): void { return fn_finishSaleUnwind(this.eng, pos); }
  private findForeignLiveState(targetVaultLower: string): {
    foreignPosCount: number;
    foreignTxCount: number;
    foreignHedgeCount: number;
  } { return fn_findForeignLiveState(this.eng, targetVaultLower); }
  private createExecutionRpc(wallet: FlashLoopWalletFile | null, signal: AbortSignal): RpcClient { return fn_createExecutionRpc(this.eng, wallet, signal); }
  private refreshWalletOnchainState(signal: AbortSignal, force?: boolean, minBlockNumber?: number, allowHeadReuse?: boolean): Promise<boolean> { return fn_refreshWalletOnchainState(this.eng, signal, force, minBlockNumber, allowHeadReuse); }
  private readWalletOnchainSnapshotReadOnly(signal: AbortSignal): Promise<{ status: FlashLoopOnchainStatus | null; error: string | null }> { return fn_readWalletOnchainSnapshotReadOnly(this.eng, signal); }
  private refreshL205Status(signal: AbortSignal, force?: boolean): Promise<void> { return fn_refreshL205Status(this.eng, signal, force); }
  private checkL205StatusReadOnly(signal: AbortSignal): Promise<string | null> { return fn_checkL205StatusReadOnly(this.eng, signal); }
  private sampleStrcPrice(snap: ApyxSnapshotView, signal: AbortSignal, forMode?: FlashLoopMode, readOnly?: boolean): Promise<{ price: number | null; fresh: boolean; fromBinanceConnector: boolean }> { return fn_sampleStrcPrice(this.eng, snap, signal, forMode, readOnly); }
  private openingStrcAtSign(snap: ApyxSnapshotView): { price: number | null; fromBinance: boolean } { return fn_openingStrcAtSign(this.eng, snap); }
  private computeStrcDrop5mPct(): number | null { return fn_computeStrcDrop5mPct(this.eng); }
  private deriveMarketContext(snap: ApyxSnapshotView, strcOverride?: number | null, forMode?: FlashLoopMode, strcFromBinance?: boolean, onchainOverride?: FlashLoopOnchainStatus | null): {
    marketMeta: ActiveFlashLoopMarketMeta;
    morphoMarket: ApyxSnapshotView['morpho']['markets'][number] | null;
    availableUsdc6: bigint | null;
    availableUsdc: number | null;
    totalSupplyRaw: bigint | null;
    totalBorrowRaw: bigint | null;
    utilization: number | null;
    borrowApy: number | null;
    oraclePrice24: bigint | null;
    oraclePrice: number | null;
    vaultRate18: bigint | null;
    vaultRate: number | null;
    cappedCr: number | null;
    liveEstimatedCr: number | null;
    effectiveAnchorCr: number | null;
    anchorOk: boolean;
    anchorReason: string | null;
    oracleSkewDetected: boolean;
    offHours: boolean;
    apxSpotBuyPrice: number | null;
    apxSpotSellPrice: number | null;
    apyInApxBuy: number | null;
    apyInApxSell: number | null;
    apySpotBuyPrice: number | null;
    apySpotSellPrice: number | null;
    discountPct: number | null;
    apyNavDiscountPct: number | null;
    apyNavExitCrRatioPct: number | null;
    realAnchorLtvCapBps: number | null;
    vaultMaxLtvClamped: boolean;
    activeLadderRungIndex: number | null;
    activeLadderMinDiscountPct: number | null;
    activeLadderMaxDebtSharePct: number | null;
    activeLadderTargetSafeLtvPct: number | null;
    offHoursHoldMaxSafeLtvPct: number;
    currentLtvPct: number | null;
    projectedLtvPct: number | null;
    accruedDebtRaw: bigint | null;
    openingAccrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null;
    openingBasis: ReturnType<typeof openingBasis>;
    morphoSingletonLoanBalanceRaw: bigint | null;
  } { return fn_deriveMarketContext(this.eng, snap, strcOverride, forMode, strcFromBinance, onchainOverride); }
  private checkFundamentalAnomalies(snap: ApyxSnapshotView, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, readOnly?: boolean): { ok: true } | { ok: false; code: string; message: string; halt: boolean; haltKind: FlashLoopHaltKind } { return fn_checkFundamentalAnomalies(this.eng, snap, ctx, readOnly); }
  private evaluateBlock(blockNumber: number, signal: AbortSignal): Promise<void> { return fn_evaluateBlock(this.eng, blockNumber, signal); }
  private readFreshLatestBlockNumber(rpc: RpcClient, fallback: number, allowLowerForHeal?: boolean): Promise<number> { return fn_readFreshLatestBlockNumber(this.eng, rpc, fallback, allowLowerForHeal); }
  private checkOpenSafetyGates(snap: ApyxSnapshotView, strcFresh: boolean, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, nowMs: number, options: { checkOpportunity: boolean; forMevShare?: boolean; forMode?: FlashLoopMode; routerPreferenceOverride?: FlashLoopRouterPreference; binanceAccountConfirmed?: boolean; readOnly?: boolean; onchainStatusOverride?: FlashLoopOnchainStatus | null; onchainErrorOverride?: string | null; l205BlockedReasonOverride?: string | null }): { ok: true } | { ok: false; code: string; message: string; halt?: boolean; haltKind?: FlashLoopHaltKind; silent?: boolean } { return fn_checkOpenSafetyGates(this.eng, snap, strcFresh, ctx, nowMs, options); }
  private canOpenNewLoop(snap: ApyxSnapshotView, strcFresh: boolean, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, nowMs: number): boolean { return fn_canOpenNewLoop(this.eng, snap, strcFresh, ctx, nowMs); }
  private evaluateActivePositionExits(blockNumber: number, ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>, signal: AbortSignal, expectedEpoch: number, expectedSessionId: string | null): Promise<void> { return fn_evaluateActivePositionExits(this.eng, blockNumber, ctx, signal, expectedEpoch, expectedSessionId); }
  private executeEmergencyDeLeverage(params: {
    blockNumber: number;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    reason: string;
    signal: AbortSignal;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    keeperMode: boolean;
  }): Promise<FlashLoopTxRecord | null> { return fn_executeEmergencyDeLeverage(this.eng, params); }
  private runHealthFactorKeeper(signal: AbortSignal): Promise<void> { return fn_runHealthFactorKeeper(this.eng, signal); }
  private executeOpenLoop(params: {
    blockNumber: number;
    snap: ApyxSnapshotView;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    routerPreference: FlashLoopRouterPreference;
    equityUsdc: number;
    expectedEpoch: number;
    expectedSessionId: string | null;
    signal: AbortSignal;
    submitSignal?: AbortSignal;
    manual: boolean;
    targetMode?: FlashLoopMode;
    minEquityRawOverride?: bigint;
    minEquityLabelOverride?: string;
    standaloneLiveTest?: boolean;
    recheckL205BeforeSign?: () => void;
    mevShareHint?: MevShareHintEvent;
    markDispatched?: () => void;
  }): Promise<{ tx: FlashLoopTxRecord; position: FlashLoopPositionRecord | null }> { return fn_executeOpenLoop(this.eng, params); }
  private executeDeLoopInternal(params: {
    blockNumber: number;
    positionId: string | null;
    closeAll: boolean;
    repaySharesOverride?: bigint;
    withdrawApyOverride?: bigint;
    ratioPreview?: { closeRatioPct: number; snapshot: string };
    /** P0 #2：按真实路由报价计算还债份额，把卖出所得全部用于还债并严验严格降 LTV（严禁推高 LTV 或触发 TotalLtvExceeded）。 */
    repayFromSwapProceeds?: boolean;
    /** P0 #1：可选平仓后投影 LTV 硬约束（休市路径要求平后投影 LTV 严格低于 offHoursSafeLtvPct）。 */
    postLtvGuard?: {
      morphoOraclePrice?: bigint | null;
      cappedCr?: number | null;
      projectionAnchorCr?: number | null;
      maxPostProjectedLtvBps?: number | null;
    };
    routerPreference: FlashLoopRouterPreference;
    signal: AbortSignal;
    reason: string;
    throwOnError: boolean;
    allowedMode?: FlashLoopMode;
    manual?: boolean;
    keeperMode?: boolean;
    urgent?: boolean;
    emergencyFee?: boolean;
    maxSlippageBpsOverride?: number;
    blockSpanOverride?: number;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    expectedConfigRevision?: number;
    onErrorCode?: (code: string) => void;
    markDispatched?: () => void;
  }): Promise<FlashLoopTxRecord | null> { return fn_executeDeLoopInternal(this.eng, params); }
  private executeOperatorRepayInternal(params: {
    blockNumber: number;
    repayAssets: bigint;
    repayShares: bigint;
    maxAssetsIn: bigint;
    reason: string;
    signal: AbortSignal;
    keeperMode: boolean;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
  }): Promise<FlashLoopTxRecord | null> { return fn_executeOperatorRepayInternal(this.eng, params); }
  private recordSubmitOutcome(params: {
    txRec: FlashLoopTxRecord;
    submitRes: SubmitFlashLoopTxResult;
    rejectedErrorFallback: string;
    unknownErrorFallback: string;
    revertDeloopTargets: boolean;
  }): { finalTx: FlashLoopTxRecord; rejected: boolean; alreadySettled: boolean } { return fn_recordSubmitOutcome(this.eng, params); }
  private deloopTxTargetsPosition(tx: FlashLoopTxRecord, positionId: string): boolean { return fn_deloopTxTargetsPosition(this.eng, tx, positionId); }
  private revertUnwindingTargets(tx: FlashLoopTxRecord, nowMs: number): void { return fn_revertUnwindingTargets(this.eng, tx, nowMs); }
  private clearBundleNullCounter(txId: string): void { return fn_clearBundleNullCounter(this.eng, txId); }
  private parseBundleNullState(txId: string): { count: number; lastBlock: number; lastAt: number } | null { return fn_parseBundleNullState(this.eng, txId); }
  private reconcilePendingTxs(signal: AbortSignal): Promise<void> { return fn_reconcilePendingTxs(this.eng, signal); }
  private runReconcilePendingTxs(signal: AbortSignal): Promise<void> { return fn_runReconcilePendingTxs(this.eng, signal); }
  private convergeSiblingNonceInflight(confirmedTx: FlashLoopTxRecord, finalizedBlockHash: string | null, nowMs: number): void { return fn_convergeSiblingNonceInflight(this.eng, confirmedTx, finalizedBlockHash, nowMs); }
  private fetchCanonicalConfirmedReceipt(rpc: RpcClient, txHash: string, sender: string, finalCheck: {
      blockNumber: number;
      blockHash: string;
      gasUsed?: string | null;
      effectiveGasPrice?: string | null;
    }, acceptReceipt?: (receipt: RpcTxReceipt) => boolean): Promise<{
    receipt: RpcTxReceipt;
    blockNumber: number;
    blockHash: string;
    gasUsed: bigint | null;
    effectiveGasPrice: bigint | null;
    feeEth: number | null;
    fromRpc: boolean;
  }> { return fn_fetchCanonicalConfirmedReceipt(this.eng, rpc, txHash, sender, finalCheck, acceptReceipt); }
  private reconcileTipConfirmedFinality(signal: AbortSignal): Promise<void> { return fn_reconcileTipConfirmedFinality(this.eng, signal); }
  private hasReorgLedgerHold(targetIds: ReadonlySet<string>, vault: string, market: string): boolean { return fn_hasReorgLedgerHold(this.eng, targetIds, vault, market); }
  private retainReorgConflict(tx: FlashLoopTxRecord, vault: string, marketId: string, targetIds: ReadonlySet<string>, conflicts: FlashLoopTxRecord[], reason: string): void { return fn_retainReorgConflict(this.eng, tx, vault, marketId, targetIds, conflicts, reason); }
  private handleReorgedTx(tx: FlashLoopTxRecord, outcome: 'reverted' | 'replaced', finalizedBlockHash: string | null, replacementTxHash: string | null, reason: string, signal: AbortSignal): Promise<void> { return fn_handleReorgedTx(this.eng, tx, outcome, finalizedBlockHash, replacementTxHash, reason, signal); }
  private reconcileOnchainPositionConservation(signal: AbortSignal): Promise<void> { return fn_reconcileOnchainPositionConservation(this.eng, signal); }
  private recordedTxMarket(tx: FlashLoopTxRecord): string | undefined { return fn_recordedTxMarket(this.eng, tx); }
  private positionBelongsToMarket(pos: FlashLoopPositionRecord, vault: string, marketId: string): boolean { return fn_positionBelongsToMarket(this.eng, pos, vault, marketId); }
  private archivedRepayPositions(vault: string, marketId: string): { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] } { return fn_archivedRepayPositions(this.eng, vault, marketId); }
  private repaymentAllocationIssue(ctx: Partial<OperatorRepayTxContext> | null, snapshots: ReorgPositionSnapshot[] | null, archived: { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] }, paid: bigint, burned: bigint): string | null { return fn_repaymentAllocationIssue(this.eng, ctx, snapshots, archived, paid, burned); }
  private applyArchivedDebtRepay(pos: FlashLoopPositionRecord, before: ReorgPositionSnapshot, paid: bigint, burned: bigint, decimals: number, now: number): void { return fn_applyArchivedDebtRepay(this.eng, pos, before, paid, burned, decimals, now); }
  private deferLoopEvidence(tx: FlashLoopTxRecord, proof: LoopSettlement | null, blockNumber: number, blockHash: string): void { return fn_deferLoopEvidence(this.eng, tx, proof, blockNumber, blockHash); }
  private settlementFor(tx: FlashLoopTxRecord, receipt: RpcTxReceipt): LoopSettlement | null { return fn_settlementFor(this.eng, tx, receipt); }
  private handleConfirmedTx(tx: FlashLoopTxRecord, receipt: RpcTxReceipt, blockNumber: number, blockHash: string, gasUsed: bigint | null, effectiveGasPrice: bigint | null, feeEth: number | null, rpc: RpcClient, signal: AbortSignal, initialFinality?: FlashLoopTxFinalityState, finalizedBlockHash?: string | null): Promise<void> { return fn_handleConfirmedTx(this.eng, tx, receipt, blockNumber, blockHash, gasUsed, effectiveGasPrice, feeEth, rpc, signal, initialFinality, finalizedBlockHash); }
  private computeHedgePnlUsdc(pos: FlashLoopPositionRecord): number { return fn_computeHedgePnlUsdc(this.eng, pos); }
  private provedSaleCash(pos: FlashLoopPositionRecord): number | null { return fn_provedSaleCash(this.eng, pos); }
  private hasCompleteHedgeFills(pos: FlashLoopPositionRecord): boolean { return fn_hasCompleteHedgeFills(this.eng, pos); }
  private settledPnl(pos: FlashLoopPositionRecord, cash: number | null): number | null { return fn_settledPnl(this.eng, pos, cash); }
  private tryFinalizePosition(positionId: string, forceShortOnly: boolean): void { return fn_tryFinalizePosition(this.eng, positionId, forceShortOnly); }
  private debtForOpening(bookDebt: bigint | undefined, accrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null, blocksAhead?: number, forMode?: FlashLoopMode): bigint { return fn_debtForOpening(this.eng, bookDebt, accrual, blocksAhead, forMode); }
  private openingDebtReserve(forMode?: FlashLoopMode): bigint { return fn_openingDebtReserve(this.eng, forMode); }
  private sumObserveCol18(): bigint { return fn_sumObserveCol18(this.eng); }
  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_saveConfig(this.eng, input, subject); }
  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<FlashLoopStateView> { return fn_start(this.eng, input, subject); }
  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_pause(this.eng, input, subject); }
  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_stop(this.eng, input, subject); }
  preemptInFlightLiveTestOpens(): {
    preempted: boolean;
    inFlightLiveTestOpens: number;
    pendingLiveTxs: number;
    unsettledLiveHedges: number;
  } { return fn_preemptInFlightLiveTestOpens(this.eng); }
  cancelAutoResume(): Promise<FlashLoopStateView> { return fn_cancelAutoResume(this.eng); }
  manualTrigger(input: {
    requestId: string;
    expectedSessionId: unknown;
    confirmWallet: unknown;
    routerPreference?: unknown;
    equityUsdc?: unknown;
  }, subject: string): Promise<FlashLoopStateView> { return fn_manualTrigger(this.eng, input, subject); }
  liveTestOpen(input: {
    requestId: string;
    expectedRevision: unknown;
    confirmWallet: unknown;
    equityUsdc: unknown;
    routerPreference?: unknown;
    confirmBinanceAccount?: unknown;
    expectedSessionId?: unknown;
  }, subject: string): Promise<FlashLoopStateView> { return fn_liveTestOpen(this.eng, input, subject); }
  liveTestPreview(body: unknown, signal?: AbortSignal): Promise<FlashLoopLiveTestPreview> { return fn_liveTestPreview(this.eng, body, signal); }
  manualDeLoop(input: {
    requestId: string;
    confirmWallet: unknown;
    expectedSessionId?: unknown;
    positionId?: unknown;
    closeAll?: unknown;
    repayShares?: unknown;
    withdrawApy?: unknown;
    withdrawApyRaw?: unknown;
    closeRatioPct?: unknown;
    expectedCloseSnapshot?: unknown;
    routerPreference?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<FlashLoopStateView> { return fn_manualDeLoop(this.eng, input, subject); }
  dismissPosition(input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_dismissPosition(this.eng, input, subject); }
  vaultEmergencyPause(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_vaultEmergencyPause(this.eng, input, subject); }
  resetConsecutiveReverts(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> { return fn_resetConsecutiveReverts(this.eng, input, subject); }
  quotePreview(body: unknown, signal?: AbortSignal): Promise<FlashLoopQuoteSnapshot> { return fn_quotePreview(this.eng, body, signal); }
  setupWallet(body: unknown): Promise<FlashLoopStateView> { return fn_setupWallet(this.eng, body); }
  rotateOperator(body: unknown): Promise<FlashLoopStateView> { return fn_rotateOperator(this.eng, body); }
  updateWalletRpc(body: unknown): Promise<FlashLoopStateView> { return fn_updateWalletRpc(this.eng, body); }
  resetWallet(body: unknown): Promise<FlashLoopStateView> { return fn_resetWallet(this.eng, body); }
  ownerCalldata(body: unknown): Promise<FlashLoopOwnerCalldataReply> { return fn_ownerCalldata(this.eng, body); }
  trackUnlockReceipt(body: unknown, signal?: AbortSignal): Promise<FlashLoopStateView> { return fn_trackUnlockReceipt(this.eng, body, signal); }
  private refreshTrackedUnlocks(signal: AbortSignal): Promise<void> { return fn_refreshTrackedUnlocks(this.eng, signal); }
  private computeLiveBlockers(): string[] { return fn_computeLiveBlockers(this.eng); }
  stateView(): FlashLoopStateView { return fn_stateView(this.eng); }
  overviewState() { return fn_overviewState(this.eng); }
  /** 供工作台底栏自动导入持仓使用的轻量只读摘要（单次活跃实盘持仓查询，零锚价/解锁/统计计算）。 */
  heldPositionsSummary(): {
    mode: FlashLoopMode;
    activePositions: { mode: FlashLoopMode; status: FlashLoopPositionRecord['status']; hedgeSymbol: string; hedgeQty: string; unwoundHedgeQty: string }[];
  } {
    return {
      mode: this.eng.mode,
      activePositions: this.eng.store.listActivePositions('live').map(p => ({
        mode: p.mode,
        status: p.status,
        hedgeSymbol: p.hedgeSymbol,
        hedgeQty: p.hedgeQty,
        unwoundHedgeQty: p.unwoundHedgeQty,
      })),
    };
  }
  /** 供平台亏损熔断读取的 [from, until) 实盘已实现净额。 */
  dailyRealized(from: number, until: number): ApyxDailyRealized { return fn_dailyRealized(this.eng, from, until); }
  historyView(options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }): FlashLoopHistoryView { return fn_historyView(this.eng, options); }
  automatedDedupKeys(): { txHashes: string[]; binanceOrderIds: string[] } {
    return this.eng.store.listAutomatedDedupKeys();
  }
  loop(context: FlashLoopLoopContext): Promise<void> { return fn_loop(this.eng, context); }
  private retryPendingHedgingPositions(signal: AbortSignal): Promise<void> { return fn_retryPendingHedgingPositions(this.eng, signal); }
  maintenanceTick(signal?: AbortSignal): Promise<void> { return fn_maintenanceTick(this.eng, signal); }
  private tryAutoResume(parentSignal: AbortSignal): Promise<void> { return fn_tryAutoResume(this.eng, parentSignal); }
  tick(signal?: AbortSignal): Promise<void> { return fn_tick(this.eng, signal); }
  shutdown(): void { return fn_shutdown(this.eng); }
  drain(): Promise<void> { return fn_drain(this.eng); }
  close(): void { return fn_close(this.eng); }
}
