// Apyx CoW Swap + Kyber DSLO 执行引擎编排门面（R3，Wave 4 结构拆分，零交易语义变更）。
// 具体实现按职责拆分在 src/apyx/exec/{types,context,wallet-ops,vault-tx,recovery-risk,cow-reconcile,cow-orders,lifecycle,views-resume}.ts。
import { reviewedPendingDelta, reviewFrozenStrc, type StrcReviewInput } from './strc-review.ts';
import type { VenueConnector } from '../connector.ts';
import type { AccountBinding, PageCursor } from '../contracts.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { createCowClient } from './cow-client.ts';
import type { CowClient, CowRemoteOrder } from './cow-client.ts';
import type { ApyxDailyRealized } from './daily-realized.ts';
import { ApyxExecStore } from './exec-store.ts';
import { APYX_CRASH_RESUME_MAX_COUNT, APYX_CRASH_RESUME_WINDOW_MS, APYX_RUNTIME_INTENT_MAX_DOWNTIME_MS, hedgeAccountKey, idleAutoResumeView } from './exec-types.ts';
import type { ApyxAutoResumeView, ApyxCommandRecord, ApyxCowOrderRecord, ApyxExecConfig, ApyxExecMode, ApyxExecRuntimeIntent, ApyxExecStatus, ApyxExecWalletFingerprint, ApyxHedgeRecord, ApyxKyberOrderRecord, ApyxPositionRecord, ApyxVaultTxRecord, ApyxWalletMode, ConservativeAnchorResult } from './exec-types.ts';
import type { ExecEngineHost } from './exec/context.ts';
import { cancelAllActiveBuyOrders as fn_cancelAllActiveBuyOrders, cancelOrderBatch as fn_cancelOrderBatch, computeOrderWindowSec as fn_computeOrderWindowSec, computeValidToSec as fn_computeValidToSec, evaluateExitPositions as fn_evaluateExitPositions, hasPendingVaultCancelFor as fn_hasPendingVaultCancelFor, pendingVaultCancelUids as fn_pendingVaultCancelUids, retryUidOnlyCowCancels as fn_retryUidOnlyCowCancels, scheduleUidOnlyCowCancelWake as fn_scheduleUidOnlyCowCancelWake, submitExitSellOrderForPosition as fn_submitExitSellOrderForPosition, syncBuyLadder as fn_syncBuyLadder } from './exec/cow-orders.ts';
import { applyRemoteCowOrderState as fn_applyRemoteCowOrderState, checkProvisionalOrderReorg as fn_checkProvisionalOrderReorg, currentUnverifiedBuyFills as fn_currentUnverifiedBuyFills, effectiveHedgeRatioForSnapshot as fn_effectiveHedgeRatioForSnapshot, finishProvisionalReorgNegation as fn_finishProvisionalReorgNegation, freezeCowBuyLadder as fn_freezeCowBuyLadder, handleProvisionalReorgNegation as fn_handleProvisionalReorgNegation, markCowAttention as fn_markCowAttention, notePendingCowOrder as fn_notePendingCowOrder, pruneVerifiedLiveBuyFills as fn_pruneVerifiedLiveBuyFills, readCowFillAt as fn_readCowFillAt, reconcileCowWithoutDetails as fn_reconcileCowWithoutDetails, reconcileTrackingCowOrders as fn_reconcileTrackingCowOrders, recordUnverifiedLiveBuyFill as fn_recordUnverifiedLiveBuyFill, tryFinalizePosition as fn_tryFinalizePosition, tryReadCowFill as fn_tryReadCowFill, unwindAfterSellFill as fn_unwindAfterSellFill, verifyCowAmounts as fn_verifyCowAmounts } from './exec/cow-reconcile.ts';
import { busy as fn_busy, busySymbols as fn_busySymbols, cancelAutoResume as fn_cancelAutoResume, close as fn_close, command as fn_command, dismissPosition as fn_dismissPosition, drain as fn_drain, emergencyCancel as fn_emergencyCancel, enqueueLifecycle as fn_enqueueLifecycle, enqueuePositionWork as fn_enqueuePositionWork, enqueueVaultTxWork as fn_enqueueVaultTxWork, isFreshCommandRequest as fn_isFreshCommandRequest, isHighFreqNeeded as fn_isHighFreqNeeded, isQuoteContextValid as fn_isQuoteContextValid, l205ExternalChecks as fn_l205ExternalChecks, loop as fn_loop, pause as fn_pause, preemptAutoResumeForEmergency as fn_preemptAutoResumeForEmergency, releaseL205ActiveClaim as fn_releaseL205ActiveClaim, resetSupplyBaseline as fn_resetSupplyBaseline, resetVaultRatePeak as fn_resetVaultRatePeak, runIdempotent as fn_runIdempotent, saveConfig as fn_saveConfig, shutdown as fn_shutdown, start as fn_start, stop as fn_stop, tick as fn_tick, unwindPosition as fn_unwindPosition } from './exec/lifecycle.ts';
import { checkPositionForExecution as fn_checkPositionForExecution, checkRiskAndMaybeHalt as fn_checkRiskAndMaybeHalt, computeAnchorForSnapshot as fn_computeAnchorForSnapshot, computeMaxConcurrentBuyExposureUsdc as fn_computeMaxConcurrentBuyExposureUsdc, computeMinBuyTierRequirements as fn_computeMinBuyTierRequirements, computeStrcDrops as fn_computeStrcDrops, dailyLossReason as fn_dailyLossReason, isVaultKyberGuardValid as fn_isVaultKyberGuardValid, kyberBuyScope as fn_kyberBuyScope, kyberDustWalletAddress as fn_kyberDustWalletAddress, readFreshStrcBook as fn_readFreshStrcBook, recoverConfirmedExposure as fn_recoverConfirmedExposure, recoverOnBoot as fn_recoverOnBoot, refreshL205Status as fn_refreshL205Status, resolveFreshStrcPrice as fn_resolveFreshStrcPrice, runRecoverOnBoot as fn_runRecoverOnBoot, sampleStrcPrice as fn_sampleStrcPrice, scheduleHalt as fn_scheduleHalt, triggerHalt as fn_triggerHalt } from './exec/recovery-risk.ts';
import { AUTO_RESUME_BACKOFF_MS, AUTO_RESUME_MAX_ATTEMPTS, AUTO_RESUME_MAX_WAIT_MS, CANCEL_SETTLE_GRACE_MS, COW_API_FREEZE_MS, PROVISIONAL_MIN_CONFIRMATIONS, URGENT_STRC_BOOK_TIMEOUT_MS, defaultSleep, validSaneVaultRate } from './exec/types.ts';
import type { ApyxExecEngineDeps, ApyxExecLoopContext, ApyxExecStateView, BuyLadderScope, CowFillResult, CowOrderEvidence, InFlightCommandEntry, PostFillWalletGuard, UnverifiedLiveBuyFill } from './exec/types.ts';
import { advanceKyberNonce as fn_advanceKyberNonce, cancelKyberOrders as fn_cancelKyberOrders, executeVaultOperatorTx as fn_executeVaultOperatorTx, handleVaultTxFailure as fn_handleVaultTxFailure, hasProvenKyberCancel as fn_hasProvenKyberCancel, kyberHost as fn_kyberHost, reconcilePendingApproves as fn_reconcilePendingApproves, reconcilePendingVaultTxs as fn_reconcilePendingVaultTxs, scheduleLegacyReceipts as fn_scheduleLegacyReceipts, vaultEmergencyPause as fn_vaultEmergencyPause, vaultInvalidateOrders as fn_vaultInvalidateOrders } from './exec/vault-tx.ts';
import { binanceExposureIssue as fn_binanceExposureIssue, blockAutoResume as fn_blockAutoResume, buyGasBlockers as fn_buyGasBlockers, clearLiveAutoResumeIfAny as fn_clearLiveAutoResumeIfAny, clearPendingAutoResumeAndIntent as fn_clearPendingAutoResumeAndIntent, computeLiveBlockers as fn_computeLiveBlockers, dailyRealized as fn_dailyRealized, historyView as fn_historyView, initAutoResumeFromDisk as fn_initAutoResumeFromDisk, overviewState as fn_overviewState, persistRuntimeIntent as fn_persistRuntimeIntent, stateView as fn_stateView, tryAutoResume as fn_tryAutoResume } from './exec/views-resume.ts';
import { approveToken as fn_approveToken, checkWalletNonceBeforeSigning as fn_checkWalletNonceBeforeSigning, currentWalletFingerprint as fn_currentWalletFingerprint, getVaultReadHistory as fn_getVaultReadHistory, maybeRefreshAfterVaultReject as fn_maybeRefreshAfterVaultReject, operatorAddress as fn_operatorAddress, ownerCalldata as fn_ownerCalldata, refreshOnchainNow as fn_refreshOnchainNow, refreshWalletOnchainState as fn_refreshWalletOnchainState, reloadWalletFromDisk as fn_reloadWalletFromDisk, requireActiveWalletOnDisk as fn_requireActiveWalletOnDisk, resetWallet as fn_resetWallet, rotateOperator as fn_rotateOperator, rpcForWallet as fn_rpcForWallet, setupWallet as fn_setupWallet, tradingAddress as fn_tradingAddress, updateWalletRpc as fn_updateWalletRpc, vaultAddress as fn_vaultAddress, verifyDiskWalletForLive as fn_verifyDiskWalletForLive, walletAddress as fn_walletAddress, walletFingerprintMatches as fn_walletFingerprintMatches, walletMode as fn_walletMode, walletPollIntervalMs as fn_walletPollIntervalMs } from './exec/wallet-ops.ts';
import { ApyxStrcHedger } from './hedger.ts';
import { createKyberClient } from './kyber-client.ts';
import type { KyberClient } from './kyber-client.ts';
import { ApyxKyberChannel } from './kyber-engine.ts';
import type { KyberEngineHost } from './kyber-engine.ts';
import type { ApyxL205Coordinator } from './l205-coordinator.ts';
import type { ApyxSnapshotView } from './model.ts';
import type { ApyxOnchainVaultState, ApyxOnchainWalletState, ApyxReceiptSearches, ApyxVaultWalletFile, ApyxWalletFile, CowFinalizedFill, VaultOperatorTxAction, VaultOwnerCalldataReply, checkApproveReceipt } from './wallet.ts';

