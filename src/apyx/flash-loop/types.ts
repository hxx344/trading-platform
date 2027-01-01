// Apyx 闪电循环贷引擎共享常量、类型与纯辅助函数。
import { createHash, randomBytes } from 'node:crypto';
import { keccak256 } from '../../aster/eip712.ts';
import { VenueError } from '../../connector.ts';
import type { VenueConnector } from '../../connector.ts';
import { ContractError } from '../../contracts.ts';
import type { AccountBinding } from '../../contracts.ts';
import { add, isZero, mul } from '../../decimal.ts';
import { hexOf, lower, quantity, selector } from '../../mev/codec.ts';
import type { Hex } from '../../mev/codec.ts';
import { RpcError } from '../../mev/rpc.ts';
import type { FetchLike, RpcClient } from '../../mev/rpc.ts';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, MORPHO_CORE_MARKETS } from '../contracts.ts';
import { MORPHO_LOOP_UINT256_MAX } from '../flash-loop-codec.ts';
import type { CurveNgPoolState, LocalCurveApyPoolBundle } from '../flash-loop-math.ts';
import type { DirectQuoteProvider, DirectSubpathKind, FlashLoopRouteCandidate, FlashLoopTradeDirection } from '../flash-loop-router.ts';
import type { FlashLoopHedgeRole, FlashLoopPositionRecord, FlashLoopStats, FlashLoopTxRecord, FlashLoopUnlockRecord } from '../flash-loop-store.ts';
import { FLASH_LOOP_CONFIG_BOUNDS, FLASH_LOOP_CONTRACTS, FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { ApyxAutoResumeView, FlashLoopConfig, FlashLoopMarketKey, FlashLoopMode, FlashLoopRouterMode, FlashLoopRouterPreference, FlashLoopSizingCapReason, FlashLoopSizingPlan, FlashLoopStatus } from '../flash-loop-types.ts';
import type { FailoverFlashLoopRpc, FlashLoopOnchainStatus, SerializedFlashLoopGuardConfig } from '../flash-loop-wallet.ts';
import type { BlockHeadWatcherStatus, WebSocketConstructor } from '../flash-loop-watcher.ts';
import type { ApyxL205Coordinator } from '../l205-coordinator.ts';
import type { MevShareStreamStatus } from '../mev-share.ts';
import type { ApyxSnapshotView, CurvePoolMathParams } from '../model.ts';
import { parseDecimalToRaw } from '../wallet.ts';

export const ACTIVE_TICK_MS = 5_000;

// 金库允许实际新增债务因份额换算多出两个最小单位，档位、边际和合仓额度均须覆盖该差额。
export const LIVE_DEBT_ROUNDING_RESERVE_RAW = 2n;

export const ETH_SLOT_SECONDS = 12;

export const IDLE_TICK_MS = 15_000;

export const UNSETTLED_HEDGE_RECHECK_MS = 30_000;

export const WALLET_STATE_POLL_MS = 15_000;

export const L205_REFRESH_MS = 15_000;

export const UNLOCK_REFRESH_MS = 60_000;

export const STRC_HISTORY_WINDOW_MS = 6 * 60_000;

export const STRC_MAX_STALE_MS = 20_000;

export const RPC_SNAP_MAX_STALE_MS = 60_000;

export const RULES_TTL_MS = 60_000;

export const BINANCE_TAKER_FEE_RATE = 0.00045;

export const MAX_HEDGE_ATTEMPTS = 3;

export const MAX_UNWIND_ATTEMPTS = 5;

export const DRAIN_WAIT_MS = 4_000;

export const AUTO_RESUME_BACKOFF_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

export const AUTO_RESUME_MAX_ATTEMPTS = 30;

export const AUTO_RESUME_MAX_WAIT_MS = 10 * 60_000;

export const AUTO_RESUME_ATTEMPT_TIMEOUT_MS = 15_000;

export const AUTO_RESUME_MAX_DOWNTIME_MS = 30 * 60_000;

export const AUTO_RESUME_CRASH_WINDOW_MS = 30 * 60_000;

export const AUTO_RESUME_MAX_CRASHES_IN_WINDOW = 5;

export const DEFAULT_MAX_DISCOUNT_PCT = 25;

/** 截止块过后再多等的块数，之后该笔在途减险交易不再阻塞新的减险交易（与短重组孤立保护的 deadlineBlock + 2 口径一致）。 */
export const EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS = 2;

export const CAPPED_CR_MAX_STALE_MS = 7 * 86_400_000;

export const ORACLE_ASYNC_SKEW_MS = 5 * 60_000;

export const APY_VAULT_RATE_MAX_DRAWDOWN_BPS = 1;

export const MAX_SANE_VAULT_RATE = 100;

export const FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS = 500;

export const FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS = 1_000;

export const BUNDLE_NULL_MIN_INTERVAL_MS = 4_000;

export const KEEPER_ALERT_COOLDOWN_MS = 60_000;

/** L084 / P1-D10：独立的减险连续规范回滚上限（达上限后 Keeper 停止自动签名并升级冷钱包告警，单笔减险确认清零）。 */
export const MAX_KEEPER_CONSECUTIVE_REVERTS = 5;

/** L084 / P1-D10：紧急降杠杆本地全档失败的跨拍指数退避（15s → 30s → 60s）。 */
export const KEEPER_LOCAL_FAIL_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000];

