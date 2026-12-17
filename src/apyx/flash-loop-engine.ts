// Apyx apyUSD 单块原子循环贷执行引擎、Binance STRCUSDT 串行对冲器与低延迟区块头调度（R3）。
// 安全铁律：
// - 冷启动一律 stopped，先执行 boot 恢复（核对未结链上交易、规范块回执与未结 Binance 对冲单），严禁自动启动实盘；
// - L095 / L212：链上交易与 Binance 对冲单发往外部前必先同步落库 inflight，落库失败绝不发单；
// - L213：链上回执须校验规范 blockHash，按钱包与原 nonce 顺序结清连续回滚熔断；
// - Bundle / PrivateTx 模式全部 Builder 拒绝时严禁滑落公开内存池（防夹子与失败 Gas）；
// - L202 / L204 / L205 / L206 / L207 / L208 全量闭环，全程零外部运行时依赖。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { anySignal } from '../any-signal.mjs';
import { addressOf, keccak256 } from '../aster/eip712.ts';
import { ContractError, type AccountBinding, type AccountSnapshot, type Instrument, type PageCursor, type Quote } from '../contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, fromUnits, isZero, min, mul, sub, units } from '../decimal.ts';
import { hexOf, isAddress, lower, quantity, selector, toQuantity, type Hex } from '../mev/codec.ts';
import { RpcError, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import { ABI_SELECTORS, decodeAddress, decodeUint256, encodeCall, encodeUint256, scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, APYX_REFERENCE, ETH_MAINNET_CHAIN_ID, MAX_RPC_HEAD_JUMP_BLOCKS, MORPHO_CORE_MARKETS, isFlashLoopRecoveryAction, vaultHeadIsCurrent } from './contracts.ts';
import {
  anchorStrcRef,
  APYX_MAX_SUPPLY_SPIKE_PCT,
  APYX_MIN_APY_TO_VAULT_RATIO,
  computeConservativeAnchor,
  evaluateStrcFundingGate,
  hedgeAccountKey,
  idleAutoResumeView,
  priceAtOffsetBps,
} from './exec-types.ts';
import { ApyxPeerOrderPendingError, computeSafeCloseShortCap, unattributedCloseOrderIssue, type ApyxL205Coordinator, type ApyxL205ParticipantLedger } from './l205-coordinator.ts';
import { submitFlashLoopTransaction, type BuilderEndpointResult, type SubmitFlashLoopTxResult } from './flash-loop-builder.ts';
import { encodeExecuteFlashLoopCall, MORPHO_LOOP_UINT256_MAX } from './flash-loop-codec.ts';
import { decodeLoopSettlement, matchesLoopReceipt, type FlashLoopReceipt as RpcTxReceipt, type LoopSettlement } from './flash-loop-receipt.ts';
import {
  buildFlashLoopOwnerCalldata,
  cleanFlashLoopWalletTemps,
  createFailoverFlashLoopRpc,
  DEFAULT_EMERGENCY_MAX_GAS_GWEI,
  flashLoopExpectedCodeHash,
  flashLoopExpectedOwner,
  flashLoopIdentityPrivateKey,
  flashLoopMarketId,
  flashLoopOperatorAddress,
  flashLoopRpcHost,
  flashLoopVaultAddress,
  isBlockStateNotFoundError,
  parseFlashLoopWalletRpc,
  parseFlashLoopWalletSetup,
  planFlashLoopOperatorTx,
  planFlashLoopSelfCancelTx,
  readFlashLoopOnchainState,
  readFlashLoopWallet,
  removeFlashLoopWallet,
  resolveFlashLoopRpcUrl,
  resolveFlashLoopRpcUrls,
  resolveFlashLoopWsRpcUrl,
  signFlashLoopOperatorTx,
  signFlashLoopSelfCancelTx,
  writeFlashLoopWallet,
  type FailoverFlashLoopRpc,
  type FlashLoopOnchainStatus,
  type FlashLoopOwnerCalldataReply,
  type FlashLoopWalletFile,
  type SerializedFlashLoopGuardConfig,
} from './flash-loop-wallet.ts';
import {
  quoteBestFlashLoopRoute,
  type DirectQuoteProvider,
  type DirectSubpathKind,
  type FlashLoopRouteCandidate,
  type FlashLoopTradeDirection,
} from './flash-loop-router.ts';
import {
  ApyxFlashLoopStore,
  type FlashLoopCommandRecord,
  type FlashLoopConfigState,
  type FlashLoopHedgeInsert,
  type FlashLoopHedgeRecord,
  type FlashLoopHedgeRole,
  type FlashLoopPositionInsert,
  type FlashLoopPositionRecord,
  type FlashLoopStats,
  type FlashLoopTxFinalityState,
  type FlashLoopTxInsert,
  type FlashLoopTxRecord,
  type FlashLoopUnlockRecord,
  type FlashLoopUnlockStatus,
} from './flash-loop-store.ts';
import {
  compareApyDiscountPct,
  computeApyFullNavMetrics,
  computeDynamicFeePlan,
  computeEmergencyStrictRepayShares,
  computeProjectedLtvPct,
  computeSafeRepaySharesFromMinOut,
  estimateAccruedMorphoDebt,
  planDeLeverageToTargetLtv,
  solveOptimalFlashLoopSize,
  estimateFlashLoopOpenNetEv,
  verifyDeLoopPostLtvInvariant,
  verifyQuotePostLtvAndDiscount,
  type CurveNgPoolState,
  type LocalCurveApyPoolBundle,
} from './flash-loop-math.ts';
import {
  createMevShareStream,
  submitMevShareBackrunBundle,
  type MevShareHintEvent,
  type MevShareStream,
  type MevShareStreamStatus,
} from './mev-share.ts';
import {
  computeApyUsdHedgeQty,
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_CONFIG,
  findFlashLoopMarketById,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  getFlashLoopMarket,
  maxBorrowForCollateral,
  maxFlashForCollateral,
  morphoLtvBps,
  MORPHO_APY_USDC_LLTV_BPS,
  parseFlashLoopRuntimeIntent,
  planFlashLoopSizing,
  resolveFlashLoopEntryPolicy,
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validateFlashLoopConfig,
  type ApyxAutoResumeView,
  type FlashLoopConfig,
  type FlashLoopEntryPolicy,
  type FlashLoopMarketKey,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopRuntimeIntent,
  type FlashLoopSizingCapReason,
  type FlashLoopSizingPlan,
  type FlashLoopStatus,
  type FlashLoopWalletFingerprint,
} from './flash-loop-types.ts';
import {
  createBlockHeadWatcher,
  type BlockHeadInfo,
  type BlockHeadWatcher,
  type BlockHeadWatcherStatus,
  type CurveSwapLogEvent,
  type WebSocketConstructor,
} from './flash-loop-watcher.ts';
import type { ApyxSnapshotView, CurvePoolMathParams } from './model.ts';
import {
  checkApproveReceipt,
  checkRotationNonce,
  createEthMainnetRpc,
  parseDecimalToRaw,
  walletWithRotatedOperator,
  type ApyxReceiptSearches,
} from './wallet.ts';

const ACTIVE_TICK_MS = 5_000;
// 金库允许实际新增债务因份额换算多出两个最小单位，档位、边际和合仓额度均须覆盖该差额。
const LIVE_DEBT_ROUNDING_RESERVE_RAW = 2n;
const ETH_SLOT_SECONDS = 12;
const IDLE_TICK_MS = 15_000;
const UNSETTLED_HEDGE_RECHECK_MS = 30_000;
const WALLET_STATE_POLL_MS = 15_000;
const L205_REFRESH_MS = 15_000;
const UNLOCK_REFRESH_MS = 60_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const STRC_MAX_STALE_MS = 20_000;
const RPC_SNAP_MAX_STALE_MS = 60_000;
const RULES_TTL_MS = 60_000;
const BINANCE_TAKER_FEE_RATE = 0.00045;
const MAX_HEDGE_ATTEMPTS = 3;
const MAX_UNWIND_ATTEMPTS = 5;
const DRAIN_WAIT_MS = 4_000;
const AUTO_RESUME_BACKOFF_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];
const AUTO_RESUME_MAX_ATTEMPTS = 30;
const AUTO_RESUME_MAX_WAIT_MS = 10 * 60_000;
const AUTO_RESUME_ATTEMPT_TIMEOUT_MS = 15_000;
const AUTO_RESUME_MAX_DOWNTIME_MS = 30 * 60_000;
const AUTO_RESUME_CRASH_WINDOW_MS = 30 * 60_000;
const AUTO_RESUME_MAX_CRASHES_IN_WINDOW = 5;
const DEFAULT_MAX_DISCOUNT_PCT = 25;
/** 截止块过后再多等的块数，之后该笔在途减险交易不再阻塞新的减险交易（与短重组孤立保护的 deadlineBlock + 2 口径一致）。 */
const EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS = 2;
const CAPPED_CR_MAX_STALE_MS = 7 * 86_400_000;
const ORACLE_ASYNC_SKEW_MS = 5 * 60_000;
const APY_VAULT_RATE_MAX_DRAWDOWN_BPS = 1;
const MAX_SANE_VAULT_RATE = 100;
export const FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS = 500;
export const FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS = 1_000;
const BUNDLE_NULL_MIN_INTERVAL_MS = 4_000;
const KEEPER_ALERT_COOLDOWN_MS = 60_000;
const COLLATERAL_RECONCILE_DUST_RAW = 10n ** 14n;
/** 两次开仓之间的冷却（一个区块），与折价深浅无关；cooldownSec 只用于 STRC 急跌后的暂停开仓。 */
const OPEN_LOOP_COOLDOWN_SEC = 12;

/** 单笔自有本金下限（loanToken 最小单位，按市场小数位精确换算：USDC 6 位、apxUSD 18 位）。 */
function minFlashLoopEquityRaw(loanDecimals: number): bigint {
  return BigInt(FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min) * 10n ** BigInt(loanDecimals);
}
const HEDGE_SLICE_THRESHOLD_USD = 10_000;
const HEDGE_SLICE_TARGET_USD = 4_000;
const HEDGE_MAX_SLICES = 5;
const GTX_MAKER_WAIT_MS = 2_000;
const GTX_CANCEL_TIMEOUT_MS = 3_000;
const MIN_AVAILABLE_MARGIN_RATIO = 0.25;
const MAX_MAINT_MARGIN_RATIO = 0.70;
const MIN_LIQUIDATION_DISTANCE_PCT = 15;
const MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES = 3;
const TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS: readonly number[] = [400, 800];
const ALIVE_HEARTBEAT_WRITE_MS = 30_000;
const DEFAULT_ETH_PRICE_USD = 2_500;
const PREVIEW_DUMMY_VAULT = '0x1111111111111111111111111111111111111111';
const PREVIEW_DUMMY_OPERATOR = '0x2222222222222222222222222222222222222222';

const ZERO_ADDR_LOWER = '0x' + '0'.repeat(40);
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));
const MORPHO_BLUE_LOWER = lower(APYX_CONTRACTS.morphoBlue);
const APX_USD_LOWER = lower(APYX_CONTRACTS.apxUsd);
const MORPHO_APY_APX_MARKET_ID_LOWER = lower(MORPHO_CORE_MARKETS[1].marketId);
const MORPHO_BORROW_TOPIC = hexOf(
  keccak256(utf8('Borrow(bytes32,address,address,address,uint256,uint256)')),
).toLowerCase();
const MORPHO_REPAY_TOPIC = hexOf(
  keccak256(utf8('Repay(bytes32,address,address,uint256,uint256)')),
).toLowerCase();
const MORPHO_WITHDRAW_COL_TOPIC = hexOf(
  keccak256(utf8('WithdrawCollateral(bytes32,address,address,address,uint256)')),
).toLowerCase();
const UNLOCK_OWNER_OF_SEL = selector('ownerOf(uint256)'); // 0x6352211e
const UNLOCK_GET_RECEIPT_SEL = selector('getReceipt(uint256)'); // 0xb63e6ac3
const UNLOCK_PREVIEW_CLAIM_SEL = selector('previewClaim(uint256)'); // 0xae648e90
const UNLOCK_IS_CLAIMABLE_SEL = selector('isClaimable(uint256)'); // 0x89610a09
const UNLOCK_RECEIPT_LOWER = lower(FLASH_LOOP_CONTRACTS.unlockReceipt);
const MORPHO_MARKET_ID_LOWER = lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);

export type FlashLoopHaltKind = 'security' | 'ops';
export type FlashLoopEmergencyPauseState = 'none' | 'pause_pending_confirmation' | 'paused';

export interface ActiveFlashLoopMarketMeta {
  marketKey: 'apyusd-usdc' | 'apyusd-apxusd';
  marketIdLower: string;
  loanTokenLower: string;
  loanSymbol: 'USDC' | 'apxUSD';
  loanDecimals: number;
  collateralDecimals: number;
  lltvBps: number;
  requiresStrcHedge: boolean;
}

export interface FlashLoopLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface ApyxFlashLoopEngineDeps {
  dataDir: string;
  getMonitorSnapshot: () => ApyxSnapshotView;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  l205Coordinator?: ApyxL205Coordinator;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  createRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  fetchImpl?: FetchLike;
  WebSocketImpl?: WebSocketConstructor;
  directQuote?: DirectQuoteProvider;
  paraswapBaseUrl?: string;
  pendleBaseUrl?: string;
  getEthPriceUsd?: () => number | null;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWakeFeed?: () => void;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  log?: (line: string) => void;
  autoResumeMaxAttempts?: number;
  autoResumeMaxWaitMs?: number;
  autoResumeBackoffMs?: readonly number[];
  autoResumeMaxDowntimeMs?: number;
  autoResumeMaxCrashesInWindow?: number;
  autoResumeCrashWindowMs?: number;
  bundleNullMinIntervalMs?: number;
  /** 减险平空终轮点差应急保护覆盖上限（bps，未指定时按 min(1000, max(normal*2, 500)) 计算，硬顶 1000）。 */
  finalUnwindMaxSpreadBps?: number;
}

export interface SerializedFlashLoopVaultState extends SerializedFlashLoopGuardConfig {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  morpho: string;
  marketId: string;
  loanToken: string;
  collateralToken: string;
  loanDecimals: number;
  collateralDecimals: number;
  lltv: string;
  remainingEquityBudget: string;
}

export interface SerializedFlashLoopPositionState {
  collateral: string;
  borrowShares: string;
  debt: string;
  oraclePrice: string;
  ltvBps: number;
  healthFactor1e4: string;
  loanBalance: string;
  collateralBalance: string;
  morphoAvailableLoan: string;
}

export interface SerializedFlashLoopOnchainStatus {
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  baseFeePerGasWei: string;
  operatorAddress: string;
  operatorNonce: number;
  operatorEthWei: string;
  vaultAddress: string;
  expectedCodeHash: string;
  codeHashActual: string | null;
  codeVerified: boolean;
  codeHashMismatch: boolean;
  codeMissing: boolean;
  stateReadUnauthorized: boolean;
  marketMatches: boolean;
  marketKey?: FlashLoopMarketKey | null;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paraswapAllowed: boolean | null;
  pendleAllowed: boolean | null;
  curveNgAllowed?: boolean | null;
  adapterAllowed?: boolean | null;
  adapterAddress?: string | null;
  vaultEthWei: string | null;
  apxBalance: string | null;
  vaultRate18: string | null;
  cappedCr1e8: string | null;
  cappedCrUpdatedAtMs: number | null;
  inlineBorrowApyPct?: number | null;
  vaultState: SerializedFlashLoopVaultState | null;
  positionState: SerializedFlashLoopPositionState | null;
  checkedAt: number;
  error: string | null;
}

export interface FlashLoopRouteCandidateView {
  routerMode: FlashLoopRouterMode;
  routerAddress: string | null;
  executable: boolean;
  ok: boolean;
  amountInRaw: string;
  expectedOutRaw: string;
  minOutRaw: string;
  netOutRaw: string;
  estimatedGas: string | null;
  routerData: Hex;
  directSubpath: DirectSubpathKind | null;
  routeSummary: string | null;
  latencyMs: number;
  error: string | null;
}

export interface FlashLoopSizingPlanView {
  ok: boolean;
  equityUsdc6: string;
  flashAmountUsdc6: string;
  totalUsdc6: string;
  estimatedApyOut18: string;
  effectiveOracleLtvBps: number;
  targetOracleLtvCapBps: number;
  projectedDebtUsdc6: string;
  projectedHf: number | null;
  cappedBy: FlashLoopSizingCapReason;
  reason: string | null;
}

export interface FlashLoopQuoteSnapshot {
  ok: boolean;
  direction: FlashLoopTradeDirection;
  inputAmountRaw: string;
  selected: FlashLoopRouteCandidateView | null;
  candidates: FlashLoopRouteCandidateView[];
  sizing?: FlashLoopSizingPlanView | null;
  reason: string | null;
  quotedAt: number;
}

export interface SerializedBlockHeadInfo {
  number: number;
  hash: string | null;
  parentHash: string | null;
  timestamp: number | null;
  baseFeePerGasWei: string | null;
}

export interface SerializedBlockHeadWatcherStatus extends Omit<BlockHeadWatcherStatus, 'lastHead'> {
  lastHead?: SerializedBlockHeadInfo | null;
}

export interface FlashLoopStateView {
  status: FlashLoopStatus;
  mode: FlashLoopMode;
  sessionId: string | null;
  revision: number;
  haltReason: string | null;
  haltKind?: FlashLoopHaltKind | null;
  emergencyPauseState?: FlashLoopEmergencyPauseState;
  lastError: string | null;
  lastBlockNumber: number | null;
  lastTickAt: number | null;
  updatedAt: number;
  config: FlashLoopConfig;
  watcher: SerializedBlockHeadWatcherStatus;
  mevShare?: MevShareStreamStatus | null;
  wallet: {
    configured: boolean;
    vaultAddress: string | null;
    operatorAddress: string | null;
    expectedOwner: string | null;
    expectedCodeHash: string | null;
    marketId: string | null;
    rpcHost: string;
    wsRpcHost: string | null;
    flashbotsIdentityAddress: string | null;
    onchain: SerializedFlashLoopOnchainStatus | null;
    pendingFinalityTxCount?: number;
    lastError: string | null;
  };
  binance: {
    configured: boolean;
    account: string | null;
    symbol: string;
    externalConflict: string | null;
  };
  morpho: {
    marketKey?: 'apyusd-usdc' | 'apyusd-apxusd';
    loanSymbol?: 'USDC' | 'apxUSD';
    requiresStrcHedge?: boolean;
    availableUsdc: number | null;
    utilization: number | null;
    borrowApy: number | null;
    oraclePrice: number | null;
    vaultRate: number | null;
  };
  anchor: {
    cappedCr: number | null;
    liveEstimatedCr: number | null;
    effectiveAnchorCr: number | null;
    offHours: boolean;
    apxSpotPrice: number | null;
    apySpotPrice: number | null;
    discountPct: number | null;
    apyNavDiscountPct?: number | null;
    realAnchorLtvCapBps: number | null;
    projectedLtvPct?: number | null;
    oracleSkewDetected?: boolean;
    vaultMaxLtvClamped?: boolean;
    activeLadderRungIndex?: number | null;
    activeLadderMinDiscountPct?: number | null;
    activeLadderMaxDebtSharePct?: number | null;
    activeLadderTargetSafeLtvPct?: number | null;
    offHoursHoldMaxSafeLtvPct?: number | null;
  };
  latestQuote: FlashLoopQuoteSnapshot | null;
  activePositions: FlashLoopPositionRecord[];
  recentTxs: FlashLoopTxRecord[];
  unlocks: FlashLoopUnlockRecord[];
  stats: FlashLoopStats;
  blockers: string[];
  autoResume?: ApyxAutoResumeView;
}

export interface FlashLoopHistoryView {
  items: FlashLoopPositionRecord[];
  txs: FlashLoopTxRecord[];
  nextCursor: string | null;
}

interface FlashLoopStrcRules {
  symbol: string;
  tickSize: string;
  qtyStep: string;
  minQty: string;
  maxQty: string;
  maxMarketQty: string;
  minNotional: string;
  fetchedAt: number;
}

interface FlashLoopHedgeOutcome {
  ok: boolean;
  filledQty: string;
  avgPrice: string | null;
  remainingQty: string;
  attentionReason: string | null;
  /** P2：单次只读瞬时失败（未发单）可延迟至下一拍巡检重试，不立即升格人工/熔断。 */
  retryable?: boolean;
}

interface OpenTxContext {
  kind: 'open';
  equityUsdcRaw: string;
  flashAmountUsdcRaw: string;
  minApyOutRaw: string;
  routerMode: FlashLoopRouterMode;
  routerAddress?: string;
  entryAnchorCr: number;
  entryVaultRate: number;
  entryVaultRate18: string;
  hedgeRatio: number;
  enableBinanceHedge: boolean;
  binanceAccountKey?: string | null;
  marketKey?: 'apyusd-usdc' | 'apyusd-apxusd';
  marketId?: string;
  loanDecimals?: number;
  preCollateralApyRaw: string;
  preDebtUsdcRaw: string;
  preBorrowSharesRaw: string;
  preLoanBalanceRaw?: string;
  pendingReceipt?: { blockHash?: string; openHedgeHoldPositionId?: string; openHedgeQty?: string; openUnwoundHedgeQty?: string };
}

interface DeLoopTxContext {
  kind: 'deloop';
  positionId: string | null;
  targetPositionIds: string[];
  closeAll: boolean;
  urgent?: boolean;
  repaySharesRaw: string;
  withdrawApyRaw: string;
  minUsdcOutRaw: string;
  routerMode: FlashLoopRouterMode;
  routerAddress?: string;
  enableBinanceHedge: boolean;
  marketId?: string;
  loanDecimals?: number;
  bundleEndBlock?: number;
  preCollateralApyRaw: string;
  preDebtUsdcRaw: string;
  preBorrowSharesRaw: string;
}

interface OperatorRepayTxContext {
  kind: 'operator_repay';
  repayAssetsRaw: string;
  repaySharesRaw: string;
  maxAssetsInRaw: string;
  marketId?: string;
  loanDecimals?: number;
  bundleEndBlock?: number;
  preDebtUsdcRaw: string;
  preBorrowSharesRaw: string;
  maxFeePerGasWei?: string;
  maxPriorityFeePerGasWei?: string;
  rbfForTxId?: string;
  rbfAttempt?: number;
  isSelfCancel?: boolean;
}

interface EmergencyPauseTxContext {
  kind: 'emergency_pause';
  bundleEndBlock?: number;
  maxFeePerGasWei?: string;
  maxPriorityFeePerGasWei?: string;
  rbfForTxId?: string;
  rbfAttempt?: number;
}

interface ReorgPositionSnapshot {
  positionId: string;
  prevStatus: FlashLoopPositionRecord['status'];
  prevClosedCollateralApyRaw: string;
  prevRepaidDebtUsdcRaw: string;
  prevBorrowSharesRaw: string;
  prevCloseTxHash: string | null;
  prevRealizedPnlUsdc: number | null;
  prevClosedAt: number | null;
  prevAttentionReason: string | null;
  prevCollateralSaleHold?: string | null;
  appliedSwapUsdcRaw?: string;
  appliedWithdrawnApyRaw?: string;
  appliedRepaidUsdcRaw?: string;
}

/** 区分安全完整性类异常（须触发 security 熔断并禁止 Keeper 自动签名）与普通运维类对冲失败（触发 ops 熔断，允许 Keeper 减险）。 */
function isSecurityAttentionReason(reason: string | null): boolean {
  if (!reason) return true;
  return /重组|强平|链上抵押异常减少|实际出售抵押品|账户.*不一致|缺少原.*账户|账户校验失败|UID|归属|篡改|吊销|L207|codeHash|落库失败|operator|owner/i.test(reason);
}

interface RpcReceiptLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  removed?: unknown;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter(k => rec[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${stableJson(payload)}`).digest('hex');
}

function rejectionCodeOf(error: ContractError): TradeRequestRejectionCode {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 96) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的会话编号 expectedSessionId');
  }
  return raw.trim();
}

function weightedAvg(prevQty: string, prevAvg: string | null, addQty: string, addAvg: string): string {
  if (isZero(addQty)) return prevAvg ?? addAvg;
  if (isZero(prevQty) || !prevAvg) return addAvg;
  const total = add(prevQty, addQty);
  const sum = add(mul(prevQty, prevAvg), mul(addQty, addAvg));
  const val = Number(sum) / Number(total);
  return Number.isFinite(val) ? val.toFixed(4) : addAvg;
}

function makeClientOrderId(role: FlashLoopHedgeRole, attempt: number): string {
  const tag = role === 'hedge' ? 'h' : 'u';
  return `fl-${tag}${attempt}-${randomBytes(5).toString('hex')}`;
}

function clampPriorityFeeForCap(tipWei: bigint, baseFeeWei: bigint, maxGasWeiCap: bigint): bigint {
  if (maxGasWeiCap <= 0n) return tipWei;
  const safeBase = (baseFeeWei * 9n + 7n) / 8n;
  const maxRoom = maxGasWeiCap > safeBase
    ? maxGasWeiCap - safeBase
    : (maxGasWeiCap > baseFeeWei ? maxGasWeiCap - baseFeeWei : 0n);
  return tipWei > maxRoom ? maxRoom : tipWei;
}

// 仅绑定会改变开仓额度或回执对账基准的值。区块、预言机和计息时点在报价后动态复核。
function openingBasis(status: FlashLoopOnchainStatus | null) {
  const vault = status?.vaultState;
  const position = status?.positionState;
  if (!vault || !position) return null;
  return {
    marketId: vault.marketId,
    paused: vault.paused,
    maxTotalDebt: vault.maxTotalDebt,
    maxDebtIncreasePerTx: vault.maxDebtIncreasePerTx,
    maxEquityPerTx: vault.maxEquityPerTx,
    remainingEquityBudget: vault.remainingEquityBudget,
    maxLtvBps: vault.maxLtvBps,
    maxBuyPrice: vault.maxBuyPrice,
    maxBribeWei: vault.maxBribeWei,
    collateral: position.collateral,
    debt: position.debt,
    borrowShares: position.borrowShares,
    loanBalance: position.loanBalance,
  };
}

function serializeOnchainStatus(status: FlashLoopOnchainStatus | null): SerializedFlashLoopOnchainStatus | null {
  if (!status) return null;
  const vs = status.vaultState;
  const ps = status.positionState;
  return {
    chainId: status.chainId,
    blockNumber: status.blockNumber,
    blockTimestamp: status.blockTimestamp,
    baseFeePerGasWei: status.baseFeePerGasWei,
    operatorAddress: status.operatorAddress,
    operatorNonce: status.operatorNonce,
    operatorEthWei: status.operatorEthWei,
    vaultAddress: status.vaultAddress,
    expectedCodeHash: status.expectedCodeHash,
    codeHashActual: status.codeHashActual,
    codeVerified: status.codeVerified,
    codeHashMismatch: status.codeHashMismatch,
    codeMissing: status.codeMissing,
    stateReadUnauthorized: status.stateReadUnauthorized,
    marketMatches: status.marketMatches,
    ...(status.marketKey !== undefined ? { marketKey: status.marketKey } : {}),
    operatorMatches: status.operatorMatches,
    ownerSeparationOk: status.ownerSeparationOk,
    paraswapAllowed: status.paraswapAllowed,
    pendleAllowed: status.pendleAllowed,
    ...(status.curveNgAllowed !== undefined ? { curveNgAllowed: status.curveNgAllowed } : {}),
    ...(status.adapterAllowed !== undefined ? { adapterAllowed: status.adapterAllowed } : {}),
    ...(status.adapterAddress !== undefined ? { adapterAddress: status.adapterAddress } : {}),
    vaultEthWei: status.vaultEthWei,
    apxBalance: status.apxBalance,
    vaultRate18: status.vaultRate18,
    cappedCr1e8: status.cappedCr1e8,
    cappedCrUpdatedAtMs: status.cappedCrUpdatedAtMs,
    ...(status.inlineBorrowApyPct !== undefined ? { inlineBorrowApyPct: status.inlineBorrowApyPct } : {}),
    vaultState: vs ? {
      owner: vs.owner,
      pendingOwner: vs.pendingOwner,
      operator: vs.operator,
      paused: vs.paused,
      morpho: vs.morpho,
      marketId: vs.marketId,
      loanToken: vs.loanToken,
      collateralToken: vs.collateralToken,
      loanDecimals: vs.loanDecimals,
      collateralDecimals: vs.collateralDecimals,
      lltv: vs.lltv.toString(),
      maxBuyPrice: vs.maxBuyPrice.toString(),
      minSellPrice: vs.minSellPrice.toString(),
      emergencyMinSellPrice: vs.emergencyMinSellPrice.toString(),
      maxLtvBps: vs.maxLtvBps,
      emergencyLtvBps: vs.emergencyLtvBps,
      maxTotalDebt: vs.maxTotalDebt.toString(),
      maxDebtIncreasePerTx: vs.maxDebtIncreasePerTx.toString(),
      maxEquityPerTx: vs.maxEquityPerTx.toString(),
      maxEquityTopUpPerTx: vs.maxEquityTopUpPerTx.toString(),
      remainingEquityBudget: vs.remainingEquityBudget.toString(),
      maxBribeWei: vs.maxBribeWei.toString(),
      allowOperatorDeLoop: vs.allowOperatorDeLoop,
    } : null,
    positionState: ps ? {
      collateral: ps.collateral.toString(),
      borrowShares: ps.borrowShares.toString(),
      debt: ps.debt.toString(),
      oraclePrice: ps.oraclePrice.toString(),
      ltvBps: ps.ltvBps > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ps.ltvBps),
      healthFactor1e4: ps.healthFactor1e4.toString(),
      loanBalance: ps.loanBalance.toString(),
      collateralBalance: ps.collateralBalance.toString(),
      morphoAvailableLoan: ps.morphoAvailableLoan.toString(),
    } : null,
    checkedAt: status.checkedAt,
    error: status.error,
  };
}

function serializeCandidate(cand: FlashLoopRouteCandidate): FlashLoopRouteCandidateView {
  return {
    routerMode: cand.routerMode,
    routerAddress: cand.routerAddress,
    executable: cand.executable,
    ok: cand.ok,
    amountInRaw: cand.amountInRaw.toString(),
    expectedOutRaw: cand.expectedOutRaw.toString(),
    minOutRaw: cand.minOutRaw.toString(),
    netOutRaw: cand.netOutRaw.toString(),
    estimatedGas: cand.estimatedGas !== null ? cand.estimatedGas.toString() : null,
    routerData: cand.routerData,
    directSubpath: cand.directSubpath,
    routeSummary: cand.routeSummary,
    latencyMs: cand.latencyMs,
    error: cand.error,
  };
}

function serializeSizing(plan: FlashLoopSizingPlan | null): FlashLoopSizingPlanView | null {
  if (!plan) return null;
  return {
    ok: plan.ok,
    equityUsdc6: plan.equityUsdc6.toString(),
    flashAmountUsdc6: plan.flashAmountUsdc6.toString(),
    totalUsdc6: plan.totalUsdc6.toString(),
    estimatedApyOut18: plan.estimatedApyOut18.toString(),
    effectiveOracleLtvBps: plan.effectiveOracleLtvBps,
    targetOracleLtvCapBps: plan.targetOracleLtvCapBps,
    projectedDebtUsdc6: plan.projectedDebtUsdc6.toString(),
    projectedHf: plan.projectedHf,
    cappedBy: plan.cappedBy,
    reason: plan.reason,
  };
}

function serializeWatcherStatus(status: BlockHeadWatcherStatus): SerializedBlockHeadWatcherStatus {
  const { lastHead, ...rest } = status;
  if (lastHead === undefined) return rest;
  if (lastHead === null) return { ...rest, lastHead: null };
  return {
    ...rest,
    lastHead: {
      number: lastHead.number,
      hash: lastHead.hash,
      parentHash: lastHead.parentHash,
      timestamp: lastHead.timestamp,
      baseFeePerGasWei: lastHead.baseFeePerGasWei !== null ? lastHead.baseFeePerGasWei.toString() : null,
    },
  };
}

function idleWatcherStatus(wsConfigured: boolean): BlockHeadWatcherStatus {
  return {
    state: 'stopped',
    wsConfigured,
    wsConnected: false,
    fallbackPolling: false,
    lastBlockNumber: null,
    lastBlockAt: null,
    lastSource: null,
    reconnectAttempts: 0,
    lastError: null,
  };
}

function toCurveNgPoolState(
  math: CurvePoolMathParams | null | undefined,
  rates: readonly [bigint, bigint],
): CurveNgPoolState | null {
  if (!math || !math.amp || !math.feeRaw || !math.baseBalanceRaw || !math.quoteBalanceRaw) return null;
  try {
    const amp = BigInt(math.amp);
    const fee = BigInt(math.feeRaw);
    const b0 = BigInt(math.baseBalanceRaw);
    const b1 = BigInt(math.quoteBalanceRaw);
    const offpeg = math.offpegFeeMultiplierRaw ? BigInt(math.offpegFeeMultiplierRaw) : undefined;
    if (amp <= 0n || fee < 0n || b0 <= 0n || b1 <= 0n) return null;
    return {
      amp,
      fee,
      ...(offpeg !== undefined ? { offpegFeeMultiplier: offpeg } : {}),
      balances: [b0, b1],
      rates,
    };
  } catch {
    return null;
  }
}

function buildLocalCurvePoolBundle(
  snap: ApyxSnapshotView,
  vaultRate18: bigint,
  marketKey: FlashLoopMarketKey,
): LocalCurveApyPoolBundle | null {
  if (vaultRate18 <= 0n) return null;
  // Curve apyUSD/apxUSD: coin0 = apyUSD (18d, stored_rate = vaultRate18), coin1 = apxUSD (18d, 1e18)
  const apyApxPool = toCurveNgPoolState(snap.curves.apyApx.math, [vaultRate18, 10n ** 18n]);
  if (!apyApxPool) return null;
  if (marketKey === 'apyusd-apxusd') {
    return { apyApxPool, vaultRate18 };
  }
  // Curve apxUSD/USDC: coin0 = apxUSD (18d, 1e18), coin1 = USDC (6d, 1e30)
  const apxUsdcPool = toCurveNgPoolState(snap.curves.apxUsdc.math, [10n ** 18n, 10n ** 30n]);
  if (!apxUsdcPool) return null;
  return { apxUsdcPool, apyApxPool, vaultRate18 };
}

/**
 * Morpho Blue EventsLib.sol:
 * event Repay(Id indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)
 * -> topics[1]=id, topics[2]=caller, topics[3]=onBehalf; data word0=assets, word1=shares
 */
export function parseReceiptMorphoRepayEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_REPAY_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[3] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[3])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[3], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 0);
      const shares = decodeUint256(log.data, 1);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

/**
 * Morpho Blue EventsLib.sol:
 * event WithdrawCollateral(Id indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets)
 * -> topics[1]=id, topics[2]=onBehalf, topics[3]=receiver; data word0=caller, word1=assets
 */
export function parseReceiptMorphoWithdrawCollateralEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): bigint | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_WITHDRAW_COL_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[2] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[2])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      totalAssets += assets;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? totalAssets : null;
}

/**
 * Morpho Blue EventsLib.sol:
 * event Borrow(Id indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)
 * -> topics[1]=id, topics[2]=onBehalf, topics[3]=receiver; data word0=caller, word1=assets, word2=shares
 */
export function parseReceiptMorphoBorrowEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_BORROW_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[2] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[2])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{192,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      const shares = decodeUint256(log.data, 2);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

function needsLoopSettlement(tx: FlashLoopTxRecord): boolean {
  if (tx.kind === 'open' || tx.kind === 'deloop') return true;
  return tx.kind === 'operator_repay' && !(tx.contextJson && (JSON.parse(tx.contextJson) as OperatorRepayTxContext).isSelfCancel);
}

const pendingLoopEvidence = '规范回执的金库或 Morpho 日志不完整，等待原交易补证';
const workingHedgeReceipt = '交易所返回非终态回执，进入查证';
const waitingGtxReceipt = 'GTX Maker 挂单等待中';
function hasWorkingHedgeEvidence(order: FlashLoopHedgeRecord): boolean {
  return order.remoteId !== null || !isZero(order.filledQty) || order.error === workingHedgeReceipt || order.error === waitingGtxReceipt
    || order.error === '随持仓人工核实归档' || order.error?.endsWith('（随持仓人工核实归档）') === true
    || (order.status === 'inflight' && order.ackAt !== null);
}
function manualShortCloseReason(pos: FlashLoopPositionRecord): string {
  return `已请求仅平空单，账面净空 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)} STRC，请核对剩余对冲及链上仓位`;
}
function cumulativeUnwindForCollateral(pos: FlashLoopPositionRecord, closed: bigint): string {
  const collateral = BigInt(pos.collateralApyRaw);
  if (closed >= collateral) return pos.hedgeQty;
  const opened = units(pos.hedgeQty);
  return fromUnits(opened - opened * (collateral - closed) / collateral);
}

function saleUnwindTarget(pos: FlashLoopPositionRecord): string {
  return `${pos.id}:${pos.closedCollateralApyRaw}/${pos.collateralApyRaw}`;
}

function partialSaleRemainder(pos: FlashLoopPositionRecord, remaining: string, rules: FlashLoopStrcRules | null): boolean {
  return !!rules && BigInt(pos.closedCollateralApyRaw) < BigInt(pos.collateralApyRaw)
    && cmp(floorToStep(remaining, rules.qtyStep), rules.minQty) < 0;
}

function unverifiedTip(tx: FlashLoopTxRecord): boolean {
  if (!needsLoopSettlement(tx)) return false;
  let ctx: { receiptEvidenceVersion?: number; collateralSpentRaw?: string | null; pendingReceipt?: unknown } | null;
  try { ctx = tx.contextJson ? JSON.parse(tx.contextJson) : null; } catch { return true; }
  return tx.error === pendingLoopEvidence || tx.error === '交易良性重组后规范金库或 Morpho 日志不完整，保留原账等待补证'
    || Boolean(ctx?.pendingReceipt) || ctx?.receiptEvidenceVersion !== 1 || (tx.kind === 'deloop' && ctx.collateralSpentRaw === null);
}

function verifiedReceiptContext(ctx: object | null, proof: LoopSettlement): string {
  const complete: Record<string, unknown> = { ...ctx, receiptEvidenceVersion: 1 };
  if (proof.kind === 'open') {
    complete.actualEquityRaw = proof.equity.toString();
    complete.borrowedAssetsRaw = proof.debt.toString();
    complete.borrowedSharesRaw = proof.shares.toString();
    complete.suppliedCollateralRaw = proof.collateral.toString();
  } else {
    complete.repaidAssetsRaw = proof.assets.toString();
    complete.repaidSharesRaw = proof.shares.toString();
    if (proof.kind === 'deloop') {
      complete.withdrawnCollateralRaw = proof.withdrawn.toString();
      complete.collateralSpentRaw = proof.spent?.toString() ?? null;
      complete.swapProceedsRaw = proof.proceeds.toString();
    }
  }
  delete complete.pendingReceipt;
  return JSON.stringify(complete);
}

interface SaleAllocation {
  positionId: string;
  previousHash: string | null;
  previousClosed: string;
  withdrawn: string;
  proceeds: string;
  repaid: string;
}

function saleReceiptContext(ctx: object | null, proof: LoopSettlement, blockHash: string, applied: ReorgPositionSnapshot[]): string {
  const allocations: SaleAllocation[] = applied.map(s => ({
    positionId: s.positionId, previousHash: s.prevCloseTxHash, previousClosed: s.prevClosedCollateralApyRaw,
    withdrawn: s.appliedWithdrawnApyRaw!, proceeds: s.appliedSwapUsdcRaw!, repaid: s.appliedRepaidUsdcRaw!,
  }));
  return verifiedReceiptContext({ ...ctx, saleAllocationBlock: blockHash, allocations }, proof);
}

function rawAmount(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}$/.test(value);
}

function repaymentAllocations(snapshots: ReorgPositionSnapshot[], assets: bigint, shares: bigint): Array<{ assets: bigint; shares: bigint }> {
  const total = snapshots.reduce((sum, s) => sum + BigInt(s.prevBorrowSharesRaw), 0n);
  if (total === 0n) return snapshots.map(() => ({ assets: 0n, shares: 0n }));
  let cumulative = 0n;
  return snapshots.map(s => {
    const previous = cumulative;
    cumulative += BigInt(s.prevBorrowSharesRaw);
    return {
      assets: assets * cumulative / total - assets * previous / total,
      shares: shares * cumulative / total - shares * previous / total,
    };
  });
}

function completeSettlement(proof: LoopSettlement | null): boolean {
  return proof !== null && (proof.kind !== 'deloop' || proof.spent !== null);
}

function collateralSaleIssue(sale: Extract<LoopSettlement, { kind: 'deloop' }>): string | null {
  if (sale.spent === sale.withdrawn) return null;
  const spent = sale.spent === null ? '待核实' : `${sale.spent} 原始单位`;
  return `Morpho 撤押 ${sale.withdrawn} 原始单位，金库实际出售抵押品 ${spent}。请核对剩余 apyUSD 和 STRC 对冲`;
}

function extractReplacementTxHash(detail?: string | null): string | null {
  if (!detail) return null;
  const m = detail.match(/0x[0-9a-fA-F]{64}/);
  return m ? m[0].toLowerCase() : null;
}

function isDeterministicContractRevert(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  const msg = err.message.toLowerCase();
  if (/\b(timeout|timed out|rate.?limit|too many requests|429|500|502|503|504|pruned|missing trie node|header not found|state not available|temporarily unavailable|internal error|service unavailable|limit exceeded)\b/.test(msg)) {
    return false;
  }
  if (err.code === 3) return true;
  if (/\b(execution reverted|nonexistent|invalid token|owner query for nonexistent|erc721nonexistenttoken|erc721: invalid token id)\b/.test(msg)) {
    return true;
  }
  return false;
}

function parseHexBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try { return quantity(value); } catch { return null; }
}

/**
 * 区分 Binance 发单前只读接口（account / instrument / quote / balance）的瞬时网络/限流故障与确定性风控/权限冲突：
 * - 仅瞬时只读故障允许在有界次数内重试并留待下拍恢复；
 * - 账户不匹配、L205 冲突、外部多/空仓、挂单冲突、保证金不足、权限拒绝等确定性问题一律立即 fail-closed 升级。
 */
function isTransientBinanceReadError(error: unknown): boolean {
  const msg = sanitizeFlashLoopError(error);
  const lowerMsg = msg.toLowerCase();
  if (
    /未配置|真实账户与原绑定不一致|原账户|账户绑定|账户身份|无法归属|外部.*多头|外部.*空仓|超出.*账本|低于.*账本|不一致|adl|漂移|平空累计|账户不明|未核清|l205 冲突|保证金|强平距离|禁止|unauthorized|forbidden|permission|invalid api|signature|401|403/i.test(msg)
  ) {
    return false;
  }
  if (error instanceof VenueError) {
    if (error.kind === 'rejected' || error.kind === 'not-sent') return false;
    return error.kind === 'read-failed' || error.kind === 'uncertain';
  }
  return /读取失败|busy_inflight|忙|超时|盘口已过期|盘口不完整|timeout|timed out|etimedout|econnreset|econnrefused|eai_again|epipe|fetch failed|socket hang up|network|http 5\d\d|http 429|\b(429|500|502|503|504)\b|temporarily unavailable|service unavailable|rate.?limit|too many requests|bad gateway|gateway timeout/i.test(lowerMsg);
}

/** 轻量信号转发代理：复用持久化 failover RPC 客户端保留端点冷却与高水位，同时响应单次调用的独立中止信号（零 AbortSignal.any，L206），并保留 broadcastRawTransaction 多节点广播契约。 */
function wrapRpcWithAbortSignal(rpc: RpcClient | FailoverFlashLoopRpc, signal: AbortSignal): RpcClient {
  const raceAbort = <T>(op: () => Promise<T>): Promise<T> => {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('请求已中止', 'AbortError'));
    }
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('请求已中止', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([op(), abortPromise]).finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    });
  };
  const failover = rpc as Partial<FailoverFlashLoopRpc>;
  const wrapped: RpcClient & Partial<Pick<FailoverFlashLoopRpc, 'broadcastRawTransaction'>> = {
    request: (method, params, timeoutMs) => raceAbort(() => rpc.request(method, params, timeoutMs)),
    batch: (calls, timeoutMs) => raceAbort(() => rpc.batch(calls, timeoutMs)),
  };
  if (typeof failover.broadcastRawTransaction === 'function') {
    wrapped.broadcastRawTransaction = (rawTx, txHash, timeoutMs) =>
      raceAbort(() => failover.broadcastRawTransaction!(rawTx, txHash, timeoutMs));
  }
  return wrapped;
}

/**
 * 专用 Binance STRCUSDT 串行对冲执行器（服务于 ApyxFlashLoopStore）。
 * 严守 L039 / L084 / L091 / L092 / L093 / L095 / L205 / L212（对齐 hedger.ts 账户归属、UID 强验、verifyBeforeSend、ADL 处置与 signal.aborted 防护）。
 */
export class FlashLoopStrcHedger {
  private readonly store: ApyxFlashLoopStore;
  private readonly binance?: VenueConnector;
  private readonly binding?: AccountBinding;
  private readonly l205Coordinator?: ApyxL205Coordinator;
  private readonly readSelfLedger?: (accountKey: string) => ApyxL205ParticipantLedger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly onHaltNeeded?: (reason: string, kind?: FlashLoopHaltKind) => void;
  private readonly log: (line: string) => void;
  private readonly finalUnwindMaxSpreadBps?: number;

  private queueTail: Promise<unknown> = Promise.resolve();
  private inflightCount = 0;
  private cachedRules: FlashLoopStrcRules | null = null;
  private lastQuote: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;
  private readonly transientPreflightFailures = new Map<string, number>();

  constructor(deps: {
    store: ApyxFlashLoopStore;
    binance?: VenueConnector;
    binanceBinding?: AccountBinding;
    l205Coordinator?: ApyxL205Coordinator;
    readSelfLedger?: (accountKey: string) => ApyxL205ParticipantLedger;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
    onHaltNeeded?: (reason: string, kind?: FlashLoopHaltKind) => void;
    log?: (line: string) => void;
    finalUnwindMaxSpreadBps?: number;
  }) {
    this.store = deps.store;
    this.binance = deps.binance;
    this.binding = deps.binanceBinding;
    this.l205Coordinator = deps.l205Coordinator;
    this.readSelfLedger = deps.readSelfLedger;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onAlert = deps.onAlert;
    this.onHaltNeeded = deps.onHaltNeeded;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-fl-hedger] ${line}\n`));
    this.finalUnwindMaxSpreadBps = deps.finalUnwindMaxSpreadBps !== undefined
      && Number.isFinite(deps.finalUnwindMaxSpreadBps)
      && deps.finalUnwindMaxSpreadBps > 0
      ? Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.round(deps.finalUnwindMaxSpreadBps))
      : undefined;
  }

  configured(): boolean {
    return Boolean(this.binance && this.binding);
  }

  accountId(): string | null {
    return this.binding?.accountId ?? null;
  }

  accountKey(): string | null {
    return hedgeAccountKey(this.binding);
  }

  activeInFlightCount(): number {
    return this.inflightCount;
  }

  lastRules(): FlashLoopStrcRules | null {
    return this.cachedRules;
  }

  lastBook(): { bid: string; ask: string; spreadBps: number; receivedAt: number } | null {
    return this.lastQuote;
  }

  /** P1-6：核对实盘持仓及名下 STRC 委托的原 Binance 账户归属（对齐 hedger.ts）。 */
  accountIssue(pos: FlashLoopPositionRecord): string | null {
    if (pos.mode !== 'live') return null;
    const currentKey = hedgeAccountKey(this.binding);
    if (!currentKey) return '未配置 Binance 执行账户，无法执行循环贷 STRCUSDT 对冲/平空';
    if (!pos.binanceAccountKey) return '循环贷持仓缺少原 Binance 账户绑定，须人工核对';
    if (pos.binanceAccountKey !== currentKey) return '当前 Binance 账户或模式与循环贷持仓原绑定不一致';
    const history = this.store.listHedgesByPosition(pos.id);
    if (history.some(h => h.mode !== 'live' || (
      h.binanceAccountKey !== pos.binanceAccountKey
      && (h.status === 'unknown' || h.status === 'inflight' || !isZero(h.filledQty))
    ))) {
      return '循环贷持仓的已成交或在途 STRC 委托缺少一致的原账户证据，须人工核对';
    }
    return null;
  }

  /** P1-6：发单与查证前强校验 Binance 返回的真实账户 UID，杜绝跨账户错配。 */
  async readBoundAccount(signal: AbortSignal): Promise<AccountSnapshot> {
    if (!this.binding || !this.binance) throw new Error('未配置 Binance 执行账户');
    const account = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    if (account.venue !== 'binance' || account.accountId !== this.binding.accountId) {
      throw new Error('Binance 返回的真实账户与原绑定不一致');
    }
    this.recordOpenOrderEvidence(account);
    this.l205Coordinator?.rememberAccountOpenOrders(this.accountKey()!, account.openOrders, 'flash_loop');
    return account;
  }

  private recordOpenOrderEvidence(account: AccountSnapshot | null): void {
    if (account?.venue !== 'binance' || account.accountId !== this.binding?.accountId) return;
    for (const open of account.openOrders) {
      if (open.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL || !open.clientOrderId) continue;
      this.store.rememberHedgeRemoteId(this.accountKey()!, open.clientOrderId, open.remoteId);
    }
  }

  /** P1-6 / P0 #1 / P1-13：发单前持仓与挂单预检（统一调用 l205Coordinator 安全平空上限 max(0, remoteShort - otherOwnNetShort)，绝不误平兄弟引擎或同引擎他仓）。 */
  private async verifyBeforeSend(
    pos: FlashLoopPositionRecord,
    role: FlashLoopHedgeRole,
    signal: AbortSignal,
  ): Promise<{ maxCloseableRemoteShort: string | null; adlReason: string | null }> {
    const issue = this.accountIssue(pos);
    if (issue) throw new Error(issue);
    const key = hedgeAccountKey(this.binding);
    if (!key || !this.binance || !this.binding) {
      throw new Error('未配置 Binance 执行账户');
    }

    const pending = this.store.listUnsettledHedges().filter(
      h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === key),
    );
    if (pending.length > 0) {
      if (pending.every(h => {
        const owner = this.store.getPosition(h.positionId);
        return h.clientOrderId.trim() && h.positionId !== pos.id && h.binanceAccountKey === key && owner?.mode === 'live'
          && owner.status !== 'closed' && owner.binanceAccountKey === key && !this.accountIssue(owner);
      })) {
        throw new ApyxPeerOrderPendingError('同账户其他持仓的 STRC 委托尚未核清');
      }
      throw new Error('同账户还有未核清的 STRC 委托，无法确定可下单数量');
    }
    const rawPosNet = sub(pos.hedgeQty, pos.unwoundHedgeQty);
    const thisPosNet = cmp(rawPosNet, '0') > 0 ? rawPosNet : '0';

    if (this.l205Coordinator) {
      const check = await this.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: this.binance,
        binding: this.binding,
        signal,
        insideHedgeQueue: true,
        blockOnPeerUnsettled: true,
        allowAdlForUnwind: role === 'unwind',
        allowExternalDriftForUnwind: role === 'unwind',
        targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
        selfLedgerFallback: this.readSelfLedger?.(key),
      });
      this.recordOpenOrderEvidence(check.accountSnapshot);
      if (check.status !== 'ok') {
        if (check.driftKind === 'peer_unsettled') throw new ApyxPeerOrderPendingError(check.reason ?? '同账户兄弟引擎的 STRC 原单尚未核清');
        throw new Error(check.reason ?? 'Binance 发单前 L205 子账本核验未通过');
      }
      if (check.driftKind === 'adl_deficit') {
        const msg = check.reason ?? `检测到 Binance STRCUSDT 空仓少于本地账本（疑似 ADL）`;
        this.log(
          `减险平空检测到 ADL 漂移，保留他仓空单 ${check.otherOwnNetShort}，按安全平空上限 ${check.maxCloseableRemoteShort} 截断平清：${msg}`,
        );
        this.onAlert?.(
          'apyx-fault',
          `【Apyx 循环贷 Binance ADL 漂移】${msg}；已保留其他仓位空单 ${check.otherOwnNetShort}，减险通道按安全上限 ${check.maxCloseableRemoteShort} 平清本仓裸空`,
        );
        return { maxCloseableRemoteShort: check.maxCloseableRemoteShort, adlReason: msg };
      }
      if (role === 'unwind' && (check.driftKind === 'external_short' || check.driftKind === 'unattributed_orders')) {
        this.log(`减险平空放行（${check.driftKind}），保留他仓空单 ${check.otherOwnNetShort}，按安全上限 ${check.maxCloseableRemoteShort} 截断：${check.reason ?? ''}`);
      }
      return { maxCloseableRemoteShort: check.maxCloseableRemoteShort, adlReason: null };
    }

    // 无共享协调器时的独立强验回落（强制调用 binance.account() 校验 UID，并复用统一 computeSafeCloseShortCap 保护多仓隔离）
    const account = await this.readBoundAccount(signal);
    const openForSym = account.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
    if (role !== 'unwind' && openForSym.length > 0) {
      throw new Error('原 Binance 账户存在无法归属的 STRC 挂单，须人工核对');
    }
    let remoteLong = '0';
    let remoteShort = '0';
    for (const row of account.positions) {
      if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
      if (row.side === 'long') remoteLong = add(remoteLong, row.quantity);
      if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
    }
    if (!isZero(remoteLong)) {
      throw new Error(`Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${remoteLong}`);
    }
    let localNetShort = '0';
    for (const p of this.store.listActivePositions('live')) {
      const hasExposure = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
      if (hasExposure && !p.binanceAccountKey) {
        throw new Error('仍有原 Binance 账户不明的循环贷持仓，无法核清净仓归属');
      }
      if (p.binanceAccountKey !== key) continue;
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') < 0) throw new Error('本地循环贷 STRC 平空累计超过开空，须人工核对');
      localNetShort = add(localNetShort, net);
    }
    const cap = computeSafeCloseShortCap({
      remoteShort,
      totalOwnNetShort: localNetShort,
      selfEngineNetShort: localNetShort,
      targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
    });
    const orderIssue = role === 'unwind' && unattributedCloseOrderIssue(cap.otherOwnNetShort, openForSym.length);
    if (orderIssue) throw new Error(orderIssue);
    const diff = cmp(remoteShort, localNetShort);
    if (diff > 0) {
      if (role !== 'unwind') {
        throw new Error(`Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）超出本地循环贷账本（${localNetShort}）`);
      }
      return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: null };
    }
    if (diff < 0) {
      const deficit = sub(localNetShort, remoteShort);
      const msg = `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）低于本地循环贷账本（${localNetShort}）少 ${deficit}（疑似 ADL 减仓或外部平仓）`;
      if (role !== 'unwind') {
        throw new Error(msg);
      }
      this.log(`减险平空检测到 ADL 漂移，保留他仓空单 ${cap.otherOwnNetShort}，按安全上限 ${cap.maxCloseableShort} 截断平清：${msg}`);
      this.onAlert?.('apyx-fault', `【Apyx 循环贷 Binance ADL 漂移】${msg}；已保留其他仓位空单 ${cap.otherOwnNetShort}，减险通道按安全上限 ${cap.maxCloseableShort} 平清剩余裸空`);
      return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: msg };
    }
    return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: null };
  }

  /** P2（docs/apyx.md:571）：开空前校验 Binance 可用保证金、维持保证金率与 STRC 空仓强平距离（与 hedger.ts 对齐，不拦截减险平空）。 */
  async checkOpenMarginPreflight(notionalUsd: number, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }> {
    if (!this.binance || !this.binding) return { ok: false, reason: '未配置 Binance 执行账户' };
    if (typeof this.binance.accountBalance === 'function') {
      const bal = await this.binance.accountBalance(this.binding, { signal });
      if (bal.venue !== 'binance' || bal.accountId !== this.binding.accountId) {
        return { ok: false, reason: 'Binance 保证金快照账户身份与原绑定不一致' };
      }
      const available = bal.available !== null
        ? Number(bal.available)
        : (bal.usdt?.available != null ? Number(bal.usdt.available) : null);
      const equity = Number(bal.equity);
      const maintMargin = bal.maintMargin !== null ? Number(bal.maintMargin) : null;
      if (available !== null && Number.isFinite(available) && notionalUsd > 0) {
        const required = notionalUsd * MIN_AVAILABLE_MARGIN_RATIO;
        if (available < required) {
          return {
            ok: false,
            reason: `Binance 账户可用保证金（$${available.toFixed(1)}）低于本次 STRC 对冲安全门槛 $${required.toFixed(1)}（名义 $${notionalUsd.toFixed(0)}）`,
          };
        }
      }
      if (Number.isFinite(equity) && equity > 0 && maintMargin !== null && Number.isFinite(maintMargin)) {
        const mmRatio = maintMargin / equity;
        if (mmRatio >= MAX_MAINT_MARGIN_RATIO) {
          return {
            ok: false,
            reason: `Binance 账户维持保证金率偏高（${(mmRatio * 100).toFixed(1)}% >= ${(MAX_MAINT_MARGIN_RATIO * 100).toFixed(0)}%），存在连环强平风险`,
          };
        }
      }
    }
    if (typeof this.binance.nativePositions === 'function') {
      const posSnap = await this.binance.nativePositions(this.binding, { symbols: [APYX_HEDGE_SYMBOL], signal });
      if (posSnap.venue !== 'binance' || posSnap.accountId !== this.binding.accountId) {
        return { ok: false, reason: 'Binance 持仓快照账户身份与原绑定不一致' };
      }
      for (const row of posSnap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL || row.side !== 'short' || isZero(row.quantity)) continue;
        const liq = row.liquidationPrice ? Number(row.liquidationPrice) : null;
        const mark = row.markPrice ? Number(row.markPrice) : null;
        if (liq !== null && mark !== null && Number.isFinite(liq) && Number.isFinite(mark) && liq > 0 && mark > 0) {
          const distPct = ((liq - mark) / mark) * 100;
          if (distPct < MIN_LIQUIDATION_DISTANCE_PCT) {
            return {
              ok: false,
              reason: `Binance STRCUSDT 空仓强平距离仅 ${distPct.toFixed(1)}%（强平价 $${liq.toFixed(2)} vs 标记价 $${mark.toFixed(2)}），低于 ${MIN_LIQUIDATION_DISTANCE_PCT}% 安全线`,
            };
          }
        }
      }
    }
    return { ok: true, reason: null };
  }

  /** 对 Binance 只读预检执行有界瞬时重试（确定性/安全错误零重试立即抛出）。 */
  private async runPreflightWithRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS.length; attempt++) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('请求已中止', 'AbortError');
      }
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (signal.aborted || !isTransientBinanceReadError(error) || attempt >= TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS.length) {
          throw error;
        }
        await this.sleep(TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS[attempt]!, signal);
      }
    }
    throw lastError;
  }

  private handlePreflightFailure(
    positionId: string,
    pos: FlashLoopPositionRecord,
    role: FlashLoopHedgeRole,
    reason: string,
    error: unknown,
    fallbackRemaining: string,
    pendingSale = false,
  ): FlashLoopHedgeOutcome {
    if (error instanceof ApyxPeerOrderPendingError || pendingSale && isTransientBinanceReadError(error)) {
      return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: fallbackRemaining, attentionReason: null };
    }
    // P2：链上开仓确认后的单次瞬时 Binance 只读失败，保留 hedging 状态待下一拍自动恢复，仅超有界次数后才升格人工 + 熔断
    if (role === 'hedge' && pos.status === 'hedging' && isTransientBinanceReadError(error)) {
      const nextCount = (this.transientPreflightFailures.get(positionId) ?? 0) + 1;
      if (nextCount < MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES) {
        this.transientPreflightFailures.set(positionId, nextCount);
        this.log(
          `持仓 ${positionId.slice(0, 8)} 开仓后 Binance 只读预检瞬时失败（第 ${nextCount}/${MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES} 次），保留 hedging 待下拍重试：${reason}`,
        );
        return {
          ok: false,
          filledQty: '0',
          avgPrice: null,
          remainingQty: fallbackRemaining,
          attentionReason: null,
          retryable: true,
        };
      }
      this.transientPreflightFailures.delete(positionId);
    }
    this.escalateAttention(positionId, reason);
    return { ok: false, filledQty: '0', avgPrice: null, remainingQty: fallbackRemaining, attentionReason: reason };
  }

  async waitIdle(timeoutMs = 5_000): Promise<void> {
    const key = hedgeAccountKey(this.binding);
    if (this.l205Coordinator && key) {
      await this.l205Coordinator.waitAccountIdle(key, timeoutMs);
    }
    if (this.inflightCount === 0) return;
    await Promise.race([this.queueTail, this.sleep(timeoutMs)]);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const key = hedgeAccountKey(this.binding);
    this.inflightCount++;
    const wrapped = async (): Promise<T> => {
      try { return await fn(); } finally { this.inflightCount--; }
    };
    if (this.l205Coordinator && key) {
      const next = this.l205Coordinator.enqueueHedge(key, 'flash_loop', wrapped);
      this.queueTail = next.catch(() => undefined);
      return next;
    }
    const next = this.queueTail.then(wrapped, wrapped);
    this.queueTail = next.catch(() => undefined);
    return next;
  }

  async readRules(signal: AbortSignal, force = false): Promise<FlashLoopStrcRules> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const t = this.now();
    if (!force && this.cachedRules && t - this.cachedRules.fetchedAt < RULES_TTL_MS) {
      return this.cachedRules;
    }
    const inst: Instrument = await this.binance.instrument(APYX_HEDGE_SYMBOL, { signal });
    const rules: FlashLoopStrcRules = {
      symbol: APYX_HEDGE_SYMBOL,
      tickSize: inst.tickSize,
      qtyStep: inst.quantityStep,
      minQty: inst.minQuantity,
      maxQty: inst.maxQuantity ?? '100000',
      maxMarketQty: inst.maxMarketQuantity ?? inst.maxQuantity ?? '100000',
      minNotional: inst.minNotional ?? '5',
      fetchedAt: this.now(),
    };
    this.cachedRules = rules;
    return rules;
  }

  async readBook(signal: AbortSignal, maxAgeMs = STRC_MAX_STALE_MS): Promise<{ bid: string; ask: string; spreadBps: number; receivedAt: number }> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const quote: Quote = await this.binance.quote(APYX_HEDGE_SYMBOL, { signal });
    if (quote.complete === false) throw new Error('Binance STRCUSDT 盘口不完整');
    const bidNum = Number(quote.bid);
    const askNum = Number(quote.ask);
    if (!Number.isFinite(bidNum) || !Number.isFinite(askNum) || bidNum <= 0 || askNum < bidNum) {
      throw new Error('Binance STRCUSDT 盘口价格无效');
    }
    const t = this.now();
    if (quote.sourceTime !== null && quote.sourceTime > t + 10_000) {
      throw new Error('Binance STRCUSDT 盘口来源时间异常超前');
    }
    if (t - quote.receivedAt > maxAgeMs) {
      throw new Error(`Binance STRCUSDT 盘口已过期（${Math.round((t - quote.receivedAt) / 1000)}s）`);
    }
    const spreadBps = ((askNum - bidNum) / ((askNum + bidNum) / 2)) * 10_000;
    const book = { bid: quote.bid, ask: quote.ask, spreadBps: Math.round(spreadBps * 10) / 10, receivedAt: quote.receivedAt };
    this.lastQuote = book;
    return book;
  }

  checkApyHedgeable(params: {
    apyQty18: bigint;
    vaultRate18: bigint;
    effectiveAnchorCr: number;
    hedgeRatio: number;
    strcRefPrice: string;
    rules: FlashLoopStrcRules;
  }): { ok: boolean; qty: string; notionalUsd: number; reason: string | null } {
    const computed = computeApyUsdHedgeQty({
      apyQty18: params.apyQty18,
      vaultRate18: params.vaultRate18,
      effectiveAnchorCr: params.effectiveAnchorCr,
      hedgeRatio: params.hedgeRatio,
      strcRefPrice: params.strcRefPrice,
      qtyStep: params.rules.qtyStep,
    });
    if (isZero(computed.qty) || cmp(computed.qty, params.rules.minQty) < 0) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲数量 ${computed.qty} 低于 Binance 最小下单量 ${params.rules.minQty}`,
      };
    }
    const requiredNotional = Number(params.rules.minNotional) * 1.25;
    if (computed.targetNotionalUsd < requiredNotional) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲名义 $${computed.targetNotionalUsd.toFixed(1)} 低于安全下限 $${requiredNotional.toFixed(1)}`,
      };
    }
    return { ok: true, qty: computed.qty, notionalUsd: computed.targetNotionalUsd, reason: null };
  }

  pendingOpenEvidence(pos: FlashLoopPositionRecord): boolean {
    if (pos.mode !== 'live') return false;
    const origin = pos.openTxHash ? this.store.getTxByHash(pos.openTxHash) : null;
    if (origin) return origin.finalityState === 'reorged' || (origin.finalityState === 'tip_confirmed' && unverifiedTip(origin));
    return this.store.listTipConfirmedTxs('live', pos.vaultAddress).some(tx => tx.kind === 'open' && tx.positionId === pos.id && unverifiedTip(tx));
  }

  private automaticLegHold(pos: FlashLoopPositionRecord, role: FlashLoopHedgeRole, manual?: boolean): string | null {
    if (pos.status === 'closed') return '循环贷持仓已归档';
    if (role === 'hedge' && pos.status !== 'hedging') return '循环贷持仓已退出开空对冲状态';
    if (manual && pos.status === 'hedging') return '该持仓正在执行开空对冲';
    if (role === 'hedge' && this.store.getMeta(`manual_short_close:${pos.id}`) !== null) return manualShortCloseReason(pos);
    if (role === 'hedge' && this.store.getMeta(`late_open_sale:${pos.id}`) !== null) return '原开空单与已撤押数量尚待核清';
    if (role === 'hedge' && pos.mode === 'live' && pos.closedCollateralApyRaw !== '0') return '持仓已有撤押记录，须按实际剩余抵押核对原开空目标';
    if (pos.mode !== 'live' || manual) return null;
    const ledgerHold = this.store.getMeta(`reorg_ledger_hold:${pos.id}`);
    if (ledgerHold) return ledgerHold;
    if (role === 'hedge') return this.pendingOpenEvidence(pos) ? pendingLoopEvidence : null;
    return this.store.getMeta(`collateral_sale_hold:${pos.id}`);
  }

  hedgePosition(positionId: string, config: FlashLoopConfig, signal: AbortSignal, fallbackStrcPrice?: number | null): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', targetQtyOverride: null, config, signal, fallbackStrcPrice, urgent: true }));
  }

  unwindShort(
    positionId: string,
    targetCloseQty: string,
    config: FlashLoopConfig,
    signal: AbortSignal,
    fallbackStrcPrice?: number | null,
    urgent = true,
    manual = false,
  ): Promise<FlashLoopHedgeOutcome> {
    const alreadyClosed = this.store.getPosition(positionId)?.unwoundHedgeQty ?? '0';
    return this.unwindTo(positionId, add(alreadyClosed, targetCloseQty), config, signal, fallbackStrcPrice, urgent, manual);
  }

  /** 同一减仓目标可由回执和恢复同时排队。先核对原单，再只消费尚未成交的差额。 */
  unwindTo(
    positionId: string, cumulativeQty: string, config: FlashLoopConfig, signal: AbortSignal,
    fallbackStrcPrice?: number | null, urgent = true, manual = false, sale?: { attemptsKey: string; verified: () => boolean },
  ): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(async () => {
      const prior = this.store.getPosition(positionId);
      if (prior?.mode === 'live' && prior.status !== 'closed') {
        const pending = this.store.listHedgesByPosition(positionId).filter(h => h.role === 'unwind' && (h.status === 'inflight' || h.status === 'unknown'));
        for (const hedge of pending) {
          const issue = this.accountIssue(prior);
          const result = issue ? null : await this.reconcileStoredHedge(hedge, signal);
          if (!result?.settled || signal.aborted) {
            const reason = issue ?? result?.reason ?? '原平空单尚未核清';
            if (!signal.aborted) this.escalateAttention(positionId, reason);
            return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: sub(cumulativeQty, prior.unwoundHedgeQty), attentionReason: reason };
          }
        }
      }
      const pos = this.store.getPosition(positionId);
      const remaining = pos ? sub(min(cumulativeQty, pos.hedgeQty), pos.unwoundHedgeQty) : '0';
      if (pos && cmp(remaining, '0') <= 0) return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      return this.runLeg({ positionId, role: 'unwind', targetQtyOverride: remaining, config, signal, fallbackStrcPrice, urgent, manual, sale });
    });
  }

  private reconcileStoredHedge(hedge: FlashLoopHedgeRecord, signal: AbortSignal) {
    const orderReq: OrderRequest = {
      clientOrderId: hedge.clientOrderId, symbol: hedge.symbol, side: hedge.side, positionSide: 'short',
      quantity: hedge.qty, type: hedge.orderType === 'MARKET' ? 'market' : 'limit', limitPrice: hedge.limitPrice,
      timeInForce: hedge.orderType === 'LIMIT_GTX' ? 'gtx' : 'ioc', reduceOnly: hedge.reduceOnly,
    };
    return this.reconcileUnknownHedge(hedge, orderReq, hedge.positionId, signal, true);
  }

  withFlatAccountForArchive<T>(pos: FlashLoopPositionRecord, signal: AbortSignal, archive: (snapshot: AccountSnapshot) => T): Promise<T> {
    return this.enqueue(async () => {
      const issue = this.accountIssue(pos), key = this.accountKey();
      if (issue || !key || !this.binance || !this.binding) throw new ContractError(409, 'binance_account_mismatch', issue ?? '缺少原 Binance 账户');
      const ledger = this.readSelfLedger?.(key);
      if (ledger?.ledgerError || ledger?.hasUnknownBinding || this.store.listUnsettledHedges().some(h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === key))) {
        throw new ContractError(409, 'unsettled_hedges', '同账户仍有归属或终态未核清的 STRC 委托');
      }
      let snap: AccountSnapshot | null;
      if (this.l205Coordinator) {
        const account = await this.l205Coordinator.verifyAccount({ engineId: 'flash_loop', binance: this.binance, binding: this.binding, signal,
          insideHedgeQueue: true, blockOnPeerUnsettled: true, allowAdlForUnwind: true, selfLedgerFallback: ledger });
        if (account.status !== 'ok') throw new ContractError(409, 'hedge_remaining', account.reason ?? '同账户 STRC 账本未核清');
        snap = account.accountSnapshot;
      } else {
        snap = await this.readBoundAccount(signal);
      }
      if (signal.aborted || !snap || snap.venue !== 'binance' || snap.accountId !== this.binding.accountId
        || !snap.positionModes[APYX_HEDGE_SYMBOL] || !Number.isFinite(snap.receivedAt)
        || this.now() - snap.receivedAt > STRC_MAX_STALE_MS || snap.receivedAt > this.now() + 10_000
        || snap.openOrders.some(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL)
        || snap.positions.some(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && !isZero(p.quantity))) {
        throw new ContractError(409, 'hedge_remaining', '须在原 Binance 账户核实 STRC 长仓、空仓、普通委托及条件委托全为零；共仓差额不能单独归给该仓');
      }
      return archive(snap);
    });
  }

  recoverUnsettledHedges(signal: AbortSignal, positionId?: string): Promise<{ checked: number; settled: number; attentionIds: string[] }> {
    return this.enqueue(async () => {
      const unsettled = this.store.listUnsettledHedges().filter(h => positionId === undefined || h.positionId === positionId);
      const attentionIds: string[] = [];
      let settled = 0;
      const currentKey = hedgeAccountKey(this.binding);
      for (const hedge of unsettled) {
        if (signal.aborted) break;
        if (hedge.mode === 'observe') {
          try {
            this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
            settled++;
          } catch (dbErr) {
            const reason = `重启清理观察对冲单 ${hedge.clientOrderId} 落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            attentionIds.push(hedge.positionId);
          }
          continue;
        }
        const pos = this.store.getPosition(hedge.positionId);
        if (!pos) {
          try {
            this.store.updateHedge({ ...hedge, error: '关联循环贷仓位缺失，保留在途 Binance 委托待人工核对' });
          } catch (dbErr) {
            const reason = `重启标记缺仓对冲单 ${hedge.clientOrderId} 落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          }
          attentionIds.push(hedge.positionId);
          continue;
        }
        if (!this.binance || !this.binding || !currentKey) {
          const reason = `重启发现未结实盘循环贷 STRC 对冲单 ${hedge.clientOrderId}，但 Binance 账户未装配`;
          if (pos.status !== 'attention' || pos.attentionReason !== reason) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        if (!hedge.binanceAccountKey || hedge.binanceAccountKey !== currentKey || pos.binanceAccountKey !== currentKey || pos.mode !== 'live') {
          const reason = `重启发现未结实盘循环贷 STRC 对冲单 ${hedge.clientOrderId} 缺少原账户绑定或与当前 Binance 账户不一致，须人工核对`;
          if (pos.status !== 'attention' || pos.attentionReason !== reason) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        const res = await this.reconcileStoredHedge(hedge, signal);
        if (signal.aborted) break;
        if (res.settled) {
          settled++;
        } else {
          const reason = res.reason ?? `重启核验 Binance 委托 ${hedge.clientOrderId} 未结清`;
          const preserveReason = pos.status === 'attention' && pos.attentionReason && this.store.getMeta(`late_open_sale:${pos.id}`);
          if (!preserveReason && (pos.status !== 'attention' || pos.attentionReason !== reason)) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
        }
      }
      return { checked: unsettled.length, settled, attentionIds };
    });
  }

  private async runLeg(params: {
    positionId: string;
    role: FlashLoopHedgeRole;
    targetQtyOverride: string | null;
    config: FlashLoopConfig;
    signal: AbortSignal;
    fallbackStrcPrice?: number | null;
    urgent: boolean;
    manual?: boolean;
    sale?: { attemptsKey: string; verified: () => boolean };
  }): Promise<FlashLoopHedgeOutcome> {
    const { positionId, role, targetQtyOverride, config, signal, fallbackStrcPrice, urgent } = params;
    const pos = this.store.getPosition(positionId);
    if (!pos) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: '循环贷持仓记录不存在' };
    }

    const hold = this.automaticLegHold(pos, role, params.manual);
    if (hold) return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: hold };

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';
    const vaultRate18 = /^\d+$/.test(pos.entryVaultRate18) && BigInt(pos.entryVaultRate18) > 0n
      ? BigInt(pos.entryVaultRate18)
      : BigInt(Math.round(Math.max(1, pos.entryVaultRate) * 1e8)) * 10n ** 10n;

    if (pos.mode === 'observe') {
      const refStr = this.lastQuote
        ? (side === 'buy' ? this.lastQuote.ask : this.lastQuote.bid)
        : (fallbackStrcPrice && Number.isFinite(fallbackStrcPrice) && fallbackStrcPrice > 0 ? fallbackStrcPrice.toFixed(4) : '98.00');
      const step = this.cachedRules?.qtyStep ?? '0.01';
      const tick = this.cachedRules?.tickSize ?? '0.01';
      let targetQty = targetQtyOverride;
      if (targetQty === null) {
        const computed = computeApyUsdHedgeQty({
          apyQty18: BigInt(pos.collateralApyRaw),
          vaultRate18,
          effectiveAnchorCr: pos.entryAnchorCr,
          hedgeRatio: pos.hedgeRatio,
          strcRefPrice: refStr,
          qtyStep: step,
        });
        const delta = sub(computed.qty, pos.hedgeQty);
        targetQty = cmp(delta, '0') > 0 ? floorToStep(delta, step) : '0';
        this.store.updatePosition({ ...pos, targetHedgeQty: computed.qty, updatedAt: this.now() });
      }
      const sendQty = floorToStep(targetQty, step);
      if (isZero(sendQty)) {
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      }
      const simAvg = priceAtOffsetBps(refStr, side === 'buy' ? 5 : -5, tick, side === 'buy' ? 'ceil' : 'floor');
      const feeUsd = Number((Number(mul(sendQty, simAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4));
      const t = this.now();
      this.store.saveHedgeAndAccruePosition({
        clientOrderId: makeClientOrderId(role, 1),
        positionId,
        mode: 'observe',
        role,
        attempt: 1,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: 'LIMIT_IOC',
        limitPrice: simAvg,
        qty: sendQty,
        filledQty: sendQty,
        avgPrice: simAvg,
        feeUsd,
        status: 'filled',
        remoteId: `obs-fl-${t}`,
        sentAt: t,
        ackAt: t,
        error: null,
        binanceAccountKey: null,
      }, t);
      return { ok: true, filledQty: sendQty, avgPrice: simAvg, remainingQty: '0', attentionReason: null };
    }

    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    const currentAccKey = hedgeAccountKey(this.binding);
    if (!this.binance || !this.binding || !currentAccKey) {
      const reason = '未配置 Binance 执行账户，无法执行循环贷 STRCUSDT 对冲/平空';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let preCheck: { maxCloseableRemoteShort: string | null; adlReason: string | null };
    try {
      preCheck = await this.runPreflightWithRetry(() => this.verifyBeforeSend(pos, role, signal), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `Binance 发单前账户与仓位核验未通过：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let rules: FlashLoopStrcRules;
    try {
      rules = await this.runPreflightWithRetry(() => this.readRules(signal), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取 Binance STRCUSDT 规则失败：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number };
    try {
      book = await this.runPreflightWithRetry(() => this.readBook(signal, STRC_MAX_STALE_MS), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取新鲜 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let desiredQty: string;
    if (role === 'hedge') {
      const computed = computeApyUsdHedgeQty({
        apyQty18: BigInt(pos.collateralApyRaw),
        vaultRate18,
        effectiveAnchorCr: pos.entryAnchorCr,
        hedgeRatio: pos.hedgeRatio,
        strcRefPrice: book.bid,
        qtyStep: rules.qtyStep,
      });
      const updatedTarget = cmp(computed.qty, pos.targetHedgeQty) > 0 ? computed.qty : pos.targetHedgeQty;
      if (updatedTarget !== pos.targetHedgeQty) {
        try {
          const current = this.store.getPosition(pos.id);
          const hold = current && this.automaticLegHold(current, role, params.manual);
          if (!current || hold) return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: hold };
          this.store.updatePosition({ ...current, targetHedgeQty: updatedTarget, updatedAt: this.now() });
        } catch (dbErr) {
          const reason = `更新循环贷持仓 ${positionId.slice(0, 8)} 目标对冲量（${updatedTarget}）落库失败，立即停机防裸仓：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
        }
      }
      const gap = sub(updatedTarget, pos.hedgeQty);
      desiredQty = cmp(gap, '0') > 0 ? floorToStep(gap, rules.qtyStep) : '0';
      if (!isZero(desiredQty) && cmp(desiredQty, rules.minQty) >= 0) {
        const hedgeNotionalUsd = Number(mul(desiredQty, book.bid));
        try {
          const margin = await this.runPreflightWithRetry(
            () => this.checkOpenMarginPreflight(hedgeNotionalUsd, signal),
            signal,
          );
          if (signal.aborted) {
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
          }
          if (!margin.ok) {
            const reason = margin.reason ?? 'Binance 保证金或强平距离预检未通过，拒绝开空';
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
          }
        } catch (error) {
          if (signal.aborted) {
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
          }
          const reason = `Binance 保证金与强平距离预检失败：${sanitizeFlashLoopError(error)}`;
          return this.handlePreflightFailure(positionId, pos, role, reason, error, desiredQty);
        }
      }
      this.transientPreflightFailures.delete(positionId);
    } else {
      const netOpenShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
      const rawTarget = targetQtyOverride ?? netOpenShort;
      let capped = cmp(rawTarget, netOpenShort) > 0 ? netOpenShort : rawTarget;
      // P0 #1 / P1-13：统一采用协调器安全平空上限 max(0, remoteShort - otherOwnNetShort)，严禁占用 CoW 或同引擎其他活跃仓位空单
      if (preCheck.maxCloseableRemoteShort !== null && cmp(capped, preCheck.maxCloseableRemoteShort) > 0) {
        capped = preCheck.maxCloseableRemoteShort;
      }
      desiredQty = cmp(capped, '0') > 0 ? floorToStep(capped, rules.qtyStep) : '0';
    }

    if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
      if (role === 'hedge' && isZero(pos.hedgeQty)) {
        const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位未对冲已转人工核对并停机`;
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
      }
      if (role === 'unwind' && preCheck.adlReason) {
        this.escalateAttention(positionId, `${preCheck.adlReason}（远端已无可平空仓）`);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: preCheck.adlReason };
      }
      return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
    }

    // S5：大额对冲（>$10k）自动按深度切片（3–5 笔）降低盘口冲击
    const estNotional = Number(mul(desiredQty, side === 'buy' ? book.ask : book.bid));
    const sliceCount = estNotional > HEDGE_SLICE_THRESHOLD_USD
      ? Math.min(HEDGE_MAX_SLICES, Math.max(3, Math.ceil(estNotional / HEDGE_SLICE_TARGET_USD)))
      : 1;
    const perSliceCapQty = sliceCount > 1
      ? floorToStep((Number(desiredQty) / sliceCount).toFixed(8), rules.qtyStep)
      : null;

    const baseMaxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    const budget = { lastAttempt: 0, limit: baseMaxAttempts + sliceCount - 1, orders: [] as string[] };
    if (params.sale) {
      const saved = this.store.getMeta(params.sale.attemptsKey);
      if (saved !== null) {
        try {
          const old = JSON.parse(saved) as typeof budget;
          if (!Number.isInteger(old.limit) || old.limit < baseMaxAttempts || old.limit > baseMaxAttempts + HEDGE_MAX_SLICES - 1
            || !Number.isInteger(old.lastAttempt) || old.lastAttempt < 1 || old.lastAttempt > old.limit || !Array.isArray(old.orders)
            || !old.orders.length || old.orders.length > old.lastAttempt || new Set(old.orders).size !== old.orders.length
            || !old.orders.every(id => typeof id === 'string' && id.length > 0)) throw new Error();
          Object.assign(budget, old);
        } catch {
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: '本次撤押的原委托登记无法核清，须人工核对' };
        }
      }
    }
    const maxAttempts = budget.limit;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let lastError: string | null = null;
    let failedAttempts = 0;
    let adlReason: string | null = preCheck.adlReason;
    let adlClamped = false;

    for (let attempt = budget.lastAttempt + 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) {
        return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
      }
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;
      if (params.sale && budget.orders.length) {
        // 额外切片次数只供有成交的减仓使用。重启后仍按这笔撤押的原单终态计数。
        const orders = budget.orders.map(id => this.store.getHedge(id));
        if (orders.some(h => !h || h.positionId !== positionId || h.role !== 'unwind' || h.binanceAccountKey !== currentAccKey)) {
          lastError = '本次撤押的已登记 STRC 委托归属不明，须人工核对';
          break;
        }
        if (orders.some(h => h!.status === 'unknown' || h!.status === 'inflight')) {
          return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: '本次撤押的原委托尚未核清' };
        }
        if (orders.filter(h => isZero(h!.filledQty)).length >= MAX_UNWIND_ATTEMPTS) {
          lastError = `本次撤押已有 ${MAX_UNWIND_ATTEMPTS} 笔平空委托终态零成交，须人工核对`;
          break;
        }
      }

      if (attempt > 1) {
        try {
          book = await this.readBook(signal, STRC_MAX_STALE_MS);
        } catch (error) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          lastError = `重读 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
          if (params.sale && isTransientBinanceReadError(error)) {
            return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          failedAttempts++;
          if (attempt < maxAttempts) await this.sleep(500, signal);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          continue;
        }
        // P1 #4（L091/L205，对齐 CoW hedger.ts）：减险平空跨切片、GTX 等待后或重试前必须重新核验远端空仓与安全上限，
        // 防止中途发生 ADL / 外部减仓后继续平空越权吃掉兄弟 CoW 引擎或同引擎他仓空单！
        if (role === 'unwind') {
          const freshPos = this.store.getPosition(positionId);
          if (!freshPos || freshPos.status === 'closed') break;
          let freshPre: { maxCloseableRemoteShort: string | null; adlReason: string | null };
          try {
            freshPre = await this.runPreflightWithRetry(() => this.verifyBeforeSend(freshPos, role, signal), signal);
          } catch (error) {
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            const reason = `Binance 减险平空第 ${attempt} 轮复验未通过：${sanitizeFlashLoopError(error)}`;
            if (error instanceof ApyxPeerOrderPendingError || params.sale && isTransientBinanceReadError(error)) {
              return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (freshPre.adlReason) adlReason = freshPre.adlReason;
          const freshNetShort = sub(freshPos.hedgeQty, freshPos.unwoundHedgeQty);
          if (cmp(remaining, freshNetShort) > 0) {
            remaining = cmp(freshNetShort, '0') > 0 ? floorToStep(freshNetShort, rules.qtyStep) : '0';
          }
          if (freshPre.maxCloseableRemoteShort !== null && cmp(remaining, freshPre.maxCloseableRemoteShort) > 0) {
            const prevRem = remaining;
            remaining = cmp(freshPre.maxCloseableRemoteShort, '0') > 0
              ? floorToStep(freshPre.maxCloseableRemoteShort, rules.qtyStep)
              : '0';
            adlClamped = true;
            this.log(`减险平空第 ${attempt} 轮复验触发安全上限钳制：剩余 ${prevRem} → ${remaining}（保护同账户兄弟引擎/他仓空单）`);
          }
          if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) {
            if (adlReason || adlClamped) {
              const reason = `${adlReason ?? '远端可平空仓在切片/等待间缩水'}（第 ${attempt} 轮复验后可平余量不足最小下单量 ${rules.minQty}，已停止平空防越权占用他仓）`;
              this.escalateAttention(positionId, reason);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: '0', attentionReason: reason };
            }
            break;
          }
        }
      }

      const refPrice = side === 'buy' ? book.ask : book.bid;
      const isFinalAttempt = attempt === maxAttempts || failedAttempts >= baseMaxAttempts - 1;
      const tryGtxMaker = role === 'unwind'
        && !urgent
        && attempt === 1
        && this.binance.capabilities.postOnly === true
        && this.binance.capabilities.cancelable !== false
        && book.spreadBps >= 3;
      const useMarket = !tryGtxMaker && (
        role === 'hedge'
          ? (failedAttempts >= MAX_HEDGE_ATTEMPTS - 1 || (sliceCount === 1 && attempt === MAX_HEDGE_ATTEMPTS))
          : (failedAttempts >= 3 || (sliceCount === 1 && attempt >= 4))
      );
      const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
      let targetSend = min(remaining, capQty);
      if (perSliceCapQty && !isZero(perSliceCapQty) && cmp(perSliceCapQty, rules.minQty) >= 0 && !isFinalAttempt && cmp(targetSend, perSliceCapQty) > 0) {
        targetSend = perSliceCapQty;
      }
      const sendQty = floorToStep(targetSend, rules.qtyStep);
      if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) break;

      if (!reduceOnly && cmp(mul(sendQty, refPrice), rules.minNotional) < 0) {
        lastError = `剩余对冲名义低于 Binance 最小下单额 ${rules.minNotional}`;
        break;
      }

      // L084 / P1-13 / P2 #5（对齐 CoW hedger.ts）：减险 reduceOnly 常规上限 max(hedgeMaxSpreadBps*2, 250) 默认 500 bps；
      // 终轮宽限价 IOC 应急上限按 min(1000, max(normal*2, 500)) 默认达硬顶 1000 bps（注入 finalUnwindMaxSpreadBps 可覆盖收紧），超限拒单并发 apyx-fault 告警转 attention！
      let forceWideLimitIoc = false;
      const normalUnwindSpreadLimit = Math.max(config.hedgeMaxSpreadBps * 2, 250);
      const finalUnwindSpreadLimit = this.finalUnwindMaxSpreadBps !== undefined
        ? Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit, this.finalUnwindMaxSpreadBps))
        : Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit * 2, FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS));
      if (useMarket) {
        const spreadLimit = role === 'unwind' ? normalUnwindSpreadLimit : config.hedgeMaxSpreadBps;
        if (book.spreadBps >= spreadLimit) {
          if (role === 'unwind' && isFinalAttempt) {
            if (book.spreadBps >= finalUnwindSpreadLimit) {
              const rejectMsg = `Binance STRCUSDT 减险平空终轮盘口点差过大（${book.spreadBps.toFixed(1)} bps >= 应急上限 ${finalUnwindSpreadLimit} bps），拒绝扫单并转人工介入`;
              this.log(rejectMsg);
              this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 极端点差拒单】${rejectMsg}`);
              lastError = rejectMsg;
              failedAttempts++;
              break;
            }
            forceWideLimitIoc = true;
            const warnMsg = `Binance STRCUSDT 减险终轮在应急点差保护带内放宽执行（当前 ${book.spreadBps.toFixed(1)} bps，常规上限 ${spreadLimit} bps，应急上限 ${finalUnwindSpreadLimit} bps），启用 L084 宽限价 IOC 平空`;
            this.log(warnMsg);
            this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 宽点差应急平空】${warnMsg}`);
          } else {
            lastError = `Binance STRCUSDT 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${spreadLimit} bps），拒绝市价兜底`;
            failedAttempts++;
            if (attempt < maxAttempts) await this.sleep(800, signal);
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            continue;
          }
        }
      }

      const effectiveMarket = useMarket && !forceWideLimitIoc;
      const slipBps = forceWideLimitIoc
        ? Math.min(finalUnwindSpreadLimit, Math.max(250, Math.ceil(book.spreadBps) + 50))
        : failedAttempts === 0 ? 50 : failedAttempts === 1 ? 120 : 250;
      const limitPrice = effectiveMarket
        ? null
        : tryGtxMaker
          ? priceAtOffsetBps(book.bid, 0, rules.tickSize, 'floor')
          : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const clientOrderId = makeClientOrderId(role, attempt);
      const orderReq: OrderRequest = {
        clientOrderId,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        quantity: sendQty,
        type: effectiveMarket ? 'market' : 'limit',
        limitPrice,
        timeInForce: tryGtxMaker ? 'gtx' : 'ioc',
        reduceOnly,
      };
      const rec: FlashLoopHedgeInsert = {
        clientOrderId,
        positionId,
        mode: 'live',
        role,
        attempt,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: effectiveMarket ? 'MARKET' : (tryGtxMaker ? 'LIMIT_GTX' : 'LIMIT_IOC'),
        limitPrice,
        qty: sendQty,
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'inflight',
        remoteId: null,
        sentAt: this.now(),
        ackAt: null,
        error: null,
        binanceAccountKey: currentAccKey,
      };

      let persisted = false;
      let holdAtSend: string | null = null;
      let report: OrderReport | null = null;
      let placeError: unknown = null;

      try {
        report = await this.binance.place(this.binding, orderReq, {
          signal,
          expectedAssetClass: 'equity',
          beforeSend: () => {
            const current = this.store.getPosition(positionId);
            holdAtSend = current ? this.automaticLegHold(current, role, params.manual) : '循环贷持仓记录不存在';
            if (params.sale && !params.sale.verified()) holdAtSend = '原仓减仓回执或抵押分摊已变，等待核对';
            if (holdAtSend) throw new Error(holdAtSend);
            rec.sentAt = this.now();
            this.store.tx(() => {
              this.store.upsertHedgeInflight(rec);
              if (params.sale) {
                budget.lastAttempt = attempt;
                budget.orders.push(clientOrderId);
                this.store.setMeta(params.sale.attemptsKey, JSON.stringify(budget));
              }
            });
            persisted = true;
          },
        });
      } catch (error) {
        placeError = error;
      }

      if (holdAtSend && !persisted) return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: holdAtSend };
      if (report !== null) {
        // S5 / P2（docs/apyx.md:571）：非紧急 BBO GTX Maker 若挂在盘口未立刻终结，先落盘静置单并等待 2s；
        // 即使等待期 signal 已中止，仍须以独立 3s AbortController 尽责撤单，严禁留滞留挂单在盘口！
        if (tryGtxMaker && !report.terminal && this.binance.cancel) {
          const restAt = this.now();
          const restFilled = report.filledQuantity;
          const restAvg = report.averagePrice;
          const restFee = !isZero(restFilled) && restAvg
            ? Number((Number(mul(restFilled, restAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4))
            : null;
          try {
            const restSaved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: restFilled,
              avgPrice: restAvg,
              feeUsd: restFee,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt: restAt,
              error: waitingGtxReceipt,
            }, restAt);
            if (!isZero(restSaved.deltaQty) && restAvg) {
              totalAvg = weightedAvg(totalFilled, totalAvg, restSaved.deltaQty, restAvg);
              totalFilled = add(totalFilled, restSaved.deltaQty);
              remaining = floorToStep(sub(remaining, restSaved.deltaQty), rules.qtyStep);
            }
          } catch (dbErr) {
            const reason = `Binance GTX 挂单回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(
              () => cancelCtrl.abort(new DOMException('GTX 落库失败尽责撤单超时', 'TimeoutError')),
              GTX_CANCEL_TIMEOUT_MS,
            );
            cancelTimer.unref?.();
            try {
              await this.binance.cancel(this.binding, orderReq, {
                beforeSend: () => {},
                signal: cancelCtrl.signal,
                remoteId: report.remoteId,
                expectedAssetClass: 'equity',
              });
            } catch { /* 尽责撤单失败已停机告警 */ } finally {
              clearTimeout(cancelTimer);
            }
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          await this.sleep(GTX_MAKER_WAIT_MS, signal);
          const cancelCtrl = new AbortController();
          const cancelTimer = setTimeout(
            () => cancelCtrl.abort(new DOMException('GTX Maker 撤单超时', 'TimeoutError')),
            GTX_CANCEL_TIMEOUT_MS,
          );
          cancelTimer.unref?.();
          try {
            const cancelReport = await this.binance.cancel(this.binding, orderReq, {
              beforeSend: () => {},
              signal: cancelCtrl.signal,
              remoteId: report.remoteId,
              expectedAssetClass: 'equity',
            });
            if (cancelReport) report = cancelReport;
          } catch {
            // 撤单失败交由下方非终态查证或冷启动恢复闭环处理
          } finally {
            clearTimeout(cancelTimer);
          }
          if (signal.aborted && !report.terminal) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
        }

        const ackAt = this.now();
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : null;

        if (!report.terminal) {
          let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
          try {
            saved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: filled,
              avgPrice: avg,
              feeUsd,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt,
              error: workingHedgeReceipt,
            }, ackAt);
          } catch (dbErr) {
            const reason = `Binance 非终态回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(saved.deltaQty) && avg) {
            totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
            totalFilled = add(totalFilled, saved.deltaQty);
            remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          }
          const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!recov.settled) {
            const reason = recov.reason ?? `Binance 非终态委托 ${clientOrderId} 查证未结清`;
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(recov.deltaQty) && recov.avgPrice) {
            totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
            totalFilled = add(totalFilled, recov.deltaQty);
            remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
          }
          if (isZero(saved.deltaQty) && isZero(recov.deltaQty)) failedAttempts++;
          continue;
        }

        const status: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
        try {
          saved = this.store.saveHedgeAndAccruePosition({
            ...rec,
            filledQty: filled,
            avgPrice: avg,
            feeUsd,
            status,
            remoteId: report.remoteId,
            ackAt,
            error: null,
          }, ackAt);
        } catch (dbErr) {
          const reason = `Binance 成交回执（${clientOrderId}）落库失败，立即停机防重复对冲：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (saved.hedge.status === 'unknown') {
          const reason = saved.hedge.error!;
          this.escalateAttention(positionId, reason);
          return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(saved.deltaQty) && avg) {
          totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
          totalFilled = add(totalFilled, saved.deltaQty);
          remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (sliceCount > 1 && cmp(remaining, rules.minQty) >= 0 && attempt < maxAttempts) {
            await this.sleep(300, signal);
          }
        } else {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!tryGtxMaker) {
            failedAttempts++;
          }
        }
      } else {
        const errAt = this.now();
        const msg = sanitizeFlashLoopError(placeError);
        lastError = msg;

        if (!persisted) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          const reason = `对冲单未发出即中止：${msg}`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }

        if (placeError instanceof VenueError && (placeError.kind === 'rejected' || placeError.kind === 'not-sent')) {
          try {
            this.store.updateHedge({ ...rec, binanceAccountKey: currentAccKey, status: 'rejected', ackAt: errAt, error: msg });
          } catch (dbErr) {
            const reason = `对冲单 ${clientOrderId}（持仓 ${positionId.slice(0, 8)}）拒单状态落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!tryGtxMaker) failedAttempts++;
          if (attempt < maxAttempts) await this.sleep(300, signal);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          continue;
        }

        const unknownRec: FlashLoopHedgeRecord = { ...rec, binanceAccountKey: currentAccKey, status: 'unknown', ackAt: errAt, error: msg };
        try {
          this.store.updateHedge(unknownRec);
        } catch (dbErr) {
          const reason = `对冲单 ${clientOrderId}（持仓 ${positionId.slice(0, 8)}）未知态落库失败：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        const recov = await this.reconcileUnknownHedge(unknownRec, orderReq, positionId, signal, false, false);
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        if (!recov.settled) {
          const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(recov.deltaQty) && recov.avgPrice) {
          totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
          totalFilled = add(totalFilled, recov.deltaQty);
          remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
        } else {
          failedAttempts++;
        }
      }
    }

    if (signal.aborted) {
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
    }

    const finalRemaining = cmp(remaining, '0') > 0 ? remaining : '0';
    const remUsd = Number(finalRemaining) * Number(book.ask);
    const latestPos = this.store.getPosition(positionId);
    const hasAnyHedge = latestPos ? !isZero(latestPos.hedgeQty) : !isZero(totalFilled);
    const ok = role === 'unwind'
      ? (isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0)
      : ((isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0 || remUsd < 15) && hasAnyHedge);
    if (!ok) {
      const reason = lastError ?? `Binance STRCUSDT ${role === 'hedge' ? '开空对冲' : '平空减仓'}后仍剩余 ${finalRemaining}（约 $${remUsd.toFixed(1)}）`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: reason };
    }
    if (role === 'unwind' && (adlReason || adlClamped)) {
      const msg = adlReason ?? '减险平空切片/重试复验触发远端安全上限钳制';
      this.escalateAttention(positionId, `${msg}（已按远端实际可平空仓平清剩余敞口，请人工核对归档）`);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: msg };
    }
    return { ok: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: null };
  }

  private async reconcileUnknownHedge(
    hedge: FlashLoopHedgeRecord,
    orderReq: OrderRequest,
    positionId: string,
    signal: AbortSignal,
    isBootRecovery: boolean,
    initialSawWorking = false,
  ): Promise<{ settled: boolean; filledQty: string; deltaQty: string; avgPrice: string | null; feeUsd: number; reason: string | null }> {
    if (!this.binance || !this.binding) {
      return { settled: false, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: 'Binance 连接器不可用' };
    }
    const validityMs = Math.max(10_000, this.binance.capabilities.requestValidityMs ?? 10_000);
    const delays = isBootRecovery ? [0, 1500, 3000, 5000] : [1000, 2000, 3500, 5000, 6000, 7000];
    let current = hedge;
    if (!signal.aborted) {
      try {
        await this.readBoundAccount(signal);
        current = this.store.getHedge(hedge.clientOrderId) ?? hedge;
      } catch (error) {
        return { settled: false, filledQty: current.filledQty, deltaQty: '0', avgPrice: current.avgPrice, feeUsd: current.feeUsd ?? 0,
          reason: `原 Binance 账户现场核对失败：${sanitizeFlashLoopError(error)}` };
      }
    }
    let sawWorkingOrder = initialSawWorking || hasWorkingHedgeEvidence(current);
    let consecutiveNotFound = 0;
    let totalDelta = '0';
    let lastAvg = current.avgPrice;

    for (const delay of delays) {
      if (signal.aborted) break;
      if (delay > 0) await this.sleep(delay, signal);
      if (signal.aborted) break;
      try {
        const report = await this.binance.query(this.binding, orderReq, {
          signal,
          remoteId: current.remoteId,
          expectedAssetClass: 'equity',
        });
        if (report === null) {
          consecutiveNotFound++;
          const elapsed = this.now() - current.sentAt;
          if (!sawWorkingOrder && consecutiveNotFound >= 2 && elapsed >= validityMs) {
            const verify = await this.verifyZeroImpactOnAccount(current, positionId, signal);
            if (signal.aborted) break;
            current = this.store.getHedge(hedge.clientOrderId) ?? current;
            if (hasWorkingHedgeEvidence(current)) {
              sawWorkingOrder = true;
              continue;
            }
            if (verify.confirmedUncreated) {
              try {
                this.store.updateHedge({
                  ...current,
                  status: 'rejected',
                  ackAt: this.now(),
                  error: '满请求有效期连续查无且后置账户净仓核对一致，确认未创建',
                });
              } catch (dbErr) {
                const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）确认未创建状态落库失败：${sanitizeFlashLoopError(dbErr)}`;
                this.log(reason);
                this.onHaltNeeded?.(reason, 'security');
                this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
                return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
              }
              return { settled: true, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: null };
            }
            return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason: verify.reason };
          }
          continue;
        }

        consecutiveNotFound = 0;
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
        const t = this.now();

        if (!report.terminal) {
          sawWorkingOrder = true;
          let partialSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
          try {
            partialSaved = this.store.saveHedgeAndAccruePosition({
              ...current,
              filledQty: filled,
              avgPrice: avg ?? current.avgPrice,
              feeUsd: feeUsd > 0 ? feeUsd : current.feeUsd,
              remoteId: report.remoteId,
              ackAt: t,
              error: workingHedgeReceipt,
            }, t);
          } catch (dbErr) {
            const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）部分成交进度落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            if (orderReq.timeInForce === 'gtx' && typeof this.binance.cancel === 'function') {
              const cancelCtrl = new AbortController();
              const cancelTimer = setTimeout(
                () => cancelCtrl.abort(new DOMException('GTX 核查落库失败尽责撤单超时', 'TimeoutError')),
                GTX_CANCEL_TIMEOUT_MS,
              );
              cancelTimer.unref?.();
              try {
                await this.binance.cancel(this.binding, orderReq, {
                  beforeSend: () => {},
                  signal: cancelCtrl.signal,
                  remoteId: report.remoteId ?? current.remoteId,
                  expectedAssetClass: 'equity',
                });
              } catch { /* 尽责撤单失败已停机告警 */ } finally {
                clearTimeout(cancelTimer);
              }
            }
            return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
          }
          current = partialSaved.hedge;
          if (!isZero(partialSaved.deltaQty) && (avg ?? current.avgPrice)) {
            lastAvg = weightedAvg(totalDelta, lastAvg, partialSaved.deltaQty, (avg ?? current.avgPrice)!);
            totalDelta = add(totalDelta, partialSaved.deltaQty);
          }
          // P2（docs/apyx.md:571）：reconcileUnknownHedge 观测到滞留 GTX 挂单时主动撤清
          if (orderReq.timeInForce === 'gtx' && this.binance.cancel) {
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(
              () => cancelCtrl.abort(new DOMException('GTX 滞留挂单撤单超时', 'TimeoutError')),
              GTX_CANCEL_TIMEOUT_MS,
            );
            cancelTimer.unref?.();
            let canceled: OrderReport | null = null;
            try {
              canceled = await this.binance.cancel(this.binding, orderReq, {
                beforeSend: () => {},
                signal: cancelCtrl.signal,
                remoteId: current.remoteId,
                expectedAssetClass: 'equity',
              });
            } catch {
              // 撤单网络异常留待下一轮继续查证
            } finally {
              clearTimeout(cancelTimer);
            }
            if (canceled?.terminal) {
              const cAt = this.now();
              const cFilled = canceled.filledQuantity;
              const cAvg = canceled.averagePrice ?? current.avgPrice;
              const cFee = !isZero(cFilled) && cAvg ? Number((Number(mul(cFilled, cAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
              const cStatus: FlashLoopHedgeRecord['status'] =
                canceled.status === 'filled' ? 'filled'
                  : !isZero(cFilled) ? 'partial'
                    : canceled.status === 'rejected' ? 'rejected'
                      : 'canceled';
              let cSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
              try {
                cSaved = this.store.saveHedgeAndAccruePosition({
                  ...current,
                  filledQty: cFilled,
                  avgPrice: cAvg,
                  feeUsd: cFee > 0 ? cFee : null,
                  status: cStatus,
                  remoteId: canceled.remoteId,
                  ackAt: cAt,
                  error: null,
                }, cAt);
              } catch (dbErr) {
                const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）撤单终态落库失败：${sanitizeFlashLoopError(dbErr)}`;
                this.log(reason);
                this.onHaltNeeded?.(reason, 'security');
                this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
                return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
              }
              if (!isZero(cSaved.deltaQty) && cAvg) {
                lastAvg = weightedAvg(totalDelta, lastAvg, cSaved.deltaQty, cAvg);
                totalDelta = add(totalDelta, cSaved.deltaQty);
              }
              if (cSaved.hedge.status === 'unknown') {
                current = cSaved.hedge;
                continue;
              }
              return { settled: true, filledQty: cSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: cAvg ?? lastAvg, feeUsd: cFee, reason: null };
            }
          }
          continue;
        }

        const finalStatus: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        const effectiveAvg = avg ?? current.avgPrice;
        let finalSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
        try {
          finalSaved = this.store.saveHedgeAndAccruePosition({
            ...current,
            filledQty: filled,
            avgPrice: effectiveAvg,
            feeUsd: feeUsd > 0 ? feeUsd : null,
            status: finalStatus,
            remoteId: report.remoteId,
            ackAt: t,
            error: null,
          }, t);
        } catch (dbErr) {
          const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）终态成交落库失败：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
        }
        if (!isZero(finalSaved.deltaQty) && effectiveAvg) {
          lastAvg = weightedAvg(totalDelta, lastAvg, finalSaved.deltaQty, effectiveAvg);
          totalDelta = add(totalDelta, finalSaved.deltaQty);
        }
        if (finalSaved.hedge.status === 'unknown') {
          current = finalSaved.hedge;
          continue;
        }
        return { settled: true, filledQty: finalSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: effectiveAvg ?? lastAvg, feeUsd, reason: null };
      } catch (error) {
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeFlashLoopError(error)}`);
      }
    }

    return {
      settled: false,
      filledQty: current.filledQty,
      deltaQty: totalDelta,
      avgPrice: lastAvg,
      feeUsd: current.feeUsd ?? 0,
      reason: `Binance 委托 ${current.clientOrderId} 有界核查未达终态${sawWorkingOrder ? '（曾观测到活动挂单）' : ''}，请人工核对`,
    };
  }

  private async verifyZeroImpactOnAccount(
    hedge: FlashLoopHedgeRecord,
    positionId: string,
    signal: AbortSignal,
  ): Promise<{ confirmedUncreated: boolean; reason: string | null }> {
    const currentKey = hedgeAccountKey(this.binding);
    if (!this.binance || !this.binding || !currentKey) {
      return { confirmedUncreated: false, reason: 'Binance 连接器不可用' };
    }
    // P1-6：绝不在缺失原账户绑定或已切换 Binance 账户时按空仓账户推定原委托未创建
    if (!hedge.binanceAccountKey || hedge.binanceAccountKey !== currentKey) {
      return { confirmedUncreated: false, reason: '未知对冲单缺少原 Binance 账户绑定或与当前账户不一致，拒绝推定未创建' };
    }
    const otherUnsettled = this.store.listUnsettledHedges().filter(
      h => h.clientOrderId !== hedge.clientOrderId && h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === currentKey),
    );
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}）` };
    }
    const activePositions = this.store.listActivePositions('live');
    if (activePositions.some(p => p.id !== positionId && p.status === 'attention' && (!p.binanceAccountKey || p.binanceAccountKey === currentKey))) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的循环贷持仓，拒绝按账户净仓推定未创建' };
    }
    if (this.l205Coordinator) {
      const check = await this.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: this.binance,
        binding: this.binding,
        signal,
        insideHedgeQueue: true,
        allowOwnUnsettledOrders: false,
        excludeClientOrderId: hedge.clientOrderId,
        blockOnPeerUnsettled: true,
        blockOnPeerAttention: true,
        allowAdlForUnwind: false,
        selfLedgerFallback: this.readSelfLedger?.(currentKey),
      });
      this.recordOpenOrderEvidence(check.accountSnapshot);
      if (check.status !== 'ok') {
        return { confirmedUncreated: false, reason: check.reason ?? '共享 L205 子账本后置核对未通过' };
      }
      return { confirmedUncreated: true, reason: null };
    }
    let snap: AccountSnapshot;
    try {
      snap = await this.readBoundAccount(signal);
    } catch (error) {
      return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeFlashLoopError(error)}` };
    }
    const openForSym = snap.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单` };
    }
    const longRow = snap.positions.find(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && p.side === 'long');
    if (longRow && !isZero(longRow.quantity)) {
      return { confirmedUncreated: false, reason: `Binance 账户存在未预期 STRCUSDT 多头 ${longRow.quantity}` };
    }
    const shortRow = snap.positions.find(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && p.side === 'short');
    const remoteShort = shortRow ? shortRow.quantity : '0';
    let localNetShort = '0';
    for (const p of activePositions) {
      const hasExp = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
      if (hasExp && !p.binanceAccountKey) {
        return { confirmedUncreated: false, reason: '存在原账户不明的循环贷持仓，拒绝按账户净仓推定未创建' };
      }
      if (p.binanceAccountKey !== currentKey) continue;
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') > 0) localNetShort = add(localNetShort, net);
    }
    if (cmp(remoteShort, localNetShort) !== 0) {
      return {
        confirmedUncreated: false,
        reason: `Binance STRCUSDT 实际空仓（${remoteShort}）与本地循环贷净空仓（${localNetShort}）不一致`,
      };
    }
    return { confirmedUncreated: true, reason: null };
  }

  private escalateAttention(positionId: string, reason: string): void {
    let dbWriteFailed = false;
    try {
      this.store.tx(() => {
        const pos = this.store.getPosition(positionId);
        if (pos && pos.status !== 'closed') {
          this.store.updatePosition({
            ...pos,
            status: 'attention',
            attentionReason: reason,
            updatedAt: this.now(),
          });
        }
      });
    } catch (dbErr) {
      dbWriteFailed = true;
      const dbReason = `持仓 ${positionId.slice(0, 8)} 标记 attention 落库失败：${sanitizeFlashLoopError(dbErr)}`;
      this.log(dbReason);
      this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${dbReason}`);
    }
    this.onHaltNeeded?.(reason, dbWriteFailed || isSecurityAttentionReason(reason) ? 'security' : 'ops');
    this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 对冲异常】持仓 ${positionId.slice(0, 8)} 已转人工核对并触发停机：${reason}`);
  }
}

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

    if (this.l205Coordinator) {
      this.l205Unregister = this.l205Coordinator.registerParticipant({
        engineId: 'flash_loop',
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

  private activeMarketMeta(forMode: FlashLoopMode = this.mode): ActiveFlashLoopMarketMeta {
    const walletDesc = forMode === 'live' && this.wallet
      ? findFlashLoopMarketById(flashLoopMarketId(this.wallet))
      : null;
    const desc = walletDesc ?? getFlashLoopMarket(this.configState.config.marketKey ?? 'apyusd-usdc');
    return {
      marketKey: desc.key,
      marketIdLower: desc.marketId,
      loanTokenLower: desc.loanToken,
      loanSymbol: desc.loanSymbol,
      loanDecimals: desc.loanDecimals,
      collateralDecimals: desc.collateralDecimals,
      lltvBps: desc.lltvBps,
      requiresStrcHedge: desc.requiresStrcHedge,
    };
  }

  private hedgeActiveForCurrentConfig(forMode: FlashLoopMode = this.mode): boolean {
    return this.activeMarketMeta(forMode).requiresStrcHedge && this.configState.config.enableBinanceHedge;
  }

  private checkLiveMarketConfigMismatch(): string | null {
    if (!this.wallet) return null;
    const liveMarketMeta = this.activeMarketMeta('live');
    const cfgMarketKey = this.configState.config.marketKey ?? 'apyusd-usdc';
    if (cfgMarketKey !== liveMarketMeta.marketKey) {
      return `当前策略配置市场（${cfgMarketKey}）与已绑定实盘金库链上市场（${liveMarketMeta.marketKey}）不一致，禁止以跨市场参数启动实盘`;
    }
    return null;
  }

  private resolvePositionMarketIdLower(pos: FlashLoopPositionRecord): string {
    const trimmed = pos.marketId?.trim();
    return trimmed ? trimmed.toLowerCase() : getFlashLoopMarket('apyusd-usdc').marketId.toLowerCase();
  }

  private releaseL205Activation(): void {
    if (!this.l205Coordinator || this.l205ActivationToken === null) return;
    this.l205Coordinator.releaseActivation('flash_loop', this.l205ActivationToken);
    this.l205ActivationToken = null;
  }

  private readSelfLedger(accountKey: string): ApyxL205ParticipantLedger {
    let hasUnknownBinding = false;
    let hasAttention = false;
    let ownNetShort = '0';
    let ledgerError: string | null = null;
    const unsettledOrders: Array<{ clientOrderId: string; remoteId: string | null }> = [];
    let hasLiveOnAccount = false;

    const activeLive = this.store.listActivePositions('live');
    for (const p of activeLive) {
      const hasStrcExposure = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
      if (!hasStrcExposure) {
        if (p.status === 'attention' && p.binanceAccountKey === accountKey) {
          hasAttention = true;
          hasLiveOnAccount = true;
        }
        continue;
      }
      if (!p.binanceAccountKey) {
        hasUnknownBinding = true;
        continue;
      }
      if (p.binanceAccountKey !== accountKey) continue;
      hasLiveOnAccount = true;
      if (p.status === 'attention') hasAttention = true;
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') < 0) {
        ledgerError = `持仓 ${p.id.slice(0, 8)} 平空累计(${p.unwoundHedgeQty})超过开空(${p.hedgeQty})`;
      } else if (cmp(net, '0') > 0) {
        ownNetShort = add(ownNetShort, net);
      }
    }

    for (const h of this.store.listUnsettledHedges()) {
      if (h.mode !== 'live') continue;
      if (!h.binanceAccountKey) {
        hasUnknownBinding = true;
        continue;
      }
      if (h.binanceAccountKey !== accountKey) continue;
      hasLiveOnAccount = true;
      unsettledOrders.push({ clientOrderId: h.clientOrderId, remoteId: h.remoteId });
    }

    const pendingOpenOnAccount = this.store.listPendingExecTxs('live').some(tx => {
      if (tx.kind !== 'open' || !tx.contextJson) return false;
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<OpenTxContext>;
        if (!ctx.enableBinanceHedge) return false;
        if (!ctx.binanceAccountKey) return true;
        return ctx.binanceAccountKey === accountKey;
      } catch {
        return true;
      }
    });

    const selfKey = this.hedger.accountKey();
    const isRunningOnAccount = this.mode === 'live'
      && (this.status === 'running' || this.status === 'paused')
      && this.hedgeActiveForCurrentConfig()
      && selfKey === accountKey;
    const isAutoResumeOnAccount = this.pendingAutoResume?.intent.mode === 'live'
      && this.pendingAutoResume.intent.enableBinanceHedge
      && this.pendingAutoResume.intent.binanceAccountKey === accountKey;

    return {
      hasUnknownBinding,
      hasAttention,
      ownNetShort,
      ledgerError,
      unsettledOrders,
      inFlightCount: this.hedger.activeInFlightCount(),
      activeOnAccount: isRunningOnAccount || isAutoResumeOnAccount || hasLiveOnAccount || pendingOpenOnAccount,
    };
  }

  private persistAliveHeartbeat(force = false): void {
    if (this.closed) return;
    if (!force && this.status !== 'running' && this.status !== 'paused') return;
    const t = this.now();
    if (!force && t - this.lastAliveWriteAt < ALIVE_HEARTBEAT_WRITE_MS) return;
    this.lastAliveWriteAt = t;
    try {
      this.store.setMeta('last_alive_at', String(t));
    } catch {
      // ignore transient meta write error
    }
  }

  private pruneReceiptSearches(): void {
    if (this.closed || this.receiptSearches.size === 0) return;
    const activeHashes = new Set<string>();
    for (const tx of this.store.listPendingExecTxs('live')) activeHashes.add(tx.txHash.toLowerCase());
    for (const tx of this.store.listTipConfirmedTxs('live')) activeHashes.add(tx.txHash.toLowerCase());
    for (const key of [...this.receiptSearches.keys()]) {
      if (!activeHashes.has(key.toLowerCase())) {
        this.receiptSearches.delete(key);
      }
    }
  }

  private currentWalletFingerprint(): FlashLoopWalletFingerprint | null {
    if (!this.wallet) return null;
    return {
      vaultAddress: flashLoopVaultAddress(this.wallet),
      operatorAddress: flashLoopOperatorAddress(this.wallet),
      expectedOwner: flashLoopExpectedOwner(this.wallet),
      expectedCodeHash: flashLoopExpectedCodeHash(this.wallet),
      marketId: flashLoopMarketId(this.wallet),
    };
  }

  private walletFingerprintMatches(expected: FlashLoopWalletFingerprint | null): boolean {
    const actual = this.currentWalletFingerprint();
    if (!expected || !actual) return false;
    return expected.vaultAddress === actual.vaultAddress
      && expected.operatorAddress === actual.operatorAddress
      && expected.expectedOwner === actual.expectedOwner
      && expected.expectedCodeHash === actual.expectedCodeHash
      && expected.marketId === actual.marketId;
  }

  private persistRuntimeIntent(desiredStatus: 'running' | 'paused'): void {
    const isLive = this.mode === 'live';
    const fp = isLive ? this.currentWalletFingerprint() : null;
    if (isLive && !fp) return;
    const hedgeEnabledAndConfirmed = isLive
      && this.configState.config.enableBinanceHedge
      && this.confirmedBinanceAccountKey !== null;
    const intent: FlashLoopRuntimeIntent = {
      version: 1,
      desiredStatus,
      mode: this.mode,
      configRevision: this.configState.revision,
      walletFingerprint: fp,
      enableBinanceHedge: isLive ? hedgeEnabledAndConfirmed : this.configState.config.enableBinanceHedge,
      binanceAccountKey: hedgeEnabledAndConfirmed ? this.confirmedBinanceAccountKey : null,
      updatedAt: this.now(),
    };
    this.store.saveRuntimeIntent(intent);
  }

  private clearPendingAutoResumeAndIntent(resetView = true): void {
    this.pendingAutoResume = null;
    this.store.clearRuntimeIntent();
    if (resetView) this.autoResumeView = idleAutoResumeView();
  }

  private clearLiveAutoResumeIfAny(): void {
    if (this.pendingAutoResume?.intent.mode === 'live') {
      this.pendingAutoResume = null;
      this.autoResumeView = idleAutoResumeView();
    }
    const raw = this.store.getRuntimeIntentRaw();
    if (raw) {
      const parsed = parseFlashLoopRuntimeIntent(raw);
      if (!parsed.ok || parsed.intent.mode === 'live') {
        this.store.clearRuntimeIntent();
      }
    }
  }

  private blockAutoResume(intent: FlashLoopRuntimeIntent | null, reason: string, attempts = 0): void {
    this.pendingAutoResume = null;
    try {
      this.store.clearRuntimeIntent();
    } catch (err) {
      this.log(`清除循环贷 runtime_intent 失败：${sanitizeFlashLoopError(err)}`);
    }
    this.autoResumeView = {
      state: 'blocked',
      targetStatus: intent?.desiredStatus ?? null,
      targetMode: intent?.mode ?? null,
      message: reason,
      at: this.now(),
      attempts,
      lastError: reason,
    };
    this.log(`循环贷自动恢复已阻止：${reason}`);
    this.onAlert?.('apyx-fault', `【Apyx 循环贷自动恢复已阻止】${reason}`);
  }

  private initAutoResumeFromDisk(): void {
    const raw = this.store.getRuntimeIntentRaw();
    if (!raw) return;
    const parsed = parseFlashLoopRuntimeIntent(raw);
    if (!parsed.ok) {
      this.blockAutoResume(null, `循环贷持久化运行意图损坏（${parsed.error}），已清空并保持停止`);
      return;
    }
    const intent = parsed.intent;
    const at = this.now();

    // P2-3：停机超时 TTL 检查（优先取 last_drained_at / last_alive_at / intent.updatedAt 中最新值）
    const parseMetaTs = (key: string): number | null => {
      const v = this.store.getMeta(key);
      if (!v) return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const lastDrainedAt = parseMetaTs('last_drained_at');
    const lastAliveAt = parseMetaTs('last_alive_at');
    const lastKnownActiveAt = Math.max(
      lastDrainedAt ?? 0,
      lastAliveAt ?? 0,
      intent.updatedAt,
    );
    if (this.autoResumeMaxDowntimeMs > 0 && at - lastKnownActiveAt > this.autoResumeMaxDowntimeMs) {
      const mins = Math.round((at - lastKnownActiveAt) / 60_000);
      this.blockAutoResume(
        intent,
        `服务停机时长已达 ${mins} 分钟（超过自动恢复 TTL 上限 ${Math.round(this.autoResumeMaxDowntimeMs / 60_000)} 分钟），已拒绝自动恢复并保持停止`,
      );
      return;
    }

    // P2-3：持久化滑窗崩溃重启上限（防止崩溃-自动恢复无限循环）
    let recentRestarts: number[] = [];
    try {
      const rawArr = this.store.getMeta('auto_resume_restarts');
      if (rawArr) {
        const arr = JSON.parse(rawArr) as unknown;
        if (Array.isArray(arr)) {
          recentRestarts = arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && at - n <= this.autoResumeCrashWindowMs);
        }
      }
    } catch {
      recentRestarts = [];
    }
    if (recentRestarts.length >= this.autoResumeMaxCrashesInWindow) {
      this.store.setMeta('auto_resume_restarts', JSON.stringify(recentRestarts));
      this.blockAutoResume(
        intent,
        `近 ${Math.round(this.autoResumeCrashWindowMs / 60_000)} 分钟内已累计自动恢复重启 ${recentRestarts.length} 次（达上限 ${this.autoResumeMaxCrashesInWindow} 次），已熔断自动恢复`,
      );
      return;
    }

    if (this.haltReason !== null) {
      this.blockAutoResume(intent, `存在未清除的循环贷熔断停机原因，已拒绝自动恢复：${this.haltReason}`);
      return;
    }
    if (intent.configRevision !== this.configState.revision) {
      this.blockAutoResume(intent, `循环贷参数版本已变更（重启前 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
      return;
    }
    if (intent.mode === 'live') {
      if (this.walletError || !this.wallet) {
        this.blockAutoResume(intent, `磁盘循环贷热钱包不可用或已移除（${this.walletError ?? '未配置'}），已拒绝自动恢复实盘`);
        return;
      }
      if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
        this.blockAutoResume(intent, '循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
        return;
      }
      const marketMismatch = this.checkLiveMarketConfigMismatch();
      if (marketMismatch) {
        this.blockAutoResume(intent, marketMismatch);
        return;
      }
      const needHedgeBindingCheck = this.hedgeActiveForCurrentConfig('live')
        || this.store.listActivePositions('live').some(p => !isZero(sub(p.hedgeQty, p.unwoundHedgeQty)) || p.status === 'hedging')
        || this.store.listUnsettledHedges().some(h => h.mode === 'live');
      if (needHedgeBindingCheck) {
        const expectedAccKey = intent.binanceAccountKey
          ?? this.store.listActivePositions('live').find(p => p.binanceAccountKey)?.binanceAccountKey
          ?? this.store.listUnsettledHedges().find(h => h.mode === 'live' && h.binanceAccountKey)?.binanceAccountKey
          ?? null;
        if (this.hedgeActiveForCurrentConfig('live') && (!intent.enableBinanceHedge || !intent.binanceAccountKey)) {
          this.blockAutoResume(intent, '当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
          return;
        }
        if (expectedAccKey && (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== expectedAccKey)) {
          this.blockAutoResume(intent, 'Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
          return;
        }
      }
    }
    recentRestarts.push(at);
    try {
      this.store.setMeta('auto_resume_restarts', JSON.stringify(recentRestarts));
    } catch {
      // ignore meta write error
    }
    this.pendingAutoResume = {
      intent,
      createdAt: at,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
    };
    this.autoResumeView = {
      state: 'pending',
      targetStatus: intent.desiredStatus,
      targetMode: intent.mode,
      message: `服务重启后正在核验并自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`,
      at,
      attempts: 0,
      lastError: null,
    };
  }

  private scheduleHalt(reason: string, kind: FlashLoopHaltKind = 'security'): void {
    const p = this.triggerHalt(reason, kind).catch(err => {
      this.log(`异步触发循环贷熔断异常：${sanitizeFlashLoopError(err)}`);
    }).finally(() => {
      this.pendingHalts.delete(p);
    });
    this.pendingHalts.add(p);
  }

  private async triggerHalt(reason: string, kind: FlashLoopHaltKind = 'security'): Promise<void> {
    this.controlEpoch++;
    this.stopBlockWatcher();
    this.stopMevShareStream();
    this.releaseL205Activation();
    const hadPending = this.pendingAutoResume;
    this.pendingAutoResume = null;
    this.confirmedBinanceAccountKey = null;
    if (hadPending || this.autoResumeView.state === 'pending') {
      this.autoResumeView = {
        state: 'blocked',
        targetStatus: hadPending?.intent.desiredStatus ?? this.autoResumeView.targetStatus,
        targetMode: hadPending?.intent.mode ?? this.autoResumeView.targetMode,
        message: `触发循环贷熔断停机，已终止自动恢复：${reason}`,
        at: this.now(),
        attempts: (hadPending?.attempts ?? this.autoResumeView.attempts) + 1,
        lastError: reason,
      };
    }
    // 红线 #4：安全类熔断优先级永远高于运维类熔断，绝不被后续 ops 降级覆写
    const effectiveKind: FlashLoopHaltKind = this.haltKind === 'security' || kind === 'security' ? 'security' : 'ops';
    const prevSavedHaltMode = this.store.getMeta('halt_mode');
    const effectiveHaltMode: FlashLoopMode = this.mode === 'live' || prevSavedHaltMode === 'live' ? 'live' : 'observe';
    if (this.status === 'halted' && this.haltReason === reason && this.haltKind === effectiveKind && prevSavedHaltMode === effectiveHaltMode) return;
    this.status = 'halted';
    this.haltReason = reason;
    this.haltKind = effectiveKind;
    this.lastError = reason;
    try {
      this.store.tx(() => {
        this.store.setMeta('halt_reason', reason);
        this.store.setMeta('halt_kind', effectiveKind);
        this.store.setMeta('halt_mode', effectiveHaltMode);
        this.store.clearRuntimeIntent();
      });
    } catch (err) {
      this.log(`落盘 halt_reason 失败：${sanitizeFlashLoopError(err)}`);
    }
    this.onAlert?.('apyx-fault', `【Apyx 循环贷熔断停机（${effectiveKind === 'security' ? '安全级' : '运维级'}）】${reason}`);
  }

  private setLastKnownCappedCr(cr: number | null): void {
    const next = cr !== null && Number.isFinite(cr) && cr > 0 ? cr : null;
    this.lastKnownCappedCr = next;
    try {
      this.store.setLastKnownCappedCr(next);
    } catch {
      // ignore transient meta write error
    }
  }

  /** P1 #3（feed-store #10/#35）：允许运维人工重置循环贷进程内缓存的 apyVaultRatePeak（接收 http.ts 透传的 feedRes.peak，缺参时仅采信新鲜且 <=100 的已确认峰值）。 */
  resetVaultRatePeak(overridePeak?: number | null): { previousPeak: number | null; peak: number | null } {
    const previousPeak = this.apyVaultRatePeak;
    let nextPeak: number | null;
    if (overridePeak !== undefined) {
      nextPeak = overridePeak !== null && Number.isFinite(overridePeak) && overridePeak > 0 && overridePeak <= MAX_SANE_VAULT_RATE
        ? overridePeak
        : null;
    } else {
      const snap = this.getMonitorSnapshot();
      const confirmed = snap.protocol.apyVaultRatePeak;
      const rpcFresh = snap.sources.rpc.ok && !snap.stale;
      nextPeak = rpcFresh
        && typeof confirmed === 'number'
        && Number.isFinite(confirmed)
        && confirmed > 0
        && confirmed <= MAX_SANE_VAULT_RATE
        ? confirmed
        : null;
    }
    this.apyVaultRatePeak = nextPeak;
    return { previousPeak, peak: nextPeak };
  }

  /** 跨轨道契约（供 http.ts 调用）：允许运维人工重置循环贷进程内及持久化缓存的 apxSupplyBaseline，行为对齐 resetVaultRatePeak。 */
  async resetSupplyBaseline(
    overrideSupply?: number | null,
  ): Promise<{ previousSupply: number | null; baselineSupply: number | null }> {
    const previousSupply = this.apxSupplyBaseline;
    let nextBaseline: number | null;
    if (overrideSupply !== undefined) {
      nextBaseline = overrideSupply !== null && Number.isFinite(overrideSupply) && overrideSupply > 0
        ? overrideSupply
        : null;
    } else {
      const snap = this.getMonitorSnapshot();
      const confirmed = snap.protocol.apxTotalSupply;
      const rpcFresh = snap.sources.rpc.ok && !snap.stale;
      nextBaseline = rpcFresh && typeof confirmed === 'number' && Number.isFinite(confirmed) && confirmed > 0
        ? confirmed
        : null;
    }
    this.apxSupplyBaseline = nextBaseline;
    try {
      this.store.setMeta('apx_supply_baseline', nextBaseline !== null ? String(nextBaseline) : null);
    } catch {
      // ignore transient meta write error
    }
    return { previousSupply, baselineSupply: nextBaseline };
  }

  private resolveEthPriceUsd(): number {
    try {
      const val = this.getEthPriceUsd?.();
      if (typeof val === 'number' && Number.isFinite(val) && val > 100 && val < 1_000_000) {
        return val;
      }
    } catch {
      // ignore provider failure and fall back to conservative estimate
    }
    return DEFAULT_ETH_PRICE_USD;
  }

  private resolveEffectiveWsUrl(): string | null {
    return resolveFlashLoopWsRpcUrl(this.wallet);
  }

  operatorAddress(): string | null {
    return this.wallet ? flashLoopOperatorAddress(this.wallet) : null;
  }

  vaultAddress(): string | null {
    return this.wallet ? flashLoopVaultAddress(this.wallet) : null;
  }

  walletAddresses(): string[] {
    const out = new Set<string>();
    const op = this.operatorAddress();
    const vault = this.vaultAddress();
    if (op) out.add(op);
    if (vault) out.add(vault);
    return [...out];
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (this.pendingAutoResume !== null) return true;
    if (this.store.listActivePositions().length > 0) return true;
    if (this.store.listPendingTxs().length > 0) return true;
    if (this.store.listTipConfirmedTxs('live').length > 0) return true;
    if (this.onchainStatus?.positionState && this.onchainStatus.positionState.debt > 0n) return true;
    return false;
  }

  /** 供 oil 开关及 L205 跨模块隔离使用。 */
  busy(): string[] {
    const reasons: string[] = [];
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      reasons.push('Apyx apyUSD 循环贷处于实盘运行/暂停态，请先在循环贷页签停止实盘');
    } else if (this.pendingAutoResume?.intent.mode === 'live') {
      reasons.push('Apyx apyUSD 循环贷正在等待重启自动恢复实盘，请等待恢复完成或取消自动恢复');
    }
    const livePositions = this.store.listActivePositions('live');
    if (livePositions.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${livePositions.length} 笔未平仓实盘持仓`);
    }
    const pendingTxs = this.store.listPendingExecTxs('live');
    if (pendingTxs.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${pendingTxs.length} 笔在途链上交易`);
    }
    const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    if (unsettledHedges.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
    }
    return reasons;
  }

  /** 供 CoW ApyxExecEngine、native-spread 与 cex-wick L205 双向防撞使用（P1-7 加固）。 */
  busySymbols(): ReadonlySet<string> {
    if (this.busy().length > 0 && this.hedgeActiveForCurrentConfig('live')) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    const activeLive = this.store.listActivePositions('live');
    const hasHedgeExposureOrPending = activeLive.some(p =>
      cmp(sub(p.hedgeQty, p.unwoundHedgeQty), '0') > 0
      || p.status === 'hedging'
      || (p.status === 'attention' && (!isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.binanceAccountKey !== null)),
    );
    if (hasHedgeExposureOrPending) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    const pendingOpensWithHedge = this.store.listPendingExecTxs('live').some(tx => {
      if (tx.kind !== 'open' || !tx.contextJson) return false;
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<OpenTxContext>;
        return ctx.enableBinanceHedge === true;
      } catch {
        // P1-7：JSON 损坏时 fail-closed 视为占用 STRCUSDT
        return true;
      }
    });
    if (pendingOpensWithHedge) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    return new Set();
  }

  command(requestId: string, subject: string): FlashLoopCommandRecord | null {
    return this.store.getCommand(requestId, subject);
  }

  private recordVerifiedHttpBlock(blockNumber: number, observedAtMs = this.now()): void {
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return;
    const prev = this.lastVerifiedHttpBlock;
    if (prev) {
      const elapsedBlocks = Math.ceil(Math.max(0, observedAtMs - prev.observedAtMs) / 12_000);
      const maxAllowed = prev.blockNumber + elapsedBlocks + MAX_RPC_HEAD_JUMP_BLOCKS;
      if (blockNumber > maxAllowed) {
        this.log(`忽略异常跳变的 HTTP 块高 #${blockNumber}（基线 #${prev.blockNumber}，上限 #${maxAllowed}）`);
        return;
      }
      if (blockNumber < prev.blockNumber) return;
    }
    this.lastVerifiedHttpBlock = { blockNumber, observedAtMs };
  }

  private resetBlockHeightState(clearOnchain = false): void {
    this.lastBlockNumber = null;
    this.lastVerifiedHttpBlock = null;
    this.lastBlockHead = null;
    this.lastConsumedBlockHeadHash = null;
    this.pendingBlockNumber = null;
    this.cachedFailoverRpc?.rpc.resetHighWatermark();
    this.cachedFailoverRpc = null;
    this.vaultSeenHeight.clear();
    this.lastFarDeadlineAlertAt.clear();
    if (clearOnchain) {
      this.onchainStatus = null;
      this.onchainError = null;
    }
  }

  private syncHealedWatermark(newHeight: number, observedAtMs: number): void {
    if (!Number.isSafeInteger(newHeight) || newHeight <= 0) return;
    const prevHttp = this.lastVerifiedHttpBlock?.blockNumber ?? 0;
    if (prevHttp === 0 || prevHttp - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS || newHeight >= prevHttp) {
      this.lastVerifiedHttpBlock = { blockNumber: newHeight, observedAtMs };
    }
    if (this.wallet) {
      const key = this.vaultHeightKey(this.wallet);
      const prevSeen = this.vaultSeenHeight.get(key);
      if (prevSeen && prevSeen.height - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
        this.vaultSeenHeight.set(key, { height: newHeight, observedAtMs });
      }
    }
    if (this.lastBlockNumber !== null && this.lastBlockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      this.lastBlockNumber = newHeight;
      this.lastBlockHead = null;
      this.lastConsumedBlockHeadHash = null;
      this.pendingBlockNumber = null;
    }
    if (this.onchainStatus && this.onchainStatus.blockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      this.onchainStatus = null;
      this.onchainError = null;
    }
    this.watcher?.resetHighWatermark(newHeight, observedAtMs);
    this.log(`循环贷多 RPC 高水位自愈至 #${newHeight}，已同步下调引擎已核实高度基线（原 HTTP 基线 #${prevHttp}）`);
  }

  private async verifyWsMainnetChainId(wsUrl: string, signal: AbortSignal): Promise<void> {
    const WsCtor = this.WebSocketImpl
      ?? (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WsCtor) {
      throw new ContractError(400, 'ws_chain_verify_failed', '当前运行时缺少 WebSocket 实现，无法校验 WS RPC 链编号');
    }
    const wsLabel = sanitizeEndpointLabel(wsUrl);
    const verifySignal = anySignal([signal], 5_000);
    let activeSock: InstanceType<WebSocketConstructor>;
    try {
      activeSock = new WsCtor(wsUrl);
    } catch (err) {
      throw new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 连接初始化失败：${sanitizeFlashLoopError(err)}`);
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const reqId = 1;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        activeSock.removeEventListener('open', onOpen);
        activeSock.removeEventListener('message', onMessage);
        activeSock.removeEventListener('error', onError);
        activeSock.removeEventListener('close', onClose);
        verifySignal.removeEventListener('abort', onAbort);
        try { activeSock.close(1000, 'chain-verify-done'); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => {
        finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} eth_chainId 校验超时或已中止`));
      };
      const onOpen = (): void => {
        try {
          activeSock.send(JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'eth_chainId', params: [] }));
        } catch (err) {
          finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 发送 eth_chainId 失败：${sanitizeFlashLoopError(err)}`));
        }
      };
      const onMessage = (rawEvent: unknown): void => {
        const rawData = rawEvent && typeof rawEvent === 'object' && 'data' in rawEvent
          ? (rawEvent as { data: unknown }).data
          : rawEvent;
        let text: string | null = null;
        if (typeof rawData === 'string') text = rawData;
        else if (rawData instanceof Uint8Array) text = Buffer.from(rawData).toString('utf8');
        else if (rawData instanceof ArrayBuffer) text = Buffer.from(rawData).toString('utf8');
        if (!text) return;
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const msg = parsed as { id?: unknown; result?: unknown; error?: unknown };
        if (msg.id !== reqId) return;
        if (msg.error) {
          const errText = typeof (msg.error as { message?: unknown }).message === 'string'
            ? (msg.error as { message: string }).message
            : 'eth_chainId 返回错误';
          finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} eth_chainId 校验失败：${sanitizeFlashLoopError(errText)}`));
          return;
        }
        const normalized = typeof msg.result === 'string' ? msg.result.trim().toLowerCase() : '';
        const parsedCid = /^0x[0-9a-f]+$/.test(normalized) ? BigInt(normalized) : null;
        if (parsedCid !== ETH_MAINNET_CHAIN_ID) {
          finish(new ContractError(
            400,
            'wrong_chain',
            `WS 端点 ${wsLabel} 返回链编号 ${normalized || String(msg.result)}，并非以太坊主网（0x1），已拒绝保存`,
          ));
          return;
        }
        finish();
      };
      const onError = (rawEvent: unknown): void => {
        const detail = rawEvent && typeof rawEvent === 'object' && 'message' in rawEvent
          ? String((rawEvent as { message: unknown }).message)
          : '连接错误';
        finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 连接失败：${sanitizeFlashLoopError(detail)}`));
      };
      const onClose = (rawEvent: unknown): void => {
        const code = rawEvent && typeof rawEvent === 'object' && 'code' in rawEvent
          ? Number((rawEvent as { code: unknown }).code)
          : 0;
        finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 在返回 eth_chainId 前关闭${code ? ` (code=${code})` : ''}`));
      };
      if (verifySignal.aborted) {
        onAbort();
        return;
      }
      activeSock.addEventListener('open', onOpen);
      activeSock.addEventListener('message', onMessage);
      activeSock.addEventListener('error', onError);
      activeSock.addEventListener('close', onClose);
      verifySignal.addEventListener('abort', onAbort, { once: true });
      if (activeSock.readyState === 1) {
        onOpen();
      }
    });
  }

  private purgeRevokedWalletMemory(reason: string): void {
    this.wallet = null;
    this.onchainStatus = null;
    this.onchainError = reason;
    this.latestQuote = null;
    this.lastWalletPollAt = 0;
    this.resetBlockHeightState();
    this.walletEpoch++;
    if (this.pendingAutoResume?.intent.mode === 'live') {
      const pending = this.pendingAutoResume;
      this.blockAutoResume(pending.intent, reason, pending.attempts + 1);
    }
    this.log(reason);
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      this.scheduleHalt('磁盘循环贷热钱包凭据已被移除或篡改（L207）');
    }
  }

  /** L207：读写或签名前核对 apyx-flash-loop-wallet.json 仍在磁盘且 5 元组身份未变，被删除或篡改则立即吊销内存私钥。 */
  private ensureWalletOnDisk(expected: FlashLoopWalletFile): FlashLoopWalletFile | null {
    let disk: FlashLoopWalletFile | null = null;
    try {
      disk = readFlashLoopWallet(this.dataDir);
    } catch {
      disk = null;
    }
    if (
      !disk
      || disk.operatorPrivateKey !== expected.operatorPrivateKey
      || lower(disk.vaultAddress) !== lower(expected.vaultAddress)
      || lower(disk.expectedOwner) !== lower(expected.expectedOwner)
      || disk.expectedCodeHash.toLowerCase() !== expected.expectedCodeHash.toLowerCase()
      || disk.marketId.toLowerCase() !== expected.marketId.toLowerCase()
    ) {
      this.purgeRevokedWalletMemory('磁盘上的 apyx-flash-loop-wallet.json 已被移除或更换，热钱包已立即吊销');
      return null;
    }
    return disk;
  }

  private reloadWalletFromDisk(): void {
    cleanFlashLoopWalletTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    this.onchainStatus = null;
    this.onchainError = null;
    this.resetBlockHeightState();

    try {
      const loaded = readFlashLoopWallet(this.dataDir);
      if (loaded) {
        const opAddr = flashLoopOperatorAddress(loaded);
        const vaultAddr = flashLoopVaultAddress(loaded);
        const others = this.otherWallets();
        if (others.some(o => isAddress(o) && (lower(o) === opAddr || lower(o) === vaultAddr))) {
          this.walletError = '已录入循环贷钱包与平台其他模块（ASTER / MEV / CoW）共用地址，已拒绝采用';
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
        }
      }
    } catch (error) {
      this.walletError = sanitizeFlashLoopError(error);
      this.log(`读取循环贷钱包失败：${this.walletError}`);
    }
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private enqueueTxWork<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.txExecQueue.then(fn, fn);
    this.txExecQueue = next.catch(() => undefined);
    return next;
  }

  private async runIdempotent<T>(
    operation: string,
    requestId: string,
    subject: string,
    payload: unknown,
    referenceKind: string,
    execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>,
  ): Promise<T> {
    const payloadHash = hashPayload(operation, payload);
    const existing = this.store.getCommand(requestId, subject);
    if (existing) {
      if (existing.operation !== operation || existing.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
      }
      if (existing.state === 'rejected') {
        const errBody = (() => { try { return JSON.parse(existing.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
        throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
      }
      return JSON.parse(existing.responseJson) as T;
    }

    const flightKey = `${subject}\0${requestId}`;
    const running = this.inFlightCommands.get(flightKey);
    if (running) {
      if (running.operation !== operation || running.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
      }
      return running.promise as Promise<T>;
    }

    const task = this.enqueueLifecycle(async () => {
      const recheck = this.store.getCommand(requestId, subject);
      if (recheck) {
        if (recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
          throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
        }
        if (recheck.state === 'rejected') {
          const errBody = (() => { try { return JSON.parse(recheck.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
          throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
        }
        return JSON.parse(recheck.responseJson) as T;
      }

      let dispatched = false;
      const markDispatched = () => { dispatched = true; };
      try {
        const { referenceId, value } = await execute(markDispatched);
        this.store.saveCommand({
          requestId,
          subject,
          operation,
          state: 'accepted',
          rejectionCode: null,
          referenceKind,
          referenceId,
          payloadHash,
          responseJson: JSON.stringify(value),
          acceptedAt: this.now(),
        });
        return value;
      } catch (error) {
        const isPreflightDefinitive = !dispatched
          && error instanceof ContractError
          && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
        if (isPreflightDefinitive) {
          this.store.saveCommand({
            requestId,
            subject,
            operation,
            state: 'rejected',
            rejectionCode: rejectionCodeOf(error),
            referenceKind,
            referenceId: 'rejected',
            payloadHash,
            responseJson: JSON.stringify({ status: error.status, code: error.code, message: error.message }),
            acceptedAt: this.now(),
          });
        }
        throw error;
      }
    }).finally(() => {
      this.inFlightCommands.delete(flightKey);
    });

    this.inFlightCommands.set(flightKey, { subject, operation, payloadHash, promise: task });
    return task;
  }

  // ---- Block Head Watcher ----

  private stopBlockWatcher(): void {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
    this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
  }

  private stopMevShareStream(): void {
    if (this.mevShareStream) {
      this.mevShareStream.stop();
      this.mevShareStream = null;
    }
    this.mevShareStatus = null;
  }

  private startMevShareStream(): void {
    this.stopMevShareStream();
    if (this.closed || this.draining || this.status !== 'running' || this.mode !== 'live') return;
    if (!this.configState.config.mevShareEnabled || !this.wallet) return;
    try {
      const stream = createMevShareStream({
        fetchImpl: this.fetchImpl,
        now: this.now,
        onHint: hint => {
          void this.onMevShareHint(hint).catch(err => {
            this.log(`MEV-Share hint 处理异常：${sanitizeFlashLoopError(err)}`);
          });
        },
        onStatusChange: st => {
          this.mevShareStatus = st;
        },
        log: (level, message) => {
          if (level === 'error' || level === 'warn') this.log(`[mev-share:${level}] ${message}`);
        },
      });
      this.mevShareStream = stream;
      stream.start();
      this.mevShareStatus = stream.getStatus();
    } catch (err) {
      this.log(`启动 MEV-Share SSE 流失败：${sanitizeFlashLoopError(err)}`);
    }
  }

  private startBlockWatcher(): void {
    this.stopBlockWatcher();
    if (this.closed || this.draining || this.status !== 'running') return;
    const wsUrl = this.resolveEffectiveWsUrl();
    const watcher = createBlockHeadWatcher({
      wsUrl,
      httpPollFallbackMs: 2_500,
      expectedChainId: ETH_MAINNET_CHAIN_ID,
      getHttpAnchor: () => this.lastVerifiedHttpBlock,
      maxWsAheadBlocks: 16,
      readLatestBlock: async signal => {
        const snap = this.getMonitorSnapshot();
        const fallbackFromSnapshot = (): BlockHeadInfo | null => {
          if (snap.stale || !snap.blockNumber || !snap.blockTimestamp) return null;
          const nowMs = this.now();
          if (!vaultHeadIsCurrent(snap.blockNumber, snap.blockTimestamp, nowMs, 0)) return null;
          return {
            number: snap.blockNumber,
            hash: null,
            parentHash: null,
            timestamp: snap.blockTimestamp,
            baseFeePerGasWei: null,
          };
        };
        if (!this.wallet) return fallbackFromSnapshot();
        try {
          const rpc = this.createExecutionRpc(this.wallet, signal ?? this.ioStopCtrl.signal);
          const blockReplies = await rpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
          const rawBlock = blockReplies[0]?.ok ? blockReplies[0].result as Record<string, unknown> | null : null;
          if (rawBlock && typeof rawBlock === 'object') {
            const num = parseHexBigInt(rawBlock.number);
            if (num !== null && num > 0n && num <= BigInt(Number.MAX_SAFE_INTEGER)) {
              const blockNumber = Number(num);
              const tsSec = parseHexBigInt(rawBlock.timestamp);
              const tsMs = tsSec !== null && tsSec > 0n && tsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
                ? Number(tsSec) * 1000
                : null;
              const nowMs = this.now();
              if (tsMs === null || !vaultHeadIsCurrent(blockNumber, tsMs, nowMs, 0)) {
                this.log(`HTTP 兜底轮询区块 #${blockNumber} 缺少有效时间戳或滞后/超前，已拒绝（禁止回退无时间戳 eth_blockNumber）`);
                return null;
              }
              this.recordVerifiedHttpBlock(blockNumber, nowMs);
              // R10 + P2-2：HTTP 兜底轮询仅传递区块时间戳供 watcher 核验并更新 lastHttpAnchor，保持 hash/baseFee 为 null，
              // 避免阻塞同高度真实 WS newHeads 补全 lastHead，也不将 HTTP 轮询伪装为 WS 区块头跳过链上块头读取
              return {
                number: blockNumber,
                hash: null,
                parentHash: null,
                timestamp: tsMs,
                baseFeePerGasWei: null,
              };
            }
          }
        } catch {
          // fallback to fresh monitor snapshot block
        }
        return fallbackFromSnapshot();
      },
      onNewBlock: (blockNumber, _receivedAt, _source, head) => {
        this.onBlockHead(blockNumber, head);
      },
      onSwapLog: event => {
        this.onCurveSwapLog(event);
      },
      onStatusChange: status => {
        this.watcherStatus = status;
      },
      log: (level, message) => {
        if (level === 'error' || level === 'warn') this.log(`[watcher:${level}] ${message}`);
      },
      WebSocketImpl: this.WebSocketImpl,
      now: this.now,
    });
    this.watcher = watcher;
    watcher.start();
    this.watcherStatus = watcher.getStatus();
    this.startMevShareStream();
  }

  private onCurveSwapLog(event: CurveSwapLogEvent): void {
    if (event.removed || this.closed || this.draining || this.status !== 'running') return;
    const t = this.now();
    if (t - this.lastSwapTriggerAt < 1_500) return;
    this.lastSwapTriggerAt = t;
    this.onWakeFeed?.();
    const targetBlock = event.blockNumber ?? this.lastBlockNumber ?? this.getMonitorSnapshot().blockNumber;
    if (targetBlock !== null && targetBlock > 0) {
      this.onBlockHead(targetBlock);
    }
  }

  private async onMevShareHint(hint: MevShareHintEvent): Promise<void> {
    if (
      this.closed || this.draining || this.status !== 'running' || this.mode !== 'live'
      || !this.configState.config.mevShareEnabled || !this.wallet
    ) {
      return;
    }
    // P1-13：单飞锁 + hint.hash LRU 去重（上限 256）+ 2s 节流，防止突发 SSE 提示并发撞锁/刷爆 RPC
    if (this.mevShareInFlight) return;
    const hintHashLower = hint.hash.toLowerCase();
    if (this.mevShareSeenHints.has(hintHashLower)) return;
    const t = this.now();
    if (this.lastMevShareAttemptAt > 0 && t - this.lastMevShareAttemptAt < 2_000) return;
    this.mevShareSeenHints.set(hintHashLower, t);
    while (this.mevShareSeenHints.size > 256) {
      const oldestKey = this.mevShareSeenHints.keys().next().value;
      if (oldestKey === undefined) break;
      this.mevShareSeenHints.delete(oldestKey);
    }
    this.lastMevShareAttemptAt = t;
    this.mevShareInFlight = true;
    try {
      const tickEpoch = this.controlEpoch;
      const tickSessionId = this.sessionId;
      if (this.store.listPendingExecTxs('live', this.vaultAddress(), this.operatorAddress()).length > 0) return;
      if (this.cooldownUntil !== null && t < this.cooldownUntil) return;
      const snap = this.getMonitorSnapshot();
      const strc = await this.sampleStrcPrice(snap, this.ioStopCtrl.signal);
      if (this.controlEpoch !== tickEpoch || this.status !== 'running' || this.ioStopCtrl.signal.aborted) return;
      const ctx = this.deriveMarketContext(snap, strc.price, this.mode, strc.fromBinanceConnector);
      const gate = this.checkOpenSafetyGates(snap, strc.fresh, ctx, t, { checkOpportunity: false, forMevShare: true });
      if (!gate.ok) {
        // P1 #8：MEV-Share hint 路径必须尊重安全门禁的熔断结果（如 cr_step_drop / apy_vault_rate_drawdown / apx_supply_spike / vault_paused）
        if (gate.halt) {
          await this.triggerHalt(gate.message, gate.haltKind ?? 'security');
        } else if (!gate.silent) {
          this.lastError = gate.message;
        }
        return;
      }
      // 仅在折价已接近触发区或同块大额 swap hint 时尝试同块 Backrun（canRevert=false 零失败 Gas）
      const hintPolicy = resolveFlashLoopEntryPolicy(
        this.configState.config,
        ctx.discountPct,
        { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
      );
      if (ctx.discountPct !== null && ctx.discountPct < hintPolicy.entryMinDiscountPct - 2) return;
      const baseBlock = this.lastBlockNumber ?? this.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
      if (baseBlock <= 0) return;
      await this.executeOpenLoop({
        blockNumber: baseBlock,
        snap,
        ctx,
        routerPreference: this.configState.config.routerPreference,
        equityUsdc: this.configState.config.equityPerTradeUsdc,
        expectedEpoch: tickEpoch,
        expectedSessionId: tickSessionId,
        signal: this.ioStopCtrl.signal,
        manual: false,
        mevShareHint: hint,
      }).catch(err => {
        this.log(`MEV-Share Backrun 跳过（${hint.hash.slice(0, 12)}）：${sanitizeFlashLoopError(err)}`);
      });
    } finally {
      this.mevShareInFlight = false;
    }
  }

  /** 单飞处理区块头推进：新块到达立即调度块 N+1 评估，并发到达时合并至最新块号绝不重叠。 */
  private onBlockHead(blockNumber: number, head?: BlockHeadInfo): void {
    if (this.closed || this.draining) return;
    if (head && (this.lastBlockHead === null || head.number >= this.lastBlockHead.number)) {
      this.lastBlockHead = head;
    }
    if (this.lastBlockNumber === null || blockNumber > this.lastBlockNumber) {
      this.lastBlockNumber = blockNumber;
    }
    if (this.blockEvalInFlight) {
      this.pendingBlockNumber = Math.max(this.pendingBlockNumber ?? 0, blockNumber);
      return;
    }
    const run = async (initialBlock: number): Promise<void> => {
      let currentBlock: number | null = initialBlock;
      while (currentBlock !== null && !this.closed && !this.draining && this.status === 'running') {
        const blockToEval = currentBlock;
        this.pendingBlockNumber = null;
        try {
          await this.evaluateBlock(blockToEval, this.ioStopCtrl.signal);
        } catch (error) {
          this.lastError = sanitizeFlashLoopError(error);
          this.log(`区块 #${blockToEval} 评估异常：${this.lastError}`);
        }
        currentBlock = this.pendingBlockNumber;
      }
    };
    const p = run(blockNumber).finally(() => {
      if (this.blockEvalInFlight === p) this.blockEvalInFlight = null;
    });
    this.blockEvalInFlight = p;
  }

  // ---- Boot Recovery & Onchain Sync ----

  async recoverOnBoot(signal: AbortSignal): Promise<void> {
    if (this.rotatingOperator) return;
    if (this.bootRecoveryPromise) return this.bootRecoveryPromise;
    const p = this.runBootRecovery(signal).finally(() => {
      if (this.bootRecoveryPromise === p) this.bootRecoveryPromise = null;
    });
    this.bootRecoveryPromise = p;
    return p;
  }

  private async resumePositionUnwind(pos: FlashLoopPositionRecord, signal: AbortSignal): Promise<void> {
    if (this.store.getMeta(`late_open_sale:${pos.id}`) !== null || this.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) return;
    const posCol = BigInt(pos.collateralApyRaw);
    const closedCol = BigInt(pos.closedCollateralApyRaw);
    const remCol = posCol > closedCol ? posCol - closedCol : 0n;
    if (this.store.getMeta(`manual_short_close:${pos.id}`) !== null && (remCol > 0n || BigInt(pos.borrowSharesRaw) > 0n)) {
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: manualShortCloseReason(pos), updatedAt: this.now() });
      return;
    }
    const target = cumulativeUnwindForCollateral(pos, closedCol);
    let unwindOk = true;
    if (cmp(target, pos.unwoundHedgeQty) > 0) {
      const issue = this.hedger.accountIssue(pos);
      if (issue) {
        this.store.updatePosition({ ...pos, status: 'attention', attentionReason: issue, updatedAt: this.now() });
        this.scheduleHalt(`恢复平空账户校验失败：${issue}`, 'security');
        unwindOk = false;
      } else {
        const unwindRes = await this.hedger.unwindTo(pos.id, target, this.configState.config, signal);
        unwindOk = unwindRes.ok;
      }
    }
    if (unwindOk && !signal.aborted) {
      this.finishSaleUnwind(pos);
    }
  }

  private provedSale(pos: FlashLoopPositionRecord, hash = pos.closeTxHash, closed = pos.closedCollateralApyRaw) {
    if (!this.wallet || !hash || pos.status === 'closed' || this.hedger.pendingOpenEvidence(pos)
      || this.store.getMeta(`reorg_ledger_hold:${pos.id}`) || this.store.getMeta(`collateral_sale_hold:${pos.id}`)) return null;
    const tx = this.store.getTxByHash(hash);
    if (tx?.kind !== 'deloop' || tx.mode !== 'live' || tx.status !== 'confirmed'
      || (tx.finalityState !== 'tip_confirmed' && tx.finalityState !== 'finalized') || unverifiedTip(tx)
      || this.tipOrphanedTxIds.has(tx.id) || this.tipProbeFailedTxIds.has(tx.id)) return null;
    const ctx = JSON.parse(tx.contextJson!) as Partial<DeLoopTxContext> & {
      withdrawnCollateralRaw?: string; collateralSpentRaw?: string; swapProceedsRaw?: string; repaidAssetsRaw?: string; allocations?: SaleAllocation[]; saleAllocationBlock?: string;
    };
    const vault = this.vaultAddress(), market = this.activeMarketMeta('live').marketIdLower;
    if (!vault || tx.walletAddress?.toLowerCase() !== vault || !this.positionBelongsToMarket(pos, vault, market)
      || typeof ctx.marketId !== 'string' || ctx.marketId.toLowerCase() !== market || !rawAmount(ctx.withdrawnCollateralRaw)
      || ctx.collateralSpentRaw !== ctx.withdrawnCollateralRaw || BigInt(ctx.withdrawnCollateralRaw) <= 0n
      || !rawAmount(closed) || !rawAmount(pos.collateralApyRaw) || BigInt(closed) > BigInt(pos.collateralApyRaw)) return null;
    const key = JSON.stringify([tx.txHash.toLowerCase(), closed, pos.collateralApyRaw]);
    let allocation: SaleAllocation | undefined;
    if (ctx.saleAllocationBlock === tx.blockHash && Array.isArray(ctx.allocations)) {
      allocation = ctx.allocations.find(a => a?.positionId === pos.id);
    } else {
      // 旧库 tip 保留逐仓前置快照。按原顺序、原抵押分母和末仓余数重放同一笔回执的分摊。
      const saved = this.store.getMeta(`deloop_applied:${tx.id}`);
      let snapshots: ReorgPositionSnapshot[] | null = null;
      try { if (saved) snapshots = JSON.parse(saved); } catch { return null; }
      if (Array.isArray(snapshots) && snapshots.length) {
        const remaining: bigint[] = [];
        const ids = new Set<string>();
        for (const s of snapshots) {
          const owner = s && typeof s.positionId === 'string' && this.store.getPosition(s.positionId);
          if (!owner || !this.positionBelongsToMarket(owner, vault, market) || !rawAmount(owner.collateralApyRaw)
            || ids.has(owner.id) || !rawAmount(s.prevClosedCollateralApyRaw) || BigInt(s.prevClosedCollateralApyRaw) > BigInt(owner.collateralApyRaw)) return null;
          ids.add(owner.id);
          remaining.push(BigInt(owner.collateralApyRaw) - BigInt(s.prevClosedCollateralApyRaw));
        }
        const denominator = remaining.reduce((sum, amount) => sum + amount, 0n), withdrawn = BigInt(ctx.withdrawnCollateralRaw);
        if (withdrawn > denominator) return null;
        let allocated = 0n;
        for (const [i, s] of snapshots.entries()) {
          const part = i === snapshots.length - 1 ? withdrawn - allocated : withdrawn * remaining[i]! / denominator;
          allocated += part;
          if (s.positionId === pos.id) allocation = { positionId: pos.id, previousHash: s.prevCloseTxHash, previousClosed: s.prevClosedCollateralApyRaw,
            withdrawn: part.toString(), proceeds: s.appliedSwapUsdcRaw!, repaid: s.appliedRepaidUsdcRaw! };
        }
      } else if ((tx.positionId === pos.id && !ctx.closeAll || Array.isArray(ctx.targetPositionIds)
        && ctx.targetPositionIds.length === 1 && ctx.targetPositionIds[0] === pos.id) && ctx.withdrawnCollateralRaw === closed) {
        allocation = { positionId: pos.id, previousHash: null, previousClosed: '0', withdrawn: closed, proceeds: ctx.swapProceedsRaw!, repaid: ctx.repaidAssetsRaw! };
      } else if (!saved && !ctx.saleAllocationBlock && Array.isArray(ctx.targetPositionIds) && ctx.targetPositionIds.includes(pos.id)
        && this.store.getMeta(`late_open_sale:${pos.id}`) === key) {
        // 旧版已逐仓保存的目标仍能证明应平比例，缺失的分仓现金流不能据此补算。
        return { key, allocation: null };
      }
    }
    if (!allocation || !rawAmount(allocation.previousClosed) || !rawAmount(allocation.withdrawn)
      || BigInt(allocation.withdrawn) > BigInt(ctx.withdrawnCollateralRaw)
      || BigInt(allocation.previousClosed) + BigInt(allocation.withdrawn) !== BigInt(closed)
      || BigInt(allocation.previousClosed) > 0n && typeof allocation.previousHash !== 'string') return null;
    return { key, allocation };
  }

  private rememberSaleUnwinds(): void {
    const pendingOpens = new Set(this.store.listUnsettledHedges().filter(h => h.mode === 'live' && h.role === 'hedge').map(h => h.positionId));
    for (const pos of this.store.listActivePositions('live')) {
      const key = `late_open_sale:${pos.id}`;
      if (!pos.closeTxHash || this.store.getMeta(key) !== null || !rawAmount(pos.closedCollateralApyRaw) || !rawAmount(pos.collateralApyRaw)) continue;
      const remaining = sub(cumulativeUnwindForCollateral(pos, BigInt(pos.closedCollateralApyRaw)), pos.unwoundHedgeQty);
      if (!pendingOpens.has(pos.id) && (cmp(remaining, '0') <= 0 || partialSaleRemainder(pos, remaining, this.hedger.lastRules()))) continue;
      const sale = this.provedSale(pos);
      if (sale) {
        if (!this.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) this.store.setMeta(key, sale.key);
      }
      else if (pos.status === 'unwinding' && this.wallet && this.positionBelongsToMarket(pos, this.vaultAddress()!, this.activeMarketMeta('live').marketIdLower)) {
        const tx = this.store.getTxByHash(pos.closeTxHash);
        if (tx?.kind === 'deloop' && tx.status === 'confirmed' && tx.finalityState === 'finalized' && !unverifiedTip(tx)) {
          this.store.updatePosition({ ...pos, status: 'attention', attentionReason: '规范售出回执缺少本仓可核对的抵押分摊，请人工核对', updatedAt: this.now() });
        }
      }
    }
  }

  private async retrySaleUnwinds(signal: AbortSignal, positionIds?: string[], urgent = true): Promise<void> {
    for (const id of positionIds ?? this.store.listActivePositions('live').map(p => p.id)) {
      if (signal.aborted || this.closed) return;
      const pos = this.store.getPosition(id);
      if (!pos || pos.status === 'closed') continue;
      const key = `late_open_sale:${pos.id}`, saved = this.store.getMeta(key);
      const targetKey = saleUnwindTarget(pos), manualKey = `manual_sale_unwind:${targetKey}`, attemptsKey = `sale_unwind_attempts:${targetKey}`;
      if (this.store.getMeta(manualKey)) {
        if (saved) this.store.setMeta(key, null);
        continue;
      }
      if (!saved) {
        if (positionIds && pos.status === 'unwinding') this.finishSaleUnwind(pos);
        continue;
      }
      if (this.provedSale(pos)?.key !== saved || this.store.listUnsettledHedges().some(h => h.positionId === pos.id)) continue;
      const verified = () => {
        const fresh = this.store.getPosition(pos.id);
        return !!fresh && !this.store.getMeta(manualKey) && this.store.getMeta(key) === saved && this.provedSale(fresh)?.key === saved;
      };
      const target = cumulativeUnwindForCollateral(pos, BigInt(pos.closedCollateralApyRaw));
      const keepForManual = (reason: string) => this.store.tx(() => {
        if (!verified()) return;
        const fresh = this.store.getPosition(id)!;
        const prior = pos.status === 'attention' ? pos.attentionReason : null;
        this.store.setMeta(manualKey, JSON.stringify({ txHash: fresh.closeTxHash, target, unwound: fresh.unwoundHedgeQty, reason, at: this.now() }));
        this.store.setMeta(key, null);
        this.store.updatePosition({ ...fresh, status: 'attention', attentionReason: prior && !prior.includes(reason) ? `${prior}；${reason}` : prior ?? reason, updatedAt: this.now() });
      });
      if (cmp(target, pos.unwoundHedgeQty) > 0) {
        const bindingIssue = this.hedger.accountIssue(pos);
        if (bindingIssue) {
          const reason = `平仓后平空账户校验失败：${bindingIssue}`;
          keepForManual(reason);
          this.scheduleHalt(reason, 'security');
          continue;
        }
        const outcome = await this.hedger.unwindTo(pos.id, target, this.configState.config, signal, undefined, urgent, false, { attemptsKey, verified });
        if (!outcome.ok) {
          if (!signal.aborted && !outcome.retryable && !this.store.listUnsettledHedges().some(h => h.positionId === pos.id)) {
            keepForManual(outcome.attentionReason ?? '该笔规范撤押的 STRC 平空未完成，须人工核对');
            continue;
          }
          const after = this.store.getPosition(pos.id);
          if (pos.status === 'attention' && pos.attentionReason && after?.attentionReason === outcome.attentionReason
            && after.attentionReason && !pos.attentionReason.includes(after.attentionReason)) {
            this.store.updatePosition({ ...after, attentionReason: `${pos.attentionReason}；${after.attentionReason}`, updatedAt: this.now() });
          }
          continue;
        }
      }
      if (!verified()) continue;
      const fresh = this.store.getPosition(pos.id)!;
      if (this.store.listUnsettledHedges().some(h => h.positionId === pos.id)) continue;
      const currentTarget = cumulativeUnwindForCollateral(fresh, BigInt(fresh.closedCollateralApyRaw));
      if (cmp(currentTarget, target) > 0) continue;
      const gap = sub(currentTarget, fresh.unwoundHedgeQty);
      if (cmp(gap, '0') > 0 && !partialSaleRemainder(fresh, gap, this.hedger.lastRules())) {
        keepForManual(`规范撤押仍应平 ${gap} STRC，受原账户可平量或 Binance 数量规则限制，须人工核对`);
        continue;
      }
      this.store.setMeta(key, null);
      this.store.setMeta(attemptsKey, null);
      if (fresh.status === 'unwinding') this.finishSaleUnwind(fresh);
    }
  }

  private finishSaleUnwind(pos: FlashLoopPositionRecord): void {
    this.tryFinalizePosition(pos.id, false);
    const latest = this.store.getPosition(pos.id);
    if (!latest || latest.status !== 'unwinding') return;
    if (BigInt(latest.closedCollateralApyRaw) !== BigInt(pos.closedCollateralApyRaw)) return;
    if (this.store.listUnsettledHedges().some(h => h.positionId === pos.id)) return;
    const concurrentDeloop = [
      ...this.store.listPendingExecTxs(latest.mode),
      ...this.store.listTipConfirmedTxs(latest.mode).filter(tx => (
        unverifiedTip(tx) || this.tipProbeFailedTxIds.has(tx.id) || this.tipOrphanedTxIds.has(tx.id)
      )),
    ].some(tx => tx.kind === 'deloop' && this.deloopTxTargetsPosition(tx, pos.id));
    if (concurrentDeloop) return;
    if (BigInt(latest.closedCollateralApyRaw) < BigInt(latest.collateralApyRaw)) {
      this.store.updatePosition({ ...latest, status: 'hedged', updatedAt: this.now() });
    }
  }

  private async runBootRecovery(signal: AbortSignal): Promise<void> {
    const epoch = this.walletEpoch;
    try {
      if (this.wallet) {
        await this.refreshWalletOnchainState(signal, true);
        if (epoch !== this.walletEpoch) return;
      }
      await this.reconcilePendingTxs(signal);
      if (epoch !== this.walletEpoch) return;

      this.rememberSaleUnwinds();
      const hedgeRecov = await this.hedger.recoverUnsettledHedges(signal);
      this.nextHedgeRecheckAt = this.now() + UNSETTLED_HEDGE_RECHECK_MS;
      if (epoch !== this.walletEpoch) return;
      if (hedgeRecov.attentionIds.length > 0) {
        this.log(`冷启动恢复发现 ${hedgeRecov.attentionIds.length} 笔需人工核对的 STRC 对冲仓`);
      }
      await this.retrySaleUnwinds(signal);

      // 恢复在途对冲/平仓持仓（实盘已确认开仓但崩溃前未完成对冲时立即补对冲；崩溃遗留 unwinding 且无在途 deloop 时补平剩余空单，P0-3 / P1-6 / P2-6）
      const activeLive = this.store.listActivePositions('live');
      const pendingDeloops = this.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
      const unverified = this.store.listTipConfirmedTxs('live').filter(unverifiedTip);
      for (const pos of activeLive) {
        if (signal.aborted || this.closed) break;
        if (unverified.some(t => (t.kind === 'open' && t.txHash === pos.openTxHash) || (t.kind === 'deloop' && this.deloopTxTargetsPosition(t, pos.id)))) continue;
        if (this.store.getMeta(`late_open_sale:${pos.id}`) !== null) continue;
        if (pos.status === 'hedging') {
          if (this.configState.config.enableBinanceHedge) {
            const outcome = await this.hedger.hedgePosition(pos.id, this.configState.config, signal);
            if (outcome.ok) {
              const fresh = this.store.getPosition(pos.id);
              if (fresh && fresh.status === 'hedging') {
                this.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: this.now() });
              }
            }
          } else {
            // P2-6：崩溃重启前对冲未完成但当前已关闭 enableBinanceHedge，绝不永久搁置在 hedging 状态
            const marketSpec = (pos.marketId ? findFlashLoopMarketById(pos.marketId) : null)
              ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc');
            const needsHedge = marketSpec.requiresStrcHedge && pos.hedgeRatio > 0;
            if (!needsHedge) {
              this.store.updatePosition({ ...pos, status: 'hedged', updatedAt: this.now() });
            } else {
              const reason = '冷启动恢复发现持仓在 STRC 对冲完成前已关闭对冲开关（enableBinanceHedge=false），存在未对冲裸露风险，请人工核对';
              this.store.updatePosition({
                ...pos,
                status: 'attention',
                attentionReason: reason,
                updatedAt: this.now(),
              });
              this.scheduleHalt(reason, 'ops');
            }
          }
        } else if (pos.status === 'attention' && pos.attentionReason?.startsWith('已请求仅平空单，')) {
          const reason = manualShortCloseReason(pos);
          if (pos.attentionReason !== reason) this.store.updatePosition({ ...pos, attentionReason: reason, updatedAt: this.now() });
        } else if (pos.status === 'unwinding') {
          const hasPendingDeloop = pendingDeloops.some(tx => this.deloopTxTargetsPosition(tx, pos.id));
          if (!hasPendingDeloop) {
            await this.resumePositionUnwind(pos, signal);
          }
        }
      }

      if (signal.aborted || this.closed) {
        this.bootRecovered = false;
        this.bootRecoveryError = '冷启动核对被中止';
        return;
      }

      this.bootRecovered = true;
      this.bootRecoveryError = null;
    } catch (error) {
      if (epoch !== this.walletEpoch) return;
      this.bootRecovered = false;
      this.bootRecoveryError = sanitizeFlashLoopError(error);
    }
  }

  private vaultHeightKey(wallet: FlashLoopWalletFile): string {
    return [
      flashLoopVaultAddress(wallet),
      flashLoopExpectedOwner(wallet),
      flashLoopExpectedCodeHash(wallet),
      flashLoopMarketId(wallet),
    ].join('|');
  }

  private findForeignLiveState(targetVaultLower: string): {
    foreignPosCount: number;
    foreignTxCount: number;
    foreignHedgeCount: number;
  } {
    const activeLive = this.store.listActivePositions('live');
    const foreignPos = activeLive.filter(p => !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower);
    const foreignTxs = this.store.listPendingExecTxs('live').filter(t => !t.walletAddress || lower(t.walletAddress) !== targetVaultLower);
    const foreignHedges = this.store.listUnsettledHedges().filter(h => {
      if (h.mode !== 'live') return false;
      const p = this.store.getPosition(h.positionId);
      return !p || !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower;
    });
    return {
      foreignPosCount: foreignPos.length,
      foreignTxCount: foreignTxs.length,
      foreignHedgeCount: foreignHedges.length,
    };
  }

  private createExecutionRpc(wallet: FlashLoopWalletFile | null, signal: AbortSignal): RpcClient {
    const urls = resolveFlashLoopRpcUrls(wallet, this.configState.config.rpcUrls);
    const useFailover = urls.length > 1 && (
      !this.customRpcFactory
      || (wallet?.rpcUrls?.length ?? 0) > 0
      || this.configState.config.rpcUrls.length > 0
    );
    if (useFailover) {
      // P2：复用持久化 failover RPC 实例以跨调用保留各端点冷却时间与高水位（尤其紧急停机与减险时免重复撞死节点）
      const urlsKey = urls.join('\0');
      const verifiedHttpHeight = this.lastVerifiedHttpBlock?.blockNumber ?? 0;
      if (!this.cachedFailoverRpc || this.cachedFailoverRpc.urlsKey !== urlsKey) {
        const onWatermarkHealed = (newHeight: number, observedAtMs: number) => {
          this.syncHealedWatermark(newHeight, observedAtMs);
        };
        const rpc = this.customRpcFactory
          ? createFailoverFlashLoopRpc({
            urls,
            createClient: url => this.customRpcFactory!(url, this.ioStopCtrl.signal),
            signal: this.ioStopCtrl.signal,
            now: this.now,
            initialHighWatermark: verifiedHttpHeight,
            onWatermarkHealed,
          })
          : createFailoverFlashLoopRpc({
            urls,
            fetchImpl: this.fetchImpl,
            signal: this.ioStopCtrl.signal,
            now: this.now,
            initialHighWatermark: verifiedHttpHeight,
            onWatermarkHealed,
          });
        this.cachedFailoverRpc = { urlsKey, rpc };
      }
      const persistent = this.cachedFailoverRpc.rpc;
      return signal === this.ioStopCtrl.signal ? persistent : wrapRpcWithAbortSignal(persistent, signal);
    }
    if (this.customRpcFactory) {
      return this.customRpcFactory(urls[0] ?? resolveFlashLoopRpcUrl(wallet), signal);
    }
    return this.makeRpc(resolveFlashLoopRpcUrl(wallet), signal);
  }

  private async readBoundFlashLoopVault(
    rpc: RpcClient,
    wallet: FlashLoopWalletFile,
    recordHeight = true,
    allowHeadReuse = false,
  ): Promise<FlashLoopOnchainStatus> {
    const key = this.vaultHeightKey(wallet);
    const seen = this.vaultSeenHeight.get(key);
    const seenHeight = seen?.height ?? 0;
    const nowBeforeRead = this.now();
    const maxHeightBeforeRead = seen
      ? seen.height + Math.ceil(Math.max(0, nowBeforeRead - seen.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
      : undefined;
    const head = allowHeadReuse ? this.lastBlockHead : null;
    const isFreshHead = head !== null && (
      head.number > seenHeight
      || (head.number === seenHeight && Boolean(head.hash) && head.hash !== this.lastConsumedBlockHeadHash)
    );
    const usableHeader = isFreshHead
      && head.timestamp !== null
      && head.baseFeePerGasWei !== null
      && vaultHeadIsCurrent(head.number, head.timestamp, nowBeforeRead, seenHeight, maxHeightBeforeRead)
      ? head
      : null;
    if (usableHeader && usableHeader.hash) {
      this.lastConsumedBlockHeadHash = usableHeader.hash;
    }
    const live = await readFlashLoopOnchainState(
      rpc,
      flashLoopVaultAddress(wallet),
      flashLoopOperatorAddress(wallet),
      flashLoopExpectedCodeHash(wallet),
      flashLoopMarketId(wallet),
      this.now,
      {
        ...(usableHeader ? { blockHeader: usableHeader } : {}),
        ...(wallet.adapterAddress ? { adapterAddress: wallet.adapterAddress } : {}),
      },
    );
    const nowAfterRead = this.now();
    // 须在 await 之后重读 vaultSeenHeight，确保读取期间 failover RPC 自愈同步下调后的基线立即生效
    const seenAfter = this.vaultSeenHeight.get(key);
    const seenHeightAfter = seenAfter?.height ?? 0;
    const maxHeightAfterRead = seenAfter
      ? seenAfter.height + Math.ceil(Math.max(0, nowAfterRead - seenAfter.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
      : undefined;
    const currentHead = vaultHeadIsCurrent(live.blockNumber, live.blockTimestamp, nowAfterRead, seenHeightAfter, maxHeightAfterRead);
    if (live.codeVerified && !live.error && !currentHead) {
      live.error = '节点最新区块滞后、超前或低于已核实的金库区块';
    }
    if (recordHeight && currentHead && live.codeVerified) {
      const prev = this.vaultSeenHeight.get(key);
      const nextHeight = Math.max(prev?.height ?? 0, live.blockNumber);
      this.vaultSeenHeight.set(key, { height: nextHeight, observedAtMs: nowAfterRead });
    }
    return live;
  }

  private async refreshWalletOnchainState(
    signal: AbortSignal,
    force = false,
    minBlockNumber?: number,
    allowHeadReuse = false,
  ): Promise<boolean> {
    if (!this.wallet || this.closed || signal.aborted) return false;
    const t = this.now();
    if (!force && minBlockNumber === undefined && t - this.lastWalletPollAt < WALLET_STATE_POLL_MS) {
      return Boolean(this.onchainStatus?.positionState && !this.onchainError && !this.onchainStatus.error);
    }
    const wallet = this.ensureWalletOnDisk(this.wallet);
    if (!wallet) return false;
    const epoch = this.walletEpoch;
    const rpc = this.createExecutionRpc(wallet, signal);
    const retryDelaysMs = minBlockNumber !== undefined ? [0, 250, 500, 1_000] : [0];
    let updated = false;
    for (let i = 0; i < retryDelaysMs.length; i++) {
      const delay = retryDelaysMs[i]!;
      if (delay > 0) await this.sleep(delay, signal);
      if (epoch !== this.walletEpoch || this.closed || signal.aborted) return false;
      const tryHeadReuse = allowHeadReuse && i === 0 && minBlockNumber === undefined;
      try {
        let next: FlashLoopOnchainStatus;
        try {
          next = await this.readBoundFlashLoopVault(rpc, wallet, true, tryHeadReuse);
        } catch (headErr) {
          // P2-1：WS 透传显式 blockTag 遇 header not found / unknown block / missing trie node 时，立即回退 'latest' 重试一次
          if (tryHeadReuse && isBlockStateNotFoundError(headErr) && epoch === this.walletEpoch && !this.closed && !signal.aborted) {
            next = await this.readBoundFlashLoopVault(rpc, wallet, true, false);
          } else {
            throw headErr;
          }
        }
        if (epoch !== this.walletEpoch || this.closed) return false;
        this.onchainStatus = next;
        this.onchainError = next.error;
        const polledAt = this.now();
        this.lastWalletPollAt = polledAt;
        updated = true;
        if (!next.error && next.codeVerified && next.blockNumber > 0) {
          this.recordVerifiedHttpBlock(next.blockNumber, polledAt);
          if (this.lastBlockNumber === null || next.blockNumber > this.lastBlockNumber) {
            this.lastBlockNumber = next.blockNumber;
          }
        }
        if (minBlockNumber === undefined || next.blockNumber >= minBlockNumber) {
          return Boolean(next.positionState && !next.error);
        }
      } catch (error) {
        if (epoch !== this.walletEpoch) return false;
        this.onchainError = sanitizeFlashLoopError(error);
        if (minBlockNumber === undefined || i === retryDelaysMs.length - 1) return false;
      }
    }
    if (minBlockNumber !== undefined) {
      if (!this.onchainStatus || this.onchainStatus.blockNumber < minBlockNumber) {
        return false;
      }
    }
    return updated && Boolean(this.onchainStatus?.positionState && !this.onchainError && !this.onchainStatus.error);
  }

  private async refreshL205Status(signal: AbortSignal, force = false): Promise<void> {
    if (!this.hedgeActiveForCurrentConfig()) {
      this.l205BlockedReason = null;
      return;
    }
    if (!this.binance || !this.binanceBinding) {
      this.l205BlockedReason = '未配置 Binance 执行账户（需先启用 oil 的 Binance 账户）';
      return;
    }
    const t = this.now();
    if (!force && t - this.lastL205CheckAt < L205_REFRESH_MS) return;
    this.lastL205CheckAt = t;

    try {
      const key = hedgeAccountKey(this.binanceBinding);
      if (!key) {
        this.l205BlockedReason = 'Binance 执行账户绑定无效';
        return;
      }

      // P1-7 / S5：接入共享 L205 协调器（支持 CoW 与循环贷共享 STRCUSDT 子账本，并在途严禁清错）
      if (this.l205Coordinator) {
        const res = await this.l205Coordinator.verifyAccount({
          engineId: 'flash_loop',
          binance: this.binance,
          binding: this.binanceBinding,
          signal,
          queued: force,
          extraExternal: {
            readLocalL205: this.readLocalL205,
            peerBusySymbols: this.peerBusySymbols,
          },
          selfLedgerFallback: this.readSelfLedger(key),
        });
        if (res.status === 'busy_inflight') {
          // 严禁在途清空既有 l205BlockedReason（fail-closed）
          return;
        }
        if (res.status === 'blocked') {
          this.l205BlockedReason = res.reason ?? 'L205 共享子账本核验未通过';
          if (res.driftKind === 'adl_deficit') {
            this.onAlert?.('apyx-fault', `【Apyx 循环贷 L205 ADL 告警】${this.l205BlockedReason}`);
          }
          return;
        }
        this.l205BlockedReason = null;
        return;
      }

      if (this.readLocalL205) {
        const local = this.readLocalL205();
        const hit = local.get(APYX_HEDGE_SYMBOL);
        if (hit) {
          this.l205BlockedReason = `L205 本地冲突：${hit}`;
          return;
        }
      }
      if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`;
        return;
      }
      // P1-7：在途对冲期间严禁清空既有阻断原因（绝不 fail-open）
      if (this.hedger.activeInFlightCount() > 0) {
        return;
      }

      const ledger = this.readSelfLedger(key);
      if (ledger.ledgerError) {
        this.l205BlockedReason = `L205 本地账本异常：${ledger.ledgerError}`;
        return;
      }
      if (ledger.hasUnknownBinding) {
        this.l205BlockedReason = 'L205 阻断：存在原 Binance 账户不明的实盘循环贷持仓或委托';
        return;
      }

      // 优先通过 binance.account() 强校验真实账户 UID + 持仓 + 挂单（P1-6 / P1-7）
      if (typeof this.binance.account === 'function') {
        const snap = await this.hedger.readBoundAccount(signal);
        if (this.hedger.activeInFlightCount() > 0) return;
        let remoteShort = '0';
        for (const row of snap.positions) {
          if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
          if (row.side === 'long' && !isZero(row.quantity)) {
            this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
            return;
          }
          if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
        }
        const diff = cmp(remoteShort, ledger.ownNetShort);
        if (diff !== 0) {
          this.l205BlockedReason = diff < 0
            ? `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）低于本模块账本（${ledger.ownNetShort}）（疑似 ADL 减仓或外部平仓）`
            : `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）超出本模块账本（${ledger.ownNetShort}）`;
          return;
        }
        const extOpen = snap.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
        if (extOpen.length > 0) {
          this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
          return;
        }
        this.l205BlockedReason = null;
        return;
      }

      if (this.binance.nativePositions) {
        const posSnap = await this.binance.nativePositions(this.binanceBinding, { symbols: [APYX_HEDGE_SYMBOL], signal });
        if (this.hedger.activeInFlightCount() > 0) return;
        let remoteShort = '0';
        for (const row of posSnap.positions) {
          if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
          if (row.side === 'long' && !isZero(row.quantity)) {
            this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
            return;
          }
          if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
        }
        if (cmp(remoteShort, ledger.ownNetShort) !== 0) {
          this.l205BlockedReason = `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）与本模块账本（${ledger.ownNetShort}）不一致`;
          return;
        }
      }
      if (this.binance.allOpenOrderSymbols) {
        const openSyms = await this.binance.allOpenOrderSymbols(this.binanceBinding, { signal });
        if (this.hedger.activeInFlightCount() > 0) return;
        if (openSyms.some(s => s.toUpperCase() === APYX_HEDGE_SYMBOL)) {
          this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
          return;
        }
      }
      this.l205BlockedReason = null;
    } catch (error) {
      this.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeFlashLoopError(error)}`;
    }
  }

  private async sampleStrcPrice(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{ price: number | null; fresh: boolean; fromBinanceConnector: boolean }> {
    const t = this.now();
    let price: number | null = null;
    let updatedAt: number | null = null;
    let fromBinanceConnector = false;
    let venue = 'none';
    if (this.hedger.configured()) {
      try {
        const book = await this.hedger.readBook(signal, STRC_MAX_STALE_MS);
        price = (Number(book.bid) + Number(book.ask)) / 2;
        updatedAt = book.receivedAt;
        fromBinanceConnector = true;
        venue = 'binance';
      } catch {
        if (this.mode === 'observe' && snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
          price = snap.strc.markPrice;
          updatedAt = snap.sources.strc.at;
          venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
        }
      }
    } else if (snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
      price = snap.strc.markPrice;
      updatedAt = snap.sources.strc.at;
      venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
    }

    const fresh = price !== null && updatedAt !== null && Math.max(0, t - updatedAt) <= STRC_MAX_STALE_MS;
    if (fresh && price !== null) {
      this.strcSamples.push({ at: t, price, venue });
      const cutoff = t - STRC_HISTORY_WINDOW_MS;
      while (this.strcSamples.length > 0 && this.strcSamples[0]!.at < cutoff) {
        this.strcSamples.shift();
      }
    }
    return { price: fresh ? price : null, fresh, fromBinanceConnector: fresh && fromBinanceConnector };
  }

  /** 签名前只取最新现场，不发起异步刷新。与实盘采样一致，已配置 Binance 时不能用监控价替代失效盘口。 */
  private openingStrcAtSign(snap: ApyxSnapshotView): { price: number | null; fromBinance: boolean } {
    const fromBinance = this.hedger.configured();
    const book = fromBinance ? this.hedger.lastBook() : null;
    const at = fromBinance ? book?.receivedAt : snap.sources.strc.at;
    const price = book ? (Number(book.bid) + Number(book.ask)) / 2
      : !fromBinance && snap.sources.strc.ok ? snap.strc.markPrice : null;
    const now = this.now();
    const fresh = at != null && Number.isFinite(at) && at <= now + 10_000 && now - at <= STRC_MAX_STALE_MS
      && price !== null && Number.isFinite(price) && price > 0;
    return { price: fresh ? price : null, fromBinance };
  }

  private computeStrcDrop5mPct(): number | null {
    if (this.strcSamples.length < 2) return null;
    const latest = this.strcSamples[this.strcSamples.length - 1]!;
    let sameVenueCount = 0;
    let high5m = latest.price;
    for (const s of this.strcSamples) {
      if (s.venue !== latest.venue) continue;
      if (latest.at - s.at <= 300_000) {
        sameVenueCount += 1;
        if (s.price > high5m) high5m = s.price;
      }
    }
    if (sameVenueCount < 2) return null;
    return high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
  }

  // ---- Market & Anchor Derivation ----

  private deriveMarketContext(
    snap: ApyxSnapshotView,
    strcOverride?: number | null,
    forMode: FlashLoopMode = this.mode,
    strcFromBinance?: boolean,
  ): {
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
  } {
    const cfg = this.configState.config;
    const marketMeta = this.activeMarketMeta(forMode);
    const market = snap.morpho.markets.find(m => lower(m.marketId) === marketMeta.marketIdLower) ?? null;
    const oc = this.onchainStatus;
    const marketOc = oc && this.wallet && lower(flashLoopMarketId(this.wallet)) === marketMeta.marketIdLower ? oc : null;
    const ps = marketOc?.positionState ?? null;
    const vs = marketOc?.vaultState ?? null;
    const loanDec = marketMeta.loanDecimals;
    const oracleDecimals = 36 + loanDec - marketMeta.collateralDecimals; // USDC=24, apxUSD=36

    const scaleToLoanRaw = (val: number | null | undefined): bigint | null => {
      if (val === null || val === undefined || !Number.isFinite(val) || val < 0) return null;
      const units6 = BigInt(Math.max(0, Math.round(val * 1e6)));
      return loanDec >= 6 ? units6 * (10n ** BigInt(loanDec - 6)) : units6 / (10n ** BigInt(6 - loanDec));
    };

    const availableUsdc6 = ps
      ? ps.morphoAvailableLoan
      : scaleToLoanRaw(market?.liquidityAssets);
    const availableUsdc = availableUsdc6 !== null ? scaleBigInt(availableUsdc6, loanDec, 2) : null;
    const totalSupplyRaw = scaleToLoanRaw(market?.supplyAssets);
    const totalBorrowRaw = scaleToLoanRaw(market?.borrowAssets);

    const oraclePrice24 = ps && ps.oraclePrice > 0n
      ? ps.oraclePrice
      : (market?.oraclePriceRaw && /^\d+$/.test(market.oraclePriceRaw) && BigInt(market.oraclePriceRaw) > 0n
        ? BigInt(market.oraclePriceRaw)
        : (market?.oraclePrice !== null && market?.oraclePrice !== undefined && Number.isFinite(market.oraclePrice) && market.oraclePrice > 0
          ? BigInt(Math.round(market.oraclePrice * 1e8)) * (10n ** BigInt(oracleDecimals - 8))
          : null));
    const oraclePrice = oraclePrice24 !== null ? scaleBigInt(oraclePrice24, oracleDecimals, 6) : null;

    const vaultRate18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
      ? BigInt(oc.vaultRate18)
      : (snap.protocol.apyVaultRate !== null && Number.isFinite(snap.protocol.apyVaultRate) && snap.protocol.apyVaultRate > 0
        ? BigInt(Math.round(snap.protocol.apyVaultRate * 1e8)) * 10n ** 10n
        : null);
    const vaultRate = vaultRate18 !== null ? scaleBigInt(vaultRate18, 18, 6) : null;

    const apxSpotBuyPrice = oc?.inlineCurveApxUsdc?.spotBuyPrice ?? snap.curves.apxUsdc.spotBuyPrice ?? snap.curves.apxUsdc.spotMidPrice;
    const apxSpotSellPrice = oc?.inlineCurveApxUsdc?.spotSellPrice ?? snap.curves.apxUsdc.spotSellPrice ?? snap.curves.apxUsdc.spotMidPrice;
    const apyInApxBuy = oc?.inlineCurveApyApx?.spotBuyPrice ?? snap.curves.apyApx.spotBuyPrice ?? snap.curves.apyApx.spotMidPrice ?? vaultRate;
    const apyInApxSell = oc?.inlineCurveApyApx?.spotSellPrice ?? snap.curves.apyApx.spotSellPrice ?? snap.curves.apyApx.spotMidPrice ?? vaultRate;

    let cappedCr: number | null;
    let liveEstimatedCr: number | null;
    let effectiveAnchorCr: number | null;
    let anchorOk: boolean;
    let anchorReason: string | null;
    let oracleSkewDetected = false;
    let offHours = false;
    let apySpotBuyPrice: number | null;
    let apySpotSellPrice: number | null;

    if (!marketMeta.requiresStrcHedge) {
      // Phase 1 A2：apyUSD / apxUSD 零 STRC 风险池，锚定 1 apxUSD * vaultRate
      cappedCr = 1;
      liveEstimatedCr = 1;
      effectiveAnchorCr = 1;
      anchorOk = vaultRate18 !== null && vaultRate18 > 0n;
      anchorReason = anchorOk ? null : '缺少 apyUSD/apxUSD 金库汇率 vaultRate';
      apySpotBuyPrice = apyInApxBuy;
      apySpotSellPrice = apyInApxSell;
    } else {
      const walletCrUsed = Boolean(oc?.cappedCr1e8 && BigInt(oc.cappedCr1e8) > 0n);
      cappedCr = walletCrUsed
        ? scaleBigInt(BigInt(oc!.cappedCr1e8!), 8, 6)
        : snap.protocol.cappedCr;
      // P0 #2：区分「行情 RPC 断源/陈旧」与「RPC 新鲜但链上 CR >2h 未更新（真实美股休市）」；行情陈旧时绝不误标 offHours！
      const nowMs = this.now();
      const feedRpcFresh = snap.sources.rpc.ok
        && !snap.stale
        && snap.protocol.cappedCrSampleFresh !== false
        && snap.protocol.cappedCrState !== 'stale_feed'
        && snap.sources.rpc.at !== null
        && nowMs - snap.sources.rpc.at <= Math.max(RPC_SNAP_MAX_STALE_MS, snap.staleAfterMs);
      const walletCrFresh = walletCrUsed
        && Boolean(oc && !oc.error && oc.cappedCrUpdatedAtMs !== null && nowMs - oc.checkedAt <= RPC_SNAP_MAX_STALE_MS);
      if (walletCrFresh) {
        offHours = oc!.checkedAt - oc!.cappedCrUpdatedAtMs! > APYX_REFERENCE.oracleOffHoursMs;
      } else {
        offHours = feedRpcFresh && snap.protocol.cappedCrOffHours === true;
      }
      const book = strcOverride === undefined ? this.hedger.lastBook() : null;
      const bookFresh = book && this.now() - book.receivedAt <= STRC_MAX_STALE_MS ? book : null;
      const strcLiveUsd = strcOverride !== undefined
        ? strcOverride
        : (bookFresh
          ? (Number(bookFresh.bid) + Number(bookFresh.ask)) / 2
          : (forMode === 'live' && (this.status === 'running' || this.status === 'paused')
            ? null
            : (snap.sources.strc.ok ? snap.strc.markPrice : null)));
      const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
      // v0.203.1：基准价属于快照那一轮 CR；钱包自读的 CR 已换轮次时不能再配旧基准。
      // 按喂价更新时间比较：两边对 CR 的小数位处理不同，数值不能直接比。
      const sameCrRound = !walletCrUsed
        || (oc!.cappedCrUpdatedAtMs !== null && oc!.cappedCrUpdatedAtMs === snap.protocol.cappedCrUpdatedAt);
      const liveFromBinance = strcOverride !== undefined
        ? Boolean(strcFromBinance)
        : Boolean(bookFresh);
      const strcRefUsd = sameCrRound
        ? anchorStrcRef(snap.protocol, liveFromBinance, snap.strc.primaryVenue)
        : null;
      const strcRefSource = strcRefUsd !== null ? snap.protocol.strcRefSource : null;
      const effectiveCrUpdatedAt = walletCrUsed
        ? (oc!.cappedCrUpdatedAtMs ?? null)
        : snap.protocol.cappedCrUpdatedAt;
      const strcOracleUpdatedAt = oc?.inlineStrcOracleUpdatedAtMs ?? snap.protocol.strcOracleUpdatedAt;
      const anchor = computeConservativeAnchor({
        cappedCr,
        cappedCrOffHours: offHours,
        cappedCrUpdatedAt: effectiveCrUpdatedAt,
        strcRefUsd,
        strcRefSource,
        strcOracleUpdatedAt,
        strcLiveUsd,
        nowMs: this.now(),
        minCappedCr,
        maxCappedCrStaleMs: CAPPED_CR_MAX_STALE_MS,
        maxOracleSkewMs: ORACLE_ASYNC_SKEW_MS,
      });
      liveEstimatedCr = anchor.liveEstimatedCr;
      effectiveAnchorCr = anchor.ok ? anchor.anchorCr : null;
      anchorOk = anchor.ok;
      anchorReason = anchor.reason;
      oracleSkewDetected = anchor.oracleSkewDetected === true;

      apySpotBuyPrice = apxSpotBuyPrice !== null && apyInApxBuy !== null
        ? Math.round(apxSpotBuyPrice * apyInApxBuy * 1e6) / 1e6
        : snap.ratios.apyImpliedUsd;
      apySpotSellPrice = apxSpotSellPrice !== null && apyInApxSell !== null
        ? Math.round(apxSpotSellPrice * apyInApxSell * 1e6) / 1e6
        : null;
    }

    // Phase 1 S3：统一 apyUSD 真实全净值开平仓口径（防 apyUSD/apxUSD 折价时盲目平仓）
    const navBuy = vaultRate18 !== null && effectiveAnchorCr !== null && apySpotBuyPrice !== null
      ? computeApyFullNavMetrics({
        marketKey: marketMeta.marketKey,
        apyExecPrice: apySpotBuyPrice,
        effectiveAnchorCr,
        vaultRate18,
      })
      : null;
    const navSell = vaultRate18 !== null && effectiveAnchorCr !== null && apySpotSellPrice !== null
      ? computeApyFullNavMetrics({
        marketKey: marketMeta.marketKey,
        apyExecPrice: apySpotSellPrice,
        effectiveAnchorCr,
        vaultRate18,
      })
      : null;

    const apyNavDiscountPct = navBuy?.ok ? Math.round(navBuy.discountPct * 100) / 100 : null;
    const apyNavExitCrRatioPct = navSell?.ok ? Math.round(navSell.crRatioPct * 100) / 100 : null;
    const legacyApxDiscountPct = marketMeta.requiresStrcHedge && effectiveAnchorCr !== null && effectiveAnchorCr > 0 && apxSpotBuyPrice !== null
      ? Math.round(((effectiveAnchorCr - apxSpotBuyPrice) / effectiveAnchorCr) * 10000) / 100
      : null;
    const discountPct = apyNavDiscountPct ?? legacyApxDiscountPct;

    const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
    const cfgMaxDebtRaw = scaleToLoanRaw(cfg.maxTotalDebtUsdc) ?? 0n;
    const baseMaxDebtRaw = vs ? (vs.maxTotalDebt < cfgMaxDebtRaw ? vs.maxTotalDebt : cfgMaxDebtRaw) : cfgMaxDebtRaw;
    const entryPolicy = resolveFlashLoopEntryPolicy(
      cfg,
      discountPct,
      {
        requiresStrcHedge: marketMeta.requiresStrcHedge,
        offHours,
        baseMaxDebtRaw,
        vaultMaxLtvBps,
        hasOnchainVaultState: Boolean(vs),
      },
    );
    // P0 #2：休市期间开仓安全 LTV 上限同步收紧至 offHoursOpenMaxSafeLtvPct，防止降杠杆后立即重开回高 LTV 陷入死循环
    const realAnchorLtvCapBps = !marketMeta.requiresStrcHedge
      ? entryPolicy.clampedTargetSafeLtvBps
      : (cappedCr !== null && effectiveAnchorCr !== null
        ? computeRealAnchorLtvCapBps(entryPolicy.effectiveTargetSafeLtvBps, cappedCr, effectiveAnchorCr, vaultMaxLtvBps)
        : null);

    const inlineBorrowApy = marketOc?.inlineBorrowApyPct !== null && marketOc?.inlineBorrowApyPct !== undefined && Number.isFinite(marketOc.inlineBorrowApyPct)
      ? marketOc.inlineBorrowApyPct / 100
      : null;
    const effectiveBorrowApy = inlineBorrowApy ?? market?.borrowApy ?? null;
    const effectiveTotalSupplyRaw = marketOc?.inlineMorphoMarket?.totalSupplyAssets ?? totalSupplyRaw;
    const effectiveTotalBorrowRaw = marketOc?.inlineMorphoMarket?.totalBorrowAssets ?? totalBorrowRaw;
    const effectiveUtil = marketOc?.inlineMorphoMarket && marketOc.inlineMorphoMarket.totalSupplyAssets > 0n
      ? Number((marketOc.inlineMorphoMarket.totalBorrowAssets * 10_000n) / marketOc.inlineMorphoMarket.totalSupplyAssets) / 10_000
      : (market?.utilization ?? null);

    // 以同一市场的计息时间和利率核算未结利息，事件对账仍保留链上原值。
    const lastUpdateSec: bigint | number | null = marketOc?.inlineMorphoMarket?.lastUpdate !== undefined && marketOc.inlineMorphoMarket.lastUpdate > 0n
      ? marketOc.inlineMorphoMarket.lastUpdate
      : (market?.lastUpdate !== null && market?.lastUpdate !== undefined && Number.isFinite(market.lastUpdate) && market.lastUpdate > 0
        ? Math.floor(market.lastUpdate / 1000)
        : null);
    const nowSecForAccrual = Math.max(
      Math.floor(this.now() / 1000),
      oc?.blockTimestamp ? Math.floor(oc.blockTimestamp / 1000) : 0,
    );
    const rateWadStr = marketOc?.inlineBorrowRatePerSecondWad ?? market?.borrowRatePerSecondRaw ?? null;
    const borrowRatePerSecondWad = rateWadStr && /^\d+$/.test(rateWadStr) ? BigInt(rateWadStr) : null;
    const accrual = ps && ps.debt > 0n ? {
      debtRaw: ps.debt,
      lastUpdateSec,
      nowSec: nowSecForAccrual,
      borrowRatePerSecondWad,
      borrowApyPct: effectiveBorrowApy !== null ? effectiveBorrowApy * 100 : null,
    } : null;
    const accruedDebtRaw = accrual ? estimateAccruedMorphoDebt(accrual) : (ps?.debt ?? null);

    let currentLtvPct: number | null = null;
    if (ps && accruedDebtRaw !== null && accruedDebtRaw > 0n) {
      let effLtvBps = Number(ps.ltvBps);
      if (accruedDebtRaw > ps.debt && ps.collateral > 0n && oraclePrice24 !== null && oraclePrice24 > 0n) {
        effLtvBps = Math.max(effLtvBps, morphoLtvBps(accruedDebtRaw, ps.collateral, oraclePrice24));
      }
      currentLtvPct = effLtvBps / 100;
    }
    // P0-3：即使周末 STRC 暴跌导致 liveEstimatedCr < minCappedCr 使开仓锚 fail-closed，减险投影 LTV 仍须使用 liveEstimatedCr 避免低估清算风险！
    const projectionAnchorCr = effectiveAnchorCr ?? liveEstimatedCr;
    const projectedLtvPct = currentLtvPct !== null
      ? (marketMeta.requiresStrcHedge && cappedCr !== null && projectionAnchorCr !== null && projectionAnchorCr > 0
        ? Math.round(computeProjectedLtvPct(currentLtvPct, cappedCr, projectionAnchorCr) * 100) / 100
        : currentLtvPct)
      : null;

    // P1-C1：Morpho 单例合约 loanToken 余额（优先同块 Multicall3 读取，缺失则回退 snap.morpho.flashLoanCaps）
    let morphoSingletonLoanBalanceRaw: bigint | null = null;
    if (marketOc?.morphoSingletonLoanBalance && /^\d+$/.test(marketOc.morphoSingletonLoanBalance)) {
      morphoSingletonLoanBalanceRaw = BigInt(marketOc.morphoSingletonLoanBalance);
    } else if (snap.morpho?.flashLoanCaps) {
      const capHuman = marketMeta.marketKey === 'apyusd-apxusd'
        ? snap.morpho.flashLoanCaps.apxUsd
        : snap.morpho.flashLoanCaps.usdc;
      morphoSingletonLoanBalanceRaw = scaleToLoanRaw(capHuman);
    }

    return {
      marketMeta,
      morphoMarket: market,
      availableUsdc6,
      availableUsdc,
      totalSupplyRaw: effectiveTotalSupplyRaw,
      totalBorrowRaw: effectiveTotalBorrowRaw,
      utilization: effectiveUtil,
      borrowApy: effectiveBorrowApy,
      oraclePrice24,
      oraclePrice,
      vaultRate18,
      vaultRate,
      cappedCr,
      liveEstimatedCr,
      effectiveAnchorCr,
      anchorOk,
      anchorReason,
      oracleSkewDetected,
      offHours,
      apxSpotBuyPrice,
      apxSpotSellPrice,
      apyInApxBuy,
      apyInApxSell,
      apySpotBuyPrice,
      apySpotSellPrice,
      discountPct,
      apyNavDiscountPct,
      apyNavExitCrRatioPct,
      realAnchorLtvCapBps,
      vaultMaxLtvClamped: entryPolicy.vaultMaxLtvClamped,
      activeLadderRungIndex: entryPolicy.matchedRungIndex,
      activeLadderMinDiscountPct: entryPolicy.matchedRung?.minDiscountPct ?? null,
      activeLadderMaxDebtSharePct: entryPolicy.matchedRung?.maxDebtSharePct ?? null,
      activeLadderTargetSafeLtvPct: entryPolicy.matchedRung?.targetSafeLtvPct ?? null,
      offHoursHoldMaxSafeLtvPct: entryPolicy.offHoursHoldMaxSafeLtvPct,
      currentLtvPct,
      projectedLtvPct,
      accruedDebtRaw,
      openingAccrual: accrual,
      openingBasis: openingBasis(marketOc),
      morphoSingletonLoanBalanceRaw,
    };
  }

  // ---- Block N+1 Evaluation & Execution ----

  private checkFundamentalAnomalies(
    snap: ApyxSnapshotView,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
  ): { ok: true } | { ok: false; code: string; message: string; halt: boolean; haltKind: FlashLoopHaltKind } {
    const cfg = this.configState.config;

    // 1) apyVaultRate 回撤 > 1 bps -> 安全级熔断（P1 #3：仅从 feed.ts 经连续确认且 <=100 的 apyVaultRatePeak 推进本地峰值，禁止拿单拍原始 vaultRate 污染峰值！）
    let drawdownBps = snap.protocol.apyVaultRateDrawdownBps ?? null;
    const confirmedPeak = snap.protocol.apyVaultRatePeak;
    if (
      typeof confirmedPeak === 'number'
      && Number.isFinite(confirmedPeak)
      && confirmedPeak > 0
      && confirmedPeak <= MAX_SANE_VAULT_RATE
      && (this.apyVaultRatePeak === null || confirmedPeak > this.apyVaultRatePeak)
    ) {
      this.apyVaultRatePeak = confirmedPeak;
    }
    if (
      drawdownBps === null
      && this.apyVaultRatePeak !== null
      && this.apyVaultRatePeak > 0
      && ctx.vaultRate !== null
      && Number.isFinite(ctx.vaultRate)
      && ctx.vaultRate > 0
      && ctx.vaultRate < this.apyVaultRatePeak
    ) {
      drawdownBps = ((this.apyVaultRatePeak - ctx.vaultRate) / this.apyVaultRatePeak) * 10_000;
    }
    if (drawdownBps !== null && Number.isFinite(drawdownBps) && drawdownBps > APY_VAULT_RATE_MAX_DRAWDOWN_BPS) {
      return {
        ok: false,
        code: 'apy_vault_rate_drawdown',
        message: `apyUSD 金库汇率 apyVaultRate 发生异常回撤 ${drawdownBps.toFixed(2)} bps（> ${APY_VAULT_RATE_MAX_DRAWDOWN_BPS} bps），疑似坏账风险，已触发安全熔断`,
        halt: true,
        haltKind: 'security',
      };
    }

    // 2) apxTotalSupply 异常增发 >= 25% -> 安全级熔断
    let supplyChangePct = snap.protocol.apxSupplyChangePct ?? null;
    if (snap.protocol.apxTotalSupply !== null && snap.protocol.apxTotalSupply > 0) {
      if (this.apxSupplyBaseline === null) {
        this.apxSupplyBaseline = snap.protocol.apxTotalSupply;
      } else if (supplyChangePct === null && this.apxSupplyBaseline > 0) {
        supplyChangePct = ((snap.protocol.apxTotalSupply - this.apxSupplyBaseline) / this.apxSupplyBaseline) * 100;
      }
    }
    if (supplyChangePct !== null && Number.isFinite(supplyChangePct) && supplyChangePct >= APYX_MAX_SUPPLY_SPIKE_PCT) {
      return {
        ok: false,
        code: 'apx_supply_spike',
        message: `apxUSD 总供应量短时异常增发 +${supplyChangePct.toFixed(2)}%（>= ${APYX_MAX_SUPPLY_SPIKE_PCT}%），疑似铸币异常，已触发安全熔断`,
        halt: true,
        haltKind: 'security',
      };
    }

    // 3) 链上 Capped CR 单轮骤降 >= crDropStepPct -> 运维级熔断（立即停开新仓，但允许红线 #4 健康因子 Keeper 减险）
    if (ctx.marketMeta.requiresStrcHedge && ctx.cappedCr !== null && ctx.cappedCr > 0) {
      const prevCr = this.lastKnownCappedCr;
      const stepPct = cfg.crDropStepPct ?? DEFAULT_FLASH_LOOP_CONFIG.crDropStepPct;
      if (prevCr !== null && prevCr > 0 && ctx.cappedCr < prevCr) {
        const dropPct = ((prevCr - ctx.cappedCr) / prevCr) * 100;
        if (dropPct >= stepPct) {
          // P1 #8：触发骤降熔断时严禁覆写 CR 基线，确保无论何种入口（含 MEV-Share hint）都不会吞掉熔断或污染基线
          return {
            ok: false,
            code: 'cr_step_drop',
            message: `链上 Capped CR 单次骤降 ${dropPct.toFixed(2)}%（${prevCr.toFixed(4)} → ${ctx.cappedCr.toFixed(4)}，>= ${stepPct}%），已触发防接飞刀熔断`,
            halt: true,
            haltKind: 'ops',
          };
        }
      }
      if (this.lastKnownCappedCr !== ctx.cappedCr) {
        this.setLastKnownCappedCr(ctx.cappedCr);
      }
    }

    return { ok: true };
  }

  private async evaluateBlock(blockNumber: number, signal: AbortSignal): Promise<void> {
    if (this.closed || this.draining || this.status !== 'running' || signal.aborted) return;
    const tickEpoch = this.controlEpoch;
    const tickSessionId = this.sessionId;
    const cfg = this.configState.config;
    const t = this.now();
    this.lastTickAt = t;

    // 1) 首要结清在途链上交易与未终局 tip_confirmed 交易（Stage 1 + Stage 2 统一经 reconcileQueue 串行执行）
    await this.reconcilePendingTxs(signal);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 1.5) P2：恢复前拍因瞬时 Binance 只读故障暂缓对冲的 hedging 持仓
    await this.retryPendingHedgingPositions(signal);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 2) Phase 1 S4：并行执行链上金库刷新、STRC 盘口采样与 L205 检查，压缩端到端延迟
    const snap = this.getMonitorSnapshot();
    const needL205 = this.mode === 'live' && this.hedgeActiveForCurrentConfig();
    const [, strc] = await Promise.all([
      this.wallet ? this.refreshWalletOnchainState(signal, this.mode === 'live', undefined, true) : Promise.resolve(false),
      this.activeMarketMeta().requiresStrcHedge
        ? this.sampleStrcPrice(snap, signal)
        : Promise.resolve({ price: null, fresh: true, fromBinanceConnector: false }),
      needL205 ? this.refreshL205Status(signal, false) : Promise.resolve(),
    ]);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 3) 检查 STRC 急跌熔断（仅 USDC/STRC 市场）
    if (this.activeMarketMeta().requiresStrcHedge && strc.fresh) {
      const drop5m = this.computeStrcDrop5mPct();
      if (drop5m !== null && drop5m >= cfg.maxStrcDropPct) {
        this.cooldownUntil = t + cfg.cooldownSec * 1000;
        this.lastError = `STRC 5 分钟急跌 ${drop5m.toFixed(2)}%（>= ${cfg.maxStrcDropPct}%），暂停新开循环贷 ${cfg.cooldownSec}s`;
        this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 急跌熔断】${this.lastError}`);
      }
    }

    const ctx = this.deriveMarketContext(snap, strc.price, this.mode, strc.fromBinanceConnector);

    // 4) 基本面异常前置核查（apyVaultRate 回撤 / apxTotalSupply 增发 / Capped CR 单轮骤降）
    const fundamental = this.checkFundamentalAnomalies(snap, ctx);
    if (!fundamental.ok && fundamental.halt) {
      await this.triggerHalt(fundamental.message, fundamental.haltKind);
      return;
    }

    // 5) 检查已对冲持仓的自动回归退出、周末投影 LTV 降杠杆与紧急 LTV 减仓（不受开仓冷却、借款利息或 100% 利用率阻塞！）
    await this.evaluateActivePositionExits(blockNumber, ctx, signal, tickEpoch, tickSessionId);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 6) 开仓门禁检查
    if (!this.canOpenNewLoop(snap, strc.fresh, ctx, t)) {
      this.persistAliveHeartbeat();
      return;
    }

    // 7) 执行开仓规划、并行比价与（观察演练 / 实盘块 N+1 提交）
    await this.executeOpenLoop({
      blockNumber,
      snap,
      ctx,
      routerPreference: cfg.routerPreference,
      equityUsdc: cfg.equityPerTradeUsdc,
      expectedEpoch: tickEpoch,
      expectedSessionId: tickSessionId,
      signal,
      manual: false,
    });
    this.persistAliveHeartbeat();
  }

  private async readFreshLatestBlockNumber(rpc: RpcClient, fallback: number): Promise<number> {
    try {
      const blockReplies = await rpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
      const rawBlock = blockReplies[0]?.ok ? blockReplies[0].result as { number?: unknown; timestamp?: unknown } | null : null;
      if (rawBlock && typeof rawBlock === 'object') {
        const n = parseHexBigInt(rawBlock.number);
        if (n !== null && n > 0n && n <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const num = Number(n);
          const tsSec = parseHexBigInt(rawBlock.timestamp);
          const tsMs = tsSec !== null && tsSec > 0n && tsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
            ? Number(tsSec) * 1000
            : null;
              const nowMs = this.now();
              if (tsMs === null || !vaultHeadIsCurrent(num, tsMs, nowMs, 0)) {
                this.log(`实时区块读取返回缺失/过期/超前时间戳（#${num}），已拒绝（禁止回退无时间戳 eth_blockNumber）`);
                return fallback;
              }
              this.recordVerifiedHttpBlock(num, nowMs);
              if (this.lastBlockNumber === null || num > this.lastBlockNumber) {
                this.lastBlockNumber = num;
              }
              return num;
        }
      }
    } catch {
      // fall back to caller-known blockNumber
    }
    return fallback;
  }

  /** P0-5 / P1-6 / P1-12：自动开仓与人工单块触发共享的实盘安全门禁；仅 manual 时豁免首档折价触发线与开仓冷却。 */
  private checkOpenSafetyGates(
    snap: ApyxSnapshotView,
    strcFresh: boolean,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    nowMs: number,
    options: { checkOpportunity: boolean; forMevShare?: boolean },
  ): { ok: true } | { ok: false; code: string; message: string; halt?: boolean; haltKind?: FlashLoopHaltKind; silent?: boolean } {
    const cfg = this.configState.config;
    const oc = this.onchainStatus;
    const ps = oc?.positionState ?? null;
    const vs = oc?.vaultState ?? null;
    const loanDec = ctx.marketMeta.loanDecimals;
    const toLoanRaw = (amount: number): bigint => {
      const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
      return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
    };
    const cfgMaxDebtRaw = toLoanRaw(cfg.maxTotalDebtUsdc);
    const baseMaxDebtRaw = vs ? (vs.maxTotalDebt < cfgMaxDebtRaw ? vs.maxTotalDebt : cfgMaxDebtRaw) : cfgMaxDebtRaw;
    // 折价未到首档时（手动开仓、MEV-Share 预瞄）按首档的休市上限与累计负债上限执行
    const policy = resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
      requiresStrcHedge: ctx.marketMeta.requiresStrcHedge,
      offHours: ctx.offHours,
      baseMaxDebtRaw,
      vaultMaxLtvBps: vs ? vs.maxLtvBps : ctx.marketMeta.lltvBps - 400,
      hasOnchainVaultState: Boolean(vs),
    });

    if (this.mode === 'live') {
      const marketMismatch = this.checkLiveMarketConfigMismatch();
      if (marketMismatch) {
        return { ok: false, code: 'market_mismatch', message: marketMismatch };
      }
    }
    if (this.store.listPendingExecTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) {
      return { ok: false, code: 'tx_pending', message: '已有在途循环贷链上交易尚未结清', silent: true };
    }
    const attentionPositions = this.store.listActivePositions(this.mode).filter(p => p.status === 'attention');
    if (attentionPositions.length > 0) {
      const hasSecurityAttention = attentionPositions.some(p => isSecurityAttentionReason(p.attentionReason));
      return {
        ok: false,
        code: 'attention_position',
        message: '存在待人工核对的异常循环贷持仓',
        halt: true,
        haltKind: hasSecurityAttention ? 'security' : 'ops',
      };
    }

    const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
    if (Math.max(canonicalReverts, this.simConsecutiveReverts) >= cfg.maxConsecutiveReverts) {
      return {
        ok: false,
        code: 'consecutive_reverts_limit',
        message: `连续链上/模拟失败已达阈值（${cfg.maxConsecutiveReverts} 次），触发熔断停机`,
        halt: true,
        haltKind: 'ops',
      };
    }

    const fundamental = this.checkFundamentalAnomalies(snap, ctx);
    if (!fundamental.ok) {
      return {
        ok: false,
        code: fundamental.code,
        message: fundamental.message,
        halt: fundamental.halt,
        haltKind: fundamental.haltKind,
      };
    }

    if (options.checkOpportunity) {
      if (this.cooldownUntil !== null && nowMs < this.cooldownUntil) {
        return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
      }
      if (this.lastExecAt > 0 && nowMs - this.lastExecAt < OPEN_LOOP_COOLDOWN_SEC * 1000) {
        return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
      }
    }

    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > RPC_SNAP_MAX_STALE_MS) {
      return { ok: false, code: 'snapshot_stale', message: '主网监控快照陈旧或不可用，跳过新开仓' };
    }

    if (!ctx.anchorOk || ctx.effectiveAnchorCr === null || ctx.cappedCr === null) {
      return { ok: false, code: 'anchor_unavailable', message: ctx.anchorReason ?? '保守锚不可用（美股休市缺新鲜 STRC、预言机错位或 CR 超期）' };
    }
    // P2：缺实时 STRC 样本或实时折算理论 CR 锚时开仓门禁严格 fail-closed（不影响减险/平仓）
    if (ctx.marketMeta.requiresStrcHedge) {
      if (!strcFresh || this.strcSamples.length === 0) {
        return { ok: false, code: 'strc_samples_missing', message: '缺少新鲜 STRC 价格样本（fail-closed），暂停新开仓' };
      }
      if (ctx.liveEstimatedCr === null || !Number.isFinite(ctx.liveEstimatedCr)) {
        return { ok: false, code: 'live_anchor_missing', message: '缺少 STRC 实时折算理论 CR 锚（liveEstimatedCr 缺失，fail-closed），暂停新开仓' };
      }
      // P0 #2：休市期间若当前投影 LTV 已触及或超出开仓口径休市安全上限，禁止继续开新杠杆仓
      const offHoursSafeLtvPct = policy.offHoursOpenMaxSafeLtvPct;
      if (ctx.offHours && ctx.projectedLtvPct !== null && ctx.projectedLtvPct >= offHoursSafeLtvPct) {
        return {
          ok: false,
          code: 'off_hours_ltv_exceeded',
          message: `美股休市期间当前投影 LTV（${ctx.projectedLtvPct.toFixed(2)}%）已达或超出休市安全上限 ${offHoursSafeLtvPct}%，暂停新开仓`,
        };
      }
    }
    if (ctx.apySpotBuyPrice === null || ctx.discountPct === null || (ctx.marketMeta.requiresStrcHedge && ctx.apxSpotBuyPrice === null)) {
      return { ok: false, code: 'price_unavailable', message: '缺少有效的现货买价，跳过新开仓' };
    }

    // P0-5：防接飞刀最高折价上限（疑似协议坏账/恶性脱锚时冻结自动开仓）
    const maxDiscountPct = cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT;
    if (ctx.discountPct > maxDiscountPct) {
      return {
        ok: false,
        code: 'max_discount_exceeded',
        message: `当前折价 ${ctx.discountPct.toFixed(2)}% 超过防接飞刀上限 ${maxDiscountPct}%，已冻结新开仓`,
      };
    }

    // P0-5 + P1-2：仅 apyUSD/USDC 市场检查 apyUSD/apxUSD 二级折价偏离金库汇率（< 0.75，避免与 -8% 折价档位冲突）；
    // apyUSD/apxUSD 市场本身以相对 vaultRate 折价开仓，已有 maxDiscountPct 作为防接飞刀上限
    if (ctx.marketMeta.requiresStrcHedge && ctx.apyInApxBuy !== null && ctx.vaultRate !== null && ctx.vaultRate > 0) {
      const apyToVaultRatio = ctx.apyInApxBuy / ctx.vaultRate;
      if (apyToVaultRatio < APYX_MIN_APY_TO_VAULT_RATIO) {
        return {
          ok: false,
          code: 'apy_rate_depeg',
          message: `apyUSD/apxUSD 相对金库汇率比率 ${(apyToVaultRatio * 100).toFixed(2)}% 低于安全线 ${(APYX_MIN_APY_TO_VAULT_RATIO * 100).toFixed(0)}%，暂停新开仓`,
        };
      }
    }

    if (options.checkOpportunity && ctx.discountPct < policy.entryMinDiscountPct) {
      return { ok: false, code: 'discount_below_min', message: '当前折价未达开仓阈值', silent: true };
    }

    // 可借流动性与借款利率不设门槛：规模由流动性缓冲、交易后利用率与单例余额约束，利息由求解器按交易后利率扣除
    if (ctx.availableUsdc6 === null) {
      return { ok: false, code: 'morpho_liquidity_low', message: `缺少 Morpho 可用 ${ctx.marketMeta.loanSymbol} 流动性数据` };
    }
    if (this.mode === 'live' && ctx.borrowApy === null) {
      return { ok: false, code: 'morpho_apy_missing', message: '实盘缺少 Morpho 实时借款 APY 数据（fail-closed）' };
    }

    // P2：STRC 资金费率门禁（min(|f_binance|, |f_hyperliquid|) <= 200% 放行，双所皆缺失 fail-closed，绝不影响平仓与紧急减险）
    if (this.hedgeActiveForCurrentConfig()) {
      const fundingGate = evaluateStrcFundingGate({
        venues: snap.strc.venues,
        fundingAnnualized: snap.strc.fundingAnnualized,
        primaryVenue: snap.strc.primaryVenue,
        fundingAtMs: snap.sources.strc.at,
        nowMs,
      });
      if (!fundingGate.ok) {
        return {
          ok: false,
          code: fundingGate.fundingAnnualized === null ? 'strc_funding_missing' : 'strc_funding_extreme',
          message: fundingGate.reason ?? 'STRC 永续实时资金费率门禁未通过（fail-closed），暂停新开仓',
        };
      }
    }

    if (this.mode === 'live') {
      if (!this.wallet || !this.onchainStatus || this.onchainError) {
        return { ok: false, code: 'onchain_missing', message: this.onchainError ?? '未读到循环贷金库链上状态' };
      }
      const oc = this.onchainStatus;
      if (oc.codeHashMismatch || oc.codeMissing || !oc.codeVerified || oc.stateReadUnauthorized || !oc.marketMatches || !oc.operatorMatches || !oc.ownerSeparationOk) {
        return { ok: false, code: 'vault_verification_failed', message: oc.error ?? '循环贷金库链上代码指纹、市场参数或冷热分权校验失败', halt: true, haltKind: 'security' };
      }
      if (oc.error) {
        return { ok: false, code: 'onchain_error', message: oc.error };
      }
      const vs = oc.vaultState;
      const ps = oc.positionState;
      if (!vs || !ps) {
        return { ok: false, code: 'onchain_incomplete', message: '循环贷金库链上状态读取不完整' };
      }
      const expOwner = flashLoopExpectedOwner(this.wallet);
      if (lower(vs.owner) !== expOwner) {
        return {
          ok: false,
          code: 'owner_mismatch',
          message: `链上金库 Owner（${vs.owner}）与期望冷钱包（${expOwner}）不一致`,
          halt: true,
          haltKind: 'security',
        };
      }
      if (lower(vs.pendingOwner) !== ZERO_ADDR_LOWER) {
        return { ok: false, code: 'pending_owner', message: '金库存在未清零的待接管 pendingOwner，暂停自动执行', halt: true, haltKind: 'security' };
      }
      if (vs.paused) {
        return { ok: false, code: 'vault_paused', message: '循环贷金库处于链上暂停状态（paused=true）', halt: true, haltKind: 'security' };
      }
      const anyRouterAllowed = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
      if (!anyRouterAllowed) {
        return { ok: false, code: 'no_router_allowed', message: '金库链上尚未启用白名单路由器，请由冷钱包调用 setRouter' };
      }
      if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单' };
      }
      if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Pendle V4，但金库链上未将其加入白名单' };
      }
      if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单' };
      }
      if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单' };
      }
      const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
      if (ctx.marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
        return { ok: false, code: 'cr_invalid', message: `Chainlink Capped CR 当前无效或低于下限 ${minCappedCr}` };
      }
      const eth = scaleBigInt(BigInt(this.onchainStatus.operatorEthWei), 18, 6);
      if (eth < cfg.minEthGas) {
        return { ok: false, code: 'low_eth_gas', message: `Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH` };
      }
      if (this.hedgeActiveForCurrentConfig()) {
        if (!this.confirmedBinanceAccountKey || !this.binanceBinding || this.confirmedBinanceAccountKey !== hedgeAccountKey(this.binanceBinding)) {
          return { ok: false, code: 'binance_unconfirmed', message: '运行中新开启了 Binance 对冲或账户已变更，请先停机并通过账户二次确认重启实盘' };
        }
        if (!strcFresh) {
          return { ok: false, code: 'strc_stale', message: 'Binance STRCUSDT 盘口陈旧，暂停实盘开仓' };
        }
        if (this.l205BlockedReason) {
          return { ok: false, code: 'l205_blocked', message: this.l205BlockedReason };
        }
        if (!this.l205Coordinator && this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
          return { ok: false, code: 'l205_blocked', message: `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用` };
        }
      }
    }

    if (policy.rungMaxTotalDebtRaw !== null) {
      const vaultCurrentDebtRaw = this.debtForOpening(ps?.debt, ctx.openingAccrual);
      if (vaultCurrentDebtRaw + this.openingDebtReserve() >= policy.rungMaxTotalDebtRaw) {
        return {
          ok: false,
          code: 'ladder_rung_cap_reached',
          message: `已达当前折价档位（#${policy.activeRungIndex + 1}，≥${policy.activeRung.minDiscountPct}%）累计负债上限 ${scaleBigInt(policy.rungMaxTotalDebtRaw, loanDec, 2)} ${ctx.marketMeta.loanSymbol}`,
          silent: true,
        };
      }
    }
    return { ok: true };
  }

  private canOpenNewLoop(
    snap: ApyxSnapshotView,
    strcFresh: boolean,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    nowMs: number,
  ): boolean {
    const gate = this.checkOpenSafetyGates(snap, strcFresh, ctx, nowMs, { checkOpportunity: true });
    if (gate.ok) return true;
    if (gate.halt) {
      this.scheduleHalt(gate.message, gate.haltKind ?? 'security');
    } else if (!gate.silent) {
      this.lastError = gate.message;
    }
    return false;
  }

  private async evaluateActivePositionExits(
    blockNumber: number,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    signal: AbortSignal,
    expectedEpoch: number,
    expectedSessionId: string | null,
  ): Promise<void> {
    if (this.emergencyDeLoopInFlight) return;
    if (this.reduceRiskBlockingTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) return;
    const cfg = this.configState.config;
    const cfgRevAtStart = this.configState.revision;
    const targetMarketId = this.activeMarketMeta().marketIdLower;
    const activeVaultAddr = this.vaultAddress();
    const activeMarketPositions = this.store.listActivePositions(this.mode).filter(
      p => this.resolvePositionMarketIdLower(p) === targetMarketId
        && (this.mode !== 'live' || !p.vaultAddress || !activeVaultAddr || lower(p.vaultAddress) === activeVaultAddr),
    );
    const hedgedPositions = activeMarketPositions.filter(p => p.status === 'hedged');
    if (hedgedPositions.length === 0) return;

    const remColOf = (p: FlashLoopPositionRecord): bigint => {
      const diff = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
      return diff > 0n ? diff : 0n;
    };
    const sharesOf = (p: FlashLoopPositionRecord): bigint => BigInt(p.borrowSharesRaw);
    hedgedPositions.sort((a, b) => {
      const remColA = remColOf(a);
      const remColB = remColOf(b);
      const sharesA = sharesOf(a);
      const sharesB = sharesOf(b);
      const aZeroColWithDebt = remColA === 0n && sharesA > 0n;
      const bZeroColWithDebt = remColB === 0n && sharesB > 0n;
      if (aZeroColWithDebt !== bZeroColWithDebt) {
        return aZeroColWithDebt ? -1 : 1;
      }
      if ((remColA === 0n) !== (remColB === 0n)) {
        return remColA === 0n ? 1 : -1;
      }
      const lhs = sharesB * remColA;
      const rhs = sharesA * remColB;
      if (lhs !== rhs) {
        return lhs > rhs ? 1 : -1;
      }
      return a.createdAt - b.createdAt;
    });

    const currentLtvPct = ctx.currentLtvPct;
    const projectedLtvPct = ctx.projectedLtvPct;
    const holdPolicy = resolveFlashLoopEntryPolicy(
      cfg,
      ctx.discountPct,
      { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
    );
    const offHoursSafeLtvPct = holdPolicy.offHoursHoldMaxSafeLtvPct;

    const emergencyByLtv = currentLtvPct !== null && currentLtvPct >= cfg.emergencyDeLoopLtvPct;
    // P0-3：周末/休市实时锚投影 LTV 触发提前降杠杆（避免周一开盘 Chainlink CR 补跌瞬间击穿 86% 清算线）
    const emergencyByProjectedLtv = projectedLtvPct !== null && projectedLtvPct >= cfg.emergencyDeLoopLtvPct;
    const offHoursPreDeLeverage = ctx.offHours && projectedLtvPct !== null && projectedLtvPct > offHoursSafeLtvPct;
    // S3：统一 apyUSD 全净值回归退出（防 apyUSD/apxUSD 二级折价时错误贱卖；不管借款利息高低）
    const crRatioPct = ctx.apyNavExitCrRatioPct;
    const exitByReversion = crRatioPct !== null && crRatioPct >= cfg.targetExitCrRatioPct;

    if (!emergencyByLtv && !emergencyByProjectedLtv && !offHoursPreDeLeverage && !exitByReversion) {
      return;
    }

    if (emergencyByLtv || emergencyByProjectedLtv) {
      const reason = emergencyByLtv
        ? `Morpho 实时 LTV（${currentLtvPct!.toFixed(2)}%）触及紧急减仓线 ${cfg.emergencyDeLoopLtvPct}%`
        : `休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%，当前预言机 LTV ${currentLtvPct?.toFixed(2) ?? '-'}%）触及紧急减仓线 ${cfg.emergencyDeLoopLtvPct}%`;
      this.log(`触发紧急降杠杆自救（含闲置还债 + 二分缩量）：${reason}`);
      await this.executeEmergencyDeLeverage({
        blockNumber,
        ctx,
        reason,
        signal,
        expectedEpoch,
        expectedSessionId,
        keeperMode: false,
      });
      return;
    }

    const targetPos = hedgedPositions[0]!;
    if (offHoursPreDeLeverage) {
      // P0 #2 + P0-3 + P2-7：基于目标 LTV 精确求解撤押与还债量（优先使用金库闲置 loanToken 零滑点 operatorRepay，
      // 再通过 executeDeLoop 将卖出所得全部用于还债），保证 targetLtvBps <= maxPostProjectedLtvBps，确保交易后投影 LTV 严格压低至 offHoursSafeLtvPct 以下！
      const ps = this.onchainStatus?.positionState ?? null;
      const effectiveDebtForPlan = ctx.accruedDebtRaw ?? ps?.debt ?? 0n;
      const maxPostProjectedLtvBps = Math.max(100, Math.round(offHoursSafeLtvPct * 100) - 1);
      const rawTargetLtvBps = Math.round(Math.max(1, offHoursSafeLtvPct - 3) * 100);
      const targetLtvBps = Math.max(100, Math.min(rawTargetLtvBps, maxPostProjectedLtvBps));
      const targetLtvAfter = targetLtvBps / 100;
      const loanDec = ctx.marketMeta.loanDecimals;
      const minUsefulIdle = 100n * (10n ** BigInt(loanDec));
      const projectionAnchorCr = ctx.effectiveAnchorCr ?? ctx.liveEstimatedCr ?? ctx.cappedCr ?? 1;
      const fallbackSellPrice = ctx.oraclePrice !== null && ctx.oraclePrice > 0
        ? ctx.oraclePrice * (ctx.cappedCr && ctx.cappedCr > 0 ? Math.min(1, projectionAnchorCr / ctx.cappedCr) : 1) * 0.95
        : 0;
      const estSellPrice = ctx.apySpotSellPrice !== null && ctx.apySpotSellPrice > 0 ? ctx.apySpotSellPrice : fallbackSellPrice;
      const estSellPrice1e8 = Number.isFinite(estSellPrice) && estSellPrice > 0
        ? BigInt(Math.max(1, Math.round(estSellPrice * 1e8)))
        : 0n;

      if (this.mode === 'live' && ps && ps.collateral > 0n && effectiveDebtForPlan > 0n && ps.borrowShares > 0n && ctx.oraclePrice24 !== null && ctx.oraclePrice24 > 0n) {
        const plan = planDeLeverageToTargetLtv({
          collateralRaw: ps.collateral,
          debtRaw: effectiveDebtForPlan,
          borrowSharesRaw: ps.borrowShares,
          morphoOraclePrice: ctx.oraclePrice24,
          cappedCr: ctx.cappedCr ?? 1,
          projectionAnchorCr,
          targetLtvBps,
          estimatedSellPrice1e8: estSellPrice1e8,
          loanDecimals: loanDec,
          maxSlippageBps: cfg.maxSlippageBps,
          idleLoanBalanceRaw: ps.loanBalance,
        });
        if (plan.alreadySafe) return;

        // 优先消耗金库闲置 loanToken 零滑点直还降债（不卖抵押品、不产生滑点与对冲损耗）
        if (this.wallet && ps.loanBalance >= minUsefulIdle && plan.idleRepayAssetsRaw >= minUsefulIdle) {
          const fullRepayThreshold = (effectiveDebtForPlan * 1002n + 999n) / 1000n;
          const wantsFullDebt = plan.idleRepayAssetsRaw >= effectiveDebtForPlan;
          const canFullRepayByShares = wantsFullDebt && ps.loanBalance >= fullRepayThreshold;
          const safePartialCap = (effectiveDebtForPlan * 998n) / 1000n;
          const repayAssets = canFullRepayByShares
            ? 0n
            : (plan.idleRepayAssetsRaw > safePartialCap && safePartialCap > 0n ? safePartialCap : plan.idleRepayAssetsRaw);
          const repayShares = canFullRepayByShares ? ps.borrowShares : 0n;
          if (repayShares > 0n || repayAssets > 0n) {
            const repayReason = `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，优先以闲置 ${ctx.marketMeta.loanSymbol} 零滑点降债至 <= ${targetLtvAfter.toFixed(1)}%`;
            this.log(`自动触发休市前零滑点降债（活跃仓 ${hedgedPositions.length} 笔）：${repayReason}`);
            const repayTx = await this.executeOperatorRepayInternal({
              blockNumber,
              repayAssets,
              repayShares,
              maxAssetsIn: ps.loanBalance,
              reason: repayReason,
              signal,
              keeperMode: false,
              expectedEpoch,
              expectedSessionId,
            });
            if (repayTx) return;
          }
        }

        const postLtvGuard = {
          morphoOraclePrice: ctx.oraclePrice24,
          cappedCr: ctx.cappedCr ?? 1,
          projectionAnchorCr,
          maxPostProjectedLtvBps,
        };
        const submitOffHoursPlan = async (
          targetPlan: typeof plan,
          labelPrefix: string,
        ): Promise<{ tx: FlashLoopTxRecord | null; errorCode: string | null }> => {
          const withdrawPct = Number((targetPlan.withdrawCollateralRaw * 10_000n) / ps.collateral) / 100;
          const repayPct = Number((targetPlan.repaySharesRaw * 10_000n) / ps.borrowShares) / 100;
          const reason = targetPlan.closeAll
            ? `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，${labelPrefix}整仓平清（目标投影 LTV <= ${targetLtvAfter.toFixed(1)}%）`
            : `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，${labelPrefix}降杠杆撤押 ${withdrawPct.toFixed(1)}% / 还债 ${repayPct.toFixed(1)}%（目标投影 LTV <= ${targetLtvAfter.toFixed(1)}%）`;
          this.log(`自动触发休市前目标 LTV 降杠杆（活跃仓 ${hedgedPositions.length} 笔）：${reason}`);
          let errorCode: string | null = null;
          const tx = await this.executeDeLoopInternal({
            blockNumber,
            positionId: null,
            closeAll: targetPlan.closeAll,
            ...(targetPlan.closeAll
              ? {}
              : {
                repaySharesOverride: targetPlan.repaySharesRaw,
                withdrawApyOverride: targetPlan.withdrawCollateralRaw,
                repayFromSwapProceeds: true,
                postLtvGuard,
              }),
            routerPreference: 'auto',
            signal,
            reason,
            throwOnError: false,
            manual: false,
            urgent: true,
            expectedEpoch,
            expectedSessionId,
            expectedConfigRevision: cfgRevAtStart,
            onErrorCode: code => {
              errorCode = code;
            },
          });
          return { tx, errorCode };
        };

        const firstRes = await submitOffHoursPlan(plan, '');
        // P1（L089）：仅当失败原因为真实路由报价不足降杠杆（deloop_ltv_not_reduced）且风控配置/会话未变更时，
        // 才按真实路由均价重算或升级 closeAll；config_changed / block_advanced / builder_rejected 等非报价失败绝不误升全仓平清！
        if (
          !firstRes.tx
          && !plan.closeAll
          && firstRes.errorCode === 'deloop_ltv_not_reduced'
          && this.configState.revision === cfgRevAtStart
          && this.controlEpoch === expectedEpoch
          && this.sessionId === expectedSessionId
          && !signal.aborted
          && this.status === 'running'
        ) {
          const q = this.latestQuote;
          let actualSellPrice1e8 = 0n;
          let actualMinSellPrice1e8 = 0n;
          if (q && q.direction === 'close' && q.selected?.ok && /^\d+$/.test(q.inputAmountRaw) && /^\d+$/.test(q.selected.expectedOutRaw)) {
            const qIn = BigInt(q.inputAmountRaw);
            const qOut = BigInt(q.selected.expectedOutRaw);
            if (qIn > 0n && qOut > 0n) {
              actualSellPrice1e8 = (qOut * (10n ** BigInt(26 - loanDec))) / qIn;
            }
            if (qIn > 0n && /^\d+$/.test(q.selected.minOutRaw)) {
              const qMin = BigInt(q.selected.minOutRaw);
              if (qMin > 0n) {
                actualMinSellPrice1e8 = (qMin * (10n ** BigInt(26 - loanDec))) / qIn;
              }
            }
          }
          let escalated = false;
          let shouldFallbackCloseAll = true;
          // P2-7：无论 actualSellPrice1e8 与 estSellPrice1e8 大小关系，遇 deloop_ltv_not_reduced 均先以真实路由价做充分重算，确认确实不可行再升级 closeAll
          if (actualSellPrice1e8 > 0n) {
            const latestPsForRecalc = this.onchainStatus?.positionState ?? ps;
            const latestDebtForRecalc = latestPsForRecalc.debt > effectiveDebtForPlan ? latestPsForRecalc.debt : effectiveDebtForPlan;
            const useConservativeBuffer = estSellPrice1e8 > 0n && actualSellPrice1e8 >= estSellPrice1e8;
            // 仅使用真实预期卖价 actualSellPrice1e8（不重复叠加 maxSlippageBps），在 actual >= est 仍不足降杠杆时加大目标 LTV 余量与缓冲
            const recalcPrice1e8 = actualSellPrice1e8;
            const recalcTargetLtvBps = useConservativeBuffer
              ? Math.max(100, Math.min(targetLtvBps, maxPostProjectedLtvBps) - 150)
              : targetLtvBps;
            const recalcSlipBps = Math.min(5_000, cfg.maxSlippageBps + (useConservativeBuffer ? 30 : 20));
            let rePlan = planDeLeverageToTargetLtv({
              collateralRaw: latestPsForRecalc.collateral,
              debtRaw: latestDebtForRecalc,
              borrowSharesRaw: latestPsForRecalc.borrowShares,
              morphoOraclePrice: ctx.oraclePrice24,
              cappedCr: ctx.cappedCr ?? 1,
              projectionAnchorCr,
              targetLtvBps: recalcTargetLtvBps,
              estimatedSellPrice1e8: recalcPrice1e8,
              loanDecimals: loanDec,
              maxSlippageBps: recalcSlipBps,
              idleLoanBalanceRaw: latestPsForRecalc.loanBalance,
            });
            // 若真实路由价 >= 原估价且重算撤押量未超过首轮，沿剩余抵押空间中点做一次更充分的步长放大，避免原样重发同一失败方案
            if (!rePlan.alreadySafe && !rePlan.closeAll && rePlan.withdrawCollateralRaw <= plan.withdrawCollateralRaw && plan.withdrawCollateralRaw < ps.collateral) {
              const bumpedCol = plan.withdrawCollateralRaw + (ps.collateral - plan.withdrawCollateralRaw + 1n) / 2n;
              if (bumpedCol < ps.collateral) {
                rePlan = {
                  ...rePlan,
                  withdrawCollateralRaw: bumpedCol,
                };
              } else {
                rePlan = {
                  ...rePlan,
                  closeAll: true,
                  withdrawCollateralRaw: ps.collateral,
                  repaySharesRaw: ps.borrowShares,
                };
              }
            }
            if (!rePlan.alreadySafe) {
              const secondRes = await submitOffHoursPlan(rePlan, '按真实路由均价重算后');
              if (secondRes.tx || rePlan.closeAll) {
                escalated = true;
              } else if (secondRes.errorCode !== 'deloop_ltv_not_reduced') {
                shouldFallbackCloseAll = false;
              }
            }
          }
          if (
            !escalated
            && shouldFallbackCloseAll
            && this.configState.revision === cfgRevAtStart
            && this.controlEpoch === expectedEpoch
            && this.sessionId === expectedSessionId
            && !signal.aborted
            && this.status === 'running'
          ) {
            await submitOffHoursPlan({
              ...plan,
              closeAll: true,
              withdrawCollateralRaw: ps.collateral,
              repaySharesRaw: ps.borrowShares,
            }, '部分减仓报价不足降杠杆，升级');
          }
        }
      } else {
        const reason = `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，周一开盘前降杠杆至 <= ${targetLtvAfter.toFixed(1)}%`;
        this.log(`自动触发休市前降杠杆（活跃仓 ${hedgedPositions.length} 笔）：${reason}`);
        await this.executeDeLoopInternal({
          blockNumber,
          positionId: null,
          closeAll: true,
          routerPreference: 'auto',
          signal,
          reason,
          throwOnError: false,
          manual: false,
          urgent: true,
          allowedMode: this.mode,
          expectedEpoch,
          expectedSessionId,
        });
      }
      return;
    }

    const reason = `apyUSD 真实全净值比率（${crRatioPct!.toFixed(2)}%）触及回归退出目标 ${cfg.targetExitCrRatioPct}%`;
    const ocForExit = this.onchainStatus && this.wallet && lower(flashLoopMarketId(this.wallet)) === targetMarketId
      ? this.onchainStatus
      : null;
    const psForExit = ocForExit?.positionState ?? null;
    const vsForExit = ocForExit?.vaultState ?? null;
    let upgradeCloseAll = false;
    if (
      this.mode === 'live'
      && psForExit
      && vsForExit
      && ctx.oraclePrice24 !== null
      && ctx.oraclePrice24 > 0n
      && hedgedPositions.length > 1
      && activeMarketPositions.every(p => p.status === 'hedged')
    ) {
      const beforeCol = psForExit.collateral;
      const beforeShares = psForExit.borrowShares;
      const beforeDebt = ctx.accruedDebtRaw !== null && ctx.accruedDebtRaw > psForExit.debt
        ? ctx.accruedDebtRaw
        : psForExit.debt;
      const targetRemCol = remColOf(targetPos);
      const targetShares = sharesOf(targetPos);
      const withdrawCol = targetRemCol < beforeCol ? targetRemCol : beforeCol;
      const repayShares = targetShares < beforeShares ? targetShares : beforeShares;
      if (repayShares < beforeShares) {
        const afterCol = beforeCol > withdrawCol ? beforeCol - withdrawCol : 0n;
        const afterDebtUpper = beforeDebt - (beforeDebt * repayShares) / beforeShares;
        const maxBorrowAfter = maxBorrowForCollateral(afterCol, ctx.oraclePrice24, vsForExit.maxLtvBps);
        const exceedsMaxLtv = afterCol === 0n || afterDebtUpper > maxBorrowAfter;
        const strictlyReduced = repayShares > 0n
          && afterCol > 0n
          && afterDebtUpper < beforeDebt
          && repayShares * beforeCol > beforeShares * withdrawCol
          && afterDebtUpper * beforeCol < beforeDebt * afterCol;
        if (exceedsMaxLtv || !strictlyReduced) {
          upgradeCloseAll = true;
        }
      }
    }

    if (upgradeCloseAll) {
      this.log(`自动触发单块合并清仓 executeDeLoop（closeAll=true，活跃对冲仓 ${hedgedPositions.length} 笔，单平首仓 ${targetPos.id.slice(0, 8)} 后剩余仓位将触碰链上 LTV/降杠杆约束）：${reason}`);
    } else {
      this.log(`自动触发单块平仓 executeDeLoop（持仓 ${targetPos.id.slice(0, 8)}）：${reason}`);
    }
    await this.executeDeLoopInternal({
      blockNumber,
      positionId: upgradeCloseAll ? null : targetPos.id,
      closeAll: upgradeCloseAll,
      routerPreference: 'auto',
      signal,
      reason,
      throwOnError: false,
      manual: false,
      urgent: false, // 常态回归退出启用低小费 + 非紧急 GTX Maker 降本
      allowedMode: this.mode,
      expectedEpoch,
      expectedSessionId,
    });
  }

  /**
   * P0-4：破除紧急解杠杆死锁的梯度降险引擎：
   * 1) 优先消耗金库闲置 loanToken 调用 v2 operatorRepay（零滑点、零路由依赖直接降债提 HF）；
   * 2) 回落至二分缩量 executeDeLoop（100% -> 50% -> 25% -> 12.5%）+ L084 紧急滑点阶梯 + 高优 Gas；
   * 3) 极危（HF < 1.03）多块扇出加速上链。
   */
  private async executeEmergencyDeLeverage(params: {
    blockNumber: number;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    reason: string;
    signal: AbortSignal;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    keeperMode: boolean;
  }): Promise<FlashLoopTxRecord | null> {
    if (this.emergencyDeLoopInFlight) return null;
    this.emergencyDeLoopInFlight = true;
    try {
      const cfg = this.configState.config;
      const oc = this.onchainStatus;
      const ps = oc?.positionState ?? null;
      const effectiveMode: FlashLoopMode = params.keeperMode ? 'live' : this.mode;
      const activePositions = this.store.listActivePositions(effectiveMode).filter(p => p.status === 'hedged' || p.status === 'unwinding');

      // Priority 1：若金库内存在显著闲置 loanToken 且 v2 钱包可用，优先执行零滑点 operatorRepay 直接降债
      const effectiveDebtForEmergency = params.ctx.accruedDebtRaw ?? ps?.debt ?? 0n;
      if (effectiveMode === 'live' && ps && effectiveDebtForEmergency > 0n && ps.loanBalance > 0n && this.wallet) {
        const minUsefulIdle = 100n * (10n ** BigInt(params.ctx.marketMeta.loanDecimals));
        if (ps.loanBalance >= minUsefulIdle) {
          // P2-4 + P2-C1：按含未结应计利息的债务估算全清门槛并预留 >= 0.2% 缓冲，避免 1 块应计利息超 maxAssetsIn 回滚
          const fullRepayThreshold = (effectiveDebtForEmergency * 1002n + 999n) / 1000n;
          const canFullRepayByShares = ps.borrowShares > 0n && ps.loanBalance >= fullRepayThreshold;
          const repayAssets = canFullRepayByShares ? 0n : (ps.loanBalance < effectiveDebtForEmergency ? ps.loanBalance : effectiveDebtForEmergency);
          const repayShares = canFullRepayByShares ? ps.borrowShares : 0n;
          const repayTx = await this.executeOperatorRepayInternal({
            blockNumber: params.blockNumber,
            repayAssets,
            repayShares,
            maxAssetsIn: ps.loanBalance,
            reason: `${params.reason}（优先消耗金库闲置 ${params.ctx.marketMeta.loanSymbol} 零滑点降债）`,
            signal: params.signal,
            keeperMode: params.keeperMode,
            expectedEpoch: params.expectedEpoch,
            expectedSessionId: params.expectedSessionId,
          });
          if (repayTx) return repayTx;
        }
      }

      // Priority 2：二分缩量（100% -> 50% -> 25% -> 12.5%）+ L084 紧急滑点阶梯（P0-2：整库缩量统一传 positionId: null 按比例分摊多仓）
      // P2：若冷钱包关闭了 allowOperatorDeLoop，仅允许 Priority 1 的纯还债 operatorRepay，不再尝试必然回滚的 executeDeLoop
      if (effectiveMode === 'live' && oc?.vaultState && !oc.vaultState.allowOperatorDeLoop) {
        const nowMs = this.now();
        if (nowMs - this.lastKeeperAlertAt >= KEEPER_ALERT_COOLDOWN_MS) {
          this.lastKeeperAlertAt = nowMs;
          this.onAlert?.(
            'apyx-fault',
            `【Apyx 循环贷紧急降杠杆受限（allowOperatorDeLoop=false）】${params.reason}；已关闭 Operator 卖押平仓且闲置余额不足以清债，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
          );
        }
        return null;
      }

      const hf = ps && ps.debt > 0n ? Number(ps.healthFactor1e4) / 10_000 : null;
      const critical = (hf !== null && hf < 1.03) || (params.ctx.currentLtvPct !== null && params.ctx.currentLtvPct >= 83);
      const emergencySlippageBps = critical
        ? Math.min(1_000, Math.max(cfg.maxSlippageBps * 3, 500))
        : Math.min(500, Math.max(cfg.maxSlippageBps * 2, 200));

      const fractions = [1000n, 500n, 250n, 125n] as const;
      const totalCol = effectiveMode === 'live' && ps && ps.collateral > 0n
        ? ps.collateral
        : activePositions.reduce((acc, p) => {
          const rem = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
          return rem > 0n ? acc + rem : acc;
        }, 0n);
      const totalShares = effectiveMode === 'live' && ps && ps.borrowShares > 0n
        ? ps.borrowShares
        : activePositions.reduce((acc, p) => acc + BigInt(p.borrowSharesRaw), 0n);

      for (const frac of fractions) {
        if (params.signal.aborted || this.closed) break;
        if (params.keeperMode && !this.checkKeeperSigningAllowed(undefined, { requireDeLoop: true }).ok) break;
        const isFull = frac === 1000n;
        const withdrawPart = (totalCol * frac) / 1000n;
        const repayPart = (totalShares * frac) / 1000n;
        if (withdrawPart <= 0n) break;

        const tx = await this.executeDeLoopInternal({
          blockNumber: params.blockNumber,
          positionId: null,
          closeAll: isFull,
          ...(isFull
            ? {}
            : {
              repaySharesOverride: repayPart,
              withdrawApyOverride: withdrawPart,
              repayFromSwapProceeds: true,
            }),
          routerPreference: 'auto',
          signal: params.signal,
          reason: `${params.reason}（紧急缩量 ${(Number(frac) / 10).toFixed(1)}%，滑点容忍 ${emergencySlippageBps}bps）`,
          throwOnError: false,
          manual: false,
          keeperMode: params.keeperMode,
          urgent: true,
          emergencyFee: true,
          maxSlippageBpsOverride: emergencySlippageBps,
          blockSpanOverride: critical ? 5 : 2,
          allowedMode: effectiveMode,
          expectedEpoch: params.expectedEpoch,
          expectedSessionId: params.expectedSessionId,
        });
        if (tx) return tx;
        this.log(`紧急减杠杆 ${(Number(frac) / 10).toFixed(1)}% 档未成交，尝试半量缩减继续降险（P0-4）`);
      }

      const nowMs = this.now();
      if (nowMs - this.lastKeeperAlertAt >= KEEPER_ALERT_COOLDOWN_MS) {
        this.lastKeeperAlertAt = nowMs;
        this.onAlert?.(
          'apyx-fault',
          `【Apyx 循环贷紧急降杠杆全部档位受阻】${params.reason}，100%/50%/25%/12.5% 均未能成交，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
        );
      }
      return null;
    } finally {
      this.emergencyDeLoopInFlight = false;
    }
  }

  /**
   * P0-3 + 硬红线 #4 + L202 + L207 + P2（allowOperatorDeLoop=false 仍放行零风险 operatorRepay）：独立健康因子 Keeper 签名前同步强校验。
   * 仅允许在实盘模式（mode === 'live'）的 running / paused / halted(ops) 态且全部安全完整性校验通过时自动签名；
   * observe 观察演练模式、stopped、security 熔断、钱包异常/吊销或任一链上安全核验故障一律严禁签名！
   * 当 options.requireDeLoop === false（纯还债 operatorRepay）时，对齐 MorphoLoopVault.sol:587-601，不受 allowOperatorDeLoop 限制。
   */
  private checkKeeperSigningAllowed(
    expectedWalletEpoch?: number,
    options?: { requireDeLoop?: boolean },
  ): { ok: true; wallet: FlashLoopWalletFile; allowDeLoop: boolean } | { ok: false; code: string; reason: string } {
    const requireDeLoop = options?.requireDeLoop !== false;
    if (this.closed || this.draining) {
      return { ok: false, code: 'engine_stopped', reason: '服务正在停机，禁止 Keeper 自动签名' };
    }
    if (this.status === 'stopped') {
      return { ok: false, code: 'engine_stopped', reason: '引擎处于人工 stopped 态，严禁 Keeper 自动签名' };
    }
    if (this.status === 'halted' && this.haltKind !== 'ops') {
      return { ok: false, code: 'security_halted', reason: `引擎处于安全级熔断（${this.haltReason ?? '未知'}），严守红线 #4 禁止自动签名` };
    }
    if (this.mode !== 'live') {
      return { ok: false, code: 'observe_mode_isolated', reason: '当前处于观察演练模式（observe），严禁 Keeper 签发实盘链上交易' };
    }
    if (this.walletError) {
      return { ok: false, code: 'wallet_error', reason: `钱包异常（${this.walletError}），严禁自动签名` };
    }
    if (!this.wallet) {
      return { ok: false, code: 'wallet_missing', reason: '未配置循环贷金库热钱包' };
    }
    if (expectedWalletEpoch !== undefined && this.walletEpoch !== expectedWalletEpoch) {
      return { ok: false, code: 'wallet_changed', reason: '规划期间热钱包已更换，取消 Keeper 签名' };
    }
    const diskWallet = this.ensureWalletOnDisk(this.wallet);
    if (!diskWallet) {
      return { ok: false, code: 'wallet_revoked', reason: '磁盘热钱包缺失或变更（L207），严禁自动签名' };
    }
    const oc = this.onchainStatus;
    const vs = oc?.vaultState ?? null;
    const ps = oc?.positionState ?? null;
    const expOwner = flashLoopExpectedOwner(diskWallet);
    if (
      !oc
      || this.onchainError
      || oc.error
      || oc.codeHashMismatch
      || oc.codeMissing
      || !oc.codeVerified
      || oc.stateReadUnauthorized
      || !oc.operatorMatches
      || !oc.marketMatches
      || !oc.ownerSeparationOk
      || !vs
      || !ps
      || lower(vs.owner) !== expOwner
      || lower(vs.pendingOwner) !== ZERO_ADDR_LOWER
      || vs.paused
      || (requireDeLoop && !vs.allowOperatorDeLoop)
    ) {
      const faultReason = oc?.codeHashMismatch ? 'codeHashMismatch'
        : oc?.codeMissing ? 'codeMissing'
        : oc?.stateReadUnauthorized || oc?.operatorMatches === false ? 'operator_mismatch'
        : oc?.marketMatches === false ? 'market_mismatch'
        : vs && lower(vs.owner) !== expOwner ? 'owner_mismatch'
        : vs && lower(vs.pendingOwner) !== ZERO_ADDR_LOWER ? 'pending_owner'
        : vs?.paused ? 'vault_paused'
        : requireDeLoop && vs && !vs.allowOperatorDeLoop ? 'operator_deloop_disabled'
        : (this.onchainError ?? oc?.error ?? 'onchain_verification_failed');
      return { ok: false, code: faultReason, reason: faultReason };
    }
    return { ok: true, wallet: diskWallet, allowDeLoop: vs.allowOperatorDeLoop };
  }

  /**
   * P0-4 + 硬红线 #4：独立「只减不开」健康因子监测器（在 maintenanceTick 中独立运行，不依赖策略 running 态）：
   * - 遇到任何安全完整性故障（codeHashMismatch / wallet_revoked / operatorMatches=false / market_mismatch / owner_mismatch / pending_owner / security haltKind / vault.paused）
   *   或处于 observe 观察演练模式 / stopped 态时**严禁自动签名发单，只发加急告警**；
   * - 仅在实盘 paused / 非安全类运维熔断（haltKind === 'ops'）/ running 态下，且当场重新校验 L207 磁盘钱包 + expectedCodeHash + !vault.paused 全部通过后，
   *   才可执行纯减险 operatorRepay / executeDeLoop（永不开新仓）。
   */
  private async runHealthFactorKeeper(signal: AbortSignal): Promise<void> {
    if (!this.wallet || this.closed || this.draining || signal.aborted || this.emergencyDeLoopInFlight) return;
    const sendThrottledAlert = (title: string, detail: string): void => {
      const t = this.now();
      if (t - this.lastKeeperAlertAt < KEEPER_ALERT_COOLDOWN_MS) return;
      this.lastKeeperAlertAt = t;
      this.onAlert?.('apyx-fault', `【${title}】${detail}`);
    };
    const oc0 = this.onchainStatus;
    const ps0 = oc0?.positionState ?? null;
    if (!ps0) {
      // 硬红线 #4：若本地仍有实盘活跃循环贷仓位，但因代码指纹/Operator 失权/钱包吊销致盲无法读到仓位，严禁自动签名，必须发加急告警！
      const hasActiveLive = this.store.listActivePositions('live').some(p => p.status !== 'closed');
      if (hasActiveLive && (this.walletError || oc0?.codeHashMismatch || oc0?.codeMissing || oc0?.stateReadUnauthorized || !oc0?.operatorMatches)) {
        const cause = this.walletError
          ? `walletError(${this.walletError})`
          : oc0?.codeHashMismatch ? 'codeHashMismatch'
            : oc0?.codeMissing ? 'codeMissing'
              : oc0?.stateReadUnauthorized ? 'stateReadUnauthorized(operator)'
                : 'operatorMatches=false';
        sendThrottledAlert(
          'Apyx 循环贷健康因子紧急告警（安全完整性故障致盲，禁止自动签名）',
          `本地存在活跃实盘仓位但链上安全核验失败（${cause}），无法读取实时健康因子；严守红线 #4 仅告警不签名，请立即用冷钱包核查！`,
        );
      }
      return;
    }
    if (ps0.debt <= 0n) return;

    const cfg = this.configState.config;
    const snap = this.getMonitorSnapshot();
    const strc = this.activeMarketMeta('live').requiresStrcHedge
      ? await this.sampleStrcPrice(snap, signal)
      : { price: null, fresh: true, fromBinanceConnector: false };
    const ctx = this.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector);
    // 同一套口径既用于首次判定，也用于签名前强制重读链上之后的复核。
    const assess = (ps: NonNullable<typeof ps0>, mctx: typeof ctx) => {
      const ltv = mctx.currentLtvPct ?? (Number(ps.ltvBps) / 100);
      let health = Number(ps.healthFactor1e4) / 10_000;
      const accruedDebt = mctx.accruedDebtRaw ?? ps.debt;
      if (accruedDebt > ps.debt && ps.collateral > 0n && mctx.oraclePrice24 !== null && mctx.oraclePrice24 > 0n) {
        const maxAtLltv = maxBorrowForCollateral(ps.collateral, mctx.oraclePrice24, mctx.marketMeta.lltvBps);
        const accruedHf = Number((maxAtLltv * 10_000n) / accruedDebt) / 10_000;
        if (accruedHf < health) health = accruedHf;
      }
      const projected = mctx.projectedLtvPct;
      const act = ltv >= cfg.emergencyDeLoopLtvPct
        || health < 1.08
        || (projected !== null && projected >= cfg.emergencyDeLoopLtvPct);
      return { ltvPct: ltv, hf: health, projectedLtvPct: projected, needsAction: act };
    };
    const { ltvPct, hf, projectedLtvPct, needsAction } = assess(ps0, ctx);
    const holdPolicy = resolveFlashLoopEntryPolicy(
      cfg,
      ctx.discountPct,
      { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
    );
    const offHoursSafe = holdPolicy.offHoursHoldMaxSafeLtvPct;

    const needsWarning = needsAction
      || hf < 1.15
      || ltvPct >= cfg.emergencyDeLoopLtvPct - 3
      || (ctx.offHours && projectedLtvPct !== null && projectedLtvPct > offHoursSafe);

    if (!needsWarning) return;

    const metricSummary = `当前 LTV=${ltvPct.toFixed(2)}%，投影 LTV=${projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${hf.toFixed(3)}（引擎状态=${this.status}${this.haltKind ? `/${this.haltKind}` : ''}，模式=${this.mode}）`;

    if (!needsAction) {
      sendThrottledAlert('Apyx 循环贷健康因子预警', `${metricSummary}，请密切关注 Morpho 仓位与休市 STRC 走势`);
      return;
    }

    // ---- 硬红线 #4 + P0-3：安全完整性与观察模式强隔离（任一不满足仅发加急告警，严禁自动签名！） ----
    if (this.status === 'stopped') {
      sendThrottledAlert('Apyx 循环贷健康因子紧急告警（已停机，未自动发单）', `${metricSummary}；引擎处于人工 stopped 态，请立即人工减仓或使用冷钱包 ownerRepay`);
      return;
    }
    if (this.status === 'halted' && this.haltKind !== 'ops') {
      sendThrottledAlert('Apyx 循环贷健康因子紧急告警（安全级熔断禁止自动签名）', `${metricSummary}；当前存在安全级熔断（${this.haltReason ?? '未知'}），严守红线 #4 仅告警不签名，请立即用冷钱包处置！`);
      return;
    }
    // P1 #4（docs/apyx.md:563）：重启后若持久化为运维级熔断（haltKind='ops'）且非 observe 隔离态、且链上存在实盘负债，恢复 Keeper 实盘减险资格
    if (
      this.status === 'halted'
      && this.haltKind === 'ops'
      && this.mode !== 'live'
      && this.store.getMeta('halt_mode') !== 'observe'
      && (ps0.debt > 0n || this.store.listActivePositions('live').length > 0)
    ) {
      this.mode = 'live';
    }
    if (this.mode !== 'live') {
      sendThrottledAlert('Apyx 循环贷健康因子紧急告警（观察模式禁止自动签名）', `${metricSummary}；当前处于 observe 观察演练模式，严禁签发实盘链上交易，仅告警提示！`);
      return;
    }
    if (this.walletError) {
      sendThrottledAlert('Apyx 循环贷健康因子紧急告警（钱包异常禁止自动签名）', `${metricSummary}；钱包错误：${this.walletError}，仅告警不签名！`);
      return;
    }
    const keeperWalletEpoch = this.walletEpoch;
    // 当场复验 L207 磁盘热钱包仍在且未被篡改
    const diskWallet = this.ensureWalletOnDisk(this.wallet);
    if (!diskWallet) {
      sendThrottledAlert('Apyx 循环贷健康因子紧急告警（L207 钱包已吊销，禁止签名）', `${metricSummary}；磁盘热钱包缺失或变更，仅告警不签名，请用冷钱包处置！`);
      return;
    }
    // 当场强制重读链上状态复核 expectedCodeHash / operator / owner / market / !paused
    const refreshed = await this.refreshWalletOnchainState(signal, true);
    if (signal.aborted || this.closed || this.draining) return;
    // P0-3 + P2：异步重读链上后、发单前同步复核运行态、熔断级别、观察模式隔离、L207 钱包及安全校验（允许 allowOperatorDeLoop=false 时走纯还债 operatorRepay）
    const guard = this.checkKeeperSigningAllowed(keeperWalletEpoch, { requireDeLoop: false });
    const freshOc = this.onchainStatus;
    const freshPs = freshOc?.positionState ?? null;
    if (!refreshed || !guard.ok || !freshOc || !freshPs) {
      const faultReason = !guard.ok ? guard.reason : 'onchain_verification_failed';
      sendThrottledAlert(
        'Apyx 循环贷健康因子紧急告警（安全校验未通过，严禁自动签名）',
        `${metricSummary}；现场安全复核失败（${faultReason}），严守红线 #4 绝不签名发单，请立即使用冷钱包执行 ownerRepay/ownerDeLoop！`,
      );
      return;
    }

    if (freshPs.debt <= 0n) return;
    const minUsefulIdle = 100n * (10n ** BigInt(this.activeMarketMeta('live').loanDecimals));
    if (!guard.allowDeLoop && freshPs.loanBalance < minUsefulIdle) {
      sendThrottledAlert(
        'Apyx 循环贷健康因子紧急告警（安全校验未通过，严禁自动签名）',
        `${metricSummary}；现场安全复核失败（operator_deloop_disabled 且金库无足够闲置余额可供 operatorRepay），严守红线 #4 绝不签名发单，请立即使用冷钱包执行 ownerRepay/ownerDeLoop！`,
      );
      return;
    }
    const keeperBlockers = this.reduceRiskBlockingTxs('live', flashLoopVaultAddress(guard.wallet), flashLoopOperatorAddress(guard.wallet));
    if (keeperBlockers.length > 0) {
      const first = keeperBlockers[0]!;
      sendThrottledAlert(
        'Apyx 循环贷健康因子告警（在途交易阻塞自动减险）',
        `${metricSummary}；在途 ${first.kind} 交易 ${first.txHash.slice(0, 12)}（Nonce #${first.nonce}${first.deadlineBlock !== null ? `，截止块 #${first.deadlineBlock}` : ''}）尚未结清，截止块过后自动减险会以同 Nonce 接手；如需立即降险请使用冷钱包执行 ownerRepay/ownerDeLoop。`,
      );
      return;
    }

    const freshCtx = this.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector);
    // 触发判断来自重读前的快照：其间冷钱包可能已手动还款或减仓，自己的上一笔减仓也可能刚确认。
    // 按刚读到的链上仓位重算一次，不再越线就不签名，避免对已回到安全区的仓位再卖押。
    const fresh = assess(freshPs, freshCtx);
    if (!fresh.needsAction) {
      this.log(`独立健康因子 Keeper 重读链上后不再越线，本轮不减险（重读前：${metricSummary}；重读后 LTV=${fresh.ltvPct.toFixed(2)}%，投影 LTV=${fresh.projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${fresh.hf.toFixed(3)}）`);
      return;
    }
    const reason = `独立健康因子 Keeper 触发纯减险（重读后 LTV=${fresh.ltvPct.toFixed(2)}%，投影 LTV=${fresh.projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${fresh.hf.toFixed(3)}；重读前 ${metricSummary}）`;
    this.log(reason);
    await this.executeEmergencyDeLeverage({
      blockNumber: freshOc.blockNumber,
      ctx: freshCtx,
      reason,
      signal,
      keeperMode: true,
    });
  }

  private async executeOpenLoop(params: {
    blockNumber: number;
    snap: ApyxSnapshotView;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    routerPreference: FlashLoopRouterPreference;
    equityUsdc: number;
    expectedEpoch: number;
    expectedSessionId: string | null;
    signal: AbortSignal;
    manual: boolean;
    mevShareHint?: MevShareHintEvent;
    markDispatched?: () => void;
  }): Promise<{ tx: FlashLoopTxRecord; position: FlashLoopPositionRecord | null }> {
    return this.enqueueTxWork(async () => {
      const { blockNumber, ctx, routerPreference, equityUsdc, signal, manual, mevShareHint, markDispatched } = params;
      const cfg = this.configState.config;
      const configRevAtStart = this.configState.revision;
      const walletEpochAtStart = this.walletEpoch;
      const marketMeta = ctx.marketMeta;
      const loanDec = marketMeta.loanDecimals;
      const toLoanRaw = (amount: number): bigint => {
        const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
        return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
      };

      if (!manual && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
        throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次开仓');
      }
      if (this.mode === 'live') {
        const marketMismatch = this.checkLiveMarketConfigMismatch();
        if (marketMismatch) {
          throw new ContractError(409, 'market_mismatch', marketMismatch);
        }
      }
      if (this.store.listPendingExecTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) {
        throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
      }

      const equityUsdc6 = toLoanRaw(equityUsdc);
      if (ctx.effectiveAnchorCr === null || ctx.cappedCr === null || ctx.oraclePrice24 === null || ctx.vaultRate18 === null || ctx.apySpotBuyPrice === null || ctx.availableUsdc6 === null) {
        throw new ContractError(409, 'market_not_ready', '缺少计算单块循环贷规模所需的预言机、汇率或 Morpho 流动性数据');
      }

      const oc = this.onchainStatus;
      const marketOc = oc && this.wallet && lower(flashLoopMarketId(this.wallet)) === marketMeta.marketIdLower ? oc : null;
      const requireOpeningBasis = (status: FlashLoopOnchainStatus | null): void => {
        if (!ctx.openingBasis || !isDeepStrictEqual(ctx.openingBasis, openingBasis(status))) {
          this.lastError = '金库仓位或开仓限额已变化，取消本次开仓并等待重新报价';
          throw new ContractError(409, 'sizing_rejected', this.lastError);
        }
      };
      if (this.mode === 'live') requireOpeningBasis(marketOc);
      const ps = marketOc?.positionState ?? null;
      const vs = marketOc?.vaultState ?? null;
      const vaultCurrentDebt6 = this.debtForOpening(ps?.debt, ctx.openingAccrual);
      const debtRoundingReserveRaw = this.openingDebtReserve();
      const vaultCurrentCol18 = this.mode === 'live' && ps ? ps.collateral : this.sumObserveCol18();
      const cfgMaxDebt6 = toLoanRaw(cfg.maxTotalDebtUsdc);
      const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
      const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
      const ethPriceUsd = this.resolveEthPriceUsd();
      const loanTokenPriceUsd = marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1);

      // 本金不足时缩量：实际本金取 min(单笔本金, 金库可用余额, 剩余本金预算, 链上 maxEquityPerTx)，
      // 缩量后低于单笔本金下限才拒绝；P2-5：在预估/模拟前拦截，避免无效 estimateGas 累计回滚计数
      const minEquityRaw = minFlashLoopEquityRaw(loanDec);
      const minEquityLabel = `${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min} ${marketMeta.loanSymbol}`;
      let maxEquityRaw = equityUsdc6;
      if (this.mode === 'live') {
        if (ps && ps.loanBalance < maxEquityRaw) maxEquityRaw = ps.loanBalance;
        if (vs && vs.remainingEquityBudget < maxEquityRaw) maxEquityRaw = vs.remainingEquityBudget;
        if (vs && vs.maxEquityPerTx < maxEquityRaw) maxEquityRaw = vs.maxEquityPerTx;
        if (ps && ps.loanBalance < minEquityRaw) {
          throw new ContractError(409, 'insufficient_vault_usdc', `金库可用 ${marketMeta.loanSymbol} 余额（${scaleBigInt(ps.loanBalance, loanDec, 2)}）低于单笔自有本金下限 ${minEquityLabel}`);
        }
        if (vs && vs.remainingEquityBudget < minEquityRaw) {
          throw new ContractError(409, 'insufficient_equity_budget', `金库链上剩余本金预算（remainingEquityBudget=${scaleBigInt(vs.remainingEquityBudget, loanDec, 2)}）低于单笔自有本金下限 ${minEquityLabel}，请由冷钱包充值`);
        }
        if (vs && vs.maxEquityPerTx < minEquityRaw) {
          throw new ContractError(
            409,
            'equity_exceeds_guard',
            vs.maxEquityPerTx === 0n
              ? '金库链上护栏单笔自有本金上限（maxEquityPerTx）为 0，已禁止开新仓，请由冷钱包调整 GuardConfig'
              : `金库链上护栏单笔上限（maxEquityPerTx=${scaleBigInt(vs.maxEquityPerTx, loanDec, 2)} ${marketMeta.loanSymbol}）低于单笔自有本金下限 ${minEquityLabel}`,
          );
        }
      }

      const localPools = marketOc?.inlineLocalPools ?? buildLocalCurvePoolBundle(params.snap, ctx.vaultRate18, marketMeta.marketKey);
      const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (this.lastBlockHead?.baseFeePerGasWei ?? 0n);
      const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
      const maxGasWeiCap = BigInt(Math.round(cfg.maxGasGwei * 1e9));
      const maxBribeCapFromConfig = cfg.maxBribeEth > 0 ? BigInt(Math.floor(cfg.maxBribeEth * 1e18)) : 0n;
      const maxBribeWeiCap = vs
        ? (vs.maxBribeWei < maxBribeCapFromConfig ? vs.maxBribeWei : maxBribeCapFromConfig)
        : 0n;

      // Phase 1 S3：若具备同块 Curve 池数学参数与 Morpho 供给/借款总额且为自动开仓，优先调用 <1ms Net EV 全局最优 (E*, F*) 求解器
      // P0 #2：美股休市期间将开仓安全 LTV 上限同步收紧至 offHoursOpenMaxSafeLtvPct，防止降杠杆后立即重开回高 LTV
      const basePolicy = resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
        requiresStrcHedge: marketMeta.requiresStrcHedge,
        offHours: ctx.offHours,
        baseMaxDebtRaw: vaultMaxDebt6,
        vaultMaxLtvBps,
        hasOnchainVaultState: Boolean(vs),
      });

      const attemptPolicies: FlashLoopEntryPolicy[] = [];
      if (manual || (mevShareHint && basePolicy.matchedRungIndex === null)) {
        // 手动开仓沿用命中档位，未到首档时按首档执行；MEV-Share Backrun 预瞄区按首档规划（链上 effectiveMinColOut 仍锁 >= 首档）
        attemptPolicies.push(basePolicy);
      } else if (basePolicy.matchedRungIndex !== null) {
        for (let idx = basePolicy.matchedRungIndex; idx >= 0; idx--) {
          attemptPolicies.push(
            resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
              requiresStrcHedge: marketMeta.requiresStrcHedge,
              offHours: ctx.offHours,
              baseMaxDebtRaw: vaultMaxDebt6,
              vaultMaxLtvBps,
              hasOnchainVaultState: Boolean(vs),
              forceRungIndex: idx,
            }),
          );
        }
      } else {
        this.lastError = `当前折价 ${ctx.discountPct?.toFixed(2) ?? '-'}% 未达到动态折价阶梯首档触发线 ${basePolicy.entryMinDiscountPct}%`;
        throw new ContractError(409, 'sizing_rejected', this.lastError);
      }

      const vaultAddr = this.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
      const opAddr = this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
      const rpc = this.createExecutionRpc(this.wallet, signal);
      const effectiveMaxDiscountPct = manual ? 94 : (cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT);

      let chosenPolicy: FlashLoopEntryPolicy = attemptPolicies[0]!;
      let sizing!: FlashLoopSizingPlan;
      let evGrossEdgeUsd: number | undefined;
      let finalEquityRaw = 0n;
      let finalFlashRaw = 0n;
      let totalLoanRaw = 0n;
      let selected!: FlashLoopRouteCandidate;
      let selectedRouterAddress = '';
      let effectiveMinColOut = 0n;
      let lastStepDownReason: string | null = null;
      let observedSpotApyPriceUsdc = ctx.apySpotBuyPrice;
      let attemptIdx = 0;
      let sameRungSlippageRetried = false;
      let forceExternalRateSizing = false;
      const resolveStrcFundingAnnualizedPct = (snapshot = params.snap): number => {
        if (!this.hedgeActiveForCurrentConfig()) return 0;
        const { strc } = snapshot;
        const input = {
          venues: strc.venues,
          fundingAnnualized: strc.fundingAnnualized,
          primaryVenue: strc.primaryVenue,
          fundingAtMs: snapshot.sources.strc.at,
          nowMs: this.now(),
        };
        const gate = evaluateStrcFundingGate(input);
        if (!gate.ok || gate.fundingAnnualized === null) {
          throw new ContractError(409, gate.fundingAnnualized === null ? 'strc_funding_missing' : 'strc_funding_extreme',
            gate.reason ?? '缺少有效的 STRC 资金费率，无法估算对冲成本');
        }
        // 准入取两所绝对值较小者，成本仍优先使用新鲜的主所费率。报价等待期间可能刚好跨过有效期。
        const primary = strc.primaryVenue?.toLowerCase();
        if (primary && primary !== gate.selectedVenue && gate.usedVenues.some(venue => venue === primary)) {
          const primaryQuotes = strc.venues.filter(quote => quote.venue.toLowerCase() === primary);
          const rate = evaluateStrcFundingGate({ ...input, venues: primaryQuotes }).fundingAnnualized;
          if (rate !== null) return rate * 100;
        }
        return gate.fundingAnnualized * 100;
      };
      const estGasUsd = (Number(550_000n * (baseFeeWei + staticTipWei)) / 1e18) * ethPriceUsd;
      const maxBribeUsd = maxBribeWeiCap > 0n ? (Number(maxBribeWeiCap) / 1e18) * ethPriceUsd : 0;
      const quoteBasis = { vaultRate18: ctx.vaultRate18, effectiveAnchorCr: ctx.effectiveAnchorCr };
      // 报价缩量和签名前使用同一组实际借款、总支出和预计产出。预模拟可能跨越费率有效期。
      const checkQuotedNetEv = (total: bigint, flash: bigint, expectedOut: bigint, minOut: bigint,
        snapshot: ApyxSnapshotView, rates: typeof ctx, basis: typeof quoteBasis) => {
        if (rates.borrowApy === null) {
          if (this.mode === 'live') throw new ContractError(409, 'morpho_apy_missing', '实盘缺少 Morpho 实时借款 APY 数据');
          return;
        }
        const ev = estimateFlashLoopOpenNetEv({
          marketKey: marketMeta.marketKey,
          totalLoanRaw: total,
          flashAmountLoanRaw: flash,
          estimatedColOut18: mevShareHint && minOut > expectedOut ? minOut : expectedOut,
          ...basis,
          targetExitCrRatioPct: cfg.targetExitCrRatioPct,
          currentBorrowApyPct: rates.borrowApy * 100,
          morphoTotalSupplyLoanRaw: rates.totalSupplyRaw !== null && rates.totalSupplyRaw > 0n ? rates.totalSupplyRaw : null,
          morphoTotalBorrowLoanRaw: rates.totalBorrowRaw,
          gasCostUsd: estGasUsd,
          loanTokenPriceUsd,
          hedgeEnabled: this.hedgeActiveForCurrentConfig(),
          hedgeRatio: cfg.hedgeRatio,
          strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(snapshot),
          maxBribeUsd,
        });
        if (!(ev.netEvUsd >= ev.minNetEvUsd)) {
          this.lastError = `实盘路由报价与缩量落地后复核净期望收益 $${ev.netEvUsd.toFixed(2)} 低于门槛 $${ev.minNetEvUsd.toFixed(2)}（交易后借款利率 ${ev.postBorrowApyPct.toFixed(2)}%）`;
          throw new ContractError(409, 'sizing_rejected', this.lastError);
        }
      };

      while (attemptIdx < attemptPolicies.length) {
        if (!manual && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
          throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次开仓');
        }
        if (signal.aborted) {
          throw new ContractError(409, 'aborted', '开仓执行已中止');
        }
        const attemptPolicy = attemptPolicies[attemptIdx]!;
        const isLastAttempt = attemptIdx === attemptPolicies.length - 1;
        const attemptMaxDebt6 = attemptPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6;
        if (vaultCurrentDebt6 + debtRoundingReserveRaw >= attemptMaxDebt6) {
          const capMsg = lastStepDownReason
            ?? `金库当前负债已达第 ${attemptPolicy.activeRungIndex + 1} 档累计负债上限（${attemptPolicy.activeMaxDebtSharePct}%）`;
          this.lastError = capMsg;
          throw new ContractError(409, 'sizing_rejected', capMsg);
        }
        if (
          !manual
          && ctx.marketMeta.requiresStrcHedge
          && ctx.offHours
          && ctx.projectedLtvPct !== null
          && ctx.projectedLtvPct >= attemptPolicy.offHoursOpenMaxSafeLtvPct
        ) {
          const offHoursMsg = `美股休市期间投影 LTV（${ctx.projectedLtvPct.toFixed(2)}%）已达或超过第 ${attemptPolicy.activeRungIndex + 1} 档休市开仓上限 ${attemptPolicy.offHoursOpenMaxSafeLtvPct}%`;
          this.lastError = offHoursMsg;
          throw new ContractError(409, 'off_hours_ltv_exceeded', offHoursMsg);
        }

        const effectiveTargetSafeLtvBps = attemptPolicy.effectiveTargetSafeLtvBps;
        let attemptSizing: FlashLoopSizingPlan;
        let attemptEvGrossEdgeUsd: number | undefined;

        if (
          !manual
          && !forceExternalRateSizing
          && localPools
          && ctx.totalSupplyRaw !== null
          && ctx.totalBorrowRaw !== null
          && ctx.totalSupplyRaw > 0n
          && ctx.borrowApy !== null
        ) {
          const evPlan = solveOptimalFlashLoopSize({
            marketKey: marketMeta.marketKey,
            preferredEquityLoanRaw: maxEquityRaw,
            maxEquityLoanRaw: maxEquityRaw,
            pools: localPools,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            cappedCr: ctx.cappedCr,
            morphoOraclePrice: ctx.oraclePrice24,
            targetSafeLtvBps: effectiveTargetSafeLtvBps,
            vaultMaxLtvBps,
            vaultCurrentDebtLoanRaw: vaultCurrentDebt6,
            vaultCurrentCollateralApy18: vaultCurrentCol18,
            debtRoundingReserveRaw,
            vaultMaxTotalDebtLoanRaw: attemptMaxDebt6,
            morphoAvailableLoanRaw: ctx.availableUsdc6,
            morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
            morphoTotalSupplyLoanRaw: ctx.totalSupplyRaw,
            morphoTotalBorrowLoanRaw: ctx.totalBorrowRaw,
            currentBorrowApyPct: ctx.borrowApy * 100,
            // P1-13：MEV-Share Backrun 模式下 pending 目标交易尚未上链，预规划折价门槛放宽至 max(0.5, activeMinDiscountPct - 2)，链上仍由抬高的 effectiveMinColOut 守底线
            minDiscountPct: mevShareHint ? Math.max(0.5, attemptPolicy.activeMinDiscountPct - 2) : attemptPolicy.activeMinDiscountPct,
            maxDiscountPct: cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT,
            targetExitCrRatioPct: cfg.targetExitCrRatioPct,
            maxSlippageBps: cfg.maxSlippageBps,
            maxDebtIncreasePerTxLoanRaw: vs?.maxDebtIncreasePerTx,
            ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
            gasCostUsd: estGasUsd,
            loanTokenPriceUsd,
            hedgeEnabled: this.hedgeActiveForCurrentConfig(),
            hedgeRatio: cfg.hedgeRatio,
            strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(),
            maxBribeUsd,
          });
          if (!evPlan.ok) {
            lastStepDownReason = evPlan.reason ?? 'Net EV 最优仓位求解未通过';
            if (!isLastAttempt) {
              attemptIdx++;
              sameRungSlippageRetried = false;
              forceExternalRateSizing = false;
              continue;
            }
            this.lastError = lastStepDownReason;
            throw new ContractError(409, 'sizing_rejected', this.lastError);
          }
          attemptEvGrossEdgeUsd = evPlan.grossEdgeUsd;
          const projDebt = vaultCurrentDebt6 + evPlan.flashAmountLoanRaw;
          const projCol = vaultCurrentCol18 + evPlan.estimatedColOut18;
          const maxAtLltv = maxBorrowForCollateral(projCol, ctx.oraclePrice24, marketMeta.lltvBps);
          const projHf = projDebt > 0n ? Number((maxAtLltv * 10_000n) / projDebt) / 10_000 : null;
          attemptSizing = {
            ok: true,
            equityUsdc6: evPlan.equityLoanRaw,
            flashAmountUsdc6: evPlan.flashAmountLoanRaw,
            totalUsdc6: evPlan.totalLoanRaw,
            estimatedApyOut18: evPlan.estimatedColOut18,
            effectiveOracleLtvBps: evPlan.effectiveOracleLtvBps,
            targetOracleLtvCapBps: evPlan.targetOracleLtvCapBps,
            projectedDebtUsdc6: projDebt,
            projectedHf: projHf,
            postUtilizationBps: evPlan.postUtilizationBps,
            cappedBy: 'none',
            reason: null,
          };
        } else {
          attemptSizing = planFlashLoopSizing({
            equityUsdc6: maxEquityRaw,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            cappedCr: ctx.cappedCr,
            vaultRate18: ctx.vaultRate18,
            morphoOraclePrice24: ctx.oraclePrice24,
            spotApyPriceUsdc: observedSpotApyPriceUsdc,
            targetSafeLtvBps: effectiveTargetSafeLtvBps,
            vaultMaxLtvBps,
            slippageMarginBps: cfg.maxSlippageBps,
            vaultCurrentDebtUsdc6: vaultCurrentDebt6,
            debtRoundingReserveRaw,
            vaultMaxTotalDebtUsdc6: attemptMaxDebt6,
            morphoAvailableUsdc6: ctx.availableUsdc6,
            morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
            vaultCurrentCollateralApy18: vaultCurrentCol18,
            lltvBps: marketMeta.lltvBps,
            maxDiscountPct: manual ? undefined : (cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT),
            loanDecimals: loanDec,
            ...(ctx.totalSupplyRaw !== null && ctx.totalBorrowRaw !== null && ctx.totalSupplyRaw > 0n
              ? { morphoTotalSupplyUsdc6: ctx.totalSupplyRaw, morphoTotalBorrowUsdc6: ctx.totalBorrowRaw }
              : {}),
            ...(vs?.maxDebtIncreasePerTx !== undefined ? { maxDebtIncreasePerTxUsdc6: vs.maxDebtIncreasePerTx } : {}),
            ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
          });
          // 借款利率上限门禁已取消，这条不经求解器的路径须自行按持有期利息复核净期望收益
          if (!manual && attemptSizing.ok && ctx.borrowApy !== null) {
            const fallbackEv = estimateFlashLoopOpenNetEv({
              marketKey: marketMeta.marketKey,
              totalLoanRaw: attemptSizing.totalUsdc6,
              flashAmountLoanRaw: attemptSizing.flashAmountUsdc6,
              estimatedColOut18: attemptSizing.estimatedApyOut18,
              vaultRate18: ctx.vaultRate18,
              effectiveAnchorCr: ctx.effectiveAnchorCr,
              targetExitCrRatioPct: cfg.targetExitCrRatioPct,
              currentBorrowApyPct: ctx.borrowApy * 100,
              morphoTotalSupplyLoanRaw: ctx.totalSupplyRaw !== null && ctx.totalSupplyRaw > 0n ? ctx.totalSupplyRaw : null,
              morphoTotalBorrowLoanRaw: ctx.totalBorrowRaw,
              gasCostUsd: estGasUsd,
              loanTokenPriceUsd,
              hedgeEnabled: this.hedgeActiveForCurrentConfig(),
              hedgeRatio: cfg.hedgeRatio,
              strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(),
              maxBribeUsd,
            });
            if (!(fallbackEv.netEvUsd >= fallbackEv.minNetEvUsd)) {
              attemptSizing = {
                ...attemptSizing,
                ok: false,
                reason: `按交易后借款利率 ${fallbackEv.postBorrowApyPct.toFixed(2)}% 估算的净期望收益 $${fallbackEv.netEvUsd.toFixed(2)} 低于门槛 $${fallbackEv.minNetEvUsd.toFixed(2)}`,
              };
            }
          }
        }

        if (!attemptSizing.ok) {
          lastStepDownReason = attemptSizing.reason ?? '循环贷动态缩量规划未通过';
          if (!isLastAttempt) {
            attemptIdx++;
            sameRungSlippageRetried = false;
            forceExternalRateSizing = false;
            continue;
          }
          this.lastError = lastStepDownReason;
          throw new ContractError(409, 'sizing_rejected', this.lastError);
        }

        let candEquityRaw = attemptSizing.equityUsdc6;
        let candFlashRaw = attemptSizing.flashAmountUsdc6;
        let candTotalLoanRaw = candEquityRaw + candFlashRaw;

        const feePreview = computeDynamicFeePlan({
          urgency: 'open_competitive',
          dynamicEnabled: cfg.dynamicPriorityFee === true,
          staticPriorityFeeWei: staticTipWei,
          baseFeePerGasWei: baseFeeWei,
          estimatedGas: 550_000n,
          ethPriceUsd,
          maxGasWeiCap,
          grossEdgeUsd: attemptEvGrossEdgeUsd ?? ((Number(candTotalLoanRaw) / (10 ** loanDec)) * loanTokenPriceUsd * Math.max(0, (ctx.discountPct ?? 0) / 100)),
          discountPct: ctx.discountPct ?? attemptPolicy.activeMinDiscountPct,
          maxBribeWeiCap,
          useCoinbaseBribe: maxBribeWeiCap > 0n,
        });
        const clampedOpenTipWei = clampPriorityFeeForCap(feePreview.priorityFeeWei, baseFeeWei, maxGasWeiCap);

        const route = await quoteBestFlashLoopRoute({
          direction: 'open',
          marketKey: marketMeta.marketKey,
          amountInRaw: candTotalLoanRaw,
          vaultAddress: vaultAddr,
          operatorAddress: opAddr,
          maxSlippageBps: cfg.maxSlippageBps,
          routerPreference,
          allowParaswap: this.mode === 'live' ? marketOc?.paraswapAllowed === true : (marketOc?.paraswapAllowed ?? true),
          allowPendle: this.mode === 'live' ? marketOc?.pendleAllowed === true : (marketOc?.pendleAllowed ?? true),
          allowCurveNg: this.mode === 'live' ? marketOc?.curveNgAllowed === true : (marketOc?.curveNgAllowed ?? false),
          allowAdapter: this.mode === 'live' ? marketOc?.adapterAllowed === true : (marketOc?.adapterAllowed ?? false),
          adapterAddress: this.wallet?.adapterAddress ?? null,
          localPools: localPools ?? undefined,
          directQuote: this.directQuote,
          rpcClient: rpc,
          baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
          priorityFeeWei: clampedOpenTipWei,
          ethPriceUsd,
          apyPriceUsd: ctx.apySpotBuyPrice,
          loanTokenPriceUsd,
          fetchImpl: this.fetchImpl,
          paraswapBaseUrl: this.paraswapBaseUrl,
          pendleBaseUrl: this.pendleBaseUrl,
          signal,
          now: this.now,
        });

        if (this.walletEpoch === walletEpochAtStart) {
          this.latestQuote = {
            ok: route.ok,
            direction: 'open',
            inputAmountRaw: candTotalLoanRaw.toString(),
            selected: route.selected ? serializeCandidate(route.selected) : null,
            candidates: route.candidates.map(serializeCandidate),
            sizing: serializeSizing(attemptSizing),
            reason: route.reason,
            quotedAt: this.now(),
          };
        }

        if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
          this.lastError = `白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`;
          throw new ContractError(502, 'route_unavailable', this.lastError);
        }
        const candSelected = route.selected;
        const candRouterAddress = candSelected.routerAddress!;

        // 自动单在金库最少实收量中锁定所选档位。路由自身的滑点限制保持不变。
        let candMinColOut = candSelected.minOutRaw;
        if (!manual) {
          const preNav = computeApyFullNavMetrics({
            marketKey: marketMeta.marketKey,
            loanAmountRaw: candTotalLoanRaw,
            apyAmountRaw18: candSelected.expectedOutRaw,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            vaultRate18: ctx.vaultRate18,
          });
          if (!preNav.ok || preNav.navPrice1e8 <= 0n) {
            this.lastError = '自动开仓缺少有效净值锚定价格，拒绝放行';
            throw new ContractError(409, 'post_quote_discount_rejected', this.lastError);
          }
          const minDiscBps = BigInt(Math.max(0, Math.min(9_999, Math.round(attemptPolicy.activeMinDiscountPct * 100))));
          const num = preNav.execValue * candSelected.expectedOutRaw * 10_000n;
          const den = preNav.navValue * (10_000n - minDiscBps);
          const minColForMinDiscount18 = den > 0n ? (num + den - 1n) / den : 0n;
          if (minColForMinDiscount18 > candMinColOut) {
            candMinColOut = minColForMinDiscount18;
          }
        }

        // S3：拿到真实路由报价后二次校核 LTV 与真实折价（防大单滑点导致 MarginalLtvExceeded 模拟回滚或折价被滑点吞没）
        const postCheck = verifyQuotePostLtvAndDiscount({
          marketKey: marketMeta.marketKey,
          existing: { collateral18: vaultCurrentCol18, debtRaw: vaultCurrentDebt6 },
          debtRoundingReserveRaw,
          equityLoanRaw: candEquityRaw,
          flashAmountLoanRaw: candFlashRaw,
          expectedColOut18: candSelected.expectedOutRaw,
          minColOut18: candMinColOut,
          morphoOraclePrice: ctx.oraclePrice24,
          targetOracleLtvCapBps: attemptSizing.targetOracleLtvCapBps,
          vaultMaxLtvBps,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          vaultRate18: ctx.vaultRate18,
          minDiscountPct: manual ? 0 : attemptPolicy.activeMinDiscountPct,
          maxDiscountPct: effectiveMaxDiscountPct,
        });

        // 记录本轮 Sizing 隐含均价与外部路由真实成交均价，供同档或顺延降档缩量重算时替代偏乐观价，防大单滑点触发边际 LTV 越界
        const quotedLoanHuman = Number(candTotalLoanRaw) / (10 ** loanDec);
        const plannedColHuman = Number(attemptSizing.estimatedApyOut18 / 10n ** 10n) / 1e8;
        const plannedExecPriceUsdc = quotedLoanHuman > 0 && plannedColHuman > 0
          ? quotedLoanHuman / plannedColHuman
          : observedSpotApyPriceUsdc;
        const priceBaselineForAttempt = plannedExecPriceUsdc !== null && Number.isFinite(plannedExecPriceUsdc)
          ? plannedExecPriceUsdc
          : observedSpotApyPriceUsdc;
        const quotedColHuman = Number(candSelected.expectedOutRaw / 10n ** 10n) / 1e8;
        const quotedExecPriceUsdc = quotedLoanHuman > 0 && quotedColHuman > 0
          ? quotedLoanHuman / quotedColHuman
          : null;
        const hasWorseQuotedPrice = quotedExecPriceUsdc !== null
          && Number.isFinite(quotedExecPriceUsdc)
          && (priceBaselineForAttempt === null || quotedExecPriceUsdc > priceBaselineForAttempt);

        // 若大单滑点导致最终报价折价掉出当前档位但仍高于最低入场档位且存在低一档可顺延，按低一档 LTV 与负债上限重算再报价，严禁以高档 LTV 吃低档折价
        if (
          !manual
          && !mevShareHint
          && !isLastAttempt
          && postCheck.navMetrics.ok
          && compareApyDiscountPct(postCheck.navMetrics, effectiveMaxDiscountPct) <= 0
          && compareApyDiscountPct(postCheck.navMetrics, attemptPolicy.activeMinDiscountPct) < 0
          && compareApyDiscountPct(postCheck.navMetrics, basePolicy.entryMinDiscountPct) >= 0
        ) {
          if (hasWorseQuotedPrice) {
            observedSpotApyPriceUsdc = quotedExecPriceUsdc;
            forceExternalRateSizing = true;
          }
          lastStepDownReason = postCheck.reason;
          attemptIdx++;
          sameRungSlippageRetried = false;
          continue;
        }

        if (!postCheck.ltvOkAtMinOut) {
          if (postCheck.recommendedFlashLoanRaw > 0n && postCheck.recommendedFlashLoanRaw < candFlashRaw) {
            const adjEquity = candTotalLoanRaw - postCheck.recommendedFlashLoanRaw;
            const canCoverEquity = adjEquity <= maxEquityRaw
              && (this.mode !== 'live'
                || (ps && ps.loanBalance >= adjEquity && (!vs || (adjEquity <= vs.maxEquityPerTx && adjEquity <= vs.remainingEquityBudget))));
            if (canCoverEquity) {
              candFlashRaw = postCheck.recommendedFlashLoanRaw;
              candEquityRaw = adjEquity;
              candTotalLoanRaw = candEquityRaw + candFlashRaw;
            } else if (!mevShareHint && !sameRungSlippageRetried && hasWorseQuotedPrice) {
              observedSpotApyPriceUsdc = quotedExecPriceUsdc;
              sameRungSlippageRetried = true;
              forceExternalRateSizing = true;
              continue;
            } else {
              this.lastError = postCheck.discountOk ? (postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束且自有本金不足以收敛') : '报价后真实产出不满足链上边际 LTV 硬约束且自有本金不足以收敛';
              throw new ContractError(409, 'post_quote_ltv_exceeded', this.lastError);
            }
          } else {
            this.lastError = postCheck.discountOk ? (postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束') : '报价后真实产出不满足链上边际 LTV 硬约束';
            throw new ContractError(409, 'post_quote_ltv_exceeded', this.lastError);
          }
        }
        if (!manual) {
          // P1-3：MEV-Share Backrun 绝不可绕过 maxDiscountPct 防接飞刀上限或无效净值口径
          if (!postCheck.navMetrics.ok || compareApyDiscountPct(postCheck.navMetrics, effectiveMaxDiscountPct) > 0) {
            this.lastError = postCheck.reason ?? `真实成交折价超过防接飞刀上限 ${effectiveMaxDiscountPct}%`;
            throw new ContractError(409, 'post_quote_discount_rejected', this.lastError);
          }
          if (!postCheck.discountOk && !mevShareHint) {
            this.lastError = postCheck.reason ?? '报价后实际成交折价偏离安全区间';
            throw new ContractError(409, 'post_quote_discount_rejected', this.lastError);
          }
          checkQuotedNetEv(candTotalLoanRaw, candFlashRaw, candSelected.expectedOutRaw, candMinColOut, this.getMonitorSnapshot(), ctx, quoteBasis);
        }

        chosenPolicy = attemptPolicy;
        sizing = attemptSizing;
        evGrossEdgeUsd = attemptEvGrossEdgeUsd;
        finalEquityRaw = candEquityRaw;
        finalFlashRaw = candFlashRaw;
        totalLoanRaw = candTotalLoanRaw;
        selected = candSelected;
        selectedRouterAddress = candRouterAddress;
        effectiveMinColOut = candMinColOut;
        break;
      }

      const enableHedge = this.hedgeActiveForCurrentConfig();
      const boundBinanceAccountKey = enableHedge ? hedgeAccountKey(this.binanceBinding) : null;

      // 观察模式：全流程链上读 + 真实并行比价 + 模拟落盘，绝不签发实盘交易或调用 Binance 下单
      if (this.mode === 'observe') {
        const nowMs = this.now();
        const txId = randomUUID();
        const posId = randomUUID();
        const simTxHash = `0x${createHash('sha256').update(`obs-open-${txId}-${nowMs}`).digest('hex')}`;
        const apyOutNum = scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6);
        const equityNum = scaleBigInt(finalEquityRaw, loanDec, 2);
        const debtNum = scaleBigInt(finalFlashRaw, loanDec, 2);
        const entryPriceUsdc = apyOutNum > 0 ? Math.round(((equityNum + debtNum) / apyOutNum) * 1e6) / 1e6 : ctx.apySpotBuyPrice;

        const pos: FlashLoopPositionInsert = {
          id: posId,
          mode: 'observe',
          status: enableHedge ? 'hedging' : 'hedged',
          vaultAddress: this.vaultAddress(),
          binanceAccountKey: boundBinanceAccountKey,
          marketKey: marketMeta.marketKey,
          marketId: marketMeta.marketIdLower,
          equityUsdc: equityNum,
          debtUsdc: debtNum,
          collateralApy: apyOutNum,
          equityUsdcRaw: finalEquityRaw.toString(),
          debtUsdcRaw: finalFlashRaw.toString(),
          collateralApyRaw: selected.expectedOutRaw.toString(),
          borrowSharesRaw: finalFlashRaw.toString(),
          closedCollateralApyRaw: '0',
          repaidDebtUsdcRaw: '0',
          entryPriceUsdc,
          entryAnchorCr: ctx.effectiveAnchorCr,
          entryVaultRate: ctx.vaultRate ?? 1,
          entryVaultRate18: ctx.vaultRate18.toString(),
          routerUsed: selected.routerMode,
          openTxHash: simTxHash,
          closeTxHash: null,
          hedgeSymbol: APYX_HEDGE_SYMBOL,
          hedgeRatio: enableHedge ? cfg.hedgeRatio : 0,
          targetHedgeQty: '0',
          hedgeQty: '0',
          unwoundHedgeQty: '0',
          hedgeAvgPrice: null,
          unwindAvgPrice: null,
          hedgeFeeUsdc: 0,
          realizedPnlUsdc: null,
          attentionReason: null,
          createdAt: nowMs,
          updatedAt: nowMs,
          closedAt: null,
        };
        const txRec: FlashLoopTxRecord = {
          id: txId,
          kind: 'open',
          mode: 'observe',
          positionId: posId,
          status: 'confirmed',
          finalityState: 'finalized',
          finalizedBlockHash: null,
          replacementTxHash: null,
          txHash: simTxHash,
          nonce: 0,
          targetBlock: blockNumber + 1,
          blockNumber: blockNumber + 1,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: selected.routerMode,
          builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
          gasUsed: selected.estimatedGas?.toString() ?? '650000',
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: equityNum,
          debtDeltaUsdc: debtNum,
          apyDelta: apyOutNum,
          walletAddress: this.vaultAddress(),
          operatorAddress: this.operatorAddress(),
          deadlineBlock: blockNumber + cfg.blockDeadlineOffset,
          contextJson: null,
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        this.store.tx(() => {
          this.store.insertPosition(pos);
          this.store.insertTx(txRec);
        });
        if (enableHedge) {
          await this.hedger.hedgePosition(posId, cfg, signal, params.snap.strc.markPrice);
        }
        const refreshed = this.store.getPosition(posId);
        if (refreshed && refreshed.status === 'hedging') {
          this.store.updatePosition({ ...refreshed, status: 'hedged', updatedAt: this.now() });
        }
        this.lastExecAt = this.now();
        this.lastError = null;
        return { tx: txRec, position: this.store.getPosition(posId) };
      }

      // ---- 实盘执行路径 ----
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
      if (!manual && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
        throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次实盘开仓');
      }

      // 询价和预模拟都可能跨块。用当前时间重算剩余窗口，不把稍早规划时的余量带入签名。
      const checkOpeningWindow = (remainingBlocks: number, current: typeof ctx) => {
        const latest = this.onchainStatus;
        const position = latest?.positionState;
        if (!position || !latest.vaultState || !latest.marketMatches || this.activeMarketMeta().marketKey !== marketMeta.marketKey) {
          throw new ContractError(409, 'onchain_missing', '无法核对打包窗口内的金库状态');
        }
        requireOpeningBasis(latest);
        const debt = this.debtForOpening(position.debt, current.openingAccrual, remainingBlocks);
        const limit = chosenPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6;
        const capacity = maxFlashForCollateral(
          effectiveMinColOut, current.oraclePrice24 ?? 0n, sizing.targetOracleLtvCapBps, latest.vaultState.maxLtvBps,
          { collateral18: position.collateral, debtRaw: debt }, debtRoundingReserveRaw,
        );
        if (debt + finalFlashRaw + debtRoundingReserveRaw > limit || finalFlashRaw > capacity) {
          this.lastError = '打包窗口内预计债务超过档位或合仓额度，取消本次开仓并等待重新报价';
          throw new ContractError(409, 'sizing_rejected', this.lastError);
        }
      };
      checkOpeningWindow(cfg.blockDeadlineOffset, this.deriveMarketContext(params.snap));

      let openQuotaNotionalUsd = (Number(finalEquityRaw + finalFlashRaw) / (10 ** loanDec)) * loanTokenPriceUsd;
      if (enableHedge) {
        if ((!this.l205Coordinator && this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) || this.l205BlockedReason) {
          throw new ContractError(409, 'l205_blocked', this.l205BlockedReason ?? 'L205 隔离阻断');
        }
        const rules = await this.hedger.readRules(signal);
        // S4：优先复用刚采样的同块新鲜 STRC 盘口，消除重复 Binance bookTicker RTT
        const cachedBook = this.hedger.lastBook();
        const book = cachedBook && this.now() - cachedBook.receivedAt <= STRC_MAX_STALE_MS
          ? cachedBook
          : await this.hedger.readBook(signal, STRC_MAX_STALE_MS);
        const chk = this.hedger.checkApyHedgeable({
          apyQty18: effectiveMinColOut,
          vaultRate18: ctx.vaultRate18,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          hedgeRatio: cfg.hedgeRatio,
          strcRefPrice: book.bid,
          rules,
        });
        if (!chk.ok) {
          throw new ContractError(409, 'hedge_not_viable', chk.reason ?? '预计对冲量不满足 Binance 最小下单约束');
        }
        // P2（docs/apyx.md:571）：实盘链上开仓前先校验 Binance 可用保证金、维持保证金率与 STRC 空仓强平距离
        const marginCheck = await this.hedger.checkOpenMarginPreflight(chk.notionalUsd, signal);
        if (!marginCheck.ok) {
          throw new ContractError(409, 'insufficient_hedge_margin', marginCheck.reason ?? 'Binance 账户保证金或强平距离不足，暂停开仓');
        }
        if (Number.isFinite(chk.notionalUsd) && chk.notionalUsd > 0) {
          openQuotaNotionalUsd = Math.max(openQuotaNotionalUsd, chk.notionalUsd);
        }
      }
      if (this.l205Coordinator) {
        const preQuota = this.l205Coordinator.checkOpenQuota({
          accountKey: enableHedge ? boundBinanceAccountKey : null,
          notionalUsd: Number.isFinite(openQuotaNotionalUsd) && openQuotaNotionalUsd > 0 ? openQuotaNotionalUsd : null,
        });
        if (!preQuota.ok) {
          this.lastError = preQuota.reason;
          throw new ContractError(409, 'l205_quota_exceeded', preQuota.reason);
        }
      }

      const liveRpc = this.createExecutionRpc(liveWallet, signal);
      // S4：跳过多余的 eth_blockNumber RTT（planFlashLoopOperatorTx 批读最新块并强制校验 deadlineBlock 上下界）
      const knownLatest = Math.max(blockNumber, this.lastBlockNumber ?? 0, oc?.blockNumber ?? 0);
      const freshLatest = knownLatest > 0 ? knownLatest : await this.readFreshLatestBlockNumber(liveRpc, blockNumber);
      const initialTargetBlock = freshLatest + 1;
      const deadlineBlock = BigInt(initialTargetBlock + cfg.blockDeadlineOffset - 1);
      const openGrossEdgeUsd = evGrossEdgeUsd
        ?? ((Number(totalLoanRaw) / (10 ** loanDec)) * loanTokenPriceUsd * Math.max(0, (ctx.discountPct ?? 0) / 100));
      const openPlanOptions = {
        maxGasGwei: cfg.maxGasGwei,
        priorityFeeGwei: cfg.priorityFeeGwei,
        maxDeadlineOffset: Math.max(cfg.blockDeadlineOffset + 2, 10),
        // P0-5：开启 dynamicPriorityFee 时透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas 与真实 gasLimit 结算（红线 #5 在估算前锁定 bribeWei）
        ...(cfg.dynamicPriorityFee === true
          ? {
            dynamicFee: {
              urgency: 'open_competitive' as const,
              dynamicEnabled: true,
              staticPriorityFeeWei: staticTipWei,
              ethPriceUsd,
              grossEdgeUsd: openGrossEdgeUsd,
              discountPct: ctx.discountPct ?? chosenPolicy.activeMinDiscountPct,
              useCoinbaseBribe: maxBribeWeiCap > 0n,
            },
          }
          : {}),
        ...(maxBribeWeiCap > 0n ? { maxBribeWeiCap } : {}),
      };
      const buildOpenPlan = (minColOutForPlan: bigint) => planFlashLoopOperatorTx(
        liveRpc,
        flashLoopVaultAddress(liveWallet),
        flashLoopOperatorAddress(liveWallet),
        flashLoopExpectedCodeHash(liveWallet),
        {
          kind: 'execute_flash_loop',
          params: {
            equityLoan: finalEquityRaw,
            flashAmountLoan: finalFlashRaw,
            minColOut: minColOutForPlan,
            router: selectedRouterAddress,
            routerData: selected.routerData,
            deadlineBlock,
          },
        },
        openPlanOptions,
      );

      let plan;
      let usedFallbackSimMinColOut = false;
      try {
        plan = await buildOpenPlan(effectiveMinColOut);
      } catch (error) {
        // P1-13：MEV-Share Backrun 在 pending 目标交易尚未上链时，抬高后的 effectiveMinColOut (> selected.expectedOutRaw)
        // 在当前块估算可能回滚；绝不递增 simConsecutiveReverts 也不触发 halt，降级按 selected.minOutRaw 完成可行性/Gas 估算，
        // 随后签名交易仍严格写入抬高后的 effectiveMinColOut 保护链上 canRevert=false 底线！
        if (
          mevShareHint
          && error instanceof ContractError
          && error.code === 'simulation_reverted'
          && effectiveMinColOut > selected.expectedOutRaw
        ) {
          try {
            plan = await buildOpenPlan(selected.minOutRaw);
            usedFallbackSimMinColOut = true;
          } catch (fallbackErr) {
            this.lastError = sanitizeFlashLoopError(fallbackErr);
            throw fallbackErr;
          }
        } else {
          if (error instanceof ContractError && error.code === 'deadline_block_too_far') {
            this.lastBlockNumber = null;
            this.lastBlockHead = null;
            this.lastConsumedBlockHeadHash = null;
            this.pendingBlockNumber = null;
            this.watcher?.resetHighWatermark(this.lastVerifiedHttpBlock?.blockNumber ?? null, this.now());
            this.onAlert?.('apyx-fault', `【Apyx 循环贷截止块异常】开仓规划已拦截并清理异常块高缓存：${error.message}`);
          } else if (error instanceof ContractError && error.code === 'simulation_reverted' && !mevShareHint) {
            this.simConsecutiveReverts++;
            if (this.simConsecutiveReverts >= cfg.maxConsecutiveReverts) {
              this.scheduleHalt(`连续链上预模拟回滚达到 ${this.simConsecutiveReverts} 次：${error.message}`, 'ops');
            }
          }
          this.lastError = sanitizeFlashLoopError(error);
          throw error;
        }
      }

      if (usedFallbackSimMinColOut && plan.action.kind === 'execute_flash_loop') {
        const finalExecParams = {
          ...plan.action.params,
          minColOut: effectiveMinColOut,
        };
        plan = {
          ...plan,
          action: {
            ...plan.action,
            params: finalExecParams,
          },
          tx: {
            ...plan.tx,
            data: encodeExecuteFlashLoopCall(finalExecParams),
          },
        };
      }

      if (plan.blockNumber >= Number(deadlineBlock)) {
        const msg = `开仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`;
        this.lastError = msg;
        throw new ContractError(409, 'block_advanced', msg);
      }

      // P0-1（L207 / L202 / L089）：跨多次网络 await 后、签名落盘广播前同步复核磁盘热钱包、会话控制态与参数修订
      if (this.closed || this.draining || signal.aborted) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘开仓签名');
      }
      if (!this.wallet || this.walletEpoch !== walletEpochAtStart || !this.ensureWalletOnDisk(this.wallet)) {
        throw new ContractError(409, 'wallet_revoked', '开仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
      }
      if (this.configState.revision !== configRevAtStart) {
        throw new ContractError(409, 'config_changed', '开仓规划期间风控参数已修订（L089），已取消本次签名');
      }
      if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
        throw new ContractError(409, 'session_changed', '开仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
      }

      const recheckBasis = !manual || marketMeta.requiresStrcHedge;
      const beforeSign = recheckBasis ? this.getMonitorSnapshot() : params.snap;
      const strc = marketMeta.requiresStrcHedge ? this.openingStrcAtSign(beforeSign) : undefined;
      const latestContext = this.deriveMarketContext(beforeSign, strc?.price, 'live', strc?.fromBinance);
      checkOpeningWindow(Number(deadlineBlock) - plan.blockNumber, latestContext);
      if (strc?.price === null) {
        throw new ContractError(409, 'strc_stale', '签名前缺少新鲜 STRC 价格，等待重新报价');
      }
      const entry = recheckBasis ? latestContext : ctx;
      const { vaultRate18, effectiveAnchorCr } = entry;
      if (vaultRate18 === null || effectiveAnchorCr === null || !entry.anchorOk) {
        throw new ContractError(409, 'post_quote_discount_rejected', '签名前缺少有效的净值锚或金库汇率，等待重新报价');
      }
      // 日盘缺少同轮基准时保守锚仍可回退至 cappedCr，数值相等不能证明实时折算仍有效。
      if (marketMeta.requiresStrcHedge && !Number.isFinite(entry.liveEstimatedCr)) {
        throw new ContractError(409, 'live_anchor_missing', '签名前缺少有效的 STRC 实时理论 CR，等待重新报价');
      }
      const basis = { vaultRate18, effectiveAnchorCr };
      if (!manual) {
        // 已模拟的 calldata 无法原地抬高 minOut。锚价变化后必须仍满足实际采用的档位（包括降档和 MEV 预瞄）。
        const navAt = (apyAmountRaw18: bigint) => computeApyFullNavMetrics({
          marketKey: marketMeta.marketKey, loanAmountRaw: totalLoanRaw, apyAmountRaw18, ...basis,
        });
        const expectedOut = mevShareHint && effectiveMinColOut > selected.expectedOutRaw ? effectiveMinColOut : selected.expectedOutRaw;
        if (!(compareApyDiscountPct(navAt(effectiveMinColOut), chosenPolicy.activeMinDiscountPct) >= 0)
          || !(compareApyDiscountPct(navAt(expectedOut), effectiveMaxDiscountPct) <= 0)) {
          this.lastError = '签名前复核折价已偏离所选档位或安全上限，等待重新报价';
          throw new ContractError(409, 'post_quote_discount_rejected', this.lastError);
        }
      }
      // 手动可豁免折价触发线和净收益，但 USDC 的保证金、档位和休市 LTV 仍须与原预检一致。
      if (recheckBasis && (entry.cappedCr !== ctx.cappedCr || effectiveAnchorCr !== ctx.effectiveAnchorCr || vaultRate18 !== ctx.vaultRate18
        || entry.offHours !== ctx.offHours || entry.activeLadderRungIndex !== ctx.activeLadderRungIndex
        || entry.realAnchorLtvCapBps !== ctx.realAnchorLtvCapBps || entry.oraclePrice24 !== ctx.oraclePrice24
        || (entry.offHours && entry.projectedLtvPct !== null && entry.projectedLtvPct >= chosenPolicy.offHoursOpenMaxSafeLtvPct))) {
        this.lastError = '签名前开仓预检基准已变化或已达休市开仓上限，等待重新报价并核对保证金';
        throw new ContractError(409, 'sizing_rejected', this.lastError);
      }
      if (!manual) {
        checkQuotedNetEv(totalLoanRaw, finalFlashRaw, selected.expectedOutRaw, effectiveMinColOut, beforeSign, latestContext, basis);
      }
      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      const nowMs = this.now();
      const txId = randomUUID();
      const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
      const bundleSpan = cfg.submitMode === 'bundle'
        ? Math.max(1, Math.min(2, Number(deadlineBlock) - targetBlock + 1))
        : 1;
      const txContext: OpenTxContext = {
        kind: 'open',
        equityUsdcRaw: finalEquityRaw.toString(),
        flashAmountUsdcRaw: finalFlashRaw.toString(),
        minApyOutRaw: effectiveMinColOut.toString(),
        routerMode: selected.routerMode,
        routerAddress: selectedRouterAddress,
        entryAnchorCr: effectiveAnchorCr,
        entryVaultRate: entry.vaultRate ?? 1,
        entryVaultRate18: vaultRate18.toString(),
        hedgeRatio: enableHedge ? cfg.hedgeRatio : 0,
        enableBinanceHedge: enableHedge,
        binanceAccountKey: boundBinanceAccountKey,
        marketKey: marketMeta.marketKey,
        marketId: marketMeta.marketIdLower,
        loanDecimals: loanDec,
        preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
        preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
        preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
        preLoanBalanceRaw: (ps?.loanBalance ?? 0n).toString(),
      };
      const txRec: FlashLoopTxRecord = {
        id: txId,
        kind: 'open',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        finalityState: 'pending',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlock,
        blockNumber: null,
        blockHash: null,
        submitMode: mevShareHint ? 'bundle' : cfg.submitMode,
        routerMode: selected.routerMode,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: scaleBigInt(finalEquityRaw, loanDec, 2),
        debtDeltaUsdc: scaleBigInt(finalFlashRaw, loanDec, 2),
        apyDelta: scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6),
        walletAddress: flashLoopVaultAddress(liveWallet),
        operatorAddress: flashLoopOperatorAddress(liveWallet),
        deadlineBlock: Number(deadlineBlock),
        contextJson: JSON.stringify(txContext),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      // L095 / L212：先同步核对并预留平台级 L205 配额，再落库 inflight，落库失败绝不发往 Builder/RPC
      let releaseL205Quota: (() => void) | undefined;
      if (this.l205Coordinator && Number.isFinite(openQuotaNotionalUsd) && openQuotaNotionalUsd > 0) {
        const quota = this.l205Coordinator.reserveOpenQuota({
          accountKey: enableHedge ? boundBinanceAccountKey : null,
          notionalUsd: openQuotaNotionalUsd,
          reason: 'apyx flash-loop open',
        });
        if (!quota.ok) {
          this.lastError = quota.reason;
          throw new ContractError(409, 'l205_quota_exceeded', quota.reason);
        }
        releaseL205Quota = quota.release;
      }
      try {
        this.store.tx(() => {
          this.store.insertTx(txRec);
        });
        markDispatched?.();

        let submitRes: SubmitFlashLoopTxResult;
        if (mevShareHint) {
          const mevRes = await submitMevShareBackrunBundle({
            targetTxHash: mevShareHint.hash,
            backrunRawTx: signed.raw,
            backrunTxHash: signed.hash,
            targetBlockNumber: targetBlock,
            maxBlockNumber: Math.min(targetBlock + 5, Number(deadlineBlock)),
            identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
            fetchImpl: this.fetchImpl,
            signal,
            now: this.now,
          });
          submitRes = {
            ok: mevRes.ok,
            outcome: mevRes.ok ? 'accepted' : (mevRes.notSent || mevRes.disposition === 'rejected' ? 'rejected' : 'unknown'),
            submitMode: 'bundle',
            txHash: signed.hash,
            nonce: signed.nonce,
            targetBlockNumber: targetBlock,
            acceptedCount: mevRes.ok ? 1 : 0,
            attemptedCount: mevRes.notSent ? 0 : 1,
            notSent: mevRes.notSent,
            hasUnknownOutcome: mevRes.disposition === 'unknown',
            allDeterministicRejected: mevRes.notSent || mevRes.disposition === 'rejected',
            results: [{
              endpointLabel: `mev-share:${mevRes.endpointLabel}`,
              method: 'mev_sendBundle',
              targetBlockNumber: targetBlock,
              accepted: mevRes.ok,
              disposition: mevRes.disposition,
              httpStatus: mevRes.httpStatus,
              bundleHash: mevRes.bundleHash,
              txHash: signed.hash,
              latencyMs: mevRes.latencyMs,
              error: mevRes.error,
            }],
            error: mevRes.error,
          };
        } else {
          submitRes = await submitFlashLoopTransaction({
            rawTx: signed.raw,
            txHash: signed.hash,
            nonce: signed.nonce,
            targetBlockNumber: targetBlock,
            submitMode: cfg.submitMode,
            builderEndpoints: cfg.builderEndpoints,
            identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
            fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
            blockSpan: bundleSpan,
            fetchImpl: this.fetchImpl,
            signal,
            now: this.now,
          });
        }

        const outcome = this.recordSubmitOutcome({
          txRec,
          submitRes,
          rejectedErrorFallback: '所有提交通道均确定性拒绝（未滑落公开内存池）',
          unknownErrorFallback: '部分提交通道超时或返回不确定状态，已保留在途状态等待链上权威对账',
          revertDeloopTargets: false,
        });
        if (outcome.rejected) {
          this.lastError = outcome.finalTx.error;
          this.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递被全部通道拒绝（严守不滑落公开池）：${outcome.finalTx.error}`);
          throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '私有通道全部拒绝');
        }
        if (outcome.alreadySettled) {
          this.lastExecAt = this.now();
          this.lastError = null;
          this.log(`开仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
          return { tx: outcome.finalTx, position: outcome.finalTx.positionId ? this.store.getPosition(outcome.finalTx.positionId) : null };
        }
        if (!submitRes.ok) {
          this.lastExecAt = this.now();
          this.lastError = outcome.finalTx.error;
          this.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 等链上权威对账）：${outcome.finalTx.error}`);
          this.onAlert?.('apyx-fault', `【Apyx 循环贷开仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途并等待链上回执/Nonce 结清：${outcome.finalTx.error}`);
          return { tx: outcome.finalTx, position: null };
        }

        this.lastExecAt = this.now();
        this.lastError = null;
        this.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷${mevShareHint ? 'MEV-Share Backrun ' : ''}开仓已投递】目标块 #${targetBlock}，路由 ${selected.routerMode}，自有 ${txRec.equityUsdc} / 借入 ${txRec.debtDeltaUsdc} ${marketMeta.loanSymbol}，已受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
        );
        return { tx: outcome.finalTx, position: null };
      } finally {
        try { releaseL205Quota?.(); } catch { /* best effort */ }
      }
    });
  }

  private async executeDeLoopInternal(params: {
    blockNumber: number;
    positionId: string | null;
    closeAll: boolean;
    repaySharesOverride?: bigint;
    withdrawApyOverride?: bigint;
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
  }): Promise<FlashLoopTxRecord | null> {
    return this.enqueueTxWork(async () => {
      try {
        const cfg = this.configState.config;
        const configRevAtStart = params.expectedConfigRevision ?? this.configState.revision;
        const deLoopWalletEpoch = this.walletEpoch;
        const isUrgent = params.urgent !== false;
        const isEmergency = params.emergencyFee === true;
        const isManual = params.manual === true;
        const allowUrgentGas = isEmergency || isManual;

        if (params.keeperMode) {
          const guard = this.checkKeeperSigningAllowed(deLoopWalletEpoch);
          if (!guard.ok) {
            throw new ContractError(409, guard.code, guard.reason);
          }
        } else if (params.manual === false) {
          if (this.configState.revision !== configRevAtStart) {
            throw new ContractError(409, 'config_changed', '自动平仓启动前风控参数已修订（L089），已取消本次平仓');
          }
          if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running') {
            throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次自动平仓');
          }
        }
        const pos = params.positionId ? this.store.getPosition(params.positionId) : null;
        if (params.positionId && !pos) throw new ContractError(404, 'not_found', '指定持仓记录不存在');
        if (pos && pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        const oc = this.onchainStatus;
        const ps = oc?.positionState ?? null;
        if (params.manual && !pos && this.wallet && !ps && params.allowedMode === 'observe') {
          throw new ContractError(409, 'onchain_state_unknown', '尚未读到金库链上仓位，无法确认无链上抵押，拒绝以观察模式执行平仓');
        }
        const hasLivePosOrOnchain = this.store.listActivePositions('live').length > 0
          || Boolean(this.wallet && ps && ps.collateral > 0n);
        const effectiveMode: FlashLoopMode = pos
          ? pos.mode
          : (params.manual
            ? (this.mode === 'live' || hasLivePosOrOnchain ? 'live' : 'observe')
            : (params.keeperMode ? 'live' : this.mode));
        // P0 跨端硬锁：严禁 confirmWallet='observe' 在任何竞态下升级执行实盘平仓，亦严禁实盘请求降级平观察仓
        if (effectiveMode === 'live' && params.allowedMode === 'observe') {
          throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
        }
        if (effectiveMode === 'observe' && params.allowedMode === 'live') {
          throw new ContractError(409, 'wallet_mismatch', '已按实盘模式请求平仓，但目标持仓属于观察模式');
        }
        const marketMeta = this.activeMarketMeta(effectiveMode);
        const loanDec = marketMeta.loanDecimals;
        const marketOc = oc && this.wallet && lower(flashLoopMarketId(this.wallet)) === marketMeta.marketIdLower ? oc : null;
        const vs = marketOc?.vaultState ?? null;
        const livePs = effectiveMode === 'live' ? (marketOc?.positionState ?? null) : null;
        if (this.reduceRiskBlockingTxs(effectiveMode, this.vaultAddress(), this.operatorAddress()).length > 0) {
          throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
        }

        const activeInMode = this.store.listActivePositions(effectiveMode).filter(p => (
          effectiveMode === 'live'
            ? this.positionBelongsToMarket(p, this.vaultAddress() ?? '', marketMeta.marketIdLower)
            : this.resolvePositionMarketIdLower(p) === marketMeta.marketIdLower
        ));
        if (pos && !activeInMode.some(p => p.id === pos.id)) {
          throw new ContractError(
            409,
            'wallet_mismatch',
            effectiveMode === 'live'
              ? '指定持仓不属于当前金库与 Morpho 市场'
              : `指定观察持仓不属于当前配置市场（${marketMeta.marketKey}）`,
          );
        }
        const activeWithCollateral = activeInMode.filter(p => BigInt(p.collateralApyRaw) > BigInt(p.closedCollateralApyRaw));
        const multiTargets = activeWithCollateral.length > 0 ? activeWithCollateral : activeInMode;
        const effectiveCloseAll = params.closeAll || (!pos && params.repaySharesOverride === undefined && params.withdrawApyOverride === undefined);
        const targetPositions: FlashLoopPositionRecord[] = effectiveCloseAll
          ? activeInMode
          : (pos ? [pos] : multiTargets);

        let repayShares: bigint;
        let withdrawApy: bigint;
        if (params.repaySharesOverride !== undefined && params.withdrawApyOverride !== undefined) {
          repayShares = params.repaySharesOverride;
          withdrawApy = params.withdrawApyOverride;
        } else if (effectiveCloseAll && livePs && livePs.collateral > 0n) {
          repayShares = livePs.borrowShares;
          withdrawApy = livePs.collateral;
        } else if (effectiveCloseAll && targetPositions.length > 0) {
          let sumCol = 0n;
          let sumShares = 0n;
          for (const tp of targetPositions) {
            const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
            if (rem > 0n) sumCol += rem;
            sumShares += BigInt(tp.borrowSharesRaw);
          }
          withdrawApy = sumCol;
          repayShares = sumShares;
        } else if (pos) {
          const remCol = BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw);
          const posShares = BigInt(pos.borrowSharesRaw);
          withdrawApy = livePs ? (remCol > livePs.collateral ? livePs.collateral : remCol) : remCol;
          repayShares = livePs ? (posShares > livePs.borrowShares ? livePs.borrowShares : posShares) : posShares;
          // 仅剩最后一笔活跃仓时按全额 borrowShares 结清，避免 1-2 wei 利息尘埃残留
          if (livePs && activeInMode.length <= 1) {
            repayShares = livePs.borrowShares;
            withdrawApy = livePs.collateral;
          }
        } else if (livePs && livePs.collateral > 0n) {
          repayShares = livePs.borrowShares;
          withdrawApy = livePs.collateral;
        } else {
          throw new ContractError(409, 'no_position', '当前无可平仓的循环贷抵押仓位');
        }

        if (withdrawApy <= 0n) {
          throw new ContractError(409, 'zero_collateral', '可撤回的 apyUSD 抵押品数量为零');
        }

        const vaultAddr = this.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
        const opAddr = this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
        const rpc = this.createExecutionRpc(this.wallet, params.signal);
        const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (this.lastBlockHead?.baseFeePerGasWei ?? 0n);
        const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
        const maxGasWeiCap = BigInt(Math.round((allowUrgentGas ? Math.max(cfg.maxGasGwei, DEFAULT_EMERGENCY_MAX_GAS_GWEI) : cfg.maxGasGwei) * 1e9));
        const ethPriceUsd = this.resolveEthPriceUsd();
        const feePlan = computeDynamicFeePlan({
          urgency: isEmergency ? 'emergency' : (isUrgent ? 'open_competitive' : 'close_calm'),
          dynamicEnabled: cfg.dynamicPriorityFee === true || isEmergency,
          staticPriorityFeeWei: staticTipWei,
          baseFeePerGasWei: baseFeeWei,
          estimatedGas: 600_000n,
          ethPriceUsd,
          maxGasWeiCap,
        });
        const clampedCloseTipWei = clampPriorityFeeForCap(feePlan.priorityFeeWei, baseFeeWei, maxGasWeiCap);
        const effectiveSlippageBps = params.maxSlippageBpsOverride ?? cfg.maxSlippageBps;
        const snapForPools = this.getMonitorSnapshot();
        const vr18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
          ? BigInt(oc.vaultRate18)
          : (snapForPools.protocol.apyVaultRate ? BigInt(Math.round(snapForPools.protocol.apyVaultRate * 1e8)) * 10n ** 10n : 0n);
        const localPools = marketOc?.inlineLocalPools ?? (vr18 > 0n ? buildLocalCurvePoolBundle(snapForPools, vr18, marketMeta.marketKey) : null);

        const route = await quoteBestFlashLoopRoute({
          direction: 'close',
          marketKey: marketMeta.marketKey,
          amountInRaw: withdrawApy,
          vaultAddress: vaultAddr,
          operatorAddress: opAddr,
          maxSlippageBps: effectiveSlippageBps,
          routerPreference: params.routerPreference,
          allowParaswap: effectiveMode === 'live' ? marketOc?.paraswapAllowed === true : (marketOc?.paraswapAllowed ?? true),
          allowPendle: effectiveMode === 'live' ? marketOc?.pendleAllowed === true : (marketOc?.pendleAllowed ?? true),
          allowCurveNg: effectiveMode === 'live' ? marketOc?.curveNgAllowed === true : (marketOc?.curveNgAllowed ?? false),
          allowAdapter: effectiveMode === 'live' ? marketOc?.adapterAllowed === true : (marketOc?.adapterAllowed ?? false),
          adapterAddress: this.wallet?.adapterAddress ?? null,
          localPools: localPools ?? undefined,
          directQuote: this.directQuote,
          rpcClient: rpc,
          baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
          priorityFeeWei: clampedCloseTipWei,
          ethPriceUsd,
          loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (snapForPools.curves.apxUsdc.spotMidPrice ?? 1),
          fetchImpl: this.fetchImpl,
          paraswapBaseUrl: this.paraswapBaseUrl,
          pendleBaseUrl: this.pendleBaseUrl,
          signal: params.signal,
          now: this.now,
        });

        if (this.walletEpoch === deLoopWalletEpoch) {
          this.latestQuote = {
            ok: route.ok,
            direction: 'close',
            inputAmountRaw: withdrawApy.toString(),
            selected: route.selected ? serializeCandidate(route.selected) : null,
            candidates: route.candidates.map(serializeCandidate),
            sizing: null,
            reason: route.reason,
            quotedAt: this.now(),
          };
        }

        if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
          throw new ContractError(502, 'route_unavailable', `平仓白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`);
        }
        const selected = route.selected;
        const selectedRouterAddress = selected.routerAddress!;

        // P0 #1 / P0 #2：按真实路由产出重算还债份额，并强验 MorphoLoopVault strictlyReducedDebtAndLtv 与可选平后投影 LTV 上限，
        // 绝不发出推高 LTV 或触发 TotalLtvExceeded() 回滚的减杠杆交易！
        if (
          params.repayFromSwapProceeds
          && !effectiveCloseAll
          && livePs
          && livePs.collateral > 0n
          && livePs.debt > 0n
          && livePs.borrowShares > 0n
        ) {
          // P2-C1：用含未结应计利息的保守债务做还债份额与 LTV 校核，防止低频池长时间无交互低估债务
          const snapMktForDeLoop = snapForPools.morpho.markets.find(m => lower(m.marketId) === marketMeta.marketIdLower) ?? null;
          const deLoopLastUpdateSec: bigint | number | null = oc?.inlineMorphoMarket?.lastUpdate !== undefined && oc.inlineMorphoMarket.lastUpdate > 0n
            ? oc.inlineMorphoMarket.lastUpdate
            : (snapMktForDeLoop?.lastUpdate ? Math.floor(snapMktForDeLoop.lastUpdate / 1000) : null);
          const deLoopNowSec = Math.max(Math.floor(this.now() / 1000), oc?.blockTimestamp ? Math.floor(oc.blockTimestamp / 1000) : 0);
          const deLoopRateStr = oc?.inlineBorrowRatePerSecondWad ?? snapMktForDeLoop?.borrowRatePerSecondRaw ?? null;
          const deLoopRateWad = deLoopRateStr && /^\d+$/.test(deLoopRateStr) ? BigInt(deLoopRateStr) : null;
          const deLoopApyPct = oc?.inlineBorrowApyPct ?? (snapMktForDeLoop?.borrowApy !== null && snapMktForDeLoop?.borrowApy !== undefined ? snapMktForDeLoop.borrowApy * 100 : null);
          const effectiveDeLoopDebt = estimateAccruedMorphoDebt({
            debtRaw: livePs.debt,
            lastUpdateSec: deLoopLastUpdateSec,
            nowSec: deLoopNowSec,
            borrowRatePerSecondWad: deLoopRateWad,
            borrowApyPct: deLoopApyPct,
          });
          const topUpBudgetRaw = vs && livePs.loanBalance > 0n && vs.maxEquityTopUpPerTx > 0n
            ? (livePs.loanBalance < vs.maxEquityTopUpPerTx ? livePs.loanBalance : vs.maxEquityTopUpPerTx)
            : 0n;
          const safeFromMin = computeSafeRepaySharesFromMinOut({
            minLoanOutRaw: selected.minOutRaw,
            topUpBudgetRaw,
            debtRaw: effectiveDeLoopDebt,
            borrowSharesRaw: livePs.borrowShares,
          });
          const checkMin = verifyDeLoopPostLtvInvariant({
            beforeCollateralRaw: livePs.collateral,
            beforeDebtRaw: effectiveDeLoopDebt,
            beforeBorrowSharesRaw: livePs.borrowShares,
            withdrawCollateralRaw: withdrawApy,
            repaySharesRaw: safeFromMin.repaySharesRaw,
            ...params.postLtvGuard,
          });
          if (checkMin.ok) {
            repayShares = safeFromMin.repaySharesRaw;
          } else if (isEmergency) {
            // P0：紧急二分缩量场景（滑点容忍 200–1000 bps）：
            // 严禁直接取 0.995 * (expectedOutRaw + topUpBudgetRaw) 预先吃满补足预算导致 >50 bps 真实滑点即触发 EquityLimitExceeded()；
            // 先以 expectedOutRaw + topUpBudgetRaw 验证可行性门槛（仍拦截极端崩盘 Scenario A3），通过后按严格降 LTV 下界（份额 + 向上取整资产双不等式）
            // 叠加适度降杠杆余量（+75 bps，优先不预占 topUpBudgetRaw），把剩余 swap 空间与未动用 topUpBudgetRaw 全部留作链上真实滑点缓冲！
            const strictPlan = computeEmergencyStrictRepayShares({
              beforeCollateralRaw: livePs.collateral,
              beforeDebtRaw: effectiveDeLoopDebt,
              beforeBorrowSharesRaw: livePs.borrowShares,
              withdrawCollateralRaw: withdrawApy,
              expectedLoanOutRaw: selected.expectedOutRaw,
              topUpBudgetRaw,
              postLtvGuard: params.postLtvGuard,
            });
            if (!strictPlan.ok) {
              throw new ContractError(
                409,
                'deloop_ltv_not_reduced',
                strictPlan.reason ?? '紧急缩量路由报价不足以严格降低 LTV，已拒绝提交',
              );
            }
            repayShares = strictPlan.repaySharesRaw;
          } else {
            throw new ContractError(
              409,
              'deloop_ltv_not_reduced',
              checkMin.reason ?? '减杠杆路由报价不足以严格降低 LTV 至目标安全线以下，已拒绝提交',
            );
          }
        }

        if (effectiveMode === 'observe') {
          const nowMs = this.now();
          const txId = randomUUID();
          const simTxHash = `0x${createHash('sha256').update(`obs-deloop-${txId}-${nowMs}`).digest('hex')}`;
          const apyOutNum = scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6);
          const totalTargetDebt = targetPositions.reduce((sum, tp) => sum + tp.debtUsdc, 0);
          const txRec: FlashLoopTxRecord = {
            id: txId,
            kind: 'deloop',
            mode: 'observe',
            positionId: effectiveCloseAll ? null : (pos?.id ?? null),
            status: 'confirmed',
            finalityState: 'finalized',
            finalizedBlockHash: null,
            replacementTxHash: null,
            txHash: simTxHash,
            nonce: 0,
            targetBlock: params.blockNumber + 1,
            blockNumber: params.blockNumber + 1,
            blockHash: null,
            submitMode: cfg.submitMode,
            routerMode: selected.routerMode,
            builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
            gasUsed: selected.estimatedGas?.toString() ?? '700000',
            effectiveGasPriceWei: null,
            feeEth: null,
            equityUsdc: null,
            debtDeltaUsdc: targetPositions.length > 0 ? -Math.round(totalTargetDebt * 100) / 100 : null,
            apyDelta: -apyOutNum,
            walletAddress: this.vaultAddress(),
            operatorAddress: this.operatorAddress(),
            deadlineBlock: params.blockNumber + cfg.blockDeadlineOffset,
            contextJson: null,
            error: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          this.store.insertTx(txRec);
          const remCols = targetPositions.map(tp => {
            const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
            return rem > 0n ? rem : 0n;
          });
          const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
          let usedSwap = 0n;
          for (let i = 0; i < targetPositions.length; i++) {
            const tp = targetPositions[i]!;
            const allocSwap = i === targetPositions.length - 1
              ? selected.expectedOutRaw - usedSwap
              : (totalRemCol > 0n ? (selected.expectedOutRaw * remCols[i]!) / totalRemCol : selected.expectedOutRaw / BigInt(targetPositions.length));
            usedSwap += allocSwap;
            const netShort = sub(tp.hedgeQty, tp.unwoundHedgeQty);
            if (cmp(netShort, '0') > 0) {
              await this.hedger.unwindTo(tp.id, tp.hedgeQty, cfg, params.signal, this.getMonitorSnapshot().strc.markPrice, isUrgent);
            }
            const latest = this.store.getPosition(tp.id)!;
            const usdcOutNum = scaleBigInt(allocSwap, loanDec, 2);
            const onchainPnl = usdcOutNum - latest.debtUsdc - latest.equityUsdc;
            const hedgePnl = this.computeHedgePnlUsdc(latest);
            this.store.updatePosition({
              ...latest,
              status: 'closed',
              closedCollateralApyRaw: latest.collateralApyRaw,
              repaidDebtUsdcRaw: latest.debtUsdcRaw,
              closeTxHash: simTxHash,
              realizedPnlUsdc: Math.round((onchainPnl + hedgePnl - latest.hedgeFeeUsdc) * 100) / 100,
              closedAt: this.now(),
              updatedAt: this.now(),
            });
          }
          return txRec;
        }

        // 实盘单块 executeDeLoop（Morpho onMorphoRepay 零闪电贷，100% 利用率也可平仓）
        if (!this.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
        const liveWallet = this.ensureWalletOnDisk(this.wallet);
        if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
        if (vs && !vs.allowOperatorDeLoop) {
          throw new ContractError(409, 'operator_deloop_disabled', '金库链上已关闭 allowOperatorDeLoop，请改用冷钱包 ownerDeLoop');
        }
        if (vs?.paused) {
          throw new ContractError(409, 'vault_paused', '金库链上处于暂停状态，Operator 无法平仓，请改用冷钱包 ownerDeLoop');
        }

        const liveRpc = this.createExecutionRpc(liveWallet, params.signal);
        const knownLatest = Math.max(params.blockNumber, this.lastBlockNumber ?? 0, oc?.blockNumber ?? 0);
        const freshLatest = knownLatest > 0 ? knownLatest : await this.readFreshLatestBlockNumber(liveRpc, params.blockNumber);
        let initialTargetBlock = freshLatest + 1;
        const deadlineOffset = allowUrgentGas ? Math.max(cfg.blockDeadlineOffset, 4) : cfg.blockDeadlineOffset;
        let deadlineBlock = BigInt(initialTargetBlock + deadlineOffset - 1);
        const deLoopPlanOptions = {
          maxGasGwei: allowUrgentGas ? Math.max(cfg.maxGasGwei, DEFAULT_EMERGENCY_MAX_GAS_GWEI) : cfg.maxGasGwei,
          ...(allowUrgentGas ? { urgentGas: true } : {}),
          priorityFeeGwei: cfg.priorityFeeGwei,
          maxDeadlineOffset: Math.max(deadlineOffset + 2, 12),
          // P0-5：透传 options.dynamicFee 走 planFlashLoopOperatorTx 实时 eth_maxPriorityFeePerGas（紧急路径恒启用 emergency 动态费）
          ...(isEmergency
            ? {
              dynamicFee: {
                urgency: 'emergency' as const,
                dynamicEnabled: true,
                staticPriorityFeeWei: staticTipWei,
                ethPriceUsd,
              },
            }
            : (cfg.dynamicPriorityFee === true
              ? {
                dynamicFee: {
                  urgency: (isUrgent ? 'open_competitive' : 'close_calm') as 'open_competitive' | 'close_calm',
                  dynamicEnabled: true,
                  staticPriorityFeeWei: staticTipWei,
                  ethPriceUsd,
                },
              }
              : {})),
        };
        const buildDeLoopPlan = (dlBlock: bigint) => planFlashLoopOperatorTx(
          liveRpc,
          flashLoopVaultAddress(liveWallet),
          flashLoopOperatorAddress(liveWallet),
          flashLoopExpectedCodeHash(liveWallet),
          {
            kind: 'execute_de_loop',
            params: {
              repayShares,
              withdrawCollateral: withdrawApy,
              minLoanOut: selected.minOutRaw,
              router: selectedRouterAddress,
              routerData: selected.routerData,
              deadlineBlock: dlBlock,
            },
            emergency: isEmergency,
          },
          deLoopPlanOptions,
        );
        let plan;
        try {
          plan = await buildDeLoopPlan(deadlineBlock);
        } catch (err) {
          if (err instanceof ContractError && err.code === 'deadline_block_too_far') {
            this.onAlert?.('apyx-fault', `【Apyx 循环贷截止块异常】平仓规划已拦截：${err.message}`);
            this.lastBlockNumber = null;
            this.lastBlockHead = null;
            this.lastConsumedBlockHeadHash = null;
            this.pendingBlockNumber = null;
            this.watcher?.resetHighWatermark(this.lastVerifiedHttpBlock?.blockNumber ?? null, this.now());
            if (isEmergency || isUrgent || params.manual === true) {
              // L084 / L219：紧急降杠杆、休市降杠杆与人工平仓绝不能被污染的缓存块高阻塞；立即清空缓存按 HTTP 实时块重算并重试一次
              this.log(`平仓（${isEmergency ? '紧急降杠杆' : isUrgent ? '休市/急迫降杠杆' : '人工平仓'}）遭遇截止块过远，重置缓存块高并按 HTTP 最新块重试：${err.message}`);
              const healedLatest = await this.readFreshLatestBlockNumber(liveRpc, 0);
              if (healedLatest > 0) {
                if (this.lastVerifiedHttpBlock && this.lastVerifiedHttpBlock.blockNumber - healedLatest > MAX_RPC_HEAD_JUMP_BLOCKS) {
                  this.syncHealedWatermark(healedLatest, this.now());
                } else if (this.onchainStatus && this.onchainStatus.blockNumber - healedLatest > MAX_RPC_HEAD_JUMP_BLOCKS) {
                  this.syncHealedWatermark(healedLatest, this.now());
                }
                initialTargetBlock = healedLatest + 1;
                deadlineBlock = BigInt(initialTargetBlock + deadlineOffset - 1);
                plan = await buildDeLoopPlan(deadlineBlock);
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        if (plan.blockNumber >= Number(deadlineBlock)) {
          throw new ContractError(409, 'block_advanced', `平仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`);
        }

        // P0-1 / P0-3 / P1-B（L207 / L202 / L089 / 红线 #4）：平仓规划网络 await 完成后、签名前同步复核磁盘热钱包、运行态与安全校验
        if (this.closed || this.draining || params.signal.aborted) {
          throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘平仓签名');
        }
        if (!this.wallet || this.walletEpoch !== deLoopWalletEpoch || !this.ensureWalletOnDisk(this.wallet)) {
          throw new ContractError(409, 'wallet_revoked', '平仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
        }
        if (params.keeperMode) {
          const guard = this.checkKeeperSigningAllowed(deLoopWalletEpoch);
          if (!guard.ok) {
            throw new ContractError(409, guard.code, `Keeper 平仓规划期间安全态或运行态变更，已拦截签名（${guard.reason}）`);
          }
        } else if (params.manual === false) {
          if (this.configState.revision !== configRevAtStart) {
            throw new ContractError(409, 'config_changed', '自动平仓规划期间风控参数已修订（L089），已取消本次签名');
          }
          if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
            throw new ContractError(409, 'session_changed', '自动平仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
          }
        }

        const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
        const nowMs = this.now();
        const txId = randomUUID();
        const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
        const desiredSpan = params.blockSpanOverride ?? 2;
        const bundleSpan = cfg.submitMode === 'bundle'
          ? Math.max(1, Math.min(desiredSpan, Number(deadlineBlock) - targetBlock + 1))
          : 1;
        const targetIds = targetPositions.map(p => p.id);
        const txCtx: DeLoopTxContext = {
          kind: 'deloop',
          positionId: effectiveCloseAll ? null : (pos?.id ?? null),
          targetPositionIds: targetIds,
          closeAll: effectiveCloseAll,
          urgent: isUrgent,
          repaySharesRaw: repayShares.toString(),
          withdrawApyRaw: withdrawApy.toString(),
          minUsdcOutRaw: selected.minOutRaw.toString(),
          routerMode: selected.routerMode,
          routerAddress: selectedRouterAddress,
          enableBinanceHedge: this.hedgeActiveForCurrentConfig(effectiveMode),
          marketId: marketMeta.marketIdLower,
          loanDecimals: loanDec,
          ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: targetBlock + bundleSpan - 1 } : {}),
          preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
          preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
          preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
        };
        const txRec: FlashLoopTxRecord = {
          id: txId,
          kind: 'deloop',
          mode: 'live',
          positionId: effectiveCloseAll ? null : (pos?.id ?? null),
          status: 'inflight',
          finalityState: 'pending',
          finalizedBlockHash: null,
          replacementTxHash: null,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlock,
          blockNumber: null,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: selected.routerMode,
          builderSummaryJson: null,
          gasUsed: null,
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: null,
          debtDeltaUsdc: null,
          apyDelta: -scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6),
          walletAddress: flashLoopVaultAddress(liveWallet),
          operatorAddress: flashLoopOperatorAddress(liveWallet),
          deadlineBlock: Number(deadlineBlock),
          contextJson: JSON.stringify(txCtx),
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        // L095 / L212 + P0-2：发单前同步落盘并将全部目标仓位原子切入 unwinding
        this.store.tx(() => {
          const currentPositions = this.store.listActivePositions('live').filter(p => this.positionBelongsToMarket(p, vaultAddr, marketMeta.marketIdLower));
          const currentById = new Map(currentPositions.map(p => [p.id, p]));
          if (currentById.size !== activeInMode.length || activeInMode.some(p => !currentById.has(p.id))) {
            throw new ContractError(409, 'position_changed', '平仓报价期间金库持仓已变，请重新计算撤押和还债数量');
          }
          this.store.insertTx(txRec);
          for (const tp of targetPositions) {
            const current = currentById.get(tp.id)!;
            if (current.collateralApyRaw !== tp.collateralApyRaw || current.closedCollateralApyRaw !== tp.closedCollateralApyRaw
              || current.borrowSharesRaw !== tp.borrowSharesRaw) {
              throw new ContractError(409, 'position_changed', '平仓报价期间抵押或债务份额已变，请重新计算平仓数量');
            }
            if (current.status === 'hedged') {
              this.store.updatePosition({ ...current, status: 'unwinding', updatedAt: nowMs });
            }
          }
        });
        params.markDispatched?.();

        const submitRes = await submitFlashLoopTransaction({
          rawTx: signed.raw,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlockNumber: targetBlock,
          submitMode: cfg.submitMode,
          builderEndpoints: cfg.builderEndpoints,
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
          blockSpan: bundleSpan,
          fetchImpl: this.fetchImpl,
          signal: params.signal,
          now: this.now,
        });

        const outcome = this.recordSubmitOutcome({
          txRec,
          submitRes,
          rejectedErrorFallback: '所有提交通道均确定性拒绝平仓交易（未滑落公开内存池）',
          unknownErrorFallback: '平仓投递通道超时或结果不确定，已保留在途状态等待链上权威对账',
          revertDeloopTargets: true,
        });
        if (outcome.rejected) {
          this.lastError = outcome.finalTx.error;
          throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '平仓通道全部拒绝');
        }
        if (outcome.alreadySettled) {
          this.log(`平仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
          return outcome.finalTx;
        }
        if (!submitRes.ok) {
          this.lastError = outcome.finalTx.error;
          this.log(`平仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 与 unwinding）：${outcome.finalTx.error}`);
          this.onAlert?.('apyx-fault', `【Apyx 循环贷平仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途等待链上核对：${outcome.finalTx.error}`);
          return outcome.finalTx;
        }

        this.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷平仓已投递】${params.reason}，路由 ${selected.routerMode}，撤押 ${scaleBigInt(withdrawApy, 18, 4)} apyUSD，受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
        );
        return outcome.finalTx;
      } catch (error) {
        const errorCode = error instanceof ContractError ? error.code : 'unknown_error';
        params.onErrorCode?.(errorCode);
        this.lastError = sanitizeFlashLoopError(error);
        if (params.throwOnError) throw error;
        this.log(`自动平仓失败：${this.lastError}`);
        return null;
      }
    });
  }

  /** P0-4：使用金库闲置 loanToken 调用 MorphoLoopVault v2 operatorRepay（零滑点、零路由依赖直接降债）。 */
  private async executeOperatorRepayInternal(params: {
    blockNumber: number;
    repayAssets: bigint;
    repayShares: bigint;
    maxAssetsIn: bigint;
    reason: string;
    signal: AbortSignal;
    keeperMode: boolean;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
  }): Promise<FlashLoopTxRecord | null> {
    return this.enqueueTxWork(async () => {
      try {
        if (!this.wallet || this.closed || this.draining || params.signal.aborted) return null;
        const walletEpochAtStart = this.walletEpoch;
        if (params.keeperMode) {
          if (!this.checkKeeperSigningAllowed(walletEpochAtStart, { requireDeLoop: false }).ok) return null;
        } else if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
          return null;
        }
        const liveWallet = this.ensureWalletOnDisk(this.wallet);
        if (!liveWallet) return null;
        const vaultAddr = flashLoopVaultAddress(liveWallet);
        const opAddr = flashLoopOperatorAddress(liveWallet);
        if (this.reduceRiskBlockingTxs('live', vaultAddr, opAddr).length > 0) return null;

        const oc = this.onchainStatus;
        const vs = oc?.vaultState ?? null;
        const ps = oc?.positionState ?? null;
        if (!vs || !ps || vs.paused || ps.debt <= 0n || ps.loanBalance <= 0n) return null;

        const cfg = this.configState.config;
        const marketMeta = this.activeMarketMeta('live');
        const liveRpc = this.createExecutionRpc(liveWallet, params.signal);
        const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));

        const plan = await planFlashLoopOperatorTx(
          liveRpc,
          vaultAddr,
          opAddr,
          flashLoopExpectedCodeHash(liveWallet),
          {
            kind: 'operator_repay',
            params: {
              repayAssets: params.repayAssets,
              repayShares: params.repayShares,
              maxAssetsIn: params.maxAssetsIn,
            },
            emergency: true,
          },
          {
            maxGasGwei: cfg.maxGasGwei,
            urgentGas: true,
            priorityFeeGwei: cfg.priorityFeeGwei,
            // P0-5：紧急直还恒透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas
            dynamicFee: {
              urgency: 'emergency',
              dynamicEnabled: true,
              staticPriorityFeeWei: staticTipWei,
              ethPriceUsd: this.resolveEthPriceUsd(),
            },
          },
        );
        if (this.closed || this.draining || params.signal.aborted) return null;
        if (!this.wallet || this.walletEpoch !== walletEpochAtStart || !this.ensureWalletOnDisk(this.wallet)) return null;
        // P0-3 / L202 / 红线 #4：planFlashLoopOperatorTx await 完成后签名前同步复核运行态、熔断级别与链上安全态
        if (params.keeperMode) {
          if (!this.checkKeeperSigningAllowed(walletEpochAtStart, { requireDeLoop: false }).ok) return null;
        } else if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
          return null;
        }

        const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
        const nowMs = this.now();
        const targetBlock = plan.blockNumber + 1;
        const repayBundleSpan = cfg.submitMode === 'bundle' ? 5 : 1;
        const txCtx: OperatorRepayTxContext = {
          kind: 'operator_repay',
          repayAssetsRaw: params.repayAssets.toString(),
          repaySharesRaw: params.repayShares.toString(),
          maxAssetsInRaw: params.maxAssetsIn.toString(),
          marketId: marketMeta.marketIdLower,
          loanDecimals: marketMeta.loanDecimals,
          ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: targetBlock + repayBundleSpan - 1 } : {}),
          preDebtUsdcRaw: ps.debt.toString(),
          preBorrowSharesRaw: ps.borrowShares.toString(),
          maxFeePerGasWei: plan.maxFeePerGas,
          maxPriorityFeePerGasWei: plan.maxPriorityFeePerGas,
        };
        const txRec: FlashLoopTxRecord = {
          id: randomUUID(),
          kind: 'operator_repay',
          mode: 'live',
          positionId: null,
          status: 'inflight',
          finalityState: 'pending',
          finalizedBlockHash: null,
          replacementTxHash: null,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlock,
          blockNumber: null,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: null,
          builderSummaryJson: null,
          gasUsed: null,
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: null,
          debtDeltaUsdc: params.repayAssets > 0n ? -scaleBigInt(params.repayAssets, marketMeta.loanDecimals, 2) : null,
          apyDelta: null,
          walletAddress: vaultAddr,
          operatorAddress: opAddr,
          deadlineBlock: null,
          contextJson: JSON.stringify(txCtx),
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        this.store.tx(() => {
          this.store.insertTx(txRec);
        });

        const submitRes = await submitFlashLoopTransaction({
          rawTx: signed.raw,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlockNumber: targetBlock,
          submitMode: cfg.submitMode,
          builderEndpoints: cfg.builderEndpoints,
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
          blockSpan: repayBundleSpan,
          fetchImpl: this.fetchImpl,
          signal: params.signal,
          now: this.now,
        });
        const outcome = this.recordSubmitOutcome({
          txRec,
          submitRes,
          rejectedErrorFallback: 'operatorRepay 被全部通道确定性拒绝',
          unknownErrorFallback: 'operatorRepay 投递结果不确定，已保留在途等待链上核对',
          revertDeloopTargets: false,
        });
        if (outcome.rejected) return null;
        this.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷零滑点直还已投递】${params.reason}，交易 ${signed.hash.slice(0, 12)}，受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
        );
        return outcome.finalTx;
      } catch (error) {
        this.log(`零滑点 operatorRepay 未执行，将回落二分缩量平仓：${sanitizeFlashLoopError(error)}`);
        return null;
      }
    });
  }

  // ---- Canonical Receipt Reconciliation (L054 / L089 / L095 / L212 / L213) ----

  /**
   * P0-1 (L089)：发单后事务重读 fl_txs，绝不拿发单前旧快照覆写已被并发对账结清的交易状态或回执字段；
   * 仅当库内仍为 inflight/prepared 且全部通道确定性拒收（或零发送）时才回退 rejected 并回滚 unwinding 目标仓。
   */
  private recordSubmitOutcome(params: {
    txRec: FlashLoopTxRecord;
    submitRes: SubmitFlashLoopTxResult;
    rejectedErrorFallback: string;
    unknownErrorFallback: string;
    revertDeloopTargets: boolean;
  }): { finalTx: FlashLoopTxRecord; rejected: boolean; alreadySettled: boolean } {
    const { txRec, submitRes, rejectedErrorFallback, unknownErrorFallback, revertDeloopTargets } = params;
    const summaryJson = JSON.stringify(submitRes.results);
    const nowMs = this.now();
    return this.store.tx(() => {
      const fresh = this.store.getTx(txRec.id);
      if (!fresh) {
        return { finalTx: txRec, rejected: false, alreadySettled: true };
      }
      if (fresh.status !== 'inflight' && fresh.status !== 'prepared') {
        const merged: FlashLoopTxRecord = {
          ...fresh,
          builderSummaryJson: summaryJson,
          updatedAt: nowMs,
        };
        this.store.updateTx(merged);
        return { finalTx: merged, rejected: false, alreadySettled: true };
      }
      if (submitRes.ok) {
        const sent: FlashLoopTxRecord = {
          ...fresh,
          builderSummaryJson: summaryJson,
          updatedAt: nowMs,
        };
        this.store.updateTx(sent);
        return { finalTx: sent, rejected: false, alreadySettled: false };
      }
      // P1 #1（wallet-infra 契约）：任一端点出现超时/断连/unknown 等不确定结果时，严禁按 rejected 丢弃交易，
      // 必须保留 inflight 并持续通过链上回执与 Nonce 对账收敛（仅当未发送或全部已尝试通道均确定性拒收且零不确定时才可标 rejected）
      const canSafelyReject = submitRes.notSent || (
        submitRes.outcome === 'rejected'
        && submitRes.allDeterministicRejected
        && !submitRes.hasUnknownOutcome
      );
      if (canSafelyReject) {
        const failed: FlashLoopTxRecord = {
          ...fresh,
          status: 'rejected',
          builderSummaryJson: summaryJson,
          error: submitRes.error ?? rejectedErrorFallback,
          updatedAt: nowMs,
        };
        this.store.updateTx(failed);
        if (revertDeloopTargets) {
          this.revertUnwindingTargets(failed, nowMs);
        }
        return { finalTx: failed, rejected: true, alreadySettled: false };
      }
      const uncertain: FlashLoopTxRecord = {
        ...fresh,
        status: 'inflight',
        builderSummaryJson: summaryJson,
        error: submitRes.error ?? unknownErrorFallback,
        updatedAt: nowMs,
      };
      this.store.updateTx(uncertain);
      return { finalTx: uncertain, rejected: false, alreadySettled: false };
    });
  }

  private deloopTxTargetsPosition(tx: FlashLoopTxRecord, positionId: string): boolean {
    if (tx.kind !== 'deloop') return false;
    if (tx.positionId === positionId || tx.positionId === null) return true;
    if (tx.contextJson) {
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
        if (ctx.closeAll || ctx.targetPositionIds?.includes(positionId)) return true;
      } catch {
        // ignore malformed legacy contextJson
      }
    }
    return false;
  }

  private revertUnwindingTargets(tx: FlashLoopTxRecord, nowMs: number): void {
    if (tx.kind !== 'deloop') return;
    const ids = new Set<string>();
    if (tx.positionId) ids.add(tx.positionId);
    if (tx.contextJson) {
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
        if (Array.isArray(ctx.targetPositionIds)) {
          for (const pid of ctx.targetPositionIds) {
            if (typeof pid === 'string' && pid) ids.add(pid);
          }
        }
        if (ctx.closeAll && ids.size === 0) {
          for (const p of this.store.listActivePositions('live')) {
            if (p.status === 'unwinding') ids.add(p.id);
          }
        }
      } catch {
        // ignore
      }
    }
    // 截止块过期后可能已有同 nonce 的新减险交易接手同一仓位：仍在途或已在链尖确认的其他 deloop 指向的仓位保持 unwinding。
    const otherDeloops = [...this.store.listPendingExecTxs(), ...this.store.listTipConfirmedTxs()]
      .filter(other => other.id !== tx.id && other.kind === 'deloop');
    for (const pid of ids) {
      const pos = this.store.getPosition(pid);
      if (pos && pos.status === 'unwinding' && !otherDeloops.some(other => this.deloopTxTargetsPosition(other, pid))) {
        this.store.updatePosition({ ...pos, status: 'hedged', updatedAt: nowMs });
      }
    }
  }

  /**
   * 减险路径的在途阻塞集合：链上截止块已过的非开仓交易（合约 DeadlineExpired 必然回滚）不再阻塞新的减险交易。
   * 新交易按链上 latest nonce 签名，旧交易未上链时两者同 nonce 互斥，只会有一笔上链；旧记录由既有对账收敛为 dropped/replaced。
   * 高度只认已核实的 HTTP 区块，并多留 EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS 块余量。开仓路径不使用本集合。
   */
  private reduceRiskBlockingTxs(mode: FlashLoopMode, vaultAddress: string | null, operatorAddress: string | null): FlashLoopTxRecord[] {
    const pending = this.store.listPendingExecTxs(mode, vaultAddress, operatorAddress);
    // 只认同一份已核实的链上快照：快照块已越过截止块，且快照里的 operator nonce 仍停在该交易的 nonce 上，
    // 说明它在截止块内没有上链，之后上链也必然回滚并占用同一 nonce；新交易取 latest nonce 时与它互斥。
    const oc = this.onchainStatus;
    if (!oc || oc.error || !oc.codeVerified || oc.blockNumber <= 0) return pending;
    if (this.lastVerifiedHttpBlock && oc.blockNumber > this.lastVerifiedHttpBlock.blockNumber) return pending;
    return pending.filter(tx => !(
      tx.kind !== 'open'
      && tx.deadlineBlock !== null
      && oc.blockNumber > tx.deadlineBlock + EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS
      && tx.operatorAddress !== null
      && lower(tx.operatorAddress) === lower(oc.operatorAddress)
      && oc.operatorNonce === tx.nonce
      && !this.txHasSeenReceipt(tx)
    ));
  }

  /** 已见过回执、正在补全日志证据的在途交易，不论截止块都不得放行。 */
  private txHasSeenReceipt(tx: FlashLoopTxRecord): boolean {
    if (tx.error === pendingLoopEvidence) return true;
    if (!tx.contextJson) return false;
    try {
      return Boolean((JSON.parse(tx.contextJson) as { pendingReceipt?: unknown }).pendingReceipt);
    } catch {
      return true;
    }
  }

  private clearBundleNullCounter(txId: string): void {
    this.lastFarDeadlineAlertAt.delete(txId);
    try {
      this.store.setMeta(`bundle_null:${txId}`, null);
    } catch {
      // ignore
    }
  }

  private parseBundleNullState(txId: string): { count: number; lastBlock: number; lastAt: number } | null {
    const raw = this.store.getMeta(`bundle_null:${txId}`);
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        if (typeof rec.count === 'number' && typeof rec.lastBlock === 'number' && typeof rec.lastAt === 'number') {
          return { count: rec.count, lastBlock: rec.lastBlock, lastAt: rec.lastAt };
        }
      }
    } catch {
      // legacy integer counter fallback
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return { count: n, lastBlock: 0, lastAt: 0 };
    }
    return null;
  }

  private async markTxFinalizedReverted(
    tx: FlashLoopTxRecord,
    blockNumber: number | null,
    blockHash: string | null,
    gasUsed: string | null,
    effectiveGasPriceWei: string | null,
    feeEth: number | null,
    errorText: string,
  ): Promise<void> {
    let transitioned = false;
    this.store.tx(() => {
      const freshTx = this.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
      const nowMs = this.now();
      const reverted: FlashLoopTxRecord = {
        ...freshTx,
        status: 'reverted',
        finalityState: 'finalized',
        finalizedBlockHash: blockHash,
        blockNumber: blockNumber ?? freshTx.blockNumber,
        blockHash: blockHash ?? freshTx.blockHash,
        gasUsed: gasUsed ?? freshTx.gasUsed,
        effectiveGasPriceWei: effectiveGasPriceWei ?? freshTx.effectiveGasPriceWei,
        feeEth: feeEth ?? freshTx.feeEth,
        error: errorText,
        updatedAt: nowMs,
      };
      this.store.updateTx(reverted);
      this.store.setMeta(`bundle_null:${freshTx.id}`, null);
      this.revertUnwindingTargets(reverted, nowMs);
      transitioned = true;
    });
    if (transitioned) {
      const revCount = this.store.countCanonicalConsecutiveReverts(tx.walletAddress, tx.operatorAddress);
      if (revCount >= this.configState.config.maxConsecutiveReverts) {
        await this.triggerHalt(`链上按原 Nonce 顺序经 finalized 确认连续回滚 ${revCount} 次，触发熔断停机（L213）`, 'ops');
      }
    }
  }

  /** P0-3：串行单飞收编所有并发触发（newHeads / maintenanceTick / recoverOnBoot）的链上对账。 */
  private reconcilePendingTxs(signal: AbortSignal): Promise<void> {
    const next = this.reconcileQueue.then(
      () => this.runReconcilePendingTxs(signal),
      () => this.runReconcilePendingTxs(signal),
    );
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  private async runReconcilePendingTxs(signal: AbortSignal): Promise<void> {
    if (!this.wallet || this.closed || signal.aborted) return;
    const wallet = this.ensureWalletOnDisk(this.wallet);
    if (!wallet) return;
    const vaultAddr = flashLoopVaultAddress(wallet);
    const opAddr = flashLoopOperatorAddress(wallet);
    const pending = this.store.listPendingExecTxs('live').filter(
      tx => (!tx.walletAddress || lower(tx.walletAddress) === vaultAddr)
        && (!tx.operatorAddress || lower(tx.operatorAddress) === opAddr),
    );
    const rpc = pending.length > 0 ? this.createExecutionRpc(wallet, signal) : null;

    for (const tx of pending) {
      if (signal.aborted || this.closed || !rpc) break;
      try {
        const currentCheck = this.store.getTx(tx.id);
        if (!currentCheck || (currentCheck.status !== 'inflight' && currentCheck.status !== 'prepared')) {
          this.clearBundleNullCounter(tx.id);
          continue;
        }
        const curTx = currentCheck;
        const sender = lower(tx.operatorAddress ?? opAddr);
        const replies = await rpc.batch([
          { method: 'eth_getTransactionReceipt', params: [tx.txHash] },
          { method: 'eth_getTransactionCount', params: [sender, 'latest'] },
          { method: 'eth_getBlockByNumber', params: ['latest', false] },
        ]);
        const rReceipt = replies[0]!;
        const rNonce = replies[1]!;
        const rBlock = replies[2]!;
        if (!rReceipt.ok || !rNonce.ok || !rBlock.ok) continue;

        const latestNonce = Number(parseHexBigInt(rNonce.result) ?? 0n);
        const latestBlockObj = rBlock.result as { number?: unknown; timestamp?: unknown } | null;
        const latestBlockNum = Number(parseHexBigInt(latestBlockObj?.number) ?? 0n);
        const latestBlockTsSec = parseHexBigInt(latestBlockObj?.timestamp);
        const latestBlockTsMs = latestBlockTsSec !== null && latestBlockTsSec > 0n && latestBlockTsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
          ? Number(latestBlockTsSec) * 1000
          : null;
        if (latestBlockNum > 0) {
          const nowMs = this.now();
          if (latestBlockTsMs !== null && vaultHeadIsCurrent(latestBlockNum, latestBlockTsMs, nowMs, 0)) {
            this.recordVerifiedHttpBlock(latestBlockNum, nowMs);
            if (this.lastBlockNumber === null || latestBlockNum > this.lastBlockNumber) {
              this.lastBlockNumber = latestBlockNum;
            }
          }
        }

        const receipt = rReceipt.result as RpcTxReceipt | null;
        if (receipt && typeof receipt === 'object') {
          if (!matchesLoopReceipt(receipt, tx.txHash, sender)) {
            this.log(`交易 ${tx.txHash.slice(0, 12)} 回执交易哈希或发送者与原交易不匹配，等待复核（L213）`);
            continue;
          }
          const recBlockNumBig = parseHexBigInt(receipt.blockNumber);
          const recBlockHash = typeof receipt.blockHash === 'string' ? receipt.blockHash.toLowerCase() : null;
          if (recBlockNumBig === null || !recBlockHash) continue;

          // L213：按规范区块校验 blockHash，防短重组误结算
          const canonReplies = await rpc.batch([
            { method: 'eth_getBlockByNumber', params: [toQuantity(recBlockNumBig), false] },
          ]);
          if (!canonReplies[0]?.ok) continue;
          const canonBlock = canonReplies[0].result as { hash?: unknown } | null;
          if (!canonBlock || typeof canonBlock.hash !== 'string' || canonBlock.hash.toLowerCase() !== recBlockHash) {
            this.log(`交易 ${tx.txHash.slice(0, 12)} 回执块哈希尚未与规范链一致，等待下轮复核（L213）`);
            continue;
          }

          const gasUsedBig = parseHexBigInt(receipt.gasUsed);
          const effGasBig = parseHexBigInt(receipt.effectiveGasPrice);
          const feeEth = gasUsedBig !== null && effGasBig !== null
            ? scaleBigInt(gasUsedBig * effGasBig, 18, 6)
            : null;
          const blockNum = Number(recBlockNumBig);
          const okStatus = receipt.status === '0x1' || receipt.status === '0x01';

          if (!okStatus) {
            // P0-2 (L213)：链尖 0x0 回滚绝不提前结案，须经 finalized + EIP-2935 祖先证明确认后再标 reverted
            const finalCheck = await checkApproveReceipt(rpc, sender, tx.txHash, tx.nonce, {
              submittedAt: tx.createdAt,
              now: this.now,
              searches: this.receiptSearches,
              knownBlock: { number: blockNum, hash: recBlockHash },
            });
            if (finalCheck.state === 'reverted') {
              await this.markTxFinalizedReverted(
                tx,
                finalCheck.blockNumber ?? blockNum,
                finalCheck.blockHash ?? recBlockHash,
                finalCheck.gasUsed ?? gasUsedBig?.toString() ?? null,
                finalCheck.effectiveGasPrice ?? effGasBig?.toString() ?? null,
                feeEth,
                '链上交易经 finalized 规范链确认执行回滚（status=0x0）',
              );
            } else if (finalCheck.state === 'confirmed') {
              // P1-11：链尖曾见 status=0x0 但经重组在 finalized 变为 confirmed(0x1)，必须拉取规范块真实成功回执与日志，绝不可复用旧 0x0 回执！
              const canonical = await this.fetchCanonicalConfirmedReceipt(
                rpc,
                tx.txHash,
                sender,
                {
                  blockNumber: finalCheck.blockNumber ?? blockNum,
                  blockHash: finalCheck.blockHash ?? recBlockHash,
                  gasUsed: finalCheck.gasUsed,
                  effectiveGasPrice: finalCheck.effectiveGasPrice,
                },
              );
              this.simConsecutiveReverts = 0;
              this.clearBundleNullCounter(tx.id);
              await this.handleConfirmedTx(
                tx,
                canonical.receipt,
                canonical.blockNumber,
                canonical.blockHash,
                canonical.gasUsed,
                canonical.effectiveGasPrice,
                canonical.feeEth,
                rpc,
                signal,
                'finalized',
                canonical.blockHash,
              );
            } else if (finalCheck.state === 'replaced') {
              const repHash = (finalCheck.replacementTxHash ? finalCheck.replacementTxHash.toLowerCase() : null)
                ?? extractReplacementTxHash(finalCheck.detail);
              this.store.tx(() => {
                const freshTx = this.store.getTx(tx.id);
                if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                const nowMs = this.now();
                const replaced: FlashLoopTxRecord = {
                  ...freshTx,
                  status: 'replaced',
                  finalityState: 'finalized',
                  finalizedBlockHash: finalCheck.blockHash,
                  replacementTxHash: repHash,
                  error: finalCheck.detail ?? `原 Nonce #${freshTx.nonce} 已被 finalized 规范链上其他交易占号替换`,
                  updatedAt: nowMs,
                };
                this.store.updateTx(replaced);
                this.store.setMeta(`bundle_null:${freshTx.id}`, null);
                this.revertUnwindingTargets(replaced, nowMs);
              });
            }
            continue;
          }

          // Stage 1：链尖 confirmed (0x1) -> 写入 finalityState='tip_confirmed' 并立即快速预对冲/预平空
          this.simConsecutiveReverts = 0;
          this.clearBundleNullCounter(tx.id);
          await this.handleConfirmedTx(
            tx,
            receipt,
            blockNum,
            recBlockHash,
            gasUsedBig,
            effGasBig,
            feeEth,
            rpc,
            signal,
            'tip_confirmed',
            null,
          );
          continue;
        }

        const pendingReceipt = curTx.contextJson && (JSON.parse(curTx.contextJson) as { pendingReceipt?: { blockNumber: number; blockHash: string } }).pendingReceipt;
        // Receipt is null：P0-2 (L213) 绝不凭 'latest' nonce 提前判 replaced，统一经 checkApproveReceipt finalized 规范块验证
        const finalCheck = await checkApproveReceipt(rpc, sender, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt,
          now: this.now,
          searches: this.receiptSearches,
          knownBlock: pendingReceipt ? { number: pendingReceipt.blockNumber, hash: pendingReceipt.blockHash } : undefined,
        });
        if (finalCheck.state === 'replaced') {
          const repHash = (finalCheck.replacementTxHash ? finalCheck.replacementTxHash.toLowerCase() : null)
            ?? extractReplacementTxHash(finalCheck.detail);
          this.store.tx(() => {
            const freshTx = this.store.getTx(tx.id);
            if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
            const nowMs = this.now();
            const replaced: FlashLoopTxRecord = {
              ...freshTx,
              status: 'replaced',
              finalityState: 'finalized',
              finalizedBlockHash: finalCheck.blockHash,
              replacementTxHash: repHash,
              error: finalCheck.detail ?? `原 Nonce #${freshTx.nonce} 已被 finalized 规范链上其他交易占号替换`,
              updatedAt: nowMs,
            };
            this.store.updateTx(replaced);
            this.store.setMeta(`bundle_null:${freshTx.id}`, null);
            this.revertUnwindingTargets(replaced, nowMs);
          });
          continue;
        }
        if (finalCheck.state === 'reverted') {
          const gasBig = finalCheck.gasUsed ? BigInt(finalCheck.gasUsed) : null;
          const effBig = finalCheck.effectiveGasPrice ? BigInt(finalCheck.effectiveGasPrice) : null;
          const fee = gasBig !== null && effBig !== null ? scaleBigInt(gasBig * effBig, 18, 6) : null;
          await this.markTxFinalizedReverted(
            tx,
            finalCheck.blockNumber,
            finalCheck.blockHash,
            finalCheck.gasUsed,
            finalCheck.effectiveGasPrice,
            fee,
            '链上交易经 finalized 规范链确认执行回滚（status=0x0）',
          );
          continue;
        }
        if (finalCheck.state === 'confirmed' && finalCheck.blockNumber !== null && finalCheck.blockHash) {
          const canonical = await this.fetchCanonicalConfirmedReceipt(
            rpc,
            tx.txHash,
            sender,
            {
              blockNumber: finalCheck.blockNumber,
              blockHash: finalCheck.blockHash,
              gasUsed: finalCheck.gasUsed,
              effectiveGasPrice: finalCheck.effectiveGasPrice,
            },
          );
          this.simConsecutiveReverts = 0;
          this.clearBundleNullCounter(tx.id);
          await this.handleConfirmedTx(
            tx,
            canonical.receipt,
            canonical.blockNumber,
            canonical.blockHash,
            canonical.gasUsed,
            canonical.effectiveGasPrice,
            canonical.feeEth,
            rpc,
            signal,
            'finalized',
            canonical.blockHash,
          );
          continue;
        }

        // Missing log indices alone cannot erase observed execution. Once its block is provably orphaned,
        // the normal expiry/RBF policy can act again.
        if (curTx.error === pendingLoopEvidence && pendingReceipt) {
          const [recorded, finalized] = await rpc.batch([
            { method: 'eth_getBlockByNumber', params: [toQuantity(pendingReceipt.blockNumber), false] },
            { method: 'eth_getBlockByNumber', params: ['finalized', false] },
          ]);
          const hash = recorded?.ok ? (recorded.result as { hash?: unknown } | null)?.hash : null;
          const height = finalized?.ok ? parseHexBigInt((finalized.result as { number?: unknown } | null)?.number) : null;
          const lastPossibleBlock = Math.max(pendingReceipt.blockNumber, curTx.deadlineBlock ?? 0);
          if (typeof hash !== 'string' || !/^0x[\da-f]{64}$/i.test(hash) || lower(hash) === lower(pendingReceipt.blockHash)
            || height === null || height <= BigInt(lastPossibleBlock)) continue;
        }

        // Still pending on finalized chain: alert if an inflight tx carries an abnormally far deadlineBlock
        if (curTx.deadlineBlock !== null && latestBlockNum > 0) {
          const farThreshold = Math.max(this.configState.config.blockDeadlineOffset + 20, 32);
          const blocksRemaining = curTx.deadlineBlock - latestBlockNum;
          if (blocksRemaining > farThreshold) {
            const nowMs = this.now();
            const lastAlert = this.lastFarDeadlineAlertAt.get(curTx.id) ?? 0;
            if (nowMs - lastAlert >= 60_000) {
              this.lastFarDeadlineAlertAt.set(curTx.id, nowMs);
              const alertMsg = `【Apyx 循环贷在途交易截止块过远】交易 ${curTx.txHash.slice(0, 12)} 截止块 #${curTx.deadlineBlock} 距当前块 #${latestBlockNum} 仍有 ${blocksRemaining} 块（阈值 ${farThreshold} 块），请检查 RPC/WS 节点块高并核查是否需用自取消释放 nonce #${curTx.nonce}`;
              this.log(alertMsg);
              this.onAlert?.('apyx-fault', alertMsg);
            }
          }
        }

        // Still pending on finalized chain: apply safe drop criteria only when latestNonce === curTx.nonce
        if (latestNonce === curTx.nonce) {
          if (curTx.submitMode === 'bundle') {
            // P0-2 + P1-5：私有 Bundle 须过截止块/多块窗口末块 + 2 且连续 2 轮**跨块推进且满足时间间隔**的空回执后方可标 dropped
            let ctxBundleEndBlock: number | null = null;
            if (curTx.contextJson) {
              try {
                const parsed = JSON.parse(curTx.contextJson) as { bundleEndBlock?: unknown };
                if (typeof parsed.bundleEndBlock === 'number' && Number.isSafeInteger(parsed.bundleEndBlock) && parsed.bundleEndBlock > 0) {
                  ctxBundleEndBlock = parsed.bundleEndBlock;
                }
              } catch {
                // ignore malformed contextJson
              }
            }
            const bundleExpireBlock = curTx.deadlineBlock ?? ctxBundleEndBlock ?? (curTx.targetBlock !== null ? curTx.targetBlock + 1 : null);
            if (bundleExpireBlock !== null && latestBlockNum > bundleExpireBlock + 2) {
              const nowMs = this.now();
              const nullKey = `bundle_null:${curTx.id}`;
              const prev = this.parseBundleNullState(curTx.id);
              if (!prev) {
                this.store.setMeta(nullKey, JSON.stringify({ count: 1, lastBlock: latestBlockNum, lastAt: nowMs }));
                continue;
              }
              if (latestBlockNum <= prev.lastBlock || nowMs - prev.lastAt < this.bundleNullMinIntervalMs) {
                // 同一块或时间间隔不足，绝不重复累加 bundle_null 计数
                continue;
              }
              const nextCount = prev.count + 1;
              if (nextCount < 2) {
                this.store.setMeta(nullKey, JSON.stringify({ count: nextCount, lastBlock: latestBlockNum, lastAt: nowMs }));
                continue;
              }
              this.store.tx(() => {
                const freshTx = this.store.getTx(curTx.id);
                if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                if (freshTx.submitMode !== 'bundle') return;
                const dropped: FlashLoopTxRecord = {
                  ...freshTx,
                  status: 'dropped',
                  finalityState: 'finalized',
                  error: freshTx.deadlineBlock !== null
                    ? `私有 Bundle 未在截止块 #${freshTx.deadlineBlock} 前入选（零 Gas 损耗）`
                    : `私有 Bundle 未在目标块窗口（#${bundleExpireBlock}）入选（零 Gas 损耗）`,
                  updatedAt: nowMs,
                };
                this.store.updateTx(dropped);
                this.store.setMeta(nullKey, null);
                this.revertUnwindingTargets(dropped, nowMs);
              });
            }
          } else if (curTx.deadlineBlock !== null) {
            // P0-2：无链上 deadlineBlock 的 private_tx / public_rpc 绝不凭 eth_getTransactionByHash === null 提前判 dropped；
            // 仅当有链上 deadlineBlock、已过 deadlineBlock + 25、finalized 块已越过 deadlineBlock 且不在内存池时才允许标 dropped
            if (latestBlockNum > curTx.deadlineBlock + 25) {
              const checks = await rpc.batch([
                { method: 'eth_getTransactionByHash', params: [curTx.txHash] },
                { method: 'eth_getBlockByNumber', params: ['finalized', false] },
              ]);
              const finalizedBlockObj = checks[1]?.ok ? checks[1].result as { number?: unknown } | null : null;
              const finalizedNum = Number(parseHexBigInt(finalizedBlockObj?.number) ?? 0n);
              if (checks[0]?.ok && checks[0].result === null && finalizedNum > curTx.deadlineBlock) {
                this.store.tx(() => {
                  const freshTx = this.store.getTx(curTx.id);
                  if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                  const nowMs = this.now();
                  const dropped: FlashLoopTxRecord = {
                    ...freshTx,
                    status: 'dropped',
                    finalityState: 'finalized',
                    error: `交易已过截止块 #${freshTx.deadlineBlock}（finalized=#${finalizedNum}）且不在节点内存池`,
                    updatedAt: nowMs,
                  };
                  this.store.updateTx(dropped);
                  this.store.setMeta(`bundle_null:${freshTx.id}`, null);
                  this.revertUnwindingTargets(dropped, nowMs);
                });
              }
            }
          } else if (
            curTx.deadlineBlock === null
            && (curTx.kind === 'operator_repay' || curTx.kind === 'emergency_pause')
          ) {
            // P1-12（严守 L213）：绝不凭 mempool 为空将无 deadlineBlock 交易标 dropped；
            // 若经 private_tx/public_rpc 滞留 >= 120s 且节点查无，发告警并在 <=2 次与 Gas 硬顶内受控同 Nonce 提价 25%+ RBF 双轨追踪
            await this.maybeRbfStuckNoDeadlineTx(curTx, wallet, vaultAddr, opAddr, latestBlockNum, rpc, signal);
          }
        }
      } catch (error) {
        this.log(`核查在途交易 ${tx.txHash.slice(0, 12)} 失败：${sanitizeFlashLoopError(error)}`);
      }
    }

    // 紧接在同一 reconcileQueue 串行槽内推进 Stage 2：将已到达 finalized 的 tip_confirmed 交易升级终局（P0-1：绝不绕过串行队列）
    await this.runReconcileTipConfirmedFinality(signal);
    for (const id of this.restoredSaleUnwinds) {
      if (signal.aborted || this.closed) break;
      const pos = this.store.getPosition(id);
      if (pos?.status === 'unwinding') {
        if (this.store.listUnsettledHedges().some(h => h.positionId === id)
          || this.store.listPendingExecTxs('live').some(tx => tx.kind === 'deloop' && this.deloopTxTargetsPosition(tx, id))) continue;
        await this.resumePositionUnwind(pos, signal);
      }
      this.restoredSaleUnwinds.delete(id);
    }
    this.pruneReceiptSearches();
  }

  /** P1-12：当双轨 RBF 中任一交易在 finalized 规范链确认时，将同 (vault, operator, nonce) 下另一笔仍在途的伴生交易同步收敛为 replaced。 */
  private convergeSiblingNonceInflight(confirmedTx: FlashLoopTxRecord, finalizedBlockHash: string | null, nowMs: number): void {
    const w = confirmedTx.walletAddress ? lower(confirmedTx.walletAddress) : null;
    const o = confirmedTx.operatorAddress ? lower(confirmedTx.operatorAddress) : null;
    if (!w || !o) return;
    const siblings = this.store.listPendingExecTxs('live', w, o).filter(
      t => t.id !== confirmedTx.id && t.nonce === confirmedTx.nonce,
    );
    for (const sib of siblings) {
      this.store.updateTx({
        ...sib,
        status: 'replaced',
        finalityState: 'finalized',
        finalizedBlockHash,
        replacementTxHash: confirmedTx.txHash.toLowerCase(),
        error: `同 Nonce #${sib.nonce} 已被规范确认交易 ${confirmedTx.txHash.slice(0, 12)} 替换收敛`,
        updatedAt: nowMs,
      });
    }
  }

  /** P1-11：按 finalized 规范块强校验 blockHash 与 status=0x1 拉取真实成功回执与费用（优先 eth_getBlockReceipts，其次重查 eth_getTransactionReceipt）。 */
  private async fetchCanonicalConfirmedReceipt(
    rpc: RpcClient,
    txHash: string,
    sender: string,
    finalCheck: {
      blockNumber: number;
      blockHash: string;
      gasUsed?: string | null;
      effectiveGasPrice?: string | null;
    },
    acceptReceipt?: (receipt: RpcTxReceipt) => boolean,
  ): Promise<{
    receipt: RpcTxReceipt;
    blockNumber: number;
    blockHash: string;
    gasUsed: bigint | null;
    effectiveGasPrice: bigint | null;
    feeEth: number | null;
    fromRpc: boolean;
  }> {
    const expectedHashLower = finalCheck.blockHash.toLowerCase();
    const txHashLower = txHash.toLowerCase();
    const isMatchingSuccess = (r: unknown): r is RpcTxReceipt => {
      if (!r || typeof r !== 'object') return false;
      const rec = r as RpcTxReceipt;
      const statusOk = rec.status === '0x1' || rec.status === '0x01';
      const blkHashOk = typeof rec.blockHash === 'string' && rec.blockHash.toLowerCase() === expectedHashLower;
      const blkNumParsed = parseHexBigInt(rec.blockNumber);
      const blkNumOk = blkNumParsed !== null && Number(blkNumParsed) === finalCheck.blockNumber;
      return statusOk && blkHashOk && blkNumOk && matchesLoopReceipt(rec, txHashLower, sender) && (!acceptReceipt || acceptReceipt(rec));
    };

    let fullReceipt: RpcTxReceipt | null = null;
    try {
      const blkReceipts = await rpc.request('eth_getBlockReceipts', [toQuantity(finalCheck.blockNumber)]);
      if (Array.isArray(blkReceipts)) {
        const matched = blkReceipts.find(isMatchingSuccess);
        if (matched) fullReceipt = matched;
      }
    } catch {
      // fall through to eth_getTransactionReceipt
    }

    if (!fullReceipt) {
      try {
        const single = await rpc.request('eth_getTransactionReceipt', [txHash]);
        if (isMatchingSuccess(single)) {
          fullReceipt = single;
        }
      } catch {
        // fall through to synthesized receipt
      }
    }

    const fromRpc = fullReceipt !== null;
    if (!fullReceipt) {
      fullReceipt = {
        transactionHash: txHash,
        from: sender,
        blockNumber: toQuantity(finalCheck.blockNumber),
        blockHash: expectedHashLower,
        status: '0x1',
        gasUsed: finalCheck.gasUsed ? toQuantity(BigInt(finalCheck.gasUsed)) : undefined,
        effectiveGasPrice: finalCheck.effectiveGasPrice ? toQuantity(BigInt(finalCheck.effectiveGasPrice)) : undefined,
      };
    }

    const gasUsed = parseHexBigInt(fullReceipt.gasUsed) ?? (finalCheck.gasUsed ? BigInt(finalCheck.gasUsed) : null);
    const effectiveGasPrice = parseHexBigInt(fullReceipt.effectiveGasPrice)
      ?? (finalCheck.effectiveGasPrice ? BigInt(finalCheck.effectiveGasPrice) : null);
    const feeEth = gasUsed !== null && effectiveGasPrice !== null
      ? scaleBigInt(gasUsed * effectiveGasPrice, 18, 6)
      : null;

    return {
      receipt: fullReceipt,
      blockNumber: finalCheck.blockNumber,
      blockHash: expectedHashLower,
      gasUsed,
      effectiveGasPrice,
      feeEth,
      fromRpc,
    };
  }

  /**
   * P1-12：无 deadlineBlock 交易（operator_repay / emergency_pause）经 private_tx / public_rpc 滞留 >= 120s
   * 且最新 nonce 未推进、节点内存池查无时的受控同 Nonce RBF 替换（最多 2 次，提价 >= 25%，严格在单笔 Gas 硬顶内，双轨追踪不删原行）。
   */
  private async maybeRbfStuckNoDeadlineTx(
    curTx: FlashLoopTxRecord,
    wallet: FlashLoopWalletFile,
    vaultAddr: string,
    opAddr: string,
    latestBlockNum: number,
    rpc: RpcClient,
    signal: AbortSignal,
  ): Promise<void> {
    const STUCK_RBF_AGE_MS = 120_000;
    const MAX_STUCK_RBF_ATTEMPTS = 2;
    const nowMs = this.now();
    if (nowMs - curTx.createdAt < STUCK_RBF_AGE_MS) return;

    // 同一 Nonce 若已有双轨在途交易，仅以该 Nonce 最新创建的一笔为锚点检查是否已满 120s，避免每拍重复触发
    const sameNonceInflight = this.store
      .listPendingExecTxs('live', vaultAddr, opAddr)
      .filter(t => t.nonce === curTx.nonce);
    if (sameNonceInflight.length === 0) return;
    let latestForNonce = sameNonceInflight[0]!;
    for (const t of sameNonceInflight) {
      if (t.createdAt > latestForNonce.createdAt || (t.createdAt === latestForNonce.createdAt && t.id > latestForNonce.id)) {
        latestForNonce = t;
      }
    }
    if (latestForNonce.id !== curTx.id) return;
    if (nowMs - latestForNonce.createdAt < STUCK_RBF_AGE_MS) return;

    const mempoolReplies = await rpc.batch([
      { method: 'eth_getTransactionByHash', params: [curTx.txHash] },
    ]);
    if (!mempoolReplies[0]?.ok || mempoolReplies[0].result !== null) return;

    const rbfKey = `stuck_rbf:${vaultAddr}:${opAddr}:${curTx.nonce}`;
    let rbfState: { attempts: number; lastAlertAt: number; lastMaxFeeWei?: string; lastPriorityFeeWei?: string } = {
      attempts: 0,
      lastAlertAt: 0,
    };
    const rawRbf = this.store.getMeta(rbfKey);
    if (rawRbf) {
      try {
        const parsed = JSON.parse(rawRbf) as Partial<typeof rbfState>;
        if (typeof parsed.attempts === 'number' && Number.isSafeInteger(parsed.attempts) && parsed.attempts >= 0) {
          rbfState.attempts = parsed.attempts;
        }
        if (typeof parsed.lastAlertAt === 'number' && Number.isFinite(parsed.lastAlertAt)) {
          rbfState.lastAlertAt = parsed.lastAlertAt;
        }
        if (typeof parsed.lastMaxFeeWei === 'string') rbfState.lastMaxFeeWei = parsed.lastMaxFeeWei;
        if (typeof parsed.lastPriorityFeeWei === 'string') rbfState.lastPriorityFeeWei = parsed.lastPriorityFeeWei;
      } catch {
        // ignore malformed meta
      }
    }

    const alertedThisTick = nowMs - rbfState.lastAlertAt >= STUCK_RBF_AGE_MS;
    if (alertedThisTick) {
      this.onAlert?.(
        'apyx-fault',
        `【Apyx 循环贷无截止块交易滞留告警】${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）滞留超 120s 且节点内存池查无（已发 RBF ${rbfState.attempts}/${MAX_STUCK_RBF_ATTEMPTS} 次）`,
      );
      rbfState.lastAlertAt = nowMs;
      this.store.setMeta(rbfKey, JSON.stringify(rbfState));
    }

    if (rbfState.attempts >= MAX_STUCK_RBF_ATTEMPTS) return;
    if (this.closed || this.draining || signal.aborted) return;
    const liveWallet = this.ensureWalletOnDisk(wallet);
    if (!liveWallet) return;

    let prevMaxFeeWei = rbfState.lastMaxFeeWei && /^\d+$/.test(rbfState.lastMaxFeeWei) ? BigInt(rbfState.lastMaxFeeWei) : 0n;
    let prevPriorityFeeWei = rbfState.lastPriorityFeeWei && /^\d+$/.test(rbfState.lastPriorityFeeWei) ? BigInt(rbfState.lastPriorityFeeWei) : 0n;
    if (curTx.contextJson) {
      try {
        const parsedCtx = JSON.parse(curTx.contextJson) as { maxFeePerGasWei?: unknown; maxPriorityFeePerGasWei?: unknown };
        if (typeof parsedCtx.maxFeePerGasWei === 'string' && /^\d+$/.test(parsedCtx.maxFeePerGasWei)) {
          const v = BigInt(parsedCtx.maxFeePerGasWei);
          if (v > prevMaxFeeWei) prevMaxFeeWei = v;
        }
        if (typeof parsedCtx.maxPriorityFeePerGasWei === 'string' && /^\d+$/.test(parsedCtx.maxPriorityFeePerGasWei)) {
          const v = BigInt(parsedCtx.maxPriorityFeePerGasWei);
          if (v > prevPriorityFeeWei) prevPriorityFeeWei = v;
        }
      } catch {
        // ignore
      }
    }
    const cfg = this.configState.config;
    const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
    // 至少提价 25%+（无基数时以静态优先费或 5 gwei * 1.25 起步）
    const baseTipForBump = prevPriorityFeeWei > 0n ? prevPriorityFeeWei : (staticTipWei > 5_000_000_000n ? staticTipWei : 5_000_000_000n);
    const minPriorityFeeWei = (baseTipForBump * 125n + 99n) / 100n;
    const minMaxFeePerGasWei = prevMaxFeeWei > 0n ? (prevMaxFeeWei * 125n + 99n) / 100n : undefined;
    const nextAttempt = rbfState.attempts + 1;

    try {
      let signedHash: Hex;
      let signedRaw: Hex;
      let signedMaxFee: string;
      let signedPriorityFee: string;
      let nextCtxJson: string;

      if (curTx.kind === 'emergency_pause') {
        const plan = await planFlashLoopOperatorTx(
          rpc,
          vaultAddr,
          opAddr,
          flashLoopExpectedCodeHash(liveWallet),
          { kind: 'emergency_pause' },
          {
            maxGasGwei: cfg.maxGasGwei,
            urgentGas: true,
            priorityFeeGwei: cfg.priorityFeeGwei,
            nonceOverride: curTx.nonce,
            minPriorityFeeWei,
            ...(minMaxFeePerGasWei !== undefined ? { minMaxFeePerGasWei } : {}),
            dynamicFee: {
              urgency: 'emergency',
              dynamicEnabled: true,
              staticPriorityFeeWei: staticTipWei,
              ethPriceUsd: this.resolveEthPriceUsd(),
            },
          },
        );
        if (this.closed || this.draining || signal.aborted || !this.wallet || !this.ensureWalletOnDisk(this.wallet)) return;
        const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
        signedHash = signed.hash;
        signedRaw = signed.raw;
        signedMaxFee = signed.maxFeePerGas;
        signedPriorityFee = signed.maxPriorityFeePerGas;
        const pauseCtx: EmergencyPauseTxContext = {
          kind: 'emergency_pause',
          rbfForTxId: curTx.id,
          rbfAttempt: nextAttempt,
          maxFeePerGasWei: signedMaxFee,
          maxPriorityFeePerGasWei: signedPriorityFee,
        };
        nextCtxJson = JSON.stringify(pauseCtx);
      } else {
        const plan = await planFlashLoopSelfCancelTx(rpc, opAddr, {
          nonce: curTx.nonce,
          maxGasGwei: cfg.maxGasGwei,
          minPriorityFeeWei,
          ...(minMaxFeePerGasWei !== undefined ? { minMaxFeePerGasWei } : {}),
          staticPriorityFeeWei: staticTipWei,
          ethPriceUsd: this.resolveEthPriceUsd(),
        });
        if (this.closed || this.draining || signal.aborted || !this.wallet || !this.ensureWalletOnDisk(this.wallet)) return;
        const signed = signFlashLoopSelfCancelTx(plan, liveWallet.operatorPrivateKey);
        signedHash = signed.hash;
        signedRaw = signed.raw;
        signedMaxFee = signed.maxFeePerGas;
        signedPriorityFee = signed.maxPriorityFeePerGas;
        const cancelCtx: OperatorRepayTxContext = {
          kind: 'operator_repay',
          repayAssetsRaw: '0',
          repaySharesRaw: '0',
          maxAssetsInRaw: '0',
          preDebtUsdcRaw: '0',
          preBorrowSharesRaw: '0',
          rbfForTxId: curTx.id,
          rbfAttempt: nextAttempt,
          isSelfCancel: true,
          maxFeePerGasWei: signedMaxFee,
          maxPriorityFeePerGasWei: signedPriorityFee,
        };
        nextCtxJson = JSON.stringify(cancelCtx);
      }

      const rbfNowMs = this.now();
      const rbfRec: FlashLoopTxRecord = {
        id: randomUUID(),
        kind: curTx.kind,
        mode: 'live',
        positionId: null,
        status: 'inflight',
        finalityState: 'pending',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: signedHash,
        nonce: curTx.nonce,
        targetBlock: latestBlockNum > 0 ? latestBlockNum + 1 : curTx.targetBlock,
        blockNumber: null,
        blockHash: null,
        submitMode: curTx.submitMode,
        routerMode: null,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: curTx.kind === 'operator_repay' ? 0 : null,
        apyDelta: null,
        walletAddress: vaultAddr,
        operatorAddress: opAddr,
        deadlineBlock: null,
        contextJson: nextCtxJson,
        error: null,
        createdAt: rbfNowMs,
        updatedAt: rbfNowMs,
      };
      this.store.tx(() => {
        this.store.insertTx(rbfRec);
        this.store.setMeta(rbfKey, JSON.stringify({
          attempts: nextAttempt,
          lastAlertAt: rbfNowMs,
          lastMaxFeeWei: signedMaxFee,
          lastPriorityFeeWei: signedPriorityFee,
        }));
      });

      const submitRes = await submitFlashLoopTransaction({
        rawTx: signedRaw,
        txHash: signedHash,
        nonce: curTx.nonce,
        targetBlockNumber: latestBlockNum > 0 ? latestBlockNum + 1 : (curTx.targetBlock ?? 1),
        submitMode: curTx.submitMode,
        builderEndpoints: cfg.builderEndpoints,
        identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
        fallbackRpc: curTx.submitMode === 'public_rpc' ? rpc : undefined,
        blockSpan: 1,
        fetchImpl: this.fetchImpl,
        signal,
        now: this.now,
      });
      this.recordSubmitOutcome({
        txRec: rbfRec,
        submitRes,
        rejectedErrorFallback: `${curTx.kind} RBF 替换交易被全部通道确定性拒绝`,
        unknownErrorFallback: `${curTx.kind} RBF 替换交易投递结果不确定，保留同 Nonce 双轨追踪`,
        revertDeloopTargets: false,
      });
      this.log(
        `已为滞留 ${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）发出第 ${nextAttempt} 次同 Nonce RBF（${curTx.kind === 'emergency_pause' ? '重发 emergencyPause' : '0-ETH 自转取消'}，新哈希 ${signedHash.slice(0, 12)}）`,
      );
    } catch (rbfErr) {
      const errDetail = sanitizeFlashLoopError(rbfErr);
      this.log(`无截止块交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）RBF 跳过/受限：${errDetail}`);
      if (alertedThisTick) {
        this.onAlert?.(
          'apyx-fault',
          `【Apyx 循环贷 RBF 提价受限告警】${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）未能签发达标 RBF（未消耗配额 ${rbfState.attempts}/${MAX_STUCK_RBF_ATTEMPTS}）：${errDetail}`,
        );
      }
    }
  }

  /** P0-1：对外 Stage 2 入口同样经 reconcileQueue 串行收编，严禁与 handleConfirmedTx 并发竞争。 */
  private reconcileTipConfirmedFinality(signal: AbortSignal): Promise<void> {
    const next = this.reconcileQueue.then(
      () => this.runReconcileTipConfirmedFinality(signal),
      () => this.runReconcileTipConfirmedFinality(signal),
    );
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * P0-1 + P0-2 (L213 Stage 2)：后台持续追踪所有 tip_confirmed 交易直至 finalized + EIP-2935 祖先证明（须在 reconcileQueue 内调用）。
   * - 良性重组重入新规范块：平滑更新 blockNumber/blockHash 继续等待 finalized；
   * - 未获 finalized 证明前**绝不**终态标 reverted/reorged 或在 deadlineBlock 内误平空单；
   * - 仅当 deadlineBlock !== null && latestNum > deadlineBlock + 2 && eth_getTransactionByHash === null（已过链上截止块且不在内存池、物理不可再成功）时，
   *   立即触发安全级熔断与孤儿空单平清保护，同时保留 finalityState='tip_confirmed' 继续追踪直至 finalized 核实规范占号交易！
   */
  private async runReconcileTipConfirmedFinality(signal: AbortSignal): Promise<void> {
    if (!this.wallet || this.closed || signal.aborted) return;
    const wallet = this.ensureWalletOnDisk(this.wallet);
    if (!wallet) return;
    const vaultAddr = flashLoopVaultAddress(wallet);
    const opAddr = flashLoopOperatorAddress(wallet);
    const tipTxs = this.store.listTipConfirmedTxs('live', vaultAddr, opAddr);
    if (tipTxs.length === 0) return;

    const rpc = this.createExecutionRpc(wallet, signal);
    // P0-4：本轮先逐笔核查所有 tip_confirmed 交易；confirmed 立刻晋升 finalized，reverted/replaced 先收集后按 nonce DESC, createdAt DESC 倒序统一回滚，
    // 避免多笔连续重组时后一笔快照覆盖前一笔恢复的仓位账本！
    const pendingReorgs: Array<{
      tx: FlashLoopTxRecord;
      outcome: 'reverted' | 'replaced';
      blockHash: string | null;
      replacementTxHash: string | null;
      detail: string;
    }> = [];

    for (const tx of tipTxs) {
      if (signal.aborted || this.closed) break;
      const fresh = this.store.getTx(tx.id);
      if (!fresh || fresh.status !== 'confirmed' || fresh.finalityState !== 'tip_confirmed') continue;
      const sender = lower(fresh.operatorAddress ?? opAddr);
      try {
        const finalRes = await checkApproveReceipt(rpc, sender, fresh.txHash, fresh.nonce, {
          submittedAt: fresh.createdAt,
          now: this.now,
          searches: this.receiptSearches,
          knownBlock: fresh.blockNumber !== null && fresh.blockHash
            ? { number: fresh.blockNumber, hash: fresh.blockHash }
            : undefined,
        });

        if (finalRes.state === 'confirmed') {
          const finalBlkNum = finalRes.blockNumber;
          const finalBlkHash = finalRes.blockHash ? finalRes.blockHash.toLowerCase() : null;
          const freshBlkHash = fresh.blockHash ? fresh.blockHash.toLowerCase() : null;
          const blockChanged = finalBlkNum !== fresh.blockNumber
            || (freshBlkHash !== null && finalBlkHash !== null && finalBlkHash !== freshBlkHash)
            || !freshBlkHash;

          if (blockChanged || unverifiedTip(fresh)) {
            if (finalBlkNum === null || !finalBlkHash) {
              this.tipProbeFailedTxIds.add(fresh.id);
              continue;
            }
            const canonical = await this.fetchCanonicalConfirmedReceipt(
              rpc,
              fresh.txHash,
              sender,
              {
                blockNumber: finalBlkNum,
                blockHash: finalBlkHash,
                gasUsed: finalRes.gasUsed,
                effectiveGasPrice: finalRes.effectiveGasPrice,
              },
              needsLoopSettlement(fresh) ? r => completeSettlement(this.settlementFor(fresh, r)) : undefined,
            );
            if (signal.aborted || this.closed) break;
            const recBlkNum = parseHexBigInt(canonical.receipt.blockNumber);
            const recBlkHash = typeof canonical.receipt.blockHash === 'string'
              ? canonical.receipt.blockHash.toLowerCase()
              : null;
            if (
              !canonical.fromRpc
              || canonical.blockNumber !== finalBlkNum
              || canonical.blockHash !== finalBlkHash
              || (recBlkNum !== null && Number(recBlkNum) !== finalBlkNum)
              || recBlkHash !== finalBlkHash
            ) {
              this.tipProbeFailedTxIds.add(fresh.id);
              if (needsLoopSettlement(fresh)) this.deferLoopEvidence(fresh, null, finalBlkNum, finalBlkHash);
              this.log(
                `交易 ${fresh.txHash.slice(0, 12)} 良性重组直达 finalized 块 #${finalBlkNum}，但拉取规范完整回执失败或块信息不一致，保留 tip_confirmed 下拍重试`,
              );
              continue;
            }
            if (!this.syncBenignReorgReceipt(fresh, canonical.receipt, canonical.blockNumber, canonical.blockHash, vaultAddr)) {
              this.tipProbeFailedTxIds.add(fresh.id);
              continue;
            }
          }

          this.tipOrphanedTxIds.delete(fresh.id);
          this.tipProbeFailedTxIds.delete(fresh.id);
          this.store.tx(() => {
            const latest = this.store.getTx(fresh.id);
            if (!latest || latest.finalityState !== 'tip_confirmed') return;
            const resolvedBlockNumber = finalBlkNum ?? latest.blockNumber;
            const resolvedBlockHash = finalBlkHash ?? latest.blockHash;
            this.store.updateTx({
              ...latest,
              finalityState: 'finalized',
              finalizedBlockHash: resolvedBlockHash,
              blockNumber: resolvedBlockNumber,
              blockHash: resolvedBlockHash,
              updatedAt: this.now(),
            });
            // A lower nonce may only resolve on a later provider pass. Keep this write's allocation
            // snapshot across restart until its predecessor can be reconciled.
            const pendingPredecessor = tipTxs.some(lowerTx => lowerTx.nonce < latest.nonce
              && (lowerTx.kind === 'operator_repay' || lowerTx.kind === 'deloop')
              && this.store.getTx(lowerTx.id)?.finalityState === 'tip_confirmed');
            if (!pendingPredecessor && !this.store.getMeta(`reorg_conflict:${latest.id}`) && !this.store.getMeta(`reorg_followup:${latest.id}`)) {
              this.store.setMeta(`deloop_applied:${latest.id}`, null);
              this.store.setMeta(`repay_applied:${latest.id}`, null);
            }
            this.store.setMeta(`early_reorg_guard:${latest.id}`, null);
            this.store.setMeta(`stuck_rbf:${vaultAddr}:${opAddr}:${latest.nonce}`, null);
            this.convergeSiblingNonceInflight(latest, resolvedBlockHash, this.now());
            // 链尖已平足的部分撤押可能因同 nonce 接手单仍在途而暂留 unwinding。
            // 终局只补仓位状态，绝不在此重发对冲或覆盖人工处置。
            if (latest.kind === 'deloop') {
              for (const pos of this.store.listActivePositions('live')) {
                if (pos.status !== 'unwinding' || pos.closeTxHash !== latest.txHash || !this.provedSale(pos)?.allocation
                  || this.store.getMeta(`late_open_sale:${pos.id}`) || this.store.getMeta(`manual_short_close:${pos.id}`)
                  || this.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) continue;
                const closed = BigInt(pos.closedCollateralApyRaw);
                if (closed >= BigInt(pos.collateralApyRaw)) continue;
                const gap = sub(cumulativeUnwindForCollateral(pos, closed), pos.unwoundHedgeQty);
                if (cmp(gap, '0') < 0 || (!isZero(gap) && !partialSaleRemainder(pos, gap, this.hedger.lastRules()))) continue;
                this.finishSaleUnwind(pos);
              }
            }
          });
          continue;
        }

        if (finalRes.state === 'reverted' || finalRes.state === 'replaced') {
          this.tipOrphanedTxIds.delete(fresh.id);
          this.tipProbeFailedTxIds.delete(fresh.id);
          pendingReorgs.push({
            tx: fresh,
            outcome: finalRes.state,
            blockHash: finalRes.blockHash,
            replacementTxHash: (finalRes.replacementTxHash ? finalRes.replacementTxHash.toLowerCase() : null)
              ?? extractReplacementTxHash(finalRes.detail),
            detail: finalRes.detail ?? `交易 ${fresh.txHash.slice(0, 12)} 遭遇链上重组并在 finalized 规范链变为 ${finalRes.state}`,
          });
          continue;
        }

        // 尚未到达 finalized：在链尖探测良性重入或已过期短重组孤立
        if (fresh.blockNumber !== null && fresh.blockHash) {
          const probe = await rpc.batch([
            { method: 'eth_getTransactionReceipt', params: [fresh.txHash] },
            { method: 'eth_getBlockByNumber', params: [toQuantity(fresh.blockNumber), false] },
            { method: 'eth_getBlockByNumber', params: ['latest', false] },
            { method: 'eth_getTransactionByHash', params: [fresh.txHash] },
          ]);
          if (!probe[0]?.ok || !probe[1]?.ok || !probe[2]?.ok) {
            this.tipProbeFailedTxIds.add(fresh.id);
            continue;
          }
          this.tipProbeFailedTxIds.delete(fresh.id);
          const rec = probe[0].result as RpcTxReceipt | null;
          const oldCanon = probe[1].result as { hash?: unknown } | null;
          const latestBlk = probe[2].result as { number?: unknown } | null;
          const latestNum = Number(parseHexBigInt(latestBlk?.number) ?? 0n);

          if (rec && typeof rec === 'object') {
            if (!matchesLoopReceipt(rec, fresh.txHash, sender)) {
              this.tipProbeFailedTxIds.add(fresh.id);
              continue;
            }
            const newBlkBig = parseHexBigInt(rec.blockNumber);
            const newBlkHash = typeof rec.blockHash === 'string' ? rec.blockHash.toLowerCase() : null;
            const okStat = rec.status === '0x1' || rec.status === '0x01';
            if (okStat && newBlkBig !== null && newBlkHash && (Number(newBlkBig) !== fresh.blockNumber || newBlkHash !== fresh.blockHash)) {
              // P1-10：良性重组重入新规范块：校验新块规范哈希后重解 rec.logs 并在单事务内原子修正 fl_txs 与 fl_positions
              const newCanon = await rpc.batch([{ method: 'eth_getBlockByNumber', params: [toQuantity(newBlkBig), false] }]);
              const newCanonObj = newCanon[0]?.ok ? newCanon[0].result as { hash?: unknown } | null : null;
              if (newCanonObj && typeof newCanonObj.hash === 'string' && newCanonObj.hash.toLowerCase() === newBlkHash) {
                this.tipOrphanedTxIds.delete(fresh.id);
                if (!this.syncBenignReorgReceipt(fresh, rec, Number(newBlkBig), newBlkHash, vaultAddr)) {
                  this.tipProbeFailedTxIds.add(fresh.id);
                }
              } else {
                this.tipOrphanedTxIds.add(fresh.id);
              }
              continue;
            }
            if (okStat && newBlkHash && newBlkHash === fresh.blockHash.toLowerCase()) {
              const canonMatch = Boolean(oldCanon && typeof oldCanon.hash === 'string' && oldCanon.hash.toLowerCase() === fresh.blockHash.toLowerCase());
              if (canonMatch) {
                this.tipOrphanedTxIds.delete(fresh.id);
                if (unverifiedTip(fresh) && !this.syncBenignReorgReceipt(fresh, rec, fresh.blockNumber, fresh.blockHash, vaultAddr)) {
                  this.tipProbeFailedTxIds.add(fresh.id);
                }
              } else this.tipOrphanedTxIds.add(fresh.id);
              continue;
            }
            if (!okStat && newBlkBig !== null && newBlkHash && newBlkHash !== fresh.blockHash) {
              this.tipOrphanedTxIds.add(fresh.id);
              // P0-1：链尖 0x0 绝不提前终态标 reverted/reorged；仅在超过 deadlineBlock + 2 时启动安全熔断与孤儿空单保护，继续等待 finalized
              if (fresh.deadlineBlock !== null && latestNum > fresh.deadlineBlock + 2) {
                await this.triggerEarlyReorgProtection(
                  fresh,
                  `交易 ${fresh.txHash.slice(0, 12)} 短重组后在块 #${Number(newBlkBig)} 回滚（0x0）且已过截止块 #${fresh.deadlineBlock}，已安全熔断并清理孤儿空单（仍追踪至 finalized）`,
                  signal,
                );
              }
              continue;
            }
          } else if (
            oldCanon && typeof oldCanon.hash === 'string'
            && oldCanon.hash.toLowerCase() !== fresh.blockHash.toLowerCase()
          ) {
            this.tipOrphanedTxIds.add(fresh.id);
            if (
              fresh.deadlineBlock !== null
              && latestNum > fresh.deadlineBlock + 2
              && probe[3]?.ok
              && probe[3].result === null
            ) {
              // P0-1：原确认块已孤立 + 已越过 deadlineBlock + 2 + 不在内存池（物理不可能再成功）-> 立即安全熔断并平清孤儿空单，
              // 同时保持 finalityState='tip_confirmed' 继续追踪直至 finalized 核实规范占号交易并回滚账本！
              await this.triggerEarlyReorgProtection(
                fresh,
                `交易 ${fresh.txHash.slice(0, 12)} 原确认块 #${fresh.blockNumber} 遭遇重组孤立、已过截止块 #${fresh.deadlineBlock} 且不在内存池，已安全熔断并平清孤儿空单（仍追踪至 finalized）`,
                signal,
              );
            }
          }
        }
      } catch (error) {
        this.tipProbeFailedTxIds.add(fresh.id);
        this.log(`追踪交易 ${fresh.txHash.slice(0, 12)} finalized 终局性失败：${sanitizeFlashLoopError(error)}`);
      }
    }

    // P0-4：全部查完后按 nonce DESC, createdAt DESC 倒序统一回滚重组交易，确保高 nonce 先回滚、低 nonce 最终还原到最早快照
    if (pendingReorgs.length > 0 && !this.closed) {
      pendingReorgs.sort((a, b) => (b.tx.nonce - a.tx.nonce) || (b.tx.createdAt - a.tx.createdAt));
      for (const item of pendingReorgs) {
        if (this.closed) break;
        await this.handleReorgedTx(
          item.tx,
          item.outcome,
          item.blockHash,
          item.replacementTxHash,
          item.detail,
          signal,
        );
      }
    }
  }

  /**
   * 检出同模式、同金库且 nonce 严格高于 currentTx 的已确认交易（含 tip_confirmed 与 finalized）中，与目标仓位或整库操作存在写冲突的交易列表。
   */
  private findHigherNonceTipConflicts(
    currentTx: FlashLoopTxRecord,
    txVault: string,
    targetPosIds: ReadonlySet<string>,
    currentWholeVault: boolean,
  ): FlashLoopTxRecord[] {
    if (!txVault) return [];
    const higherConfirmed = this.store.listConfirmedTxsAfterNonce(
      currentTx.mode,
      txVault,
      currentTx.nonce,
      currentTx.operatorAddress,
    );
    const market = this.recordedTxMarket(currentTx);
    const conflicts: FlashLoopTxRecord[] = [];
    for (const other of higherConfirmed) {
      if (other.id === currentTx.id) continue;
      if (other.nonce <= currentTx.nonce) continue;
      const otherVault = other.walletAddress ? lower(other.walletAddress) : null;
      if (!otherVault || otherVault !== txVault) continue;
      if (other.kind === 'emergency_pause' || other.kind === 'deploy') continue;
      const otherMarket = this.recordedTxMarket(other);
      if (market && otherMarket && market !== otherMarket) continue;

      if (other.kind === 'operator_repay') {
        let otherIsSelfCancel = false;
        if (other.contextJson) {
          try {
            const parsed = JSON.parse(other.contextJson) as Partial<OperatorRepayTxContext>;
            otherIsSelfCancel = parsed.isSelfCancel === true;
          } catch {
            otherIsSelfCancel = false;
          }
        }
        if (otherIsSelfCancel) continue;
        conflicts.push(other);
        continue;
      }

      if (other.kind === 'deloop') {
        let otherCtx: Partial<DeLoopTxContext> | null = null;
        if (other.contextJson) {
          try {
            otherCtx = JSON.parse(other.contextJson) as Partial<DeLoopTxContext>;
          } catch {
            otherCtx = null;
          }
        }
        const otherIds = new Set<string>();
        if (other.positionId) otherIds.add(other.positionId);
        if (Array.isArray(otherCtx?.targetPositionIds)) {
          for (const pid of otherCtx.targetPositionIds) otherIds.add(pid);
        }
        const otherRawSnap = this.store.getMeta(`deloop_applied:${other.id}`);
        if (otherRawSnap) {
          try {
            const parsed = JSON.parse(otherRawSnap) as unknown;
            if (Array.isArray(parsed)) {
              for (const item of parsed as ReorgPositionSnapshot[]) {
                if (item?.positionId) otherIds.add(item.positionId);
              }
            }
          } catch {
            // ignore
          }
        }
        const otherWholeVault = Boolean(otherCtx?.closeAll) || otherIds.size === 0;
        if (otherWholeVault || currentWholeVault) {
          conflicts.push(other);
          continue;
        }
        for (const pid of otherIds) {
          if (targetPosIds.has(pid)) {
            conflicts.push(other);
            break;
          }
        }
        continue;
      }

      if (other.kind === 'open') {
        const otherPosId = other.positionId
          ?? this.store.getPositionByOpenTxHash(other.txHash)?.id
          ?? null;
        if (otherPosId && targetPosIds.has(otherPosId)) {
          conflicts.push(other);
        }
      }
    }
    return conflicts;
  }

  private hasReorgLedgerHold(targetIds: ReadonlySet<string>, vault: string, market: string): boolean {
    for (const pid of targetIds) {
      if (!this.store.getMeta(`reorg_ledger_hold:${pid}`)) continue;
      const pos = this.store.getPosition(pid);
      if (pos && this.positionBelongsToMarket(pos, vault, market)) return true;
    }
    return false;
  }

  /** Preserve the original snapshots and later transaction identities for manual position reconciliation. */
  private retainReorgConflict(
    tx: FlashLoopTxRecord, vault: string, marketId: string, targetIds: ReadonlySet<string>, conflicts: FlashLoopTxRecord[], reason: string,
  ): void {
    if (conflicts.length || !this.store.getMeta(`reorg_conflict:${tx.id}`)) {
      this.store.setMeta(`reorg_conflict:${tx.id}`, JSON.stringify({ reason, laterTransactions: conflicts.map(other => other.txHash) }));
    }
    for (const other of conflicts) {
      this.store.setMeta(`reorg_followup:${other.id}`, tx.txHash);
    }
    for (const pid of targetIds) {
      const pos = this.store.getPosition(pid);
      if (!pos || !this.positionBelongsToMarket(pos, vault, marketId)) continue;
      const hold = this.store.getMeta(`reorg_ledger_hold:${pid}`) ?? reason;
      this.store.setMeta(`reorg_ledger_hold:${pid}`, hold);
      this.store.updatePosition({ ...pos, status: 'attention', closedAt: null, attentionReason: hold, updatedAt: this.now() });
    }
  }

  /**
   * P1-10：良性重组重入新规范块（status=0x1）时重解 rec.logs（PositionAdjusted / Morpho Borrow/Repay/WithdrawCollateral），
   * 对比旧记录在单事务内原子修正 fl_txs 与 fl_positions；若 open 抵押变动超对冲误差阈值（>100 bps）、存在更高 Nonce 并发未终局交易或无法解析新日志，标记 attention + 告警。
   */
  private syncBenignReorgReceipt(
    fresh: FlashLoopTxRecord,
    rec: RpcTxReceipt,
    newBlockNumber: number,
    newBlockHash: string,
    vaultAddr: string,
  ): boolean {
    const sender = fresh.operatorAddress ?? this.operatorAddress() ?? '';
    if (!matchesLoopReceipt(rec, fresh.txHash, sender)) return false;
    const settlement = this.settlementFor(fresh, rec);
    if (needsLoopSettlement(fresh) && !completeSettlement(settlement)) {
      this.deferLoopEvidence(fresh, settlement, newBlockNumber, newBlockHash);
      return false;
    }
    const nowMs = this.now();
    const gasUsedBig = parseHexBigInt(rec.gasUsed);
    const effGasBig = parseHexBigInt(rec.effectiveGasPrice);
    const feeEth = gasUsedBig !== null && effGasBig !== null
      ? scaleBigInt(gasUsedBig * effGasBig, 18, 6)
      : fresh.feeEth;
    const marketMeta = this.activeMarketMeta('live');
    const txVault = fresh.walletAddress ? lower(fresh.walletAddress) : lower(vaultAddr);
    let alertText: string | null = null;

    this.store.tx(() => {
      const latestTx = this.store.getTx(fresh.id);
      if (!latestTx || latestTx.finalityState !== 'tip_confirmed') return;
      const baseTxUpdate: FlashLoopTxRecord = {
        ...latestTx,
        blockNumber: newBlockNumber,
        blockHash: newBlockHash,
        gasUsed: gasUsedBig?.toString() ?? latestTx.gasUsed,
        effectiveGasPriceWei: effGasBig?.toString() ?? latestTx.effectiveGasPriceWei,
        feeEth,
        contextJson: settlement ? verifiedReceiptContext(latestTx.contextJson ? JSON.parse(latestTx.contextJson) : null, settlement) : latestTx.contextJson,
        error: null,
        updatedAt: nowMs,
      };

      if (latestTx.kind === 'open') {
        const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<OpenTxContext> : null;
        const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
        if (settlement?.kind !== 'open') return;
        const { equity: newEquity, debt: newDebt, collateral: newCol, shares: newShares } = settlement;
        const colNum = scaleBigInt(newCol, APYX_DECIMALS.apyUsd, 6);
        const debtNum = scaleBigInt(newDebt, loanDec, 2);
        const equityNum = scaleBigInt(newEquity, loanDec, 2);
        this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: debtNum, apyDelta: colNum, equityUsdc: equityNum });
        const pos = latestTx.positionId
          ? this.store.getPosition(latestTx.positionId)
          : this.store.getPositionByOpenTxHash(latestTx.txHash);

        const targetPosIds = new Set<string>();
        if (pos) targetPosIds.add(pos.id);
        else if (latestTx.positionId) targetPosIds.add(latestTx.positionId);
        const higherConflicts = this.findHigherNonceTipConflicts(latestTx, txVault, targetPosIds, false);
        if (higherConflicts.length > 0) {
          const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
          const conflictMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），为防覆盖后续账本已仅同步交易回执并标记 attention 请人工核对`;
          for (const pid of targetPosIds) {
            const targetPos = this.store.getPosition(pid);
            if (targetPos) {
              this.store.updatePosition({
                ...targetPos,
                status: 'attention',
                attentionReason: conflictMsg,
                updatedAt: nowMs,
              });
            }
          }
          alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
          return;
        }

        if (!pos) return;
        if (BigInt(pos.closedCollateralApyRaw) > 0n || BigInt(pos.repaidDebtUsdcRaw) > 0n) {
          const reason = '核对开仓回执时发现持仓已部分结清，保留后续仓位账本供人工核对';
          this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: nowMs });
          alertText = reason;
          return;
        }
        const oldCol = BigInt(pos.collateralApyRaw);
        // Older pending records used this exact reason exclusively when suspending an already hedged open.
        const pending = ctx?.pendingReceipt;
        const heldPosition = pending?.openHedgeHoldPositionId;
        const otherHold = this.store.getMeta(`reorg_ledger_hold:${pos.id}`) ?? this.store.getMeta(`collateral_sale_hold:${pos.id}`)
          ?? (this.store.getMeta(`manual_short_close:${pos.id}`) !== null ? manualShortCloseReason(pos) : null);
        const ownsTemporaryHold = pos.status === 'attention' && pos.attentionReason === pendingLoopEvidence
          && latestTx.error === pendingLoopEvidence && latestTx.txHash.toLowerCase() === pos.openTxHash?.toLowerCase()
          && (heldPosition === pos.id || (heldPosition === undefined && typeof pending?.blockHash === 'string')) && !otherHold;
        const colDiff = newCol > oldCol ? newCol - oldCol : oldCol - newCol;
        const colDriftExceedsThreshold = oldCol > 0n && colDiff * 10_000n > oldCol * 100n;
        const entryPriceUsdc = colNum > 0 ? Math.round(((equityNum + debtNum) / colNum) * 1e6) / 1e6 : pos.entryPriceUsdc;
        let driftMsg: string | null = null;
        if (ownsTemporaryHold) {
          const unsettled = this.store.listUnsettledHedges().some(h => h.positionId === pos.id);
          const hasSavedQty = pending?.openHedgeQty !== undefined || pending?.openUnwoundHedgeQty !== undefined;
          const sameQty = (saved: unknown, current: string) => {
            try { return typeof saved === 'string' && cmp(saved, current) === 0; } catch { return false; }
          };
          const sameHedge = hasSavedQty
            ? sameQty(pending?.openHedgeQty, pos.hedgeQty) && sameQty(pending?.openUnwoundHedgeQty, pos.unwoundHedgeQty)
            : isZero(pos.unwoundHedgeQty) && cmp(pos.hedgeQty, pos.targetHedgeQty) === 0
              && (!isZero(pos.hedgeQty) || ctx?.enableBinanceHedge === false || pos.hedgeRatio === 0);
          if (colDiff !== 0n || !sameHedge || unsettled) {
            const collateral = colDiff === 0n ? '' : `规范抵押量由 ${fromUnits(oldCol)} 变为 ${fromUnits(newCol)} apyUSD，`;
            const hedge = unsettled ? '仍有未结 STRC 委托，' : sameHedge ? '' : '现有 STRC 对冲数量已变或缺少原始记录，';
            driftMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)} 规范回执已补齐，${collateral}${hedge}补证时账面净空 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)} STRC，请核对已有 STRC 对冲`;
          }
        } else if (colDriftExceedsThreshold) {
          driftMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber} 后抵押量由 ${fromUnits(oldCol)} 变为 ${fromUnits(newCol)} apyUSD（变动超 1% 对冲误差阈值），请核对已有 STRC 对冲`;
        }
        const otherReason = pos.attentionReason !== pendingLoopEvidence ? pos.attentionReason : null;
        this.store.updatePosition({
          ...pos,
          status: driftMsg || otherHold ? 'attention' : ownsTemporaryHold ? 'hedged' : pos.status,
          equityUsdc: equityNum,
          equityUsdcRaw: newEquity.toString(),
          debtUsdc: debtNum,
          debtUsdcRaw: newDebt.toString(),
          collateralApy: colNum,
          collateralApyRaw: newCol.toString(),
          borrowSharesRaw: newShares.toString(),
          entryPriceUsdc,
          attentionReason: otherReason ?? otherHold ?? driftMsg ?? (ownsTemporaryHold ? null : pos.attentionReason),
          updatedAt: nowMs,
        });
        if (driftMsg) {
          alertText = `【Apyx 循环贷良性重组对冲偏移告警】${driftMsg}`;
        }
        return;
      }

      if (latestTx.kind === 'deloop') {
        const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<DeLoopTxContext> : null;
        const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
        const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
        if (settlement?.kind !== 'deloop') return;
        const { withdrawn: newWithdrawn, assets: newRepaid, shares: newRepaidShares, proceeds: newLoanFromSwap } = settlement;
        const saleReason = collateralSaleIssue(settlement);
        const rawSnap = this.store.getMeta(`deloop_applied:${latestTx.id}`);
        let snapshots: ReorgPositionSnapshot[] | null = null;
        if (rawSnap) {
          try {
            const parsed = JSON.parse(rawSnap) as unknown;
            if (Array.isArray(parsed) && parsed.length > 0) snapshots = parsed as ReorgPositionSnapshot[];
          } catch {
            snapshots = null;
          }
        }

        if (snapshots?.some(snapshot => {
          const pos = this.store.getPosition(snapshot.positionId);
          return !pos || !this.positionBelongsToMarket(pos, txVault, marketIdLower);
        })) {
          this.store.updateTx({ ...baseTxUpdate, error: '原持仓快照的金库或市场归属不明，需人工核对重组账本' });
          alertText = '循环贷原持仓快照的金库或市场归属不明，已保留仓位供人工核对';
          return;
        }

        const targetPosIds = new Set<string>();
        if (latestTx.positionId) targetPosIds.add(latestTx.positionId);
        if (Array.isArray(ctx?.targetPositionIds)) {
          for (const pid of ctx.targetPositionIds) targetPosIds.add(pid);
        }
        if (snapshots) {
          for (const s of snapshots) targetPosIds.add(s.positionId);
        }
        const higherConflicts = this.findHigherNonceTipConflicts(
          latestTx,
          txVault,
          targetPosIds,
          Boolean(ctx?.closeAll) || targetPosIds.size === 0,
        );
        if (higherConflicts.length > 0 || this.hasReorgLedgerHold(targetPosIds, txVault, marketIdLower)) {
          this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaid, loanDec, 2),
            apyDelta: -scaleBigInt(newWithdrawn, APYX_DECIMALS.apyUsd, 6) });
          if (targetPosIds.size === 0) {
            for (const p of this.store.listActivePositions(latestTx.mode)) {
              if (this.positionBelongsToMarket(p, txVault, marketIdLower)) targetPosIds.add(p.id);
            }
          }
          const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
          const conflictMsg = `平仓交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），已禁止用低 Nonce 前置快照覆盖仓位账本，仅同步交易回执并标记 attention 请人工核对`;
          this.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, conflictMsg);
          alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
          return;
        }

        if (!snapshots) {
          this.store.updateTx(baseTxUpdate);
          const warnMsg = `平仓交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber}，无法从新回执 logs 或前置快照完整重算账本，已标记 attention 请人工核对`;
          for (const pid of targetPosIds) {
            const pos = this.store.getPosition(pid);
            if (pos && pos.status !== 'closed') {
              this.store.updatePosition({ ...pos, status: 'attention', attentionReason: warnMsg, updatedAt: nowMs });
            }
          }
          alertText = `【Apyx 循环贷良性重组核验告警】${warnMsg}`;
          return;
        }

        const remCols = snapshots.map(s => {
          const pos = this.store.getPosition(s.positionId);
          const posCol = pos ? BigInt(pos.collateralApyRaw) : 0n;
          const prevClosed = BigInt(s.prevClosedCollateralApyRaw);
          return posCol > prevClosed ? posCol - prevClosed : 0n;
        });
        const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
        const prevSharesList = snapshots.map(s => BigInt(s.prevBorrowSharesRaw));
        const totalPrevShares = prevSharesList.reduce((a, b) => a + b, 0n);
        const countBig = BigInt(snapshots.length);
        let usedWithdrawn = 0n;
        let usedRepaid = 0n;
        let usedShares = 0n;
        let usedSwap = 0n;
        const updatedSnapshots: ReorgPositionSnapshot[] = [];

        for (let i = 0; i < snapshots.length; i++) {
          const s = snapshots[i]!;
          const pos = this.store.getPosition(s.positionId);
          if (!pos) {
            updatedSnapshots.push(s);
            continue;
          }
          const isLast = i === snapshots.length - 1;
          const remCol = remCols[i]!;
          const prevShares = prevSharesList[i]!;
          const allocWithdrawn = isLast
            ? newWithdrawn - usedWithdrawn
            : (totalRemCol > 0n ? (newWithdrawn * remCol) / totalRemCol : newWithdrawn / countBig);
          const allocRepaid = isLast
            ? newRepaid - usedRepaid
            : (totalRemCol > 0n ? (newRepaid * remCol) / totalRemCol : newRepaid / countBig);
          const allocShares = isLast
            ? newRepaidShares - usedShares
            : (totalPrevShares > 0n
              ? (newRepaidShares * prevShares) / totalPrevShares
              : (totalRemCol > 0n ? (newRepaidShares * remCol) / totalRemCol : newRepaidShares / countBig));
          const allocSwap = isLast
            ? newLoanFromSwap - usedSwap
            : (totalRemCol > 0n ? (newLoanFromSwap * remCol) / totalRemCol : newLoanFromSwap / countBig);
          usedWithdrawn += allocWithdrawn;
          usedRepaid += allocRepaid;
          usedShares += allocShares;
          usedSwap += allocSwap;

          const posCol = BigInt(pos.collateralApyRaw);
          const prevClosed = BigInt(s.prevClosedCollateralApyRaw);
          const nextClosed = prevClosed + allocWithdrawn > posCol ? posCol : prevClosed + allocWithdrawn;
          const nextRepaid = BigInt(s.prevRepaidDebtUsdcRaw) + allocRepaid;
          const nextBorrowShares = prevShares > allocShares ? prevShares - allocShares : 0n;
          const newSwapNum = scaleBigInt(allocSwap, loanDec, 2);
          const newRepaidNum = scaleBigInt(allocRepaid, loanDec, 2);
          const newNetNum = newSwapNum - newRepaidNum;
          const baseRecomputedPnl = Math.round(((s.prevRealizedPnlUsdc ?? 0) + newNetNum) * 100) / 100;
          const previousClosed = BigInt(pos.closedCollateralApyRaw);
          const reorgHold = saleReason ?? (previousClosed !== nextClosed
            ? `良性重组后撤押量${nextClosed > previousClosed ? '增加' : '减少'}，须核对已平 STRC 数量`
            : pos.status === 'closed' && nextBorrowShares > 0n ? '良性重组后已结仓位仍有债务份额，须核对还款' : null);
          const fullFormulaPnl = pos.status === 'closed'
            ? Math.round((baseRecomputedPnl - pos.equityUsdc + this.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100
            : baseRecomputedPnl;

          let nextRealizedPnlUsdc: number;
          const hasAppliedRaw = typeof s.appliedSwapUsdcRaw === 'string' && /^\d+$/.test(s.appliedSwapUsdcRaw)
            && typeof s.appliedRepaidUsdcRaw === 'string' && /^\d+$/.test(s.appliedRepaidUsdcRaw);
          if (pos.status === 'closed' && reorgHold) {
            nextRealizedPnlUsdc = baseRecomputedPnl;
          } else if (hasAppliedRaw && pos.realizedPnlUsdc !== null) {
            const oldSwapNum = scaleBigInt(BigInt(s.appliedSwapUsdcRaw!), loanDec, 2);
            const oldRepaidNum = scaleBigInt(BigInt(s.appliedRepaidUsdcRaw!), loanDec, 2);
            const deltaNet = newNetNum - (oldSwapNum - oldRepaidNum);
            const deltaPnl = Math.round((pos.realizedPnlUsdc + deltaNet) * 100) / 100;
            nextRealizedPnlUsdc = Math.abs(deltaPnl - fullFormulaPnl) <= 0.05 ? fullFormulaPnl : deltaPnl;
          } else {
            nextRealizedPnlUsdc = fullFormulaPnl;
          }

          updatedSnapshots.push({
            ...s,
            appliedWithdrawnApyRaw: allocWithdrawn.toString(),
            appliedSwapUsdcRaw: allocSwap.toString(),
            appliedRepaidUsdcRaw: allocRepaid.toString(),
          });

          const holdKey = `collateral_sale_hold:${pos.id}`;
          const currentHold = this.store.getMeta(holdKey);
          const oldEvidence = ctx as { withdrawnCollateralRaw?: string; collateralSpentRaw?: string | null } | null;
          const ownPendingReason = oldEvidence?.collateralSpentRaw === null && oldEvidence.withdrawnCollateralRaw === newWithdrawn.toString()
            ? collateralSaleIssue({ ...settlement, spent: null }) : null;
          const canRestore = !!ownPendingReason && currentHold === ownPendingReason && pos.attentionReason === ownPendingReason
            && pos.closeTxHash === latestTx.txHash && s.prevStatus !== 'attention' && !s.prevCollateralSaleHold;
          if (reorgHold) {
            if (!currentHold || canRestore) this.store.setMeta(holdKey, reorgHold);
            alertText = reorgHold;
          } else if (canRestore) {
            this.store.setMeta(holdKey, null);
            this.restoredSaleUnwinds.add(pos.id);
          }
          this.store.updatePosition({
            ...pos,
            ...(reorgHold ? { status: 'attention' as const,
              attentionReason: !canRestore && pos.status === 'attention' && pos.attentionReason ? pos.attentionReason : currentHold && !canRestore ? currentHold : reorgHold,
              closedAt: null }
              : canRestore ? { status: 'unwinding' as const, attentionReason: s.prevAttentionReason, closedAt: null } : {}),
            borrowSharesRaw: nextBorrowShares.toString(),
            closedCollateralApyRaw: nextClosed.toString(),
            repaidDebtUsdcRaw: nextRepaid.toString(),
            realizedPnlUsdc: nextRealizedPnlUsdc,
            updatedAt: nowMs,
          });
        }
        this.store.updateTx({ ...baseTxUpdate, contextJson: saleReceiptContext({ ...ctx, marketId: marketIdLower }, settlement, newBlockHash, updatedSnapshots),
          debtDeltaUsdc: -scaleBigInt(newRepaid, loanDec, 2), apyDelta: -scaleBigInt(newWithdrawn, APYX_DECIMALS.apyUsd, 6) });
        this.store.setMeta(`deloop_applied:${latestTx.id}`, JSON.stringify(updatedSnapshots));
        return;
      }

      if (latestTx.kind === 'operator_repay') {
        const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<OperatorRepayTxContext> : null;
        if (ctx?.isSelfCancel) {
          this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: 0 });
          return;
        }
        const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
        const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
        if (settlement?.kind !== 'operator_repay') return;
        const { assets: newRepaidAssets, shares: newRepaidShares } = settlement;
        const rawSnap = this.store.getMeta(`repay_applied:${latestTx.id}`);
        let snapshots: ReorgPositionSnapshot[] | null = null;
        if (rawSnap) {
          try {
            const parsed = JSON.parse(rawSnap) as unknown;
            if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
          } catch {
            snapshots = null;
          }
        }

        if (snapshots?.some(snapshot => {
          const pos = this.store.getPosition(snapshot.positionId);
          return !pos || !this.positionBelongsToMarket(pos, txVault, marketIdLower);
        })) {
          this.store.updateTx({ ...baseTxUpdate, error: '原持仓快照的金库或市场归属不明，需人工核对重组账本' });
          alertText = '循环贷原持仓快照的金库或市场归属不明，已保留仓位供人工核对';
          return;
        }

        const targetPosIds = new Set<string>();
        if (snapshots) {
          for (const s of snapshots) targetPosIds.add(s.positionId);
        }
        if (targetPosIds.size === 0) {
          for (const p of this.store.listActivePositions(latestTx.mode)) {
            if (this.positionBelongsToMarket(p, txVault, marketIdLower)) targetPosIds.add(p.id);
          }
        }
        const archived = this.archivedRepayPositions(txVault, marketIdLower);
        for (const p of archived.owned) targetPosIds.add(p.id);
        const higherConflicts = this.findHigherNonceTipConflicts(
          latestTx,
          txVault,
          targetPosIds,
          snapshots === null,
        );
        const allocationIssue = this.repaymentAllocationIssue(ctx, snapshots, archived, newRepaidAssets, newRepaidShares);
        if (allocationIssue) {
          this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2), error: allocationIssue });
          if (!this.store.getMeta(`repay_archived_review:${latestTx.id}`)) {
            this.store.setMeta(`repay_archived_review:${latestTx.id}`, JSON.stringify(archived));
          }
          this.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, allocationIssue);
          alertText = allocationIssue;
          return;
        }
        if (higherConflicts.length > 0 || this.hasReorgLedgerHold(targetPosIds, txVault, marketIdLower)) {
          this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2) });
          const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
          const conflictMsg = `operatorRepay 交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），已禁止用低 Nonce 前置快照覆盖仓位账本，仅同步交易回执并标记 attention 请人工核对`;
          this.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, conflictMsg);
          alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
          return;
        }

        if (!snapshots) {
          this.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2) });
          const warnMsg = `operatorRepay 交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber}，无法从新回执 logs 或前置快照完整重算还债账本，已标记 attention`;
          for (const pid of targetPosIds) {
            const pos = this.store.getPosition(pid);
            if (pos && pos.status !== 'closed') {
              this.store.updatePosition({ ...pos, status: 'attention', attentionReason: warnMsg, updatedAt: nowMs });
            }
          }
          alertText = `【Apyx 循环贷良性重组核验告警】${warnMsg}`;
          return;
        }

        this.store.updateTx({
          ...baseTxUpdate,
          debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2),
        });
        const allocations = repaymentAllocations(snapshots, newRepaidAssets, newRepaidShares);
        for (let i = 0; i < snapshots.length; i++) {
          const s = snapshots[i]!;
          const pos = this.store.getPosition(s.positionId);
          if (!pos) continue;
          const prevShares = BigInt(s.prevBorrowSharesRaw);
          const { assets: allocRepaid, shares: allocShares } = allocations[i]!;
          if (s.prevStatus === 'closed' && prevShares > 0n) {
            this.applyArchivedDebtRepay(pos, s, allocRepaid, allocShares, loanDec, nowMs);
            continue;
          }
          const remainingShares = prevShares > allocShares ? prevShares - allocShares : 0n;
          const basePnl = allocRepaid === 0n ? s.prevRealizedPnlUsdc
            : Math.round(((s.prevRealizedPnlUsdc ?? 0) - scaleBigInt(allocRepaid, loanDec, 2)) * 100) / 100;
          const reopenedDebt = pos.status === 'closed' && remainingShares > 0n;
          const reason = '良性重组后已结仓位仍有债务份额，须核对还款';
          this.store.updatePosition({
            ...pos,
            ...(reopenedDebt ? { status: 'attention' as const, closedAt: null, attentionReason: reason } : {}),
            borrowSharesRaw: remainingShares.toString(),
            repaidDebtUsdcRaw: (BigInt(s.prevRepaidDebtUsdcRaw) + allocRepaid).toString(),
            realizedPnlUsdc: pos.status === 'closed' && !reopenedDebt && s.prevStatus !== 'closed'
              ? Math.round(((basePnl ?? 0) - pos.equityUsdc + this.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100 : basePnl,
            updatedAt: nowMs,
          });
          if (reopenedDebt) alertText = reason;
          if (pos.status === 'unwinding' && prevShares > 0n && remainingShares === 0n) this.tryFinalizePosition(pos.id, false);
        }
        return;
      }

      this.store.updateTx(baseTxUpdate);
    });

    if (alertText) {
      this.onAlert?.('apyx-fault', alertText);
    }
    this.log(`交易 ${fresh.txHash.slice(0, 12)} 经历良性重组重入规范块 #${newBlockNumber}，已重解日志同步账本并继续追踪 finalized`);
    return true;
  }

  /**
   * P0-1：已过 deadlineBlock + 2 且不在内存池的短重组孤立提前安全保护（去重仅执行一次，绝不提前终态标 reverted/reorged）。
   */
  private async triggerEarlyReorgProtection(
    tx: FlashLoopTxRecord,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    const guardKey = `early_reorg_guard:${tx.id}`;
    if (this.store.getMeta(guardKey) === '1') return;
    this.store.setMeta(guardKey, '1');

    await this.triggerHalt(`【重组孤立】${reason}`, 'security');

    if (tx.kind === 'open' && tx.positionId) {
      const pos = this.store.getPosition(tx.positionId);
      if (pos && pos.status !== 'closed') {
        const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
        this.store.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: `开仓交易短重组孤立（已过截止块，待 finalized 终局确认），${cmp(netShort, '0') > 0 ? '正自动平清孤儿 Binance STRC 空单' : '请人工核对账本'}：${reason}`,
          updatedAt: this.now(),
        });
        if (cmp(netShort, '0') > 0) {
          const freshPos = this.store.getPosition(pos.id)!;
          const issue = this.hedger.accountIssue(freshPos);
          if (!issue) {
            const unwindRes = await this.hedger.unwindTo(
              freshPos.id,
              freshPos.hedgeQty,
              this.configState.config,
              signal,
              undefined,
              true,
            );
            const after = this.store.getPosition(freshPos.id);
            if (after) {
              this.store.updatePosition({
                ...after,
                status: 'attention',
                attentionReason: unwindRes.ok
                  ? `开仓短重组孤立：已自动平清孤儿 STRC 空单 ${unwindRes.filledQty}（继续追踪至 finalized 确认规范占号）`
                  : `开仓短重组孤立：自动平清孤儿空单失败（${unwindRes.attentionReason ?? '未知错误'}），请立即人工处理！`,
                updatedAt: this.now(),
              });
            }
          }
        }
      }
      return;
    }

    if (tx.kind === 'deloop' || tx.kind === 'operator_repay') {
      const targetIds = new Set<string>();
      if (tx.positionId) targetIds.add(tx.positionId);
      const snapKey = tx.kind === 'deloop' ? `deloop_applied:${tx.id}` : `repay_applied:${tx.id}`;
      const rawSnap = this.store.getMeta(snapKey);
      if (rawSnap) {
        try {
          const snaps = JSON.parse(rawSnap) as ReorgPositionSnapshot[];
          for (const s of snaps) targetIds.add(s.positionId);
        } catch {
          // ignore
        }
      }
      if (tx.kind === 'deloop' && tx.contextJson) {
        try {
          const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
          if (Array.isArray(ctx.targetPositionIds)) {
            for (const pid of ctx.targetPositionIds) targetIds.add(pid);
          }
        } catch {
          // ignore
        }
      }
      for (const pid of targetIds) {
        const pos = this.store.getPosition(pid);
        if (pos) {
          this.store.updatePosition({
            ...pos,
            status: 'attention',
            attentionReason: `${tx.kind === 'deloop' ? '平仓' : 'operatorRepay'} 交易短重组孤立（待 finalized 确认后自动回滚本地账本）：${reason}`,
            updatedAt: this.now(),
          });
        }
      }
    }
  }

  private async handleReorgedTx(
    tx: FlashLoopTxRecord,
    outcome: 'reverted' | 'replaced',
    finalizedBlockHash: string | null,
    replacementTxHash: string | null,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    const nowMs = this.now();
    const haltReasonText = `【重组孤立】${reason}`;
    let orphanOpenUnwind: { positionId: string; netShort: string } | null = null;
    let applied = false;
    let skipSecurityHaltInfo: { txKind: FlashLoopTxRecord['kind']; txHash: string; nonce: number; replacementHash: string; replacementKind: string } | null = null;

    // P2：将 fl_txs 标记 reorged、账本回滚（open/deloop/operator_repay）、前置快照清理与安全熔断落盘合并进单一原子 SQLite 事务，
    // 彻底消除中途崩溃导致「交易已标 reorged 但仓位账本未回滚」的撕裂窗口！
    this.store.tx(() => {
      const latest = this.store.getTx(tx.id);
      if (!latest || latest.finalityState === 'reorged') return;
      const normRepHash = replacementTxHash ? replacementTxHash.toLowerCase() : null;

      let isSelfCancelRepay = false;
      if (latest.kind === 'operator_repay' && latest.contextJson) {
        try {
          const parsedCtx = JSON.parse(latest.contextJson) as Partial<OperatorRepayTxContext>;
          isSelfCancelRepay = parsedCtx.isSelfCancel === true;
        } catch {
          isSelfCancelRepay = false;
        }
      }
      const isEmergencyPause = latest.kind === 'emergency_pause';

      let replacedByOwnSameNonceTx: FlashLoopTxRecord | null = null;
      if ((isSelfCancelRepay || isEmergencyPause) && outcome === 'replaced' && normRepHash && latest.walletAddress && latest.operatorAddress) {
        const repTx = this.store.getTxByHash(normRepHash);
        if (
          repTx
          && repTx.id !== latest.id
          && repTx.mode === latest.mode
          && repTx.nonce === latest.nonce
          && repTx.walletAddress
          && repTx.operatorAddress
          && lower(repTx.walletAddress) === lower(latest.walletAddress)
          && lower(repTx.operatorAddress) === lower(latest.operatorAddress)
          && (!isEmergencyPause || (
            repTx.kind === 'emergency_pause'
            && repTx.status !== 'reverted'
            && repTx.status !== 'rejected'
            && repTx.status !== 'dropped'
          ))
        ) {
          replacedByOwnSameNonceTx = repTx;
        }
      }

      this.store.updateTx({
        ...latest,
        status: outcome,
        finalityState: 'reorged',
        finalizedBlockHash,
        replacementTxHash: normRepHash,
        error: reason,
        updatedAt: nowMs,
      });
      this.store.setMeta(`early_reorg_guard:${latest.id}`, null);

      if (isSelfCancelRepay || (isEmergencyPause && replacedByOwnSameNonceTx)) {
        if (replacedByOwnSameNonceTx) {
          skipSecurityHaltInfo = {
            txKind: latest.kind,
            txHash: latest.txHash,
            nonce: latest.nonce,
            replacementHash: replacedByOwnSameNonceTx.txHash,
            replacementKind: replacedByOwnSameNonceTx.kind,
          };
        } else {
          this.store.setMeta('halt_reason', haltReasonText);
          this.store.setMeta('halt_kind', 'security');
          const prevHaltMode = this.store.getMeta('halt_mode');
          this.store.setMeta('halt_mode', this.mode === 'live' || prevHaltMode === 'live' ? 'live' : 'observe');
          this.store.clearRuntimeIntent();
        }
        applied = true;
        return;
      }

      this.store.setMeta('halt_reason', haltReasonText);
      this.store.setMeta('halt_kind', 'security');
      const prevHaltMode = this.store.getMeta('halt_mode');
      this.store.setMeta('halt_mode', this.mode === 'live' || prevHaltMode === 'live' ? 'live' : 'observe');
      this.store.clearRuntimeIntent();

      if (latest.kind === 'deloop' || latest.kind === 'operator_repay') {
        const vault = latest.walletAddress ?? this.vaultAddress() ?? '';
        const ctx = latest.contextJson ? JSON.parse(latest.contextJson) as Partial<DeLoopTxContext> : null;
        const market = ctx?.marketId ?? this.activeMarketMeta('live').marketIdLower;
        const targetIds = new Set(ctx?.targetPositionIds ?? []);
        if (latest.positionId) targetIds.add(latest.positionId);
        const snapshot = this.store.getMeta(`${latest.kind === 'deloop' ? 'deloop' : 'repay'}_applied:${latest.id}`);
        if (snapshot) {
          try {
            const rows: unknown = JSON.parse(snapshot);
            if (Array.isArray(rows)) for (const row of rows) if (typeof row?.positionId === 'string') targetIds.add(row.positionId);
          } catch { /* Legacy or malformed snapshots cannot establish a narrower scope. */ }
        }
        const wholeVault = targetIds.size === 0;
        if (wholeVault) {
          for (const pos of this.store.listActivePositions(latest.mode)) {
            if (this.positionBelongsToMarket(pos, vault, market)) targetIds.add(pos.id);
          }
        }
        const conflicts = this.findHigherNonceTipConflicts(latest, lower(vault), targetIds, wholeVault);
        const alreadyHeld = this.hasReorgLedgerHold(targetIds, vault, market);
        if (conflicts.length || alreadyHeld) {
          const reason = `交易 ${latest.txHash.slice(0, 12)} 重组孤立，同仓另有已确认写入或未核清的重组账目；保留还款、份额、盈亏及执行快照供人工核对`;
          this.retainReorgConflict(latest, vault, market, targetIds, conflicts, reason);
          applied = true;
          return;
        }
      }

      if (latest.kind === 'open' && latest.positionId) {
        const pos = this.store.getPosition(latest.positionId);
        if (pos && pos.status !== 'closed') {
          const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
          // P0-1：开仓被 finalized 否定后链上无抵押/无债务，置齐 closedCollateralApyRaw 与 borrowSharesRaw='0'，防止守恒对账误报外部强平
          this.store.updatePosition({
            ...pos,
            status: 'attention',
            closedCollateralApyRaw: pos.collateralApyRaw,
            borrowSharesRaw: '0',
            attentionReason: `开仓交易遭遇链上重组孤立（finalized 已确认 ${outcome}），${cmp(netShort, '0') > 0 ? '正自动平清孤儿 Binance STRC 空单' : '已清零本地抵押/债务份额，请人工核对后归档'}：${reason}`,
            updatedAt: nowMs,
          });
          if (cmp(netShort, '0') > 0) {
            orphanOpenUnwind = { positionId: pos.id, netShort };
          }
        }
      } else if (latest.kind === 'deloop') {
        const snapKey = `deloop_applied:${latest.id}`;
        const rawSnap = this.store.getMeta(snapKey);
        let snapshots: ReorgPositionSnapshot[] | null = null;
        if (rawSnap) {
          try {
            const parsed = JSON.parse(rawSnap) as unknown;
            if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
          } catch {
            snapshots = null;
          }
        }
        const market = latest.contextJson ? (JSON.parse(latest.contextJson) as Partial<DeLoopTxContext>).marketId : null;
        const txMarket = market ?? this.activeMarketMeta('live').marketIdLower;
        if (snapshots && snapshots.length > 0) {
          for (const snap of snapshots) {
            const pos = this.store.getPosition(snap.positionId);
            if (!pos || !this.positionBelongsToMarket(pos, latest.walletAddress ?? this.vaultAddress() ?? '', txMarket)) continue;
            this.store.setMeta(`collateral_sale_hold:${pos.id}`, snap.prevCollateralSaleHold ?? null);
            this.store.updatePosition({
              ...pos,
              status: 'attention',
              closedCollateralApyRaw: snap.prevClosedCollateralApyRaw,
              repaidDebtUsdcRaw: snap.prevRepaidDebtUsdcRaw,
              borrowSharesRaw: snap.prevBorrowSharesRaw,
              closeTxHash: snap.prevCloseTxHash,
              realizedPnlUsdc: snap.prevRealizedPnlUsdc,
              closedAt: snap.prevClosedAt,
              attentionReason: `平仓交易遭遇链上重组孤立，已回滚本地平仓账本（可能已平空单但链上抵押未撤），请立即人工核对：${reason}`,
              updatedAt: nowMs,
            });
          }
          this.store.setMeta(snapKey, null);
        } else {
          // A signed cap is not a prior position snapshot. Keep the last ledger and its hedge until the missing allocation is reconciled.
          const ctx = latest.contextJson ? JSON.parse(latest.contextJson) as Partial<DeLoopTxContext> : null;
          const market = ctx?.marketId ?? this.activeMarketMeta('live').marketIdLower;
          const vault = latest.walletAddress ?? this.vaultAddress() ?? '';
          const ids = new Set(ctx?.targetPositionIds ?? []);
          if (latest.positionId) ids.add(latest.positionId);
          if (ids.size === 0) for (const pos of this.store.listActivePositions('live')) ids.add(pos.id);
          for (const pid of ids) {
            const pos = this.store.getPosition(pid);
            if (!pos || !this.positionBelongsToMarket(pos, vault, market)) continue;
            const hold = `平仓交易遭遇链上重组孤立且缺少执行前快照，请核对抵押、债务和 STRC 对冲：${reason}`;
            this.store.setMeta(`collateral_sale_hold:${pid}`, hold);
            this.store.updatePosition({ ...pos, status: 'attention', closedAt: null, attentionReason: hold, updatedAt: nowMs });
          }
        }
      } else if (latest.kind === 'operator_repay') {
        const snapKey = `repay_applied:${latest.id}`;
        const rawSnap = this.store.getMeta(snapKey);
        let snapshots: ReorgPositionSnapshot[] | null = null;
        if (rawSnap) {
          try {
            const parsed = JSON.parse(rawSnap) as unknown;
            if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
          } catch {
            snapshots = null;
          }
        }
        const market = latest.contextJson ? (JSON.parse(latest.contextJson) as Partial<OperatorRepayTxContext>).marketId : null;
        const txMarket = market ?? this.activeMarketMeta('live').marketIdLower;
        if (snapshots && snapshots.length > 0) {
          for (const snap of snapshots) {
            const pos = this.store.getPosition(snap.positionId);
            if (!pos || !this.positionBelongsToMarket(pos, latest.walletAddress ?? this.vaultAddress() ?? '', txMarket)) continue;
            this.store.updatePosition({
              ...pos,
              status: 'attention',
              borrowSharesRaw: snap.prevBorrowSharesRaw,
              repaidDebtUsdcRaw: snap.prevRepaidDebtUsdcRaw,
              realizedPnlUsdc: snap.prevRealizedPnlUsdc,
              closedAt: snap.prevClosedAt ?? null,
              attentionReason: `operatorRepay 交易遭遇链上重组孤立，已回滚本地还债账本，请人工核对：${reason}`,
              updatedAt: nowMs,
            });
          }
          if (snapshots.some(s => s.prevStatus === 'closed' && BigInt(s.prevBorrowSharesRaw) > 0n)) {
            this.retainReorgConflict(latest, latest.walletAddress ?? this.vaultAddress() ?? '', txMarket,
              new Set(snapshots.map(s => s.positionId)), [], '历史归档仓的还款已重组孤立；原净盈亏与执行快照已保留，请核对债务份额');
          } else this.store.setMeta(snapKey, null);
        } else {
          const vaultAddr = latest.walletAddress ? lower(latest.walletAddress) : null;
          for (const pos of this.store.listActivePositions('live')) {
            if (!this.positionBelongsToMarket(pos, vaultAddr ?? '', txMarket)) continue;
            this.store.updatePosition({
              ...pos,
              status: 'attention',
              attentionReason: `operatorRepay 交易遭遇链上重组孤立，请人工核对本地借债账本：${reason}`,
              updatedAt: nowMs,
            });
          }
        }
      }
      applied = true;
    });

    if (!applied) return;

    if (skipSecurityHaltInfo) {
      const info = skipSecurityHaltInfo as { txKind: FlashLoopTxRecord['kind']; txHash: string; nonce: number; replacementHash: string; replacementKind: string };
      const label = info.txKind === 'emergency_pause' ? '伴生应急急停交易' : '伴生自转取消交易';
      this.log(
        `${label} ${info.txHash.slice(0, 12)}（Nonce #${info.nonce}）在重组后已被本库同 Nonce 己方交易 ${info.replacementHash.slice(0, 12)}（${info.replacementKind}）替代，不改标仓位且不触发安全熔断`,
      );
      return;
    }

    await this.triggerHalt(haltReasonText, 'security');

    try {
      const openUnwind = orphanOpenUnwind as { positionId: string; netShort: string } | null;
      if (openUnwind && cmp(openUnwind.netShort, '0') > 0) {
        const freshPos = this.store.getPosition(openUnwind.positionId);
        if (freshPos) {
          const issue = this.hedger.accountIssue(freshPos);
          if (!issue) {
            const unwindRes = await this.hedger.unwindTo(
              freshPos.id,
              freshPos.hedgeQty,
              this.configState.config,
              signal,
              undefined,
              true,
            );
            const after = this.store.getPosition(freshPos.id);
            if (after) {
              this.store.updatePosition({
                ...after,
                status: 'attention',
                closedCollateralApyRaw: after.collateralApyRaw,
                borrowSharesRaw: '0',
                attentionReason: unwindRes.ok
                  ? `开仓重组孤立：已自动平清孤儿 STRC 空单 ${unwindRes.filledQty}，请核对后人工归档`
                  : `开仓重组孤立：自动平清孤儿空单失败（${unwindRes.attentionReason ?? '未知错误'}），请立即人工处理！`,
                updatedAt: this.now(),
              });
            }
          }
        }
      }
    } finally {
      // 重组账本回滚完成后强制刷新链上仓位（避免同一拍 maintenanceTick 后续守恒对账误用重组前的旧 onchainStatus）
      if (this.wallet && !this.closed && !signal.aborted) {
        const refreshed = await this.refreshWalletOnchainState(signal, true).catch(() => false);
        if (!refreshed) this.onchainStatus = null;
      }
    }
  }

  /**
   * P0-2 + P1-4 + P2：链上-本地抵押/债务守恒对账器（自动发现 Morpho 外部强平——含首次或二次级联强平——立即自动平清对应 Binance STRCUSDT 裸空并告警）。
   * 将在途链上减仓（pending deloop）与未终局短重组开仓核算与异常抵押减少精确分离，绝不因存在未终局交易或未结 Binance 对冲单而盲目跳过外部强平检测！
   */
  private async reconcileOnchainPositionConservation(signal: AbortSignal): Promise<void> {
    if (!this.wallet || this.closed || this.draining || signal.aborted) return;
    const oc = this.onchainStatus;
    const ps = oc?.positionState ?? null;
    if (!oc || !ps || !oc.codeVerified || oc.error || this.onchainError) return;
    const vaultAddr = flashLoopVaultAddress(this.wallet);
    const opAddr = flashLoopOperatorAddress(this.wallet);

    // 识别两类应暂排除的 open 交易：
    // 1) L054：链上读节点滞后于 open 交易确认块号（tx.blockNumber > oc.blockNumber，覆盖 tip_confirmed 与刚晋升 finalized），绝不能用旧块 B-1 的零抵押误判块 B 新仓被强平；
    // 2) 处于链尖重组孤立或探测失败的 tip_confirmed open 交易，其抵押消失由 runReconcileTipConfirmedFinality 专项处置。
    const tipTxs = this.store.listTipConfirmedTxs('live', vaultAddr, opAddr);
    const activeMarket = this.activeMarketMeta('live').marketIdLower;
    // 同一市场只提供聚合抵押量。变更中的撤押回执到齐前，余额下降不能归为外部强平。
    if (tipTxs.some(tx => {
      if (tx.kind !== 'deloop' || !(unverifiedTip(tx) || this.tipProbeFailedTxIds.has(tx.id) || this.tipOrphanedTxIds.has(tx.id))) return false;
      const market = this.recordedTxMarket(tx);
      return !market || market === activeMarket;
    })) return;
    const newerConfirmedOpens = this.store.listConfirmedOpenTxsAfterBlock('live', vaultAddr, opAddr, oc.blockNumber);
    const excludedTipOpenHashes = new Set<string>();
    const excludedTipOpenPosIds = new Set<string>();
    for (const tx of tipTxs) {
      const staleSnapshotForOpen = tx.blockNumber !== null && oc.blockNumber < tx.blockNumber;
      if (tx.kind === 'open' && (staleSnapshotForOpen || this.tipOrphanedTxIds.has(tx.id) || this.tipProbeFailedTxIds.has(tx.id))) {
        excludedTipOpenHashes.add(tx.txHash.toLowerCase());
        if (tx.positionId) excludedTipOpenPosIds.add(tx.positionId);
      }
    }
    for (const tx of newerConfirmedOpens) {
      excludedTipOpenHashes.add(tx.txHash.toLowerCase());
      if (tx.positionId) excludedTipOpenPosIds.add(tx.positionId);
    }

    // P1-4 + P2-3：纳入已确认且非滞后/孤立的 hedging 仓位以及仍有剩余抵押的 attention 活跃仓位，
    // 防止在途对冲阶段被强平漏检或首次部分强平转 attention 后遗漏二次级联强平；
    // 开仓重组孤立的 attention 仓位已由 handleReorgedTx 置齐 closedCollateralApyRaw=collateralApyRaw，不会触发假阳性
    const active = this.store.listActivePositions('live').filter(
      p => p.vaultAddress
        && this.positionBelongsToMarket(p, vaultAddr, activeMarket)
        && (p.status === 'hedging' || p.status === 'hedged' || p.status === 'unwinding' || p.status === 'attention')
        && BigInt(p.collateralApyRaw) > BigInt(p.closedCollateralApyRaw)
        && !excludedTipOpenPosIds.has(p.id)
        && (!p.openTxHash || !excludedTipOpenHashes.has(p.openTxHash.toLowerCase())),
    );
    if (active.length === 0) return;

    const remCols = active.map(p => {
      const col = BigInt(p.collateralApyRaw);
      const closed = BigInt(p.closedCollateralApyRaw);
      return col > closed ? col - closed : 0n;
    });
    const localTotalRemCol = remCols.reduce((a, b) => a + b, 0n);
    if (localTotalRemCol <= COLLATERAL_RECONCILE_DUST_RAW) return;

    // 仅扣除「尚未记账但在途、可能已在最新块撤押」的 pending deloop 最大撤押量；
    // pending open / operator_repay / emergency_pause、规范 tip_confirmed 交易及 Binance 未结对冲单均不会减少 Morpho 链上抵押，绝不屏蔽强平检测！
    const pendingExecTxs = this.store.listPendingExecTxs('live', vaultAddr, opAddr);
    // 同一 nonce 的多笔在途 deloop（截止块过期后的同 nonce 接手）最多只有一笔上链：按 nonce 只取撤押量最大的一笔。
    const perNonceDeloopCol = new Map<number, bigint>();
    let inFlightDeloopCol = 0n;
    for (const ptx of pendingExecTxs) {
      if (ptx.kind !== 'deloop') continue;
      let parsedCol: bigint | null = null;
      let isCloseAll = false;
      if (ptx.contextJson) {
        try {
          const ctx = JSON.parse(ptx.contextJson) as Partial<DeLoopTxContext>;
          if (ctx.closeAll) isCloseAll = true;
          if (typeof ctx.withdrawApyRaw === 'string' && /^\d+$/.test(ctx.withdrawApyRaw)) {
            parsedCol = BigInt(ctx.withdrawApyRaw);
          }
        } catch {
          parsedCol = null;
        }
      }
      if (isCloseAll) {
        inFlightDeloopCol = localTotalRemCol;
        perNonceDeloopCol.clear();
        break;
      }
      let txCol = 0n;
      if (parsedCol !== null && parsedCol > 0n) {
        txCol = parsedCol;
      } else {
        // 缺少精确 withdrawApyRaw 时仅对目标持仓做保守扣减
        for (let i = 0; i < active.length; i++) {
          if (this.deloopTxTargetsPosition(ptx, active[i]!.id)) {
            txCol += remCols[i]!;
          }
        }
      }
      const prevCol = perNonceDeloopCol.get(ptx.nonce) ?? 0n;
      if (txCol > prevCol) perNonceDeloopCol.set(ptx.nonce, txCol);
    }
    for (const col of perNonceDeloopCol.values()) inFlightDeloopCol += col;
    const expectedMinOnchainCol = localTotalRemCol > inFlightDeloopCol ? localTotalRemCol - inFlightDeloopCol : 0n;
    if (expectedMinOnchainCol <= COLLATERAL_RECONCILE_DUST_RAW) return;
    if (ps.collateral + COLLATERAL_RECONCILE_DUST_RAW >= expectedMinOnchainCol) return;

    // 检测到 Morpho 链上抵押突降/归零（超过任何在途 deloop 可解释范围的外部强平或冷钱包链上抽押）！
    const missingCol = expectedMinOnchainCol - ps.collateral;
    const missingNum = scaleBigInt(missingCol, APYX_DECIMALS.apyUsd, 4);
    const onchainNum = scaleBigInt(ps.collateral, APYX_DECIMALS.apyUsd, 4);
    const localNum = scaleBigInt(expectedMinOnchainCol, APYX_DECIMALS.apyUsd, 4);
    const reason = `检测到 Morpho 链上抵押异常减少 ${missingNum} apyUSD（本地应剩 ${localNum}，链上实剩 ${onchainNum}，疑似 Morpho 外部强平），已触发安全熔断并自动平清对应 STRC 裸空`;

    const plannedUnwinds: Array<{ positionId: string; target: string }> = [];
    const nowMs = this.now();
    let allocated = 0n;
    const localTotalShares = active.reduce((sum, p) => sum + BigInt(p.borrowSharesRaw), 0n);
    const shouldAlignSharesToOnchain = inFlightDeloopCol === 0n && localTotalShares > ps.borrowShares;
    this.store.tx(() => {
      const nextClosedList: bigint[] = [];
      const remAfterList: bigint[] = [];
      for (let i = 0; i < active.length; i++) {
        const p = active[i]!;
        const rem = remCols[i]!;
        const isLast = i === active.length - 1;
        const deltaMissing = rem <= 0n
          ? 0n
          : (isLast
            ? (missingCol - allocated > rem ? rem : missingCol - allocated)
            : (missingCol * rem) / localTotalRemCol);
        allocated += deltaMissing;
        const posCol = BigInt(p.collateralApyRaw);
        const prevClosed = BigInt(p.closedCollateralApyRaw);
        const nextClosed = (ps.collateral === 0n && inFlightDeloopCol === 0n)
          ? posCol
          : (prevClosed + deltaMissing > posCol ? posCol : prevClosed + deltaMissing);
        nextClosedList.push(nextClosed);
        remAfterList.push(posCol > nextClosed ? posCol - nextClosed : 0n);
      }
      const totalRemAfter = remAfterList.reduce((a, b) => a + b, 0n);
      let allocatedRemainingShares = 0n;
      const survivingIndices = active
        .map((_, idx) => idx)
        .filter(idx => remAfterList[idx]! > 0n && BigInt(active[idx]!.borrowSharesRaw) > 0n);
      const lastSurvivingIdx = survivingIndices.length > 0 ? survivingIndices[survivingIndices.length - 1]! : -1;

      for (let i = 0; i < active.length; i++) {
        const p = active[i]!;
        const rem = remCols[i]!;
        if (rem <= 0n) continue;
        const nextClosed = nextClosedList[i]!;
        const remAfter = remAfterList[i]!;
        const prevShares = BigInt(p.borrowSharesRaw);

        // P2-3：部分外部强平时同步按链上剩余 borrowShares / 剩余抵押比例校正本地 borrowSharesRaw，防止后续平仓/对账债务份额虚高
        let nextBorrowShares: bigint;
        if (remAfter === 0n || (inFlightDeloopCol === 0n && ps.borrowShares === 0n)) {
          nextBorrowShares = 0n;
        } else if (shouldAlignSharesToOnchain) {
          if (i === lastSurvivingIdx) {
            const remTarget = ps.borrowShares > allocatedRemainingShares ? ps.borrowShares - allocatedRemainingShares : 0n;
            nextBorrowShares = remTarget > prevShares ? prevShares : remTarget;
          } else {
            const prop = totalRemAfter > 0n
              ? (ps.borrowShares * remAfter) / totalRemAfter
              : (localTotalShares > 0n ? (ps.borrowShares * prevShares) / localTotalShares : 0n);
            nextBorrowShares = prop > prevShares ? prevShares : prop;
          }
          allocatedRemainingShares += nextBorrowShares;
        } else {
          nextBorrowShares = rem > 0n ? (prevShares * remAfter) / rem : 0n;
        }

        const target = cumulativeUnwindForCollateral(p, nextClosed);
        this.store.updatePosition({
          ...p,
          status: 'attention',
          closedCollateralApyRaw: nextClosed.toString(),
          borrowSharesRaw: nextBorrowShares.toString(),
          attentionReason: reason,
          updatedAt: nowMs,
        });
        if (cmp(target, p.unwoundHedgeQty) > 0) {
          plannedUnwinds.push({ positionId: p.id, target });
        }
      }
    });

    await this.triggerHalt(reason, 'security');

    for (const item of plannedUnwinds) {
      if (signal.aborted) break;
      const pos = this.store.getPosition(item.positionId);
      if (!pos) continue;
      const issue = this.hedger.accountIssue(pos);
      if (issue) {
        this.log(`外部强平自动平空因账户校验失败跳过（持仓 ${pos.id.slice(0, 8)}）：${issue}`);
        continue;
      }
      await this.hedger.unwindTo(pos.id, item.target, this.configState.config, signal, undefined, true);
    }
  }

  private recordedTxMarket(tx: FlashLoopTxRecord): string | undefined {
    try {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as { marketId?: string } : null;
      const pos = !ctx?.marketId && tx.positionId ? this.store.getPosition(tx.positionId) : null;
      return (ctx?.marketId ?? pos?.marketId)?.toLowerCase();
    } catch { return undefined; }
  }

  private positionBelongsToMarket(pos: FlashLoopPositionRecord, vault: string, marketId: string): boolean {
    const origin = !pos.vaultAddress && pos.openTxHash ? this.store.getTxByHash(pos.openTxHash) : null;
    const address = pos.vaultAddress ?? origin?.walletAddress;
    const market = pos.marketId ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc').marketId;
    return !!address && lower(address) === lower(vault) && lower(market) === lower(marketId);
  }

  private archivedRepayPositions(vault: string, marketId: string): { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] } {
    const owned: FlashLoopPositionRecord[] = [], unbound: FlashLoopPositionRecord[] = [];
    for (const pos of this.store.listArchivedLiveDebt()) {
      const market = pos.marketId ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc').marketId;
      if (lower(market) !== lower(marketId)) continue;
      const origin = !pos.vaultAddress && pos.openTxHash ? this.store.getTxByHash(pos.openTxHash) : null;
      const address = pos.vaultAddress ?? origin?.walletAddress;
      if (!address) unbound.push(pos);
      else if (lower(address) === lower(vault)) owned.push(pos);
    }
    return { owned, unbound };
  }

  private repaymentAllocationIssue(
    ctx: Partial<OperatorRepayTxContext> | null, snapshots: ReorgPositionSnapshot[] | null,
    archived: { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] }, paid: bigint, burned: bigint,
  ): string | null {
    const legacy = snapshots?.filter(s => s.prevStatus === 'closed' && BigInt(s.prevBorrowSharesRaw) > 0n) ?? [];
    const total = snapshots?.reduce((sum, s) => sum + BigInt(s.prevBorrowSharesRaw), 0n) ?? 0n;
    if (total === 0n && (paid > 0n || burned > 0n)) return '本次规范还款有到账金额或已烧份额，找不到对应仓位的借款份额；保留原账与回执，请人工核对';
    if (burned > total) return '本次规范回执已烧份额超过仓位合计份额；保留原账与还款回执，请人工核对';
    const sharesMatch = typeof ctx?.preBorrowSharesRaw === 'string' && /^\d+$/.test(ctx.preBorrowSharesRaw)
      && BigInt(ctx.preBorrowSharesRaw) === total;
    if (ctx?.preBorrowSharesRaw != null && !sharesMatch) return '交易前链上总份额与本市场仓位账不一致，保留原账与规范还款回执，请人工核对';
    if (archived.unbound.length && !sharesMatch) return '历史归档残债的原金库和本次还款份额未核齐，保留原账与规范回执，请人工核对';
    if (!legacy.length && !archived.owned.length) return null;
    if (archived.owned.some(pos => !legacy.some(s => s.positionId === pos.id)) || !sharesMatch || burned === 0n) {
      return '历史已归档仓仍有债务份额，交易前链上总份额、存量仓分摊或本次还款未能核齐；原账及规范还款回执已保留，请人工核对';
    }
    for (const s of legacy) {
      const pos = this.store.getPosition(s.positionId);
      if (!pos || !Number.isFinite(s.prevRealizedPnlUsdc) || s.prevClosedAt == null || s.prevAttentionReason
        || BigInt(s.prevClosedCollateralApyRaw) !== BigInt(pos.collateralApyRaw)
        || !isZero(sub(pos.hedgeQty, pos.unwoundHedgeQty))
        || (!isZero(pos.unwoundHedgeQty) && ![pos.hedgeAvgPrice, pos.unwindAvgPrice].every(p => p && Number(p) > 0 && Number.isFinite(Number(p))))) {
        return '历史已归档仓的净盈亏、撤押或已平对冲无法核实；原账及规范还款回执已保留，请人工核对';
      }
    }
    return null;
  }

  private applyArchivedDebtRepay(
    pos: FlashLoopPositionRecord, before: ReorgPositionSnapshot, paid: bigint, burned: bigint, decimals: number, now: number,
  ): void {
    const remaining = BigInt(before.prevBorrowSharesRaw) - burned;
    const netPnl = Math.round((before.prevRealizedPnlUsdc! - scaleBigInt(paid, decimals, 2)) * 100) / 100;
    const otherAttention = pos.status === 'attention' && !!pos.attentionReason;
    const complete = remaining === 0n && !otherAttention;
    // An archived row stores final net PnL. Restore the open-row basis once if debt remains.
    const pnl = complete ? netPnl : Math.round((netPnl + pos.equityUsdc - this.computeHedgePnlUsdc(pos) + pos.hedgeFeeUsdc) * 100) / 100;
    this.store.updatePosition({ ...pos, borrowSharesRaw: remaining.toString(),
      repaidDebtUsdcRaw: (BigInt(before.prevRepaidDebtUsdcRaw) + paid).toString(), realizedPnlUsdc: pnl,
      status: otherAttention ? 'attention' : complete ? 'closed' : 'unwinding',
      closedAt: complete ? now : null, updatedAt: now });
  }

  private deferLoopEvidence(tx: FlashLoopTxRecord, proof: LoopSettlement | null, blockNumber: number, blockHash: string): void {
    const current = this.store.getTx(tx.id);
    if (!current || current.finalityState === 'finalized' || current.finalityState === 'reorged') return;
    const ctx = current.contextJson ? JSON.parse(current.contextJson) : {};
    const partial = proof?.kind === 'deloop' ? {
      withdrawnCollateralRaw: proof.withdrawn.toString(), repaidAssetsRaw: proof.assets.toString(),
      repaidSharesRaw: proof.shares.toString(), proceedsRaw: proof.proceeds.toString(),
    } : {};
    const candidate = ctx.pendingReceipt?.blockHash === blockHash ? ctx.pendingReceipt : {};
    const pos = current.kind === 'open' && current.finalityState === 'tip_confirmed'
      ? (current.positionId ? this.store.getPosition(current.positionId) : this.store.getPositionByOpenTxHash(current.txHash)) : null;
    const suspendHedge = pos?.status === 'hedged' && !pos.attentionReason;
    const openHedgeHoldPositionId = ctx.pendingReceipt?.openHedgeHoldPositionId ?? (suspendHedge ? pos.id : undefined);
    const openHedgeQty = ctx.pendingReceipt?.openHedgeQty ?? (suspendHedge ? pos.hedgeQty : undefined);
    const openUnwoundHedgeQty = ctx.pendingReceipt?.openUnwoundHedgeQty ?? (suspendHedge ? pos.unwoundHedgeQty : undefined);
    const contextJson = JSON.stringify({ ...ctx, pendingReceipt: { ...candidate, blockNumber, blockHash, ...partial,
      openHedgeHoldPositionId, openHedgeQty, openUnwoundHedgeQty } });
    if (current.error === pendingLoopEvidence && current.contextJson === contextJson) return;
    this.store.tx(() => {
      this.store.updateTx({ ...current, contextJson, error: pendingLoopEvidence, updatedAt: this.now() });
      if (suspendHedge) this.store.updatePosition({ ...pos, status: 'attention', attentionReason: pendingLoopEvidence, updatedAt: this.now() });
    });
    if (current.error !== pendingLoopEvidence) this.onAlert?.('apyx-fault', pendingLoopEvidence);
  }

  private settlementFor(tx: FlashLoopTxRecord, receipt: RpcTxReceipt): LoopSettlement | null {
    if (tx.kind !== 'open' && tx.kind !== 'operator_repay' && tx.kind !== 'deloop') return null;
    const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as Partial<OpenTxContext> : null;
    return decodeLoopSettlement(receipt, tx.kind, tx.walletAddress ?? this.vaultAddress() ?? '',
      tx.operatorAddress ?? this.operatorAddress() ?? '', ctx?.marketId ?? this.activeMarketMeta('live').marketIdLower, ctx?.routerAddress, ctx?.flashAmountUsdcRaw);
  }

  private async handleConfirmedTx(
    tx: FlashLoopTxRecord,
    receipt: RpcTxReceipt,
    blockNumber: number,
    blockHash: string,
    gasUsed: bigint | null,
    effectiveGasPrice: bigint | null,
    feeEth: number | null,
    rpc: RpcClient,
    signal: AbortSignal,
    initialFinality: FlashLoopTxFinalityState = 'tip_confirmed',
    finalizedBlockHash: string | null = null,
  ): Promise<void> {
    const nowMs = this.now();
    const sender = tx.operatorAddress ?? this.operatorAddress() ?? '';
    if (!matchesLoopReceipt(receipt, tx.txHash, sender)) return;
    const isPositionTx = needsLoopSettlement(tx);
    let settlement = this.settlementFor(tx, receipt);
    if (isPositionTx && !completeSettlement(settlement)) {
      // Some providers index the transaction receipt and the block's full receipts at different times.
      const canonical = await this.fetchCanonicalConfirmedReceipt(rpc, tx.txHash, sender, { blockNumber, blockHash },
        r => completeSettlement(this.settlementFor(tx, r)));
      if (canonical.fromRpc) settlement = this.settlementFor(tx, canonical.receipt);
      if (!completeSettlement(settlement)) {
        this.deferLoopEvidence(tx, settlement, blockNumber, blockHash);
        return;
      }
    }
    await this.refreshWalletOnchainState(signal, true, blockNumber);
    const vaultAddr = tx.walletAddress ?? this.vaultAddress() ?? '';

    if (tx.kind === 'open') {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as OpenTxContext : null;
      const marketMeta = this.activeMarketMeta('live');
      const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'open') return;
      const { equity: equityRaw, collateral: colDelta, debt: debtDelta, shares: sharesDelta } = settlement;
      const equityNum = scaleBigInt(equityRaw, loanDec, 2);
      const debtNum = scaleBigInt(debtDelta, loanDec, 2);
      const colNum = scaleBigInt(colDelta, APYX_DECIMALS.apyUsd, 6);
      const entryPriceUsdc = colNum > 0 ? Math.round(((equityNum + debtNum) / colNum) * 1e6) / 1e6 : 0;
      const enableHedge = ctx ? ctx.enableBinanceHedge : this.hedgeActiveForCurrentConfig('live');
      const posBinanceAccountKey = ctx?.binanceAccountKey ?? (enableHedge ? hedgeAccountKey(this.binanceBinding) : null);
      const onchainVaultRate18 = this.onchainStatus?.vaultRate18 && BigInt(this.onchainStatus.vaultRate18) > 0n
        ? this.onchainStatus.vaultRate18
        : null;
      const entryVaultRate18 = ctx?.entryVaultRate18 ?? onchainVaultRate18 ?? '1000000000000000000';
      const fallbackCr = this.onchainStatus?.cappedCr1e8 && BigInt(this.onchainStatus.cappedCr1e8) > 0n
        ? scaleBigInt(BigInt(this.onchainStatus.cappedCr1e8), 8, 6)
        : 1;
      const fallbackVaultRate = onchainVaultRate18 ? scaleBigInt(BigInt(onchainVaultRate18), 18, 6) : 1;

      let pos: FlashLoopPositionRecord | null = null;
      let settledNow = false;
      this.store.tx(() => {
        const freshTx = this.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
          return;
        }
        const existingPos = this.store.getPositionByOpenTxHash(freshTx.txHash);
        if (existingPos) {
          pos = existingPos;
        } else {
          const newPos: FlashLoopPositionInsert = {
            id: randomUUID(),
            mode: 'live',
            status: enableHedge ? 'hedging' : 'hedged',
            vaultAddress: vaultAddr || null,
            binanceAccountKey: posBinanceAccountKey,
            marketKey: ctx?.marketKey ?? marketMeta.marketKey,
            marketId: marketIdLower,
            equityUsdc: equityNum,
            debtUsdc: debtNum,
            collateralApy: colNum,
            equityUsdcRaw: equityRaw.toString(),
            debtUsdcRaw: debtDelta.toString(),
            collateralApyRaw: colDelta.toString(),
            borrowSharesRaw: sharesDelta.toString(),
            closedCollateralApyRaw: '0',
            repaidDebtUsdcRaw: '0',
            entryPriceUsdc,
            entryAnchorCr: ctx?.entryAnchorCr ?? fallbackCr,
            entryVaultRate: ctx?.entryVaultRate ?? fallbackVaultRate,
            entryVaultRate18,
            routerUsed: ctx?.routerMode ?? freshTx.routerMode ?? 'paraswap',
            openTxHash: freshTx.txHash.toLowerCase(),
            closeTxHash: null,
            hedgeSymbol: APYX_HEDGE_SYMBOL,
            hedgeRatio: ctx?.hedgeRatio ?? this.configState.config.hedgeRatio,
            targetHedgeQty: '0',
            hedgeQty: '0',
            unwoundHedgeQty: '0',
            hedgeAvgPrice: null,
            unwindAvgPrice: null,
            hedgeFeeUsdc: 0,
            realizedPnlUsdc: null,
            attentionReason: null,
            createdAt: nowMs,
            updatedAt: nowMs,
            closedAt: null,
          };
          this.store.insertPosition(newPos);
          pos = this.store.getPosition(newPos.id);
        }
        this.store.updateTx({
          ...freshTx,
          positionId: pos!.id,
          status: 'confirmed',
          finalityState: initialFinality,
          finalizedBlockHash,
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          equityUsdc: equityNum,
          contextJson: verifiedReceiptContext(ctx, settlement),
          debtDeltaUsdc: debtNum,
          apyDelta: colNum,
          error: null,
          updatedAt: nowMs,
        });
        settledNow = true;
      });

      if (!settledNow) return;
      const createdPos = pos as FlashLoopPositionRecord | null;
      if (createdPos && createdPos.status === 'hedging' && enableHedge) {
        const hedgeRes = await this.hedger.hedgePosition(createdPos.id, this.configState.config, signal);
        if (hedgeRes.ok) {
          const fresh = this.store.getPosition(createdPos.id);
          if (fresh && fresh.status === 'hedging') {
            this.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: this.now() });
          }
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 循环贷开仓与对冲完成】块 #${blockNumber}，抵押 +${colNum.toFixed(2)} apyUSD / 借入 ${debtNum.toFixed(2)} ${marketMeta.loanSymbol}，已空 STRCUSDT ${hedgeRes.filledQty} @ ${hedgeRes.avgPrice ?? '-'}`,
          );
        }
      }
      return;
    }

    if (tx.kind === 'operator_repay') {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as OperatorRepayTxContext : null;
      if (ctx?.isSelfCancel) {
        // P1-12：0-ETH 自转取消 RBF 交易确认时不扣减仓位债务，仅推进自身确认并清理 stuck_rbf 计数（原交易将在后续 finalized 核对中收敛为 replaced）
        this.store.tx(() => {
          const freshTx = this.store.getTx(tx.id);
          if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
          this.store.updateTx({
            ...freshTx,
            status: 'confirmed',
            finalityState: initialFinality,
            finalizedBlockHash,
            blockNumber,
            blockHash,
            gasUsed: gasUsed?.toString() ?? null,
            effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
            feeEth,
            debtDeltaUsdc: 0,
            error: null,
            updatedAt: nowMs,
          });
          if (freshTx.walletAddress && freshTx.operatorAddress) {
            this.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
          }
          if (initialFinality === 'finalized') {
            this.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
          }
        });
        return;
      }
      const marketMeta = this.activeMarketMeta('live');
      const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'operator_repay') return;
      const { assets: repaidAssets, shares: repaidShares } = settlement;
      let allocationIssue: string | null = null;

      this.store.tx(() => {
        const freshTx = this.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
        this.store.updateTx({
          ...freshTx,
          status: 'confirmed',
          finalityState: initialFinality,
          finalizedBlockHash,
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          debtDeltaUsdc: -scaleBigInt(repaidAssets, loanDec, 2),
          contextJson: verifiedReceiptContext(ctx, settlement),
          error: null,
          updatedAt: nowMs,
        });
        const archived = this.archivedRepayPositions(vaultAddr, marketIdLower);
        const targets = this.store.listActivePositions('live').filter(p => this.positionBelongsToMarket(p, vaultAddr, marketIdLower)).concat(archived.owned);
        const repaySnapshots: ReorgPositionSnapshot[] = targets.map(pos => ({
          positionId: pos.id, prevStatus: pos.status, prevClosedCollateralApyRaw: pos.closedCollateralApyRaw,
          prevRepaidDebtUsdcRaw: pos.repaidDebtUsdcRaw, prevBorrowSharesRaw: pos.borrowSharesRaw, prevCloseTxHash: pos.closeTxHash,
          prevRealizedPnlUsdc: pos.realizedPnlUsdc, prevClosedAt: pos.closedAt, prevAttentionReason: pos.attentionReason,
        }));
        const targetIds = new Set(targets.map(p => p.id));
        allocationIssue = this.repaymentAllocationIssue(ctx, repaySnapshots, archived, repaidAssets, repaidShares)
          ?? (this.hasReorgLedgerHold(targetIds, vaultAddr, marketIdLower) ? '本市场尚有待核的仓位账目，保留原账及本次规范还款回执，请人工核对' : null);
        if (allocationIssue) {
          if (archived.unbound.length) this.store.setMeta(`repay_archived_review:${freshTx.id}`, JSON.stringify(archived.unbound));
          this.retainReorgConflict(freshTx, vaultAddr, marketIdLower, targetIds, [], allocationIssue);
          this.store.updateTx({ ...this.store.getTx(freshTx.id)!, error: allocationIssue });
        }
        const allocations = allocationIssue ? [] : repaymentAllocations(repaySnapshots, repaidAssets, repaidShares);
        for (let i = 0; i < allocations.length; i++) {
          const pos = targets[i]!;
          const prevShares = BigInt(pos.borrowSharesRaw);
          const { assets: allocRepaid, shares: allocShares } = allocations[i]!;
          if (pos.status === 'closed') {
            this.applyArchivedDebtRepay(pos, repaySnapshots[i]!, allocRepaid, allocShares, loanDec, nowMs);
            continue;
          }
          this.store.updatePosition({
            ...pos,
            borrowSharesRaw: (prevShares > allocShares ? prevShares - allocShares : 0n).toString(),
            repaidDebtUsdcRaw: (BigInt(pos.repaidDebtUsdcRaw) + allocRepaid).toString(),
            realizedPnlUsdc: allocRepaid === 0n ? pos.realizedPnlUsdc
              : Math.round(((pos.realizedPnlUsdc ?? 0) - scaleBigInt(allocRepaid, loanDec, 2)) * 100) / 100,
            updatedAt: nowMs,
          });
          if (pos.status === 'unwinding' && prevShares > 0n && allocShares >= prevShares) this.tryFinalizePosition(pos.id, false);
        }
        if (initialFinality === 'tip_confirmed' || allocationIssue) {
          this.store.setMeta(`repay_applied:${freshTx.id}`, JSON.stringify(repaySnapshots));
        }
        if (freshTx.walletAddress && freshTx.operatorAddress) {
          this.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
        }
        if (initialFinality === 'finalized') {
          this.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
        }
      });
      if (allocationIssue) this.onAlert?.('apyx-fault', allocationIssue);
      return;
    }

    if (tx.kind === 'deloop') {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as DeLoopTxContext : null;
      const marketMeta = this.activeMarketMeta('live');
      const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'deloop') return;
      const { withdrawn: withdrawnApy, assets: repaidUsdc, shares: repaidShares, proceeds: usdcFromSwap } = settlement;
      let saleIssue = collateralSaleIssue(settlement);
      const salePositions: string[] = [];
      let settledNow = false;

      // P0-2 + P0-3 + P1-2 + P2-1：单事务原子确认 fl_txs 并按纯 BigInt 比例守恒分摊撤押/还债/份额/兑换 USDC，严禁覆写 attention 态
      this.store.tx(() => {
        const freshTx = this.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
          return;
        }
        const confirmation: FlashLoopTxRecord = {
          ...freshTx,
          status: 'confirmed',
          finalityState: initialFinality,
          finalizedBlockHash,
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          debtDeltaUsdc: -scaleBigInt(repaidUsdc, loanDec, 2),
          apyDelta: -scaleBigInt(withdrawnApy, APYX_DECIMALS.apyUsd, 6),
          contextJson: verifiedReceiptContext({ ...ctx, marketId: marketIdLower }, settlement),
          error: saleIssue,
          updatedAt: nowMs,
        };
        settledNow = true;

        const targetIdSet = new Set<string>();
        if (freshTx.positionId && !ctx?.closeAll) {
          targetIdSet.add(freshTx.positionId);
        } else if (Array.isArray(ctx?.targetPositionIds) && ctx.targetPositionIds.length > 0) {
          for (const pid of ctx.targetPositionIds) targetIdSet.add(pid);
        } else {
          for (const p of this.store.listActivePositions('live')) targetIdSet.add(p.id);
        }

        const targets: FlashLoopPositionRecord[] = [];
        for (const pid of targetIdSet) {
          const p = this.store.getPosition(pid);
          if (p && p.status !== 'closed' && this.positionBelongsToMarket(p, vaultAddr, marketIdLower)) targets.push(p);
        }
        if (targets.length === 0) {
          this.store.updateTx(confirmation);
          return;
        }

        const remCols = targets.map(p => {
          const posCol = BigInt(p.collateralApyRaw);
          const prevClosed = BigInt(p.closedCollateralApyRaw);
          return posCol > prevClosed ? posCol - prevClosed : 0n;
        });
        const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
        if (withdrawnApy > totalRemCol && !saleIssue) {
          saleIssue = '规范回执撤押量超过本次目标仓的剩余抵押总量，须人工核对逐仓售出分摊';
          confirmation.error = saleIssue;
        }

        const posSharesList = targets.map(p => {
          const s = BigInt(p.borrowSharesRaw);
          return s > 0n ? s : 0n;
        });
        const totalPosShares = posSharesList.reduce((a, b) => a + b, 0n);

        let usedWithdrawn = 0n;
        let usedRepaid = 0n;
        let usedShares = 0n;
        let usedSwap = 0n;
        const countBig = BigInt(targets.length);
        const deloopSnapshots: ReorgPositionSnapshot[] = [];

        for (let i = 0; i < targets.length; i++) {
          const pos = targets[i]!;
          const isLast = i === targets.length - 1;
          const remCol = remCols[i]!;
          const prevShares = posSharesList[i]!;
          const allocWithdrawn = isLast
            ? withdrawnApy - usedWithdrawn
            : (totalRemCol > 0n ? (withdrawnApy * remCol) / totalRemCol : withdrawnApy / countBig);
          const allocRepaid = isLast
            ? repaidUsdc - usedRepaid
            : (totalRemCol > 0n ? (repaidUsdc * remCol) / totalRemCol : repaidUsdc / countBig);
          const allocShares = isLast
            ? repaidShares - usedShares
            : (totalPosShares > 0n
              ? (repaidShares * prevShares) / totalPosShares
              : (totalRemCol > 0n ? (repaidShares * remCol) / totalRemCol : repaidShares / countBig));
          const allocSwap = isLast
            ? usdcFromSwap - usedSwap
            : (totalRemCol > 0n ? (usdcFromSwap * remCol) / totalRemCol : usdcFromSwap / countBig);
          usedWithdrawn += allocWithdrawn;
          usedRepaid += allocRepaid;
          usedShares += allocShares;
          usedSwap += allocSwap;
          deloopSnapshots.push({
            positionId: pos.id,
            prevStatus: pos.status,
            prevClosedCollateralApyRaw: pos.closedCollateralApyRaw,
            prevRepaidDebtUsdcRaw: pos.repaidDebtUsdcRaw,
            prevBorrowSharesRaw: pos.borrowSharesRaw,
            prevCloseTxHash: pos.closeTxHash,
            prevRealizedPnlUsdc: pos.realizedPnlUsdc,
            prevClosedAt: pos.closedAt,
            prevAttentionReason: pos.attentionReason,
            prevCollateralSaleHold: this.store.getMeta(`collateral_sale_hold:${pos.id}`),
            appliedWithdrawnApyRaw: allocWithdrawn.toString(),
            appliedSwapUsdcRaw: allocSwap.toString(),
            appliedRepaidUsdcRaw: allocRepaid.toString(),
          });

          const posCol = BigInt(pos.collateralApyRaw);
          const prevClosed = BigInt(pos.closedCollateralApyRaw);
          const nextClosed = prevClosed + allocWithdrawn > posCol ? posCol : prevClosed + allocWithdrawn;
          const nextRepaid = BigInt(pos.repaidDebtUsdcRaw) + allocRepaid;
          const nextBorrowShares = prevShares > allocShares ? prevShares - allocShares : 0n;

          const target = cumulativeUnwindForCollateral(pos, nextClosed);

          const swapUsdcNum = scaleBigInt(allocSwap, loanDec, 2);
          const repaidNum = scaleBigInt(allocRepaid, loanDec, 2);

          // P1-2：绝不覆写 attention 仓位状态，确保人工核实归档前不可被 deloop 洗白
          const existingHold = this.store.getMeta(`collateral_sale_hold:${pos.id}`);
          const hold = existingHold ?? saleIssue;
          if (saleIssue && !existingHold) this.store.setMeta(`collateral_sale_hold:${pos.id}`, saleIssue);
          const nextStatus = hold || pos.status === 'attention' ? 'attention' : 'unwinding';
          this.store.updatePosition({
            ...pos,
            status: nextStatus,
            attentionReason: pos.status === 'attention' && pos.attentionReason ? pos.attentionReason : hold ?? pos.attentionReason,
            borrowSharesRaw: nextBorrowShares.toString(),
            closedCollateralApyRaw: nextClosed.toString(),
            repaidDebtUsdcRaw: nextRepaid.toString(),
            closeTxHash: freshTx.txHash.toLowerCase(),
            realizedPnlUsdc: Math.round(((pos.realizedPnlUsdc ?? 0) + (swapUsdcNum - repaidNum)) * 100) / 100,
            updatedAt: nowMs,
          });
          const saleKey = `late_open_sale:${pos.id}`;
          const pendingOpen = this.store.listUnsettledHedges().some(h => h.positionId === pos.id && h.role === 'hedge' && h.mode === 'live');
          if (pendingOpen || cmp(target, pos.unwoundHedgeQty) > 0 || this.store.getMeta(saleKey) !== null) {
            this.store.setMeta(saleKey, JSON.stringify([freshTx.txHash.toLowerCase(), nextClosed.toString(), pos.collateralApyRaw]));
          }
          if (!hold) salePositions.push(pos.id);
        }
        this.store.updateTx({ ...confirmation, contextJson: saleReceiptContext({ ...ctx, marketId: marketIdLower }, settlement, blockHash, deloopSnapshots) });
        if (initialFinality === 'tip_confirmed' && deloopSnapshots.length > 0) {
          this.store.setMeta(`deloop_applied:${freshTx.id}`, JSON.stringify(deloopSnapshots));
        }
      });

      if (!settledNow) return;
      if (saleIssue) {
        this.scheduleHalt(saleIssue, 'security');
        this.onAlert?.('apyx-fault', saleIssue);
      }
      await this.retrySaleUnwinds(signal, salePositions, ctx?.urgent !== false);
      return;
    }

    // emergency_pause or deploy
    this.store.tx(() => {
      const freshTx = this.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
      this.store.updateTx({
        ...freshTx,
        status: 'confirmed',
        finalityState: initialFinality,
        finalizedBlockHash,
        blockNumber,
        blockHash,
        gasUsed: gasUsed?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
        feeEth,
        error: null,
        updatedAt: nowMs,
      });
      if (freshTx.walletAddress && freshTx.operatorAddress) {
        this.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
      }
      if (initialFinality === 'finalized') {
        this.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
      }
    });
  }

  private computeHedgePnlUsdc(pos: FlashLoopPositionRecord): number {
    if (!pos.hedgeAvgPrice || !pos.unwindAvgPrice || isZero(pos.unwoundHedgeQty)) return 0;
    const entry = Number(pos.hedgeAvgPrice);
    const exit = Number(pos.unwindAvgPrice);
    const qty = Number(pos.unwoundHedgeQty);
    if (!Number.isFinite(entry) || !Number.isFinite(exit) || !Number.isFinite(qty)) return 0;
    // 空单盈亏 = (开空均价 - 平空均价) * 数量
    return (entry - exit) * qty;
  }

  /** 从本仓每次规范售出的分摊回溯总回款。归档过再转待核的旧仓可能已扣过本金。 */
  private provedSaleCash(pos: FlashLoopPositionRecord): number | null {
    let hash = pos.closeTxHash, closed = pos.closedCollateralApyRaw, proceeds = 0n, repaidBySales = 0n;
    const seen = new Set<string>();
    if (!rawAmount(closed) || BigInt(closed) <= 0n || !rawAmount(pos.repaidDebtUsdcRaw)) return null;
    while (BigInt(closed) > 0n) {
      if (!hash || seen.has(hash)) return null;
      seen.add(hash);
      const allocation = this.provedSale(pos, hash, closed)?.allocation;
      if (!allocation || !rawAmount(allocation.proceeds) || !rawAmount(allocation.repaid)) return null;
      proceeds += BigInt(allocation.proceeds);
      repaidBySales += BigInt(allocation.repaid);
      hash = allocation.previousHash;
      closed = allocation.previousClosed;
    }
    const repaid = BigInt(pos.repaidDebtUsdcRaw);
    return repaidBySales > repaid ? null : scaleBigInt(proceeds - repaid, this.activeMarketMeta(pos.mode).loanDecimals, 8);
  }

  private hasCompleteHedgeFills(pos: FlashLoopPositionRecord): boolean {
    let opened = '0', unwound = '0', fees = 0;
    for (const h of this.store.listHedgesByPosition(pos.id)) {
      if (isZero(h.filledQty)) continue;
      if (h.mode !== 'live' || !pos.binanceAccountKey || h.binanceAccountKey !== pos.binanceAccountKey
        || !Number.isFinite(Number(h.avgPrice)) || !(Number(h.avgPrice) > 0) || h.feeUsd === null || !Number.isFinite(h.feeUsd) || h.feeUsd < 0) return false;
      if (h.role === 'hedge') opened = add(opened, h.filledQty);
      else unwound = add(unwound, h.filledQty);
      fees += h.feeUsd;
    }
    return cmp(opened, pos.hedgeQty) === 0 && cmp(unwound, pos.unwoundHedgeQty) === 0 && Math.abs(fees - pos.hedgeFeeUsdc) < 0.0001;
  }

  private settledPnl(pos: FlashLoopPositionRecord, cash: number | null): number | null {
    if (cash === null || this.store.getMeta(`external_short_archive:${pos.id}`) || !Number.isFinite(cash) || !Number.isFinite(pos.equityUsdc)
      || !Number.isFinite(pos.hedgeFeeUsdc) || !isZero(pos.unwoundHedgeQty)
      && ![pos.hedgeAvgPrice, pos.unwindAvgPrice].every(p => Number.isFinite(Number(p)) && Number(p) > 0)) return null;
    return Math.round((cash - pos.equityUsdc + this.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100;
  }

  private tryFinalizePosition(positionId: string, forceShortOnly: boolean): void {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed' || pos.status === 'attention') return;
    if (pos.mode === 'live' && BigInt(pos.borrowSharesRaw) > 0n) return;
    // P1-9：仍有未结清（inflight/unknown）对冲单时严禁过早归档持仓
    if (this.store.listUnsettledHedges().some(h => h.positionId === positionId)) return;
    const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
    const minQty = this.hedger.lastRules()?.minQty ?? '0.01';
    const shortClosed = isZero(netShort) || (pos.mode === 'observe' && cmp(netShort, minQty) < 0);
    const onchainClosed = (forceShortOnly && pos.mode === 'observe') || BigInt(pos.closedCollateralApyRaw) >= BigInt(pos.collateralApyRaw);
    if (pos.mode === 'live' && onchainClosed && !shortClosed && cmp(netShort, minQty) < 0) {
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: `账面剩余 ${netShort} STRC，须核对后归档`, updatedAt: this.now() });
      return;
    }
    if (shortClosed && onchainClosed) {
      const finalPnl = forceShortOnly && pos.mode === 'observe'
        ? Math.round((this.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100
        : this.settledPnl(pos, pos.mode === 'observe' ? pos.realizedPnlUsdc ?? 0 : this.provedSaleCash(pos) ?? pos.realizedPnlUsdc);
      const at = this.now();
      this.store.updatePosition({
        ...pos,
        status: 'closed',
        realizedPnlUsdc: finalPnl,
        closedAt: at,
        updatedAt: at,
      });
    }
  }

  private debtForOpening(
    bookDebt: bigint | undefined,
    accrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null,
    // 预览和初次定规模多留一个时隙给询价与模拟，随后按实际截止块复核。
    blocksAhead = this.configState.config.blockDeadlineOffset + 1,
  ): bigint {
    if (this.mode !== 'live') return this.sumObserveDebt6();
    const debt = bookDebt ?? 0n;
    if (!accrual) return debt;
    const nowSec = Math.max(Math.floor(this.now() / 1000), Number(accrual.nowSec));
    const projected = estimateAccruedMorphoDebt({
      ...accrual,
      lastUpdateSec: accrual.lastUpdateSec ?? accrual.nowSec,
      nowSec: nowSec + ETH_SLOT_SECONDS * blocksAhead,
      includeShortAccrual: true,
    });
    return projected > debt ? projected : debt;
  }

  private openingDebtReserve(): bigint {
    return this.mode === 'live' ? LIVE_DEBT_ROUNDING_RESERVE_RAW : 0n;
  }

  private sumObserveDebt6(): bigint {
    const targetMarketId = this.activeMarketMeta('observe').marketIdLower;
    let total = 0n;
    for (const p of this.store.listActivePositions('observe')) {
      if (this.resolvePositionMarketIdLower(p) !== targetMarketId) continue;
      const rem = BigInt(p.debtUsdcRaw) - BigInt(p.repaidDebtUsdcRaw);
      if (rem > 0n) total += rem;
    }
    return total;
  }

  private sumObserveCol18(): bigint {
    const targetMarketId = this.activeMarketMeta('observe').marketIdLower;
    let total = 0n;
    for (const p of this.store.listActivePositions('observe')) {
      if (this.resolvePositionMarketIdLower(p) !== targetMarketId) continue;
      const rem = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
      if (rem > 0n) total += rem;
    }
    return total;
  }

  // ---- Write Control APIs (Numbered Idempotent Commands) ----

  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent(
      'fl-config',
      input.requestId,
      subject,
      { expectedRevision: input.expectedRevision, config: input.config },
      'apyx-fl-config',
      async () => {
        if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
        }
        const validated = validateFlashLoopConfig(input.config);
        if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused') && this.wallet) {
          const liveMarketMeta = this.activeMarketMeta('live');
          const nextMarketKey = validated.marketKey ?? 'apyusd-usdc';
          if (liveMarketMeta.marketKey !== nextMarketKey) {
            throw new ContractError(
              409,
              'market_mismatch',
              `实盘运行/暂停期间禁止将策略市场切换为 ${nextMarketKey}（已绑定金库市场为 ${liveMarketMeta.marketKey}），请先停止会话后再切换`,
            );
          }
        }
        const prevRpcUrlsKey = this.configState.config.rpcUrls.join('\0');
        try {
          this.configState = this.store.saveConfig(validated, input.expectedRevision, this.now());
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
            throw new ContractError(409, 'config_changed', '循环贷参数已被其他页面修改，请先刷新再保存');
          }
          throw error;
        }
        if (validated.rpcUrls.join('\0') !== prevRpcUrlsKey) {
          const wasRunning = this.status === 'running';
          this.stopBlockWatcher();
          this.resetBlockHeightState(true);
          if (wasRunning) {
            this.startBlockWatcher();
          }
        }
        if (this.status === 'running' || this.status === 'paused') {
          if (this.mode === 'live' && !validated.enableBinanceHedge) {
            this.confirmedBinanceAccountKey = null;
          }
          this.persistRuntimeIntent(this.status);
          if (this.status === 'running' && this.mode === 'live') {
            if (validated.mevShareEnabled && !this.mevShareStream) {
              this.startMevShareStream();
            } else if (!validated.mevShareEnabled && this.mevShareStream) {
              this.stopMevShareStream();
            }
          }
        } else if (this.pendingAutoResume !== null) {
          this.blockAutoResume(
            this.pendingAutoResume.intent,
            '等待重启自动恢复期间循环贷参数已修改，请核对最新参数后手动启动',
            this.pendingAutoResume.attempts,
          );
        }
        return { referenceId: `fl-rev-${this.configState.revision}`, value: this.stateView() };
      },
    );
  }

  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-start', input.requestId, subject, input, 'apyx-fl-session', async () => {
      if (this.closed || this.draining || this.loopStopCtrl.signal.aborted) {
        throw new ContractError(503, 'stopping', '服务正在停止，禁止启动循环贷');
      }
      if (input.mode !== 'observe' && input.mode !== 'live') {
        throw new ContractError(400, 'invalid_mode', 'mode 须为 observe 或 live');
      }
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      if (input.expectedRevision !== this.configState.revision) {
        throw new ContractError(409, 'config_changed', '页面所见参数版本已过期，请刷新后重新确认');
      }
      if (this.status === 'running' && this.mode === input.mode) {
        return { referenceId: this.sessionId ?? 'running', value: this.stateView() };
      }
      if (this.status === 'running' && this.mode !== input.mode) {
        throw new ContractError(409, 'mode_conflict', '请先停止当前循环贷会话再切换观察/实盘模式');
      }

      const useHedge = this.hedgeActiveForCurrentConfig(input.mode);
      const l205AccKey = input.mode === 'live' && useHedge && this.binanceBinding
        ? hedgeAccountKey(this.binanceBinding)
        : null;
      const l205Extra = { readLocalL205: this.readLocalL205, peerBusySymbols: this.peerBusySymbols };
      let claimedToken: symbol | null = null;
      let activationCommitted = false;

      try {
        if (input.mode === 'live') {
          // P1-7：在异步预检前立刻登记进程级同步占号锁，彻底消除 CoW 与循环贷并发 start() TOCTOU 竞态
          if (useHedge && this.l205Coordinator && l205AccKey) {
            const claim = this.l205Coordinator.beginActivation('flash_loop', l205AccKey, l205Extra);
            if (!claim.ok) {
              throw new ContractError(409, 'l205_blocked', claim.reason);
            }
            claimedToken = claim.token;
          }

          if (!this.bootRecovered) {
            await this.recoverOnBoot(this.ioStopCtrl.signal);
          }
          if (!this.bootRecovered) {
            throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${this.bootRecoveryError ?? '未知原因'}`);
          }
          if (!this.wallet) {
            throw new ContractError(409, 'wallet_missing', '请先绑定通用循环贷金库（MorphoLoopVault）');
          }
          const liveWallet = this.ensureWalletOnDisk(this.wallet);
          if (!liveWallet) {
            throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已移除（L207）');
          }
          const vaultAddr = flashLoopVaultAddress(liveWallet);
          if (!input.confirmWallet || lower(input.confirmWallet.trim()) !== vaultAddr) {
            throw new ContractError(409, 'wallet_mismatch', '二次确认的循环贷金库地址与当前服务端地址不一致');
          }
          const marketMismatch = this.checkLiveMarketConfigMismatch();
          if (marketMismatch) {
            throw new ContractError(409, 'live_not_ready', marketMismatch);
          }
          if (useHedge) {
            if (!this.hedger.configured() || !this.binanceBinding) {
              throw new ContractError(409, 'binance_missing', '已启用 Binance 对冲但未配置 oil 的 Binance 执行账户');
            }
            const confirmedAcc = typeof input.confirmBinanceAccount === 'string' ? input.confirmBinanceAccount.trim() : '';
            if (!confirmedAcc || confirmedAcc !== this.binanceBinding.accountId) {
              throw new ContractError(409, 'binance_mismatch', '启用 Binance 对冲启动实盘时，必须二次确认当前 Binance 执行账户编号');
            }
            try {
              await this.hedger.readRules(this.ioStopCtrl.signal, true);
              await this.hedger.readBook(this.ioStopCtrl.signal, STRC_MAX_STALE_MS);
            } catch (error) {
              throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
            }
            await this.refreshL205Status(this.ioStopCtrl.signal, true);
            if (this.l205BlockedReason) {
              throw new ContractError(409, 'l205_blocked', this.l205BlockedReason);
            }
          }
          const prevOnchain = this.onchainStatus;
          await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
          if (!this.onchainStatus || this.onchainStatus === prevOnchain || this.onchainError) {
            throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库链上状态：${this.onchainError ?? '节点不可用'}`);
          }
          const blockers = this.computeLiveBlockers();
          if (blockers.length > 0) {
            throw new ContractError(409, 'live_not_ready', blockers[0]!);
          }
          // L091/L207：全部异步预检完成后、提交切态前最后同步复核磁盘热钱包未被吊销
          if (!this.wallet || !this.ensureWalletOnDisk(this.wallet)) {
            throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已被移除或变更（L207）');
          }
          // P1-7：同步提交激活锁（与其后 status='running' 之间绝无 await）
          if (claimedToken !== null && this.l205Coordinator && l205AccKey) {
            const committed = this.l205Coordinator.commitActivation('flash_loop', l205AccKey, claimedToken, l205Extra);
            if (!committed.ok) {
              throw new ContractError(409, 'l205_blocked', committed.reason);
            }
            this.l205ActivationToken = claimedToken;
            activationCommitted = true;
          }
        }

        const wasHalted = this.haltReason !== null;
        this.mode = input.mode;
        this.status = 'running';
        this.sessionSeq++;
        this.sessionId = `fl-s-${this.now()}-${this.sessionSeq}`;
        this.controlEpoch++;
        this.haltReason = null;
        this.haltKind = null;
        this.lastError = null;
        this.cooldownUntil = null;
        this.simConsecutiveReverts = 0;
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.confirmedBinanceAccountKey = input.mode === 'live' && useHedge
          ? hedgeAccountKey(this.binanceBinding)
          : null;
        if (wasHalted) {
          // 人工排查熔断后重新手动启动，按当前新一轮基线重新跟踪 CR 骤降
          this.lastKnownCappedCr = null;
        }
        this.store.tx(() => {
          this.store.setMeta('halt_reason', null);
          this.store.setMeta('halt_kind', null);
          this.store.setMeta('halt_mode', null);
          if (wasHalted) this.store.setLastKnownCappedCr(null);
          this.store.setMeta('last_drained_at', null);
          this.persistRuntimeIntent('running');
        });
        this.persistAliveHeartbeat(true);
        this.startBlockWatcher();
        this.onWakeFeed?.();
        const startedCfg = this.configState.config;
        const startedLadderLabel = `折价阶梯 ${startedCfg.discountLadder.length} 档（>=${startedCfg.discountLadder[0]!.minDiscountPct}%，最高 LTV ${Math.max(...startedCfg.discountLadder.map(r => r.targetSafeLtvPct))}%）`;
        const startedMarketMeta = this.activeMarketMeta(input.mode);
        this.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，市场 ${startedMarketMeta.marketKey}，${startedLadderLabel}，单笔自有 ${startedCfg.equityPerTradeUsdc} ${startedMarketMeta.loanSymbol}，提交通道 ${startedCfg.submitMode}`,
        );
        return { referenceId: this.sessionId, value: this.stateView() };
      } finally {
        if (claimedToken !== null && !activationCommitted && this.l205Coordinator) {
          this.l205Coordinator.releaseActivation('flash_loop', claimedToken);
        }
      }
    });
  }

  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-pause', input.requestId, subject, input, 'apyx-fl-session', async () => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查后重新启动');
      }
      if (!this.sessionId || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
      }
      if (this.status === 'running') {
        this.controlEpoch++;
        this.status = 'paused';
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.persistRuntimeIntent('paused');
        this.stopBlockWatcher();
        this.stopMevShareStream();
      }
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-stop', input.requestId, subject, input, 'apyx-fl-session', async () => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
      }
      this.controlEpoch++;
      this.stopBlockWatcher();
      this.stopMevShareStream();
      this.releaseL205Activation();
      this.confirmedBinanceAccountKey = null;
      this.clearPendingAutoResumeAndIntent(true);
      if (this.status !== 'halted') {
        this.status = 'stopped';
        this.sessionId = null;
      }
      return { referenceId: expectedSessionId, value: this.stateView() };
    });
  }

  cancelAutoResume(): Promise<FlashLoopStateView> {
    if (this.pendingAutoResume !== null && this.status === 'stopped') {
      this.pendingAutoResume.canceled = true;
      this.controlEpoch++;
      this.autoResumeAttemptCtrl?.abort();
    }
    return this.enqueueLifecycle(async () => {
      if (this.pendingAutoResume !== null) {
        this.controlEpoch++;
        this.confirmedBinanceAccountKey = null;
        this.clearPendingAutoResumeAndIntent(true);
        return this.stateView();
      }
      if (this.status === 'running' || this.status === 'paused') {
        throw new ContractError(409, 'already_resumed', '循环贷自动恢复已完成，引擎当前处于运行/暂停态，如需停机请点击停止会话');
      }
      if (this.autoResumeView.state !== 'idle') {
        this.autoResumeView = idleAutoResumeView();
      }
      return this.stateView();
    });
  }

  manualTrigger(input: {
    requestId: string;
    expectedSessionId: unknown;
    confirmWallet: unknown;
    routerPreference?: unknown;
    equityUsdc?: unknown;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-trigger', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status !== 'running' || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷未在匹配会话中运行，请刷新核对');
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      const vaultAddr = this.vaultAddress();
      if (this.mode === 'live') {
        if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
        if (lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
        }
      } else if (vaultAddr && lower(input.confirmWallet.trim()) !== vaultAddr && lower(input.confirmWallet.trim()) !== 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }

      let routerPreference = this.configState.config.routerPreference;
      if (input.routerPreference !== undefined) {
        if (
          input.routerPreference !== 'auto'
          && input.routerPreference !== 'paraswap'
          && input.routerPreference !== 'pendle'
          && input.routerPreference !== 'curve_ng'
          && input.routerPreference !== 'adapter'
        ) {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }
      let equityUsdc = this.configState.config.equityPerTradeUsdc;
      if (input.equityUsdc !== undefined) {
        const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
        if (typeof input.equityUsdc !== 'number' || !Number.isFinite(input.equityUsdc) || input.equityUsdc < B.min || input.equityUsdc > B.max) {
          throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
        }
        equityUsdc = input.equityUsdc;
      }

      if (this.wallet) {
        const refreshed = await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
        if (this.mode === 'live' && (!refreshed || this.onchainError || !this.onchainStatus || this.onchainStatus.error)) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库最新链上状态：${this.onchainError ?? this.onchainStatus?.error ?? '节点不可用'}`);
        }
      }
      if (this.mode === 'live' && this.hedgeActiveForCurrentConfig()) {
        await this.refreshL205Status(this.ioStopCtrl.signal, true);
      }
      const snap = this.getMonitorSnapshot();
      const strc = this.activeMarketMeta().requiresStrcHedge
        ? await this.sampleStrcPrice(snap, this.ioStopCtrl.signal)
        : { price: null, fresh: true, fromBinanceConnector: false };
      const ctx = this.deriveMarketContext(snap, strc.price, this.mode, strc.fromBinanceConnector);
      // P1-6：复用统一实盘安全门禁，仅豁免首档折价触发线与开仓冷却
      const gate = this.checkOpenSafetyGates(snap, strc.fresh, ctx, this.now(), { checkOpportunity: false });
      if (!gate.ok) {
        if (gate.halt) this.scheduleHalt(gate.message, gate.haltKind ?? 'security');
        throw new ContractError(409, gate.code, gate.message);
      }

      const blockNum = this.lastBlockNumber ?? this.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
      const res = await this.executeOpenLoop({
        blockNumber: blockNum,
        snap,
        ctx,
        routerPreference,
        equityUsdc,
        expectedEpoch: this.controlEpoch,
        expectedSessionId: this.sessionId,
        signal: this.ioStopCtrl.signal,
        manual: true,
        markDispatched,
      });
      return { referenceId: res.tx.txHash, value: this.stateView() };
    });
  }

  manualDeLoop(input: {
    requestId: string;
    confirmWallet: unknown;
    expectedSessionId?: unknown;
    positionId?: unknown;
    closeAll?: unknown;
    repayShares?: unknown;
    withdrawApy?: unknown;
    withdrawApyRaw?: unknown;
    routerPreference?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-deloop', input.requestId, subject, input, 'apyx-fl-deloop', async markDispatched => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
        const sid = requireSessionIdToken(input.expectedSessionId);
        if (this.sessionId && sid !== this.sessionId) {
          throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新核对');
        }
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
        throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
      }
      const confirmNorm = lower(input.confirmWallet.trim());
      const posId = typeof input.positionId === 'string' && input.positionId.trim() ? input.positionId.trim() : null;
      const targetPos = posId ? this.store.getPosition(posId) : null;
      if (posId && !targetPos) throw new ContractError(404, 'not_found', '持仓记录不存在');

      if (input.forceCloseShortOnly === true) {
        if (input.positionId !== undefined && input.positionId !== null && !posId) {
          throw new ContractError(400, 'invalid_position', 'positionId 须为非空字符串');
        }
        const requestKey = `manual_short_request:${JSON.stringify([subject, input.requestId])}`;
        const requestHash = hashPayload('fl-deloop', input);
        const saved = this.store.getMeta(requestKey);
        const pin: { positionId: string; target: string; payloadHash: string } | null = saved ? JSON.parse(saved) : null;
        if (pin && pin.payloadHash !== requestHash) throw new ContractError(409, 'request_reused', '该 requestId 已用于其他平空参数');
        const selected = pin ? this.store.getPosition(pin.positionId) : targetPos;
        if (pin && !selected) throw new ContractError(409, 'position_missing', '原请求绑定的持仓记录缺失');
        const vaultAddr = this.vaultAddress();
        const confirmedMode = confirmNorm === 'observe' ? 'observe' : 'live';
        if (confirmedMode === 'live' && (!vaultAddr || confirmNorm !== vaultAddr)) {
          throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
        }
        const targetMarketId = this.activeMarketMeta(confirmedMode).marketIdLower;
        const matches = (p: FlashLoopPositionRecord): boolean => p.mode === confirmedMode && (
          p.mode === 'observe'
            ? this.resolvePositionMarketIdLower(p) === targetMarketId
            : (!!vaultAddr && this.positionBelongsToMarket(p, vaultAddr, targetMarketId))
        );
        if (selected && !matches(selected)) throw new ContractError(409, 'wallet_mismatch', '指定持仓与已确认的模式、金库或市场不一致');
        const candidates = selected ? [selected] : this.store.listActivePositions(confirmedMode).filter(p => matches(p)
          && p.status !== 'hedging' && cmp(p.hedgeQty, p.unwoundHedgeQty) > 0
          && (p.mode === 'observe' || (p.binanceAccountKey && p.binanceAccountKey === this.hedger.accountKey())));
        if (candidates.length > 1) throw new ContractError(409, 'position_required', '有多个循环贷持仓可平空单，请指定 positionId');
        const pos = candidates[0];
        if (!pos) throw new ContractError(404, 'not_found', '无活跃循环贷持仓可平空单');
        if (pos.status === 'closed') {
          if (pin) return { referenceId: pos.id, value: this.stateView() };
          throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        }
        const target = pin?.target ?? pos.hedgeQty;
        const requestRecord = JSON.stringify({ positionId: pos.id, target, payloadHash: requestHash });
        // P1-6：严禁在对冲进行中或仍有未结清对冲单时提前仅平空单，防止残留对冲成交造成裸空
        if (pos.status === 'hedging') {
          throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行开空对冲，请待对冲落定或核查后再执行仅平空单');
        }
        const unsettled = this.store.listUnsettledHedges().filter(h => h.positionId === pos.id);
        if (unsettled.some(h => h.role === 'hedge')) {
          throw new ContractError(409, 'unsettled_hedges', '该持仓仍有未结清的 STRC 开空委托，请先核清原单');
        }
        if (pos.mode === 'live') {
          const pendingDeloops = this.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
          if (pendingDeloops.some(tx => this.deloopTxTargetsPosition(tx, pos.id))) {
            throw new ContractError(409, 'deloop_tx_pending', '该持仓存在在途链上平仓交易尚未结清，禁止提前仅平空单防并发双平');
          }
          if (isZero(pos.hedgeQty) && isZero(pos.unwoundHedgeQty) && unsettled.length === 0) {
            this.tryFinalizePosition(pos.id, true);
            return { referenceId: pos.id, value: this.stateView() };
          }
          if (cmp(pos.hedgeQty, pos.unwoundHedgeQty) > 0 || unsettled.length > 0) {
            if (!this.hedger.configured()) throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
            const issue = this.hedger.accountIssue(pos);
            if (issue) throw new ContractError(409, 'binance_account_mismatch', issue);
          }
          this.store.tx(() => {
            this.store.setMeta(requestKey, requestRecord);
            this.store.setMeta(`manual_short_close:${pos.id}`, target);
            if (pos.status !== 'attention' && (BigInt(pos.borrowSharesRaw) > 0n || BigInt(pos.collateralApyRaw) > BigInt(pos.closedCollateralApyRaw))) {
              this.store.updatePosition({ ...pos, status: 'attention', attentionReason: manualShortCloseReason(pos), updatedAt: this.now() });
            } else if (pos.status === 'hedged') {
              this.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: this.now() });
            }
          });
        } else this.store.setMeta(requestKey, requestRecord);
        markDispatched();
        const outcome = await this.hedger.unwindTo(pos.id, target, this.configState.config, this.ioStopCtrl.signal, this.getMonitorSnapshot().strc.markPrice, true, true);
        const after = this.store.getPosition(pos.id);
        if (outcome.ok && after?.status === 'attention' && after.attentionReason?.startsWith('已请求仅平空单，')) {
          this.store.updatePosition({ ...after, attentionReason: manualShortCloseReason(after), updatedAt: this.now() });
        }
        this.tryFinalizePosition(pos.id, true);
        return { referenceId: pos.id, value: this.stateView() };
      }

      let routerPreference: FlashLoopRouterPreference = 'auto';
      if (input.routerPreference !== undefined) {
        if (
          input.routerPreference !== 'auto'
          && input.routerPreference !== 'paraswap'
          && input.routerPreference !== 'pendle'
          && input.routerPreference !== 'curve_ng'
          && input.routerPreference !== 'adapter'
        ) {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }
      const closeAll = input.closeAll === true;
      let repaySharesOverride: bigint | undefined;
      let withdrawApyOverride: bigint | undefined;
      if (input.repayShares !== undefined || input.withdrawApy !== undefined || input.withdrawApyRaw !== undefined) {
        if (input.withdrawApy !== undefined && input.withdrawApyRaw !== undefined) {
          throw new ContractError(400, 'invalid_amount', 'withdrawApy 与 withdrawApyRaw 为互斥字段，不能同时传入（L208）');
        }
        repaySharesOverride = parseOptionalRawUint(input.repayShares, 'repayShares', true);
        withdrawApyOverride = input.withdrawApyRaw !== undefined
          ? parseOptionalRawUint(input.withdrawApyRaw, 'withdrawApyRaw', false)
          : parseOptionalApyHumanAmount(input.withdrawApy);
        if (repaySharesOverride === undefined || withdrawApyOverride === undefined) {
          throw new ContractError(400, 'invalid_amount', '自定义平仓须同时传入有效 repayShares 与 withdrawApy / withdrawApyRaw');
        }
      }

      // L091：先强制刷新链上仓位，再用最新现场计算 hasLiveToClose 与 confirmWallet 授权模式
      const freshOnchainOk = this.wallet
        ? await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true)
        : true;
      const vaultAddr = this.vaultAddress();
      const confirmedLiveWallet = Boolean(vaultAddr && confirmNorm === vaultAddr);
      if (!targetPos && this.wallet && (!freshOnchainOk || !this.onchainStatus?.positionState) && !confirmedLiveWallet) {
        throw new ContractError(409, 'onchain_state_unknown', '尚未读到最新循环贷金库链上仓位，无法确认当前无链上抵押，拒绝以观察模式放行');
      }

      const hasLiveToClose = this.store.listActivePositions('live').length > 0
        || Boolean(this.wallet && this.onchainStatus?.positionState && this.onchainStatus.positionState.collateral > 0n);
      const isLiveOp = targetPos ? targetPos.mode === 'live' : (this.mode === 'live' || hasLiveToClose);
      if (isLiveOp) {
        if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
        if (!confirmedLiveWallet) {
          throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
        }
      } else if (vaultAddr && !confirmedLiveWallet && confirmNorm !== 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }

      const allowedMode: FlashLoopMode = confirmedLiveWallet ? 'live' : 'observe';
      const blockNum = this.lastBlockNumber ?? this.onchainStatus?.blockNumber ?? this.getMonitorSnapshot().blockNumber ?? 0;
      const tx = await this.executeDeLoopInternal({
        blockNumber: blockNum,
        positionId: posId,
        closeAll,
        repaySharesOverride,
        withdrawApyOverride,
        routerPreference,
        signal: this.ioStopCtrl.signal,
        reason: '人工触发单块 executeDeLoop 平仓',
        throwOnError: true,
        manual: true,
        allowedMode,
        markDispatched,
      });
      return { referenceId: tx?.txHash ?? (posId ?? 'deloop'), value: this.stateView() };
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-dismiss', input.requestId, subject, input, 'apyx-fl-position', async () => {
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
        throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
      }
      // P1-3：禁止在对冲执行器仍有在途网络请求时归档，防并发回写冲突
      if (this.hedger.activeInFlightCount() > 0) {
        throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
      }
      const at = this.now();
      const note = typeof input.note === 'string' && input.note.trim() ? sanitizeFlashLoopError(input.note, 120) : null;
      const before = this.store.getPosition(input.positionId);
      const archive = (snapshot: AccountSnapshot | null) => this.store.tx(() => {
        const pos = this.store.getPosition(input.positionId);
        if (!pos) throw new ContractError(404, 'not_found', '循环贷持仓记录不存在');
        if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');
        if (pos.mode === 'live') {
          if (this.store.listUnsettledHedges().some(h => h.positionId === pos.id)) {
            throw new ContractError(409, 'unsettled_hedges', '该持仓仍有未确认终态的 STRC 委托，请先核清原单再归档');
          }
          const net = sub(pos.hedgeQty, pos.unwoundHedgeQty);
          if (BigInt(pos.borrowSharesRaw) > 0n || BigInt(pos.closedCollateralApyRaw) < BigInt(pos.collateralApyRaw)) {
            throw new ContractError(409, 'hedge_remaining', '该仓仍有链上抵押或借款份额，请先处理链上仓位再归档');
          }
          if (!isZero(net)) {
            if (!snapshot || !note || !this.wallet || !this.positionBelongsToMarket(pos, this.vaultAddress()!, this.activeMarketMeta('live').marketIdLower)
              || cmp(net, '0') < 0 || pos.hedgeQty !== before?.hedgeQty || pos.unwoundHedgeQty !== before.unwoundHedgeQty
              || pos.binanceAccountKey !== before.binanceAccountKey || this.hedger.accountIssue(pos)) {
              throw new ContractError(409, 'hedge_remaining', `账面净空 ${net} STRC，须填写核对备注并核实原账户已全平`);
            }
            const pending = [...this.store.listPendingExecTxs('live', pos.vaultAddress), ...this.store.listTipConfirmedTxs('live', pos.vaultAddress)];
            if (this.store.listUnsettledHedges().some(h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === pos.binanceAccountKey))
              || pending.some(tx => tx.positionId === pos.id || tx.txHash === pos.openTxHash || tx.txHash === pos.closeTxHash
                || tx.kind === 'deloop' && this.deloopTxTargetsPosition(tx, pos.id) || tx.kind === 'operator_repay')
              || this.store.getMeta(`reorg_ledger_hold:${pos.id}`) || this.store.getMeta(`collateral_sale_hold:${pos.id}`)) {
              throw new ContractError(409, 'unsettled_hedges', '该仓还有尚未终局的交易或待核证据，保留原仓');
            }
            this.store.setMeta(`external_short_archive:${pos.id}`, JSON.stringify({
              requestId: input.requestId, subject, note, accountKey: pos.binanceAccountKey, checkedAt: snapshot.receivedAt,
              opened: pos.hedgeQty, locallyUnwound: pos.unwoundHedgeQty, externalDifference: net,
              remoteLong: '0', remoteShort: '0', remoteOpenOrders: 0, priorRealizedPnlUsdc: pos.realizedPnlUsdc,
            }));
          }
        }
        this.store.updatePosition({
          ...pos,
          status: 'closed',
          closedAt: at,
          updatedAt: at,
          ...(pos.mode === 'live' ? { realizedPnlUsdc: !snapshot && this.hasCompleteHedgeFills(pos) ? this.settledPnl(pos, this.provedSaleCash(pos)) : null } : {}),
          attentionReason: snapshot ? `人工核实归档：原账户 STRC 已全平；账面差额 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)}，外部成交价待核。${note}`
            : note ? `人工核实归档：${note}` : '人工核实归档',
        });
        this.store.setMeta(`late_open_sale:${pos.id}`, null);
        for (const h of pos.mode === 'observe' ? this.store.listHedgesByPosition(pos.id) : []) {
          if (h.status === 'inflight' || h.status === 'unknown') {
            this.store.updateHedge({
              ...h,
              status: 'canceled',
              ackAt: h.ackAt ?? at,
              error: h.error ? `${h.error}（随持仓人工核实归档）` : '随持仓人工核实归档',
            });
          }
        }
        return pos.id;
      });
      const needsAccountProof = before?.mode === 'live' && before.status === 'attention' && note && cmp(before.hedgeQty, before.unwoundHedgeQty) > 0
        && BigInt(before.borrowSharesRaw) === 0n && BigInt(before.closedCollateralApyRaw) >= BigInt(before.collateralApyRaw);
      const dismissedId = needsAccountProof ? await this.hedger.withFlatAccountForArchive(before, this.ioStopCtrl.signal, archive) : archive(null);
      return { referenceId: dismissedId, value: this.stateView() };
    });
  }

  private isFreshCommandRequest(requestId: unknown, subject: string): boolean {
    if (typeof requestId !== 'string' || !requestId.trim()) return false;
    const flightKey = `${subject}\0${requestId}`;
    return !this.inFlightCommands.has(flightKey) && !this.store.getCommand(requestId, subject);
  }

  private preemptAutoResumeForEmergency(reason: string): { preempted: boolean; finalize: (dispatched?: boolean) => void } {
    if (this.pendingAutoResume === null || this.status !== 'stopped') {
      return { preempted: false, finalize: () => undefined };
    }
    const preempted = this.pendingAutoResume;
    preempted.canceled = true;
    this.controlEpoch++;
    this.autoResumeAttemptCtrl?.abort();
    return {
      preempted: true,
      finalize: (dispatched = false) => {
        if (dispatched) return;
        if (this.pendingAutoResume === preempted || this.pendingAutoResume === null) {
          this.blockAutoResume(preempted.intent, reason, preempted.attempts);
        }
      },
    };
  }

  vaultEmergencyPause(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
    const validPrecheck = Boolean(
      this.wallet
      && typeof input.confirmWallet === 'string'
      && lower(input.confirmWallet.trim()) === flashLoopVaultAddress(this.wallet),
    );
    const preempt = this.isFreshCommandRequest(input.requestId, subject) && validPrecheck
      ? this.preemptAutoResumeForEmergency('人工触发循环贷金库链上急停已中止自动恢复，本次链上提交未能落定，请核对后手动处理')
      : { preempted: false, finalize: () => undefined };
    let pauseDispatched = false;
    try {
      return this.runIdempotent('fl-emergency-pause', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
        if (!this.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
        const pauseWalletEpoch = this.walletEpoch;
        const liveWallet = this.ensureWalletOnDisk(this.wallet);
        if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
        const vaultAddr = flashLoopVaultAddress(liveWallet);
        const opAddr = flashLoopOperatorAddress(liveWallet);
        if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
        }

        // P1-5：先立即升 controlEpoch 落盘安全级熔断并停监听（确保即使 RPC 宕机或队列堵塞本地也零延迟停手）
        await this.triggerHalt('人工触发循环贷金库链上 emergencyPause()（链上暂停交易待确认）', 'security');
        if (!preempt.preempted) {
          this.autoResumeView = idleAutoResumeView();
        }

        // P1-5：纳入 txExecQueue 串行执行，避免与在途 open/deloop 发生 Nonce 碰撞
        return this.enqueueTxWork(async () => {
          if (this.store.listPendingExecTxs('live', vaultAddr, opAddr).length > 0) {
            throw new ContractError(
              409,
              'tx_pending',
              '本地循环贷引擎已立即熔断停机，但当前存在未结清的在途链上交易占用 Operator Nonce；为避免 Nonce 碰撞，请使用冷钱包直接调用金库 pause()',
            );
          }

          const rpc = this.createExecutionRpc(liveWallet, this.ioStopCtrl.signal);
          const cfg = this.configState.config;
          const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));

          const plan = await planFlashLoopOperatorTx(
            rpc,
            vaultAddr,
            opAddr,
            flashLoopExpectedCodeHash(liveWallet),
            { kind: 'emergency_pause' },
            {
              maxGasGwei: cfg.maxGasGwei,
              urgentGas: true,
              priorityFeeGwei: cfg.priorityFeeGwei,
              // P0-5：紧急暂停恒透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas
              dynamicFee: {
                urgency: 'emergency',
                dynamicEnabled: true,
                staticPriorityFeeWei: staticTipWei,
                ethPriceUsd: this.resolveEthPriceUsd(),
              },
            },
          );
          if (this.closed || this.draining || this.ioStopCtrl.signal.aborted) {
            throw new ContractError(409, 'engine_stopped', '服务正在停机，取消 emergencyPause 签名');
          }
          if (!this.wallet || this.walletEpoch !== pauseWalletEpoch || !this.ensureWalletOnDisk(this.wallet)) {
            throw new ContractError(409, 'wallet_revoked', 'emergencyPause 规划期间磁盘热钱包已吊销或更换（L207）');
          }
          const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
          const nowMs = this.now();
          const pauseTargetBlock = plan.blockNumber + 1;
          const pauseBundleSpan = cfg.submitMode === 'bundle' ? 5 : 1;
          const pauseCtx: EmergencyPauseTxContext = {
            kind: 'emergency_pause',
            ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: pauseTargetBlock + pauseBundleSpan - 1 } : {}),
            maxFeePerGasWei: plan.maxFeePerGas,
            maxPriorityFeePerGasWei: plan.maxPriorityFeePerGas,
          };
          let txRec: FlashLoopTxRecord = {
            id: randomUUID(),
            kind: 'emergency_pause',
            mode: 'live',
            positionId: null,
            status: 'inflight',
            finalityState: 'pending',
            finalizedBlockHash: null,
            replacementTxHash: null,
            txHash: signed.hash,
            nonce: signed.nonce,
            targetBlock: pauseTargetBlock,
            blockNumber: null,
            blockHash: null,
            submitMode: cfg.submitMode,
            routerMode: null,
            builderSummaryJson: null,
            gasUsed: null,
            effectiveGasPriceWei: null,
            feeEth: null,
            equityUsdc: null,
            debtDeltaUsdc: null,
            apyDelta: null,
            walletAddress: vaultAddr,
            operatorAddress: opAddr,
            deadlineBlock: null,
            contextJson: pauseCtx ? JSON.stringify(pauseCtx) : null,
            error: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          this.store.tx(() => {
            this.store.insertTx(txRec);
          });
          pauseDispatched = true;
          this.autoResumeView = idleAutoResumeView();
          markDispatched();

          // P1-5 / P1 #1：走多块（blockSpan=5）高优可靠通道；仅当全部私有通道确定性拒绝（非 unknown）时兜底主 RPC 直发（急停无 MEV 风险）
          let submitRes = await submitFlashLoopTransaction({
            rawTx: signed.raw,
            txHash: signed.hash,
            nonce: signed.nonce,
            targetBlockNumber: pauseTargetBlock,
            submitMode: cfg.submitMode,
            builderEndpoints: cfg.builderEndpoints,
            identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
            fallbackRpc: cfg.submitMode === 'public_rpc' ? rpc : undefined,
            blockSpan: pauseBundleSpan,
            fetchImpl: this.fetchImpl,
            signal: this.ioStopCtrl.signal,
            now: this.now,
          });
          if (
            cfg.submitMode !== 'public_rpc'
            && submitRes.outcome === 'rejected'
            && submitRes.allDeterministicRejected
            && !submitRes.hasUnknownOutcome
          ) {
            // P1-5：兜底发往公开内存池前先同步将 SQLite submitMode 改写为 'public_rpc'，防止后续被 bundle 超时逻辑误判 dropped
            const switchedAt = this.now();
            this.store.tx(() => {
              const cur = this.store.getTx(txRec.id);
              if (cur && (cur.status === 'inflight' || cur.status === 'prepared')) {
                const updated: FlashLoopTxRecord = { ...cur, submitMode: 'public_rpc', updatedAt: switchedAt };
                this.store.updateTx(updated);
                txRec = updated;
              }
            });
            const pubRes = await submitFlashLoopTransaction({
              rawTx: signed.raw,
              txHash: signed.hash,
              nonce: signed.nonce,
              targetBlockNumber: pauseTargetBlock,
              submitMode: 'public_rpc',
              fallbackRpc: rpc,
              fetchImpl: this.fetchImpl,
              signal: this.ioStopCtrl.signal,
              now: this.now,
            });
            const mergedResults = [...submitRes.results, ...pubRes.results];
            const acceptedCount = mergedResults.filter(r => r.disposition === 'accepted').length;
            const hasUnknownOutcome = submitRes.hasUnknownOutcome || pubRes.hasUnknownOutcome || mergedResults.some(r => r.disposition === 'unknown');
            const allDeterministicRejected = acceptedCount === 0
              && !hasUnknownOutcome
              && mergedResults.length > 0
              && mergedResults.every(r => r.disposition === 'rejected');
            submitRes = {
              ...pubRes,
              ok: acceptedCount > 0,
              outcome: acceptedCount > 0 ? 'accepted' : (allDeterministicRejected ? 'rejected' : 'unknown'),
              nonce: signed.nonce,
              acceptedCount,
              attemptedCount: mergedResults.length,
              notSent: submitRes.notSent && pubRes.notSent,
              hasUnknownOutcome,
              allDeterministicRejected,
              results: mergedResults,
            };
          }

          const outcome = this.recordSubmitOutcome({
            txRec,
            submitRes,
            rejectedErrorFallback: '应急暂停交易被所有通道确定性拒绝',
            unknownErrorFallback: '应急暂停交易投递结果不确定，已保留在途状态等待链上核对',
            revertDeloopTargets: false,
          });
          if (outcome.rejected) {
            throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '应急暂停交易被通道拒绝');
          }
          await this.triggerHalt(
            !submitRes.ok && !outcome.alreadySettled
              ? '人工触发循环贷金库链上 emergencyPause()（投递结果待链上核对）'
              : '人工触发循环贷金库链上 emergencyPause()',
            'security',
          );
          this.autoResumeView = idleAutoResumeView();
          return { referenceId: signed.hash, value: this.stateView() };
        });
      }).finally(() => preempt.finalize(pauseDispatched));
    } catch (error) {
      preempt.finalize(pauseDispatched);
      throw error;
    }
  }

  /** P1-2：人工确认排查链上连续回滚熔断后，按当前已结算最高 Nonce 写入水位以解除熔断阻塞（不删除历史审计记录）。 */
  resetConsecutiveReverts(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-reset-reverts', input.requestId, subject, input, 'apyx-fl-reset-reverts', async () => {
      if (this.closed || this.draining) {
        throw new ContractError(503, 'stopping', '服务正在停止');
      }
      if (!this.wallet) {
        throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      }
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) {
        throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已吊销（L207）');
      }
      const vaultAddr = flashLoopVaultAddress(liveWallet);
      const opAddr = flashLoopOperatorAddress(liveWallet);
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
      }
      const maxSettledNonce = this.store.getMaxSettledNonce(vaultAddr, opAddr);
      const clearIntent = this.status !== 'running' && this.status !== 'paused';
      this.store.tx(() => {
        if (maxSettledNonce !== null) {
          this.store.setRevertResetNonce(vaultAddr, opAddr, maxSettledNonce);
        }
        this.store.setMeta('halt_reason', null);
        this.store.setMeta('halt_kind', null);
        this.store.setMeta('halt_mode', null);
        if (clearIntent) {
          this.store.clearRuntimeIntent();
        }
      });
      if (clearIntent) {
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.confirmedBinanceAccountKey = null;
      }
      this.simConsecutiveReverts = 0;
      this.haltReason = null;
      this.haltKind = null;
      this.lastError = null;
      if (this.status === 'halted') {
        this.controlEpoch++;
        this.status = 'stopped';
        this.sessionId = null;
      }
      const refId = maxSettledNonce !== null ? `revert-reset-${maxSettledNonce}` : 'revert-reset-sim';
      this.onAlert?.('apyx-progress', `【Apyx 循环贷连续回滚已人工重置】${maxSettledNonce !== null ? `已记录重置水位 Nonce <= ${maxSettledNonce}` : '已清零模拟回滚计数'}，熔断已解除，请核实链路后再手动启动实盘`);
      return { referenceId: refId, value: this.stateView() };
    });
  }

  // ---- Real-Time Multi-Way Quote Preview ----

  async quotePreview(body: unknown, signal?: AbortSignal): Promise<FlashLoopQuoteSnapshot> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
    }
    const raw = body as Record<string, unknown>;
    const direction = raw.direction;
    if (direction !== 'open' && direction !== 'close') {
      throw new ContractError(400, 'invalid_direction', 'direction 须为 open 或 close');
    }
    let routerPreference: FlashLoopRouterPreference = this.configState.config.routerPreference;
    if (raw.routerPreference !== undefined) {
      if (
        raw.routerPreference !== 'auto'
        && raw.routerPreference !== 'paraswap'
        && raw.routerPreference !== 'pendle'
        && raw.routerPreference !== 'curve_ng'
        && raw.routerPreference !== 'adapter'
      ) {
        throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter');
      }
      routerPreference = raw.routerPreference;
    }

    const cfg = this.configState.config;
    const snap = this.getMonitorSnapshot();
    const ctx = this.deriveMarketContext(snap);
    const marketMeta = ctx.marketMeta;
    const loanDec = marketMeta.loanDecimals;
    const oc = this.onchainStatus;
    const marketOc = oc && this.wallet && lower(flashLoopMarketId(this.wallet)) === marketMeta.marketIdLower ? oc : null;
    const ps = marketOc?.positionState ?? null;
    const vs = marketOc?.vaultState ?? null;

    const toLoanRaw = (amount: number): bigint => {
      const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
      return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
    };

    let inputAmountRaw: bigint;
    let sizing: FlashLoopSizingPlan | null = null;

    if (direction === 'open') {
      const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
      if (explicitRaw !== undefined) {
        inputAmountRaw = explicitRaw;
      } else {
        const equityUsdc = raw.equityUsdc !== undefined ? Number(raw.equityUsdc) : cfg.equityPerTradeUsdc;
        const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
        if (!Number.isFinite(equityUsdc) || equityUsdc < B.min || equityUsdc > B.max) {
          throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
        }
        const equityUsdc6 = toLoanRaw(equityUsdc);
        if (ctx.effectiveAnchorCr !== null && ctx.cappedCr !== null && ctx.oraclePrice24 !== null && ctx.vaultRate18 !== null && ctx.apySpotBuyPrice !== null && ctx.availableUsdc6 !== null) {
          const cfgMaxDebt6 = toLoanRaw(cfg.maxTotalDebtUsdc);
          const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
          const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
          const previewPolicy = resolveFlashLoopEntryPolicy(
            cfg,
            ctx.discountPct,
            {
              requiresStrcHedge: marketMeta.requiresStrcHedge,
              offHours: ctx.offHours,
              baseMaxDebtRaw: vaultMaxDebt6,
              vaultMaxLtvBps,
              hasOnchainVaultState: Boolean(vs),
            },
          );
          sizing = planFlashLoopSizing({
            equityUsdc6,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            cappedCr: ctx.cappedCr,
            vaultRate18: ctx.vaultRate18,
            morphoOraclePrice24: ctx.oraclePrice24,
            spotApyPriceUsdc: ctx.apySpotBuyPrice,
            targetSafeLtvBps: previewPolicy.effectiveTargetSafeLtvBps,
            vaultMaxLtvBps,
            slippageMarginBps: cfg.maxSlippageBps,
            vaultCurrentDebtUsdc6: this.debtForOpening(ps?.debt, ctx.openingAccrual),
            debtRoundingReserveRaw: this.openingDebtReserve(),
            vaultMaxTotalDebtUsdc6: previewPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6,
            morphoAvailableUsdc6: ctx.availableUsdc6,
            morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
            vaultCurrentCollateralApy18: this.mode === 'live' && ps ? ps.collateral : this.sumObserveCol18(),
            lltvBps: marketMeta.lltvBps,
            loanDecimals: loanDec,
            ...(ctx.totalSupplyRaw !== null && ctx.totalBorrowRaw !== null && ctx.totalSupplyRaw > 0n
              ? { morphoTotalSupplyUsdc6: ctx.totalSupplyRaw, morphoTotalBorrowUsdc6: ctx.totalBorrowRaw }
              : {}),
            ...(vs?.maxDebtIncreasePerTx !== undefined ? { maxDebtIncreasePerTxUsdc6: vs.maxDebtIncreasePerTx } : {}),
            ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
          });
        }
        inputAmountRaw = sizing?.ok ? sizing.totalUsdc6 : equityUsdc6;
      }
    } else {
      // P2-8 (L208)：彻底废除 1e12 猜单位启发式，显式拆分 withdrawApy（人类十进制枚数）与 withdrawApyRaw / amountRaw（18d 原始整数 wei）
      const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
      const explicitWithdrawRaw = parseOptionalRawUint(raw.withdrawApyRaw, 'withdrawApyRaw', false);
      const explicitWithdrawHuman = parseOptionalApyHumanAmount(raw.withdrawApy);
      const providedCount = Number(explicitRaw !== undefined) + Number(explicitWithdrawRaw !== undefined) + Number(explicitWithdrawHuman !== undefined);
      if (providedCount > 1) {
        throw new ContractError(400, 'invalid_amount', 'amountRaw、withdrawApyRaw 与 withdrawApy 为互斥字段，不能同时传入（L208）');
      }
      if (explicitRaw !== undefined) {
        inputAmountRaw = explicitRaw;
      } else if (explicitWithdrawRaw !== undefined) {
        inputAmountRaw = explicitWithdrawRaw;
      } else if (explicitWithdrawHuman !== undefined) {
        inputAmountRaw = explicitWithdrawHuman;
      } else if (ps && ps.collateral > 0n) {
        inputAmountRaw = ps.collateral;
      } else {
        inputAmountRaw = 10_000n * 10n ** 18n;
      }
    }

    const reqSignal = anySignal([signal, this.ioStopCtrl.signal], 15_000);
    const quoteWalletEpoch = this.walletEpoch;
    const rpc = this.createExecutionRpc(this.wallet, reqSignal);
    const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (this.lastBlockHead?.baseFeePerGasWei ?? 0n);
    const priorityFeeWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
    const localPools = marketOc?.inlineLocalPools ?? (ctx.vaultRate18 ? buildLocalCurvePoolBundle(snap, ctx.vaultRate18, marketMeta.marketKey) : null);

    const route = await quoteBestFlashLoopRoute({
      direction,
      marketKey: marketMeta.marketKey,
      amountInRaw: inputAmountRaw,
      vaultAddress: this.vaultAddress() ?? PREVIEW_DUMMY_VAULT,
      operatorAddress: this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR,
      maxSlippageBps: cfg.maxSlippageBps,
      routerPreference,
      allowParaswap: marketOc?.paraswapAllowed ?? true,
      allowPendle: marketOc?.pendleAllowed ?? true,
      allowCurveNg: marketOc?.curveNgAllowed ?? false,
      allowAdapter: marketOc?.adapterAllowed ?? false,
      adapterAddress: this.wallet?.adapterAddress ?? null,
      localPools: localPools ?? undefined,
      includeDirectBenchmark: true,
      directQuote: this.directQuote,
      rpcClient: rpc,
      baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
      priorityFeeWei,
      ethPriceUsd: this.resolveEthPriceUsd(),
      apyPriceUsd: ctx.apySpotBuyPrice ?? undefined,
      loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1),
      fetchImpl: this.fetchImpl,
      paraswapBaseUrl: this.paraswapBaseUrl,
      pendleBaseUrl: this.pendleBaseUrl,
      timeoutMs: 6_000,
      signal: reqSignal,
      now: this.now,
    });

    const quoteSnapshot: FlashLoopQuoteSnapshot = {
      ok: route.ok,
      direction,
      inputAmountRaw: inputAmountRaw.toString(),
      selected: route.selected ? serializeCandidate(route.selected) : null,
      candidates: route.candidates.map(serializeCandidate),
      sizing: serializeSizing(sizing),
      reason: route.reason,
      quotedAt: this.now(),
    };
    if (this.walletEpoch === quoteWalletEpoch) {
      this.latestQuote = quoteSnapshot;
    }
    return quoteSnapshot;
  }

  // ---- Wallet Setup & Owner Calldata ----

  setupWallet(body: unknown): Promise<FlashLoopStateView> {
    return this.bindWallet(body, false);
  }

  rotateOperator(body: unknown): Promise<FlashLoopStateView> {
    return this.bindWallet(body, true);
  }

  private requireRotationWalletOnDisk(): FlashLoopWalletFile {
    if (!this.wallet) throw new ContractError(409, 'wallet_missing', '请先绑定循环贷金库');
    const disk = this.ensureWalletOnDisk(this.wallet);
    if (!disk) throw new ContractError(409, 'wallet_changed', '磁盘上的循环贷钱包文件已吊销');
    if (!isDeepStrictEqual(disk, this.wallet)) {
      this.purgeRevokedWalletMemory('磁盘上的循环贷钱包配置已变化，须重新核对原绑定');
      throw new ContractError(409, 'wallet_changed', '磁盘上的循环贷钱包配置已变化，请重新核对绑定');
    }
    return disk;
  }

  private requireRotationWallet(): FlashLoopWalletFile {
    const disk = this.requireRotationWalletOnDisk();
    if (this.closed || this.draining || this.status === 'running' || this.status === 'paused' || this.pendingAutoResume
        || this.maintenanceInFlight || this.bootRecoveryPromise || this.blockEvalInFlight || this.pendingHalts.size
        || this.inFlightCommands.size || this.hedger.activeInFlightCount()) {
      throw new ContractError(409, 'engine_busy', '请先停止循环贷执行、取消自动恢复，并等待当前核对与写入完成');
    }
    if (this.store.listPendingTxs('live').length || this.store.listTipConfirmedTxs('live').length
        || this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
      throw new ContractError(409, 'unsettled_writes', '仍有待结清的循环贷交易或 STRC 对冲，请核清后再更换');
    }
    for (const pos of this.store.listActivePositions('live')) {
      const open = pos.openTxHash ? this.store.getTxByHash(pos.openTxHash) : null;
      if (pos.status !== 'hedged' || !this.positionBelongsToMarket(pos, disk.vaultAddress, disk.marketId)
          || open?.kind !== 'open' || open.mode !== 'live' || open.positionId !== pos.id || open.status !== 'confirmed'
          || open.finalityState !== 'finalized' || !open.blockHash || open.blockHash !== open.finalizedBlockHash
          || lower(open.walletAddress ?? '') !== disk.vaultAddress) {
        throw new ContractError(409, 'unsettled_position', '仅允许保留已终局、已完成对冲且归属当前金库及市场的循环贷持仓');
      }
    }
    return disk;
  }

  private bindWallet(body: unknown, rotate: boolean): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '循环贷实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (!rotate && this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已配置循环贷金库，如需更换请先移除当前配置');
      }
      const before = rotate ? this.requireRotationWallet() : null;
      const candidate = before ? walletWithRotatedOperator(before, body) : null;
      const parsed = parseFlashLoopWalletSetup(candidate ?? body, this.otherWallets());
      if (candidate) parsed.wallet = candidate;
      if (!rotate) {
        const foreign = this.findForeignLiveState(lower(parsed.vaultAddress));
        if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
          throw new ContractError(409, 'active_live_state', '数据库存在归属其他循环贷金库的未平仓实盘持仓、在途交易或未结清对冲单，禁止直接绑定新金库或覆盖磁盘旧钱包文件');
        }
      }

      if (!rotate && parsed.wallet.wsRpcUrl) {
        await this.verifyWsMainnetChainId(parsed.wallet.wsRpcUrl, this.ioStopCtrl.signal);
      }

      // 在首次读取链上前清空旧水位与旧故障转移缓存，保留本次探测出的故障节点冷却态
      if (!rotate) this.resetBlockHeightState();
      const rpc = this.createExecutionRpc(parsed.wallet, this.ioStopCtrl.signal);
      let preOnchain: FlashLoopOnchainStatus | null = null;
      let preError: string | null = null;
      this.rotatingOperator = rotate;
      try {
        if (before) await checkRotationNonce(rpc, flashLoopOperatorAddress(before));
        preOnchain = await this.readBoundFlashLoopVault(rpc, parsed.wallet, false);
      } catch (error) {
        if (rotate && error instanceof ContractError) throw error;
        preError = sanitizeFlashLoopError(error);
      } finally {
        this.rotatingOperator = false;
        if (before && !isDeepStrictEqual(this.requireRotationWallet(), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
      }
      if (this.closed || this.draining) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止循环贷金库绑定');
      }

      if (!preOnchain) {
        throw new ContractError(502, 'rpc_unavailable', `绑定通用循环贷金库须先核对链上指纹与角色：${preError ?? 'RPC 读取失败'}`);
      }
      if (preOnchain.codeMissing) {
        throw new ContractError(409, 'vault_code_missing', preOnchain.error ?? '目标地址尚未部署合约代码');
      }
      if (preOnchain.codeHashMismatch || !preOnchain.codeVerified) {
        throw new ContractError(409, 'vault_code_mismatch', preOnchain.error ?? '金库链上合约代码指纹与 expectedCodeHash 不一致');
      }
      if (preOnchain.stateReadUnauthorized) {
        throw new ContractError(409, 'operator_mismatch', preOnchain.error ?? '金库拒绝当前 Operator 读取 getState()，请核对 Operator 私钥');
      }
      if (!preOnchain.vaultState) {
        throw new ContractError(502, 'rpc_incomplete', preOnchain.error ?? '未能完整读取循环贷金库链上状态');
      }
      if (!preOnchain.marketMatches) {
        throw new ContractError(409, 'market_mismatch', preOnchain.error ?? '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致');
      }
      if (lower(preOnchain.vaultState.owner) !== parsed.expectedOwner) {
        throw new ContractError(409, 'owner_mismatch', `链上金库 Owner（${preOnchain.vaultState.owner}）与期望冷钱包（${parsed.expectedOwner}）不一致`);
      }
      if (!preOnchain.operatorMatches) {
        throw new ContractError(409, 'operator_mismatch', `链上金库 Operator（${preOnchain.vaultState.operator}）与当前热钱包（${parsed.operatorAddress}）不一致`);
      }
      if (!preOnchain.ownerSeparationOk) {
        throw new ContractError(409, 'wallet_confusion', '冷热分权拦截：链上金库 Owner 与 Operator 或 Vault 重合');
      }
      if (lower(preOnchain.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
        throw new ContractError(409, 'pending_owner', '金库存在未清零的待接管 pendingOwner，拒绝绑定');
      }
      if (preOnchain.error) {
        throw new ContractError(502, 'rpc_incomplete', preOnchain.error);
      }

      parseFlashLoopWalletSetup(parsed.wallet, this.otherWallets());
      if (before && !isDeepStrictEqual(this.requireRotationWalletOnDisk(), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
      writeFlashLoopWallet(this.dataDir, parsed.wallet);
      if (rotate) this.receiptSearches.clear();
      const boundAt = this.now();
      this.vaultSeenHeight.set(this.vaultHeightKey(parsed.wallet), { height: preOnchain.blockNumber, observedAtMs: boundAt });
      this.recordVerifiedHttpBlock(preOnchain.blockNumber, boundAt);
      this.lastBlockNumber = preOnchain.blockNumber;
      this.walletEpoch++;
      this.wallet = parsed.wallet;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.onchainStatus = preOnchain;
      this.onchainError = preOnchain.error;
      this.latestQuote = null;
      this.lastWalletPollAt = this.now();
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;
      this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      this.onAlert?.('apyx-progress', `【Apyx 循环贷金库已绑定】金库 ${parsed.vaultAddress.slice(0, 6)}…${parsed.vaultAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}`);
      return this.stateView();
    });
  }

  async updateWalletRpc(body: unknown): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
      const parsed = parseFlashLoopWalletRpc(body);
      const nextWallet: FlashLoopWalletFile = {
        operatorPrivateKey: liveWallet.operatorPrivateKey,
        vaultAddress: liveWallet.vaultAddress,
        expectedOwner: liveWallet.expectedOwner,
        expectedCodeHash: liveWallet.expectedCodeHash,
        marketId: liveWallet.marketId,
        ...(liveWallet.flashbotsIdentityKey ? { flashbotsIdentityKey: liveWallet.flashbotsIdentityKey } : {}),
        ...(parsed.hasRpcUrl ? (parsed.rpcUrl ? { rpcUrl: parsed.rpcUrl } : {}) : (liveWallet.rpcUrl ? { rpcUrl: liveWallet.rpcUrl } : {})),
        ...(parsed.hasRpcUrls ? (parsed.rpcUrls && parsed.rpcUrls.length > 0 ? { rpcUrls: parsed.rpcUrls } : {}) : (liveWallet.rpcUrls && liveWallet.rpcUrls.length > 0 ? { rpcUrls: liveWallet.rpcUrls } : {})),
        ...(parsed.hasWsRpcUrl ? (parsed.wsRpcUrl ? { wsRpcUrl: parsed.wsRpcUrl } : {}) : (liveWallet.wsRpcUrl ? { wsRpcUrl: liveWallet.wsRpcUrl } : {})),
        ...(parsed.hasAdapterAddress ? (parsed.adapterAddress ? { adapterAddress: parsed.adapterAddress } : {}) : (liveWallet.adapterAddress ? { adapterAddress: liveWallet.adapterAddress } : {})),
      };
      // P1-7 + P2-1：校验新配置全部 RPC peer 均返回以太坊主网 eth_chainId === '0x1'，严禁将测试网/错误链节点写入故障转移池
      if (parsed.hasRpcUrl || parsed.hasRpcUrls) {
        const peerUrls = resolveFlashLoopRpcUrls(nextWallet, this.configState.config.rpcUrls);
        const verifySignal = anySignal([this.ioStopCtrl.signal], 5_000);
        await Promise.all(peerUrls.map(async url => {
          const client = this.customRpcFactory
            ? this.customRpcFactory(url, verifySignal)
            : this.makeRpc(url, verifySignal);
          let rawChainId: unknown;
          try {
            rawChainId = await client.request('eth_chainId', [], 5_000);
          } catch (err) {
            throw new ContractError(
              400,
              'rpc_chain_verify_failed',
              `RPC 端点 ${sanitizeEndpointLabel(url)} eth_chainId 校验失败：${sanitizeFlashLoopError(err)}`,
            );
          }
          const normalized = typeof rawChainId === 'string' ? rawChainId.trim().toLowerCase() : '';
          const parsedCid = /^0x[0-9a-f]+$/.test(normalized) ? BigInt(normalized) : null;
          if (parsedCid !== ETH_MAINNET_CHAIN_ID) {
            throw new ContractError(
              400,
              'wrong_chain',
              `RPC 端点 ${sanitizeEndpointLabel(url)} 返回链编号 ${normalized || String(rawChainId)}，并非以太坊主网（0x1），已拒绝保存`,
            );
          }
        }));
      }
      if (parsed.hasWsRpcUrl && nextWallet.wsRpcUrl) {
        await this.verifyWsMainnetChainId(nextWallet.wsRpcUrl, this.ioStopCtrl.signal);
      }
      writeFlashLoopWallet(this.dataDir, nextWallet);
      this.wallet = nextWallet;
      this.walletEpoch++;
      // P2-1 / L089：先停旧 WS watcher 再清空块高/高水位/旧链上状态，防止刷新 await 期间旧 WS 帧把污染块高写回
      this.stopBlockWatcher();
      this.resetBlockHeightState(true);
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
      if (this.status === 'running') {
        this.startBlockWatcher();
      } else {
        this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      }
      return this.stateView();
    });
  }

  async resetWallet(body: unknown): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
        throw new ContractError(409, 'live_running', '请先停止循环贷实盘再移除金库配置');
      }
      if (
        this.store.listActivePositions('live').length > 0
        || this.store.listPendingExecTxs('live').length > 0
        || this.store.listUnsettledHedges().some(h => h.mode === 'live')
      ) {
        throw new ContractError(409, 'active_live_state', '存在未平仓实盘持仓、在途链上交易或未结清实盘 STRC 对冲单，禁止移除钱包配置');
      }
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '当前未配置循环贷金库');
      const vaultAddr = flashLoopVaultAddress(this.wallet);
      const opAddr = flashLoopOperatorAddress(this.wallet);
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const confirm = typeof raw.confirm === 'string' ? lower(raw.confirm.trim()) : '';
      if (confirm !== vaultAddr && confirm !== opAddr) {
        throw new ContractError(400, 'confirm_mismatch', '确认地址须为当前循环贷金库地址或 Operator 地址');
      }
      removeFlashLoopWallet(this.dataDir);
      this.wallet = null;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.onchainStatus = null;
      this.onchainError = null;
      this.latestQuote = null;
      this.resetBlockHeightState();
      this.lastWalletPollAt = 0;
      this.walletEpoch++;
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      return this.stateView();
    });
  }

  async ownerCalldata(body: unknown): Promise<FlashLoopOwnerCalldataReply> {
    const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const wallet = this.wallet;
    if (!wallet) throw new ContractError(409, 'wallet_missing', '请先绑定循环贷金库');
    const vaultAddr = flashLoopVaultAddress(wallet);
    if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== vaultAddr)) {
      throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定循环贷金库不一致');
    }
    const rpc = this.createExecutionRpc(wallet, this.ioStopCtrl.signal);
    const live = await this.readBoundFlashLoopVault(rpc, wallet);
    if (this.closed || this.wallet !== wallet) throw new ContractError(409, 'wallet_changed', '核验期间钱包已更换');
    if (!live.codeVerified) {
      throw new ContractError(409, 'vault_code_mismatch', live.error ?? '无法核实循环贷金库字节码指纹');
    }
    const boundMarket = findFlashLoopMarketById(flashLoopMarketId(wallet))
      ?? (live.vaultState?.marketId ? findFlashLoopMarketById(live.vaultState.marketId) : null)
      ?? getFlashLoopMarket(this.configState.config.marketKey ?? 'apyusd-usdc');
    const reply = buildFlashLoopOwnerCalldata(body, {
      vaultAddress: vaultAddr,
      operatorAddress: flashLoopOperatorAddress(wallet),
      marketLltv: live.vaultState?.lltv ?? BigInt(boundMarket.lltvBps) * 10n ** 14n,
      loanDecimals: boundMarket.loanDecimals,
      loanSymbol: boundMarket.loanSymbol,
      loanToken: boundMarket.loanToken,
      adapterAddress: wallet.adapterAddress ?? null,
    });
    const recovery = isFlashLoopRecoveryAction({
      action: reply.action,
      newOperator: raw?.newOperator,
      allowed: raw?.allowed,
      newBudget: raw?.newBudget,
      newBudgetRaw: raw?.newBudgetRaw,
    });
    if (recovery) {
      if (!live.stateReadUnauthorized) {
        if (!live.marketMatches) {
          throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
        }
        if (!live.ownerSeparationOk) {
          throw new ContractError(409, 'wallet_confusion', '金库冷热所有权尚未核实');
        }
      }
      return reply;
    }
    if (live.stateReadUnauthorized || !live.operatorMatches) {
      throw new ContractError(409, 'operator_mismatch', live.error ?? '链上金库 Operator 与当前热钱包不一致');
    }
    if (!live.vaultState) {
      throw new ContractError(502, 'rpc_incomplete', live.error ?? '未能读取完整金库状态');
    }
    if (!live.marketMatches) {
      throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
    }
    if (lower(live.vaultState.owner) !== flashLoopExpectedOwner(wallet)) {
      throw new ContractError(409, 'owner_mismatch', '链上金库 Owner 与预期冷钱包不一致');
    }
    if (!live.ownerSeparationOk) {
      throw new ContractError(409, 'wallet_confusion', '金库冷热角色冲突');
    }
    if (lower(live.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
      throw new ContractError(409, 'pending_owner', '金库待接管地址须先清零');
    }
    if (live.error) {
      throw new ContractError(502, 'rpc_incomplete', live.error);
    }
    if (live.vaultState.paused && (reply.action === 'depositUsdc' || reply.action === 'depositApxUsd')) {
      throw new ContractError(409, 'vault_paused', '暂停期间停止向金库转入资金');
    }
    return reply;
  }

  // ---- UnlockReceipt Tracking ----

  async trackUnlockReceipt(body: unknown, signal?: AbortSignal): Promise<FlashLoopStateView> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
    }
    const raw = body as Record<string, unknown>;
    const tokenIdBig = parseOptionalRawUint(raw.tokenId, 'tokenId', true);
    if (tokenIdBig === undefined) {
      throw new ContractError(400, 'invalid_token_id', 'tokenId 须为非负整数');
    }
    const tokenId = tokenIdBig.toString();
    const apyShares = parseOptionalRawUint(raw.apyShares, 'apyShares', true)?.toString() ?? '0';
    const claimTxHash = typeof raw.claimTxHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw.claimTxHash.trim())
      ? raw.claimTxHash.trim().toLowerCase()
      : null;

    const reqSignal = anySignal([signal, this.ioStopCtrl.signal], 15_000);
    await this.queryAndUpsertUnlock(tokenId, apyShares, claimTxHash, reqSignal, true);
    return this.stateView();
  }

  private async queryAndUpsertUnlock(
    tokenId: string,
    apyShares: string,
    claimTxHash: string | null,
    signal: AbortSignal,
    throwOnError: boolean,
  ): Promise<FlashLoopUnlockRecord | null> {
    const rpc = this.createExecutionRpc(this.wallet, signal);
    const idWord = encodeUint256(BigInt(tokenId));
    try {
      const replies = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_GET_RECEIPT_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_PREVIEW_CLAIM_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_IS_CLAIMABLE_SEL, [idWord]) }, 'latest'] },
      ]);
      const rChain = replies[0]!;
      const rOwner = replies[1]!;
      const rReceipt = replies[2]!;
      const rPreview = replies[3]!;
      const rClaimable = replies[4]!;
      if (!rChain.ok) throw rChain.error;
      const chainId = parseHexBigInt(rChain.result);
      if (chainId !== ETH_MAINNET_CHAIN_ID) {
        throw new ContractError(409, 'wrong_chain', '非以太坊主网节点，拒绝查询 UnlockReceipt');
      }

      const existing = this.store.getUnlock(tokenId);
      const nowMs = this.now();

      // P2-4：严格区分合约确定性 revert（凭证已销毁）与瞬态节点 RPC 错误（限流/超时/5xx/剪枝），防误标 claimed
      if (!rOwner.ok) {
        if (!isDeterministicContractRevert(rOwner.error)) {
          throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 所有权节点异常：${sanitizeFlashLoopError(rOwner.error)}`);
        }
        if (!existing) {
          throw new ContractError(404, 'unlock_not_found', `未找到有效的 UnlockReceipt #${tokenId}（不存在或已提取）`);
        }
        const receiptAlsoReverted = !rReceipt.ok && isDeterministicContractRevert(rReceipt.error);
        let confirmedRevert = receiptAlsoReverted;
        if (!confirmedRevert) {
          const confirmReplies = await rpc.batch([
            { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
          ]);
          const rConfirm = confirmReplies[0];
          confirmedRevert = Boolean(rConfirm && !rConfirm.ok && isDeterministicContractRevert(rConfirm.error));
        }
        if (!confirmedRevert) {
          throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} 所有权二次复核未确认销毁，暂保留原状态`);
        }
        return this.store.upsertUnlock({
          ...existing,
          isClaimable: false,
          status: 'claimed',
          claimTxHash: claimTxHash ?? existing.claimTxHash,
          updatedAt: nowMs,
        });
      }
      if (typeof rOwner.result !== 'string' || rOwner.result.length < 66) {
        throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} ownerOf 返回数据异常`);
      }

      const ownerAddr = decodeAddress(rOwner.result, 0);
      const allowedOwners = new Set<string>();
      const configuredVault = this.vaultAddress();
      if (configuredVault) allowedOwners.add(configuredVault);
      if (this.wallet) allowedOwners.add(flashLoopExpectedOwner(this.wallet));
      if (existing?.vaultAddress) allowedOwners.add(lower(existing.vaultAddress));
      if (allowedOwners.size > 0 && !allowedOwners.has(ownerAddr)) {
        throw new ContractError(409, 'unlock_owner_mismatch', `UnlockReceipt #${tokenId} 归属 ${ownerAddr}，不属于当前冷钱包 Owner 或循环贷金库`);
      }

      if (!rReceipt.ok || typeof rReceipt.result !== 'string' || rReceipt.result.length < 2 + 4 * 64) {
        throw new ContractError(502, 'rpc_failed', `读取 UnlockReceipt #${tokenId} 详情失败`);
      }
      const netApxAssets = decodeUint256(rReceipt.result, 0).toString();
      const feeInAssets = decodeUint256(rReceipt.result, 1).toString();
      const createdAtSec = Number(decodeUint256(rReceipt.result, 2));
      const claimableAtSec = Number(decodeUint256(rReceipt.result, 3));
      const previewClaimAssets = rPreview.ok && typeof rPreview.result === 'string' && rPreview.result.length >= 66
        ? decodeUint256(rPreview.result, 0).toString()
        : netApxAssets;
      const isClaimable = rClaimable.ok && typeof rClaimable.result === 'string' && rClaimable.result.length >= 66
        ? decodeUint256(rClaimable.result, 0) !== 0n
        : nowMs >= claimableAtSec * 1000;
      const status: FlashLoopUnlockStatus = isClaimable ? 'claimable' : 'locked';

      return this.store.upsertUnlock({
        tokenId,
        vaultAddress: ownerAddr,
        apyShares: apyShares !== '0' ? apyShares : (existing?.apyShares ?? '0'),
        netApxAssets,
        feeInAssets,
        previewClaimAssets,
        createdAt: createdAtSec * 1000,
        claimableAt: claimableAtSec * 1000,
        isClaimable,
        status,
        claimTxHash: claimTxHash ?? existing?.claimTxHash ?? null,
        updatedAt: nowMs,
      });
    } catch (error) {
      if (throwOnError) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
      }
      this.log(`刷新 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
      return null;
    }
  }

  private async refreshTrackedUnlocks(signal: AbortSignal): Promise<void> {
    const t = this.now();
    if (t - this.lastUnlockRefreshAt < UNLOCK_REFRESH_MS) return;
    this.lastUnlockRefreshAt = t;
    const list = this.store.listUnlocks().filter(u => u.status === 'locked' || u.status === 'claimable');
    for (const item of list) {
      if (signal.aborted || this.closed) break;
      await this.queryAndUpsertUnlock(item.tokenId, item.apyShares, item.claimTxHash, signal, false);
    }
  }

  // ---- Views & Blockers ----

  private computeEmergencyPauseState(vaultAddr: string | null, opAddr: string | null): FlashLoopEmergencyPauseState {
    if (this.onchainStatus?.vaultState?.paused === true) return 'paused';
    const onchainUnpaused = this.onchainStatus?.vaultState?.paused === false;
    const onchainBlock = this.onchainStatus?.blockNumber ?? 0;
    const recent = this.store.listRecentTxs(30, 'live').filter(tx => {
      if (tx.kind !== 'emergency_pause') return false;
      if (vaultAddr && tx.walletAddress && lower(tx.walletAddress) !== vaultAddr) return false;
      if (opAddr && tx.operatorAddress && lower(tx.operatorAddress) !== opAddr) return false;
      return true;
    });
    // P1-12：双轨 RBF 同 Nonce 下若已有一笔 confirmed，另一笔尚未收敛 replaced 的伴生 inflight 行不再视为 pending
    const confirmedNonces = new Set<number>();
    for (const tx of recent) {
      if (tx.status === 'confirmed' && tx.finalityState !== 'reorged') {
        confirmedNonces.add(tx.nonce);
      }
    }
    for (const tx of recent) {
      if ((tx.status === 'inflight' || tx.status === 'prepared') && !confirmedNonces.has(tx.nonce)) {
        return 'pause_pending_confirmation';
      }
      if (tx.status === 'confirmed' && tx.finalityState !== 'reorged') {
        // P2-2：冷钱包链上执行 unpause() 且读到更新块 paused === false 后，历史已确认 emergency_pause 不应继续覆盖为 paused
        if (onchainUnpaused && (tx.blockNumber === null || onchainBlock >= tx.blockNumber)) {
          continue;
        }
        return 'paused';
      }
    }
    return 'none';
  }

  private computeLiveBlockers(): string[] {
    const blockers: string[] = [];
    const cfg = this.configState.config;
    const marketMeta = this.activeMarketMeta('live');
    const loanDec = marketMeta.loanDecimals;
    if (!this.bootRecovered) blockers.push(this.bootRecoveryError ?? '冷启动恢复尚未完成');
    if (!this.wallet) blockers.push('尚未绑定通用循环贷金库（可在下方一键部署，或导入 profile.json 绑定）');
    if (this.walletError) blockers.push(this.walletError);
    const marketMismatch = this.checkLiveMarketConfigMismatch();
    if (marketMismatch) blockers.push(marketMismatch);

    if (this.hedgeActiveForCurrentConfig('live')) {
      if (!this.hedger.configured()) blockers.push('已启用 Binance 对冲，但未配置 oil 的 Binance 执行账户');
      if (this.l205BlockedReason) blockers.push(this.l205BlockedReason);
      else if (!this.l205Coordinator && this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        blockers.push(`L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`);
      }
    }

    const activeLive = this.store.listActivePositions('live');
    const attention = activeLive.filter(p => p.status === 'attention');
    if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓`);

    const boundVaultLower = this.wallet ? flashLoopVaultAddress(this.wallet) : null;
    if (boundVaultLower) {
      const foreign = this.findForeignLiveState(boundVaultLower);
      if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
        blockers.push(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），禁止以当前金库启动实盘`);
      }
    }

    const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
    if (canonicalReverts >= cfg.maxConsecutiveReverts) {
      blockers.push(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次）`);
    }

    const snap = this.getMonitorSnapshot();
    const ctx = this.deriveMarketContext(snap, undefined, 'live');

    if (this.wallet) {
      const oc = this.onchainStatus;
      if (!oc) {
        blockers.push(this.onchainError ?? '尚未读到循环贷金库链上状态');
      } else {
        if (this.onchainError && this.onchainError !== oc.error) blockers.push(this.onchainError);
        if (oc.codeMissing) blockers.push('循环贷金库地址未检测到已部署合约代码（eth_getCode 为空）');
        else if (oc.codeHashMismatch) blockers.push('循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
        else if (!oc.codeVerified) blockers.push(oc.error ?? '循环贷金库字节码指纹未通过核验');
        else if (oc.stateReadUnauthorized) blockers.push('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
        else {
          if (oc.error) blockers.push(oc.error);
          if (!oc.marketMatches) blockers.push(`循环贷金库链上 Morpho 市场参数与 ${marketMeta.marketKey} 预期不一致`);
          if (!oc.operatorMatches) blockers.push('链上金库 operator 与当前热钱包不一致');
          if (!oc.ownerSeparationOk) blockers.push('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
          const expOwner = flashLoopExpectedOwner(this.wallet);
          if (oc.vaultState && lower(oc.vaultState.owner) !== expOwner) {
            blockers.push(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
          }
          if (oc.vaultState && lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
            blockers.push('金库待接管地址 pendingOwner 未清零');
          }
          if (oc.vaultState?.paused) blockers.push('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
          const anyRouter = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
          if (!anyRouter) {
            blockers.push('金库链上尚未启用 ParaSwap V6.2 / Pendle V4 / Curve Router NG / Adapter 白名单路由器，请由冷钱包调用 setRouter(router, true)');
          } else if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
            blockers.push('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
          } else if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
            blockers.push('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
          } else if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
            blockers.push('策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单');
          } else if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
            blockers.push('策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单');
          }
          if (oc.vaultState && oc.vaultState.maxBuyPrice <= 0n) {
            blockers.push('金库静态买价上限 maxBuyPrice 为 0');
          }
        }
        const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
        if (marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
          blockers.push(`Chainlink Capped CR 当前无效或低于下限 ${minCappedCr}`);
        }
        const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
        if (eth < cfg.minEthGas) blockers.push(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
        if (oc.positionState && oc.positionState.loanBalance < minFlashLoopEquityRaw(loanDec)) {
          const loanBal = scaleBigInt(oc.positionState.loanBalance, loanDec, 2);
          blockers.push(`金库可用 ${marketMeta.loanSymbol} 余额（${loanBal.toFixed(2)}）低于单笔自有本金下限 ${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min}`);
        }
      }
    }

    return blockers;
  }

  stateView(): FlashLoopStateView {
    const snap = this.getMonitorSnapshot();
    const cfg = this.configState.config;
    const t = this.now();
    const ctx = this.deriveMarketContext(snap);
    const wsUrl = this.resolveEffectiveWsUrl();
    const opAddr = this.operatorAddress();
    const vaultAddr = this.vaultAddress();
    const identityAddr = this.wallet ? lower(addressOf(flashLoopIdentityPrivateKey(this.wallet))) : null;
    const pendingFinalityTxCount = this.store.listTipConfirmedTxs('live', vaultAddr, opAddr).length;

    return {
      status: this.status,
      mode: this.mode,
      sessionId: this.sessionId,
      revision: this.configState.revision,
      haltReason: this.haltReason,
      haltKind: this.haltKind,
      emergencyPauseState: this.computeEmergencyPauseState(vaultAddr, opAddr),
      lastError: this.lastError,
      lastBlockNumber: this.lastBlockNumber ?? snap.blockNumber,
      lastTickAt: this.lastTickAt,
      updatedAt: this.lastTickAt ?? t,
      config: cfg,
      watcher: serializeWatcherStatus(this.watcher ? this.watcher.getStatus() : this.watcherStatus),
      mevShare: this.mevShareStream ? this.mevShareStream.getStatus() : this.mevShareStatus,
      wallet: {
        configured: Boolean(this.wallet),
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        expectedOwner: this.wallet ? flashLoopExpectedOwner(this.wallet) : null,
        expectedCodeHash: this.wallet ? flashLoopExpectedCodeHash(this.wallet) : null,
        marketId: this.wallet ? flashLoopMarketId(this.wallet) : null,
        rpcHost: flashLoopRpcHost(this.wallet?.rpcUrl),
        wsRpcHost: wsUrl ? sanitizeEndpointLabel(wsUrl) : null,
        flashbotsIdentityAddress: identityAddr,
        onchain: serializeOnchainStatus(this.onchainStatus),
        pendingFinalityTxCount,
        lastError: this.walletError ?? this.onchainError,
      },
      binance: {
        configured: this.hedger.configured(),
        account: this.hedger.accountId(),
        symbol: APYX_HEDGE_SYMBOL,
        externalConflict: this.l205BlockedReason,
      },
      morpho: {
        marketKey: ctx.marketMeta.marketKey,
        loanSymbol: ctx.marketMeta.loanSymbol,
        requiresStrcHedge: ctx.marketMeta.requiresStrcHedge,
        availableUsdc: ctx.availableUsdc,
        utilization: ctx.utilization,
        borrowApy: ctx.borrowApy,
        oraclePrice: ctx.oraclePrice,
        vaultRate: ctx.vaultRate,
      },
      anchor: {
        cappedCr: ctx.cappedCr,
        liveEstimatedCr: ctx.liveEstimatedCr,
        effectiveAnchorCr: ctx.effectiveAnchorCr,
        offHours: ctx.offHours,
        apxSpotPrice: ctx.apxSpotBuyPrice,
        apySpotPrice: ctx.apySpotBuyPrice,
        discountPct: ctx.discountPct,
        apyNavDiscountPct: ctx.apyNavDiscountPct,
        realAnchorLtvCapBps: ctx.realAnchorLtvCapBps,
        projectedLtvPct: ctx.projectedLtvPct,
        oracleSkewDetected: ctx.oracleSkewDetected,
        vaultMaxLtvClamped: ctx.vaultMaxLtvClamped,
        activeLadderRungIndex: ctx.activeLadderRungIndex,
        activeLadderMinDiscountPct: ctx.activeLadderMinDiscountPct,
        activeLadderMaxDebtSharePct: ctx.activeLadderMaxDebtSharePct,
        activeLadderTargetSafeLtvPct: ctx.activeLadderTargetSafeLtvPct,
        offHoursHoldMaxSafeLtvPct: ctx.offHoursHoldMaxSafeLtvPct,
      },
      latestQuote: this.latestQuote,
      activePositions: this.store.listActivePositions(),
      recentTxs: this.store.listRecentTxs(30),
      unlocks: this.store.listUnlocks(),
      stats: this.store.stats(vaultAddr, opAddr),
      blockers: this.computeLiveBlockers(),
      autoResume: { ...this.autoResumeView },
    };
  }

  historyView(options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }): FlashLoopHistoryView {
    const page = this.store.listClosedPositions(options);
    const txs = this.store.listRecentTxs(options.limit, options.mode);
    return {
      items: page.items,
      txs,
      nextCursor: page.nextCursor,
    };
  }

  // ---- Background Maintenance Loop & Graceful Shutdown ----

  async loop(context: FlashLoopLoopContext): Promise<void> {
    if (!this.bootRecovered && !this.closed && !context.stopped()) {
      await this.recoverOnBoot(this.ioStopCtrl.signal).catch(() => undefined);
    }
    while (!context.stopped() && !this.closed && !this.loopStopCtrl.signal.aborted) {
      const task = this.maintenanceTick(this.ioStopCtrl.signal).catch(err => {
        this.log(`后台巡检异常：${sanitizeFlashLoopError(err)}`);
      });
      this.tickInFlight = task;
      await task;
      if (this.tickInFlight === task) this.tickInFlight = null;
      if (context.stopped() || this.closed || this.loopStopCtrl.signal.aborted) break;
      await context.pause(this.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS);
    }
  }

  /** P2：下一拍巡检重试此前因单次瞬时 Binance 只读故障暂缓对冲的 hedging 实盘持仓。 */
  private async retryPendingHedgingPositions(signal: AbortSignal): Promise<void> {
    if (this.closed || this.draining || signal.aborted) return;
    if (!this.configState.config.enableBinanceHedge) return;
    const activeLive = this.store.listActivePositions('live').filter(p => p.status === 'hedging');
    if (activeLive.length === 0) return;
    const unsettled = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    for (const pos of activeLive) {
      if (this.closed || this.draining || signal.aborted) break;
      if (unsettled.some(h => h.positionId === pos.id) || this.hedger.pendingOpenEvidence(pos)) continue;
      const marketSpec = (pos.marketId ? findFlashLoopMarketById(pos.marketId) : null)
        ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc');
      if (!marketSpec.requiresStrcHedge || pos.hedgeRatio <= 0) {
        this.store.updatePosition({ ...pos, status: 'hedged', updatedAt: this.now() });
        continue;
      }
      const outcome = await this.hedger.hedgePosition(pos.id, this.configState.config, signal);
      if (outcome.ok) {
        const fresh = this.store.getPosition(pos.id);
        if (fresh && fresh.status === 'hedging') {
          this.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: this.now() });
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 循环贷延迟补对冲完成】持仓 ${pos.id.slice(0, 8)} 已空 STRCUSDT ${outcome.filledQty} @ ${outcome.avgPrice ?? '-'}`,
          );
        }
      }
    }
  }

  /** 执行单次巡检（供后台循环与确定性测试复用）。 */
  maintenanceTick(signal: AbortSignal = this.ioStopCtrl.signal): Promise<void> {
    if (this.closed || signal.aborted || this.rotatingOperator) return Promise.resolve();
    this.maintenanceInFlight++;
    return this.runMaintenanceTick(signal).finally(() => { this.maintenanceInFlight--; });
  }

  private async runMaintenanceTick(signal: AbortSignal): Promise<void> {
    let retrySales = false;
    if (!this.bootRecovered) {
      await this.recoverOnBoot(signal);
    } else if (this.hedger.configured() && this.hedger.activeInFlightCount() === 0 && this.now() >= this.nextHedgeRecheckAt) {
      this.nextHedgeRecheckAt = this.now() + UNSETTLED_HEDGE_RECHECK_MS;
      this.rememberSaleUnwinds();
      retrySales = true;
      if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) await this.hedger.recoverUnsettledHedges(signal);
    }
    if (this.wallet) {
      await this.refreshWalletOnchainState(signal, false);
      await this.reconcilePendingTxs(signal);
      if (retrySales) await this.retrySaleUnwinds(signal);
      await this.retryPendingHedgingPositions(signal);
      await this.reconcileOnchainPositionConservation(signal);
      await this.runHealthFactorKeeper(signal);
    }
    if (this.hedgeActiveForCurrentConfig('live')) {
      await this.refreshL205Status(signal, false);
    }
    if (this.pendingAutoResume && !this.draining && !this.closed && !signal.aborted) {
      await this.tryAutoResume(signal);
    }
    if (this.store.listUnlocks().length > 0) {
      await this.refreshTrackedUnlocks(signal);
    }
    this.persistAliveHeartbeat();
    this.lastTickAt = this.now();
  }

  private async tryAutoResume(parentSignal: AbortSignal): Promise<void> {
    const initial = this.pendingAutoResume;
    if (!initial || initial.canceled || this.closed || this.draining || this.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
    if (this.now() < initial.nextAttemptAt) return;

    await this.enqueueLifecycle(async () => {
      const pending = this.pendingAutoResume;
      if (!pending || pending.canceled || this.closed || this.draining || this.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
      if (this.now() < pending.nextAttemptAt) return;
      if (this.status !== 'stopped') {
        this.pendingAutoResume = null;
        return;
      }

      const attemptEpoch = this.controlEpoch;
      const attemptWalletEpoch = this.walletEpoch;
      const intent = pending.intent;
      const stillValid = (): boolean => !this.closed
        && !this.draining
        && !this.loopStopCtrl.signal.aborted
        && !parentSignal.aborted
        && this.pendingAutoResume === pending
        && !pending.canceled
        && this.status === 'stopped'
        && this.controlEpoch === attemptEpoch
        && this.walletEpoch === attemptWalletEpoch;

      const failDeterministic = (reason: string): void => {
        if (!stillValid()) return;
        this.blockAutoResume(intent, reason, pending.attempts + 1);
      };

      const deferTransient = (reason: string): void => {
        if (!stillValid()) return;
        pending.attempts += 1;
        pending.lastError = reason;
        const nowMs = this.now();
        if (pending.attempts >= this.autoResumeMaxAttempts || nowMs - pending.createdAt >= this.autoResumeMaxWaitMs) {
          this.blockAutoResume(intent, `循环贷自动恢复重试超限（已重试 ${pending.attempts} 次）：${reason}`, pending.attempts);
          return;
        }
        const delay = this.autoResumeBackoffMs[Math.min(pending.attempts - 1, this.autoResumeBackoffMs.length - 1)]!;
        pending.nextAttemptAt = nowMs + delay;
        this.autoResumeView = {
          state: 'pending',
          targetStatus: intent.desiredStatus,
          targetMode: intent.mode,
          message: `等待重启自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}（第 ${pending.attempts} 次核验未就绪，稍后自动重试）`,
          at: nowMs,
          attempts: pending.attempts,
          lastError: reason,
        };
      };

      if (this.haltReason !== null) {
        failDeterministic(`存在未清除的循环贷熔断停机原因：${this.haltReason}`);
        return;
      }
      if (intent.configRevision !== this.configState.revision) {
        failDeterministic(`等待恢复期间循环贷参数版本已变更（原 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
        return;
      }

      const cfg = this.configState.config;
      const useHedge = this.hedgeActiveForCurrentConfig(intent.mode);
      const l205AccKey = intent.mode === 'live' && useHedge && this.binanceBinding
        ? hedgeAccountKey(this.binanceBinding)
        : null;
      const l205Extra = { readLocalL205: this.readLocalL205, peerBusySymbols: this.peerBusySymbols };
      let claimedToken: symbol | null = null;
      let activationCommitted = false;

      try {
        if (intent.mode === 'live') {
          const attemptCtrl = new AbortController();
          this.autoResumeAttemptCtrl = attemptCtrl;
          try {
            // P1-7：同步登记占号锁，消除并发 tryAutoResume/start TOCTOU
            if (useHedge && this.l205Coordinator && l205AccKey) {
              const claim = this.l205Coordinator.beginActivation('flash_loop', l205AccKey, l205Extra);
              if (!claim.ok) {
                failDeterministic(claim.reason);
                return;
              }
              claimedToken = claim.token;
            }

            // P3-3：解耦 bootSignal 与 preflightSignal（boot 恢复完成后再创建 preflightSignal，互不挤压超时预算）
            if (!this.bootRecovered) {
              const bootSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
              await this.recoverOnBoot(bootSignal);
              if (this.haltReason !== null) return;
              if (!stillValid()) return;
              if (!this.bootRecovered) {
                deferTransient(this.bootRecoveryError ?? '循环贷冷启动核对尚未完成');
                return;
              }
            }
            const preflightSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);

            if (!this.wallet || this.walletError) {
              failDeterministic(`循环贷热钱包不可用或已移除：${this.walletError ?? '未配置'}`);
              return;
            }
            const liveWallet = this.ensureWalletOnDisk(this.wallet);
            if (!liveWallet) {
              if (this.autoResumeView.state !== 'blocked') {
                this.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
              }
              return;
            }
            if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
              failDeterministic('循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
              return;
            }
            const liveMarketMismatch = this.checkLiveMarketConfigMismatch();
            if (liveMarketMismatch) {
              failDeterministic(liveMarketMismatch);
              return;
            }

            const boundVaultLower = flashLoopVaultAddress(liveWallet);
            const activeLivePos = this.store.listActivePositions('live');
            const foreign = this.findForeignLiveState(boundVaultLower);
            if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
              failDeterministic(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），已拒绝自动恢复实盘`);
              return;
            }
            const hasActiveLivePos = activeLivePos.length > 0;
            const attention = activeLivePos.filter(p => p.status === 'attention');
            if (attention.length > 0) {
              failDeterministic(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓，已拒绝自动恢复实盘`);
              return;
            }
            const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
            if (canonicalReverts >= cfg.maxConsecutiveReverts) {
              failDeterministic(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次），已拒绝自动恢复实盘`);
              return;
            }

            if (useHedge) {
              if (!intent.enableBinanceHedge || !intent.binanceAccountKey) {
                failDeterministic('当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
                return;
              }
              if (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== intent.binanceAccountKey) {
                failDeterministic('Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
                return;
              }
              try {
                await this.hedger.readRules(preflightSignal, true);
                await this.hedger.readBook(preflightSignal, STRC_MAX_STALE_MS);
              } catch (error) {
                if (!stillValid()) return;
                deferTransient(`Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
                return;
              }
              if (!stillValid()) return;
              await this.refreshL205Status(preflightSignal, true);
              if (!stillValid()) return;
              if (this.l205BlockedReason) {
                if (this.l205BlockedReason.startsWith('L205 隔离核验读取失败')) {
                  deferTransient(this.l205BlockedReason);
                } else {
                  failDeterministic(this.l205BlockedReason);
                }
                return;
              }
            }

            const prevOnchainStatus = this.onchainStatus;
            await this.refreshWalletOnchainState(preflightSignal, true);
            if (this.haltReason !== null) return;
            if (!stillValid()) return;
            const oc = this.onchainStatus;
            if (!oc || oc === prevOnchainStatus) {
              deferTransient(`无法核对循环贷金库链上状态：${this.onchainError ?? '节点不可用'}`);
              return;
            }
            if (!oc.codeVerified) {
              if (oc.codeMissing || oc.codeHashMismatch || !oc.error) {
                failDeterministic(
                  oc.codeHashMismatch
                    ? '循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致'
                    : '循环贷金库地址未检测到已部署合约代码',
                );
              } else {
                deferTransient(oc.error);
              }
              return;
            }
            if (oc.stateReadUnauthorized) {
              failDeterministic('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
              return;
            }
            if (oc.vaultState) {
              if (!oc.marketMatches) {
                failDeterministic(`循环贷金库链上 Morpho 市场参数与 ${this.activeMarketMeta('live').marketKey} 预期不一致`);
                return;
              }
              if (!oc.operatorMatches) {
                failDeterministic('链上金库 operator 与当前热钱包不一致');
                return;
              }
              if (!oc.ownerSeparationOk) {
                failDeterministic('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
                return;
              }
              const expOwner = flashLoopExpectedOwner(liveWallet);
              if (lower(oc.vaultState.owner) !== expOwner) {
                failDeterministic(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
                return;
              }
              if (lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
                failDeterministic('金库待接管地址 pendingOwner 未清零，已拒绝自动恢复实盘');
                return;
              }
              if (oc.vaultState.paused) {
                failDeterministic('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
                return;
              }
            }
            if (oc.error) {
              deferTransient(oc.error);
              return;
            }
            if (!oc.vaultState) {
              deferTransient('未能完整读取循环贷金库链上状态');
              return;
            }
            const anyRouter = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
            if (!anyRouter) {
              failDeterministic('金库链上尚未启用白名单路由器，请由冷钱包调用 setRouter');
              return;
            }
            if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
              failDeterministic('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
              return;
            }
            if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
              failDeterministic('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
              return;
            }
            if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
              failDeterministic('策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单');
              return;
            }
            if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
              failDeterministic('策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单');
              return;
            }

            const marketMeta = this.activeMarketMeta('live');
            const loanDec = marketMeta.loanDecimals;
            if (intent.desiredStatus === 'running' && !hasActiveLivePos) {
              const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
              if (eth < cfg.minEthGas) {
                failDeterministic(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
                return;
              }
              if (oc.positionState && oc.positionState.loanBalance < minFlashLoopEquityRaw(loanDec)) {
                const loanBal = scaleBigInt(oc.positionState.loanBalance, loanDec, 2);
                failDeterministic(`金库可用 ${marketMeta.loanSymbol} 余额（${loanBal.toFixed(2)}）低于单笔自有本金下限 ${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min}`);
                return;
              }
              const snap = this.getMonitorSnapshot();
              const ctx = this.deriveMarketContext(snap, undefined, 'live');
              const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
              if (marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
                deferTransient('Chainlink Capped CR 当前无效或超界，稍后重试恢复');
                return;
              }
            }

            // P2-2（L091/L207）：全部网络 await 结束、切态落盘前同步复核磁盘热钱包未被吊销
            if (!this.wallet || !this.ensureWalletOnDisk(this.wallet)) {
              if (this.autoResumeView.state !== 'blocked') {
                this.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
              }
              return;
            }
          } finally {
            attemptCtrl.abort();
            if (this.autoResumeAttemptCtrl === attemptCtrl) this.autoResumeAttemptCtrl = null;
          }
        }

        if (!stillValid()) return;
        if (claimedToken !== null && this.l205Coordinator && l205AccKey) {
          const committed = this.l205Coordinator.commitActivation('flash_loop', l205AccKey, claimedToken, l205Extra);
          if (!committed.ok) {
            failDeterministic(committed.reason);
            return;
          }
          this.l205ActivationToken = claimedToken;
          activationCommitted = true;
        }

        this.mode = intent.mode;
        this.status = intent.desiredStatus;
        this.sessionSeq++;
        this.sessionId = `fl-s-${this.now()}-${this.sessionSeq}`;
        this.controlEpoch++;
        this.haltReason = null;
        this.haltKind = null;
        this.lastError = null;
        this.cooldownUntil = null;
        this.simConsecutiveReverts = 0;
        this.pendingAutoResume = null;
        this.confirmedBinanceAccountKey = intent.mode === 'live' && useHedge && intent.enableBinanceHedge
          ? intent.binanceAccountKey
          : null;
        const msg = `服务更新/重启核验通过，已自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`;
        this.autoResumeView = {
          state: 'resumed',
          targetStatus: intent.desiredStatus,
          targetMode: intent.mode,
          message: msg,
          at: this.now(),
          attempts: pending.attempts + 1,
          lastError: null,
        };
        this.store.tx(() => {
          this.store.setMeta('last_drained_at', null);
          this.persistRuntimeIntent(intent.desiredStatus);
        });
        this.persistAliveHeartbeat(true);
        if (intent.desiredStatus === 'running') {
          this.startBlockWatcher();
        }
        this.onWakeFeed?.();
        this.onAlert?.('apyx-progress', `【Apyx 循环贷已自动恢复】${msg}`);
      } finally {
        if (claimedToken !== null && !activationCommitted && this.l205Coordinator) {
          this.l205Coordinator.releaseActivation('flash_loop', claimedToken);
        }
      }
    });
  }

  /** 单次巡检便捷别名（兼容离线预览脚本与外部驱动）。 */
  tick(signal?: AbortSignal): Promise<void> {
    return this.maintenanceTick(signal);
  }

  shutdown(): void {
    this.draining = true;
    this.controlEpoch++;
    this.stopBlockWatcher();
    this.stopMevShareStream();
    if (!this.loopStopCtrl.signal.aborted) {
      this.loopStopCtrl.abort(new DOMException('Apyx 循环贷执行循环正在停止', 'AbortError'));
    }
  }

  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      if (this.drained) return;
      this.drained = true;
      // P2-3：优雅停机前落盘 last_drained_at，供重启时计算停机时长 TTL
      if (!this.closed) {
        try {
          this.store.setMeta('last_drained_at', String(this.now()));
        } catch {
          // ignore
        }
      }
      this.shutdown();
      try {
        await Promise.race([
          Promise.allSettled([
            this.tickInFlight ?? Promise.resolve(),
            this.blockEvalInFlight ?? Promise.resolve(),
            this.lifecycleQueue,
            this.txExecQueue,
            this.reconcileQueue,
            ...this.pendingHalts,
            this.hedger.waitIdle(DRAIN_WAIT_MS),
          ]),
          this.sleep(DRAIN_WAIT_MS),
        ]);
      } finally {
        if (!this.ioStopCtrl.signal.aborted) {
          this.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已停机', 'AbortError'));
        }
        this.close();
      }
    })();
    return this.drainPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cachedFailoverRpc = null;
    this.shutdown();
    this.releaseL205Activation();
    this.l205Unregister?.();
    this.l205Unregister = null;
    if (!this.ioStopCtrl.signal.aborted) {
      this.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已关闭', 'AbortError'));
    }
    this.store.close();
  }
}

function parseOptionalRawUint(value: unknown, label: string, allowZero: boolean): bigint | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'string' && /^\d{1,78}$/.test(value.trim())) n = BigInt(value.trim());
  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) n = BigInt(value);
  if (n === null || n < 0n || n > MORPHO_LOOP_UINT256_MAX || (!allowZero && n === 0n)) {
    throw new ContractError(400, 'invalid_amount', `${label} 须为不超过 uint256 上限的${allowZero ? '非负' : '正'}整数`);
  }
  return n;
}

/** P2-8 (L208)：严格解析人类可读 apyUSD 十进制枚数（绝不再用 1e12 启发式猜测单位，原始 wei 请传 withdrawApyRaw 或 amountRaw；整数位限 <=30 位且结果 <= uint256.max）。 */
function parseOptionalApyHumanAmount(value: unknown): bigint | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || value >= 1e30) {
      throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零且不超过合法范围');
    }
    const raw = parseDecimalToRaw(value.toFixed(6), APYX_DECIMALS.apyUsd);
    if (raw <= 0n || raw > MORPHO_LOOP_UINT256_MAX) {
      throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零且不超过 uint256 上限');
    }
    return raw;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^\d{1,30}(?:\.\d{1,18})?$/.test(s)) {
      const raw = parseDecimalToRaw(s, APYX_DECIMALS.apyUsd);
      if (raw <= 0n || raw > MORPHO_LOOP_UINT256_MAX) {
        throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零且不超过 uint256 上限');
      }
      return raw;
    }
  }
  throw new ContractError(400, 'invalid_amount', 'withdrawApy 须为正十进制枚数（整数部分最多 30 位，原始 18 位最小单位请改传 withdrawApyRaw）');
}

export type { BuilderEndpointResult };