export {
  computeBuyLadderBudget,
  COW_ROLLOVER_CANCEL_REASON,
  FINALIZING_TAIL_POLL_INTERVAL_MS,
  isActiveProvisionalFill,
  isFinalizingRolloverTail,
  isPreExpiryEoaRolloverTail,
  MAX_FINALIZING_TAIL_AGE_SEC,
  MAX_FINALIZING_TAILS_PER_TIER,
} from './exec/types.ts';
export type {
  ApyxExecEngineDeps,
  ApyxExecLoopContext,
  ApyxExecStateView,
  ApyxTierPreview,
  BuyLadderBudget,
  BuyLadderScope,
  BuyLadderTierBucket,
} from './exec/types.ts';
export { formatRawUnits } from './wallet.ts';
export type { Hex } from '../mev/codec.ts';

export class ApyxExecEngine {
  readonly store: ApyxExecStore;
  readonly hedger: ApyxStrcHedger;
  private readonly dataDir: string;
  private readonly getMonitorSnapshot: () => ApyxSnapshotView;
  private readonly binance?: VenueConnector;
  private readonly binanceBinding?: AccountBinding;
  private readonly otherWallets: () => readonly string[];
  private readonly readLocalL205?: () => ReadonlyMap<string, string>;
  private readonly peerBusySymbols?: () => ReadonlySet<string>;
  private readonly l205Coordinator?: ApyxL205Coordinator;
  private unregisterL205Participant: (() => void) | null = null;
  private l205ActiveToken: symbol | null = null;
  private readonly cow: CowClient;
  private readonly kyber: KyberClient;
  private readonly kyberChannel = new ApyxKyberChannel();
  private readonly customCreateRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  private readonly fetchImpl?: FetchLike;
  private readonly rpcCooldowns = new Map<string, number>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onWakeFeed?: () => void;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly cancelGraceMs: number;
  private readonly urgentStrcTimeoutMs: number;
  private readonly autoResumeMaxAttempts: number;
  private readonly autoResumeMaxWaitMs: number;
  private readonly autoResumeBackoffMs: readonly number[];
  private readonly runtimeIntentMaxDowntimeMs: number;
  private readonly crashResumeMaxCount: number;
  private readonly crashResumeWindowMs: number;
  private readonly cowApiFreezeMs: number;
  private readonly provisionalConfirmations: number;
  private readonly loopStopCtrl = new AbortController();
  private readonly ioStopCtrl = new AbortController();
  private autoResumeAttemptCtrl: AbortController | null = null;
  private draining = false;
  private closed = false;
  private drained = false;
  private drainPromise: Promise<void> | null = null;
  private configState: { config: ApyxExecConfig; revision: number; updatedAt: number };
  private mode: ApyxExecMode = 'observe';
  private status: ApyxExecStatus = 'stopped';
  private sessionId: string | null = null;
  private sessionSeq = 0;
  private controlEpoch = 0;
  private haltReason: string | null = null;
  private blockReason: string | null = null;
  private bootRecovered = false;
  private bootRecoveryError: string | null = null;
  private bootRecoveryPromise: Promise<void> | null = null;
  private consecutiveCowErrors = 0;
  private cowApiFrozenUntil = 0;
  private cowApiFreezeReason: string | null = null;
  private vaultShortTtlUntil = 0;
  private lastRuntimeIntentHeartbeatAt = 0;
  private lastMarginPreflightAt = 0;
  private lastMarginPreflightNotional = 0;
  private lastMarginPreflightResult: { ok: boolean; reason: string | null } = { ok: true, reason: null };
  private lastTickAt = 0;
  private nextHedgeRecheckAt = 0;
  private walletEpoch = 0;
  private rotatingOperator = false;
  private receiptSearches: ApyxReceiptSearches = new Map();
  private legacyReceiptWork: Promise<void> | null = null;
  private lastAttemptedRecoveryEpoch = -1;
  private wallet: ApyxWalletFile | null = null;
  private walletError: string | null = null;
  private walletFileInvalid = false;
  private onchainWallet: ApyxOnchainWalletState | null = null;
  private onchainVault: ApyxOnchainVaultState | null = null;
  private onchainWalletError: string | null = null;
  private lastWalletPollAt = 0;
  private walletPollSeq = 0;
  private walletPollAppliedSeq = 0;
  private lastVaultCancelFailAt = 0;
  private lastVaultCancelFailEthWei: string | null = null;
  private uidCancelDispatch: Promise<void> | null = null;
  private clearUidCancelWake: (() => void) | null = null;
  private uidCancelReceiptWork: Promise<Set<number>> | null = null;
  private nextUidReceiptPollAt = 0;
  private readonly confirmedUidCancelBlocks = new Map<string, { number: number; hash: string }>();
  private readonly vaultReceiptChecks = new Map<string, ReturnType<typeof checkApproveReceipt>>();
  private lastVaultRejectRefreshAt = 0;
  private lastCowSignAlertAt = 0;
  private unverifiedLiveBuyFills: { walletEpoch: number; fills: UnverifiedLiveBuyFill[] } | null = null;
  private lastFinalizingPollEpoch = -1;
  private readonly lastFinalizingPollAt = new Map<string, number>();
  private lastManualOnchainRefresh: { epoch: number; at: number } | null = null;
  private manualOnchainRefreshInflight: { epoch: number; promise: Promise<void> } | null = null;
  private lastViewedAt = 0;
  private readonly vaultReadHistory = new Map<string, { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null; corroborated: boolean }>();
  private pendingAutoResume: {
    intent: ApyxExecRuntimeIntent;
    createdAt: number;
    attempts: number;
    nextAttemptAt: number;
    lastError: string | null;
    canceled?: boolean;
  } | null = null;
  private autoResumeView: ApyxAutoResumeView = idleAutoResumeView();
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private lastL205HedgeVersion = -1;
  private l205CheckSeq = 0;
  private l205CheckAppliedSeq = 0;
  private readonly strcSamples: { at: number; price: number; venue: string }[] = [];
  private lastSeenCrRoundId: string | null = null;
  private lastSeenCrValue: number | null = null;
  private lastCrStrcPrice: number | null = null;
  private peakApyVaultRate: number | null = null;
  private baselineApxSupply: number | null = null;
  private baselineApxSupplyAt: number | null = null;
  private readonly expiredCowLookupFailures = new Map<string, number>();
  private lastVaultPendingBlockAlertAt = 0;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private vaultTxQueue: Promise<unknown> = Promise.resolve();
  private readonly positionLocks = new Map<string, Promise<unknown>>();
  private readonly inFlightCommands = new Map<string, InFlightCommandEntry>();
  private readonly inFlightOrderSubmits = new Set<Promise<void>>();
  private readonly pendingHalts = new Set<Promise<void>>();
  private tickInflight: Promise<void> | null = null;
  private readonly eng: ExecEngineHost;