export const COLLATERAL_RECONCILE_DUST_RAW = 10n ** 14n;

/** 两次开仓之间的冷却（一个区块），与折价深浅无关；cooldownSec 只用于 STRC 急跌后的暂停开仓。 */
export const OPEN_LOOP_COOLDOWN_SEC = 12;

/** 单笔自有本金下限（loanToken 最小单位，按市场小数位精确换算：USDC 6 位、apxUSD 18 位）。 */
export function minFlashLoopEquityRaw(loanDecimals: number): bigint {
  return BigInt(FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min) * 10n ** BigInt(loanDecimals);
}

/** 主网小额实盘试单单笔自有本金下限（loanToken 最小单位，5 USDC / 5 apxUSD）。 */
export function minFlashLoopLiveTestEquityRaw(loanDecimals: number): bigint {
  return BigInt(FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.min) * 10n ** BigInt(loanDecimals);
}

export const HEDGE_SLICE_THRESHOLD_USD = 10_000;

export const HEDGE_SLICE_TARGET_USD = 4_000;

export const HEDGE_MAX_SLICES = 5;

export const GTX_MAKER_WAIT_MS = 2_000;

export const GTX_CANCEL_TIMEOUT_MS = 3_000;

export const MIN_AVAILABLE_MARGIN_RATIO = 0.25;

export const MAX_MAINT_MARGIN_RATIO = 0.70;

export const MIN_LIQUIDATION_DISTANCE_PCT = 15;

export const MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES = 3;

export const TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS: readonly number[] = [400, 800];

export const ALIVE_HEARTBEAT_WRITE_MS = 30_000;

export const DEFAULT_ETH_PRICE_USD = 2_500;

export const PREVIEW_DUMMY_VAULT = '0x1111111111111111111111111111111111111111';

export const PREVIEW_DUMMY_OPERATOR = '0x2222222222222222222222222222222222222222';

export const ZERO_ADDR_LOWER = '0x' + '0'.repeat(40);

export const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

export const MORPHO_BLUE_LOWER = lower(APYX_CONTRACTS.morphoBlue);

export const APX_USD_LOWER = lower(APYX_CONTRACTS.apxUsd);

export const MORPHO_APY_APX_MARKET_ID_LOWER = lower(MORPHO_CORE_MARKETS[1].marketId);

export const MORPHO_BORROW_TOPIC = hexOf(
  keccak256(utf8('Borrow(bytes32,address,address,address,uint256,uint256)')),
).toLowerCase();

export const MORPHO_REPAY_TOPIC = hexOf(
  keccak256(utf8('Repay(bytes32,address,address,uint256,uint256)')),
).toLowerCase();

export const MORPHO_WITHDRAW_COL_TOPIC = hexOf(
  keccak256(utf8('WithdrawCollateral(bytes32,address,address,address,uint256)')),
).toLowerCase();

export const UNLOCK_OWNER_OF_SEL = selector('ownerOf(uint256)');

export const UNLOCK_GET_RECEIPT_SEL = selector('getReceipt(uint256)');

export const UNLOCK_PREVIEW_CLAIM_SEL = selector('previewClaim(uint256)');

export const UNLOCK_IS_CLAIMABLE_SEL = selector('isClaimable(uint256)');

export const UNLOCK_RECEIPT_LOWER = lower(FLASH_LOOP_CONTRACTS.unlockReceipt);

export const MORPHO_MARKET_ID_LOWER = lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);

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

export interface FlashLoopLiveTestGuardCheck {
  ok: boolean;
  worstPrice1e8: string | null;
  expectedPrice1e8: string | null;
  limitPrice1e8: string | null;
  limitKind: 'maxBuyPrice' | 'minSellPrice' | 'emergencyMinSellPrice' | 'none';
  code: string | null;
  message: string | null;
}

export interface FlashLoopLiveTestOpenHedgeCheck {
  enabled: boolean;
  configured: boolean;
  accountId: string | null;
  ok: boolean;
  expectedQty: string | null;
  expectedNotionalUsd: number | null;
  minQty: string | null;
  minNotionalUsd: number | null;
  minRequiredEquityUsdc: number | null;
  marginOk: boolean | null;
  marginReason: string | null;
  l205Ok: boolean;
  l205Reason: string | null;
  reason: string | null;
}

export interface FlashLoopLiveTestCloseLtvCheck {
  ok: boolean;
  isPartialClose: boolean;
  beforeLtvBps: number | null;
  afterLtvBps: number | null;
  vaultMaxLtvBps: number | null;
  strictlyReduced: boolean | null;
  code: string | null;
  message: string | null;
}

export interface FlashLoopLiveTestCloseTopUpCheck {
  ok: boolean;
  estimatedRepayAssetsRaw: string | null;
  expectedSwapOutRaw: string | null;
  minSwapOutRaw: string | null;
  topUpNeededAtExpectedRaw: string | null;
  topUpNeededAtMinRaw: string | null;
  topUpBudgetRaw: string | null;
  code: string | null;
  message: string | null;
}

export interface FlashLoopLiveTestCloseUnwindCheck {
  applicable: boolean;
  forceCloseShortOnly: boolean;
  binanceConfigured: boolean;
  accountId: string | null;
  accountIssue: string | null;
  currentNetShort: string;
  estimatedUnwindQty: string;
  remainingShortAfterClose: string;
  partialRemainderBelowMinQty: boolean;
  warning: string | null;
}