  constructor(deps: ApyxExecEngineDeps) {
    this.dataDir = deps.dataDir;
    this.getMonitorSnapshot = deps.getMonitorSnapshot;
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding && Object.freeze({ ...deps.binanceBinding });
    this.otherWallets = deps.otherWallets ?? (() => []);
    this.readLocalL205 = deps.readLocalL205;
    this.peerBusySymbols = deps.peerBusySymbols;
    this.l205Coordinator = deps.l205Coordinator;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onWakeFeed = deps.onWakeFeed;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-exec] ${line}\n`));
    this.cancelGraceMs = deps.cancelGraceMs ?? CANCEL_SETTLE_GRACE_MS;
    this.urgentStrcTimeoutMs = deps.urgentStrcTimeoutMs ?? URGENT_STRC_BOOK_TIMEOUT_MS;
    this.autoResumeMaxAttempts = deps.autoResumeMaxAttempts ?? AUTO_RESUME_MAX_ATTEMPTS;
    this.autoResumeMaxWaitMs = deps.autoResumeMaxWaitMs ?? AUTO_RESUME_MAX_WAIT_MS;
    this.autoResumeBackoffMs = deps.autoResumeBackoffMs && deps.autoResumeBackoffMs.length > 0
      ? deps.autoResumeBackoffMs
      : AUTO_RESUME_BACKOFF_MS;
    this.runtimeIntentMaxDowntimeMs = deps.runtimeIntentMaxDowntimeMs ?? APYX_RUNTIME_INTENT_MAX_DOWNTIME_MS;
    this.crashResumeMaxCount = deps.crashResumeMaxCount ?? APYX_CRASH_RESUME_MAX_COUNT;
    this.crashResumeWindowMs = deps.crashResumeWindowMs ?? APYX_CRASH_RESUME_WINDOW_MS;
    this.cowApiFreezeMs = deps.cowApiFreezeMs ?? COW_API_FREEZE_MS;
    this.provisionalConfirmations = Math.max(2, Math.trunc(deps.provisionalConfirmations ?? PROVISIONAL_MIN_CONFIRMATIONS));

    this.cow = deps.cowClient ?? createCowClient({ fetchImpl: deps.fetchImpl });
    this.kyber = deps.kyberClient ?? createKyberClient({ fetchImpl: deps.fetchImpl });
    this.customCreateRpcClient = deps.createRpcClient;
    this.fetchImpl = deps.fetchImpl;

    this.store = ApyxExecStore.openInDir(this.dataDir);
    this.configState = this.store.loadConfig(this.now);
    this.haltReason = this.store.getMeta('halt_reason');
    this.lastSeenCrRoundId = this.store.getMeta('last_cr_round_id');
    const savedCr = this.store.getMeta('last_cr_value');
    this.lastSeenCrValue = savedCr && Number.isFinite(Number(savedCr)) ? Number(savedCr) : null;
    const savedCrStrc = this.store.getMeta('last_cr_strc_price');
    this.lastCrStrcPrice = savedCrStrc && Number.isFinite(Number(savedCrStrc)) && Number(savedCrStrc) > 0 ? Number(savedCrStrc) : null;
    const savedPeakRate = this.store.getMeta('peak_apy_vault_rate');
    this.peakApyVaultRate = savedPeakRate !== null ? validSaneVaultRate(Number(savedPeakRate)) : null;
    const savedSupplyBase = this.store.getMeta('baseline_apx_supply');
    this.baselineApxSupply = savedSupplyBase && Number.isFinite(Number(savedSupplyBase)) && Number(savedSupplyBase) > 0 ? Number(savedSupplyBase) : null;
    const savedSupplyBaseAt = this.store.getMeta('baseline_apx_supply_at');
    this.baselineApxSupplyAt = savedSupplyBaseAt && Number.isFinite(Number(savedSupplyBaseAt)) ? Number(savedSupplyBaseAt) : null;

    this.hedger = new ApyxStrcHedger({
      store: this.store,
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      l205Coordinator: this.l205Coordinator,
      getStrcVenues: () => this.getMonitorSnapshot().strc.venues,
      getFundingAnnualized: () => this.getMonitorSnapshot().strc.fundingAnnualized,
      getPrimaryFundingVenue: () => this.getMonitorSnapshot().strc.primaryVenue,
      getFundingUpdatedAtMs: () => this.getMonitorSnapshot().sources.strc.at,
      now: this.now,
      sleep: this.sleep,
      onAlert: this.onAlert,
      onHaltNeeded: reason => { this.scheduleHalt(reason); },
      log: this.log,
    });

    this.eng = this.buildHost();

    if (this.l205Coordinator) {
      this.unregisterL205Participant = this.l205Coordinator.registerParticipant({
        engineId: 'cow',
        reviewPending: (key, client, remote, self) => reviewedPendingDelta(this.store, key, client, remote, self),
        accountKey: () => (this.binanceBinding ? hedgeAccountKey(this.binanceBinding) : null),
        rememberHedgeRemoteId: (key, clientId, remoteId) => this.store.rememberHedgeRemoteId(clientId, key, remoteId),
        readLedger: accountKey => {
          const base = this.hedger.readLocalSubLedger(accountKey);
          const curKey = this.binanceBinding ? hedgeAccountKey(this.binanceBinding) : null;
          const liveCowOrders = this.store.listTrackingCowOrders('live');
          const liveKyberOrders = this.store.listActiveKyberOrders('live');
          const attentionKyberOrders = this.store.listLiveAttentionKyberOrders();
          const provisionalKyberFills = this.store.listProvisionalKyberFillEvents();
          const nonZeroKyberDust = this.store.listKyberDust().filter(
            d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n,
          );
          let hasKyberPendingOnAccount = false;
          let hasUnknownKyberPendingBinding = false;
          for (const o of attentionKyberOrders) {
            if (!o.binanceAccountKey) {
              hasUnknownKyberPendingBinding = true;
              if (curKey === accountKey) hasKyberPendingOnAccount = true;
            } else if (o.binanceAccountKey === accountKey) {
              hasKyberPendingOnAccount = true;
            }
          }
          for (const fill of provisionalKyberFills) {
            const parent = this.store.getKyberOrder(fill.orderHash);
            if (parent && parent.mode !== 'live') continue;
            const bindingKey = parent?.binanceAccountKey ?? null;
            if (!bindingKey) {
              hasUnknownKyberPendingBinding = true;
              if (curKey === accountKey) hasKyberPendingOnAccount = true;
            } else if (bindingKey === accountKey) {
              hasKyberPendingOnAccount = true;
            }
          }
          for (const dust of nonZeroKyberDust) {
            const anchor = this.store.kyberDustBucketAnchor(dust.baseAsset, dust.walletAddress);
            const bindingKey = anchor?.order.mode === 'live' ? (anchor.order.binanceAccountKey ?? null) : null;
            if (anchor && anchor.order.mode !== 'live') continue;
            if (!bindingKey) {
              hasUnknownKyberPendingBinding = true;
              if (curKey === accountKey) hasKyberPendingOnAccount = true;
            } else if (bindingKey === accountKey) {
              hasKyberPendingOnAccount = true;
            }
          }
          const hasLiveTrack = hasKyberPendingOnAccount || (curKey === accountKey && (
            liveCowOrders.some(
              o => o.side === 'buy_apx' && (!o.binanceAccountKey || o.binanceAccountKey === accountKey),
            )
            || liveKyberOrders.some(
              o => o.side === 'buy' && (!o.binanceAccountKey || o.binanceAccountKey === accountKey),
            )
          ));
          const hasUnknownOrderBinding = hasUnknownKyberPendingBinding || liveCowOrders.some(
            o => o.side === 'buy_apx' && !o.binanceAccountKey,
          ) || liveKyberOrders.some(
            o => o.side === 'buy' && !o.binanceAccountKey,
          );
          return {
            ...base,
            hasUnknownBinding: base.hasUnknownBinding || hasUnknownOrderBinding,
            activeOnAccount: base.activeOnAccount || hasLiveTrack || (
              curKey === accountKey && (
                (this.mode === 'live' && (this.status === 'running' || this.status === 'paused'))
                || this.pendingAutoResume?.intent.mode === 'live'
              )
            ),
          };
        },
        isExternallyBusy: () => this.busy().length > 0,
      });
    }

    this.reloadWalletFromDisk();
    this.initAutoResumeFromDisk();
  }

  private buildHost(): ExecEngineHost {
    const self = this;
    return {
      get store() { return self.store; },
      get hedger() { return self.hedger; },
      get dataDir() { return self.dataDir; },
      get getMonitorSnapshot() { return self.getMonitorSnapshot; },
      get binance() { return self.binance; },
      get binanceBinding() { return self.binanceBinding; },
      get otherWallets() { return self.otherWallets; },
      get readLocalL205() { return self.readLocalL205; },
      get peerBusySymbols() { return self.peerBusySymbols; },
      get l205Coordinator() { return self.l205Coordinator; },
      get unregisterL205Participant() { return self.unregisterL205Participant; }, set unregisterL205Participant(v) { self.unregisterL205Participant = v; },
      get l205ActiveToken() { return self.l205ActiveToken; }, set l205ActiveToken(v) { self.l205ActiveToken = v; },
      get cow() { return self.cow; },
      get kyber() { return self.kyber; },
      get kyberChannel() { return self.kyberChannel; },
      get customCreateRpcClient() { return self.customCreateRpcClient; },
      get fetchImpl() { return self.fetchImpl; },
      get rpcCooldowns() { return self.rpcCooldowns; },
      get now() { return self.now; },
      get sleep() { return self.sleep; },
      get onWakeFeed() { return self.onWakeFeed; },
      get onAlert() { return self.onAlert; },
      get log() { return self.log; },
      get cancelGraceMs() { return self.cancelGraceMs; },
      get urgentStrcTimeoutMs() { return self.urgentStrcTimeoutMs; },
      get autoResumeMaxAttempts() { return self.autoResumeMaxAttempts; },
      get autoResumeMaxWaitMs() { return self.autoResumeMaxWaitMs; },
      get autoResumeBackoffMs() { return self.autoResumeBackoffMs; },
      get runtimeIntentMaxDowntimeMs() { return self.runtimeIntentMaxDowntimeMs; },
      get crashResumeMaxCount() { return self.crashResumeMaxCount; },
      get crashResumeWindowMs() { return self.crashResumeWindowMs; },
      get cowApiFreezeMs() { return self.cowApiFreezeMs; },
      get provisionalConfirmations() { return self.provisionalConfirmations; },
      get loopStopCtrl() { return self.loopStopCtrl; },
      get ioStopCtrl() { return self.ioStopCtrl; },
      get autoResumeAttemptCtrl() { return self.autoResumeAttemptCtrl; }, set autoResumeAttemptCtrl(v) { self.autoResumeAttemptCtrl = v; },
      get draining() { return self.draining; }, set draining(v) { self.draining = v; },
      get closed() { return self.closed; }, set closed(v) { self.closed = v; },
      get drained() { return self.drained; }, set drained(v) { self.drained = v; },
      get drainPromise() { return self.drainPromise; }, set drainPromise(v) { self.drainPromise = v; },
      get configState() { return self.configState; }, set configState(v) { self.configState = v; },
      get mode() { return self.mode; }, set mode(v) { self.mode = v; },
      get status() { return self.status; }, set status(v) { self.status = v; },
      get sessionId() { return self.sessionId; }, set sessionId(v) { self.sessionId = v; },
      get sessionSeq() { return self.sessionSeq; }, set sessionSeq(v) { self.sessionSeq = v; },
      get controlEpoch() { return self.controlEpoch; }, set controlEpoch(v) { self.controlEpoch = v; },
      get haltReason() { return self.haltReason; }, set haltReason(v) { self.haltReason = v; },
      get blockReason() { return self.blockReason; }, set blockReason(v) { self.blockReason = v; },
      get bootRecovered() { return self.bootRecovered; }, set bootRecovered(v) { self.bootRecovered = v; },
      get bootRecoveryError() { return self.bootRecoveryError; }, set bootRecoveryError(v) { self.bootRecoveryError = v; },
      get bootRecoveryPromise() { return self.bootRecoveryPromise; }, set bootRecoveryPromise(v) { self.bootRecoveryPromise = v; },
      get consecutiveCowErrors() { return self.consecutiveCowErrors; }, set consecutiveCowErrors(v) { self.consecutiveCowErrors = v; },
      get cowApiFrozenUntil() { return self.cowApiFrozenUntil; }, set cowApiFrozenUntil(v) { self.cowApiFrozenUntil = v; },
      get cowApiFreezeReason() { return self.cowApiFreezeReason; }, set cowApiFreezeReason(v) { self.cowApiFreezeReason = v; },
      get vaultShortTtlUntil() { return self.vaultShortTtlUntil; }, set vaultShortTtlUntil(v) { self.vaultShortTtlUntil = v; },
      get lastRuntimeIntentHeartbeatAt() { return self.lastRuntimeIntentHeartbeatAt; }, set lastRuntimeIntentHeartbeatAt(v) { self.lastRuntimeIntentHeartbeatAt = v; },
      get lastMarginPreflightAt() { return self.lastMarginPreflightAt; }, set lastMarginPreflightAt(v) { self.lastMarginPreflightAt = v; },
      get lastMarginPreflightNotional() { return self.lastMarginPreflightNotional; }, set lastMarginPreflightNotional(v) { self.lastMarginPreflightNotional = v; },
      get lastMarginPreflightResult() { return self.lastMarginPreflightResult; }, set lastMarginPreflightResult(v) { self.lastMarginPreflightResult = v; },
      get lastTickAt() { return self.lastTickAt; }, set lastTickAt(v) { self.lastTickAt = v; },
      get nextHedgeRecheckAt() { return self.nextHedgeRecheckAt; }, set nextHedgeRecheckAt(v) { self.nextHedgeRecheckAt = v; },
      get walletEpoch() { return self.walletEpoch; }, set walletEpoch(v) { self.walletEpoch = v; },
      get rotatingOperator() { return self.rotatingOperator; }, set rotatingOperator(v) { self.rotatingOperator = v; },
      get receiptSearches() { return self.receiptSearches; }, set receiptSearches(v) { self.receiptSearches = v; },
      get legacyReceiptWork() { return self.legacyReceiptWork; }, set legacyReceiptWork(v) { self.legacyReceiptWork = v; },
      get lastAttemptedRecoveryEpoch() { return self.lastAttemptedRecoveryEpoch; }, set lastAttemptedRecoveryEpoch(v) { self.lastAttemptedRecoveryEpoch = v; },
      get wallet() { return self.wallet; }, set wallet(v) { self.wallet = v; },
      get walletError() { return self.walletError; }, set walletError(v) { self.walletError = v; },
      get walletFileInvalid() { return self.walletFileInvalid; }, set walletFileInvalid(v) { self.walletFileInvalid = v; },
      get onchainWallet() { return self.onchainWallet; }, set onchainWallet(v) { self.onchainWallet = v; },
      get onchainVault() { return self.onchainVault; }, set onchainVault(v) { self.onchainVault = v; },
      get onchainWalletError() { return self.onchainWalletError; }, set onchainWalletError(v) { self.onchainWalletError = v; },
      get lastWalletPollAt() { return self.lastWalletPollAt; }, set lastWalletPollAt(v) { self.lastWalletPollAt = v; },
      get walletPollSeq() { return self.walletPollSeq; }, set walletPollSeq(v) { self.walletPollSeq = v; },
      get walletPollAppliedSeq() { return self.walletPollAppliedSeq; }, set walletPollAppliedSeq(v) { self.walletPollAppliedSeq = v; },
      get lastVaultCancelFailAt() { return self.lastVaultCancelFailAt; }, set lastVaultCancelFailAt(v) { self.lastVaultCancelFailAt = v; },
      get lastVaultCancelFailEthWei() { return self.lastVaultCancelFailEthWei; }, set lastVaultCancelFailEthWei(v) { self.lastVaultCancelFailEthWei = v; },
      get uidCancelDispatch() { return self.uidCancelDispatch; }, set uidCancelDispatch(v) { self.uidCancelDispatch = v; },
      get clearUidCancelWake() { return self.clearUidCancelWake; }, set clearUidCancelWake(v) { self.clearUidCancelWake = v; },
      get uidCancelReceiptWork() { return self.uidCancelReceiptWork; }, set uidCancelReceiptWork(v) { self.uidCancelReceiptWork = v; },
      get nextUidReceiptPollAt() { return self.nextUidReceiptPollAt; }, set nextUidReceiptPollAt(v) { self.nextUidReceiptPollAt = v; },
      get confirmedUidCancelBlocks() { return self.confirmedUidCancelBlocks; },
      get vaultReceiptChecks() { return self.vaultReceiptChecks; },
      get lastVaultRejectRefreshAt() { return self.lastVaultRejectRefreshAt; }, set lastVaultRejectRefreshAt(v) { self.lastVaultRejectRefreshAt = v; },
      get lastCowSignAlertAt() { return self.lastCowSignAlertAt; }, set lastCowSignAlertAt(v) { self.lastCowSignAlertAt = v; },
      get unverifiedLiveBuyFills() { return self.unverifiedLiveBuyFills; }, set unverifiedLiveBuyFills(v) { self.unverifiedLiveBuyFills = v; },
      get lastFinalizingPollEpoch() { return self.lastFinalizingPollEpoch; }, set lastFinalizingPollEpoch(v) { self.lastFinalizingPollEpoch = v; },
      get lastFinalizingPollAt() { return self.lastFinalizingPollAt; },
      get lastManualOnchainRefresh() { return self.lastManualOnchainRefresh; }, set lastManualOnchainRefresh(v) { self.lastManualOnchainRefresh = v; },
      get manualOnchainRefreshInflight() { return self.manualOnchainRefreshInflight; }, set manualOnchainRefreshInflight(v) { self.manualOnchainRefreshInflight = v; },
      get lastViewedAt() { return self.lastViewedAt; }, set lastViewedAt(v) { self.lastViewedAt = v; },
      get vaultReadHistory() { return self.vaultReadHistory; },
      get pendingAutoResume() { return self.pendingAutoResume; }, set pendingAutoResume(v) { self.pendingAutoResume = v; },
      get autoResumeView() { return self.autoResumeView; }, set autoResumeView(v) { self.autoResumeView = v; },
      get l205BlockedReason() { return self.l205BlockedReason; }, set l205BlockedReason(v) { self.l205BlockedReason = v; },
      get lastL205CheckAt() { return self.lastL205CheckAt; }, set lastL205CheckAt(v) { self.lastL205CheckAt = v; },
      get lastL205HedgeVersion() { return self.lastL205HedgeVersion; }, set lastL205HedgeVersion(v) { self.lastL205HedgeVersion = v; },
      get l205CheckSeq() { return self.l205CheckSeq; }, set l205CheckSeq(v) { self.l205CheckSeq = v; },
      get l205CheckAppliedSeq() { return self.l205CheckAppliedSeq; }, set l205CheckAppliedSeq(v) { self.l205CheckAppliedSeq = v; },
      get strcSamples() { return self.strcSamples; },
      get lastSeenCrRoundId() { return self.lastSeenCrRoundId; }, set lastSeenCrRoundId(v) { self.lastSeenCrRoundId = v; },
      get lastSeenCrValue() { return self.lastSeenCrValue; }, set lastSeenCrValue(v) { self.lastSeenCrValue = v; },
      get lastCrStrcPrice() { return self.lastCrStrcPrice; }, set lastCrStrcPrice(v) { self.lastCrStrcPrice = v; },
      get peakApyVaultRate() { return self.peakApyVaultRate; }, set peakApyVaultRate(v) { self.peakApyVaultRate = v; },
      get baselineApxSupply() { return self.baselineApxSupply; }, set baselineApxSupply(v) { self.baselineApxSupply = v; },
      get baselineApxSupplyAt() { return self.baselineApxSupplyAt; }, set baselineApxSupplyAt(v) { self.baselineApxSupplyAt = v; },
      get expiredCowLookupFailures() { return self.expiredCowLookupFailures; },
      get lastVaultPendingBlockAlertAt() { return self.lastVaultPendingBlockAlertAt; }, set lastVaultPendingBlockAlertAt(v) { self.lastVaultPendingBlockAlertAt = v; },
      get lifecycleQueue() { return self.lifecycleQueue; }, set lifecycleQueue(v) { self.lifecycleQueue = v; },
      get vaultTxQueue() { return self.vaultTxQueue; }, set vaultTxQueue(v) { self.vaultTxQueue = v; },
      get positionLocks() { return self.positionLocks; },
      get inFlightCommands() { return self.inFlightCommands; },
      get inFlightOrderSubmits() { return self.inFlightOrderSubmits; },
      get pendingHalts() { return self.pendingHalts; },
      get tickInflight() { return self.tickInflight; }, set tickInflight(v) { self.tickInflight = v; },
      getVaultReadHistory: (wallet: ApyxVaultWalletFile | null | undefined) => self.getVaultReadHistory(wallet),
      rpcForWallet: (wallet: ApyxWalletFile | null, signal: AbortSignal) => self.rpcForWallet(wallet, signal),
      l205ExternalChecks: () => self.l205ExternalChecks(),
      releaseL205ActiveClaim: () => self.releaseL205ActiveClaim(),
      currentWalletFingerprint: () => self.currentWalletFingerprint(),
      walletFingerprintMatches: (expected: ApyxExecWalletFingerprint | null) => self.walletFingerprintMatches(expected),
      persistRuntimeIntent: (desiredStatus: 'running' | 'paused', drainedAt?: number | null) => self.persistRuntimeIntent(desiredStatus, drainedAt),
      clearPendingAutoResumeAndIntent: (resetView?: boolean) => self.clearPendingAutoResumeAndIntent(resetView),
      clearLiveAutoResumeIfAny: () => self.clearLiveAutoResumeIfAny(),
      blockAutoResume: (intent: ApyxExecRuntimeIntent | null, reason: string, attempts?: number) => self.blockAutoResume(intent, reason, attempts),
      initAutoResumeFromDisk: () => self.initAutoResumeFromDisk(),
      verifyDiskWalletForLive: () => self.verifyDiskWalletForLive(),
      scheduleHalt: (reason: string) => self.scheduleHalt(reason),
      isQuoteContextValid: (tickEpoch: number, tickSessionId: string | null) => self.isQuoteContextValid(tickEpoch, tickSessionId),
      checkWalletNonceBeforeSigning: (rpc: RpcClient, sender: string, planned: number, confirmation?: unknown, options?: { excludeVaultTxHashes?: readonly string[] }) => self.checkWalletNonceBeforeSigning(rpc, sender, planned, confirmation, options),
      reloadWalletFromDisk: () => self.reloadWalletFromDisk(),
      walletMode: () => self.walletMode(),
      operatorAddress: () => self.operatorAddress(),
      tradingAddress: () => self.tradingAddress(),
      vaultAddress: () => self.vaultAddress(),
      walletAddress: () => self.walletAddress(),
      isHighFreqNeeded: () => self.isHighFreqNeeded(),
      walletPollIntervalMs: (t?: number) => self.walletPollIntervalMs(t),
      refreshOnchainNow: (signal?: AbortSignal) => self.refreshOnchainNow(signal),
      busy: () => self.busy(),
      busySymbols: () => self.busySymbols(),
      command: (requestId: string, subject: string) => self.command(requestId, subject),
      enqueueLifecycle: <T>(fn: () => Promise<T>) => self.enqueueLifecycle(fn),
      enqueueVaultTxWork: <T>(fn: () => Promise<T>) => self.enqueueVaultTxWork(fn),
      runIdempotent: <T>(operation: string, requestId: string, subject: string, payload: unknown, referenceKind: string, execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>) => self.runIdempotent(operation, requestId, subject, payload, referenceKind, execute),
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
      isFreshCommandRequest: (requestId: unknown) => self.isFreshCommandRequest(requestId),
      preemptAutoResumeForEmergency: (reason: string) => self.preemptAutoResumeForEmergency(reason),
      emergencyCancel: (input: { requestId: string; expectedSessionId?: unknown }, subject: string) => self.emergencyCancel(input, subject),
      unwindPosition: (input: {
    requestId: string;
    positionId: string;
    expectedSessionId?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string) => self.unwindPosition(input, subject),
      resetSupplyBaseline: (overrideSupply?: number | null) => self.resetSupplyBaseline(overrideSupply),
      resetVaultRatePeak: (overridePeak?: number | null) => self.resetVaultRatePeak(overridePeak),
      dismissPosition: (input: { requestId: string; positionId: string; note?: unknown; force?: unknown }, subject: string) => self.dismissPosition(input, subject),
      setupWallet: (body: unknown) => self.setupWallet(body),
      rotateOperator: (body: unknown) => self.rotateOperator(body),
      requireActiveWalletOnDisk: () => self.requireActiveWalletOnDisk(),
      updateWalletRpc: (body: unknown) => self.updateWalletRpc(body),
      resetWallet: (body: unknown) => self.resetWallet(body),
      approveToken: (input: {
    requestId: string;
    token: unknown;
    amount: unknown;
    confirmWallet: unknown;
  }, subject: string) => self.approveToken(input, subject),
      ownerCalldata: (body: unknown) => self.ownerCalldata(body),
      vaultEmergencyPause: (input: { requestId: string; confirmWallet?: unknown }, subject: string) => self.vaultEmergencyPause(input, subject),
      vaultInvalidateOrders: (input: {
    requestId: string;
    confirmWallet?: unknown;
    mode?: unknown;
    orderUids?: unknown;
  }, subject: string) => self.vaultInvalidateOrders(input, subject),
      kyberHost: (tickEpoch?: number, tickSessionId?: string | null) => self.kyberHost(tickEpoch, tickSessionId),
      cancelKyberOrders: (input: {
    requestId: string;
    confirmWallet?: unknown;
    orderHashes?: unknown;
  }, subject: string) => self.cancelKyberOrders(input, subject),
      advanceKyberNonce: (input: {
    requestId: string;
    confirmWallet?: unknown;
  }, subject: string) => self.advanceKyberNonce(input, subject),
      enqueuePositionWork: <T>(positionId: string, fn: () => Promise<T>) => self.enqueuePositionWork(positionId, fn),
      handleVaultTxFailure: (error: unknown, kind: ApyxVaultTxRecord['kind']) => self.handleVaultTxFailure(error, kind),
      executeVaultOperatorTx: (action: VaultOperatorTxAction, options: {
      reason: string;
      signal: AbortSignal;
      markDispatched?: () => void;
      throwOnError?: boolean;
      urgentGas?: boolean;
      allowAfterTipReceipt?: boolean;
      scopedCowCancel?: boolean;
    }) => self.executeVaultOperatorTx(action, options),
      loop: (context: ApyxExecLoopContext) => self.loop(context),
      tick: (signal?: AbortSignal) => self.tick(signal),
      computeAnchorForSnapshot: (snap: ApyxSnapshotView, strcLiveUsd: number | null, minCappedCr: number, nowMs: number, liveFromBinanceConnector: boolean) => self.computeAnchorForSnapshot(snap, strcLiveUsd, minCappedCr, nowMs, liveFromBinanceConnector),
      tryAutoResume: (parentSignal: AbortSignal) => self.tryAutoResume(parentSignal),
      recoverOnBoot: (signal: AbortSignal) => self.recoverOnBoot(signal),
      runRecoverOnBoot: (signal: AbortSignal, entryEpoch?: number) => self.runRecoverOnBoot(signal, entryEpoch),
      checkPositionForExecution: (pos: ApyxPositionRecord, manual?: boolean, options?: { allowReorgUnwind?: boolean }) => self.checkPositionForExecution(pos, manual, options),
      recoverConfirmedExposure: (pos: ApyxPositionRecord, signal: AbortSignal) => self.recoverConfirmedExposure(pos, signal),
      scheduleLegacyReceipts: (signal: AbortSignal) => self.scheduleLegacyReceipts(signal),
      reconcilePendingApproves: (signal: AbortSignal) => self.reconcilePendingApproves(signal),
      currentUnverifiedBuyFills: (epoch?: number) => self.currentUnverifiedBuyFills(epoch),
      recordUnverifiedLiveBuyFill: (epoch: number, tierIndex: number | null, fillInfo: CowFillResult) => self.recordUnverifiedLiveBuyFill(epoch, tierIndex, fillInfo),
      pruneVerifiedLiveBuyFills: (epoch: number, onchain: ApyxOnchainWalletState | null, refreshSucceeded: boolean) => self.pruneVerifiedLiveBuyFills(epoch, onchain, refreshSucceeded),
      hasProvenKyberCancel: (order: ApyxKyberOrderRecord) => self.hasProvenKyberCancel(order),
      reconcilePendingVaultTxs: (signal: AbortSignal, cancelWakeHashes?: ReadonlySet<string>) => self.reconcilePendingVaultTxs(signal, cancelWakeHashes),
      refreshWalletOnchainState: (signal: AbortSignal, force: boolean) => self.refreshWalletOnchainState(signal, force),
      maybeRefreshAfterVaultReject: (signal: AbortSignal) => self.maybeRefreshAfterVaultReject(signal),
      readFreshStrcBook: (maxAgeMs: number, signal: AbortSignal, options?: { timeoutMs?: number; fallbackLastBook?: boolean }) => self.readFreshStrcBook(maxAgeMs, signal, options),
      resolveFreshStrcPrice: (mode: ApyxExecMode, snap: ApyxSnapshotView, binanceBook: { bid: string; ask: string; receivedAt: number } | null, nowMs: number, maxAgeMs: number) => self.resolveFreshStrcPrice(mode, snap, binanceBook, nowMs, maxAgeMs),
      sampleStrcPrice: (snap: ApyxSnapshotView, signal: AbortSignal) => self.sampleStrcPrice(snap, signal),
      computeStrcDrops: () => self.computeStrcDrops(),
      checkRiskAndMaybeHalt: (snap: ApyxSnapshotView, strcLive: { price: number | null; fresh: boolean; ageMs: number | null; source: string }, cfg: ApyxExecConfig, signal: AbortSignal, budgetOnlyWallet?: ApyxOnchainWalletState) => self.checkRiskAndMaybeHalt(snap, strcLive, cfg, signal, budgetOnlyWallet),
      kyberDustWalletAddress: () => self.kyberDustWalletAddress(),
      kyberBuyScope: () => self.kyberBuyScope(),
      isVaultKyberGuardValid: (v: ApyxOnchainVaultState) => self.isVaultKyberGuardValid(v),
      computeMinBuyTierRequirements: (cfg: ApyxExecConfig) => self.computeMinBuyTierRequirements(cfg),
      computeMaxConcurrentBuyExposureUsdc: (cfg: ApyxExecConfig, nowSec: number, extraTierUsdc?: number, walletOverride?: ApyxOnchainWalletState | null) => self.computeMaxConcurrentBuyExposureUsdc(cfg, nowSec, extraTierUsdc, walletOverride),
      dailyLossReason: (at: number, cfg: ApyxExecConfig, mode?: ApyxExecMode) => self.dailyLossReason(at, cfg, mode),
      refreshL205Status: (signal: AbortSignal, force: boolean) => self.refreshL205Status(signal, force),
      freezeCowBuyLadder: (reason: string) => self.freezeCowBuyLadder(reason),
      reconcileTrackingCowOrders: (snap: ApyxSnapshotView, signal: AbortSignal) => self.reconcileTrackingCowOrders(snap, signal),
      effectiveHedgeRatioForSnapshot: (snap: ApyxSnapshotView, cfg: ApyxExecConfig, liveEstimatedCr: number | null) => self.effectiveHedgeRatioForSnapshot(snap, cfg, liveEstimatedCr),
      handleProvisionalReorgNegation: (order: ApyxCowOrderRecord, detail: string, signal: AbortSignal) => self.handleProvisionalReorgNegation(order, detail, signal),
      finishProvisionalReorgNegation: (order: ApyxCowOrderRecord, position: ApyxPositionRecord | null, fullReason: string, signal: AbortSignal) => self.finishProvisionalReorgNegation(order, position, fullReason, signal),
      checkProvisionalOrderReorg: (order: ApyxCowOrderRecord, contextReason: string, signal: AbortSignal) => self.checkProvisionalOrderReorg(order, contextReason, signal),
      markCowAttention: (order: ApyxCowOrderRecord, detail: string, fill?: { sold: bigint; bought: bigint }) => self.markCowAttention(order, detail, fill),
      readCowFillAt: (rpc: RpcClient, uid: string) => self.readCowFillAt(rpc, uid),
      tryReadCowFill: (order: ApyxCowOrderRecord, signal: AbortSignal) => self.tryReadCowFill(order, signal),
      verifyCowAmounts: (order: ApyxCowOrderRecord, fill: CowOrderEvidence, sold: bigint, bought: bigint, signal: AbortSignal) => self.verifyCowAmounts(order, fill, sold, bought, signal),
      applyRemoteCowOrderState: (observed: ApyxCowOrderRecord, remote: CowRemoteOrder, signal: AbortSignal, chainFill?: CowOrderEvidence) => self.applyRemoteCowOrderState(observed, remote, signal, chainFill),
      notePendingCowOrder: (order: ApyxCowOrderRecord, reason: string) => self.notePendingCowOrder(order, reason),
      reconcileCowWithoutDetails: (order: ApyxCowOrderRecord, signal: AbortSignal, reason?: string, chainFill?: CowOrderEvidence) => self.reconcileCowWithoutDetails(order, signal, reason, chainFill),
      unwindAfterSellFill: (pos: ApyxPositionRecord, signal: AbortSignal) => self.unwindAfterSellFill(pos, signal),
      tryFinalizePosition: (positionId: string, forceClose: boolean) => self.tryFinalizePosition(positionId, forceClose),
      evaluateExitPositions: (snap: ApyxSnapshotView, strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null, signal: AbortSignal, residualUnwindOnly?: boolean) => self.evaluateExitPositions(snap, strcBinanceBook, signal, residualUnwindOnly),
      submitExitSellOrderForPosition: (positionId: string, urgent: boolean, signal: AbortSignal, markDispatched?: () => void, automaticConfig?: ApyxExecConfig) => self.submitExitSellOrderForPosition(positionId, urgent, signal, markDispatched, automaticConfig),
      syncBuyLadder: (anchor: ConservativeAnchorResult, snap: ApyxSnapshotView, strcLivePrice: number | null, strcLiveSource: string, signal: AbortSignal, tickEpoch: number, tickSessionId: string | null, hedgeVersion: number, cfg: ApyxExecConfig, postFill?: PostFillWalletGuard) => self.syncBuyLadder(anchor, snap, strcLivePrice, strcLiveSource, signal, tickEpoch, tickSessionId, hedgeVersion, cfg, postFill),
      cancelAllActiveBuyOrders: (reason: string, signal: AbortSignal, waitInFlightMs?: number, options?: { urgentGas?: boolean; allowAfterTipReceipt?: boolean; cowOrder?: ApyxCowOrderRecord }) => self.cancelAllActiveBuyOrders(reason, signal, waitInFlightMs, options),
      pendingVaultCancelUids: (owner: string) => self.pendingVaultCancelUids(owner),
      hasPendingVaultCancelFor: (order: ApyxCowOrderRecord) => self.hasPendingVaultCancelFor(order),
      scheduleUidOnlyCowCancelWake: (signal: AbortSignal) => self.scheduleUidOnlyCowCancelWake(signal),
      retryUidOnlyCowCancels: (signal: AbortSignal, orderScope?: ApyxCowOrderRecord) => self.retryUidOnlyCowCancels(signal, orderScope),
      computeValidToSec: (nowSec: number, cfg: ApyxExecConfig, vault: ApyxOnchainVaultState | null, wallet: ApyxOnchainWalletState | null, overrideTtlSec?: number) => self.computeValidToSec(nowSec, cfg, vault, wallet, overrideTtlSec),
      computeOrderWindowSec: (nowSec: number, cfg: ApyxExecConfig, vault: ApyxOnchainVaultState | null, wallet: ApyxOnchainWalletState | null, overrideTtlSec?: number) => self.computeOrderWindowSec(nowSec, cfg, vault, wallet, overrideTtlSec),
      cancelOrderBatch: (orders: readonly ApyxCowOrderRecord[], reason: string, signal: AbortSignal, options?: { rolloverCancel?: boolean; urgentGas?: boolean; allowAfterTipReceipt?: boolean; cancelScope?: 'uids' | 'wallet' }) => self.cancelOrderBatch(orders, reason, signal, options),
      triggerHalt: (reason: string, cowOrder?: ApyxCowOrderRecord) => self.triggerHalt(reason, cowOrder),
      binanceExposureIssue: (positions: ApyxPositionRecord[]) => self.binanceExposureIssue(positions),
      buyGasBlockers: (wallet: ApyxOnchainWalletState, mode: ApyxWalletMode | null, minEthGas: number) => self.buyGasBlockers(wallet, mode, minEthGas),
      computeLiveBlockers: () => self.computeLiveBlockers(),
      stateView: (options?: { touch?: boolean }) => self.stateView(options),
      historyView: (options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }) => self.historyView(options),
      shutdown: () => self.shutdown(),
      drain: () => self.drain(),
      close: () => self.close(),
    };
  }

  private getVaultReadHistory(wallet: ApyxVaultWalletFile | null | undefined): { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null; corroborated: boolean } | undefined { return fn_getVaultReadHistory(this.eng, wallet); }
  private rpcForWallet(wallet: ApyxWalletFile | null, signal: AbortSignal): RpcClient { return fn_rpcForWallet(this.eng, wallet, signal); }
  private l205ExternalChecks(): { readLocalL205?: () => ReadonlyMap<string, string>; peerBusySymbols?: () => ReadonlySet<string> } { return fn_l205ExternalChecks(this.eng); }
  private releaseL205ActiveClaim(): void { return fn_releaseL205ActiveClaim(this.eng); }
  private currentWalletFingerprint(): ApyxExecWalletFingerprint | null { return fn_currentWalletFingerprint(this.eng); }
  private walletFingerprintMatches(expected: ApyxExecWalletFingerprint | null): boolean { return fn_walletFingerprintMatches(this.eng, expected); }
  private persistRuntimeIntent(desiredStatus: 'running' | 'paused', drainedAt?: number | null): void { return fn_persistRuntimeIntent(this.eng, desiredStatus, drainedAt); }
  private clearPendingAutoResumeAndIntent(resetView?: boolean): void { return fn_clearPendingAutoResumeAndIntent(this.eng, resetView); }
  private clearLiveAutoResumeIfAny(): void { return fn_clearLiveAutoResumeIfAny(this.eng); }
  private blockAutoResume(intent: ApyxExecRuntimeIntent | null, reason: string, attempts?: number): void { return fn_blockAutoResume(this.eng, intent, reason, attempts); }
  private initAutoResumeFromDisk(): void { return fn_initAutoResumeFromDisk(this.eng); }
  private verifyDiskWalletForLive(): void { return fn_verifyDiskWalletForLive(this.eng); }
  private scheduleHalt(reason: string): void { return fn_scheduleHalt(this.eng, reason); }
  private isQuoteContextValid(tickEpoch: number, tickSessionId: string | null): boolean { return fn_isQuoteContextValid(this.eng, tickEpoch, tickSessionId); }
  private checkWalletNonceBeforeSigning(rpc: RpcClient, sender: string, planned: number, confirmation?: unknown, options?: { excludeVaultTxHashes?: readonly string[] }): Promise<void> { return fn_checkWalletNonceBeforeSigning(this.eng, rpc, sender, planned, confirmation, options); }
  private reloadWalletFromDisk(): void { return fn_reloadWalletFromDisk(this.eng); }
  walletMode(): ApyxWalletMode | null { return fn_walletMode(this.eng); }
  operatorAddress(): string | null { return fn_operatorAddress(this.eng); }
  tradingAddress(): string | null { return fn_tradingAddress(this.eng); }
  vaultAddress(): string | null { return fn_vaultAddress(this.eng); }
  walletAddress(): string | null { return fn_walletAddress(this.eng); }
  isHighFreqNeeded(): boolean { return fn_isHighFreqNeeded(this.eng); }
  private walletPollIntervalMs(t?: number): number { return fn_walletPollIntervalMs(this.eng, t); }
  refreshOnchainNow(signal?: AbortSignal): Promise<{ refreshed: boolean }> { return fn_refreshOnchainNow(this.eng, signal); }
  busy(): string[] { return fn_busy(this.eng); }
  busySymbols(): ReadonlySet<string> { return fn_busySymbols(this.eng); }
  command(requestId: string, subject: string): ApyxCommandRecord | null { return fn_command(this.eng, requestId, subject); }
  reviewStrc(input: StrcReviewInput, subject: string) { return reviewFrozenStrc(this.eng, 'cow', input, subject); }
  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> { return fn_enqueueLifecycle(this.eng, fn); }
  private enqueueVaultTxWork<T>(fn: () => Promise<T>): Promise<T> { return fn_enqueueVaultTxWork(this.eng, fn); }
  private runIdempotent<T>(operation: string, requestId: string, subject: string, payload: unknown, referenceKind: string, execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>): Promise<T> { return fn_runIdempotent(this.eng, operation, requestId, subject, payload, referenceKind, execute); }
  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_saveConfig(this.eng, input, subject); }
  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<ApyxExecStateView> { return fn_start(this.eng, input, subject); }
  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_pause(this.eng, input, subject); }
  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_stop(this.eng, input, subject); }
  cancelAutoResume(): Promise<ApyxExecStateView> { return fn_cancelAutoResume(this.eng); }
  private isFreshCommandRequest(requestId: unknown): boolean { return fn_isFreshCommandRequest(this.eng, requestId); }
  private preemptAutoResumeForEmergency(reason: string): () => void { return fn_preemptAutoResumeForEmergency(this.eng, reason); }
  emergencyCancel(input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_emergencyCancel(this.eng, input, subject); }
  unwindPosition(input: {
    requestId: string;
    positionId: string;
    expectedSessionId?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<ApyxExecStateView> { return fn_unwindPosition(this.eng, input, subject); }
  resetSupplyBaseline(overrideSupply?: number | null): Promise<{
    previousSupply: number | null;
    previousAt: number | null;
    baselineSupply: number | null;
    baselineAt: number | null;
    state: ApyxExecStateView;
  }> { return fn_resetSupplyBaseline(this.eng, overrideSupply); }
  resetVaultRatePeak(overridePeak?: number | null): Promise<{
    previousPeak: number | null;
    peak: number | null;
    state: ApyxExecStateView;
  }> { return fn_resetVaultRatePeak(this.eng, overridePeak); }
  dismissPosition(input: { requestId: string; positionId: string; note?: unknown; force?: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_dismissPosition(this.eng, input, subject); }
  setupWallet(body: unknown): Promise<ApyxExecStateView> { return fn_setupWallet(this.eng, body); }
  rotateOperator(body: unknown): Promise<ApyxExecStateView> { return fn_rotateOperator(this.eng, body); }
  private requireActiveWalletOnDisk(): ApyxWalletFile { return fn_requireActiveWalletOnDisk(this.eng); }
  updateWalletRpc(body: unknown): Promise<ApyxExecStateView> { return fn_updateWalletRpc(this.eng, body); }
  resetWallet(body: unknown): Promise<ApyxExecStateView> { return fn_resetWallet(this.eng, body); }
  approveToken(input: {
    requestId: string;
    token: unknown;
    amount: unknown;
    confirmWallet: unknown;
  }, subject: string): Promise<ApyxExecStateView> { return fn_approveToken(this.eng, input, subject); }
  ownerCalldata(body: unknown): Promise<VaultOwnerCalldataReply> { return fn_ownerCalldata(this.eng, body); }
  vaultEmergencyPause(input: { requestId: string; confirmWallet?: unknown }, subject: string): Promise<ApyxExecStateView> { return fn_vaultEmergencyPause(this.eng, input, subject); }
  vaultInvalidateOrders(input: {
    requestId: string;
    confirmWallet?: unknown;
    mode?: unknown;
    orderUids?: unknown;
  }, subject: string): Promise<ApyxExecStateView> { return fn_vaultInvalidateOrders(this.eng, input, subject); }
  private kyberHost(tickEpoch?: number, tickSessionId?: string | null): KyberEngineHost { return fn_kyberHost(this.eng, tickEpoch, tickSessionId); }
  cancelKyberOrders(input: {
    requestId: string;
    confirmWallet?: unknown;
    orderHashes?: unknown;
  }, subject: string): Promise<ApyxExecStateView> { return fn_cancelKyberOrders(this.eng, input, subject); }
  advanceKyberNonce(input: {
    requestId: string;
    confirmWallet?: unknown;
  }, subject: string): Promise<ApyxExecStateView> { return fn_advanceKyberNonce(this.eng, input, subject); }
  private enqueuePositionWork<T>(positionId: string, fn: () => Promise<T>): Promise<T> { return fn_enqueuePositionWork(this.eng, positionId, fn); }
  private handleVaultTxFailure(error: unknown, kind: ApyxVaultTxRecord['kind']): string { return fn_handleVaultTxFailure(this.eng, error, kind); }
  private executeVaultOperatorTx(action: VaultOperatorTxAction, options: {
      reason: string;
      signal: AbortSignal;
      markDispatched?: () => void;
      throwOnError?: boolean;
      urgentGas?: boolean;
      allowAfterTipReceipt?: boolean;
      scopedCowCancel?: boolean;
    }): Promise<{ tx: ApyxVaultTxRecord | null; broadcastOutcome?: 'sent' | 'unknown' | 'rejected'; error?: string; errorCode?: string }> { return fn_executeVaultOperatorTx(this.eng, action, options); }
  loop(context: ApyxExecLoopContext): Promise<void> { return fn_loop(this.eng, context); }
  tick(signal?: AbortSignal): Promise<void> { return fn_tick(this.eng, signal); }
  private computeAnchorForSnapshot(snap: ApyxSnapshotView, strcLiveUsd: number | null, minCappedCr: number, nowMs: number, liveFromBinanceConnector: boolean): ConservativeAnchorResult { return fn_computeAnchorForSnapshot(this.eng, snap, strcLiveUsd, minCappedCr, nowMs, liveFromBinanceConnector); }
  private tryAutoResume(parentSignal: AbortSignal): Promise<void> { return fn_tryAutoResume(this.eng, parentSignal); }
  recoverOnBoot(signal: AbortSignal): Promise<void> { return fn_recoverOnBoot(this.eng, signal); }
  private runRecoverOnBoot(signal: AbortSignal, entryEpoch?: number): Promise<void> { return fn_runRecoverOnBoot(this.eng, signal, entryEpoch); }
  private checkPositionForExecution(pos: ApyxPositionRecord, manual?: boolean, options?: { allowReorgUnwind?: boolean }): Promise<boolean> { return fn_checkPositionForExecution(this.eng, pos, manual, options); }
  private recoverConfirmedExposure(pos: ApyxPositionRecord, signal: AbortSignal): Promise<void> { return fn_recoverConfirmedExposure(this.eng, pos, signal); }
  private scheduleLegacyReceipts(signal: AbortSignal): void { return fn_scheduleLegacyReceipts(this.eng, signal); }
  private reconcilePendingApproves(signal: AbortSignal): Promise<void> { return fn_reconcilePendingApproves(this.eng, signal); }
  private currentUnverifiedBuyFills(epoch?: number): readonly UnverifiedLiveBuyFill[] { return fn_currentUnverifiedBuyFills(this.eng, epoch); }
  private recordUnverifiedLiveBuyFill(epoch: number, tierIndex: number | null, fillInfo: CowFillResult): void { return fn_recordUnverifiedLiveBuyFill(this.eng, epoch, tierIndex, fillInfo); }
  private pruneVerifiedLiveBuyFills(epoch: number, onchain: ApyxOnchainWalletState | null, refreshSucceeded: boolean): void { return fn_pruneVerifiedLiveBuyFills(this.eng, epoch, onchain, refreshSucceeded); }
  private hasProvenKyberCancel(order: ApyxKyberOrderRecord): boolean { return fn_hasProvenKyberCancel(this.eng, order); }
  private reconcilePendingVaultTxs(signal: AbortSignal, cancelWakeHashes?: ReadonlySet<string>): Promise<Set<number>> { return fn_reconcilePendingVaultTxs(this.eng, signal, cancelWakeHashes); }
  private refreshWalletOnchainState(signal: AbortSignal, force: boolean): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState | null } | null> { return fn_refreshWalletOnchainState(this.eng, signal, force); }
  private maybeRefreshAfterVaultReject(signal: AbortSignal): Promise<void> { return fn_maybeRefreshAfterVaultReject(this.eng, signal); }
  private readFreshStrcBook(maxAgeMs: number, signal: AbortSignal, options?: { timeoutMs?: number; fallbackLastBook?: boolean }): Promise<{ bid: string; ask: string; receivedAt: number } | null> { return fn_readFreshStrcBook(this.eng, maxAgeMs, signal, options); }
  private resolveFreshStrcPrice(mode: ApyxExecMode, snap: ApyxSnapshotView, binanceBook: { bid: string; ask: string; receivedAt: number } | null, nowMs: number, maxAgeMs: number): { price: number | null; source: string; venue: string; fresh: boolean; ageMs: number | null } { return fn_resolveFreshStrcPrice(this.eng, mode, snap, binanceBook, nowMs, maxAgeMs); }
  private sampleStrcPrice(snap: ApyxSnapshotView, signal: AbortSignal): Promise<{
    price: number | null;
    source: string;
    fresh: boolean;
    ageMs: number | null;
    binanceBook: { bid: string; ask: string; receivedAt: number } | null;
  }> { return fn_sampleStrcPrice(this.eng, snap, signal); }
  private computeStrcDrops(): { drop1mPct: number | null; drop5mPct: number | null } { return fn_computeStrcDrops(this.eng); }
  private checkRiskAndMaybeHalt(snap: ApyxSnapshotView, strcLive: { price: number | null; fresh: boolean; ageMs: number | null; source: string }, cfg: ApyxExecConfig, signal: AbortSignal, budgetOnlyWallet?: ApyxOnchainWalletState): Promise<boolean> { return fn_checkRiskAndMaybeHalt(this.eng, snap, strcLive, cfg, signal, budgetOnlyWallet); }
  private kyberDustWalletAddress(): string | undefined { return fn_kyberDustWalletAddress(this.eng); }
  private kyberBuyScope(): BuyLadderScope { return fn_kyberBuyScope(this.eng); }
  private isVaultKyberGuardValid(v: ApyxOnchainVaultState): boolean { return fn_isVaultKyberGuardValid(this.eng, v); }
  private computeMinBuyTierRequirements(cfg: ApyxExecConfig): {
    hasEnabledTier: boolean;
    minCombinedUsdc: number;
    minCowUsdc: number;
    minKyberUsdc: number;
    minCombinedRaw: bigint;
    minCowRaw: bigint;
    minKyberRaw: bigint;
  } { return fn_computeMinBuyTierRequirements(this.eng, cfg); }
  private computeMaxConcurrentBuyExposureUsdc(cfg: ApyxExecConfig, nowSec: number, extraTierUsdc?: number, walletOverride?: ApyxOnchainWalletState | null): number { return fn_computeMaxConcurrentBuyExposureUsdc(this.eng, cfg, nowSec, extraTierUsdc, walletOverride); }
  private dailyLossReason(at: number, cfg: ApyxExecConfig, mode?: ApyxExecMode): string | null { return fn_dailyLossReason(this.eng, at, cfg, mode); }
  private refreshL205Status(signal: AbortSignal, force: boolean): Promise<void> { return fn_refreshL205Status(this.eng, signal, force); }
  private freezeCowBuyLadder(reason: string): void { return fn_freezeCowBuyLadder(this.eng, reason); }
  private reconcileTrackingCowOrders(snap: ApyxSnapshotView, signal: AbortSignal): Promise<{ hadAnyLiveFill: boolean; filledBuyTiers: Set<number>; erroredBuyTiers: Set<number> }> { return fn_reconcileTrackingCowOrders(this.eng, snap, signal); }
  private effectiveHedgeRatioForSnapshot(snap: ApyxSnapshotView, cfg: ApyxExecConfig, liveEstimatedCr: number | null): number { return fn_effectiveHedgeRatioForSnapshot(this.eng, snap, cfg, liveEstimatedCr); }
  private handleProvisionalReorgNegation(order: ApyxCowOrderRecord, detail: string, signal: AbortSignal): Promise<void> { return fn_handleProvisionalReorgNegation(this.eng, order, detail, signal); }
  private finishProvisionalReorgNegation(order: ApyxCowOrderRecord, position: ApyxPositionRecord | null, fullReason: string, signal: AbortSignal): Promise<void> { return fn_finishProvisionalReorgNegation(this.eng, order, position, fullReason, signal); }
  private checkProvisionalOrderReorg(order: ApyxCowOrderRecord, contextReason: string, signal: AbortSignal): Promise<'canonical' | 're_included_pending' | 'negated' | 'unknown'> { return fn_checkProvisionalOrderReorg(this.eng, order, contextReason, signal); }
  private markCowAttention(order: ApyxCowOrderRecord, detail: string, fill?: { sold: bigint; bought: bigint }): Promise<void> { return fn_markCowAttention(this.eng, order, detail, fill); }
  private readCowFillAt(rpc: RpcClient, uid: string): Promise<CowFinalizedFill> { return fn_readCowFillAt(this.eng, rpc, uid); }
  private tryReadCowFill(order: ApyxCowOrderRecord, signal: AbortSignal): Promise<CowOrderEvidence | null> { return fn_tryReadCowFill(this.eng, order, signal); }
  private verifyCowAmounts(order: ApyxCowOrderRecord, fill: CowOrderEvidence, sold: bigint, bought: bigint, signal: AbortSignal): Promise<boolean> { return fn_verifyCowAmounts(this.eng, order, fill, sold, bought, signal); }
  private applyRemoteCowOrderState(observed: ApyxCowOrderRecord, remote: CowRemoteOrder, signal: AbortSignal, chainFill?: CowOrderEvidence): Promise<CowFillResult> { return fn_applyRemoteCowOrderState(this.eng, observed, remote, signal, chainFill); }
  private notePendingCowOrder(order: ApyxCowOrderRecord, reason: string): void { return fn_notePendingCowOrder(this.eng, order, reason); }
  private reconcileCowWithoutDetails(order: ApyxCowOrderRecord, signal: AbortSignal, reason?: string, chainFill?: CowOrderEvidence): Promise<CowFillResult> { return fn_reconcileCowWithoutDetails(this.eng, order, signal, reason, chainFill); }
  private unwindAfterSellFill(pos: ApyxPositionRecord, signal: AbortSignal): Promise<void> { return fn_unwindAfterSellFill(this.eng, pos, signal); }
  private tryFinalizePosition(positionId: string, forceClose: boolean): void { return fn_tryFinalizePosition(this.eng, positionId, forceClose); }
  private evaluateExitPositions(snap: ApyxSnapshotView, strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null, signal: AbortSignal, residualUnwindOnly?: boolean): Promise<void> { return fn_evaluateExitPositions(this.eng, snap, strcBinanceBook, signal, residualUnwindOnly); }
  private submitExitSellOrderForPosition(positionId: string, urgent: boolean, signal: AbortSignal, markDispatched?: () => void, automaticConfig?: ApyxExecConfig): Promise<void> { return fn_submitExitSellOrderForPosition(this.eng, positionId, urgent, signal, markDispatched, automaticConfig); }
  private syncBuyLadder(anchor: ConservativeAnchorResult, snap: ApyxSnapshotView, strcLivePrice: number | null, strcLiveSource: string, signal: AbortSignal, tickEpoch: number, tickSessionId: string | null, hedgeVersion: number, cfg: ApyxExecConfig, postFill?: PostFillWalletGuard): Promise<void> { return fn_syncBuyLadder(this.eng, anchor, snap, strcLivePrice, strcLiveSource, signal, tickEpoch, tickSessionId, hedgeVersion, cfg, postFill); }
  private cancelAllActiveBuyOrders(reason: string, signal: AbortSignal, waitInFlightMs?: number, options?: { urgentGas?: boolean; allowAfterTipReceipt?: boolean; cowOrder?: ApyxCowOrderRecord }): Promise<void> { return fn_cancelAllActiveBuyOrders(this.eng, reason, signal, waitInFlightMs, options); }
  private pendingVaultCancelUids(owner: string): Set<string> | null { return fn_pendingVaultCancelUids(this.eng, owner); }
  private hasPendingVaultCancelFor(order: ApyxCowOrderRecord): boolean { return fn_hasPendingVaultCancelFor(this.eng, order); }
  private scheduleUidOnlyCowCancelWake(signal: AbortSignal): void { return fn_scheduleUidOnlyCowCancelWake(this.eng, signal); }
  private retryUidOnlyCowCancels(signal: AbortSignal, orderScope?: ApyxCowOrderRecord): Promise<void> { return fn_retryUidOnlyCowCancels(this.eng, signal, orderScope); }
  private computeValidToSec(nowSec: number, cfg: ApyxExecConfig, vault: ApyxOnchainVaultState | null, wallet: ApyxOnchainWalletState | null, overrideTtlSec?: number): number { return fn_computeValidToSec(this.eng, nowSec, cfg, vault, wallet, overrideTtlSec); }
  private computeOrderWindowSec(nowSec: number, cfg: ApyxExecConfig, vault: ApyxOnchainVaultState | null, wallet: ApyxOnchainWalletState | null, overrideTtlSec?: number): { validTo: number; validFrom: number; hasEstBlock: boolean; estBlockSec: number; invalidReason: string | null } { return fn_computeOrderWindowSec(this.eng, nowSec, cfg, vault, wallet, overrideTtlSec); }
  private cancelOrderBatch(orders: readonly ApyxCowOrderRecord[], reason: string, signal: AbortSignal, options?: { rolloverCancel?: boolean; urgentGas?: boolean; allowAfterTipReceipt?: boolean; cancelScope?: 'uids' | 'wallet' }): Promise<void> { return fn_cancelOrderBatch(this.eng, orders, reason, signal, options); }
  private triggerHalt(reason: string, cowOrder?: ApyxCowOrderRecord): Promise<void> { return fn_triggerHalt(this.eng, reason, cowOrder); }
  private binanceExposureIssue(positions: ApyxPositionRecord[]): string | null { return fn_binanceExposureIssue(this.eng, positions); }
  private buyGasBlockers(wallet: ApyxOnchainWalletState, mode: ApyxWalletMode | null, minEthGas: number): string[] { return fn_buyGasBlockers(this.eng, wallet, mode, minEthGas); }
  private computeLiveBlockers(): string[] { return fn_computeLiveBlockers(this.eng); }
  stateView(options?: { touch?: boolean }): ApyxExecStateView { return fn_stateView(this.eng, options); }
  overviewState() { return fn_overviewState(this.eng); }
  /** 供工作台底栏自动导入持仓使用的轻量只读摘要（单次活跃实盘持仓查询，零定价/锚价/历史计算）。 */
  heldPositionsSummary(): {
    mode: ApyxExecMode;
    activePositions: { mode: ApyxExecMode; status: ApyxPositionRecord['status']; hedgedStrcQty: string; unwoundStrcQty: string }[];
  } {
    return {
      mode: this.eng.mode,
      activePositions: this.eng.store.listActivePositions('live').map(p => ({
        mode: p.mode,
        status: p.status,
        hedgedStrcQty: p.hedgedStrcQty,
        unwoundStrcQty: p.unwoundStrcQty,
      })),
    };
  }
  /** 供平台亏损熔断读取的 [from, until) 实盘已实现净额。 */
  dailyRealized(from: number, until: number): ApyxDailyRealized { return fn_dailyRealized(this.eng, from, until); }
  historyView(options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }): {
    items: (ApyxPositionRecord & { hedges: ApyxHedgeRecord[] })[];
    nextCursor: PageCursor | null;
  } { return fn_historyView(this.eng, options); }
  automatedDedupKeys(): { txHashes: string[]; binanceOrderIds: string[] } {
    return this.store.listAutomatedDedupKeys();
  }
  shutdown(): void { return fn_shutdown(this.eng); }
  drain(): Promise<void> { return fn_drain(this.eng); }
  close(): void { return fn_close(this.eng); }
}