export interface FlashLoopLiveTestPreview {
  ok: boolean;
  direction: FlashLoopTradeDirection;
  marketKey: FlashLoopMarketKey;
  loanSymbol: 'USDC' | 'apxUSD';
  loanDecimals: number;
  routerPreference: FlashLoopRouterPreference;
  vaultAddress: string | null;
  vaultLoanBalanceRaw: string | null;
  remainingEquityBudgetRaw: string | null;
  maxEquityPerTxRaw: string | null;
  vaultCollateralRaw: string | null;
  vaultDebtRaw: string | null;
  vaultBorrowSharesRaw: string | null;
  allowOperatorDeLoop: boolean | null;
  vaultPaused: boolean | null;
  equityUsdc?: number;
  effectiveEquityRaw?: string | null;
  sizing?: FlashLoopSizingPlanView | null;
  hedgeCheck?: FlashLoopLiveTestOpenHedgeCheck | null;
  closeAll?: boolean;
  positionId?: string | null;
  closeRatioPct?: number | null;
  closeSnapshot?: string | null;
  forceCloseShortOnly?: boolean;
  targetPositionIds?: string[];
  resolvedWithdrawApyRaw?: string | null;
  resolvedRepayShares?: string | null;
  ltvCheck?: FlashLoopLiveTestCloseLtvCheck | null;
  topUpCheck?: FlashLoopLiveTestCloseTopUpCheck | null;
  unwindCheck?: FlashLoopLiveTestCloseUnwindCheck | null;
  quote: FlashLoopQuoteSnapshot | null;
  guardCheck: FlashLoopLiveTestGuardCheck | null;
  blockers: string[];
  warnings: string[];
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
  frozenStrc?: import('../strc-review.ts').FrozenStrcView[];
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

export interface FlashLoopStrcRules {
  symbol: string;
  tickSize: string;
  qtyStep: string;
  minQty: string;
  maxQty: string;
  maxMarketQty: string;
  minNotional: string;
  fetchedAt: number;
}

export interface FlashLoopHedgeOutcome {
  ok: boolean;
  filledQty: string;
  avgPrice: string | null;
  remainingQty: string;
  attentionReason: string | null;
  /** P2：单次只读瞬时失败（未发单）可延迟至下一拍巡检重试，不立即升格人工/熔断。 */
  retryable?: boolean;
}

export interface OpenTxContext {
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

export interface DeLoopTxContext {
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

export interface OperatorRepayTxContext {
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

export interface EmergencyPauseTxContext {
  kind: 'emergency_pause';
  bundleEndBlock?: number;
  maxFeePerGasWei?: string;
  maxPriorityFeePerGasWei?: string;
  rbfForTxId?: string;
  rbfAttempt?: number;
}

export interface ReorgPositionSnapshot {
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
export function isSecurityAttentionReason(reason: string | null): boolean {
  if (!reason) return true;
  return /重组|强平|链上抵押异常减少|实际出售抵押品|账户.*不一致|缺少原.*账户|账户校验失败|UID|归属|篡改|吊销|L207|codeHash|落库失败|operator|owner/i.test(reason);
}

export interface RpcReceiptLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  removed?: unknown;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter(k => rec[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

export function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${stableJson(payload)}`).digest('hex');
}

export function rejectionCodeOf(error: ContractError): TradeRequestRejectionCode {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

export function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 96) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的会话编号 expectedSessionId');
  }
  return raw.trim();
}

export function weightedAvg(prevQty: string, prevAvg: string | null, addQty: string, addAvg: string): string {
  if (isZero(addQty)) return prevAvg ?? addAvg;
  if (isZero(prevQty) || !prevAvg) return addAvg;
  const total = add(prevQty, addQty);
  const sum = add(mul(prevQty, prevAvg), mul(addQty, addAvg));
  const val = Number(sum) / Number(total);
  return Number.isFinite(val) ? val.toFixed(4) : addAvg;
}

export function makeClientOrderId(role: FlashLoopHedgeRole, attempt: number): string {
  const tag = role === 'hedge' ? 'h' : 'u';
  return `fl-${tag}${attempt}-${randomBytes(5).toString('hex')}`;
}

export function clampPriorityFeeForCap(tipWei: bigint, baseFeeWei: bigint, maxGasWeiCap: bigint): bigint {
  if (maxGasWeiCap <= 0n) return tipWei;
  const safeBase = (baseFeeWei * 9n + 7n) / 8n;
  const maxRoom = maxGasWeiCap > safeBase
    ? maxGasWeiCap - safeBase
    : (maxGasWeiCap > baseFeeWei ? maxGasWeiCap - baseFeeWei : 0n);
  return tipWei > maxRoom ? maxRoom : tipWei;
}

// 仅绑定会改变开仓额度或回执对账基准的值。区块、预言机和计息时点在报价后动态复核。
export function openingBasis(status: FlashLoopOnchainStatus | null) {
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

export function serializeOnchainStatus(status: FlashLoopOnchainStatus | null): SerializedFlashLoopOnchainStatus | null {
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

export function serializeCandidate(cand: FlashLoopRouteCandidate): FlashLoopRouteCandidateView {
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

export function serializeSizing(plan: FlashLoopSizingPlan | null): FlashLoopSizingPlanView | null {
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

export function serializeWatcherStatus(status: BlockHeadWatcherStatus): SerializedBlockHeadWatcherStatus {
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

export function idleWatcherStatus(wsConfigured: boolean): BlockHeadWatcherStatus {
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

export function toCurveNgPoolState(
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

export function buildLocalCurvePoolBundle(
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

export function isDeterministicContractRevert(err: unknown): boolean {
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

export function parseHexBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try { return quantity(value); } catch { return null; }
}

/**
 * 区分 Binance 发单前只读接口（account / instrument / quote / balance）的瞬时网络/限流故障与确定性风控/权限冲突：
 * - 仅瞬时只读故障允许在有界次数内重试并留待下拍恢复；
 * - 账户不匹配、L205 冲突、外部多/空仓、挂单冲突、保证金不足、权限拒绝等确定性问题一律立即 fail-closed 升级。
 */
export function isTransientBinanceReadError(error: unknown): boolean {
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
export function wrapRpcWithAbortSignal(rpc: RpcClient | FailoverFlashLoopRpc, signal: AbortSignal): RpcClient {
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

export function parseOptionalRawUint(value: unknown, label: string, allowZero: boolean): bigint | undefined {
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
export function parseOptionalApyHumanAmount(value: unknown): bigint | undefined {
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

export function isWebSocketConstructor(value: unknown): value is WebSocketConstructor {
  return typeof value === 'function';
}
