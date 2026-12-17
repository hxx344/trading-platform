// Apyx 以太坊主网 CoW Swap 动态限价单 + Binance STRCUSDT 自动对冲核心引擎（docs/apyx.md 第 6 节，R3）。
// 核心设计：
// - 冷启动一律 stopped，先执行 boot 恢复（核对未结 approve / CoW 孤儿单 / Binance 未知对冲单），再由人工确认启动；
// - 实盘以保守实时锚 min(cappedCr, liveEstimatedCr) 挂出三档 >=8% 折价 Fill-or-Kill 短有效期 CoW 买单；
// - 实盘撤单保留档位，按主网最终规范区块核清作废、到期零成交或实际收付后释放额度；
// - 暂停/停机/熔断期间持续跟踪未到期 CoW 挂单，杜绝晚成交漏对冲；
// - 全部编号写操作串行队列执行、并发去重并持久保存 accepted / rejected 回执（L204）。
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { ContractError, type AccountBinding, type PageCursor } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { add, cmp, isZero, sub, units } from '../decimal.ts';
import { lower, quantity, type Hex } from '../mev/codec.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DEFAULT_FEE_UNITS, MAX_RPC_HEAD_JUMP_BLOCKS, isVaultRecoveryAction, vaultHeadIsCurrent } from './contracts.ts';
import { apyxCowApproval, createCowClient, CowApiError, verifyApyxCowExecution, verifyApyxCowOrder, type CowClient, type CowRemoteOrder } from './cow-client.ts';
import {
  COW_DEFAULT_APP_DATA, COW_DEFAULT_APP_DATA_HASH, COW_INVALIDATED_FILLED_AMOUNT,
  COW_MAX_BATCH_CANCEL, COW_MIN_TTL_SEC, encodeCowFilledAmountCall,
  isKnownCowAppDataHash, signCowCancellations, signCowOrder, signVaultCowOrder, unpackCowOrderUid,
} from './cow-eip712.ts';
import { ApyxExecStore, COW_EXPIRE_CHAIN_GRACE_SEC, cowProofKey, cowRealizedPnlUsd, MANUAL_SHORT_CLOSE_REASON, verifyStoredCowUid, type CowBlockProof } from './exec-store.ts';
import { restoreCowProof, type CowProofProgress } from './cow-finality.ts';
import {
  APYX_CRASH_RESUME_MAX_COUNT,
  APYX_CRASH_RESUME_WINDOW_MS,
  APYX_RUNTIME_INTENT_MAX_DOWNTIME_MS,
  APYX_SHORT_TTL_SEC,
  APYX_SUPPLY_BASELINE_TTL_MS,
  APYX_VAULT_URGENT_REPRICE_BPS,
  computeBuyOrderAmounts,
  computeApyFullNavUsd,
  anchorStrcRef,
  computeConservativeAnchor,
  computeEffectiveHedgeRatio,
  computeExitSellPricing,
  computeNetCarryDailyBps,
  computeSellOrderAmounts,
  computeStrcHedgeQtyForAsset,
  evaluateProtocolFundamentals,
  hedgeAccountKey,
  idleAutoResumeView,
  isPositionApxCleared,
  isTrackingCowStatus,
  isTrackingKyberStatus,
  parseApyxExecRuntimeIntent,
  sanitizeExecError,
  validateApyxExecConfig,
  vaultBuyOrderSatisfiesGuard,
  vaultSellOrderSatisfiesGuard,
  type ApyxApproveTxRecord,
  type ApyxAutoResumeView,
  type ApyxBaseAsset,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecRuntimeIntent,
  type ApyxExecStatus,
  type ApyxExecWalletFingerprint,
  type ApyxHedgeRecord,
  type ApyxKyberDustRecord,
  type ApyxKyberOrderRecord,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ApyxWalletMode,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import { ApyxStrcHedger, UNSETTLED_HEDGE_RECHECK_MS, type ApyxStrcRulesView } from './hedger.ts';
import { createKyberClient, type KyberClient } from './kyber-client.ts';
import {
  ApyxKyberChannel,
  computeKyberCommittedUsdc,
  deserializeKyberOrder,
  hasPendingVaultKyberCancelFor,
  isLiveKyberOrderInVault,
  kyberHedgeBindingMatches,
  KYBER_MAX_CANCEL_BATCH,
  splitTierAmounts,
  type KyberEngineHost,
} from './kyber-engine.ts';
import { readKyberNonceAtBlock, verifiedKyberCancelKey } from './kyber-finality.ts';
import type { ApyxL205Coordinator } from './l205-coordinator.ts';
import type { ApyxSnapshotView } from './model.ts';
import {
  broadcastSignedTransaction,
  buildVaultOwnerCalldata,
  checkApproveReceipt,
  checkLegacyNonceBeforeSigning,
  checkRotationNonce,
  type ApyxReceiptSearches,
  cleanApyxWalletTemps,
  createEthMainnetRpc,
  createFailoverEthMainnetRpc,
  formatRawUnits,
  hasApyxWalletFile,
  inspectOnchainVaultSignature,
  matchesFinalizedCowTrade,
  readFinalizedCowTrade,
  parseApyxBlockHeader,
  parseApyxWalletRpcConfig,
  parseApyxWalletSetup,
  walletWithRotatedOperator,
  parseDecimalToRaw,
  planApproveTransaction,
  planVaultOperatorTx,
  APYX_REMOVE_INVALID_WALLET_CONFIRM,
  readApyxWallet,
  readLegacyDeployIdentity,
  readOnchainCowFilledAmount,
  readOnchainCowProvisionalFill,
  readOnchainVaultWalletState,
  readOnchainWalletState,
  removeApyxWallet,
  resetFailoverHeadState,
  resolveWalletRpcUrl,
  resolveWalletRpcUrls,
  signApproveTransaction,
  signVaultOperatorTx,
  toQuantity,
  tokenContractFor,
  verifyCowOrphanApproval,
  walletExpectedCodeHash,
  walletExpectedOwner,
  walletModeOf,
  walletOperatorAddress,
  walletOperatorPrivateKey,
  walletRpcHost,
  walletTradingAddress,
  walletVaultAddress,
  walletVaultDomain,
  writeApyxWallet,
  type ApyxApproveToken,
  type ApyxOnchainVaultState,
  type ApyxOnchainWalletState,
  type ApyxVaultWalletFile,
  type ApyxWalletFile,
  type CowFinalizedFill,
  type VaultOperatorTxAction,
  type VaultOwnerCalldataReply,
} from './wallet.ts';
import { VAULT_MAX_INVALIDATE_BATCH } from './vault-codec.ts';

const EMPTY_OWNER = '0x' + '0'.repeat(40);

function verifiedKyberNonceKey(vault: string): string {
  return `kyber_verified_protocol_nonce:${lower(vault)}`;
}

function vaultIdentityError(v: ApyxOnchainVaultState, owner: string | null): ContractError | null {
  if (v.codeHashMismatch) {
    return new ContractError(409, 'vault_code_mismatch', v.error ?? '金库地址合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
  }
  if (v.codeMissing) {
    return new ContractError(409, 'vault_code_missing', v.error ?? '金库地址未检测到已部署合约代码（eth_getCode 为空）');
  }
  if (v.stateReadUnauthorized) {
    return new ContractError(409, 'operator_mismatch', v.error ?? '金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换 Operator 权限）');
  }
  if (v.owner === null || v.pendingOwner === null || v.operator === null) {
    return new ContractError(502, 'rpc_incomplete', v.error ?? 'RPC 未返回完整的金库角色');
  }
  if (!v.codeVerified) {
    return new ContractError(409, 'vault_code_mismatch', v.error ?? '金库字节码指纹未通过核验');
  }
  if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) {
    return new ContractError(409, 'vault_domain_mismatch', v.error ?? '金库链上协议地址、USDC/apxUSD 币对或自定义 EIP-712 域分隔符与预期不一致');
  }
  if (!owner || v.owner !== owner) {
    return new ContractError(409, 'owner_mismatch', '链上 Vault Owner 与预期冷钱包 expectedOwner 不一致');
  }
  if (!v.operatorMatches) {
    return new ContractError(409, 'operator_mismatch', '链上金库 Operator 与当前热钱包不一致');
  }
  if (!v.ownerSeparationOk) {
    return new ContractError(409, 'wallet_confusion', '金库冷热角色冲突');
  }
  if (v.pendingOwner !== EMPTY_OWNER) {
    return new ContractError(409, 'pending_owner', '金库待接管地址须经链上确认已清零');
  }
  return null;
}

function vaultSigningError(
  vault: ApyxOnchainVaultState,
  owner: string | null,
  wallet: ApyxOnchainWalletState,
  now: number,
  minHeight = 0,
): ContractError | null {
  const issue = vaultIdentityError(vault, owner);
  if (issue) return issue;
  if (!vaultHeadIsCurrent(wallet.blockNumber, wallet.blockTimestamp, now, minHeight)) {
    return new ContractError(409, 'rpc_stale', '签名前的主网区块已失效或滞后，请重新核对');
  }
  if (vault.paused !== false) {
    return new ContractError(409, 'vault_paused', '金库当前处于链上暂停状态，无法签发订单');
  }
  if (vault.orderEpoch === null || BigInt(vault.orderEpoch) <= 0n) {
    return new ContractError(409, 'vault_not_ready', '金库 orderEpoch 无效，无法签发订单');
  }
  return null;
}

const ACTIVE_TICK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
const CANCEL_SETTLE_GRACE_MS = 30_000;
const COW_MAX_REFRESH_LEAD_SEC = 120;
export const MAX_FINALIZING_TAILS_PER_TIER = 12;
export const MAX_FINALIZING_TAIL_AGE_SEC = 1_800;
export const FINALIZING_TAIL_POLL_INTERVAL_MS = 30_000;
export const COW_ROLLOVER_CANCEL_REASON = '临期接力已挂新单，自动撤销旧单';
type CowOrderEvidence = CowFinalizedFill & { walletEpoch: number };
const MAX_CONSECUTIVE_COW_ERRORS = 3;
const MAX_EXPIRED_COW_LOOKUP_RETRIES = 3;
const COW_API_FREEZE_MS = 60_000;
const COW_UID_CANCEL_RETRY_MS = 10_000;
const COW_GET_ORDER_CONCURRENCY = 4;
const COW_QUOTE_TIMEOUT_MS = 2_500;
const RUNTIME_INTENT_HEARTBEAT_MS = 60_000;
const VAULT_SHORT_TTL_WINDOW_MS = 10 * 60_000;
const VAULT_BUMP_EPOCH_BATCH_THRESHOLD = 8;
const MARGIN_PREFLIGHT_CACHE_MS = 15_000;
const PROVISIONAL_MIN_CONFIRMATIONS = 2;
const DRAIN_WAIT_MS = 4_000;
const DRAIN_CANCEL_TIMEOUT_MS = 3_000;
const URGENT_STRC_BOOK_TIMEOUT_MS = 2_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const WALLET_POLL_FAST_MS = 15_000;
const WALLET_POLL_RUNNING_MS = 20_000;
const WALLET_POLL_VIEWER_MS = 30_000;
const WALLET_POLL_IDLE_MS = 300_000;
const VIEWER_ACTIVE_TTL_MS = 120_000;
const VAULT_REJECT_REFRESH_COOLDOWN_MS = 5_000;
const MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS = 10_000;
const MAX_VALID_TO_EXTRAPOLATE_SEC = 120;
const L205_REFRESH_MS = 15_000;
const VAULT_CANCEL_FAIL_ALERT_MS = 60_000;
const COW_BOOT_PAGE_SIZE = 50;
const MAX_COW_BOOT_PAGES = 20;
const COW_ORPHAN_CHECK_BATCH = 64;
const AUTO_RESUME_BACKOFF_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];
const AUTO_RESUME_MAX_ATTEMPTS = 30;
const AUTO_RESUME_MAX_WAIT_MS = 10 * 60_000;
const AUTO_RESUME_ATTEMPT_TIMEOUT_MS = 15_000;
const VAULT_DRAIN_MIN_ETH_WEI = 10n ** 14n;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);
const APY_COW_TIER_INDEX_OFFSET = 100;

function automaticExitTargetRatio(config: ApyxExecConfig, pos: ApyxPositionRecord, snap: ApyxSnapshotView, nowMs: number): number {
  const netCarry = computeNetCarryDailyBps({ strcFundingAnnualized: snap.strc.fundingAnnualized, hedgeRatio: pos.hedgeRatio });
  const heldDays = Math.max(0, (nowMs - pos.openedAt) / 86_400_000);
  const discount = netCarry !== null && netCarry > 0 ? Math.min(0.015, netCarry / 10_000 * heldDays) : 0;
  return Math.max(0.95, config.exitTargetRatio - discount);
}

function curveSpotPriceForAsset(snap: ApyxSnapshotView, baseAsset: ApyxBaseAsset, direction: 'sell' | 'buy'): number | null {
  if (baseAsset === 'apyUSD') {
    const leg1 = direction === 'sell' ? snap.curves.apyApx.spotSellPrice : snap.curves.apyApx.spotBuyPrice;
    const leg2 = direction === 'sell' ? snap.curves.apxUsdc.spotSellPrice : snap.curves.apxUsdc.spotBuyPrice;
    if (leg1 === null || leg2 === null || leg1 <= 0 || leg2 <= 0) return null;
    const p = leg1 * leg2;
    return Number.isFinite(p) && p > 0 ? p : null;
  }
  const p = direction === 'sell' ? snap.curves.apxUsdc.spotSellPrice : snap.curves.apxUsdc.spotBuyPrice;
  return p !== null && Number.isFinite(p) && p > 0 ? p : null;
}
const HASH_HEX_RE = /^0x[0-9a-f]{64}$/i;
const MAX_SANE_APY_VAULT_RATE = 100;

function validSaneVaultRate(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_SANE_APY_VAULT_RATE
    ? value
    : null;
}

export interface ApyxExecLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface ApyxExecEngineDeps {
  dataDir: string;
  getMonitorSnapshot: () => ApyxSnapshotView;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  /** P1-7 + S5：进程级 L205 同步占号锁 + Apyx 共享 STRCUSDT 子账本协调器（可选；不传则退回单引擎隔离模式）。 */
  l205Coordinator?: ApyxL205Coordinator;
  cowClient?: CowClient;
  kyberClient?: KyberClient;
  createRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWakeFeed?: () => void;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  log?: (line: string) => void;
  cancelGraceMs?: number;
  urgentStrcTimeoutMs?: number;
  autoResumeMaxAttempts?: number;
  autoResumeMaxWaitMs?: number;
  autoResumeBackoffMs?: readonly number[];
  runtimeIntentMaxDowntimeMs?: number;
  crashResumeMaxCount?: number;
  crashResumeWindowMs?: number;
  cowApiFreezeMs?: number;
  provisionalConfirmations?: number;
}

export interface ApyxTierPreview {
  tierIndex: number;
  baseAsset?: ApyxBaseAsset;
  discountPct: number;
  amountUsdc: number;
  cowAmountUsdc?: number;
  kyberAmountUsdc?: number;
  enabled: boolean;
  limitPriceUsd: number | null;
  estApxQty: number | null;
  estStrcQty: string | null;
  estStrcNotionalUsd: number | null;
  hedgeable: boolean;
  hedgeBlockReason: string | null;
  vaultAllowed: boolean;
  vaultBlockReason: string | null;
  activeOrderUid: string | null;
  activeOrderStatus: string | null;
  rolloverOrderUid: string | null;
  rolloverOrderStatus: string | null;
  kyberActiveOrderHash?: string | null;
  kyberActiveOrderStatus?: string | null;
}

export interface ApyxExecStateView {
  available: boolean;
  mode: ApyxExecMode;
  status: ApyxExecStatus;
  sessionId: string | null;
  bootRecovered: boolean;
  bootRecoveryError: string | null;
  haltReason: string | null;
  /** STRC 急跌冷却已取消，恒为 null；保留字段供旧页面与只读接口读取。 */
  cooldownUntil: number | null;
  /** 恒为 null，见 cooldownUntil。 */
  cooldownReason: string | null;
  blockReason: string | null;
  config: ApyxExecConfig;
  configRevision: number;
  configUpdatedAt: number;
  anchor: ConservativeAnchorResult & {
    strcRefPrice: number | null;
    strcSource: string;
    strcDrop1mPct: number | null;
    strcDrop5mPct: number | null;
    curveApxSpotSell: number | null;
  };
  tierPreviews: ApyxTierPreview[];
  apyTierPreviews?: ApyxTierPreview[];
  kyber?: {
    enabled: boolean;
    sharePct: number;
    vaultReady: boolean;
    protocolNonce: string | null;
    provisionalHedgeEnabled: boolean;
    maxUnhedgedDustUsd: number;
    apiFreeze: { frozen: boolean; until: number | null; consecutiveErrors: number; lastError: string | null };
    activeOrders: ApyxKyberOrderRecord[];
    recentOrders: ApyxKyberOrderRecord[];
    dust: ApyxKyberDustRecord[];
    activeBuyNotionalUsdc: number;
    dustUsdc: number;
  };
  wallet: {
    configured: boolean;
    filePresent?: boolean;
    invalidFilePresent?: boolean;
    mode: ApyxWalletMode | null;
    address: string | null;
    tradingAddress: string | null;
    operatorAddress: string | null;
    vaultAddress: string | null;
    expectedCodeHash: string | null;
    domainName: string | null;
    domainVersion: string | null;
    expectedOwner: string | null;
    approveSupported: boolean;
    rpcHost: string;
    customRpc: boolean;
    error: string | null;
    onchain: ApyxOnchainWalletState | null;
    vault: ApyxOnchainVaultState | null;
    onchainError: string | null;
    pendingApproves: ApyxApproveTxRecord[];
    recentApproves: ApyxApproveTxRecord[];
    pendingVaultTxs: ApyxVaultTxRecord[];
    recentVaultTxs: ApyxVaultTxRecord[];
  };
  binance: {
    configured: boolean;
    accountId: string | null;
    accountMode: string | null;
    symbol: string;
    rules: ApyxStrcRulesView | null;
    book: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null;
    l205BlockedReason: string | null;
  };
  summary: {
    activeOrderCount: number;
    activeBuyNotionalUsdc: number;
    grossBuyNotionalUsdc: number;
    rolloverOrderCount: number;
    openPositionCount: number;
    attentionPositionCount: number;
    heldApxUsd: number;
    heldCostUsdc: number;
    netShortStrcQty: string;
    todayRealizedPnlUsd: number;
    remainingBudgetUsdc: number;
  };
  liveReady: boolean;
  liveBlockers: string[];
  activeOrders: ApyxCowOrderRecord[];
  recentOrders: ApyxCowOrderRecord[];
  activePositions: ApyxPositionRecord[];
  recentHedges: ApyxHedgeRecord[];
  autoResume?: ApyxAutoResumeView;
  updatedAt: number;
}

function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${JSON.stringify(payload ?? null)}`).digest('hex');
}

function utcDayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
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

function rejectionCodeOf(error: ContractError): 'invalid_request' | 'precondition_failed' | 'not_permitted' {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !/^apx-s-[0-9-]+$/.test(raw) || raw.length > 64) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的 expectedSessionId');
  }
  return raw;
}

interface InFlightCommandEntry {
  subject: string;
  operation: string;
  payloadHash: string;
  promise: Promise<unknown>;
}

function hasReportedCowFill(remote: CowRemoteOrder): boolean {
  return remote.status === 'fulfilled' || [remote.executedSellAmount, remote.executedBuyAmount,
    remote.executedSellAmountBeforeFees, remote.executedFeeAmount].some(amount => BigInt(amount) !== 0n);
}

export interface BuyLadderScope {
  mode: ApyxExecMode;
  walletMode: ApyxWalletMode | null;
  tradingAddress: string | null;
}

interface CowFillResult {
  isLiveFill: boolean;
  buyUsdcRaw: bigint;
  blockNumber: number | null;
}

const NO_COW_FILL: CowFillResult = { isLiveFill: false, buyUsdcRaw: 0n, blockNumber: null };

interface UnverifiedLiveBuyFill {
  tierIndex: number | null;
  usdcRaw: bigint;
  blockNumber: number | null;
  observedAtPollSeq: number;
}

interface PostFillWalletGuard {
  filledBuyTiers: ReadonlySet<number>;
  erroredBuyTiers: ReadonlySet<number>;
  conservativeUsdcBalRaw: bigint | null;
  conservativeUsdcAllowRaw: bigint | null;
  blockNewPlacements: boolean;
  budgetOnlyWallet?: ApyxOnchainWalletState;
}

const EMPTY_POST_FILL_GUARD: PostFillWalletGuard = {
  filledBuyTiers: new Set(),
  erroredBuyTiers: new Set(),
  conservativeUsdcBalRaw: null,
  conservativeUsdcAllowRaw: null,
  blockNewPlacements: false,
};

function isOrderInBuyScope(order: ApyxCowOrderRecord, scope: BuyLadderScope): boolean {
  if (order.side !== 'buy_apx' || order.mode !== scope.mode) return false;
  if (scope.mode === 'live') {
    if (!scope.walletMode || !scope.tradingAddress) return false;
    return order.walletMode === scope.walletMode && lower(order.owner) === scope.tradingAddress;
  }
  return true;
}

function orderNotionalUsdc(order: ApyxCowOrderRecord): number {
  return scaleBigInt(BigInt(order.sellAmountRaw), APYX_DECIMALS.usdc, APYX_DECIMALS.usdc);
}

/** 处于临期接力窗内、且尚未发起撤单的正常 open 买单。 */
export function isActiveProvisionalFill(order: ApyxCowOrderRecord): boolean {
  return order.provisionalState === 'provisional_hedging' || order.provisionalState === 'provisional_hedged';
}

/** 统一撤单口径：活跃 2 确认预对冲态不可撤；仅未过期活单可撤，已过期则不再白烧 EOA 配额或 Vault Gas。 */
function canCancelProvisionalState(order: ApyxCowOrderRecord, nowSec: number): boolean {
  if (isActiveProvisionalFill(order)) return false;
  if (order.provisionalState === 'reorg_reverted') return nowSec < order.validTo;
  return order.provisionalState === null && nowSec < order.validTo;
}

function isNearExpiryOpenTail(
  order: ApyxCowOrderRecord,
  cfg: ApyxExecConfig,
  nowSec: number,
): boolean {
  return order.side === 'buy_apx'
    && order.provisionalState === null
    && order.status === 'open'
    && order.cancelRequestedAt === null
    && order.validTo - nowSec <= cfg.refreshLeadSec;
}

/** 已过 validTo、且经持久化 rolloverState 确认为常规接力到期/撤单、仅待主网 finalized 规范链归档的旧买单。 */
export function isFinalizingRolloverTail(order: ApyxCowOrderRecord, nowSec: number): boolean {
  // 硬红线 #1 / #2(b)：已进入 2 确认预对冲态的买单绝不可视为常规待归档尾巴（防降频 30s 轮询与提前释放槽位）
  if (order.provisionalState !== null) return false;
  if (order.side !== 'buy_apx' || nowSec < order.validTo) return false;
  if (order.status === 'unknown' && order.cancelRequestedAt === null && order.rolloverState === 'natural_expired') {
    return true;
  }
  if (
    order.mode === 'live'
    && order.walletMode === 'eoa'
    && order.status === 'canceling'
    && order.rolloverState === 'eoa_rollover_canceled'
  ) {
    return true;
  }
  return false;
}

/** EOA 接力新单确认 open 后对尚未过期旧单发起的免费链下撤单尾巴（须同档存在 validTo 更大的 open/prepared 新单）。 */
export function isPreExpiryEoaRolloverTail(
  order: ApyxCowOrderRecord,
  liveTierOrders: readonly ApyxCowOrderRecord[],
): boolean {
  return order.side === 'buy_apx'
    && order.mode === 'live'
    && order.walletMode === 'eoa'
    && order.status === 'canceling'
    && order.rolloverState === 'eoa_rollover_canceled'
    && liveTierOrders.some(other =>
      other.orderUid !== order.orderUid
      && other.validTo > order.validTo
      && (other.status === 'open' || other.status === 'prepared'),
    );
}

export interface BuyLadderTierBucket {
  all: ApyxCowOrderRecord[];
  live: ApyxCowOrderRecord[];
  finalizing: ApyxCowOrderRecord[];
}

export interface BuyLadderBudget {
  effectiveUsdc: number;
  grossUsdc: number;
  /** P0-2：仅统计未过期（nowSec < validTo）且尚未入仓（非已建仓 2-conf 预对冲）的活买单毛敞口，不含已过期 finalizing 尾巴。 */
  liveGrossUsdc: number;
  rolloverOrderCount: number;
  buckets: Map<number, BuyLadderTierBucket>;
}

/**
 * 统一计算买单梯队槽位有效占用与毛名义额（syncBuyLadder 与 stateView 共用，保证分子分母同口径）：
 * - 孤儿单（tierIndex === null）或异钱包/异模式买单全额累加，永不豁免；
 * - 同档位已过 validTo 且经 rolloverState 确认为常规接力尾巴的待最终化队列按槽位共享 max，不因主网 ~15 分钟 finalized 延迟重复放大占用；
 * - 同档位未过期 live 订单仅当恰为“1 合法临期接力尾巴（含时钟慢 1 秒提前收到 expired 的 natural_expired 旧单）+ 1 有效更新单（validTo 更大且 status 为 open/prepared；Step 2 主动回撤额外容忍未撤单 503->404 unknown 接力尝试）”配对时取 max，其余一律保守全额累加。
 */
export function computeBuyLadderBudget(
  trackingBuys: readonly ApyxCowOrderRecord[],
  cfg: ApyxExecConfig,
  nowSec: number,
  scope: BuyLadderScope,
  options: { allowUnknownRolloverPair?: boolean } = {},
): BuyLadderBudget {
  const buckets = new Map<number, BuyLadderTierBucket>();
  let effectiveUsdc = 0;
  let grossUsdc = 0;
  let liveGrossUsdc = 0;
  let rolloverOrderCount = 0;

  for (const order of trackingBuys) {
    if (order.side !== 'buy_apx') continue;
    const usd = orderNotionalUsdc(order);
    grossUsdc += usd;
    const alreadyAccountedProvisional = isActiveProvisionalFill(order) && order.positionId !== null;
    if (nowSec < order.validTo && !alreadyAccountedProvisional) {
      liveGrossUsdc += usd;
    }
    if (order.tierIndex !== null && isOrderInBuyScope(order, scope)) {
      let entry = buckets.get(order.tierIndex);
      if (!entry) {
        entry = { all: [], live: [], finalizing: [] };
        buckets.set(order.tierIndex, entry);
      }
      entry.all.push(order);
      if (isFinalizingRolloverTail(order, nowSec)) entry.finalizing.push(order);
      else entry.live.push(order);
    } else {
      effectiveUsdc += usd;
    }
  }

  for (const { live, finalizing } of buckets.values()) {
    const maxFinalizing = finalizing.length > 0
      ? Math.max(...finalizing.map(orderNotionalUsdc))
      : 0;

    if (live.length === 0) {
      effectiveUsdc += maxFinalizing;
      rolloverOrderCount += finalizing.length;
      continue;
    }

    if (live.length === 1) {
      const only = live[0]!;
      if (
        (only.status === 'open' || only.status === 'prepared')
        && finalizing.every(t => only.validTo > t.validTo)
      ) {
        effectiveUsdc += Math.max(orderNotionalUsdc(only), maxFinalizing);
      } else {
        effectiveUsdc += orderNotionalUsdc(only) + maxFinalizing;
      }
      rolloverOrderCount += finalizing.length;
      continue;
    }

    if (live.length === 2) {
      const sorted = [...live].sort((a, b) => (a.validTo - b.validTo) || (a.createdAt - b.createdAt));
      const older = sorted[0]!;
      const newer = sorted[1]!;
      const olderIsLiveTail = isNearExpiryOpenTail(older, cfg, nowSec)
        || isPreExpiryEoaRolloverTail(older, live)
        // 已建立接力对期间用户临时调小 refreshLeadSec 时，避免把既有临期重叠对误判为超限回撤
        || (
          older.status === 'open'
          && older.cancelRequestedAt === null
          && older.validTo - Math.floor(newer.createdAt / 1000) <= COW_MAX_REFRESH_LEAD_SEC
        )
        // 本机墙钟慢于 CoW 服务端/主网区块时间时，旧单可能在 nowSec < validTo 前已收到 expired 并落盘 natural_expired + unknown
        || (
          older.status === 'unknown'
          && older.cancelRequestedAt === null
          && older.rolloverState === 'natural_expired'
          && older.validTo - Math.floor(newer.createdAt / 1000) <= COW_MAX_REFRESH_LEAD_SEC
        );
      const newerIsRolloverMatch = newer.status === 'open'
        || newer.status === 'prepared'
        || (options.allowUnknownRolloverPair === true && newer.status === 'unknown' && newer.cancelRequestedAt === null);
      if (
        newer.validTo > older.validTo
        && newerIsRolloverMatch
        && olderIsLiveTail
        && finalizing.every(t => newer.validTo > t.validTo)
      ) {
        effectiveUsdc += Math.max(orderNotionalUsdc(older), orderNotionalUsdc(newer), maxFinalizing);
        rolloverOrderCount += 1 + finalizing.length;
        continue;
      }
    }

    for (const order of live) effectiveUsdc += orderNotionalUsdc(order);
    effectiveUsdc += maxFinalizing;
    rolloverOrderCount += finalizing.length;
  }

  return { effectiveUsdc, grossUsdc, liveGrossUsdc, rolloverOrderCount, buckets };
}

function planBuyTier(
  orders: ApyxCowOrderRecord[],
  cfg: ApyxExecConfig,
  scope: BuyLadderScope,
  idx: number,
  nowSec: number,
  expectedTierUsdc?: number,
) {
  const budget = computeBuyLadderBudget(orders, cfg, nowSec, scope);
  const bucket = budget.buckets.get(idx);
  const live = bucket?.live ?? [];
  const finalizing = bucket?.finalizing ?? [];
  if (finalizing.length >= MAX_FINALIZING_TAILS_PER_TIER
    || finalizing.some(t => nowSec - t.validTo > MAX_FINALIZING_TAIL_AGE_SEC)) return null;
  const openRelayTail = live[0] ?? null;
  const unexpiredLiveCount = live.filter(o => nowSec < o.validTo).length;
  if (live.length > 1 || unexpiredLiveCount > 1 || (openRelayTail && (openRelayTail.validTo <= nowSec || !isNearExpiryOpenTail(openRelayTail, cfg, nowSec)))) return null;
  const slotUsdc = Math.max(0, ...(bucket?.all ?? []).map(orderNotionalUsdc));
  const targetUsdc = expectedTierUsdc ?? cfg.tiers[idx]!.amountUsdc;
  return {
    openRelayTail,
    maxExistingValidTo: Math.max(0, ...(bucket?.all ?? []).map(o => o.validTo)),
    effectiveUsdc: budget.effectiveUsdc + Math.max(0, targetUsdc - slotUsdc),
    liveGrossUsdc: budget.liveGrossUsdc,
  };
}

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

  // loopStopCtrl 中止周期轮询；ioStopCtrl 保持存活至 drain 完成，防止停机瞬间打断在途对冲或撤单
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

  // 钱包与主网状态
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
  // #14 P2-6：改用复合字符串键 Map（vaultAddress:operatorAddress:expectedCodeHash），更换 RPC 重建钱包对象不丢防回滚高度水位；并记录观测时间以校验异常跳变上界
  private readonly vaultReadHistory = new Map<string, { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null }>();
  private pendingAutoResume: {
    intent: ApyxExecRuntimeIntent;
    createdAt: number;
    attempts: number;
    nextAttemptAt: number;
    lastError: string | null;
    canceled?: boolean;
  } | null = null;
  private autoResumeView: ApyxAutoResumeView = idleAutoResumeView();

  // L205 缓存与 STRC 短窗跌幅（仅供状态视图展示）
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private lastL205HedgeVersion = -1;
  private readonly strcSamples: { at: number; price: number; venue: string }[] = [];
  private lastSeenCrRoundId: string | null = null;
  private lastSeenCrValue: number | null = null;
  private lastCrStrcPrice: number | null = null;
  private peakApyVaultRate: number | null = null;
  private baselineApxSupply: number | null = null;
  private baselineApxSupplyAt: number | null = null;
  private readonly expiredCowLookupFailures = new Map<string, number>();
  private lastVaultPendingBlockAlertAt = 0;

  // 串行控制队列、Vault 链上风控交易锁、编号命令并发去重与在途下单/停机追踪
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private vaultTxQueue: Promise<unknown> = Promise.resolve();
  private readonly positionLocks = new Map<string, Promise<unknown>>();
  private readonly inFlightCommands = new Map<string, InFlightCommandEntry>();
  private readonly inFlightOrderSubmits = new Set<Promise<void>>();
  private readonly pendingHalts = new Set<Promise<void>>();
  private tickInflight: Promise<void> | null = null;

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

    if (this.l205Coordinator) {
      this.unregisterL205Participant = this.l205Coordinator.registerParticipant({
        engineId: 'cow',
        accountKey: () => (this.binanceBinding ? hedgeAccountKey(this.binanceBinding) : null),
        rememberHedgeRemoteId: (key, clientId, remoteId) => this.store.rememberHedgeRemoteId(clientId, key, remoteId),
        readLedger: accountKey => {
          const base = this.hedger.readLocalSubLedger(accountKey);
          const curKey = this.binanceBinding ? hedgeAccountKey(this.binanceBinding) : null;
          const hasLiveTrack = curKey === accountKey && (
            this.store.listTrackingCowOrders('live').some(
              o => o.side === 'buy_apx' && (!o.binanceAccountKey || o.binanceAccountKey === accountKey),
            )
            || this.store.listActiveKyberOrders('live').some(
              o => o.side === 'buy' && (!o.binanceAccountKey || o.binanceAccountKey === accountKey),
            )
          );
          const hasUnknownOrderBinding = this.store.listTrackingCowOrders('live').some(
            o => o.side === 'buy_apx' && !o.binanceAccountKey,
          ) || this.store.listActiveKyberOrders('live').some(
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

  private vaultHistoryKey(wallet: ApyxVaultWalletFile): string {
    return `${lower(wallet.vaultAddress)}:${walletOperatorAddress(wallet)}:${walletExpectedCodeHash(wallet) ?? ''}`;
  }

  private getVaultReadHistory(wallet: ApyxVaultWalletFile | null | undefined): { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null } | undefined {
    if (!wallet || wallet.mode !== 'vault') return undefined;
    return this.vaultReadHistory.get(this.vaultHistoryKey(wallet));
  }

  private setVaultReadHistory(wallet: ApyxVaultWalletFile, entry: { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null }): void {
    this.vaultReadHistory.set(this.vaultHistoryKey(wallet), entry);
  }

  private rpcForWallet(wallet: ApyxWalletFile | null, signal: AbortSignal): RpcClient {
    const urls = resolveWalletRpcUrls(wallet);
    const onWatermarkHealed = (newHeight: number, observedAtMs: number): void => {
      if (wallet?.mode !== 'vault') return;
      const prev = this.getVaultReadHistory(wallet);
      if (prev && prev.height - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
        this.setVaultReadHistory(wallet, { height: newHeight, observedAtMs, budget: null });
        this.log(`主网多 RPC 高水位自愈至 #${newHeight}，已同步下调金库已核实高度基线（原 #${prev.height}）`);
      }
    };
    if (this.customCreateRpcClient) {
      if (urls.length <= 1 || !wallet?.rpcUrls?.length) {
        return this.customCreateRpcClient(urls[0]!, signal);
      }
      const createClient = this.customCreateRpcClient;
      return createFailoverEthMainnetRpc(urls, {
        signal,
        cooldowns: this.rpcCooldowns,
        onWatermarkHealed,
        now: this.now,
        createClient: url => createClient(url, signal),
      });
    }
    return createFailoverEthMainnetRpc(urls, {
      fetchImpl: this.fetchImpl,
      signal,
      cooldowns: this.rpcCooldowns,
      onWatermarkHealed,
      now: this.now,
    });
  }

  private l205ExternalChecks() {
    return {
      readLocalL205: this.readLocalL205,
      peerBusySymbols: this.peerBusySymbols,
    };
  }

  private releaseL205ActiveClaim(): void {
    if (this.l205Coordinator && this.l205ActiveToken) {
      this.l205Coordinator.releaseActivation('cow', this.l205ActiveToken);
      this.l205ActiveToken = null;
    }
  }

  private currentWalletFingerprint(): ApyxExecWalletFingerprint | null {
    if (!this.wallet) return null;
    const domain = walletVaultDomain(this.wallet);
    return {
      mode: walletModeOf(this.wallet),
      tradingAddress: walletTradingAddress(this.wallet),
      operatorAddress: walletOperatorAddress(this.wallet),
      vaultAddress: walletVaultAddress(this.wallet),
      expectedOwner: walletExpectedOwner(this.wallet),
      expectedCodeHash: walletExpectedCodeHash(this.wallet),
      domainName: domain?.domainName ?? null,
      domainVersion: domain?.domainVersion ?? null,
    };
  }

  private walletFingerprintMatches(expected: ApyxExecWalletFingerprint | null): boolean {
    const actual = this.currentWalletFingerprint();
    if (!expected || !actual) return false;
    return expected.mode === actual.mode
      && expected.tradingAddress === actual.tradingAddress
      && expected.operatorAddress === actual.operatorAddress
      && expected.vaultAddress === actual.vaultAddress
      && expected.expectedOwner === actual.expectedOwner
      && expected.expectedCodeHash === actual.expectedCodeHash
      && expected.domainName === actual.domainName
      && expected.domainVersion === actual.domainVersion;
  }

  private buildRuntimeIntent(desiredStatus: 'running' | 'paused', drainedAt?: number | null): ApyxExecRuntimeIntent {
    const isLive = this.mode === 'live';
    const at = this.now();
    return {
      version: 1,
      desiredStatus,
      mode: this.mode,
      configRevision: this.configState.revision,
      walletFingerprint: isLive ? this.currentWalletFingerprint() : null,
      binanceAccountKey: isLive ? hedgeAccountKey(this.binanceBinding) : null,
      updatedAt: at,
      ...(drainedAt !== undefined ? { drainedAt } : {}),
    };
  }

  private persistRuntimeIntent(desiredStatus: 'running' | 'paused', drainedAt?: number | null): void {
    const intent = this.buildRuntimeIntent(desiredStatus, drainedAt);
    if (intent.mode === 'live' && (!intent.walletFingerprint || !intent.binanceAccountKey)) return;
    this.store.saveRuntimeIntent(intent);
    this.lastRuntimeIntentHeartbeatAt = intent.updatedAt;
  }

  private readAutoResumeCrashHistory(nowMs: number): number[] {
    const raw = this.store.getMeta('auto_resume_crash_history');
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const cutoff = nowMs - this.crashResumeWindowMs;
      return arr
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= cutoff && v <= nowMs + 60_000)
        .slice(-Math.max(10, this.crashResumeMaxCount * 2));
    } catch {
      return [];
    }
  }

  private saveAutoResumeCrashHistory(timestamps: readonly number[]): void {
    try {
      this.store.setMeta('auto_resume_crash_history', timestamps.length > 0 ? JSON.stringify(timestamps) : null);
    } catch (err) {
      this.log(`落盘自动恢复重启计数失败：${sanitizeExecError(err)}`);
    }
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
      const parsed = parseApyxExecRuntimeIntent(raw);
      if (!parsed.ok || parsed.intent.mode === 'live') {
        this.store.clearRuntimeIntent();
      }
    }
  }

  private blockAutoResume(intent: ApyxExecRuntimeIntent | null, reason: string, attempts = 0): void {
    this.pendingAutoResume = null;
    try {
      this.store.clearRuntimeIntent();
    } catch (err) {
      this.log(`清除 runtime_intent 失败：${sanitizeExecError(err)}`);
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
    this.log(`自动恢复已阻止：${reason}`);
    this.onAlert?.('apyx-fault', `【Apyx 脱锚执行自动恢复已阻止】${reason}`);
  }

  private initAutoResumeFromDisk(): void {
    const raw = this.store.getRuntimeIntentRaw();
    if (!raw) return;
    const parsed = parseApyxExecRuntimeIntent(raw);
    if (!parsed.ok) {
      this.blockAutoResume(null, `持久化运行意图损坏（${parsed.error}），已清空并保持停止`);
      return;
    }
    const intent = parsed.intent;
    if (this.haltReason !== null) {
      this.blockAutoResume(intent, `存在未清除的熔断停机原因，已拒绝自动恢复：${this.haltReason}`);
      return;
    }
    if (intent.configRevision !== this.configState.revision) {
      this.blockAutoResume(intent, `参数版本已变更（重启前 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
      return;
    }
    if (intent.mode === 'live') {
      if (this.walletError || !this.wallet) {
        this.blockAutoResume(intent, `磁盘热钱包不可用或已移除（${this.walletError ?? '未录入'}），已拒绝自动恢复实盘`);
        return;
      }
      if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
        this.blockAutoResume(intent, '热钱包或 Vault 金库身份已变更，已拒绝自动恢复实盘');
        return;
      }
      if (
        this.wallet.mode === 'vault'
        && (!walletExpectedOwner(this.wallet) || !walletExpectedCodeHash(this.wallet) || !walletVaultDomain(this.wallet))
      ) {
        this.blockAutoResume(intent, '通用代理金库缺少冷钱包 Owner、代码指纹或自定义 EIP-712 域配置，无法自动恢复实盘');
        return;
      }
      if (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== intent.binanceAccountKey) {
        this.blockAutoResume(intent, 'Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
        return;
      }
    }
    const at = this.now();
    // #14 P2-3：停机/断线超期 TTL 门禁（drainedAt 优先，异常崩溃回退心跳 updatedAt），防长时间离线后盲目挂旧策略实盘
    const refAt = intent.drainedAt ?? intent.updatedAt;
    const downtimeMs = Math.max(0, at - refAt);
    if (downtimeMs > this.runtimeIntentMaxDowntimeMs) {
      this.blockAutoResume(
        intent,
        `停机距今已超 ${Math.round(downtimeMs / 60_000)} 分钟（上限 ${Math.round(this.runtimeIntentMaxDowntimeMs / 60_000)} 分钟），已拒绝自动恢复，请核对市场后手动启动`,
      );
      return;
    }
    // #14 P2-3：持久化跨进程滑动窗口重启/崩溃计数上限，防 OOM/异常崩溃无限循环自动拉起
    const recentRestarts = this.readAutoResumeCrashHistory(at);
    if (recentRestarts.length >= this.crashResumeMaxCount) {
      this.saveAutoResumeCrashHistory(recentRestarts);
      this.blockAutoResume(
        intent,
        `最近 ${Math.round(this.crashResumeWindowMs / 60_000)} 分钟内已连续触发 ${recentRestarts.length} 次重启自动恢复（达上限 ${this.crashResumeMaxCount} 次），疑似崩溃循环，已阻断自动恢复`,
      );
      return;
    }
    this.saveAutoResumeCrashHistory([...recentRestarts, at]);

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
      message: `服务重启后正在核验并自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`,
      at,
      attempts: 0,
      lastError: null,
    };
  }

  /** L207：实盘启动或自动恢复前复核磁盘钱包文件未被删除或改写。 */
  private verifyDiskWalletForLive(): void {
    try {
      this.requireActiveWalletOnDisk();
    } catch (error) {
      const reason = error instanceof ContractError ? error.message : '磁盘上的 Apyx 钱包文件已被移除或更改（L207）';
      this.purgeRevokedWalletMemory(reason);
      this.walletError = '磁盘上的 Apyx 钱包文件已被移除或更改（L207）';
      throw new ContractError(409, 'wallet_revoked', reason);
    }
  }

  private scheduleHalt(reason: string): void {
    const p = this.triggerHalt(reason).catch(err => {
      this.log(`异步触发停机异常：${sanitizeExecError(err)}`);
    }).finally(() => {
      this.pendingHalts.delete(p);
    });
    this.pendingHalts.add(p);
  }

  private isQuoteContextValid(tickEpoch: number, tickSessionId: string | null): boolean {
    return !this.closed
      && !this.draining
      && !this.loopStopCtrl.signal.aborted
      && !this.ioStopCtrl.signal.aborted
      && this.status === 'running'
      && this.sessionId !== null
      && this.sessionId === tickSessionId
      && this.controlEpoch === tickEpoch;
  }

  private async recoverSignedDeploys(rpc: RpcClient, records: { txHash: string; at: number }[]): Promise<boolean> {
    if (!records.length) return true;
    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      ...records.map(row => ({ method: 'eth_getTransactionByHash', params: [row.txHash] })),
    ]).catch(() => []);
    if (this.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
    const chainReply = replies[0];
    if (!chainReply?.ok) return false;
    let chainId: bigint;
    try { chainId = quantity(chainReply.result); } catch { return false; }
    if (chainId !== ETH_MAINNET_CHAIN_ID) return false;
    let verified = 0;
    for (const [index, row] of records.entries()) {
      const reply = replies[index + 1];
      const identity = reply?.ok && readLegacyDeployIdentity(reply.result, row.txHash);
      if (identity) {
        this.store.importDeployNonce({ ...identity, txHash: row.txHash, at: row.at });
        verified++;
      }
    }
    return verified === records.length;
  }

  private async checkWalletNonceBeforeSigning(
    rpc: RpcClient,
    sender: string,
    planned: number,
    confirmation?: unknown,
    options?: { excludeVaultTxHashes?: readonly string[] },
  ): Promise<void> {
    const unlocated = this.store.takeUnlocatedDeploys(sender);
    if (unlocated.length) {
      const spellings = new Set([sender]);
      if (typeof confirmation === 'string' && lower(confirmation.trim()) === sender) spellings.add(confirmation);
      for (const prior of unlocated) {
        if (!prior.sender && [...spellings].some(confirmOperator =>
          hashPayload('vault-deploy', { requestId: prior.requestId, confirmOperator }) === prior.payloadHash)) {
          this.store.bindUnlocatedDeploySender(prior.txHash, sender);
        }
      }
      await this.recoverSignedDeploys(rpc, unlocated);
      const pending = this.store.unlocatedDeploys(sender, 1)[0];
      if (pending) throw new ContractError(409, 'wallet_tx_unverified', `旧金库部署 ${pending.txHash} 的原发送者或 nonce 尚待核实，请更换可读取原交易的主网 RPC 后重试`);
    }
    const highest = this.store.highestUnverifiedNonce(sender, undefined, options);
    const consumed = await checkLegacyNonceBeforeSigning(rpc, sender, highest, planned);
    if (this.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
    if (consumed !== null) this.store.consumeDeployNoncesThrough(sender, consumed);
  }

  private reloadWalletFromDisk(): void {
    cleanApyxWalletTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    this.walletFileInvalid = false;
    this.onchainWallet = null;
    this.onchainVault = null;
    try {
      const loaded = readApyxWallet(this.dataDir);
      if (loaded) {
        const opAddr = walletOperatorAddress(loaded);
        const vaultAddr = walletVaultAddress(loaded);
        const others = this.otherWallets();
        if (others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr))) {
          this.walletError = '已录入钱包与 ASTER 或 MEV 共用地址，已拒绝采用，请更换专用钱包';
          this.walletFileInvalid = true;
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
        }
      }
    } catch (error) {
      this.walletError = sanitizeExecError(error);
      this.walletFileInvalid = true;
      this.log(`读取热钱包失败：${this.walletError}`);
    }
  }

  /** 实时复核磁盘上的 apyx-wallet.json 是否确实无法加载或与 ASTER/MEV 地址冲突，防止绕过地址确认误删有效钱包。 */
  private isDiskWalletInvalid(): boolean {
    if (!hasApyxWalletFile(this.dataDir)) return false;
    try {
      const loaded = readApyxWallet(this.dataDir);
      if (!loaded) return false;
      const opAddr = walletOperatorAddress(loaded);
      const vaultAddr = walletVaultAddress(loaded);
      const others = this.otherWallets();
      return others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr));
    } catch {
      return true;
    }
  }

  walletMode(): ApyxWalletMode | null {
    return this.wallet ? walletModeOf(this.wallet) : null;
  }

  operatorAddress(): string | null {
    return this.wallet ? walletOperatorAddress(this.wallet) : null;
  }

  tradingAddress(): string | null {
    return this.wallet ? walletTradingAddress(this.wallet) : null;
  }

  vaultAddress(): string | null {
    return this.wallet ? walletVaultAddress(this.wallet) : null;
  }

  /** 返回服务器热私钥地址供全平台跨模块互斥检查。 */
  walletAddress(): string | null {
    return this.operatorAddress();
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (this.pendingAutoResume !== null) return true;
    if (this.store.listTrackingCowOrders().length > 0) return true;
    if (this.store.listActiveKyberOrders().length > 0) return true;
    if (this.store.listProvisionalKyberFillEvents().length > 0) return true;
    if (this.store.listActivePositions().length > 0) return true;
    if (this.store.listPendingApproveTxs().length > 0) return true;
    if (this.store.listPendingVaultTxs().length > 0) return true;
    return false;
  }

  private isViewerActive(t = this.now()): boolean {
    return this.lastViewedAt > 0 && t - this.lastViewedAt <= VIEWER_ACTIVE_TTL_MS;
  }

  /** 按运行状态与页面查看活跃度动态决定链上钱包/金库轮询间隔（不影响每 5s CoW 查单与 STRC 对冲）。 */
  private walletPollIntervalMs(t = this.now()): number {
    if (this.onchainWallet === null || this.lastVaultCancelFailEthWei !== null) {
      return WALLET_POLL_FAST_MS;
    }
    if (this.store.listPendingApproveTxs().length > 0 || this.store.listPendingVaultTxs().length > 0) {
      return WALLET_POLL_FAST_MS;
    }
    if (this.status === 'running' && this.mode === 'live') {
      return WALLET_POLL_RUNNING_MS;
    }
    if (
      this.store.listTrackingCowOrders('live').length > 0
      || this.store.listActiveKyberOrders('live').length > 0
      || this.store.listProvisionalKyberFillEvents().length > 0
      || this.store.listActivePositions('live').length > 0
    ) {
      return WALLET_POLL_RUNNING_MS;
    }
    return this.isViewerActive(t) ? WALLET_POLL_VIEWER_MS : WALLET_POLL_IDLE_MS;
  }

  /**
   * 供手动「立即刷新」联动即时刷新当前钱包/金库或暂存金库的链上状态：
   * - 独立 10 秒冷却 + 按 walletEpoch 作用域单飞，防 feed.inflightPoll 重叠穿透冷却或击穿 L093；
   * - 底层刷新仅绑定 ioStopCtrl.signal，对 HTTP 调用方按 untilAborted 脱钩取消，防止客户端断连污染持久报错。
   */
  async refreshOnchainNow(signal?: AbortSignal): Promise<{ refreshed: boolean }> {
    if (this.closed || this.draining || signal?.aborted || !this.wallet) {
      return { refreshed: false };
    }
    const epoch = this.walletEpoch;
    if (this.manualOnchainRefreshInflight && this.manualOnchainRefreshInflight.epoch === epoch) {
      await untilAborted(this.manualOnchainRefreshInflight.promise, signal);
      return { refreshed: false };
    }
    const t = this.now();
    if (
      this.lastManualOnchainRefresh
      && this.lastManualOnchainRefresh.epoch === epoch
      && t - this.lastManualOnchainRefresh.at < MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS
    ) {
      return { refreshed: false };
    }
    this.lastManualOnchainRefresh = { epoch, at: t };
    const work = (async () => {
      if (this.wallet) {
        await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
      }
    })().finally(() => {
      if (this.manualOnchainRefreshInflight?.promise === work) {
        this.manualOnchainRefreshInflight = null;
      }
    });
    this.manualOnchainRefreshInflight = { epoch, promise: work };
    await untilAborted(work, signal);
    return { refreshed: true };
  }

  /** 供 oilSwitchBlockers 使用：有实盘运行、未结持仓、未结 CoW 单、未结 STRC 对冲或未结授权时阻止关闭 oil。 */
  busy(): string[] {
    const reasons: string[] = [];
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      reasons.push('Apyx CoW 执行处于实盘运行/暂停态，请先在 Apyx 页面停止实盘');
    } else if (this.pendingAutoResume?.intent.mode === 'live') {
      reasons.push('Apyx CoW 执行正在等待重启自动恢复实盘，请等待恢复完成或取消自动恢复');
    }
    const livePositions = this.store.listActivePositions('live');
    if (livePositions.length > 0) {
      reasons.push(`Apyx 仍有 ${livePositions.length} 笔未平仓实盘持仓（含 STRCUSDT 对冲仓）`);
    }
    const liveOrders = this.store.listTrackingCowOrders('live');
    if (liveOrders.length > 0) {
      reasons.push(`Apyx 仍有 ${liveOrders.length} 笔未结清实盘 CoW 挂单`);
    }
    const liveKyberOrders = this.store.listActiveKyberOrders('live');
    if (liveKyberOrders.length > 0) {
      reasons.push(`Apyx 仍有 ${liveKyberOrders.length} 笔未结清实盘 KyberSwap 挂单`);
    }
    const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    if (unsettledHedges.length > 0) {
      reasons.push(`Apyx 仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
    }
    return reasons;
  }

  /** 供 native-spread 与 cex-wick L205 双向隔离使用。 */
  busySymbols(): ReadonlySet<string> {
    if (this.busy().length > 0) return new Set([APYX_HEDGE_SYMBOL]);
    return new Set();
  }

  command(requestId: string, subject: string): ApyxCommandRecord | null {
    return this.store.getCommand(requestId, subject);
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private enqueueVaultTxWork<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.vaultTxQueue.then(fn, fn);
    this.vaultTxQueue = next.catch(() => undefined);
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
    const existingAny = this.store.getCommandAnySubject(requestId);
    if (existingAny) {
      if (existingAny.subject !== subject || existingAny.operation !== operation || existingAny.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
      }
      if (existingAny.state === 'rejected') {
        const errBody = (() => { try { return JSON.parse(existingAny.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
        throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
      }
      return JSON.parse(existingAny.responseJson) as T;
    }

    const running = this.inFlightCommands.get(requestId);
    if (running) {
      if (running.subject !== subject || running.operation !== operation || running.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
      }
      return running.promise as Promise<T>;
    }

    const task = this.enqueueLifecycle(async () => {
      const recheck = this.store.getCommandAnySubject(requestId);
      if (recheck) {
        if (recheck.subject !== subject || recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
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
        // L204：仅在任何外部委托/链上广播开始前被明确拒收时才落盘 rejected；一旦已发往场所，绝不落盘 rejected
        const isPreflightDefinitive = !dispatched
          && error instanceof ContractError
          && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
        if (isPreflightDefinitive && !this.closed) {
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
      this.inFlightCommands.delete(requestId);
    });

    this.inFlightCommands.set(requestId, { subject, operation, payloadHash, promise: task });
    return task;
  }

  // ---- 写入控制接口 ----

  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent(
      'config',
      input.requestId,
      subject,
      { expectedRevision: input.expectedRevision, config: input.config },
      'apyx-config',
      async () => {
        if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
        }
        const validated = validateApyxExecConfig(input.config);
        try {
          this.configState = this.store.saveConfig(validated, input.expectedRevision, this.now());
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
            throw new ContractError(409, 'config_changed', '参数已被其他页面修改，请先载入最新参数后再保存');
          }
          throw error;
        }
        if (this.status === 'running' || this.status === 'paused') {
          this.persistRuntimeIntent(this.status);
        } else if (this.pendingAutoResume !== null) {
          this.blockAutoResume(
            this.pendingAutoResume.intent,
            '等待重启自动恢复期间策略参数已修改，请核对最新参数后手动启动',
            this.pendingAutoResume.attempts,
          );
        }
        return { referenceId: `rev-${this.configState.revision}`, value: this.stateView() };
      },
    );
  }

  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('start', input.requestId, subject, input, 'apyx-session', async () => {
      if (this.closed || this.draining || this.loopStopCtrl.signal.aborted) {
        throw new ContractError(503, 'stopping', '服务正在停止，禁止启动');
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
        throw new ContractError(409, 'mode_conflict', '请先停止当前运行会话再切换观察/实盘模式');
      }

      let liveClaimToken: symbol | null = null;
      let liveClaimAccountKey: string | null = null;
      let liveClaimCommitted = false;
      try {
        if (input.mode === 'live') {
          if (!this.bootRecovered) {
            await this.recoverOnBoot(this.ioStopCtrl.signal);
          }
          if (!this.bootRecovered) {
            throw new ContractError(409, 'recovery_incomplete', `冷启动核对尚未完成，禁止启动实盘：${this.bootRecoveryError ?? '未知原因'}`);
          }
          const opAddr = this.operatorAddress();
          const tradeAddr = this.tradingAddress();
          if (!opAddr || !tradeAddr || !this.wallet) {
            throw new ContractError(409, 'wallet_missing', '请先在「热钱包与授权」页签录入专用以太坊主网热钱包');
          }
          this.verifyDiskWalletForLive();
          if (!input.confirmWallet || lower(input.confirmWallet) !== tradeAddr) {
            throw new ContractError(
              409,
              'wallet_mismatch',
              this.walletMode() === 'vault'
                ? '二次确认的 Vault 金库地址与当前服务端地址不一致，请刷新页面核对'
                : '二次确认的热钱包地址与当前服务端地址不一致，请刷新页面核对',
            );
          }
          if (!this.hedger.configured() || !this.binanceBinding) {
            throw new ContractError(409, 'binance_missing', '未配置 oil 的 Binance 执行账户，无法启动实盘 STRCUSDT 对冲');
          }
          if (input.confirmBinanceAccount && input.confirmBinanceAccount !== this.binanceBinding.accountId) {
            throw new ContractError(409, 'binance_mismatch', '二次确认的 Binance 账户编号与当前配置不一致');
          }
          const attention = this.store.listActivePositions('live').filter(p => p.status === 'attention');
          if (attention.length > 0) {
            throw new ContractError(409, 'attention_pending', `仍有 ${attention.length} 笔待人工核对的异常持仓，请核实归档后再启动实盘`);
          }
          if (this.store.hasAttentionKyberOrder('live')) {
            throw new ContractError(409, 'attention_pending', '仍有待人工核对的异常 KyberSwap 挂单，请核实归档后再启动实盘');
          }
          // P1-7：异步预检前同步登记进程级 L205 占号锁，消除 CoW 与循环贷并发启动 TOCTOU 竞态
          const acctKey = hedgeAccountKey(this.binanceBinding);
          const activationQuotaUsd = this.configState.config.maxTotalUsdc * this.configState.config.hedgeRatio;
          if (this.l205Coordinator && acctKey) {
            const claim = this.l205Coordinator.beginActivation(
              'cow',
              acctKey,
              this.l205ExternalChecks(),
              Number.isFinite(activationQuotaUsd) && activationQuotaUsd > 0 ? activationQuotaUsd : null,
            );
            if (!claim.ok) {
              this.l205BlockedReason = claim.reason;
              throw new ContractError(409, 'l205_blocked', claim.reason);
            }
            liveClaimToken = claim.token;
            liveClaimAccountKey = acctKey;
          }
          // 启动前强制刷新一次主网钱包状态、Binance 规则/盘口与 L205 检查（fail-closed：刷新失败绝不沿用旧缓存启实盘）
          const beforeAppliedSeq = this.walletPollAppliedSeq;
          const walletState = await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
          if (this.closed || this.draining || this.ioStopCtrl.signal.aborted) {
            throw new ContractError(503, 'stopping', '服务正在停止，无法启动实盘');
          }
          if (
            (!walletState && this.walletPollAppliedSeq <= beforeAppliedSeq)
            || !this.onchainWallet
            || this.onchainWalletError
          ) {
            throw new ContractError(502, 'rpc_unavailable', `无法核对以太坊主网钱包状态：${this.onchainWalletError ?? '节点不可用'}`);
          }
          try {
            await this.hedger.readRules(this.ioStopCtrl.signal, true);
            await this.hedger.readBook(this.ioStopCtrl.signal, this.configState.config.maxStrcStaleSec * 1000);
          } catch (error) {
            throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeExecError(error)}`);
          }
          await this.refreshL205Status(this.ioStopCtrl.signal, true);
          if (this.l205BlockedReason) {
            throw new ContractError(409, 'l205_blocked', this.l205BlockedReason);
          }
          const blockers = this.computeLiveBlockers();
          if (blockers.length > 0) {
            throw new ContractError(409, 'live_not_ready', blockers[0]!);
          }
          // L091/L207：全部异步预检完成后、提交切态前最后同步复核磁盘钱包未被吊销并晋升同步占号锁
          this.verifyDiskWalletForLive();
          if (this.l205Coordinator && liveClaimToken && liveClaimAccountKey) {
            const commitQuotaUsd = this.configState.config.maxTotalUsdc * this.configState.config.hedgeRatio;
            const committed = this.l205Coordinator.commitActivation(
              'cow',
              liveClaimAccountKey,
              liveClaimToken,
              this.l205ExternalChecks(),
              Number.isFinite(commitQuotaUsd) && commitQuotaUsd > 0 ? commitQuotaUsd : null,
            );
            if (!committed.ok) {
              this.l205BlockedReason = committed.reason;
              throw new ContractError(409, 'l205_blocked', committed.reason);
            }
            this.l205ActiveToken = liveClaimToken;
            liveClaimCommitted = true;
          }
        }

        this.mode = input.mode;
        this.status = 'running';
        this.sessionSeq++;
        this.sessionId = `apx-s-${this.now()}-${this.sessionSeq}`;
        this.controlEpoch++;
        this.haltReason = null;
        this.blockReason = null;
        this.consecutiveCowErrors = 0;
        this.cowApiFrozenUntil = 0;
        this.cowApiFreezeReason = null;
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        const walletMode = this.walletMode();
        const opAddr = this.operatorAddress();
        const tradeAddr = this.tradingAddress();
        this.store.tx(() => {
          this.store.setMeta('halt_reason', null);
          this.store.setMeta('auto_resume_crash_history', null);
          this.persistRuntimeIntent('running');
          if (tradeAddr) {
            this.store.setMeta('last_wallet_address', tradeAddr);
            this.store.setMeta('last_trading_address', tradeAddr);
          }
          if (opAddr) {
            this.store.setMeta('last_operator_address', opAddr);
          }
          if (walletMode) {
            this.store.setMeta('last_wallet_mode', walletMode);
          }
        });
        this.onWakeFeed?.();
        this.onAlert?.(
          'apyx-progress',
          `【Apyx 脱锚执行已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，档位 ${this.configState.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}%/$${t.amountUsdc}`).join('、')}，总上限 $${this.configState.config.maxTotalUsdc}，对冲率 ${(this.configState.config.hedgeRatio * 100).toFixed(0)}%`,
        );
        return { referenceId: this.sessionId, value: this.stateView() };
      } finally {
        if (!liveClaimCommitted && this.l205Coordinator && liveClaimToken) {
          this.l205Coordinator.releaseActivation('cow', liveClaimToken);
        }
      }
    });
  }

  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('pause', input.requestId, subject, input, 'apyx-session', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查原因后重新启动');
      }
      if (!this.sessionId || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
      }
      if (this.status === 'running') {
        this.controlEpoch++;
        this.status = 'paused';
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.persistRuntimeIntent('paused');
        markDispatched();
        await this.cancelAllActiveBuyOrders('手动暂停接新单', this.ioStopCtrl.signal);
      }
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('stop', input.requestId, subject, input, 'apyx-session', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
      }
      this.controlEpoch++;
      this.clearPendingAutoResumeAndIntent(true);
      if (this.status !== 'halted') {
        this.status = 'stopped';
        this.sessionId = null;
      }
      this.releaseL205ActiveClaim();
      markDispatched();
      await this.cancelAllActiveBuyOrders('手动停止会话', this.ioStopCtrl.signal);
      return { referenceId: expectedSessionId, value: this.stateView() };
    });
  }

  cancelAutoResume(): Promise<ApyxExecStateView> {
    if (this.pendingAutoResume !== null && this.status === 'stopped') {
      this.pendingAutoResume.canceled = true;
      this.controlEpoch++;
      this.autoResumeAttemptCtrl?.abort();
    }
    return this.enqueueLifecycle(async () => {
      if (this.pendingAutoResume !== null) {
        this.controlEpoch++;
        this.clearPendingAutoResumeAndIntent(true);
        return this.stateView();
      }
      if (this.status === 'running' || this.status === 'paused') {
        throw new ContractError(409, 'already_resumed', '自动恢复已完成，引擎当前处于运行/暂停态，如需停机请点击停止会话');
      }
      if (this.autoResumeView.state !== 'idle') {
        this.autoResumeView = idleAutoResumeView();
      }
      return this.stateView();
    });
  }

  private isFreshCommandRequest(requestId: unknown): boolean {
    if (typeof requestId !== 'string' || !requestId.trim()) return false;
    return !this.inFlightCommands.has(requestId) && !this.store.getCommandAnySubject(requestId);
  }

  private preemptAutoResumeForEmergency(reason: string): () => void {
    if (this.pendingAutoResume === null || this.status !== 'stopped') return () => undefined;
    const preempted = this.pendingAutoResume;
    preempted.canceled = true;
    this.controlEpoch++;
    this.autoResumeAttemptCtrl?.abort();
    return () => {
      if (this.pendingAutoResume === preempted) {
        this.blockAutoResume(preempted.intent, reason, preempted.attempts);
      }
    };
  }

  emergencyCancel(input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<ApyxExecStateView> {
    const validSessionPrecheck = input.expectedSessionId === undefined
      || input.expectedSessionId === null
      || (
        typeof input.expectedSessionId === 'string'
        && input.expectedSessionId.length <= 64
        && /^apx-s-[0-9-]+$/.test(input.expectedSessionId)
        && (!this.sessionId || input.expectedSessionId === this.sessionId)
      );
    const finalizePreempt = this.isFreshCommandRequest(input.requestId) && validSessionPrecheck
      ? this.preemptAutoResumeForEmergency('人工触发一键急停全撤已中止自动恢复，本次急停未能落定，请核对后手动处理')
      : () => undefined;
    try {
      return this.runIdempotent('emergency-cancel', input.requestId, subject, input, 'apyx-emergency', async markDispatched => {
        const expectedSessionId = input.expectedSessionId === undefined || input.expectedSessionId === null
          ? null
          : requireSessionIdToken(input.expectedSessionId);
        if (expectedSessionId && this.sessionId && expectedSessionId !== this.sessionId) {
          throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新后重试');
        }
        this.controlEpoch++;
        this.status = 'halted';
        this.haltReason = '人工触发一键急停全撤';
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.store.tx(() => {
          this.store.setMeta('halt_reason', this.haltReason);
          this.store.clearRuntimeIntent();
        });
        this.releaseL205ActiveClaim();
        markDispatched();
        await this.cancelAllActiveBuyOrders('手动一键急停全撤', this.ioStopCtrl.signal, 2_000, { urgentGas: true });
        this.onAlert?.('apyx-fault', '【Apyx 一键急停全撤】已撤销全部在途 CoW 买单并冻结新开仓，后台将继续追踪未到期订单与既有持仓');
        return { referenceId: this.sessionId ?? 'emergency', value: this.stateView() };
      }).finally(finalizePreempt);
    } catch (error) {
      finalizePreempt();
      throw error;
    }
  }

  unwindPosition(input: {
    requestId: string;
    positionId: string;
    expectedSessionId?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('unwind', input.requestId, subject, input, 'apyx-position', async markDispatched => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
        requireSessionIdToken(input.expectedSessionId);
      }
      if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
        throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
      }
      const pos = this.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
      if (pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
      if (pos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');

      if (input.forceCloseShortOnly === true) {
        // 仅平清 Binance STRC 空单（例如用户已在链上自行卖出 apxUSD，或红线 #2(d) 深重组后平清残余裸空），与 tick 退出平仓按 positionId 串行互斥
        await this.enqueuePositionWork(pos.id, async () => {
          const initialReorgUnwind = this.store.hasProvisionalReorgUnwind(pos);
          if (pos.mode === 'live' && this.store.listUnsettledHedges().some(h => h.positionId === pos.id)
              && (this.store.positionFillState(pos) === 'verified' || initialReorgUnwind)) {
            const checked = await this.hedger.recoverUnsettledHedges(this.ioStopCtrl.signal, pos.id);
            if (checked.settled !== checked.checked) throw new ContractError(409, 'position_hedge_pending', '原 Binance 委托尚待核清，已保留在途数量');
          }
          const latestPos = this.store.positionForExecution(pos.id);
          if (!latestPos) throw new ContractError(404, 'not_found', '持仓记录不存在');
          if (latestPos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
          if (latestPos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
          const isReorgUnwind = this.store.hasProvisionalReorgUnwind(latestPos);
          if (!await this.checkPositionForExecution(latestPos, true, { allowReorgUnwind: isReorgUnwind })) return;
          const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
          if (cmp(netShort, '0') > 0 && latestPos.mode === 'live' && !this.hedger.configured()) {
            throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
          }
          // 在首次 Binance 写入前记录人工决定。断电后的原单仍查证，余额留给人工续平，原有异常原因保留。
          this.store.tx(() => {
            this.store.rememberManualShortClose(latestPos);
            if (latestPos.status === 'hedged' || latestPos.status === 'unwinding') {
              this.store.updatePosition({ ...latestPos, status: 'attention', attentionReason: MANUAL_SHORT_CLOSE_REASON, updatedAt: this.now() });
            }
          });
          if (cmp(netShort, '0') > 0) {
            // 一旦进入交易所下单阶段即标为已受理，即使减仓部分完成或转 attention 也绝不落盘 rejected（L204）
            markDispatched();
            await this.hedger.unwindShort(latestPos.id, this.configState.config, this.ioStopCtrl.signal, {
              manualClose: true,
              reorgUnwind: isReorgUnwind,
            });
          }
          this.tryFinalizePosition(latestPos.id, true);
        });
        return { referenceId: pos.id, value: this.stateView() };
      }

      await this.submitExitSellOrderForPosition(pos.id, true, this.ioStopCtrl.signal, markDispatched);
      return { referenceId: pos.id, value: this.stateView() };
    });
  }

  resetSupplyBaseline(overrideSupply?: number | null): Promise<{
    previousSupply: number | null;
    previousAt: number | null;
    baselineSupply: number | null;
    baselineAt: number | null;
    state: ApyxExecStateView;
  }> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务已关闭');
      const previousSupply = this.baselineApxSupply;
      const previousAt = this.baselineApxSupplyAt;
      const t = this.now();
      let nextSupply: number | null;
      if (overrideSupply !== undefined) {
        if (overrideSupply === null) {
          nextSupply = null;
        } else if (typeof overrideSupply === 'number' && Number.isFinite(overrideSupply) && overrideSupply > 0) {
          nextSupply = overrideSupply;
        } else {
          throw new ContractError(400, 'invalid_supply', '供应量基线须为正数或 null');
        }
      } else {
        const snap = this.getMonitorSnapshot();
        const curSupply = snap.protocol.apxTotalSupply;
        if (!snap.sources.rpc.ok || snap.stale || curSupply === null || !Number.isFinite(curSupply) || curSupply <= 0) {
          throw new ContractError(409, 'rpc_stale', '当前主网 RPC 监控快照过期或缺少有效 apxUSD 供应量，拒绝重置供应量基线');
        }
        nextSupply = curSupply;
      }
      if (nextSupply !== null) {
        this.baselineApxSupply = nextSupply;
        this.baselineApxSupplyAt = t;
        this.store.tx(() => {
          this.store.setMeta('baseline_apx_supply', String(nextSupply));
          this.store.setMeta('baseline_apx_supply_at', String(t));
        });
      } else {
        this.baselineApxSupply = null;
        this.baselineApxSupplyAt = null;
        this.store.tx(() => {
          this.store.setMeta('baseline_apx_supply', null);
          this.store.setMeta('baseline_apx_supply_at', null);
        });
      }
      this.log(`人工重置 apxUSD 供应量基线：${previousSupply ?? '无'} -> ${this.baselineApxSupply ?? '已清空'}`);
      return {
        previousSupply,
        previousAt,
        baselineSupply: this.baselineApxSupply,
        baselineAt: this.baselineApxSupplyAt,
        state: this.stateView(),
      };
    });
  }

  resetVaultRatePeak(overridePeak?: number | null): Promise<{
    previousPeak: number | null;
    peak: number | null;
    state: ApyxExecStateView;
  }> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务已关闭');
      const previousPeak = this.peakApyVaultRate;
      let nextPeak: number | null;
      if (overridePeak !== undefined) {
        nextPeak = overridePeak === null ? null : validSaneVaultRate(overridePeak);
      } else {
        const snap = this.getMonitorSnapshot();
        const rpcFresh = snap.sources.rpc.ok && !snap.stale;
        nextPeak = rpcFresh ? validSaneVaultRate(snap.protocol.apyVaultRatePeak) : null;
      }
      this.peakApyVaultRate = nextPeak;
      this.store.setMeta('peak_apy_vault_rate', nextPeak !== null ? String(nextPeak) : null);
      this.log(`人工重置 apyUSD 金库净值峰值：${previousPeak ?? '无'} -> ${this.peakApyVaultRate ?? '已清空'}`);
      return {
        previousPeak,
        peak: this.peakApyVaultRate,
        state: this.stateView(),
      };
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: unknown; force?: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('dismiss', input.requestId, subject, input, 'apyx-position', async () => {
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
        throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
      }
      if (input.force !== undefined && typeof input.force !== 'boolean') {
        throw new ContractError(400, 'invalid_field', 'force 须为布尔值');
      }
      if (this.hedger.activeInFlightCount() > 0) {
        throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
      }
      const force = input.force === true;
      const note = typeof input.note === 'string' && input.note.trim() ? sanitizeExecError(input.note, 120) : null;
      return await this.enqueuePositionWork(input.positionId, async () => {
        if (this.hedger.activeInFlightCount() > 0) {
          throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
        }
        const pos = this.store.getPosition(input.positionId);
        if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
        if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');

        if (this.store.hasActiveProvisionalOrderForPosition(pos.id)) {
          throw new ContractError(
            409,
            'provisional_fill_pending',
            '该持仓仍有未达最终区块确认的 Kyber 链上成交事件，请等待区块终局确认或重组收敛后再归档',
          );
        }

        const at = this.now();
        const nowSec = Math.floor(at / 1000);
        let archiveKyberOrder: { orderHash: string; nextStatus: 'canceled' | 'expired' } | null = null;
        if (pos.kyberOrderHash) {
          const kyberOrd = this.store.getKyberOrder(pos.kyberOrderHash);
          if (pos.mode === 'live' && (!kyberOrd || !isLiveKyberOrderInVault(kyberOrd, pos.tradingAddress)
            || (pos.vaultAddress !== null && !isLiveKyberOrderInVault(kyberOrd, pos.vaultAddress)))) {
            throw new ContractError(409, 'open_orders', '无法核对 Kyber 挂单与持仓的金库归属，禁止归档');
          }
          if (kyberOrd && kyberOrd.status === 'attention') {
            // 已推进协议 nonce 或撤单交易已上链只能阻止后续成交，不能证明撤前账目完整。
            const cancelConfirmed = kyberOrd.mode === 'observe' ? kyberOrd.cancelRequestedAt !== null
              : this.store.getMeta(verifiedKyberCancelKey(kyberOrd.orderHash)) !== null;
            if (!cancelConfirmed && nowSec <= kyberOrd.expiredAt) {
              throw new ContractError(
                409,
                'open_orders',
                `关联异常 Kyber 挂单 ${kyberOrd.orderHash.slice(0, 12)}… 尚未到期（剩余 ${Math.max(1, kyberOrd.expiredAt - nowSec)}s）且未完成链上撤单确认，禁止归档唯一关联异常仓`,
              );
            }
            if (this.store.hasProvisionalKyberFillForOrder(kyberOrd.orderHash)) {
              throw new ContractError(
                409,
                'provisional_fill_pending',
                `关联异常 Kyber 挂单 ${kyberOrd.orderHash.slice(0, 12)}… 仍有未达最终区块确认的链上成交事件，请等待终局确认或重组收敛后再归档`,
              );
            }
            if (kyberOrd.mode === 'live' && !cancelConfirmed) {
              throw new ContractError(409, 'open_orders', '异常 Kyber 挂单仍待连续扫描、最终区块及成交余量守恒核实，禁止归档');
            }
            if (this.store.countOpenPositionsByKyberOrder(pos.kyberOrderHash, pos.id) === 0) {
              archiveKyberOrder = {
                orderHash: kyberOrd.orderHash,
                nextStatus: cancelConfirmed ? 'canceled' : 'expired',
              };
            }
          }
        }

        const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
        const hasResidualShort = !isZero(netShort);
        const openOrders = this.store.listTrackingCowOrders(pos.mode).filter(o => o.positionId === pos.id);
        const unsettledExit = this.store.hasUnsettledExitOrder(pos);
        const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.positionId === pos.id);
        const hasPendingRisk = hasResidualShort || openOrders.length > 0 || unsettledExit || unsettledHedges.length > 0;

        if (hasPendingRisk && !force) {
          if (hasResidualShort) {
            throw new ContractError(
              409,
              'residual_short',
              `持仓仍有未平清的 Binance STRC 空单敞口（净空 ${netShort} STRC），禁止直接归档；请先平清或确认现场后使用 force=true 并填写核对备注`,
            );
          }
          if (openOrders.length > 0 || unsettledExit) {
            throw new ContractError(
              409,
              'open_orders',
              `持仓跟踪中的 CoW 挂单 ${openOrders.length} 笔，退出卖单终局收付${unsettledExit ? '待核' : '已核'}。请核清后归档；若已人工核实请使用 force=true 并填写核对备注`,
            );
          }
          throw new ContractError(
            409,
            'unsettled_hedges',
            `持仓仍有 ${unsettledHedges.length} 笔未结清的 Binance STRC 对冲委托，请先核清原单；若需离线凭回执结案请使用 force=true 并填写核对备注`,
          );
        }
        if (hasPendingRisk && !note) {
          throw new ContractError(400, 'audit_note_required', '存在残余空单、未结挂单、卖单终局收付待核或未结对冲委托时，强制归档必须填写人工核对备注');
        }

        const attentionReason = hasPendingRisk
          ? `人工核实归档（强制覆盖：净空 ${netShort} STRC，关联挂单 ${openOrders.length}，退出卖单终局收付${unsettledExit ? '待核' : '已核'}，未结对冲 ${unsettledHedges.length}）：${note}`
          : (note ? `人工核实归档：${note}` : '人工核实归档');
        this.store.tx(() => {
          this.store.updatePosition({
            ...pos,
            status: 'closed',
            realizedPnlUsd: pos.realizedPnlUsd ?? (BigInt(pos.apxQtyRaw) > 0n && !hasPendingRisk && this.store.positionFillState(pos) === 'verified'
              && (pos.mode !== 'live' || this.store.hasConfirmedSellTotal(pos)) ? cowRealizedPnlUsd(pos) : null),
            closedAt: pos.closedAt ?? at,
            updatedAt: at,
            attentionReason,
          });
          if (archiveKyberOrder) {
            this.store.archiveAttentionKyberOrder(archiveKyberOrder.orderHash, archiveKyberOrder.nextStatus, at);
          }
        });
        if (hasPendingRisk) {
          this.log(`持仓 ${pos.id.slice(0, 8)} 执行审计强制归档：${attentionReason}`);
          this.onAlert?.('apyx-fault', `【Apyx 人工强制归档】持仓 ${pos.id.slice(0, 8)} ${attentionReason}`);
        }
        return { referenceId: pos.id, value: this.stateView() };
      });
    });
  }

  // ---- 热钱包与有界链上授权接口 ----

  setupWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.bindWallet(body, false);
  }

  rotateOperator(body: unknown): Promise<ApyxExecStateView> {
    return this.bindWallet(body, true);
  }

  private requireRotationWallet(): ApyxVaultWalletFile {
    const disk = this.requireActiveWalletOnDisk();
    if (disk.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '仅已绑定的金库可更换 Operator');
    if (this.closed || this.draining || this.status === 'running' || this.status === 'paused' || this.pendingAutoResume
        || this.tickInflight || this.bootRecoveryPromise || this.legacyReceiptWork || this.pendingHalts.size
        || this.inFlightCommands.size || this.inFlightOrderSubmits.size || this.positionLocks.size || this.hedger.activeInFlightCount()) {
      throw new ContractError(409, 'engine_busy', '请先停止执行、取消自动恢复，并等待当前核对与写入完成');
    }
    const vault = walletTradingAddress(disk);
    const sender = walletOperatorAddress(disk);
    if (this.store.listTrackingCowOrders('live').length || this.store.unverifiedArchivedCowOrders(1).length || this.store.pendingCowOrphans(vault, 'vault', 1).length
        || this.store.listProvisionalReorgRecoveryOrders().length || this.store.listActiveKyberOrders('live').length || this.store.hasAttentionKyberOrder(vault)
        || this.store.listProvisionalKyberFillEvents().length || this.store.listUnsettledHedges().some(h => h.mode === 'live')
        || this.store.listKyberDust(vault).some(d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n)
        || this.store.listPendingApproveTxs().length || this.store.listPendingVaultTxs().length
        || this.store.legacyReceipts(sender, vault, Number.MAX_SAFE_INTEGER).length) {
      throw new ContractError(409, 'unsettled_writes', '仍有待结清的订单、成交、对冲或 Operator 交易，请核清后再更换');
    }
    if (this.store.listActivePositions('live').some(p => p.status !== 'hedged' || p.walletMode !== 'vault'
        || lower(p.vaultAddress ?? p.tradingAddress ?? '') !== vault || (p.tradingAddress && lower(p.tradingAddress) !== vault)
        || this.store.positionFillState(p) !== 'verified')) {
      throw new ContractError(409, 'unsettled_position', '仅允许保留已终局、已完成对冲且归属当前金库的持仓');
    }
    return disk;
  }

  private bindWallet(body: unknown, rotate: boolean): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (!rotate && this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
      const before = rotate ? this.requireRotationWallet() : null;
      const candidate = before ? walletWithRotatedOperator(before, body) : null;
      const parsed = parseApyxWalletSetup(candidate ?? body, this.otherWallets());
      if (candidate) parsed.wallet = candidate;

      // 先在内存中做主网链上核对（expectedCodeHash、协议/币对/自定义 EIP-712 域、expectedOwner 与 ownerSeparationOk），核验通过后再落盘
      if (!rotate) {
        this.rpcCooldowns.clear();
        resetFailoverHeadState(this.rpcCooldowns);
      }
      const rpc = this.rpcForWallet(before ?? parsed.wallet, this.ioStopCtrl.signal);
      let preOnchainWallet: ApyxOnchainWalletState | null = null;
      let preOnchainVault: ApyxOnchainVaultState | null = null;
      let preHeadCurrent = false;
      let preOnchainError: string | null = null;
      this.rotatingOperator = rotate;
      try {
        if (parsed.wallet.mode === 'vault') {
          if (before) {
            const sender = walletOperatorAddress(before);
            const nextNonce = await checkRotationNonce(rpc, sender);
            // 与签名前核对共用只读路径：先定位旧部署，再用规范最终块的账户计数结清历史 nonce。
            await this.checkWalletNonceBeforeSigning(rpc, sender, nextNonce, 'previousOperator' in body ? body.previousOperator : undefined);
          }
          const res = await this.readBoundVault(rpc, parsed.wallet, false, before ?? parsed.wallet);
          preOnchainWallet = res.onchain;
          preOnchainVault = res.vault;
          preHeadCurrent = res.headCurrent;
        } else {
          preOnchainWallet = await readOnchainWalletState(rpc, parsed.operatorAddress, this.now);
          preHeadCurrent = true;
        }
      } catch (error) {
        if (rotate && error instanceof ContractError) throw error;
        preOnchainError = sanitizeExecError(error);
      } finally {
        this.rotatingOperator = false;
        if (before && !isDeepStrictEqual(this.requireRotationWallet(), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
      }

      if (parsed.mode === 'vault') {
        if (!preOnchainVault) throw new ContractError(502, 'rpc_unavailable', `无法经 RPC 核验金库：${preOnchainError ?? '链上状态缺失'}`);
        const issue = vaultIdentityError(preOnchainVault, parsed.expectedOwner);
        if (issue) throw issue;
        if (preOnchainVault.error) throw new ContractError(502, 'rpc_incomplete', preOnchainVault.error);
      }

      if (this.closed || (this.mode === 'live' && this.status === 'running')) {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (!before && this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      // 首次绑定和换钥均可能与另一模块的链上核验并发，落盘前再次检查地址归属。
      parseApyxWalletSetup(parsed.wallet, this.otherWallets());
      if (before) {
        const sender = walletOperatorAddress(before);
        if (this.store.unlocatedDeploys(sender, 1).length || this.store.highestUnverifiedNonce(sender) !== null) {
          throw new ContractError(409, 'wallet_tx_unverified', '原 Operator 仍有待核实的历史交易');
        }
        if (!isDeepStrictEqual(this.requireActiveWalletOnDisk(), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
      }
      writeApyxWallet(this.dataDir, parsed.wallet);
      if (parsed.wallet.mode === 'vault' && preOnchainWallet && preOnchainVault && preHeadCurrent) {
        const usable = !preOnchainVault.error
          && preOnchainVault.paused === false
          && !vaultIdentityError(preOnchainVault, walletExpectedOwner(parsed.wallet));
        this.setVaultReadHistory(parsed.wallet, {
          height: preOnchainWallet.blockNumber,
          observedAtMs: this.now(),
          budget: usable ? preOnchainWallet : null,
        });
      }
      this.walletEpoch++;
      if (rotate) this.receiptSearches.clear();
      this.wallet = parsed.wallet;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.walletFileInvalid = false;
      this.onchainWallet = preOnchainWallet;
      this.onchainVault = preOnchainVault;
      this.onchainWalletError = preOnchainError;
      this.lastWalletPollAt = this.now();
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      // 新录入热钱包/金库必须强制经过远端 CoW 孤儿挂单核对后才可启动实盘
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;

      if (parsed.mode === 'vault') {
        this.onAlert?.(
          'apyx-progress',
          `【Apyx Vault 通用金库已绑定】金库 ${parsed.tradingAddress.slice(0, 6)}…${parsed.tradingAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`,
        );
      } else {
        this.onAlert?.('apyx-progress', `【Apyx 热钱包已录入】地址 ${parsed.address.slice(0, 6)}…${parsed.address.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`);
      }
      return this.stateView();
    });
  }

  private purgeRevokedWalletMemory(reason = '磁盘上的 Apyx 钱包文件已被移除或更改（L207），已取消自动恢复实盘'): void {
    if (this.wallet) {
      this.wallet = null;
      this.walletError = null;
      this.walletFileInvalid = false;
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.vaultReadHistory.clear();
      this.walletEpoch++;
    }
    if (this.pendingAutoResume?.intent.mode === 'live') {
      const pending = this.pendingAutoResume;
      this.blockAutoResume(pending.intent, reason, pending.attempts + 1);
    }
  }

  private requireActiveWalletOnDisk(): ApyxWalletFile {
    if (!hasApyxWalletFile(this.dataDir)) {
      this.purgeRevokedWalletMemory();
      throw new ContractError(409, 'wallet_changed', '磁盘上的钱包文件已被移除（L207 吊销），已清空内存热私钥');
    }
    let disk: ApyxWalletFile | null;
    try {
      disk = readApyxWallet(this.dataDir);
    } catch (error) {
      // #14 P2-1：磁盘钱包文件被篡改/损坏时同样立即清空内存热私钥并取消实盘自动恢复（L207）
      const detail = sanitizeExecError(error);
      this.purgeRevokedWalletMemory(`磁盘上的钱包文件损坏或不可读（L207 吊销）：${detail}`);
      this.walletError = detail;
      this.walletFileInvalid = true;
      throw new ContractError(409, 'wallet_changed', `磁盘上的钱包文件已损坏或不可读（L207 吊销）：${detail}`);
    }
    if (!disk) {
      this.purgeRevokedWalletMemory();
      throw new ContractError(409, 'wallet_changed', '磁盘上的钱包文件已被移除（L207 吊销），已清空内存热私钥');
    }
    const diskDomain = walletVaultDomain(disk);
    const curDomain = this.wallet ? walletVaultDomain(this.wallet) : null;
    const rpcUrlsEqual = JSON.stringify(disk.rpcUrls ?? []) === JSON.stringify(this.wallet?.rpcUrls ?? []);
    if (
      !this.wallet
      || walletOperatorPrivateKey(disk) !== walletOperatorPrivateKey(this.wallet)
      || walletModeOf(disk) !== walletModeOf(this.wallet)
      || walletVaultAddress(disk) !== walletVaultAddress(this.wallet)
      || walletExpectedCodeHash(disk) !== walletExpectedCodeHash(this.wallet)
      || diskDomain?.domainName !== curDomain?.domainName
      || diskDomain?.domainVersion !== curDomain?.domainVersion
      || walletExpectedOwner(disk) !== walletExpectedOwner(this.wallet)
      || disk.rpcUrl !== this.wallet.rpcUrl
      || !rpcUrlsEqual
    ) {
      this.purgeRevokedWalletMemory('磁盘上的钱包文件已更换或配置变更（L207 吊销），已清空内存热私钥');
      throw new ContractError(409, 'wallet_changed', '磁盘上的钱包已移除或更换，请重新核对原钱包');
    }
    return disk;
  }

  async updateWalletRpc(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换以太坊主网 RPC 节点');
      }
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '请先录入热钱包');
      const nextRpcCfg = parseApyxWalletRpcConfig(body);
      const disk = this.requireActiveWalletOnDisk();
      const { rpcUrl: _previousRpc, rpcUrls: _previousRpcUrls, ...identity } = disk;
      const updated: ApyxWalletFile = {
        ...identity,
        ...(nextRpcCfg.rpcUrl ? { rpcUrl: nextRpcCfg.rpcUrl } : {}),
        ...(nextRpcCfg.rpcUrls ? { rpcUrls: nextRpcCfg.rpcUrls } : {}),
      };
      writeApyxWallet(this.dataDir, updated);
      this.walletEpoch++;
      this.rpcCooldowns.clear();
      resetFailoverHeadState(this.rpcCooldowns);
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.wallet = updated;
      this.receiptSearches = new Map();
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.bootRecoveryPromise = null;
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true).catch(() => undefined);
      return this.stateView();
    });
  }

  async resetWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
        throw new ContractError(409, 'live_running', '实盘运行或暂停中禁止移除热钱包，请先停止并结清在途订单');
      }
      const tradeAddr = this.tradingAddress();
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const diskPresent = !this.wallet && hasApyxWalletFile(this.dataDir);
      let removingInvalidFile = false;
      if (diskPresent) {
        if (!this.isDiskWalletInvalid()) {
          this.walletFileInvalid = false;
          throw new ContractError(409, 'wallet_changed', '磁盘存在有效但尚未加载的钱包文件，请先核实磁盘配置或重启服务后再按钱包地址确认移除');
        }
        removingInvalidFile = true;
        if (typeof raw.confirm !== 'string' || raw.confirm.trim() !== APYX_REMOVE_INVALID_WALLET_CONFIRM) {
          throw new ContractError(400, 'confirm_mismatch', '确认口令无效，未清除磁盘上的无效钱包配置');
        }
      } else {
        if (!tradeAddr || !this.wallet) throw new ContractError(409, 'wallet_missing', '当前未录入热钱包');
        if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== tradeAddr) {
          throw new ContractError(400, 'confirm_mismatch', this.walletMode() === 'vault' ? '确认地址与当前 Vault 金库地址不一致' : '确认地址与当前热钱包地址不一致');
        }
      }
      if (this.store.listTrackingCowOrders('live').length > 0) {
        throw new ContractError(409, 'open_orders', '仍有未结清的实盘 CoW 挂单，请等其撤销或过期结清后再移除热钱包');
      }
      if (this.store.listActiveKyberOrders('live').length > 0 || this.store.hasAttentionKyberOrder('live')) {
        throw new ContractError(409, 'open_kyber_orders', '仍有未结清的实盘 KyberSwap DSLO 挂单，请等其链上硬撤或过期结清后再移除热钱包');
      }
      if (this.store.listProvisionalKyberFillEvents().length > 0) {
        throw new ContractError(409, 'provisional_kyber_fills', '仍有等待主网 finalized 终局核验的 Kyber 成交事件，请等其终局后再移除热钱包');
      }
      if (this.store.listKyberDust(tradeAddr ?? undefined).some(d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n)) {
        throw new ContractError(409, 'unhedged_kyber_dust', '仍有未归并的 Kyber 尾差碎单缓冲余额，请人工核对归零后再移除热钱包');
      }
      if (this.store.listActivePositions('live').length > 0) {
        throw new ContractError(409, 'open_positions', '仍有未平仓实盘持仓，请平仓或核实归档后再移除热钱包');
      }
      if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
        throw new ContractError(409, 'unsettled_hedges', '仍有在途实盘 STRC 对冲单，请等其结清后再移除热钱包');
      }
      if (this.store.listPendingApproveTxs().length > 0) {
        throw new ContractError(409, 'approve_pending', '仍有在途主网授权交易等待确认，请等其终态后再移除热钱包');
      }
      if (this.store.listPendingVaultTxs().length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '仍有在途 Vault 链上风控交易等待确认，请等其终态后再移除热钱包');
      }
      removeApyxWallet(this.dataDir);
      this.walletEpoch++;
      this.rpcCooldowns.clear();
      resetFailoverHeadState(this.rpcCooldowns);
      this.vaultReadHistory.clear();
      this.wallet = null;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.walletFileInvalid = false;
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;
      if (removingInvalidFile) {
        this.onAlert?.('apyx-progress', '【Apyx 无效钱包配置已清除】磁盘上的旧版或损坏 apyx-wallet.json 已移除');
      } else {
        this.onAlert?.('apyx-progress', `【Apyx 钱包配置已移除】原交易地址 ${tradeAddr!.slice(0, 6)}…${tradeAddr!.slice(-4)} 已从磁盘删除`);
      }
      return this.stateView();
    });
  }

  approveToken(input: {
    requestId: string;
    token: unknown;
    amount: unknown;
    confirmWallet: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('approve', input.requestId, subject, input, 'apyx-approve', async markDispatched => {
      if (input.token !== 'USDC' && input.token !== 'apxUSD') {
        throw new ContractError(400, 'invalid_token', 'token 须为 USDC 或 apxUSD');
      }
      if (typeof input.amount !== 'string' || !input.amount.trim()) {
        throw new ContractError(400, 'invalid_amount', 'amount 须为非负数字字符串');
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少热钱包确认地址');
      }
      const token = input.token as ApyxApproveToken;
      const amount = input.amount.trim();
      const confirmWallet = input.confirmWallet.trim();
      const mode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
      if (!mode || !opAddr || !tradeAddr || !this.wallet) {
        throw new ContractError(409, 'wallet_missing', '请先录入以太坊主网热钱包');
      }
      if (mode === 'vault') {
        throw new ContractError(403, 'vault_owner_only', 'Vault 冷热分权模式下 GPv2VaultRelayer 授权仅允许冷钱包 Owner 在链上管理，禁止服务器热钱包代发 approve');
      }
      if (lower(confirmWallet) !== tradeAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前热钱包不一致');
      }
      if (this.store.listPendingApproveTxs(opAddr).length > 0) {
        throw new ContractError(409, 'approve_pending', '已有在途授权交易正在等待主网确认，请稍后再试');
      }
      const meta = tokenContractFor(token);
      const amountRaw = parseDecimalToRaw(amount, meta.decimals);
      const rpc = this.rpcForWallet(this.wallet, this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planApproveTransaction(rpc, opAddr, token, amountRaw);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `估算主网授权交易失败：${sanitizeExecError(error)}`);
      }
      await this.checkWalletNonceBeforeSigning(rpc, opAddr, plan.nonce, input.confirmWallet);
      if (this.draining || this.closed) throw new ContractError(503, 'stopping', '服务正在停止，已中止新的钱包授权');
      if (!this.wallet || this.walletMode() !== 'eoa' || this.operatorAddress() !== opAddr || this.ioStopCtrl.signal.aborted) {
        throw new ContractError(409, 'wallet_changed', '原授权钱包已更换或服务已停止');
      }
      const signed = signApproveTransaction(plan, walletOperatorPrivateKey(this.requireActiveWalletOnDisk()));
      const t = this.now();
      const rec: ApyxApproveTxRecord = {
        txHash: signed.hash,
        owner: opAddr,
        token,
        spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
        amountRaw: amountRaw.toString(),
        nonce: signed.nonce,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        worstFeeWei: signed.worstFeeWei,
        status: 'prepared',
        blockNumber: null,
        blockHash: null,
        createdAt: t,
        updatedAt: t,
        error: null,
      };
      // L095 / L212：广播前先落盘
      this.store.tx(() => {
        this.store.insertApproveTx(rec, true);
      });
      this.store.beginWalletBroadcast('approve', rec.txHash);
      try {
        const res = await broadcastSignedTransaction(rpc, signed);
        if (res.outcome === 'rejected') {
          const cleanReason = sanitizeExecError(res.reason, 160);
          this.store.updateApproveTx({ ...rec, status: 'rejected', updatedAt: this.now(), error: cleanReason });
          throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝授权交易：${cleanReason}`);
        }
        markDispatched();
        if (res.outcome === 'unknown') {
          this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: `广播结果待核对：${sanitizeExecError(res.reason)}` });
        } else {
          this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: null });
        }
      } catch (error) {
        if (error instanceof ContractError) throw error;
        // 超时或断连保持 sent 待后台按哈希核对，绝不换 nonce 重发，且标 dispatched 防误落 rejected
        markDispatched();
        this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: `广播结果待核对：${sanitizeExecError(error)}` });
      }
      this.onAlert?.('apyx-progress', `【Apyx 链上授权已发出】${token} -> CoW VaultRelayer 额度 ${amount}，交易 ${signed.hash.slice(0, 12)}…`);
      return { referenceId: signed.hash, value: this.stateView() };
    });
  }

  private async readBoundVault(rpc: RpcClient, wallet: ApyxVaultWalletFile, recordHistory = true, historyWallet = wallet) {
    const state = await readOnchainVaultWalletState(
      rpc,
      wallet.vaultAddress,
      walletOperatorAddress(wallet),
      walletExpectedCodeHash(wallet)!,
      walletVaultDomain(wallet)!,
      this.now,
    );
    const prevHistory = this.getVaultReadHistory(historyWallet);
    const seenHeight = prevHistory?.height ?? 0;
    const nowMs = this.now();
    const maxHeight = prevHistory && prevHistory.height > 0
      ? prevHistory.height + Math.ceil(Math.max(0, nowMs - prevHistory.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
      : undefined;
    const currentHead = vaultHeadIsCurrent(state.onchain.blockNumber, state.onchain.blockTimestamp, nowMs, seenHeight, maxHeight);
    const headBoundsValid = Number.isSafeInteger(state.onchain.blockNumber)
      && state.onchain.blockNumber >= seenHeight
      && (maxHeight === undefined || state.onchain.blockNumber <= maxHeight)
      && state.onchain.blockTimestamp <= nowMs + 30_000;
    if (state.vault.codeVerified && !state.vault.error && !currentHead) {
      state.vault.error = '节点最新区块滞后、超前、异常跳变或低于已核实的金库区块';
    }
    if (recordHistory && currentHead) {
      const usable = !state.vault.error
        && state.vault.paused === false
        && !vaultIdentityError(state.vault, walletExpectedOwner(wallet));
      this.setVaultReadHistory(wallet, { height: state.onchain.blockNumber, observedAtMs: nowMs, budget: usable ? state.onchain : null });
    }
    return { ...state, headCurrent: currentHead, headBoundsValid };
  }

  async ownerCalldata(body: unknown): Promise<VaultOwnerCalldataReply> {
    const raw = body as Record<string, unknown> | null;
    const wallet = this.wallet;
    if (wallet?.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '请先绑定金库');
    if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== lower(wallet.vaultAddress))) {
      throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定金库不一致');
    }
    const rpc = this.rpcForWallet(wallet, this.ioStopCtrl.signal);
    const { vault } = await this.readBoundVault(rpc, wallet);
    if (this.closed || this.wallet !== wallet) throw new ContractError(409, 'wallet_changed', '核验期间钱包已更换');
    if (!vault.codeVerified) throw new ContractError(409, 'vault_code_mismatch', vault.error ?? '无法核实金库字节码指纹');
    const reply = buildVaultOwnerCalldata(body, { vaultAddress: wallet.vaultAddress, operatorAddress: walletOperatorAddress(wallet) });
    const recovery = isVaultRecoveryAction({ action: reply.action, amount: raw?.amount, newOperator: raw?.newOperator });
    if (recovery) {
      // 恢复通道在 Operator 已被撤权（stateReadUnauthorized）时仍允许在已通过 expectedCodeHash 核验的前提下生成 calldata，由冷钱包浏览器端按 from=owner 独立复核
      if (!vault.stateReadUnauthorized) {
        if (!vault.protocolMatches || !vault.pairMatches || !vault.domainMatches) {
          throw new ContractError(409, 'vault_domain_mismatch', vault.error ?? '金库链上协议地址、币对或自定义 EIP-712 域与预期不一致');
        }
        if (!vault.owner || vault.owner === EMPTY_OWNER || vault.owner === walletOperatorAddress(wallet) || vault.owner === lower(wallet.vaultAddress)) {
          throw new ContractError(409, 'wallet_confusion', '金库冷钱包所有权尚未核实');
        }
      }
      return reply;
    }
    const issue = vaultIdentityError(vault, walletExpectedOwner(wallet));
    if (issue) throw issue;
    if (vault.error) throw new ContractError(502, 'rpc_incomplete', vault.error);
    if (vault.paused && (reply.action === 'depositUsdc' || reply.action === 'approveRelayer' || reply.action === 'approveSpender')) {
      throw new ContractError(409, 'vault_paused', '暂停期间停止入金和新增授权');
    }
    return reply;
  }

  vaultEmergencyPause(input: { requestId: string; confirmWallet?: unknown }, subject: string): Promise<ApyxExecStateView> {
    const vaultAddrPre = this.wallet && this.walletMode() === 'vault' ? this.vaultAddress() : null;
    const validPrecheck = Boolean(
      vaultAddrPre
      && typeof input.confirmWallet === 'string'
      && lower(input.confirmWallet.trim()) === vaultAddrPre,
    );
    const finalizePreempt = this.isFreshCommandRequest(input.requestId) && validPrecheck
      ? this.preemptAutoResumeForEmergency('人工触发 Vault 链上急停已中止自动恢复，本次链上提交未能落定，请核对后手动处理')
      : () => undefined;
    try {
      return this.runIdempotent('vault-emergency-pause', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
        if (!this.wallet || this.walletMode() !== 'vault') {
          throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持触发 emergencyPause');
        }
        const vaultAddr = this.vaultAddress()!;
        if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
          throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
        }
        if (lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
        }
        const res = await this.executeVaultOperatorTx({ kind: 'emergency_pause' }, {
          reason: '人工触发 Vault emergencyPause() 链上急停',
          signal: this.ioStopCtrl.signal,
          markDispatched,
          throwOnError: true,
          allowAfterTipReceipt: true,
        });
        if (!res.tx) {
          throw new ContractError(502, 'vault_tx_failed', res.error ?? '未能发出 Vault emergencyPause() 链上急停交易');
        }
        const tx = res.tx;
        const isUnknownBroadcast = res.broadcastOutcome === 'unknown';
        this.controlEpoch++;
        this.status = 'halted';
        this.haltReason = isUnknownBroadcast
          ? '人工触发 Vault 链上 emergencyPause()（广播结果待核对）'
          : '人工触发 Vault 链上 emergencyPause()';
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.releaseL205ActiveClaim();
        this.store.tx(() => {
          this.store.setMeta('halt_reason', this.haltReason);
          this.store.clearRuntimeIntent();
        });
        const nowMs = this.now();
        for (const order of this.store.listTrackingCowOrders('live')) {
          if (order.walletMode === 'vault' && lower(order.owner) === vaultAddr && ['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) {
            this.store.updateCowOrder({
              ...order,
              status: 'canceling',
              // P2-4：广播结果不确定时不写死 cancelRequestedAt，以便后续核对或重播
              cancelRequestedAt: isUnknownBroadcast ? order.cancelRequestedAt : (order.cancelRequestedAt ?? nowMs),
              updatedAt: nowMs,
              error: isUnknownBroadcast
                ? 'Vault emergencyPause() 广播结果待核对，已本地熔断并保持跟踪'
                : 'Vault 已触发 emergencyPause()，等待链上确认与订单结清',
            });
          }
        }
        for (const kOrder of this.store.listActiveKyberOrders('live')) {
          if (isLiveKyberOrderInVault(kOrder, vaultAddr) && kOrder.createdAt <= tx.createdAt && !this.hasProvenKyberCancel(kOrder)) {
            this.store.updateKyberOrder({
              orderHash: kOrder.orderHash,
              status: 'canceling',
              cancelRequestedAt: isUnknownBroadcast ? kOrder.cancelRequestedAt : (kOrder.cancelRequestedAt ?? nowMs),
              updatedAt: nowMs,
              error: isUnknownBroadcast
                ? 'Vault emergencyPause() 广播结果待核对，Kyber 挂单已本地熔断并保持跟踪'
                : 'Vault 已触发 emergencyPause()，等待链上确认与 Kyber 挂单结清',
            });
          }
        }
        if (isUnknownBroadcast) {
          this.onAlert?.(
            'apyx-fault',
            `【Apyx Vault 急停广播结果待核对】emergencyPause() 交易 ${tx.txHash.slice(0, 12)}… 节点返回不确定结果（${res.error ?? 'unknown'}），已先本地熔断并持续按原哈希对账，必要时请由冷 Owner 执行 pause()`,
          );
        } else {
          this.onAlert?.('apyx-fault', `【Apyx Vault 链上紧急熔断已发出】已调用 emergencyPause()，交易 ${tx.txHash.slice(0, 12)}…`);
        }
        return { referenceId: tx.txHash, value: this.stateView() };
      }).finally(finalizePreempt);
    } catch (error) {
      finalizePreempt();
      throw error;
    }
  }

  vaultInvalidateOrders(input: {
    requestId: string;
    confirmWallet?: unknown;
    mode?: unknown;
    orderUids?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('vault-invalidate', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持手动触发链上作废');
      }
      const vaultAddr = this.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
      }
      if (lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      const modeVal = input.mode === undefined ? 'orders' : input.mode;
      if (modeVal !== 'orders' && modeVal !== 'bump_epoch') {
        throw new ContractError(400, 'invalid_mode', 'mode 须为 orders 或 bump_epoch');
      }
      let action: VaultOperatorTxAction;
      if (modeVal === 'bump_epoch') {
        if (input.orderUids !== undefined) {
          throw new ContractError(400, 'unexpected_order_uids', 'bump_epoch 模式无需传 orderUids');
        }
        action = { kind: 'bump_epoch' };
      } else {
        if (!Array.isArray(input.orderUids) || input.orderUids.length === 0) {
          throw new ContractError(400, 'empty_order_uids', '请提供至少一笔待作废的 orderUid');
        }
        if (input.orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
          throw new ContractError(400, 'invalid_order_uids', `单批链上作废订单数不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
        }
        const normalizedUids: string[] = [];
        const seenUids = new Set<string>();
        for (const rawUid of input.orderUids) {
          if (typeof rawUid !== 'string' || !rawUid.trim()) {
            throw new ContractError(400, 'invalid_order_uids', 'orderUids 须为非空字符串数组');
          }
          const clean = rawUid.trim().toLowerCase();
          let unpacked;
          try {
            unpacked = unpackCowOrderUid(clean);
          } catch {
            throw new ContractError(400, 'invalid_order_uids', 'orderUid 格式无效，须为 56 字节十六进制');
          }
          if (unpacked.owner !== vaultAddr) {
            throw new ContractError(403, 'vault_uid_mismatch', '白名单拦截：链上作废列表包含不属于当前金库的 orderUid');
          }
          if (!seenUids.has(clean)) {
            seenUids.add(clean);
            normalizedUids.push(clean);
          }
        }
        action = { kind: 'invalidate_orders', orderUids: normalizedUids };
      }
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易正在等待确认，请稍后再试');
      }
      const res = await this.executeVaultOperatorTx(action, {
        reason: modeVal === 'bump_epoch' ? '手动递增 Vault orderEpoch 全撤' : '手动链上作废指定 Vault CoW 挂单',
        signal: this.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
      });
      const tx = res.tx!;
      const isUnknownBroadcast = res.broadcastOutcome === 'unknown';
      const nowMs = this.now();
      const targetSet = action.kind === 'invalidate_orders' ? new Set(action.orderUids.map(u => u.toLowerCase())) : null;
      for (const order of this.store.listTrackingCowOrders('live')) {
        if (order.walletMode !== 'vault' || lower(order.owner) !== vaultAddr) continue;
        if (!['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) continue;
        if (targetSet === null || targetSet.has(order.orderUid.toLowerCase())) {
          this.store.updateCowOrder({
            ...order,
            status: 'canceling',
            cancelRequestedAt: isUnknownBroadcast ? order.cancelRequestedAt : (order.cancelRequestedAt ?? nowMs),
            updatedAt: nowMs,
            error: tx.error ?? '已发送链上作废交易',
          });
        }
      }
      if (isUnknownBroadcast) {
        this.onAlert?.(
          'apyx-fault',
          `【Apyx Vault 链上作废广播结果待核对】动作 ${tx.kind} 交易 ${tx.txHash.slice(0, 12)}… 广播状态不确定（${res.error ?? 'unknown'}），已保留未确认标记等待链上对账`,
        );
      } else {
        this.onAlert?.('apyx-progress', `【Apyx Vault 链上作废交易已发出】动作 ${tx.kind}，交易 ${tx.txHash.slice(0, 12)}…`);
      }
      return { referenceId: tx.txHash, value: this.stateView() };
    });
  }

  private kyberHost(tickEpoch?: number, tickSessionId?: string | null): KyberEngineHost {
    return {
      store: this.store,
      hedger: this.hedger,
      kyber: this.kyber,
      now: this.now,
      provisionalConfirmations: this.provisionalConfirmations,
      log: this.log,
      onAlert: this.onAlert,
      getMode: () => this.mode,
      getVaultAddress: () => this.vaultAddress(),
      getOperatorAddress: () => this.operatorAddress(),
      getOperatorPrivateKey: () => {
        if (!this.wallet) return null;
        try {
          return walletOperatorPrivateKey(this.requireActiveWalletOnDisk());
        } catch {
          return null;
        }
      },
      getVaultDomain: () => (this.wallet?.mode === 'vault' ? walletVaultDomain(this.wallet) : null),
      getBinanceAccountKey: () => hedgeAccountKey(this.binanceBinding),
      getOnchainWallet: () => this.onchainWallet,
      getOnchainVault: () => this.onchainVault,
      createRpc: (signal: AbortSignal) => (this.wallet ? this.rpcForWallet(this.wallet, signal) : null),
      executeVaultOperatorTx: (action, options) => this.executeVaultOperatorTx(action, options),
      hasPendingVaultKyberCancelFor: order => hasPendingVaultKyberCancelFor(this.store, order),
      triggerHalt: reason => this.triggerHalt(reason),
      getCowActiveBuyUsdc: (cfg, nowSec) => {
        const scope: BuyLadderScope = {
          mode: this.mode,
          walletMode: this.walletMode(),
          tradingAddress: this.tradingAddress(),
        };
        const trackingBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');
        return computeBuyLadderBudget(trackingBuys, cfg, nowSec, scope).effectiveUsdc;
      },
      isQuoteContextValid: () => {
        if (this.closed || this.draining || this.loopStopCtrl.signal.aborted) return false;
        if (tickEpoch !== undefined && tickSessionId !== undefined) {
          return this.isQuoteContextValid(tickEpoch, tickSessionId);
        }
        return this.status === 'running';
      },
    };
  }

  cancelKyberOrders(input: {
    requestId: string;
    confirmWallet?: unknown;
    orderHashes?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('kyber-cancel-orders', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 v3 通用金库支持链上硬撤 KyberSwap DSLO 订单');
      }
      const vaultAddr = this.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      if (!this.onchainVault || this.onchainVault.vaultVersion !== 3 || !this.onchainVault.kyberProtocolMatches) {
        throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 KyberSwap DSLO 的 v3 金库');
      }
      if (!Array.isArray(input.orderHashes) || input.orderHashes.length === 0 || input.orderHashes.length > KYBER_MAX_CANCEL_BATCH) {
        throw new ContractError(400, 'invalid_order_hashes', `请提供 1..${KYBER_MAX_CANCEL_BATCH} 笔待撤 Kyber 订单哈希`);
      }
      const orders: ReturnType<typeof deserializeKyberOrder>[] = [];
      const normalizedHashes: string[] = [];
      for (const raw of input.orderHashes) {
        if (typeof raw !== 'string' || !HASH_HEX_RE.test(raw.trim())) {
          throw new ContractError(400, 'invalid_order_hashes', 'orderHashes 须为 32 字节 0x 十六进制哈希数组');
        }
        const h = raw.trim().toLowerCase();
        const rec = this.store.getKyberOrder(h);
        if (!rec || !isLiveKyberOrderInVault(rec, vaultAddr)) {
          throw new ContractError(404, 'kyber_order_not_found', `未找到属于当前金库的 Kyber 订单 ${h.slice(0, 12)}…`);
        }
        const parsed = deserializeKyberOrder(rec.orderJson);
        if (!parsed) {
          throw new ContractError(409, 'kyber_order_corrupt', `Kyber 订单 ${h.slice(0, 12)}… 缺少链上撤单所需结构体`);
        }
        normalizedHashes.push(h);
        orders.push(parsed);
      }
      const res = await this.executeVaultOperatorTx(
        {
          kind: 'cancel_kyber_orders',
          orders: orders.filter((x): x is NonNullable<typeof x> => x !== null),
        },
        {
          reason: '手动链上硬撤 KyberSwap DSLO 订单',
          signal: this.ioStopCtrl.signal,
          markDispatched,
          throwOnError: true,
          urgentGas: true,
          allowAfterTipReceipt: true,
        },
      );
      const tx = res.tx!;
      const nowMs = this.now();
      const isUnknown = res.broadcastOutcome === 'unknown';
      for (const h of normalizedHashes) {
        const rec = this.store.getKyberOrder(h);
        if (rec && isTrackingKyberStatus(rec.status)) {
          this.store.updateKyberOrder({
            orderHash: h,
            status: 'canceling',
            cancelRequestedAt: isUnknown ? rec.cancelRequestedAt : (rec.cancelRequestedAt ?? nowMs),
            updatedAt: nowMs,
            error: tx.error ?? '已发送链上 Kyber 硬撤单交易',
          });
        }
      }
      return { referenceId: tx.txHash, value: this.stateView() };
    });
  }

  advanceKyberNonce(input: {
    requestId: string;
    confirmWallet?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('kyber-advance-nonce', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 v3 通用金库支持递增 DSLO nonce 一键全撤');
      }
      const vaultAddr = this.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      if (!this.onchainVault || this.onchainVault.vaultVersion !== 3 || !this.onchainVault.kyberProtocolMatches) {
        throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 KyberSwap DSLO 的 v3 金库');
      }
      const res = await this.executeVaultOperatorTx(
        { kind: 'advance_kyber_nonce' },
        {
          reason: '手动递增 KyberSwap DSLO Nonce（O(1) 全撤全部 Kyber 挂单）',
          signal: this.ioStopCtrl.signal,
          markDispatched,
          throwOnError: true,
          urgentGas: true,
          allowAfterTipReceipt: true,
        },
      );
      const tx = res.tx!;
      const nowMs = this.now();
      const isUnknown = res.broadcastOutcome === 'unknown';
      for (const rec of this.store.listActiveKyberOrders('live')) {
        if (isLiveKyberOrderInVault(rec, vaultAddr) && rec.createdAt <= tx.createdAt && !this.hasProvenKyberCancel(rec)) {
          this.store.updateKyberOrder({
            orderHash: rec.orderHash,
            status: 'canceling',
            cancelRequestedAt: isUnknown ? rec.cancelRequestedAt : (rec.cancelRequestedAt ?? nowMs),
            updatedAt: nowMs,
            error: tx.error ?? '已发送 advanceProtocolNonce() 全撤交易',
          });
        }
      }
      return { referenceId: tx.txHash, value: this.stateView() };
    });
  }

  private enqueuePositionWork<T>(positionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.positionLocks.get(positionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(() => undefined, () => undefined).finally(() => {
      if (this.positionLocks.get(positionId) === cleanup) {
        this.positionLocks.delete(positionId);
      }
    });
    this.positionLocks.set(positionId, cleanup);
    return run;
  }

  private handleVaultTxFailure(error: unknown, kind: ApyxVaultTxRecord['kind']): string {
    const msg = sanitizeExecError(error);
    const t = this.now();
    const isGasOrFee = (error instanceof ContractError && (
      error.code === 'low_eth_gas'
      || error.code === 'low_eth'
      || error.code === 'fee_too_high'
      || error.code === 'gas_too_high'
    )) || /insufficient funds|max fee per gas/i.test(msg);
    if (isGasOrFee) {
      const minFloorWei = BigInt(Math.max(1, Math.round(this.configState.config.minEthGas * 1e9))) * 10n ** 9n;
      const fallbackThreshold = minFloorWei > 1n ? minFloorWei - 1n : 1n;
      const observedWei = this.onchainWallet ? BigInt(this.onchainWallet.ethWei) : 0n;
      this.lastVaultCancelFailEthWei = (observedWei > 0n ? observedWei : fallbackThreshold).toString();
      this.blockReason = `Vault 链上风控交易（${kind}）因 Operator ETH Gas 不足或费用超限未能发出：${msg}`;
    }
    if (!this.lastVaultCancelFailAt || t - this.lastVaultCancelFailAt >= VAULT_CANCEL_FAIL_ALERT_MS) {
      this.lastVaultCancelFailAt = t;
      this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控撤单失败】动作 ${kind} 失败（已按 fail-closed 冻结新开仓并保持跟踪在途订单）：${msg}`);
    } else {
      this.lastVaultCancelFailAt = t;
      this.log(`Vault 链上风控交易（${kind}）失败：${msg}`);
    }
    return msg;
  }

  private reportEmergencyVaultTxBlocked(
    kind: ApyxVaultTxRecord['kind'],
    reason: string,
    immediateAlert: boolean,
  ): void {
    const msg = `Vault 应急风控操作（${kind}）受在途交易阻塞未能发出：${reason}。需立即止损时请在钱包页由冷钱包 Owner 提交 pause()`;
    this.log(msg);
    const nowMs = this.now();
    if (immediateAlert || !this.lastVaultPendingBlockAlertAt || nowMs - this.lastVaultPendingBlockAlertAt >= VAULT_CANCEL_FAIL_ALERT_MS) {
      this.lastVaultPendingBlockAlertAt = nowMs;
      this.onAlert?.('apyx-fault', `【Apyx Vault 应急撤单/急停受阻】${msg}`);
    }
  }

  /**
   * P1 #2：核查所有在途 Vault Operator 交易是否均已获得规范链尖回执且链上最新 nonce 已越过它们。
   * 仅当全部在途交易均已落块（有链尖回执且位于当前规范链）且最新 nonce 严格前进时，允许应急撤单与 emergencyPause 继续使用新 nonce 发出，
   * 绝不等 ~15 分钟 finalized 拖延止损；否则返回明确原因供记录日志并发出告警。
   */
  private async inspectPendingVaultTxsForEmergencyBypass(
    rpc: RpcClient,
    vaultAddr: string,
    opAddr: string,
    pending: readonly ApyxVaultTxRecord[],
  ): Promise<{
    canBypass: boolean;
    tipConfirmedHashes: string[];
    maxPendingNonce: number;
    latestNonce: bigint | null;
    reason: string | null;
    nonceGroups: Map<number, {
      txs: ApyxVaultTxRecord[];
      hasAnyTipReceipt: boolean;
      hasCandidateReceipt: boolean;
      tipConfirmedCount: number;
      canonicalReceiptCount: number;
      hasError: boolean;
    }>;
  }> {
    const emptyGroups = new Map<number, {
      txs: ApyxVaultTxRecord[];
      hasAnyTipReceipt: boolean;
      hasCandidateReceipt: boolean;
      tipConfirmedCount: number;
      canonicalReceiptCount: number;
      hasError: boolean;
    }>();
    if (pending.length === 0) {
      return { canBypass: true, tipConfirmedHashes: [], maxPendingNonce: -1, latestNonce: null, reason: null, nonceGroups: emptyGroups };
    }
    const maxPendingNonce = Math.max(...pending.map(tx => tx.nonce));
    const groupsByNonce = new Map<number, ApyxVaultTxRecord[]>();
    for (const tx of pending) {
      if (tx.status !== 'sent') {
        return {
          canBypass: false,
          tipConfirmedHashes: [],
          maxPendingNonce,
          latestNonce: null,
          reason: `在途交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）尚处于 ${tx.status} 状态，未完成广播确认`,
          nonceGroups: emptyGroups,
        };
      }
      if (lower(tx.operatorAddress) !== opAddr || lower(tx.vaultAddress) !== vaultAddr) {
        return {
          canBypass: false,
          tipConfirmedHashes: [],
          maxPendingNonce,
          latestNonce: null,
          reason: `存在归属其他 Operator/Vault 的在途交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）`,
          nonceGroups: emptyGroups,
        };
      }
      const list = groupsByNonce.get(tx.nonce);
      if (list) list.push(tx);
      else groupsByNonce.set(tx.nonce, [tx]);
    }
    try {
      const replies = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
        { method: 'eth_getTransactionCount', params: [opAddr, 'latest'] },
        ...pending.map(tx => ({ method: 'eth_getTransactionReceipt', params: [tx.txHash] as readonly unknown[] })),
      ]);
      const [chainReply, latestReply, nonceReply, ...receiptReplies] = replies;
      if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) {
        return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '核验在途 Vault 交易链尖回执时 RPC 链编号无效', nonceGroups: emptyGroups };
      }
      if (!latestReply?.ok || latestReply.result == null) {
        return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '无法读取主网最新区块头以核验在途 Vault 交易', nonceGroups: emptyGroups };
      }
      if (!nonceReply?.ok) {
        return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '无法读取 Operator 链上最新 nonce', nonceGroups: emptyGroups };
      }
      const latest = parseApyxBlockHeader(latestReply.result);
      const latestNonce = quantity(nonceReply.result);
      const candidateReceipts: { tx: ApyxVaultTxRecord; blockNumber: number; blockHash: string; confirmations: number }[] = [];
      const unprovenOrValidReceiptNonces = new Set<number>();
      const groupErrors = new Map<number, string>();
      const noteGroupError = (nonce: number, msg: string) => {
        if (!groupErrors.has(nonce)) groupErrors.set(nonce, msg);
      };
      for (let i = 0; i < pending.length; i++) {
        const tx = pending[i]!;
        const receiptReply = receiptReplies[i];
        if (!receiptReply?.ok) {
          noteGroupError(tx.nonce, `查询在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执失败`);
          continue;
        }
        if (receiptReply.result == null) {
          // 同 nonce 双轨 RBF 下落选交易无回执属正常情况，按 nonce 组统一判定
          continue;
        }
        if (typeof receiptReply.result !== 'object') {
          unprovenOrValidReceiptNonces.add(tx.nonce);
          noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执字段无效或身份不符`);
          continue;
        }
        const row = receiptReply.result as Record<string, unknown>;
        if (
          typeof row.transactionHash !== 'string' || lower(row.transactionHash) !== lower(tx.txHash)
          || typeof row.from !== 'string' || lower(row.from) !== opAddr
          || (row.status !== '0x1' && row.status !== '0x0')
          || typeof row.blockHash !== 'string' || !HASH_HEX_RE.test(row.blockHash)
        ) {
          unprovenOrValidReceiptNonces.add(tx.nonce);
          noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执字段无效或身份不符`);
          continue;
        }
        const blockNumBig = quantity(row.blockNumber);
        const blockNumber = Number(blockNumBig);
        if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || blockNumber > latest.number) {
          unprovenOrValidReceiptNonces.add(tx.nonce);
          noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}… 回执块高（${blockNumber}）超前当前链尖（${latest.number}）`);
          continue;
        }
        const confirmations = latest.number - blockNumber + 1;
        candidateReceipts.push({ tx, blockNumber, blockHash: lower(row.blockHash), confirmations });
      }

      const canonicalByNonce = new Map<number, { tx: ApyxVaultTxRecord; blockNumber: number; blockHash: string; confirmations: number }[]>();
      if (candidateReceipts.length > 0) {
        const uniqueBlockNums = [...new Set(candidateReceipts.map(c => c.blockNumber))];
        const blockReplies = await rpc.batch(
          uniqueBlockNums.map(num => ({ method: 'eth_getBlockByNumber', params: [toQuantity(num), false] as readonly unknown[] })),
        );
        const canonHashByNum = new Map<number, string | null>();
        for (let i = 0; i < uniqueBlockNums.length; i++) {
          const num = uniqueBlockNums[i]!;
          const blockReply = blockReplies[i];
          if (!blockReply?.ok || blockReply.result == null) {
            canonHashByNum.set(num, null);
            continue;
          }
          const canon = parseApyxBlockHeader(blockReply.result);
          canonHashByNum.set(num, canon.number === num ? canon.hash : null);
        }
        for (const item of candidateReceipts) {
          const canonHash = canonHashByNum.get(item.blockNumber);
          if (canonHash === null || canonHash === undefined) {
            unprovenOrValidReceiptNonces.add(item.tx.nonce);
            noteGroupError(item.tx.nonce, `无法核验在途 Vault 交易 ${item.tx.txHash.slice(0, 12)}… 所在区块 #${item.blockNumber} 的规范哈希`);
            continue;
          }
          if (canonHash !== item.blockHash) {
            noteGroupError(item.tx.nonce, `在途 Vault 交易 ${item.tx.txHash.slice(0, 12)}… 所在区块 #${item.blockNumber} 哈希与规范链不一致，等待重组收敛`);
            continue;
          }
          unprovenOrValidReceiptNonces.add(item.tx.nonce);
          const list = canonicalByNonce.get(item.tx.nonce);
          if (list) list.push(item);
          else canonicalByNonce.set(item.tx.nonce, [item]);
        }
      }

      const nonceGroups = new Map<number, {
        txs: ApyxVaultTxRecord[];
        hasAnyTipReceipt: boolean;
        hasCandidateReceipt: boolean;
        tipConfirmedCount: number;
        canonicalReceiptCount: number;
        hasError: boolean;
      }>();
      const tipConfirmedHashes: string[] = [];
      let firstFailureReason: string | null = null;
      const sortedNonces = [...groupsByNonce.keys()].sort((a, b) => a - b);
      for (const nonce of sortedNonces) {
        const txs = groupsByNonce.get(nonce)!;
        const canonical = canonicalByNonce.get(nonce) ?? [];
        const canonicalReceiptCount = canonical.length;
        const hasAnyTipReceipt = canonicalReceiptCount > 0;
        const hasCandidateReceipt = unprovenOrValidReceiptNonces.has(nonce);
        const tipConfirmed = canonical.filter(c => c.confirmations >= 2);
        const tipConfirmedCount = tipConfirmed.length;
        const grpErr = groupErrors.get(nonce);
        nonceGroups.set(nonce, {
          txs,
          hasAnyTipReceipt,
          hasCandidateReceipt,
          tipConfirmedCount,
          canonicalReceiptCount,
          hasError: grpErr !== undefined,
        });
        if (canonicalReceiptCount >= 2) {
          firstFailureReason ??= `同一 nonce ${nonce} 检测到 ${canonicalReceiptCount} 笔规范回执，链上状态异常，禁止绕过`;
          continue;
        }
        if (grpErr) {
          firstFailureReason ??= grpErr;
          continue;
        }
        if (canonicalReceiptCount === 1 && tipConfirmedCount === 0) {
          const r = canonical[0]!;
          firstFailureReason ??= `在途 Vault 交易 ${r.tx.txHash.slice(0, 12)}…（${r.tx.kind}，nonce ${nonce}）仅 ${r.confirmations} 确认（需 >= 2 确认）`;
          continue;
        }
        if (tipConfirmedCount !== 1) {
          const sample = txs[0]!;
          firstFailureReason ??= `在途 Vault 交易 ${sample.txHash.slice(0, 12)}…（${sample.kind}，nonce ${nonce}）尚未获得链尖回执`;
          continue;
        }
        if (latestNonce <= BigInt(nonce)) {
          const r = tipConfirmed[0]!;
          firstFailureReason ??= `Operator 链上最新 nonce（${latestNonce}）尚未越过在途 Vault 交易 ${r.tx.txHash.slice(0, 12)}…（nonce ${nonce}）`;
          continue;
        }
        // R3 P0：同 nonce 组内恰好 1 笔获得 >= 2 确认规范回执且 latestNonce > nonce，将该 nonce 组全部 txHash（含伴生 RBF）纳入排除列表
        for (const tx of txs) {
          tipConfirmedHashes.push(lower(tx.txHash));
        }
      }

      if (firstFailureReason !== null) {
        return {
          canBypass: false,
          tipConfirmedHashes: [],
          maxPendingNonce,
          latestNonce,
          reason: firstFailureReason,
          nonceGroups,
        };
      }
      return {
        canBypass: true,
        tipConfirmedHashes,
        maxPendingNonce,
        latestNonce,
        reason: null,
        nonceGroups,
      };
    } catch (error) {
      return {
        canBypass: false,
        tipConfirmedHashes: [],
        maxPendingNonce,
        latestNonce: null,
        reason: `核验在途 Vault 交易链尖状态失败：${sanitizeExecError(error)}`,
        nonceGroups: emptyGroups,
      };
    }
  }

  private executeVaultOperatorTx(
    action: VaultOperatorTxAction,
    options: {
      reason: string;
      signal: AbortSignal;
      markDispatched?: () => void;
      throwOnError?: boolean;
      urgentGas?: boolean;
      allowAfterTipReceipt?: boolean;
      scopedCowCancel?: boolean;
    },
  ): Promise<{ tx: ApyxVaultTxRecord | null; broadcastOutcome?: 'sent' | 'unknown' | 'rejected'; error?: string; errorCode?: string }> {
    return this.enqueueVaultTxWork(async () => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        const err = new ContractError(409, 'vault_mode_required', '当前非 Vault 模式，无法执行链上金库风控交易');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message, errorCode: err.code };
      }
      const vaultAddr = this.vaultAddress()!;
      const opAddr = this.operatorAddress()!;
      const expectedCodeHash = walletExpectedCodeHash(this.wallet)!;
      const rpc = this.rpcForWallet(this.wallet, options.signal);
      const pendingForOp = this.store.listPendingVaultTxs().filter(
        tx => lower(tx.vaultAddress) === vaultAddr || lower(tx.operatorAddress) === opAddr,
      );
      let excludeVaultTxHashes: string[] = [];
      let minAllowedNonce = -1;
      let rbfOverride: { nonce: number; minMaxFeePerGas: bigint; minPriorityFeePerGas: bigint } | null = null;
      if (pendingForOp.length > 0) {
        if (options.allowAfterTipReceipt) {
          const bypass = await this.inspectPendingVaultTxsForEmergencyBypass(rpc, vaultAddr, opAddr, pendingForOp);
          if (bypass.canBypass) {
            excludeVaultTxHashes = bypass.tipConfirmedHashes;
            minAllowedNonce = bypass.maxPendingNonce;
            this.log(
              `在途 Vault 交易（${excludeVaultTxHashes.length} 笔，最高 nonce=${minAllowedNonce}）已获 >=2 链尖确认且链上 nonce=${bypass.latestNonce} 已前进，放行应急 ${action.kind}`,
            );
          } else {
            // P1-6 & R3 Round-2 P2：在途 Vault 交易为普通撤单（或同级更低优先级）且 < 2 确认或尚无回执无法发 nonce+1 时，
            // 对紧急 emergency_pause / 紧急 invalidate_orders / bump_epoch 支持同 nonce 高 Gas RBF（>= 1.25x），原行保留 sent 双轨对账；
            // 跨多 nonce 待终局场景下，若所有严格更低的 nonce 组均满足 bypass 条件且最高 nonce 组尚未落块，同样放开对最高 nonce 组的同 nonce 高 Gas RBF。
            const rbfEligibleAction = action.kind === 'emergency_pause'
              || action.kind === 'bump_epoch'
              || action.kind === 'advance_kyber_nonce'
              || ((action.kind === 'invalidate_orders' || action.kind === 'cancel_kyber_orders') && Boolean(options.urgentGas));
            const allSameOpAndVault = pendingForOp.every(
              tx => tx.status === 'sent' && lower(tx.operatorAddress) === opAddr && lower(tx.vaultAddress) === vaultAddr,
            );
            const sortedUniqueNonces = [...new Set(pendingForOp.map(tx => tx.nonce))].sort((a, b) => a - b);
            const targetRbfNonce = sortedUniqueNonces.length > 0 ? sortedUniqueNonces[sortedUniqueNonces.length - 1]! : -1;
            const targetNonceGroup = targetRbfNonce >= 0 ? bypass.nonceGroups.get(targetRbfNonce) : undefined;
            const targetNonceTxs = targetNonceGroup?.txs ?? pendingForOp.filter(tx => tx.nonce === targetRbfNonce);
            const hasEmergencyPauseInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'emergency_pause');
            const hasCowInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'invalidate_orders' || tx.kind === 'bump_epoch');
            const hasBumpEpochInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'bump_epoch');
            const hasKyberInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'cancel_kyber_orders' || tx.kind === 'advance_kyber_nonce');
            const hasAdvanceKyberInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'advance_kyber_nonce');
            // P0-3（L222）：跨协议同 nonce RBF 严禁互相吞噬——只有 emergency_pause 可覆盖任意通道，
            // CoW 动作（bump_epoch/invalidate_orders）与 Kyber 动作（advance_kyber_nonce/cancel_kyber_orders）互不替换，且低级逐单撤单不得覆盖全量 epoch/nonce 推进。
            const rbfPriorityAllowed = action.kind === 'emergency_pause'
              || (action.kind === 'bump_epoch' && !hasEmergencyPauseInTargetNonce && !hasKyberInTargetNonce)
              || (action.kind === 'invalidate_orders' && !hasEmergencyPauseInTargetNonce && !hasKyberInTargetNonce && !hasBumpEpochInTargetNonce)
              || (action.kind === 'advance_kyber_nonce' && !hasEmergencyPauseInTargetNonce && !hasCowInTargetNonce)
              || (action.kind === 'cancel_kyber_orders' && !hasEmergencyPauseInTargetNonce && !hasCowInTargetNonce && !hasAdvanceKyberInTargetNonce);
            const lowerNonces = sortedUniqueNonces.slice(0, -1);
            const allLowerNoncesBypassed = lowerNonces.length === 0 || (
              bypass.latestNonce !== null
              && lowerNonces.every(n => {
                const grp = bypass.nonceGroups.get(n);
                return grp !== undefined
                  && !grp.hasError
                  && grp.tipConfirmedCount === 1
                  && grp.canonicalReceiptCount === 1
                  && bypass.latestNonce! > BigInt(n);
              })
            );
            // R3 P0：进入同 nonce 高 Gas RBF 前强断言 latestNonce 未越过目标 nonce 且组内尚无 >=1 确认规范回执，严禁向已消耗死 nonce 广播 RBF
            const rbfNonceStillOpen = lowerNonces.length === 0
              ? (bypass.latestNonce === null || bypass.latestNonce <= BigInt(targetRbfNonce))
              : (bypass.latestNonce !== null && targetNonceGroup !== undefined && bypass.latestNonce <= BigInt(targetRbfNonce));
            const rbfNoTipReceipt = !(targetNonceGroup?.hasAnyTipReceipt) && !(targetNonceGroup?.hasCandidateReceipt);
            if (
              rbfEligibleAction && !options.scopedCowCancel
              && allSameOpAndVault
              && targetRbfNonce >= 0
              && allLowerNoncesBypassed
              && rbfPriorityAllowed
              && rbfNonceStillOpen
              && rbfNoTipReceipt
              && this.store.canRbfVaultNonce(opAddr, targetRbfNonce)
            ) {
              let maxPrevFee = 0n;
              let maxPrevTip = 0n;
              for (const tx of targetNonceTxs) {
                const f = BigInt(tx.maxFeePerGas);
                const p = BigInt(tx.maxPriorityFeePerGas);
                if (f > maxPrevFee) maxPrevFee = f;
                if (p > maxPrevTip) maxPrevTip = p;
              }
              const bump125 = (v: bigint): bigint => (v * 125n + 99n) / 100n;
              rbfOverride = {
                nonce: targetRbfNonce,
                minMaxFeePerGas: bump125(maxPrevFee),
                minPriorityFeePerGas: bump125(maxPrevTip),
              };
              if (lowerNonces.length > 0) {
                const excluded: string[] = [];
                for (const n of lowerNonces) {
                  for (const tx of bypass.nonceGroups.get(n)!.txs) excluded.push(lower(tx.txHash));
                }
                for (const tx of targetNonceTxs) excluded.push(lower(tx.txHash));
                excludeVaultTxHashes = excluded;
              } else {
                excludeVaultTxHashes = pendingForOp.map(tx => lower(tx.txHash));
              }
              this.log(
                lowerNonces.length > 0
                  ? `在途 Vault 交易（低 nonce [${lowerNonces.join(',')}] 均已 >=2 确认，最高 nonce=${targetRbfNonce} 尚未落块）不满足整体绕过条件（${bypass.reason ?? '未落块'}），改用同 nonce 高 Gas RBF 升级发出 ${action.kind}`
                  : `在途 Vault 交易（nonce=${targetRbfNonce}）暂不满足 >=2 确认绕过条件（${bypass.reason ?? '未落块'}），改用同 nonce 高 Gas RBF 升级发出 ${action.kind}`,
              );
            } else {
              let detail = bypass.reason ?? '已有在途 Vault 交易尚无 >=2 链尖确认或 nonce 未前进';
              if (
                targetRbfNonce >= 0
                && bypass.latestNonce !== null
                && bypass.latestNonce > BigInt(targetRbfNonce)
                && !detail.includes('确认')
              ) {
                detail = `${detail}；Operator 链上最新 nonce（${bypass.latestNonce}）已消耗 nonce ${targetRbfNonce}，等待下一块达到 >=2 确认，禁止向已消耗 nonce 广播 RBF`;
              }
              this.reportEmergencyVaultTxBlocked(action.kind, detail, action.kind === 'emergency_pause' || Boolean(options.urgentGas));
              const err = new ContractError(
                409,
                'vault_tx_pending',
                `${detail}。需立即急停时，请在钱包页生成 pause() 调用并由冷 Owner 的独立账户提交，在途原哈希继续核对`,
              );
              if (options.throwOnError) throw err;
              return { tx: null, error: err.message, errorCode: err.code };
            }
          }
        } else {
          const err = new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易等待确认');
          if (options.throwOnError) throw err;
          return { tx: null, error: err.message, errorCode: err.code };
        }
      }

      let plan;
      try {
        plan = await planVaultOperatorTx(rpc, vaultAddr, opAddr, expectedCodeHash, action, {
          urgentGas: rbfOverride ? true : options.urgentGas,
          overrideNonce: rbfOverride?.nonce,
          minMaxFeePerGas: rbfOverride?.minMaxFeePerGas,
          minPriorityFeePerGas: rbfOverride?.minPriorityFeePerGas,
        });
      } catch (error) {
        const errorCode = error instanceof ContractError ? error.code : undefined;
        if (options.throwOnError) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(502, 'rpc_failed', `估算 Vault 链上交易失败：${sanitizeExecError(error)}`);
        }
        await this.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
        return { tx: null, error: this.handleVaultTxFailure(error, action.kind), errorCode };
      }

      if (!rbfOverride && minAllowedNonce >= 0 && plan.nonce <= minAllowedNonce) {
        const detail = `计划 nonce(${plan.nonce}) 未越过在途 Vault 交易最高 nonce(${minAllowedNonce})，疑似链尖回退，已拒绝重用 nonce`;
        this.reportEmergencyVaultTxBlocked(action.kind, detail, true);
        const err = new ContractError(409, 'vault_tx_pending', detail);
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message, errorCode: err.code };
      }

      let signed: ReturnType<typeof signVaultOperatorTx>;
      let rec: ApyxVaultTxRecord;
      try {
        await this.checkWalletNonceBeforeSigning(
          rpc,
          opAddr,
          plan.nonce,
          undefined,
          excludeVaultTxHashes.length > 0 ? { excludeVaultTxHashes } : undefined,
        );
        if (this.vaultAddress() !== vaultAddr || this.operatorAddress() !== opAddr || options.signal.aborted) {
          throw new ContractError(409, 'wallet_changed', '原 Vault、Operator 或运行状态已变化');
        }
        if (options.scopedCowCancel && action.kind === 'invalidate_orders') {
          const nowSec = Math.floor(this.now() / 1000);
          const pending = this.pendingVaultCancelUids(vaultAddr);
          if (pending === null || action.orderUids.some(uid => {
            const row = this.store.getCowOrder(uid);
            return !row || row.status !== 'canceling' || row.cancelRequestedAt !== null || !canCancelProvisionalState(row, nowSec) || pending.has(uid);
          })) return { tx: null, error: '等待 nonce 或估算 Gas 期间撤单目标状态已变化，下次只处理仍有效的 UID' };
        }
        signed = signVaultOperatorTx(plan, walletOperatorPrivateKey(this.requireActiveWalletOnDisk()));
        const t = this.now();
        rec = {
          txHash: signed.hash,
          vaultAddress: vaultAddr,
          operatorAddress: opAddr,
          kind: signed.kind,
          orderUids: signed.orderUids,
          kyberOrdersJson: signed.kyberOrdersJson ?? null,
          nonce: signed.nonce,
          gasLimit: signed.gasLimit,
          maxFeePerGas: signed.maxFeePerGas,
          maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
          worstFeeWei: signed.worstFeeWei,
          status: 'prepared',
          blockNumber: null,
          blockHash: null,
          createdAt: t,
          updatedAt: t,
          error: options.reason,
        };
        // L095 / L212：链上广播前先落盘 prepared（包含 nonce 冲突保护，遵循 options.throwOnError）
        this.store.tx(() => {
          this.store.insertVaultTx(rec, true);
        });
        this.store.beginWalletBroadcast('vault', rec.txHash);
      } catch (error) {
        if (options.throwOnError) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(502, 'rpc_failed', `签署 Vault 链上交易前校验失败：${sanitizeExecError(error)}`);
        }
        return { tx: null, error: sanitizeExecError(error) };
      }

      try {
        const res = await broadcastSignedTransaction(rpc, signed);
        if (res.outcome === 'rejected') {
          const cleanReason = sanitizeExecError(res.reason, 160);
          const rejectedRec: ApyxVaultTxRecord = { ...rec, status: 'rejected', updatedAt: this.now(), error: cleanReason };
          this.store.updateVaultTx(rejectedRec);
          if (options.throwOnError) {
            throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝 Vault 链上交易：${cleanReason}`);
          }
          await this.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
          return {
            tx: rejectedRec,
            broadcastOutcome: 'rejected',
            error: this.handleVaultTxFailure(new ContractError(502, 'tx_rejected', cleanReason), signed.kind),
          };
        }
        options.markDispatched?.();
        const isUnknown = res.outcome === 'unknown';
        const unknownReason = isUnknown ? sanitizeExecError(res.reason) : undefined;
        const sentRec: ApyxVaultTxRecord = {
          ...rec,
          status: 'sent',
          updatedAt: this.now(),
          error: isUnknown ? `广播结果待核对：${unknownReason}` : options.reason,
        };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec, broadcastOutcome: isUnknown ? 'unknown' : 'sent', ...(unknownReason ? { error: unknownReason } : {}) };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        options.markDispatched?.();
        const unknownReason = sanitizeExecError(error);
        const sentRec: ApyxVaultTxRecord = {
          ...rec,
          status: 'sent',
          updatedAt: this.now(),
          error: `广播结果待核对：${unknownReason}`,
        };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec, broadcastOutcome: 'unknown', error: unknownReason };
      }
    });
  }

  // ---- 后台循环与单步执行 ----

  async loop(context: ApyxExecLoopContext): Promise<void> {
    while (!context.stopped() && !this.loopStopCtrl.signal.aborted && !this.closed) {
      const started = this.now();
      try {
        await this.tick(this.ioStopCtrl.signal);
      } catch (error) {
        if (!this.loopStopCtrl.signal.aborted && !this.ioStopCtrl.signal.aborted) {
          this.log(`执行轮次异常：${sanitizeExecError(error)}`);
        }
      }
      if (context.stopped() || this.loopStopCtrl.signal.aborted || this.closed) break;
      const interval = this.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS;
      const elapsed = Math.max(0, this.now() - started);
      const delay = Math.max(1_000, interval - elapsed);
      await this.sleep(delay, this.loopStopCtrl.signal);
    }
  }

  tick(signal: AbortSignal = this.ioStopCtrl.signal): Promise<void> {
    if (this.rotatingOperator) return Promise.resolve();
    if (this.tickInflight) return this.tickInflight;
    const work = this.runTick(signal).finally(() => {
      if (this.tickInflight === work) this.tickInflight = null;
    });
    this.tickInflight = work;
    return work;
  }

  private computeAnchorForSnapshot(
    snap: ApyxSnapshotView,
    strcLiveUsd: number | null,
    minCappedCr: number,
    nowMs: number,
    liveFromBinanceConnector: boolean,
  ): ConservativeAnchorResult {
    const refUsd = anchorStrcRef(snap.protocol, liveFromBinanceConnector, snap.strc.primaryVenue);
    const sameCrRound = Boolean(
      snap.protocol.cappedCrRoundId
      && this.lastSeenCrRoundId === snap.protocol.cappedCrRoundId,
    );
    return computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      cappedCrUpdatedAt: snap.protocol.cappedCrUpdatedAt,
      strcRefUsd: refUsd,
      strcRefSource: refUsd !== null ? snap.protocol.strcRefSource : null,
      strcOracleUpdatedAt: snap.protocol.strcOracleUpdatedAt,
      strcLiveUsd,
      minCappedCr,
      nowMs,
      strcPriceAtCrUpdate: sameCrRound ? this.lastCrStrcPrice : null,
    });
  }

  private async runTick(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed || this.draining) return;
    const tickNow = this.now();
    this.lastTickAt = tickNow;
    this.scheduleLegacyReceipts(signal);

    // 0. 周期刷新运行态 runtime_intent.updatedAt 心跳（防止长驻进程 OOM 崩溃后因初始 updatedAt 过久被误判停机超期）
    if ((this.status === 'running' || this.status === 'paused') && tickNow - this.lastRuntimeIntentHeartbeatAt >= RUNTIME_INTENT_HEARTBEAT_MS) {
      try {
        this.persistRuntimeIntent(this.status);
      } catch (err) {
        this.log(`刷新 runtime_intent 心跳失败：${sanitizeExecError(err)}`);
      }
    }

    // 1. 首次冷启动恢复
    const recovering = !this.bootRecovered;
    if (recovering) {
      await this.recoverOnBoot(signal);
      if (signal.aborted || this.closed) return;
    } else if (this.hedger.configured() && this.hedger.activeInFlightCount() === 0 && tickNow >= this.nextHedgeRecheckAt) {
      this.nextHedgeRecheckAt = tickNow + UNSETTLED_HEDGE_RECHECK_MS;
      if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) await this.hedger.recoverUnsettledHedges(signal);
      for (const pos of this.store.listActivePositions('live')) {
        if (signal.aborted || this.closed) return;
        if (pos.status === 'attention' && this.store.hasManualShortClose(pos)) this.tryFinalizePosition(pos.id, true);
        else if (this.store.getMeta('strc_peer_wait:' + pos.id) && (pos.status === 'hedging' || pos.status === 'unwinding' || pos.status === 'hedged')) {
          await this.recoverConfirmedExposure(pos, signal);
        }
      }
      if (signal.aborted || this.closed) return;
    }

    // 2. 刷新热钱包/Vault 主网状态与在途链上交易回执
    let vaultFilledBuyTiers = new Set<number>();
    if (this.wallet) {
      if (this.store.listPendingApproveTxs().length > 0) {
        await this.reconcilePendingApproves(signal);
      }
      if (this.store.listPendingVaultTxs().length > 0) {
        vaultFilledBuyTiers = await this.reconcilePendingVaultTxs(signal);
      }
      if (!recovering) await this.retryUidOnlyCowCancels(signal);
      const pollIntervalMs = this.walletPollIntervalMs();
      if (this.lastWalletPollAt === 0 || this.now() - this.lastWalletPollAt >= pollIntervalMs) {
        await this.refreshWalletOnchainState(signal, false);
      }
    }

    // 3. 记录 STRC 样本与检查 CR 跳变
    const snap = this.getMonitorSnapshot();
    const strcLive = await this.sampleStrcPrice(snap, signal);
    const cfg = this.configState.config;

    // 4. 始终跟踪所有未终态 CoW 与 KyberSwap DSLO 订单（即使处于 paused / stopped / halted 也防漏晚成交与重组回滚！）
    const trackingRes = await this.reconcileTrackingCowOrders(snap, signal);
    if (signal.aborted || this.closed) return;
    const tickAnchorForPoll = this.computeAnchorForSnapshot(
      snap,
      strcLive.price,
      cfg.minCappedCr,
      this.now(),
      strcLive.source === 'binance_connector',
    );
    const kyberPollRes = await this.kyberChannel.pollOrdersAndFills(this.kyberHost(), {
      cfg,
      effectiveHedgeRatio: this.effectiveHedgeRatioForSnapshot(snap, cfg, tickAnchorForPoll.liveEstimatedCr),
      strcLivePrice: strcLive.price,
      strcRules: this.hedger.lastRules(),
      signal,
    });

    // L049 / L054：待本轮全部实盘成交的对冲/平空推进完成后统一强刷 1 次钱包状态，并跨拍保留尚未被区块高度覆盖的实盘买单成交证明
    const epochNow = this.walletEpoch;
    const hadUnverifiedBeforeRefresh = this.currentUnverifiedBuyFills(epochNow).length > 0;
    const needsPostFillRefresh = trackingRes.hadAnyLiveFill || kyberPollRes.filledCount > 0 || hadUnverifiedBeforeRefresh;
    let postFillRefreshFailed = false;
    if (needsPostFillRefresh && this.wallet && !signal.aborted && !this.closed && !this.draining) {
      const refreshed = await this.refreshWalletOnchainState(signal, true);
      postFillRefreshFailed = refreshed === null || this.onchainWalletError !== null;
      if (postFillRefreshFailed) {
        const previous = this.wallet?.mode === 'vault' ? this.getVaultReadHistory(this.wallet)?.budget : null;
        this.pruneVerifiedLiveBuyFills(epochNow, this.onchainWallet ?? previous ?? null, false);
      }
    }

    // 4.5 重启自动恢复：在 boot 与晚成交核对之后执行，串行过 lifecycleQueue 并受 controlEpoch / walletEpoch 保护
    if (this.pendingAutoResume && !this.draining && !this.closed && !signal.aborted) {
      const prevStatus = this.status;
      const prevMode = this.mode;
      await this.tryAutoResume(signal);
      // P0-2（L091/L100）：切入运行/暂停态后本拍立刻退出，交由下一高频拍按新模式重新采集 snap/cfg/Binance 盘口，杜绝恢复前 observe 公开价渗漏
      if (this.status !== prevStatus || this.mode !== prevMode) return;
    }
    if (this.mode === 'live' && !this.bootRecovered) return;

    const remainingUnverified = this.currentUnverifiedBuyFills(this.walletEpoch);
    const unverifiedUsdcRaw = remainingUnverified.reduce((acc, f) => acc + f.usdcRaw, 0n);
    const combinedFilledBuyTiers = new Set<number>(vaultFilledBuyTiers);
    for (const tierIdx of trackingRes.filledBuyTiers) combinedFilledBuyTiers.add(tierIdx);
    for (const fill of remainingUnverified) {
      if (fill.tierIndex !== null) combinedFilledBuyTiers.add(fill.tierIndex);
    }
    let postFill: PostFillWalletGuard = {
      filledBuyTiers: combinedFilledBuyTiers,
      erroredBuyTiers: trackingRes.erroredBuyTiers,
      conservativeUsdcBalRaw: null,
      conservativeUsdcAllowRaw: null,
      blockNewPlacements: false,
    };
    if (unverifiedUsdcRaw > 0n || (needsPostFillRefresh && (postFillRefreshFailed || this.onchainWalletError !== null))) {
      const previous = postFillRefreshFailed && epochNow === this.walletEpoch && this.wallet?.mode === 'vault'
        ? this.getVaultReadHistory(this.wallet)?.budget : null;
      const latestOnchain = this.onchainWallet ?? previous;
      const baseBalRaw = latestOnchain ? BigInt(latestOnchain.usdcBalanceRaw) : 0n;
      const baseAllowRaw = latestOnchain ? BigInt(latestOnchain.usdcAllowanceRaw) : 0n;
      const conservativeUsdcBalRaw = unverifiedUsdcRaw > 0n
        ? (baseBalRaw > unverifiedUsdcRaw ? baseBalRaw - unverifiedUsdcRaw : 0n)
        : null;
      const finiteAllow = baseAllowRaw < (1n << 200n);
      const conservativeUsdcAllowRaw = unverifiedUsdcRaw > 0n && finiteAllow
        ? (baseAllowRaw > unverifiedUsdcRaw ? baseAllowRaw - unverifiedUsdcRaw : 0n)
        : null;
      postFill = {
        filledBuyTiers: combinedFilledBuyTiers,
        erroredBuyTiers: trackingRes.erroredBuyTiers,
        conservativeUsdcBalRaw,
        conservativeUsdcAllowRaw,
        blockNewPlacements: true,
        budgetOnlyWallet: previous ?? undefined,
      };
    }

    // 5. running / paused 自动推进退出卖单与平空；halted 绝不发新卖单，但允许继续平清 apxUSD 已卖清仓位的残余裸空（L084 减险）
    if (!this.draining) {
      if (this.status === 'running' || this.status === 'paused') {
        await this.evaluateExitPositions(snap, strcLive.binanceBook, signal, false);
      } else if (this.status === 'halted') {
        await this.evaluateExitPositions(snap, strcLive.binanceBook, signal, true);
      }
    }

    // 6. 若未处于 running，不挂新单；记录控制代次与会话编号防止与 pause/stop/emergencyCancel 竞态
    if (this.status !== 'running' || this.draining || this.loopStopCtrl.signal.aborted) return;
    const tickEpoch = this.controlEpoch;
    const tickSessionId = this.sessionId;
    const hedgeVersion = this.hedger.executionVersion();

    // 7. 实盘风控检查与熔断
    if (await this.checkRiskAndMaybeHalt(snap, strcLive, cfg, signal, postFill.budgetOnlyWallet)) {
      await this.cancelAllActiveBuyOrders(this.blockReason ?? this.haltReason ?? '风控拦截', signal);
      return;
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;

    // 8. 实盘 L205 同账户隔离实时核验
    if (this.mode === 'live') {
      await this.refreshL205Status(signal, false);
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
      if (this.l205BlockedReason) {
        this.blockReason = this.l205BlockedReason;
        await this.cancelAllActiveBuyOrders(this.l205BlockedReason, signal);
        return;
      }
    }

    // 9. 保守实时锚计算与梯度挂单同步（v0.203.1 CR 时刻基准 + P0-5 7天陈旧上限与异步错位校验）
    const anchor = this.computeAnchorForSnapshot(
      snap,
      strcLive.price,
      cfg.minCappedCr,
      this.now(),
      strcLive.source === 'binance_connector',
    );
    if (!anchor.ok || anchor.anchorCr === null) {
      this.blockReason = anchor.reason ?? '定价锚不可用';
      await this.cancelAllActiveBuyOrders(this.blockReason, signal);
      return;
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    this.blockReason = null;
    await this.syncBuyLadder(anchor, snap, strcLive.price, strcLive.source, signal, tickEpoch, tickSessionId, hedgeVersion, cfg, postFill);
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
          this.blockAutoResume(intent, `重启自动恢复重试超限（已重试 ${pending.attempts} 次）：${reason}`, pending.attempts);
          return;
        }
        const delay = this.autoResumeBackoffMs[Math.min(pending.attempts - 1, this.autoResumeBackoffMs.length - 1)]!;
        pending.nextAttemptAt = nowMs + delay;
        this.autoResumeView = {
          state: 'pending',
          targetStatus: intent.desiredStatus,
          targetMode: intent.mode,
          message: `等待重启自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}（第 ${pending.attempts} 次核验未就绪，稍后自动重试）`,
          at: nowMs,
          attempts: pending.attempts,
          lastError: reason,
        };
      };

      if (this.haltReason !== null) {
        failDeterministic(`存在未清除的熔断停机原因：${this.haltReason}`);
        return;
      }
      if (intent.configRevision !== this.configState.revision) {
        failDeterministic(`等待恢复期间参数版本已变更（原 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
        return;
      }

      let resumeClaimToken: symbol | null = null;
      let resumeClaimAccountKey: string | null = null;
      let resumeClaimCommitted = false;
      try {
        if (intent.mode === 'live') {
          const attemptCtrl = new AbortController();
          this.autoResumeAttemptCtrl = attemptCtrl;
          try {
            // #14 P3-3：bootSignal 与 preflightSignal 解耦，避免 recoverOnBoot 耗时耗尽后续钱包/Binance/L205 预检超时预算
            const bootSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
            if (!this.bootRecovered) {
              await this.recoverOnBoot(bootSignal);
              if (this.haltReason !== null) return;
              if (!stillValid()) return;
              if (!this.bootRecovered) {
                deferTransient(this.bootRecoveryError ?? '冷启动核对尚未完成');
                return;
              }
            }
            const preflightSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);

            if (!this.wallet || this.walletError) {
              failDeterministic(`热钱包不可用或已移除：${this.walletError ?? '未录入'}`);
              return;
            }
            try {
              this.verifyDiskWalletForLive();
            } catch (err) {
              if (this.autoResumeView.state !== 'blocked') {
                this.blockAutoResume(intent, err instanceof Error ? err.message : '磁盘热钱包校验失败（L207）', pending.attempts + 1);
              }
              return;
            }
            if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
              failDeterministic('热钱包或 Vault 金库身份已变更，已拒绝自动恢复实盘');
              return;
            }
            if (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== intent.binanceAccountKey) {
              failDeterministic('Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
              return;
            }

            // P1-7：自动恢复异步预检前同步登记进程级 L205 占号锁，消除并发 tryAutoResume/start TOCTOU
            const resumeKey = hedgeAccountKey(this.binanceBinding);
            const resumeQuotaUsd = this.configState.config.maxTotalUsdc * this.configState.config.hedgeRatio;
            if (this.l205Coordinator && resumeKey) {
              const claim = this.l205Coordinator.beginActivation(
                'cow',
                resumeKey,
                this.l205ExternalChecks(),
                Number.isFinite(resumeQuotaUsd) && resumeQuotaUsd > 0 ? resumeQuotaUsd : null,
              );
              if (!claim.ok) {
                this.l205BlockedReason = claim.reason;
                failDeterministic(claim.reason);
                return;
              }
              resumeClaimToken = claim.token;
              resumeClaimAccountKey = resumeKey;
            }

            const activeLivePos = this.store.listActivePositions('live');
            const hasActiveLivePos = activeLivePos.length > 0;
            const attention = activeLivePos.filter(p => p.status === 'attention');
            if (attention.length > 0) {
              failDeterministic(`存在 ${attention.length} 笔待人工核对的异常持仓，已拒绝自动恢复实盘`);
              return;
            }
            if (this.store.hasAttentionKyberOrder('live')) {
              failDeterministic('存在待人工核对的异常 KyberSwap 挂单，已拒绝自动恢复实盘');
              return;
            }
            const activeLiveKyber = this.store.listActiveKyberOrders('live');
            const modeNow = this.walletMode();
            const tradeAddr = this.tradingAddress();
            if (modeNow && tradeAddr) {
              const foreignPos = activeLivePos.filter(p => p.walletMode !== modeNow || p.tradingAddress?.toLowerCase() !== tradeAddr);
              if (foreignPos.length > 0) {
                failDeterministic(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓`);
                return;
              }
              const foreignOrders = this.store.listTrackingCowOrders('live').filter(o => o.walletMode !== modeNow || lower(o.owner) !== tradeAddr);
              if (foreignOrders.length > 0) {
                failDeterministic(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单`);
                return;
              }
              const foreignKyberOrders = activeLiveKyber.filter(
                o => o.walletMode !== modeNow
                  || lower(o.owner) !== tradeAddr
                  || (o.vaultAddress !== null && lower(o.vaultAddress) !== tradeAddr),
              );
              if (foreignKyberOrders.length > 0) {
                failDeterministic(`存在 ${foreignKyberOrders.length} 笔属于其他交易钱包的未结实盘 Kyber 挂单`);
                return;
              }
            }
            const key = hedgeAccountKey(this.binanceBinding);
            if (activeLivePos.some(pos => !key || pos.binanceAccountKey !== key)) {
              failDeterministic('未结持仓的原 Binance 账户缺失或与当前配置不符');
              return;
            }
            if (this.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && (!key || o.binanceAccountKey !== key))) {
              failDeterministic('未结 CoW 买单的原 Binance 对冲账户缺失或与当前配置不符');
              return;
            }
            if (activeLiveKyber.some(o => o.side === 'buy' && (!key || o.binanceAccountKey !== key))) {
              failDeterministic('未结 KyberSwap 买单的原 Binance 对冲账户缺失或与当前配置不符');
              return;
            }
            if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
              deferTransient('仍有在途 STRC 对冲委托尚未结清');
              return;
            }

            const beforeAppliedSeq = this.walletPollAppliedSeq;
            const walletState = await this.refreshWalletOnchainState(preflightSignal, true);
            if (this.haltReason !== null) return;
            if (!stillValid()) return;
            if ((!walletState && this.walletPollAppliedSeq <= beforeAppliedSeq) || !this.onchainWallet || this.onchainWalletError) {
              deferTransient(`无法核对以太坊主网钱包状态：${this.onchainWalletError ?? '节点不可用'}`);
              return;
            }

            if (this.wallet.mode === 'vault') {
              const pendingUnlocated = this.store.unlocatedDeploys(walletOperatorAddress(this.wallet), 1)[0];
              if (pendingUnlocated) {
                failDeterministic(`旧金库部署 ${pendingUnlocated.txHash} 的原发送者或 nonce 尚待核实，请核验后再手动启动实盘`);
                return;
              }
              const v = this.onchainVault;
              if (!v) {
                deferTransient('尚未读到通用金库合约链上状态');
                return;
              }
              if (!v.codeVerified && !v.codeHashMismatch && !v.codeMissing && !v.stateReadUnauthorized && Boolean(v.error)) {
                deferTransient(v.error!);
                return;
              }
              const vIssue = vaultIdentityError(v, walletExpectedOwner(this.wallet));
              if (vIssue) {
                if (vIssue.status === 502) {
                  deferTransient(vIssue.message);
                  return;
                }
                failDeterministic(vIssue.message);
                return;
              }
              if (v.error) {
                deferTransient(`读取通用金库状态失败：${v.error}`);
                return;
              }
              if (v.paused !== false) {
                failDeterministic('金库当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
                return;
              }
              if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
                failDeterministic('金库 orderEpoch 无效（须 > 0）');
                return;
              }
              if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) {
                failDeterministic('金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单');
                return;
              }
              if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
                failDeterministic(`金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`);
                return;
              }
              if (this.configState.config.orderTtlSec > v.maxOrderDuration) {
                failDeterministic(`配置 orderTtlSec（${this.configState.config.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
                return;
              }
              if (this.configState.config.kyberEnabled && this.configState.config.kyberSharePct > 0) {
                if (!this.isVaultKyberGuardValid(v)) {
                  failDeterministic('已启用 KyberSwap DSLO 通道，但当前绑定的金库不是支持 DSLO 的 v3 金库或协议护栏不匹配');
                  return;
                }
              }
              if (this.configState.config.apyUsdEnabled) {
                if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || lower(v.secondaryBaseToken ?? '') !== lower(APYX_CONTRACTS.apyUsd)) {
                  failDeterministic('已启用 apyUSD/USDC 接针，但当前金库未配置 apyUSD 次标的（需升级至 v3 金库）');
                  return;
                }
                if (!v.secondaryMaxBuyPriceRaw || BigInt(v.secondaryMaxBuyPriceRaw) <= 0n) {
                  failDeterministic('已启用 apyUSD/USDC 接针，但金库 secondaryMaxBuyPrice 为 0（需由冷钱包 Owner 配置）');
                  return;
                }
              }
            } else if (this.configState.config.kyberEnabled && this.configState.config.kyberSharePct > 0) {
              failDeterministic('已启用 KyberSwap DSLO 通道，但当前未绑定支持 DSLO 的 v3 通用金库');
              return;
            }

            try {
              await this.hedger.readRules(preflightSignal, true);
              await this.hedger.readBook(preflightSignal, this.configState.config.maxStrcStaleSec * 1000);
            } catch (error) {
              if (!stillValid()) return;
              deferTransient(`Binance STRCUSDT 预检失败：${sanitizeExecError(error)}`);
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

            // P0-1：显式按 intent.mode 查当日已实现亏损，禁止误读重启默认 observe 账本
            const dailyLoss = this.dailyLossReason(this.now(), this.configState.config, intent.mode);
            if (dailyLoss) {
              failDeterministic(dailyLoss);
              return;
            }

            // P1-1 + #14 P3-3：存在活跃实盘持仓时允许恢复 running（保障自动退出与平空保护）；
            // 无活跃持仓时额外预检 cappedCr / 保守锚（CR 跌破安全下限确定性阻断，预言机暂不可用瞬态退避）以及确定性资金/授权/Gas 缺口。
            if (intent.desiredStatus === 'running' && !hasActiveLivePos) {
              const cfg = this.configState.config;
              const snap = this.getMonitorSnapshot();
              if (snap.protocol.cappedCr !== null && snap.protocol.cappedCr < cfg.minCappedCr) {
                failDeterministic(`链上 Capped CR（${snap.protocol.cappedCr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}，拒绝自动恢复实盘`);
                return;
              }
              const snapAttempted = snap.sources.rpc.at !== null
                || snap.protocol.cappedCr !== null
                || (snap.sources.rpc.error !== null && snap.sources.rpc.error !== '尚未采集');
              if (snapAttempted) {
                if (!snap.sources.rpc.ok || snap.protocol.cappedCr === null) {
                  deferTransient('以太坊主网监控快照或 Capped CR 预言机尚未就绪');
                  return;
                }
                const bookNow = this.hedger.lastBook();
                const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : null;
                const anchorPre = this.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, this.now(), bookNow !== null);
                if (!anchorPre.ok || anchorPre.anchorCr === null) {
                  deferTransient(anchorPre.reason ?? 'Capped CR 保守锚预检未就绪');
                  return;
                }
              }
              const gasIssues = this.buyGasBlockers(this.onchainWallet, modeNow, cfg.minEthGas);
              if (gasIssues.length > 0) {
                failDeterministic(gasIssues[0]!);
                return;
              }
              const usdcRaw = BigInt(this.onchainWallet.usdcBalanceRaw);
              const cowAllowRaw = BigInt(this.onchainWallet.usdcAllowanceRaw);
              const kyberAllowRaw = BigInt(this.onchainWallet.kyberUsdcAllowanceRaw ?? '0');
              const usdc = scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 2);
              const allowUsdc = scaleBigInt(cowAllowRaw, APYX_DECIMALS.usdc, 2);
              const kyberAllowUsdc = scaleBigInt(kyberAllowRaw, APYX_DECIMALS.usdc, 2);
              const tierReq = this.computeMinBuyTierRequirements(cfg);
              const fundPrefix = modeNow === 'vault' ? 'Vault 金库' : '热钱包';
              if (tierReq.hasEnabledTier && usdcRaw < tierReq.minCombinedRaw) {
                failDeterministic(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCombinedUsdc}`);
                return;
              }
              if (tierReq.minCowUsdc > 0 && cowAllowRaw < tierReq.minCowRaw) {
                failDeterministic(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCowUsdc.toFixed(2)}`);
                return;
              }
              if (tierReq.minKyberUsdc > 0) {
                if (modeNow !== 'vault') {
                  failDeterministic('已启用 KyberSwap DSLO 通道，但当前未绑定支持 DSLO 的 v3 通用金库');
                  return;
                }
                if (kyberAllowRaw < tierReq.minKyberRaw) {
                  failDeterministic(`Vault 金库 USDC 对 KyberSwap DSLO 授权（$${kyberAllowUsdc.toFixed(2)}）低于单档 Kyber 份额 $${tierReq.minKyberUsdc.toFixed(2)}`);
                  return;
                }
              }
            }

            // P2-2（L091/L207）：全部网络 await 结束、切态落盘前同步复核磁盘钱包未被吊销并晋升同步占号锁
            try {
              this.verifyDiskWalletForLive();
            } catch (err) {
              if (this.autoResumeView.state !== 'blocked') {
                this.blockAutoResume(intent, err instanceof Error ? err.message : '磁盘热钱包校验失败（L207）', pending.attempts + 1);
              }
              return;
            }
            if (this.l205Coordinator && resumeClaimToken && resumeClaimAccountKey) {
              const commitResumeUsd = this.configState.config.maxTotalUsdc * this.configState.config.hedgeRatio;
              const committed = this.l205Coordinator.commitActivation(
                'cow',
                resumeClaimAccountKey,
                resumeClaimToken,
                this.l205ExternalChecks(),
                Number.isFinite(commitResumeUsd) && commitResumeUsd > 0 ? commitResumeUsd : null,
              );
              if (!committed.ok) {
                this.l205BlockedReason = committed.reason;
                failDeterministic(committed.reason);
                return;
              }
              this.l205ActiveToken = resumeClaimToken;
              resumeClaimCommitted = true;
            }
          } finally {
            attemptCtrl.abort();
            if (this.autoResumeAttemptCtrl === attemptCtrl) this.autoResumeAttemptCtrl = null;
          }
        }

        if (!stillValid()) {
          if (resumeClaimCommitted) this.releaseL205ActiveClaim();
          return;
        }
        this.mode = intent.mode;
        this.status = intent.desiredStatus;
        this.sessionSeq++;
        this.sessionId = `apx-s-${this.now()}-${this.sessionSeq}`;
        this.controlEpoch++;
        this.haltReason = null;
        this.blockReason = null;
        this.consecutiveCowErrors = 0;
        this.cowApiFrozenUntil = 0;
        this.cowApiFreezeReason = null;
        this.pendingAutoResume = null;
        const msg = `服务更新/重启核验通过，已自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态（继续跟踪既有持仓退出）' : '运行'}`;
        this.autoResumeView = {
          state: 'resumed',
          targetStatus: intent.desiredStatus,
          targetMode: intent.mode,
          message: msg,
          at: this.now(),
          attempts: pending.attempts + 1,
          lastError: null,
        };
        this.persistRuntimeIntent(intent.desiredStatus);
        this.onWakeFeed?.();
        this.onAlert?.('apyx-progress', `【Apyx 脱锚执行已自动恢复】${msg}`);
      } finally {
        if (!resumeClaimCommitted && this.l205Coordinator && resumeClaimToken) {
          this.l205Coordinator.releaseActivation('cow', resumeClaimToken);
        }
      }
    });
  }

  /** 冷启动核对（单飞互斥）：恢复未结 approve、Binance STRC 委托、中断中的 hedging/unwinding 持仓与远端孤儿 CoW 单。 */
  recoverOnBoot(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed || this.rotatingOperator) return Promise.resolve();
    if (this.bootRecoveryPromise) return this.bootRecoveryPromise;
    let p!: Promise<void>;
    p = (async () => {
      try {
        while (!signal.aborted && !this.closed) {
          const other = this.bootRecoveryPromise;
          if (other && other !== p) {
            const awaitedEpoch = this.walletEpoch;
            await other;
            if (this.bootRecovered || this.walletEpoch === awaitedEpoch || this.lastAttemptedRecoveryEpoch === this.walletEpoch) break;
            continue;
          }
          const epoch = this.walletEpoch;
          this.bootRecoveryPromise = p;
          await this.runRecoverOnBoot(signal, epoch);
          if (this.walletEpoch === epoch || this.bootRecovered || this.lastAttemptedRecoveryEpoch === this.walletEpoch) break;
        }
      } finally {
        if (this.bootRecoveryPromise === p) this.bootRecoveryPromise = null;
      }
    })();
    this.bootRecoveryPromise = p;
    return p;
  }

  private async runRecoverOnBoot(signal: AbortSignal, entryEpoch: number = this.walletEpoch): Promise<void> {
    const epoch = entryEpoch;
    try {
      this.scheduleUidOnlyCowCancelWake(signal);
      await this.reconcilePendingApproves(signal);
      if (epoch !== this.walletEpoch) return;
      await this.reconcilePendingVaultTxs(signal);
      if (epoch !== this.walletEpoch) return;
      await this.retryUidOnlyCowCancels(signal);
      if (epoch !== this.walletEpoch || signal.aborted) return;
      // 旧版只在仓位说明或已受理命令的哈希中保留人工决定。只接受能重建原请求的凭据。
      for (const pos of this.store.listActivePositions('live')) {
        if (pos.status !== 'attention' || this.store.hasManualShortClose(pos) || this.store.getMeta('manual_short_close:' + pos.id)) continue;
        const proven = this.store.acceptedPositionUnwinds(pos.id).some(rec => [undefined, null, rec.session_id].some(expectedSessionId =>
          hashPayload('unwind', { requestId: rec.request_id, positionId: pos.id, expectedSessionId, forceCloseShortOnly: true }) === rec.payload_hash));
        if (!proven || this.hedger.positionExecutionIssue(pos)) continue;
        this.store.rememberManualShortClose(pos);
        const pending = this.store.listUnsettledHedges().some(h => h.positionId === pos.id && h.binanceAccountKey === pos.binanceAccountKey
          && h.role === 'unwind' && h.side === 'buy' && h.reduceOnly && h.symbol === APYX_HEDGE_SYMBOL
          && ['', '（曾观测到活动挂单）'].some(detail => pos.attentionReason === `Binance 委托 ${h.clientOrderId} 有界核查未达终态${detail}，请人工核对`));
        if (pending) this.store.setMeta('manual_close_pending_reason:' + pos.id, pos.attentionReason);
      }
      const hedgeRec = await this.hedger.recoverUnsettledHedges(signal);
      this.nextHedgeRecheckAt = this.now() + UNSETTLED_HEDGE_RECHECK_MS;
      if (epoch !== this.walletEpoch) return;
      if (hedgeRec.attentionIds.length > 0) {
        await this.triggerHalt(`重启恢复发现 ${hedgeRec.attentionIds.length} 笔未结实盘 STRC 对冲异常，已转人工`);
        if (epoch !== this.walletEpoch) return;
      }

      if (this.store.hasAttentionKyberOrder('live') || this.store.hasAttentionKyberOrder('observe')) {
        this.store.ensureOrphanAttentionKyberPositions(this.now());
      }
      if (this.store.hasAttentionKyberOrder('live') && this.haltReason === null && this.pendingAutoResume?.intent.mode === 'live') {
        await this.triggerHalt('冷启动恢复发现待人工核对的异常 KyberSwap 挂单');
        if (epoch !== this.walletEpoch) return;
      }

      // 先抢救已落盘的 hedging / unwinding 实盘持仓，即使 CoW API 暂时不可达也不让裸仓滞留
      for (const pos of this.store.listActivePositions('live')) {
        if (pos.status === 'attention') continue;
        const conflict = this.store.conflictingCowFill(pos);
        if (conflict) await this.markCowAttention(conflict, '历史成交与签名 FOK 或仓位累计不一致，保留原账');
        if (epoch !== this.walletEpoch) return;
      }
      if (this.wallet) await this.reconcileArchivedCowOrders(signal);
      if (epoch !== this.walletEpoch) return;
      await this.recoverInterruptedPositions(signal);
      if (epoch !== this.walletEpoch) return;

      const walletSnap = this.wallet;
      const mode = walletSnap ? walletModeOf(walletSnap) : null;
      const opAddr = walletSnap ? walletOperatorAddress(walletSnap) : null;
      const tradeAddr = walletSnap ? walletTradingAddress(walletSnap) : null;
      if (tradeAddr && opAddr && mode && walletSnap) {
        const lastTrading = this.store.getMeta('last_trading_address') ?? this.store.getMeta('last_wallet_address');
        const lastOperator = this.store.getMeta('last_operator_address');
        const lastMode = this.store.getMeta('last_wallet_mode');
        if ((lastTrading && lastTrading !== tradeAddr) || (lastOperator && lastOperator !== opAddr) || (lastMode && lastMode !== mode)) {
          this.log(`检测到钱包配置变更（mode=${lastMode ?? '-'}->${mode}, trade=${lastTrading?.slice(0, 8) ?? '-'}->${tradeAddr.slice(0, 8)}, op=${lastOperator?.slice(0, 8) ?? '-'}->${opAddr.slice(0, 8)}），保留旧钱包历史记录`);
        }
        // 分页拉取当前交易钱包（EOA 或 Vault）在 CoW 上的全部历史订单，核对本地未结/终态冲突并撤清远端孤儿单；不可达、截尾未尽或 Vault 孤儿作废失败一律 fail-closed 阻断 live 启动
        try {
          if (mode === 'vault') {
            await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
            if (epoch !== this.walletEpoch) return;
          }
          const remoteOrders: CowRemoteOrder[] = [];
          const seenRemoteUids = new Set<string>();
          let sawPaginationEnd = false;
          let historyError: string | null = null;
          try {
            for (let page = 0; page < MAX_COW_BOOT_PAGES; page++) {
              const batch = await this.cow.listAccountOrders(
                tradeAddr,
                { limit: COW_BOOT_PAGE_SIZE, offset: page * COW_BOOT_PAGE_SIZE },
                signal,
              );
              if (epoch !== this.walletEpoch) return;
              for (const item of batch) {
                if (!seenRemoteUids.has(item.uid)) {
                  seenRemoteUids.add(item.uid);
                  remoteOrders.push(item);
                }
              }
              if (batch.length < COW_BOOT_PAGE_SIZE) {
                sawPaginationEnd = true;
                break;
              }
            }
          } catch (error) {
            historyError = sanitizeExecError(error);
          }
          if (epoch !== this.walletEpoch || signal.aborted) return;
          if (!sawPaginationEnd) {
            historyError ??= `冷启动翻页拉取 CoW 账户订单超过 ${MAX_COW_BOOT_PAGES * COW_BOOT_PAGE_SIZE} 条仍未见尾（L093）`;
            // 截尾的列表不接纳新单。此前独立落盘的 UID 仍可用单查和最终链继续核对。
            remoteOrders.length = 0;
          }

          const orphanReports = new Map<string, CowRemoteOrder>();
          const knownReports: [ApyxCowOrderRecord, CowRemoteOrder][] = [];
          const remoteStatusByUid = new Map<string, CowRemoteOrder['status']>();
          for (const remote of remoteOrders) {
            remoteStatusByUid.set(remote.uid.toLowerCase(), remote.status);
            const local = this.store.getCowOrder(remote.uid);
            if (!local && remote.owner !== tradeAddr && remote.onchainUser === tradeAddr) continue;
            if (remote.owner !== tradeAddr) throw new Error('CoW 历史订单 owner 与所查交易主体不一致');
            if (local) {
              knownReports.push([local, remote]);
            } else {
              const pair = (remote.sellToken === USDC_LOWER && (remote.buyToken === APX_LOWER || remote.buyToken === APY_LOWER))
                || ((remote.sellToken === APX_LOWER || remote.sellToken === APY_LOWER) && remote.buyToken === USDC_LOWER);
              if (pair && isKnownCowAppDataHash(remote.appDataHash)) orphanReports.set(remote.uid, remote);
            }
          }
          if (orphanReports.size) this.store.enqueueCowOrphans(tradeAddr, mode, orphanReports.keys());
          let hadLiveFill = false;
          for (const [local, remote] of knownReports) {
            if (epoch !== this.walletEpoch || signal.aborted) return;
            if (local.status === 'rejected') this.store.flagReportedRejectedCowOrder(local.orderUid);
            const fillInfo = await this.applyRemoteCowOrderState(local, remote, signal);
            if (fillInfo.isLiveFill) {
              hadLiveFill = true;
              this.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fillInfo);
            }
          }
          if (hadLiveFill && this.wallet && !signal.aborted && !this.draining) {
            await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
            if (epoch !== this.walletEpoch || signal.aborted) return;
          }

          const orphanUids: string[] = [];
          for (const { uid } of this.store.pendingCowOrphans(tradeAddr, mode, COW_ORPHAN_CHECK_BATCH)) {
            if (epoch !== this.walletEpoch || signal.aborted) return;
            this.store.rotateCowOrphan(tradeAddr, mode, uid);
            try {
              if (!this.store.getCowOrder(uid)) {
                const remote = orphanReports.get(uid) ?? await this.cow.getOrder(uid, signal);
                if (epoch !== this.walletEpoch || signal.aborted) return;
                if (!remote || remote.uid !== uid || !isKnownCowAppDataHash(remote.appDataHash)) throw new Error('缺少原 UID 的本模块签名订单');
                if (await this.recoverCowOrphan(walletSnap, remote, epoch, signal)) orphanUids.push(uid);
              }
            } catch (error) {
              if (epoch !== this.walletEpoch || signal.aborted) return;
              this.store.finishCowOrphanCheck(tradeAddr, mode, uid, sanitizeExecError(error));
              continue;
            }
            if (epoch !== this.walletEpoch || signal.aborted) return;
            this.store.finishCowOrphanCheck(tradeAddr, mode, uid, null);
          }
          if (orphanUids.length > 0) {
            if (mode === 'vault') {
              const batch = orphanUids.slice(0, VAULT_MAX_INVALIDATE_BATCH);
              const action: VaultOperatorTxAction = { kind: 'invalidate_orders', orderUids: batch };
              const res = await this.executeVaultOperatorTx(action, {
                reason: `冷启动自动作废 ${batch.length} 笔 Vault 远端孤儿 CoW 挂单`,
                signal,
                throwOnError: false,
              });
              if (epoch !== this.walletEpoch) return;
              if (!res.tx || res.tx.status === 'rejected') {
                const msg = `冷启动作废 Vault 远端孤儿挂单失败，已阻止启动实盘：${res.error ?? '未知错误'}`;
                this.log(msg);
                this.bootRecoveryError = msg;
                this.bootRecovered = false;
                return;
              }
              if (res.tx.status === 'sent' && res.broadcastOutcome !== 'unknown') {
                const ackMs = this.now();
                for (const uid of batch) {
                  const cur = this.store.getCowOrder(uid.toLowerCase());
                  if (cur && cur.status === 'canceling') {
                    this.store.updateCowOrder({ ...cur, cancelRequestedAt: ackMs, updatedAt: ackMs });
                  }
                }
              } else if (res.broadcastOutcome === 'unknown') {
                this.onAlert?.(
                  'apyx-fault',
                  `【Apyx Vault 冷启动作废广播待核对】交易 ${res.tx.txHash.slice(0, 12)}… 状态不确定（${res.error ?? 'unknown'}），继续按原哈希跟踪`,
                );
              }
              this.log(`冷启动已发出 Vault 链上作废交易（${action.kind}），覆盖 ${batch.length} 笔远端孤儿挂单`);
            } else {
              for (let i = 0; i < orphanUids.length; i += COW_MAX_BATCH_CANCEL) {
                const batch = orphanUids.slice(i, i + COW_MAX_BATCH_CANCEL);
                const signed = signCowCancellations(batch, walletOperatorPrivateKey(this.requireActiveWalletOnDisk()));
                await this.cow.cancelOrders(signed.payload, signal);
                if (epoch !== this.walletEpoch) return;
                for (const uid of batch) {
                  const cur = this.store.getCowOrder(uid);
                  if (cur?.status === 'canceling') this.store.updateCowOrder({ ...cur, cancelRequestedAt: this.now(), updatedAt: this.now() });
                }
              }
              if (epoch !== this.walletEpoch) return;
              this.log(`冷启动自动撤销 ${orphanUids.length} 笔远端孤儿 CoW 挂单`);
            }
          }
          if (epoch !== this.walletEpoch) return;
          // P1-5：仅对未过期且远端非 cancelled/expired 的未送达撤单主动补撤并参与 bootRecovered 门禁，避免已过期/终态单永久卡死冷启动
          const findUnsubmittedLiveCancels = () => {
            const checkSec = Math.floor(this.now() / 1000);
            return this.store.listTrackingCowOrders('live').filter(o => {
              if (o.walletMode !== mode || lower(o.owner) !== tradeAddr) return false;
              if (o.status !== 'canceling' || o.cancelRequestedAt !== null) return false;
              if (checkSec >= o.validTo || !canCancelProvisionalState(o, checkSec)) return false;
              const remSt = remoteStatusByUid.get(o.orderUid.toLowerCase());
              if (remSt === 'cancelled' || remSt === 'expired') return false;
              return mode === 'eoa' || !this.hasPendingVaultCancelFor(o);
            });
          };
          const toResubmit = findUnsubmittedLiveCancels();
          if (toResubmit.length > 0) {
            await this.cancelOrderBatch(toResubmit, '冷启动主动补撤未送达活单', signal, { allowAfterTipReceipt: true });
            if (epoch !== this.walletEpoch) return;
          }
          // 本地已持久化的撤单不依赖历史列表可用；缺页仍会阻止本轮启动实盘。
          if (historyError) throw new Error(historyError);
          const unsubmitted = findUnsubmittedLiveCancels();
          if (unsubmitted.length > 0) {
            const action = mode === 'vault' ? 'Vault 待撤挂单尚未送达链上作废' : 'EOA 待撤挂单尚未送达订单簿';
            const msg = `冷启动仍有 ${unsubmitted.length} 笔 ${action}，已阻止启动实盘`;
            this.log(msg);
            this.bootRecoveryError = msg;
            this.bootRecovered = false;
            return;
          }
        } catch (error) {
          if (epoch !== this.walletEpoch) return;
          const msg = `冷启动拉取 CoW 账户挂单失败，暂禁启动实盘（监控与观察模式不受影响）：${sanitizeExecError(error)}`;
          this.log(msg);
          this.bootRecoveryError = msg;
          this.bootRecovered = false;
          return;
        }
      }

      // 再次扫描，收尾由 CoW 核单新推进的持仓
      await this.recoverInterruptedPositions(signal);
      if (epoch !== this.walletEpoch) return;

      const pendingOrphan = tradeAddr && mode ? this.store.pendingCowOrphans(tradeAddr, mode, 1)[0] : null;
      if (pendingOrphan) {
        this.bootRecovered = false;
        this.bootRecoveryError = `CoW 孤儿单 ${pendingOrphan.uid.slice(0, 12)} 等待核对：${pendingOrphan.error ?? '分批核验中'}`;
        return;
      }
      const [pendingArchive] = this.wallet ? this.store.unverifiedArchivedCowOrders(1) : [];
      if (pendingArchive) {
        this.bootRecovered = false;
        this.bootRecoveryError = `旧 CoW 订单等待最终链核对（${pendingArchive.orderUid.slice(0, 12)}）：${pendingArchive.error ?? '分批核验中'}`;
        return;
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
      this.bootRecoveryError = sanitizeExecError(error);
      this.bootRecovered = false;
    } finally {
      if (epoch === this.walletEpoch) {
        this.lastAttemptedRecoveryEpoch = epoch;
      }
    }
  }

  /** 只有已核实归属、尚未成交且在有效期内的 open 单需要加入本轮撤单批次。 */
  private async recoverCowOrphan(wallet: ApyxWalletFile, remote: CowRemoteOrder, epoch: number, signal: AbortSignal): Promise<boolean> {
    const tradeAddr = walletTradingAddress(wallet), opAddr = walletOperatorAddress(wallet);
    const mode = walletModeOf(wallet), vaultAddr = walletVaultAddress(wallet);
    const isBuy = remote.sellToken === USDC_LOWER;
    const scheme = mode === 'vault' ? 'eip1271' : 'eip712';
    verifyApyxCowOrder(remote, tradeAddr, scheme);
    const nowMs = this.now();
    const sell = scaleBigInt(BigInt(remote.sellAmount), isBuy ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 6);
    const buy = scaleBigInt(BigInt(remote.buyAmount), isBuy ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc, 6);
    const rpc = this.rpcForWallet(wallet, signal);
    const fill = await this.readCowFillAt(rpc, remote.uid);
    if (epoch !== this.walletEpoch || signal.aborted) return false;
    const closedWindow = fill.coversExpiry && nowMs >= (remote.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
    const reportedFill = hasReportedCowFill(remote);
    const zeroAtExpiry = !reportedFill && closedWindow && fill.amount === 0n;
    let vaultEpoch: string | null = null;
    let approvalError: string | null = null;
    if (!zeroAtExpiry) {
      let approval;
      try { approval = apyxCowApproval(remote, walletVaultDomain(wallet) ?? undefined); }
      catch (error) { approvalError = sanitizeExecError(error); }
      if (approval) {
        const proof = await verifyCowOrphanApproval(
          rpc,
          fill.hash,
          approval,
          tradeAddr,
          opAddr,
          wallet.mode === 'vault' ? wallet.expectedOwner : undefined,
        );
        if (!proof.recognized || (!closedWindow && !proof.current && fill.amount === 0n)) approvalError = '孤儿单签名人或 Vault epoch 未获最终链确认';
        vaultEpoch = approval.epoch?.toString() ?? null;
      }
      if (approvalError && !closedWindow) throw new Error(approvalError);
    }
    if (epoch !== this.walletEpoch || signal.aborted) return false;
    const open = !approvalError && remote.status === 'open' && !reportedFill && fill.amount === 0n
      && nowMs < remote.validTo * 1000;
    const orphan: ApyxCowOrderRecord = {
      orderUid: remote.uid, mode: 'live', side: isBuy ? 'buy_apx' : 'sell_apx', tierIndex: null, positionId: null,
      baseAsset: (remote.buyToken === APY_LOWER || remote.sellToken === APY_LOWER) ? 'apyUSD' : 'apxUSD',
      owner: tradeAddr, sellToken: remote.sellToken, buyToken: remote.buyToken,
      sellAmountRaw: remote.sellAmount, buyAmountRaw: remote.buyAmount, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: isBuy ? (buy > 0 ? sell / buy : 0) : (sell > 0 ? buy / sell : 0), anchorCrAtCreate: 0,
      discountPct: null, validTo: remote.validTo, status: open ? 'canceling' : 'unknown',
      createdAt: nowMs, updatedAt: nowMs, cancelRequestedAt: null, error: '冷启动发现本地无下单意图的 CoW 孤儿单',
      walletMode: mode, vaultAddress: vaultAddr, signingScheme: scheme, operatorAddress: opAddr, vaultEpoch,
    };
    if (zeroAtExpiry) {
      this.store.tx(() => {
        if (this.store.insertCowOrder(orphan)) this.store.confirmCowArchive(orphan, 'expired', fill, nowMs);
      });
      return false;
    }
    if (!this.store.insertCowOrder(orphan)) return false;
    if (approvalError) {
      await this.markCowAttention(orphan, `最终链 filledAmount=${fill.amount}，本模块孤儿单归属待核：${approvalError}`);
    } else if (open) {
      return true;
    } else {
      await this.applyRemoteCowOrderState(orphan, remote, signal, { ...fill, walletEpoch: epoch });
    }
    return false;
  }

  private async reconcileArchivedCowOrders(signal: AbortSignal): Promise<void> {
    const epoch = this.walletEpoch;
    for (const order of this.store.unverifiedArchivedCowOrders(8)) {
      if (signal.aborted || epoch !== this.walletEpoch) return;
      try {
        verifyStoredCowUid(order);
      } catch (error) {
        await this.markCowAttention(order, sanitizeExecError(error));
        continue;
      }
      if (order.status !== 'filled') {
        if (BigInt(order.executedSellRaw) || BigInt(order.executedBuyRaw) || BigInt(order.accountedApxRaw)) {
          await this.markCowAttention(order, '历史零成交归档已有成交或记账数量，保留原账');
          continue;
        }
        if (this.now() < (order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000) {
          this.store.resumeArchivedCowOrder(order, this.now());
          continue;
        }
      }
      const fill = await this.tryReadCowFill(order, signal);
      if (!fill || signal.aborted || epoch !== this.walletEpoch) continue;
      if (order.status === 'filled') {
        const sold = BigInt(order.executedSellRaw);
        const bought = BigInt(order.executedBuyRaw);
        if (await this.verifyCowAmounts(order, fill, sold, bought, signal) && epoch === this.walletEpoch && !signal.aborted) {
          this.store.confirmCowArchive(order, 'filled', fill, this.now());
        }
      } else {
        const remote = fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT
          ? await this.cow.getOrder(order.orderUid, signal).catch(() => null) : null;
        if (remote && hasReportedCowFill(remote)) {
          const fillInfo = await this.applyRemoteCowOrderState(order, remote, signal, fill);
          if (fillInfo.isLiveFill) this.recordUnverifiedLiveBuyFill(epoch, order.tierIndex, fillInfo);
        } else {
          await this.reconcileCowWithoutDetails(order, signal, '旧库已归档，重核 GPv2 成交状态', fill);
        }
      }
    }
  }

  private async checkPositionForExecution(
    pos: ApyxPositionRecord,
    manual = false,
    options: { allowReorgUnwind?: boolean } = {},
  ): Promise<boolean> {
    const issue = this.hedger.positionExecutionIssue(pos, {
      allowReorgUnwind: options.allowReorgUnwind === true,
    });
    if (!issue) return true;
    if (issue.code !== 'position_fill_pending') {
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: issue.reason, updatedAt: this.now() });
      await this.triggerHalt(issue.reason);
    }
    if (manual) throw new ContractError(409, issue.code, issue.reason);
    return false;
  }

  private async recoverInterruptedPositions(signal: AbortSignal): Promise<void> {
    // P1-3（Kyber）：先补完已标 reorg_reverted 但孤儿空单/异常标记/停机未闭环的 Kyber 成交事件
    for (const fill of this.store.listKyberFillEventsByState('reorg_reverted')) {
      if (signal.aborted) break;
      if (!fill.positionId) continue;
      const pos = this.store.getPosition(fill.positionId);
      if (!pos || pos.status === 'closed' || !kyberHedgeBindingMatches(pos, this.vaultAddress(), hedgeAccountKey(this.binanceBinding))) continue;
      const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      if (cmp(netShort, '0') > 0) {
        await this.enqueuePositionWork(pos.id, async () => {
          const latestPos = this.store.positionForExecution(pos.id);
          if (!latestPos || latestPos.status === 'closed') return;
          if (cmp(sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty), '0') > 0) {
            await this.hedger.unwindShort(latestPos.id, this.configState.config, signal, { preferMaker: false, reorgUnwind: true });
          }
        });
      }
      const afterPos = this.store.getPosition(pos.id);
      const fullReason = afterPos?.attentionReason
        ?? `Kyber 成交 ${fill.txHash.slice(0, 12)}…#${fill.logIndex} 遭深重组否定：重启恢复补完孤儿空单平清与停机`;
      if (afterPos && afterPos.status !== 'attention' && afterPos.status !== 'closed') {
        this.store.updatePosition({ ...afterPos, status: 'attention', attentionReason: fullReason, updatedAt: this.now() });
      }
      if (this.haltReason === null || this.status !== 'halted') {
        await this.triggerHalt(fullReason);
      }
    }
    // R3 P1：先兜底扫描已归档（expired/canceled）仍残留活跃预对冲态的订单，以及已转 reorg_reverted 但关联活跃仓尚未闭环的记录
    for (const order of this.store.listProvisionalReorgRecoveryOrders()) {
      if (signal.aborted) break;
      if (order.provisionalState === 'provisional_hedging' || order.provisionalState === 'provisional_hedged') {
        await this.handleProvisionalReorgNegation(
          order,
          `重启恢复检测到已归档（${order.status}）订单残留未终结预对冲态（${order.provisionalState}）`,
          signal,
        );
        continue;
      }
      if (order.provisionalState === 'reorg_reverted' && order.positionId) {
        const pos = this.store.getPosition(order.positionId);
        if (!pos || pos.status === 'closed') continue;
        const hasOpenLiveBuys = this.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && o.status === 'open');
        const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
        const needsBuyUnwind = order.side === 'buy_apx' && cmp(netShort, '0') > 0;
        const needsCloseout = needsBuyUnwind
          || pos.status !== 'attention'
          || this.haltReason === null
          || (hasOpenLiveBuys && this.status !== 'halted');
        if (!needsCloseout) continue;
        const fullReason = pos.attentionReason
          ?? `CoW 单 ${order.orderUid.slice(0, 12)} 预确认成交遭链上深重组否定：重启恢复补完${order.side === 'buy_apx' ? '孤儿空单平清、异常标记与停机' : '卖单重组异常标记与停机'}`;
        await this.finishProvisionalReorgNegation(order, pos, fullReason, signal);
      }
    }
    const activeLive = this.store.listActivePositions('live');
    for (const snapshot of activeLive) {
      if (signal.aborted) break;
      const pos = this.store.positionForExecution(snapshot.id);
      if (pos?.status === 'attention' && this.store.hasManualShortClose(pos)) this.tryFinalizePosition(pos.id, true);
      if (!pos || pos.status === 'attention' || pos.status === 'closed') continue;
      if (pos.venue === 'kyber' && !kyberHedgeBindingMatches(pos, this.vaultAddress(), hedgeAccountKey(this.binanceBinding))) continue;
      // 旧版人工仅平空没有写下意图。实平已超出终局卖出比例且没有预平空时，剩余现货和空仓须交由人工核实。
      if ((pos.status === 'hedged' || pos.status === 'unwinding') && !isPositionApxCleared(pos)
        && units(pos.unwoundStrcQty) * BigInt(pos.apxQtyRaw) > units(pos.hedgedStrcQty) * BigInt(pos.apxSoldRaw)
        && !this.store.hasActiveProvisionalOrderForPosition(pos.id) && this.store.positionFillState(pos) === 'verified'
        && this.store.hasConfirmedSellTotal(pos)) {
        const reason = '已平 STRC 超过原仓位终局卖出比例，请核对是否有旧版人工平空中断及两侧剩余数量';
        this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
        this.onAlert?.('apyx-fault', reason);
        continue;
      }
      if (pos.status === 'provisional_hedging' || pos.status === 'provisional_hedged') {
        const provIssue = this.hedger.positionExecutionIssue(pos, { allowProvisionalHedge: true });
        if (provIssue) {
          if (provIssue.code !== 'position_fill_pending') {
            this.store.updatePosition({ ...pos, status: 'attention', attentionReason: provIssue.reason, updatedAt: this.now() });
            await this.triggerHalt(provIssue.reason);
          }
          continue;
        }
        // P1-3（Kyber）：冷启动恢复 Kyber 预对冲仓位，先核验预确认块哈希仍位于规范链上
        if (pos.venue === 'kyber') {
          const fill = (pos.sourceFillTxHash && pos.sourceFillLogIndex != null)
            ? this.store.getKyberFillEvent(pos.sourceFillTxHash, pos.sourceFillLogIndex)
            : (this.store.listProvisionalKyberFillEvents().find(f => f.positionId === pos.id) ?? null);
          if (!fill || !this.wallet) continue;
          const rpc = this.rpcForWallet(this.wallet, signal);
          if (!this.configState.config.kyberProvisionalHedgeEnabled) continue;
          try {
            const [chainReply, blockReply] = await rpc.batch([
              { method: 'eth_chainId', params: [] },
              { method: 'eth_getBlockByNumber', params: [toQuantity(fill.blockNumber), false] },
            ]);
            if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID || !blockReply?.ok) continue;
            const blk = parseApyxBlockHeader(blockReply.result);
            // 暂时离链仍可能重入。重启时仅续做规范块的预对冲，否定成交统一交给终局轮询。
            if (blk.number !== fill.blockNumber || blk.hash !== lower(fill.blockHash)) continue;
          } catch {
            continue;
          }
          if (pos.status === 'provisional_hedging') {
            await this.enqueuePositionWork(pos.id, async () => {
              const latestBefore = this.store.positionForExecution(pos.id);
              if (!latestBefore || latestBefore.status !== 'provisional_hedging') return;
              const res = await this.hedger.hedgePosition(latestBefore.id, this.configState.config, signal, { provisional: true });
              const latest = this.store.getPosition(pos.id);
              if (res.ok && latest && latest.status === 'provisional_hedging') {
                const t = this.now();
                this.store.tx(() => {
                  this.store.markKyberFillProvisionalHedged(fill.txHash, fill.logIndex, t);
                  this.store.updatePosition({ ...latest, status: 'provisional_hedged', updatedAt: t });
                });
              }
            });
          }
          continue;
        }
        const buyOrder = this.store.listTrackingCowOrders('live').find(
          o => o.side === 'buy_apx' && o.positionId === pos.id
            && (o.provisionalState === 'provisional_hedging' || o.provisionalState === 'provisional_hedged'),
        );
        if (buyOrder) {
          // 硬红线 #2(d) + P1-3：重启续跑预对冲前必须先核验原预确认块/主网规范链成交，已遭深重组否定立即平清停机，绝不盲开新裸空
          const canonStatus = await this.checkProvisionalOrderReorg(buyOrder, '冷启动恢复核验预对冲买单规范链状态', signal);
          if (canonStatus !== 'canonical') continue;
        } else if (pos.status === 'provisional_hedging') {
          continue;
        }
        if (pos.status === 'provisional_hedging') {
          await this.enqueuePositionWork(pos.id, async () => {
            const latestBefore = this.store.positionForExecution(pos.id);
            if (!latestBefore || latestBefore.status !== 'provisional_hedging') return;
            const res = await this.hedger.hedgePosition(latestBefore.id, this.configState.config, signal, { provisional: true });
            const latest = this.store.getPosition(pos.id);
            if (res.ok && latest && latest.status === 'provisional_hedging') {
              const latestOrder = this.store.listTrackingCowOrders('live').find(
                o => o.side === 'buy_apx' && o.positionId === latest.id && o.provisionalState === 'provisional_hedging',
              );
              if (latestOrder) {
                this.store.markProvisionalHedged(latestOrder.orderUid, latest.id, this.now());
              } else {
                this.store.updatePosition({ ...latest, status: 'provisional_hedged', updatedAt: this.now() });
              }
            }
          });
        }
        continue;
      }
      // P1-2：扫描关联卖单 provisional_hedging 的活跃仓位，先核验规范链再续平空并 markProvisionalHedged（纳入 positionId 互斥）
      const pendingProvSell = this.store.listTrackingCowOrders('live').find(
        o => o.side === 'sell_apx' && o.positionId === pos.id && o.provisionalState === 'provisional_hedging',
      );
      if (pendingProvSell && pendingProvSell.provisionalSellRaw != null) {
        const sellProvIssue = this.hedger.positionExecutionIssue(pos, { allowProvisionalSellUnwind: true });
        if (sellProvIssue) {
          if (sellProvIssue.code !== 'position_fill_pending') {
            this.store.updatePosition({ ...pos, status: 'attention', attentionReason: sellProvIssue.reason, updatedAt: this.now() });
            await this.triggerHalt(sellProvIssue.reason);
          }
          continue;
        }
        const canonStatus = await this.checkProvisionalOrderReorg(pendingProvSell, '冷启动恢复核验预平空卖单规范链状态', signal);
        if (canonStatus !== 'canonical') continue;
        const adlHaltReason = await this.enqueuePositionWork(pos.id, async (): Promise<string | null> => {
          const latestPos = this.store.positionForExecution(pos.id);
          const latestOrder = this.store.getCowOrder(pendingProvSell.orderUid);
          if (
            !latestPos || latestPos.status === 'closed' || latestPos.status === 'attention'
            || !latestOrder || latestOrder.provisionalState !== 'provisional_hedging' || latestOrder.provisionalSellRaw == null
          ) {
            return null;
          }
          const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            const res = await this.hedger.unwindShort(latestPos.id, this.configState.config, signal, {
              provisionalSoldApxRaw: BigInt(latestOrder.provisionalSellRaw),
              preferMaker: true,
            });
            if (res.ok) {
              this.store.markProvisionalHedged(latestOrder.orderUid, null, this.now());
            }
            if (res.adlDetected) {
              const reason = `重启恢复卖单 2 确认预平空检测到 Binance ADL 漂移（缺口 ${res.adlDeficit ?? '0'} STRC），须人工核对`;
              const after = this.store.getPosition(pos.id);
              if (after && after.status !== 'closed' && after.status !== 'attention') {
                this.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: this.now() });
              }
              this.onAlert?.('apyx-fault', `【Apyx 预平空 ADL 漂移熔断】持仓 ${pos.id.slice(0, 8)} ${reason}`);
              return reason;
            }
          } else {
            this.store.markProvisionalHedged(latestOrder.orderUid, null, this.now());
          }
          return null;
        });
        if (adlHaltReason) await this.triggerHalt(adlHaltReason);
        continue;
      }
      await this.recoverConfirmedExposure(pos, signal);
    }
  }

  private async recoverConfirmedExposure(pos: ApyxPositionRecord, signal: AbortSignal): Promise<void> {
    if (this.store.hasManualShortClose(pos) || (pos.venue === 'kyber' && !kyberHedgeBindingMatches(pos, this.vaultAddress(), hedgeAccountKey(this.binanceBinding)))
        || (this.tradingAddress() !== null && pos.tradingAddress && this.tradingAddress() !== pos.tradingAddress.toLowerCase())
        || !await this.checkPositionForExecution(pos)) return;
    if (pos.status === 'hedging') {
      await this.enqueuePositionWork(pos.id, async () => {
        const latestBefore = this.store.positionForExecution(pos.id);
        if (!latestBefore || latestBefore.status !== 'hedging') return;
        const res = await this.hedger.hedgePosition(latestBefore.id, this.configState.config, signal);
        const latest = this.store.getPosition(pos.id);
        if (res.ok && latest && latest.status === 'hedging') {
          this.store.updatePosition({ ...latest, status: 'hedged', updatedAt: this.now() });
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 重启续对冲完成】持仓 ${pos.id.slice(0, 8)} 已补齐 STRCUSDT 对冲（累计空单 ${latest.hedgedStrcQty}）`,
          );
        }
      });
    } else if ((pos.status === 'unwinding' || pos.status === 'hedged') && BigInt(pos.apxSoldRaw) > 0n) {
      await this.unwindAfterSellFill(pos, signal);
    }
  }

  private scheduleLegacyReceipts(signal: AbortSignal): void {
    if (!this.wallet || this.legacyReceiptWork) return;
    const wallet = this.wallet, epoch = this.walletEpoch;
    const rows = this.store.legacyReceipts(walletOperatorAddress(wallet), walletVaultAddress(wallet), this.now());
    if (!rows.length) return;
    const rpc = this.rpcForWallet(wallet, signal);
    const work = (async () => {
      for (const row of rows) {
        if (signal.aborted || this.draining || this.closed || this.walletEpoch !== epoch) return;
        const searches: ApyxReceiptSearches = new Map();
        searches.set(row.hash, row.search);
        const result = await checkApproveReceipt(rpc, row.sender, row.hash, row.nonce, {
          now: this.now, searches, submittedAt: row.createdAt,
          knownBlock: row.blockNumber !== null && row.blockHash ? { number: row.blockNumber, hash: row.blockHash } : undefined,
        }).catch(() => ({ state: 'pending' as const, blockNumber: null, blockHash: null, detail: '无法核实旧交易的主网身份或回执，请核对原地址、nonce 和节点' }));
        if (signal.aborted || this.draining || this.closed || this.walletEpoch !== epoch) return;
        // 只校正交易表，保留原 UID。CoW 成交/作废由 UID 跟踪处理；旧结果禁止重放交易业务回调。
        this.store.updateLegacyReceipt(row, result, searches.get(row.hash), this.now());
      }
    })().catch(error => this.log(`核对历史链上交易失败：${sanitizeExecError(error)}`)).finally(() => {
      if (this.legacyReceiptWork === work) this.legacyReceiptWork = null;
    });
    this.legacyReceiptWork = work;
  }

  private async reconcilePendingApproves(signal: AbortSignal): Promise<void> {
    if (!this.wallet) return;
    const epoch = this.walletEpoch;
    const pending = this.store.listPendingApproveTxs(walletOperatorAddress(this.wallet));
    if (pending.length === 0) return;
    const rpc = this.rpcForWallet(this.wallet, signal);
    for (const tx of pending) {
      if (signal.aborted || epoch !== this.walletEpoch) break;
      if (this.store.closeNeverBroadcast('approve', tx.txHash, this.now())) continue;
      try {
        if (!this.receiptSearches.has(tx.txHash)) this.receiptSearches.set(tx.txHash, this.store.loadPendingReceiptSearch('approve', tx.txHash));
        const res = await checkApproveReceipt(rpc, tx.owner, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt,
          searches: this.receiptSearches,
          now: this.now,
        });
        if (signal.aborted || this.closed || epoch !== this.walletEpoch) return;
        if (res.state === 'pending') this.store.savePendingReceiptSearch('approve', tx.txHash, this.receiptSearches.get(tx.txHash));
        if (res.state === 'pending' && res.detail && res.detail !== tx.error) {
          this.store.notePendingTx('approve', tx.txHash, res.detail, this.now());
        }
        if (res.state !== 'pending') {
          const changed = this.store.updateApproveTx({
            ...tx,
            status: res.state,
            blockNumber: res.blockNumber,
            blockHash: res.blockHash,
            updatedAt: this.now(),
            error: res.state === 'reverted' ? '授权交易链上回滚' : res.detail ?? null,
          }, true);
          if (changed && res.state === 'confirmed') {
            await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
          }
        }
      } catch (error) {
        this.log(`核对授权回执失败：${sanitizeExecError(error)}`);
      }
    }
  }

  private currentUnverifiedBuyFills(epoch: number = this.walletEpoch): readonly UnverifiedLiveBuyFill[] {
    if (!this.unverifiedLiveBuyFills || this.unverifiedLiveBuyFills.walletEpoch !== epoch) {
      return [];
    }
    return this.unverifiedLiveBuyFills.fills;
  }

  private recordUnverifiedLiveBuyFill(epoch: number, tierIndex: number | null, fillInfo: CowFillResult): void {
    if (fillInfo.buyUsdcRaw <= 0n || epoch !== this.walletEpoch) return;
    if (!this.unverifiedLiveBuyFills || this.unverifiedLiveBuyFills.walletEpoch !== epoch) {
      this.unverifiedLiveBuyFills = { walletEpoch: epoch, fills: [] };
    }
    this.unverifiedLiveBuyFills.fills.push({
      tierIndex,
      usdcRaw: fillInfo.buyUsdcRaw,
      blockNumber: fillInfo.blockNumber,
      observedAtPollSeq: this.walletPollAppliedSeq,
    });
  }

  private pruneVerifiedLiveBuyFills(
    epoch: number,
    onchain: ApyxOnchainWalletState | null,
    refreshSucceeded: boolean,
  ): void {
    if (!this.unverifiedLiveBuyFills || this.unverifiedLiveBuyFills.walletEpoch !== epoch) {
      if (this.unverifiedLiveBuyFills && this.unverifiedLiveBuyFills.walletEpoch !== epoch) {
        this.unverifiedLiveBuyFills = null;
      }
      return;
    }
    if (!onchain) return;
    const kept = this.unverifiedLiveBuyFills.fills.filter(f => {
      if (f.blockNumber === null) {
        return !(refreshSucceeded && this.walletPollAppliedSeq > f.observedAtPollSeq);
      }
      return refreshSucceeded
        ? onchain.blockNumber < f.blockNumber
        : onchain.blockNumber <= f.blockNumber;
    });
    this.unverifiedLiveBuyFills = kept.length > 0 ? { walletEpoch: epoch, fills: kept } : null;
  }

  private hasProvenKyberCancel(order: ApyxKyberOrderRecord): boolean {
    const maker = order.vaultAddress ?? order.owner;
    const nonce = this.store.getMeta(verifiedKyberNonceKey(maker)) ?? this.store.getMeta(verifiedKyberNonceKey(order.owner));
    return (nonce !== null && BigInt(nonce) > BigInt(order.protocolNonce))
      || this.store.hasConfirmedKyberOrderCancel(maker, order.orderHash)
      || (maker.toLowerCase() !== order.owner.toLowerCase() && this.store.hasConfirmedKyberOrderCancel(order.owner, order.orderHash))
      || this.store.getMeta(verifiedKyberCancelKey(order.orderHash)) !== null;
  }

  private async recordVaultReceipt(receipt: ApyxVaultTxRecord, rpc: RpcClient, signal: AbortSignal, epoch: number): Promise<boolean> {
    const byNonce = receipt.kind === 'advance_kyber_nonce' || receipt.kind === 'emergency_pause';
    if (receipt.status !== 'confirmed' || (!byNonce && receipt.kind !== 'cancel_kyber_orders')) {
      return this.store.updateVaultTx(receipt, true);
    }
    const vault = lower(receipt.vaultAddress);
    const hashes = new Set(receipt.orderUids.map(lower));
    const targets = this.store.listActiveKyberOrders('live').filter(order => isLiveKyberOrderInVault(order, vault)
      && (byNonce || hashes.has(lower(order.orderHash))));
    if (targets.length === 0 && !(byNonce && this.store.hasAttentionKyberOrder('live', vault))) {
      return this.store.updateVaultTx(receipt, true);
    }

    let nonce: bigint | null = null;
    let waiting: string | null = null;
    if (byNonce) {
      try {
        if (!receipt.blockHash) throw new Error('缺少规范回执区块哈希');
        // 旧版 emergencyPause 允许协议 nonce 推进失败，重复暂停也可能成功返回。
        nonce = await readKyberNonceAtBlock(rpc, vault, receipt.blockHash as Hex);
      } catch (err) {
        waiting = `Vault ${receipt.kind} 回执已确认，暂无法核实该块的 Kyber 协议 nonce，继续对账：${sanitizeExecError(err)}`;
      }
    }
    if (signal.aborted || this.closed || epoch !== this.walletEpoch) return false;

    const nowMs = this.now();
    let stillAtRisk = 0;
    const changed = this.store.tx(() => {
      // nonce 暂时读不到时保留原哈希与已核实的块，重启后仍从在途队列继续核验。
      // 最终回执和关联订单一次落库，避免交易先终态、订单永久漏掉。
      if (!this.store.updateVaultTx({ ...receipt, status: waiting ? 'sent' : receipt.status, error: waiting ?? receipt.error }, !waiting)) return false;
      if (nonce !== null) {
        const knownNonce = this.store.getMeta(verifiedKyberNonceKey(vault));
        if (knownNonce === null || nonce > BigInt(knownNonce)) this.store.setMeta(verifiedKyberNonceKey(vault), nonce.toString());
      }
      for (const target of targets) {
        const order = this.store.getKyberOrder(target.orderHash);
        if (!order || !isTrackingKyberStatus(order.status)) continue;
        if (waiting) {
          if (order.createdAt <= receipt.createdAt && order.error !== waiting && !this.hasProvenKyberCancel(order)) {
            this.store.updateKyberOrder({ ...order, updatedAt: nowMs, error: waiting });
          }
          continue;
        }
        const orderNonce = byNonce ? BigInt(order.protocolNonce) : null;
        if (nonce !== null && orderNonce !== null && nonce <= orderNonce) {
          // 更高代次的其他挂单未被这笔交易覆盖。只解开本轮实际进入撤单状态的订单。
          if (order.createdAt > receipt.createdAt || (nonce < orderNonce && order.status !== 'canceling')) continue;
          // 原回执重试可能晚于另一笔已经核实的全撤或逐单硬撤。历史相同 nonce 不能推翻较新的失效证据。
          if (this.hasProvenKyberCancel(order)) continue;
          const detail = nonce === orderNonce
            ? `回执块的 Kyber 协议 nonce 仍为下单值 ${nonce}，本单仍可能成交`
            : `回执块的 Kyber 协议 nonce ${nonce} 低于本单的 ${orderNonce}，未证明本单失效`;
          const otherPending = hasPendingVaultKyberCancelFor(this.store, order, receipt);
          const error = `${detail}，${otherPending ? '继续核对其他在途撤单' : '可逐单硬撤或重新递增协议 nonce'}`;
          if (!otherPending && order.status === 'canceling') {
            this.store.rollbackKyberCancelingOrder({
              orderHash: order.orderHash, updatedAt: nowMs, error,
            });
          } else {
            this.store.updateKyberOrder({ ...order, cancelRequestedAt: otherPending ? order.cancelRequestedAt : null, updatedAt: nowMs, error });
          }
          stillAtRisk++;
          continue;
        }
        this.store.updateKyberOrder({
          ...order, status: 'canceling', cancelRequestedAt: order.cancelRequestedAt ?? nowMs, updatedAt: nowMs,
          error: nonce === null
            ? 'Vault cancelProtocolOrders 已链上确认，等待成交与撤单终局结清'
            : `回执块的 Kyber 协议 nonce 已从下单值 ${orderNonce} 推进至 ${nonce}，本单已失效，等待成交结清`,
        });
      }
      return true;
    });
    if (changed && stillAtRisk > 0) {
      this.onAlert?.('apyx-fault', `【Apyx Kyber 撤单待处理】Vault ${receipt.kind} 已确认，${stillAtRisk} 笔订单的协议 nonce 未证实失效，请核对在途撤单或继续硬撤`);
    }
    return changed && !waiting;
  }

  private async reconcilePendingVaultTxs(signal: AbortSignal, cancelWakeHashes?: ReadonlySet<string>): Promise<Set<number>> {
    const filledBuyTiers = new Set<number>();
    if (!this.wallet || !this.vaultAddress()) return filledBuyTiers;
    const epoch = this.walletEpoch, sender = walletOperatorAddress(this.wallet);
    const pending = this.store.listPendingVaultTxs(this.vaultAddress()!).filter(tx => tx.operatorAddress.toLowerCase() === sender
      && (!cancelWakeHashes || cancelWakeHashes.has(tx.txHash)));
    if (pending.length === 0) return filledBuyTiers;
    const rpc = this.rpcForWallet(this.wallet, signal);
    const deferredReplaced: { tx: ApyxVaultTxRecord; res: Awaited<ReturnType<typeof checkApproveReceipt>> }[] = [];
    for (const tx of pending) {
      if (signal.aborted || epoch !== this.walletEpoch) break;
      if (this.store.closeNeverBroadcast('vault', tx.txHash, this.now())) continue;
      try {
        if (!this.receiptSearches.has(tx.txHash)) this.receiptSearches.set(tx.txHash, this.store.loadPendingReceiptSearch('vault', tx.txHash));
        const checkKey = `${epoch}:${tx.txHash}`;
        let check = this.vaultReceiptChecks.get(checkKey);
        if (!check) {
          check = checkApproveReceipt(rpc, tx.operatorAddress, tx.txHash, tx.nonce, {
            submittedAt: tx.createdAt, searches: this.receiptSearches, now: this.now,
            knownBlock: tx.blockNumber !== null && tx.blockHash ? { number: tx.blockNumber, hash: tx.blockHash } : undefined,
          }).finally(() => this.vaultReceiptChecks.delete(checkKey));
          this.vaultReceiptChecks.set(checkKey, check);
        }
        const res = await check;
        if (signal.aborted || this.closed || epoch !== this.walletEpoch) return filledBuyTiers;
        if (cancelWakeHashes && res.state === 'confirmed' && res.blockNumber !== null && res.blockHash !== null) {
          // 只确认撤单已上链，保留完整回执给正常巡检结算可能的成交。后台唤醒不等待订单簿。
          this.store.recordScopedCowCancelReceipt({ ...tx, status: 'confirmed', updatedAt: this.now() });
          this.confirmedUidCancelBlocks.set(lower(tx.txHash), { number: res.blockNumber, hash: lower(res.blockHash) });
          continue;
        }
        if (res.state === 'pending') {
          this.store.savePendingReceiptSearch('vault', tx.txHash, this.receiptSearches.get(tx.txHash));
          if (res.detail && res.detail !== tx.error) this.store.notePendingTx('vault', tx.txHash, res.detail, this.now());
          continue;
        }
        // R3 P0：同拍双轨 RBF（created_at 升序可能先检到被替换原交易）将 replaced 延至本轮 confirmed/reverted 落盘后统一处理，
        // 避免在伴生 RBF 尚未写入 confirmed 前误清 cancelRequestedAt 或误报 apyx-fault。
        if (res.state === 'replaced') {
          deferredReplaced.push({ tx, res });
          continue;
        }
        const nowMs = this.now();
        const changed = await this.recordVaultReceipt({
          ...tx,
          status: res.state,
          blockNumber: res.blockNumber,
          blockHash: res.blockHash,
          updatedAt: nowMs,
          error: res.state === 'reverted' ? 'Vault 链上风控交易执行回滚' : res.detail ?? null,
        }, rpc, signal, epoch);
        if (!changed) continue;

        const uids = tx.orderUids.map(x => x.toLowerCase());

        if (res.state === 'confirmed') {
          this.lastVaultCancelFailAt = 0;
          this.lastVaultCancelFailEthWei = null;
          await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
          if (tx.kind === 'invalidate_orders') {
            let hadLiveFill = false;
            for (const uid of uids) {
              if (signal.aborted) break;
              const local = this.store.getCowOrder(uid);
              if (!local || !isTrackingCowStatus(local.status)) continue;
              const fill = await this.tryReadCowFill(local, signal);
              if (!fill) continue;
              if (fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT) {
                let remote: CowRemoteOrder | null;
                try {
                  remote = await this.cow.getOrder(uid, signal);
                } catch (err) {
                  if (isActiveProvisionalFill(local) && local.provisionalSellRaw != null && local.provisionalBuyRaw != null) {
                    const promo = await this.reconcileCowWithoutDetails(local, signal, `Vault 作废回执后 CoW 查单失败，改用已落盘预对冲明细核验：${sanitizeExecError(err)}`, fill);
                    if (promo.isLiveFill) {
                      hadLiveFill = true;
                      if (promo.buyUsdcRaw > 0n) {
                        if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                        this.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, promo);
                      }
                    }
                  } else if (!signal.aborted && epoch === this.walletEpoch) {
                    this.notePendingCowOrder(local, `Vault 作废回执发现链上已成交，但 CoW API 查单失败，待下一拍重试：${sanitizeExecError(err)}`);
                  }
                  continue;
                }
                if (remote) {
                  const fillInfo = await this.applyRemoteCowOrderState(local, remote, signal, fill);
                  if (fillInfo.isLiveFill) {
                    hadLiveFill = true;
                    if (fillInfo.buyUsdcRaw > 0n) {
                      if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                      this.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fillInfo);
                    }
                  }
                  continue;
                }
              }
              const fallbackFill = await this.reconcileCowWithoutDetails(local, signal, 'Vault 作废回执等待订单结算明细', fill);
              if (fallbackFill.isLiveFill) {
                hadLiveFill = true;
                if (fallbackFill.buyUsdcRaw > 0n) {
                  if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                  this.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fallbackFill);
                }
              }
            }
            if (hadLiveFill && this.wallet && !signal.aborted && !this.draining) {
              await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
            }
          } else if (tx.kind === 'emergency_pause' || tx.kind === 'bump_epoch') {
            const txVault = lower(tx.vaultAddress);
            for (const order of this.store.listTrackingCowOrders('live')) {
              if (order.walletMode !== 'vault' || lower(order.owner) !== txVault) continue;
              if (order.status === 'canceling' || (tx.kind === 'emergency_pause' && ['prepared', 'open', 'unknown'].includes(order.status))) {
                this.store.updateCowOrder({
                  ...order,
                  status: 'canceling',
                  cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
                  updatedAt: nowMs,
                  error: tx.kind === 'emergency_pause' ? 'Vault emergencyPause 已链上确认' : 'Vault orderEpoch 已递增，旧挂单已失效',
                });
              }
            }
          }
        } else {
          // reverted：解除已送达锁以便下拍重试或人工介入（含 emergency_pause 双通道恢复）
          const resetUids = new Set(uids);
          if (tx.kind === 'cancel_kyber_orders' || tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause') {
            for (const kOrder of this.store.listActiveKyberOrders('live')) {
              if (kOrder.status === 'canceling' && isLiveKyberOrderInVault(kOrder, lower(tx.vaultAddress)) && kOrder.createdAt <= tx.createdAt) {
                if (tx.kind !== 'cancel_kyber_orders' || resetUids.has(kOrder.orderHash.toLowerCase())) {
                  if (hasPendingVaultKyberCancelFor(this.store, kOrder) || this.hasProvenKyberCancel(kOrder)) continue;
                  this.store.rollbackKyberCancelingOrder({
                    orderHash: kOrder.orderHash,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 撤单交易（${tx.kind}）回滚，已回退原状态待重发`,
                  });
                }
              }
            }
          }
          if (tx.kind !== 'cancel_kyber_orders' && tx.kind !== 'advance_kyber_nonce') {
            for (const order of this.store.listTrackingCowOrders('live')) {
              if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
                if ((tx.kind !== 'invalidate_orders' || resetUids.has(order.orderUid.toLowerCase())) && !this.hasPendingVaultCancelFor(order)
                    && !this.store.isUidOnlyCowCancel(order.orderUid)) {
                  this.store.updateCowOrder({
                    ...order,
                    cancelRequestedAt: null,
                    updatedAt: nowMs,
                    error: `Vault 链上撤单交易（${tx.kind}）回滚，待重发`,
                  });
                }
              }
            }
          }
          this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）链上回滚`);
        }
      } catch (error) {
        this.log(`核对 Vault 链上交易回执失败：${sanitizeExecError(error)}`);
      }
    }

    if (!signal.aborted && !this.closed && epoch === this.walletEpoch) {
      for (const { tx, res } of deferredReplaced) {
        if (signal.aborted || this.closed || epoch !== this.walletEpoch) break;
        const nowMs = this.now();
        const confirmedSiblings = this.store.listConfirmedVaultTxsByNonce(tx.vaultAddress, tx.operatorAddress, tx.nonce);
        const replHash = res.replacementTxHash ? lower(res.replacementTxHash) : null;
        let ownConfirmed = replHash
          ? confirmedSiblings.find(c => lower(c.txHash) === replHash) ?? null
          : confirmedSiblings[0] ?? null;
        // 同 (vault, operator, nonce) 伴生交易的最终回执决定实际作废范围。
        if (!ownConfirmed && replHash) {
          const ownPendingSibling = this.store.listPendingVaultTxs(tx.vaultAddress).find(
            p => lower(p.vaultAddress) === lower(tx.vaultAddress)
              && lower(p.operatorAddress) === lower(tx.operatorAddress)
              && p.nonce === tx.nonce
              && lower(p.txHash) === replHash
              && lower(p.txHash) !== lower(tx.txHash),
          );
          if (ownPendingSibling) {
            const block = this.confirmedUidCancelBlocks.get(replHash);
            if (block && block.number === res.blockNumber && block.hash === res.blockHash?.toLowerCase()) {
              // 独立唤醒已证实同一规范块中的胜者。胜者的成交、余额核对仍由正常巡检完成。
              ownConfirmed = ownPendingSibling;
            } else {
              if (block) this.confirmedUidCancelBlocks.delete(replHash);
              this.log(
                `Vault 交易 ${tx.kind}（${tx.txHash.slice(0, 12)}…，nonce ${tx.nonce}）命中的替代交易 ${ownPendingSibling.kind}（${ownPendingSibling.txHash.slice(0, 12)}…）仍在 pending，暂缓本拍结清直至核实最终回执`,
              );
              continue;
            }
          }
        }
        const changed = this.store.updateVaultTx({
          ...tx,
          status: 'replaced',
          blockNumber: res.blockNumber,
          blockHash: res.blockHash,
          updatedAt: nowMs,
          error: ownConfirmed
            ? `已被己方同 nonce 交易 ${ownConfirmed.kind}（${ownConfirmed.txHash.slice(0, 12)}…）成功替换`
            : res.detail ?? null,
        }, true);
        if (!changed) continue;

        const resetUids = new Set(tx.orderUids.map(x => x.toLowerCase()));
        if (ownConfirmed) {
          this.log(
            `Vault 交易 ${tx.kind}（${tx.txHash.slice(0, 12)}…，nonce ${tx.nonce}）已被己方同 nonce 伴生交易 ${ownConfirmed.kind}（${ownConfirmed.txHash.slice(0, 12)}…）成功替换，跳过异常误报`,
          );
          const coveredUids = new Set(ownConfirmed.orderUids.map(x => x.toLowerCase()));
          if (ownConfirmed.kind !== 'bump_epoch' && ownConfirmed.kind !== 'emergency_pause') {
            for (const order of this.store.listTrackingCowOrders('live')) {
              if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
                const uidLower = order.orderUid.toLowerCase();
                if (
                  (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause' || (tx.kind === 'invalidate_orders' && resetUids.has(uidLower)))
                  && !coveredUids.has(uidLower)
                  && !this.hasPendingVaultCancelFor(order)
                  && !this.store.isUidOnlyCowCancel(order.orderUid)
                ) {
                  this.store.updateCowOrder({
                    ...order,
                    cancelRequestedAt: null,
                    updatedAt: nowMs,
                    error: `Vault 链上撤单交易（${tx.kind}）已被同 nonce 伴生交易替换且未覆盖本单，待重发`,
                  });
                }
              }
            }
          }
          if (ownConfirmed.kind !== 'advance_kyber_nonce' && ownConfirmed.kind !== 'emergency_pause') {
            for (const ko of this.store.listActiveKyberOrders('live')) {
              if (ko.status === 'canceling' && isLiveKyberOrderInVault(ko, lower(tx.vaultAddress)) && ko.createdAt <= tx.createdAt) {
                const hashLower = ko.orderHash.toLowerCase();
                if (
                  (tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause' || (tx.kind === 'cancel_kyber_orders' && resetUids.has(hashLower)))
                  && !coveredUids.has(hashLower)
                  && !hasPendingVaultKyberCancelFor(this.store, ko)
                  && !this.hasProvenKyberCancel(ko)
                ) {
                  this.store.rollbackKyberCancelingOrder({
                    orderHash: ko.orderHash,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）已被同 nonce 伴生交易替换且未覆盖本单，已回退原状态待重发`,
                  });
                }
              }
            }
          }
          continue;
        }

        for (const order of this.store.listTrackingCowOrders('live')) {
          if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
            if (
              (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause' || (tx.kind === 'invalidate_orders' && resetUids.has(order.orderUid.toLowerCase())))
              && !this.hasPendingVaultCancelFor(order)
              && !this.store.isUidOnlyCowCancel(order.orderUid)
            ) {
              this.store.updateCowOrder({
                ...order,
                cancelRequestedAt: null,
                updatedAt: nowMs,
                error: `Vault 链上撤单交易（${tx.kind}）被替换，待重发`,
              });
            }
          }
        }
        for (const ko of this.store.listActiveKyberOrders('live')) {
          if (ko.status === 'canceling' && isLiveKyberOrderInVault(ko, lower(tx.vaultAddress)) && ko.createdAt <= tx.createdAt) {
            if (
              (tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause' || (tx.kind === 'cancel_kyber_orders' && resetUids.has(ko.orderHash.toLowerCase())))
              && !hasPendingVaultKyberCancelFor(this.store, ko)
              && !this.hasProvenKyberCancel(ko)
            ) {
              this.store.rollbackKyberCancelingOrder({
                orderHash: ko.orderHash,
                updatedAt: nowMs,
                error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）被替换，已回退原状态待重发`,
              });
            }
          }
        }
        this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）同 nonce 被替换`);
      }
    }
    return filledBuyTiers;
  }

  private async refreshWalletOnchainState(signal: AbortSignal, force: boolean): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState | null } | null> {
    const epoch = this.walletEpoch;
    const walletSnap = this.wallet;
    if (!walletSnap) return null;
    // #14 P2-1（L207）：每次刷新链上钱包前先核对磁盘钱包文件未被移除、损坏或替换
    try {
      this.requireActiveWalletOnDisk();
    } catch {
      return null;
    }
    if (epoch !== this.walletEpoch || !this.wallet) return null;
    const opAddr = walletOperatorAddress(walletSnap);
    const startedAt = this.now();
    if (!force && this.lastWalletPollAt > 0 && startedAt - this.lastWalletPollAt < this.walletPollIntervalMs(startedAt)) {
      return null;
    }
    // L049 / L089：记录请求起点作节流基准，并以已落地高水位丢弃迟到的旧响应（不误弃先发先回的最新响应）
    const seq = ++this.walletPollSeq;
    this.lastWalletPollAt = startedAt;
    const rpc = this.rpcForWallet(walletSnap, signal);
    try {
      const state = walletSnap.mode === 'vault'
        ? await this.readBoundVault(rpc, walletSnap)
        : { onchain: await readOnchainWalletState(rpc, opAddr, this.now), vault: null, headCurrent: true, headBoundsValid: true };
      if (epoch !== this.walletEpoch || seq <= this.walletPollAppliedSeq || this.closed || this.ioStopCtrl.signal.aborted || signal.aborted) {
        return null;
      }
      if (walletSnap.mode === 'vault' && !state.headBoundsValid) {
        throw new ContractError(502, 'rpc_stale', state.vault?.error ?? '本次金库状态区块超前、异常跳变或低于已核实的区块高度');
      }
      this.walletPollAppliedSeq = seq;
      this.onchainWallet = state.onchain;
      this.onchainVault = state.vault;
      if (this.lastVaultCancelFailEthWei !== null && BigInt(state.onchain.ethWei) > BigInt(this.lastVaultCancelFailEthWei)) {
        this.lastVaultCancelFailEthWei = null;
        this.lastVaultCancelFailAt = 0;
      }
      this.onchainWalletError = null;
      if (walletSnap.mode !== 'vault' || (state.vault !== null && state.vault.codeVerified && !state.vault.error)) {
        this.pruneVerifiedLiveBuyFills(epoch, state.onchain, true);
      }
      return state;
    } catch (error) {
      if (signal.aborted || this.ioStopCtrl.signal.aborted || this.closed) return null;
      if (epoch !== this.walletEpoch || seq <= this.walletPollAppliedSeq) return null;
      this.walletPollAppliedSeq = seq;
      this.onchainWalletError = sanitizeExecError(error);
      if (walletSnap.mode === 'vault') {
        this.onchainVault = null;
        this.onchainWallet = null;
      }
      return null;
    }
  }

  /** Vault 挂单被 CoW 拒收且链上 isValidSignature 判无效时，受冷却保护即时强刷金库状态对齐 epoch/paused/护栏。 */
  private async maybeRefreshAfterVaultReject(signal: AbortSignal): Promise<void> {
    if (this.closed || this.draining || signal.aborted) return;
    const t = this.now();
    if (this.lastVaultRejectRefreshAt > 0 && t - this.lastVaultRejectRefreshAt < VAULT_REJECT_REFRESH_COOLDOWN_MS) return;
    this.lastVaultRejectRefreshAt = t;
    await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
  }

  /**
   * 读取 Binance 执行连接器新鲜 STRCUSDT 盘口（不写入急跌历史样本，供单轮采样与退出定价复用）：
   * - 支持为 urgent 减险通道绑定短超时（使用 anySignal 遵守 L206，结束后同步清理定时器与转发链接，零泄漏）；
   * - 仅在 fallbackLastBook=true（urgent 审计回退）时允许超时/失败回落 hedger.lastBook()，
   *   仍由 resolveFreshStrcPrice 统一核验新鲜度；非紧急路径严禁使用缓存旧盘口。
   */
  private async readFreshStrcBook(
    maxAgeMs: number,
    signal: AbortSignal,
    options?: { timeoutMs?: number; fallbackLastBook?: boolean },
  ): Promise<{ bid: string; ask: string; receivedAt: number } | null> {
    if (!this.hedger.configured()) return null;
    const timeoutMs = options?.timeoutMs;
    const fallback = () => (options?.fallbackLastBook ? this.hedger.lastBook() : null);
    if (timeoutMs === undefined) {
      try {
        return await this.hedger.readBook(signal, maxAgeMs);
      } catch {
        return fallback();
      }
    }
    if (signal.aborted) return fallback();
    const localCtrl = new AbortController();
    const bookSignal = anySignal([signal, localCtrl.signal]);
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const readPromise = this.hedger.readBook(bookSignal, maxAgeMs);
      readPromise.catch(() => undefined);
      const raceAbort = new Promise<null>(resolve => {
        if (bookSignal.aborted) {
          resolve(null);
          return;
        }
        onAbort = () => resolve(null);
        bookSignal.addEventListener('abort', onAbort, { once: true });
        timeoutTimer = setTimeout(() => {
          localCtrl.abort(new DOMException('urgent strc quote timeout', 'TimeoutError'));
          resolve(null);
        }, Math.max(0, timeoutMs));
        timeoutTimer.unref?.();
      });
      const book = await Promise.race([readPromise, raceAbort]);
      return book ?? fallback();
    } catch {
      return fallback();
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onAbort) bookSignal.removeEventListener('abort', onAbort);
      if (!localCtrl.signal.aborted) localCtrl.abort();
    }
  }

  /**
   * 在给定时刻 nowMs 按运行模式解析同时间窗新鲜 STRC 现价（L100）：
   * - live 模式严守实盘铁律：仅采信 Binance 执行连接器新鲜盘口，绝不回落至监控公开报价（含 Hyperliquid）；
   * - observe 模式优先采信新鲜 Binance 连接器盘口，缺失/过期时可回落至新鲜监控对照报价。
   */
  private resolveFreshStrcPrice(
    mode: ApyxExecMode,
    snap: ApyxSnapshotView,
    binanceBook: { bid: string; ask: string; receivedAt: number } | null,
    nowMs: number,
    maxAgeMs: number,
  ): { price: number | null; source: string; venue: string; fresh: boolean; ageMs: number | null } {
    let price: number | null = null;
    let source = 'none';
    let venue = 'none';
    let updatedAt: number | null = null;

    if (binanceBook) {
      const mid = (Number(binanceBook.bid) + Number(binanceBook.ask)) / 2;
      const bookAge = Math.max(0, nowMs - binanceBook.receivedAt);
      if (Number.isFinite(mid) && mid > 0 && bookAge <= maxAgeMs) {
        price = mid;
        source = 'binance_connector';
        venue = 'binance';
        updatedAt = binanceBook.receivedAt;
      }
    }
    if (
      price === null
      && mode === 'observe'
      && snap.strc.markPrice !== null
      && Number.isFinite(snap.strc.markPrice)
      && snap.strc.markPrice > 0
      && snap.sources.strc.ok
      && snap.sources.strc.at !== null
    ) {
      price = snap.strc.markPrice;
      source = snap.strc.source;
      venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
      updatedAt = snap.sources.strc.at;
    }

    const ageMs = updatedAt !== null ? Math.max(0, nowMs - updatedAt) : null;
    const fresh = price !== null && ageMs !== null && ageMs <= maxAgeMs;
    return { price: fresh ? price : null, source, venue, fresh, ageMs };
  }

  private async sampleStrcPrice(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{
    price: number | null;
    source: string;
    fresh: boolean;
    ageMs: number | null;
    binanceBook: { bid: string; ask: string; receivedAt: number } | null;
  }> {
    const maxAgeMs = this.configState.config.maxStrcStaleSec * 1000;
    const binanceBook = await this.readFreshStrcBook(maxAgeMs, signal);
    const t = this.now();
    const resolved = this.resolveFreshStrcPrice(this.mode, snap, binanceBook, t, maxAgeMs);
    if (resolved.fresh && resolved.price !== null) {
      this.strcSamples.push({ at: t, price: resolved.price, venue: resolved.venue });
      const cutoff = t - STRC_HISTORY_WINDOW_MS;
      while (this.strcSamples.length > 0 && this.strcSamples[0]!.at < cutoff) {
        this.strcSamples.shift();
      }
    }
    return { ...resolved, binanceBook };
  }

  private computeStrcDrops(): { drop1mPct: number | null; drop5mPct: number | null } {
    if (this.strcSamples.length < 2) return { drop1mPct: null, drop5mPct: null };
    const latest = this.strcSamples[this.strcSamples.length - 1]!;
    let count1m = 0;
    let count5m = 0;
    let high1m = latest.price;
    let high5m = latest.price;
    for (const s of this.strcSamples) {
      if (s.venue !== latest.venue) continue;
      const dt = latest.at - s.at;
      if (dt <= 60_000) {
        count1m += 1;
        if (s.price > high1m) high1m = s.price;
      }
      if (dt <= 300_000) {
        count5m += 1;
        if (s.price > high5m) high5m = s.price;
      }
    }
    const drop1mPct = count1m >= 2 && high1m > 0 ? Math.round(((high1m - latest.price) / high1m) * 10000) / 100 : null;
    const drop5mPct = count5m >= 2 && high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
    return { drop1mPct, drop5mPct };
  }

  private async checkRiskAndMaybeHalt(
    snap: ApyxSnapshotView,
    strcLive: { price: number | null; fresh: boolean; ageMs: number | null; source: string },
    cfg: ApyxExecConfig,
    signal: AbortSignal,
    budgetOnlyWallet?: ApyxOnchainWalletState,
  ): Promise<boolean> {
    const t = this.now();

    // 1) 检查链上 Capped CR 绝对下限与单轮骤降（触发 halted），并同步记录 CR 更新时刻的 STRC 基线价（P0-5）
    const cr = snap.protocol.cappedCr;
    const crRound = snap.protocol.cappedCrRoundId;
    if (cr !== null) {
      if (cr < cfg.minCappedCr) {
        await this.triggerHalt(`链上 Capped CR（${cr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}`);
        return true;
      }
      if (crRound && crRound !== this.lastSeenCrRoundId) {
        const crTs = snap.protocol.cappedCrUpdatedAt;
        const strcTs = snap.protocol.strcOracleUpdatedAt;
        const oracleTwoWayAligned = crTs !== null && strcTs !== null && Math.abs(strcTs - crTs) <= 5 * 60_000;
        const crIsRecent = crTs !== null && Math.abs(t - crTs) <= 5 * 60_000;
        const canFallbackBinanceLive = crIsRecent
          && (strcTs === null || strcTs <= crTs + 5 * 60_000)
          && strcLive.fresh
          && strcLive.source === 'binance_connector'
          && strcLive.price !== null
          && strcLive.price > 0;
        // v0.203.1 + P0-5：优先使用 Binance 1m K 线精确对齐到 CR 更新时刻的基准价；
        // 否则仅当 Chainlink STRC 与 CR 预言机双向对齐（|strcTs - crTs| <= 5m）才写入 Chainlink 基价，
        // 或在 CR 更新 5m 内且 STRC 未超前 CR > 5m 且 Binance 连接器盘口新鲜时写入实时 Binance 盘口价；
        // 盘前/夜盘 STRC 停在旧收盘（strcTs < crTs - 5m）或 STRC 先于 CR 更新（strcTs > crTs + 5m）且无 Binance K 线时，绝不写入旧价或暴跌价，必须清空基线确保 fail-closed。
        let nextCrStrc: number | null = null;
        if (snap.protocol.strcRefSource === 'binance_kline' && snap.protocol.strcRefUsd !== null && snap.protocol.strcRefUsd > 0) {
          nextCrStrc = snap.protocol.strcRefUsd;
        } else if (oracleTwoWayAligned) {
          if (snap.protocol.strcRefSource === 'chainlink' && snap.protocol.strcRefUsd !== null && snap.protocol.strcRefUsd > 0) {
            nextCrStrc = snap.protocol.strcRefUsd;
          } else if (snap.protocol.strcOracleUsd !== null && snap.protocol.strcOracleUsd > 0) {
            nextCrStrc = snap.protocol.strcOracleUsd;
          } else if (canFallbackBinanceLive) {
            nextCrStrc = strcLive.price!;
          }
        } else if (canFallbackBinanceLive) {
          nextCrStrc = strcLive.price!;
        }
        const persistCrBaseline = () => {
          this.lastSeenCrRoundId = crRound;
          this.lastSeenCrValue = cr;
          this.store.setMeta('last_cr_round_id', crRound);
          this.store.setMeta('last_cr_value', String(cr));
          if (nextCrStrc !== null) {
            this.lastCrStrcPrice = nextCrStrc;
            this.store.setMeta('last_cr_strc_price', String(nextCrStrc));
          } else {
            this.lastCrStrcPrice = null;
            this.store.setMeta('last_cr_strc_price', null);
          }
        };
        if (this.lastSeenCrValue !== null && this.lastSeenCrValue > 0) {
          const dropPct = ((this.lastSeenCrValue - cr) / this.lastSeenCrValue) * 100;
          if (dropPct >= cfg.crDropStepPct) {
            persistCrBaseline();
            await this.triggerHalt(`链上 Capped CR 单轮骤降 ${dropPct.toFixed(2)}%（触发 >= ${cfg.crDropStepPct}% 熔断）`);
            return true;
          }
        }
        persistCrBaseline();
      }
    }

    // 1.5) P0-5 + P1 #6：协议基本面防接飞刀检查（apyVaultRate 净值回撤、apxTotalSupply 异常增发、apyUSD/金库折价失锚）
    // 过期（>=24h）或缺失的供应量基线先在检查前刷新（优先采信未超期滚动快照基线，否则重置为当前供应量），避免长停机自然增长后复启死锁。
    // 净值回撤与 apyToVault 两条只在开启 apyUSD 交易时拦截；未开启时峰值与供应量基线照常推进，开启当拍即按连续维护的基线判定。
    const curVaultRate = snap.protocol.apyVaultRate;
    const snapPeakRate = validSaneVaultRate(snap.protocol.apyVaultRatePeak);
    const localPeakRate = validSaneVaultRate(this.peakApyVaultRate);
    const effectivePeakRate = Math.max(localPeakRate ?? 0, snapPeakRate ?? 0) || null;
    const curSupply = snap.protocol.apxTotalSupply;
    const snapSupplyBase = typeof snap.protocol.apxSupplyBaseline === 'number'
      && Number.isFinite(snap.protocol.apxSupplyBaseline)
      && snap.protocol.apxSupplyBaseline > 0
      ? snap.protocol.apxSupplyBaseline
      : null;
    const snapSupplyBaseAt = typeof snap.protocol.apxSupplyBaselineAt === 'number'
      && Number.isFinite(snap.protocol.apxSupplyBaselineAt)
      && snap.protocol.apxSupplyBaselineAt > 0
      ? snap.protocol.apxSupplyBaselineAt
      : null;
    const snapSupplyBaseFresh = snapSupplyBase !== null
      && (snapSupplyBaseAt === null || (t >= snapSupplyBaseAt && t - snapSupplyBaseAt < APYX_SUPPLY_BASELINE_TTL_MS));
    const localSupplyBaseStale = this.baselineApxSupply === null
      || this.baselineApxSupplyAt === null
      || t - this.baselineApxSupplyAt >= APYX_SUPPLY_BASELINE_TTL_MS
      || t < this.baselineApxSupplyAt;
    if (localSupplyBaseStale) {
      if (snapSupplyBaseFresh && snapSupplyBase !== null) {
        this.baselineApxSupply = snapSupplyBase;
        this.baselineApxSupplyAt = snapSupplyBaseAt ?? t;
        this.store.setMeta('baseline_apx_supply', String(this.baselineApxSupply));
        this.store.setMeta('baseline_apx_supply_at', String(this.baselineApxSupplyAt));
      } else if (curSupply !== null && Number.isFinite(curSupply) && curSupply > 0) {
        this.baselineApxSupply = curSupply;
        this.baselineApxSupplyAt = t;
        this.store.setMeta('baseline_apx_supply', String(curSupply));
        this.store.setMeta('baseline_apx_supply_at', String(t));
      }
    }
    const effectiveSupplyBase = this.baselineApxSupply ?? (snapSupplyBaseFresh ? snapSupplyBase : null);
    const fundamentals = evaluateProtocolFundamentals({
      apyVaultRate: curVaultRate,
      peakApyVaultRate: effectivePeakRate,
      apxTotalSupply: curSupply,
      baselineApxTotalSupply: effectiveSupplyBase,
      apyToVault: snap.ratios.apyToVault,
      apyUsdGuards: cfg.apyUsdEnabled === true,
    });
    if (fundamentals.haltReason) {
      await this.triggerHalt(fundamentals.haltReason);
      return true;
    }
    // P1 #3：仅从 feed.ts 经连续确认与 <=100 合理边界守卫后的 apyVaultRatePeak 推进持久化峰值，绝不用单拍原始 curVaultRate 污染 SQLite
    if (snapPeakRate !== null && (this.peakApyVaultRate === null || snapPeakRate > this.peakApyVaultRate)) {
      this.peakApyVaultRate = snapPeakRate;
      this.store.setMeta('peak_apy_vault_rate', String(snapPeakRate));
    }
    if (fundamentals.blockReason) {
      this.blockReason = fundamentals.blockReason;
      return true;
    }

    // 2) 检查当日已实现亏损硬熔断
    const lossReason = this.dailyLossReason(t, cfg);
    if (lossReason) {
      await this.triggerHalt(lossReason);
      return true;
    }

    // 3) 检查待人工核对异常仓位与 L207 磁盘热私钥吊销（每次风控轮次实时复核磁盘文件）
    const attention = this.store.listActivePositions(this.mode).filter(p => p.status === 'attention');
    if (attention.length > 0) {
      await this.triggerHalt(`存在 ${attention.length} 笔待人工核对的异常持仓`);
      return true;
    }
    if (this.store.hasAttentionKyberOrder(this.mode)) {
      await this.triggerHalt('存在待人工核对的异常 KyberSwap 挂单');
      return true;
    }
    if (this.mode === 'live') {
      if (this.wallet) {
        try {
          this.requireActiveWalletOnDisk();
        } catch (err) {
          await this.triggerHalt(sanitizeExecError(err));
          return true;
        }
      }
      if (!this.wallet) {
        await this.triggerHalt('热钱包或通用金库配置已从磁盘移除（L207 吊销），实盘自动熔断停机');
        return true;
      }
    }

    // 3.5) CoW OrderBook API 连续 5xx/超时仅冻结新买单，绝不阻塞退出卖单与残余平空
    if (this.mode === 'live' && this.cowApiFrozenUntil > 0) {
      if (t < this.cowApiFrozenUntil) {
        this.blockReason = this.cowApiFreezeReason ?? 'CoW OrderBook API 连续异常，暂冻结新买单（退出卖单与残余平空不受影响）';
        return true;
      }
      this.cowApiFrozenUntil = 0;
      this.cowApiFreezeReason = null;
      this.consecutiveCowErrors = 0;
    }

    // 3.6) P1-13：STRC 资金费率门禁（min(|f_binance|, |f_hyperliquid|) <= 200%，仅阻断新买单，不影响平仓与减险）
    if (this.mode === 'live') {
      const fundingGate = this.hedger.checkFundingGate();
      if (!fundingGate.ok) {
        this.blockReason = fundingGate.reason ?? 'STRC 永续年化资金费率门禁未通过，暂停新挂买单';
        return true;
      }
    }

    // 4) STRC 下跌不再整体撤单冷却：由定价锚 min(cappedCr, liveEstimatedCr) 下移与改价作废阈值逐单处理

    // 5) 检查主网 RPC 与 STRC 行情新鲜度
    const rpcAgeMs = snap.sources.rpc.at !== null ? t - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > cfg.maxRpcStaleSec * 1000) {
      this.blockReason = `以太坊主网监控快照陈旧或不可用（${Number.isFinite(rpcAgeMs) ? `${Math.round(rpcAgeMs / 1000)}s` : '未采集'}）`;
      return true;
    }
    if (this.mode === 'live' && !strcLive.fresh) {
      this.blockReason = 'Binance STRCUSDT 实时盘口过期或不可用，暂停挂新买单';
      return true;
    }
    const walletStaleLimitMs = Math.max(cfg.maxRpcStaleSec * 1000, WALLET_POLL_RUNNING_MS * 3);
    const riskWallet = this.onchainWallet ?? budgetOnlyWallet;
    if (this.mode === 'live' && riskWallet) {
      const walletAgeMs = Math.max(0, t - riskWallet.checkedAt);
      if (walletAgeMs > walletStaleLimitMs) {
        this.blockReason = `执行钱包主网 RPC 快照已过期（${Math.round(walletAgeMs / 1000)}s${this.onchainWalletError ? `：${this.onchainWalletError}` : ''}），暂停挂新买单`;
        return true;
      }
      const mode = this.walletMode();
      // P1-1 / P2-2：确定性金库篡改/撤权/暂停违例须先于低 Gas 与瞬态报错触发熔断停机，防止低 ETH 掩盖高危安全告警
      if (mode === 'vault' && this.onchainVault) {
        const v = this.onchainVault;
        if (v.codeHashMismatch) {
          await this.triggerHalt('金库地址合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
          return true;
        }
        if (v.codeMissing) {
          await this.triggerHalt('金库地址未检测到已部署合约代码（eth_getCode 为空）');
          return true;
        }
        if (v.stateReadUnauthorized) {
          await this.triggerHalt('金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换 Operator 权限）');
          return true;
        }
        if (!v.error) {
          const identityError = vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null);
          if (identityError) {
            await this.triggerHalt(identityError.message);
            return true;
          }
          if (v.paused !== false) {
            await this.triggerHalt('金库当前处于链上暂停状态（paused=true）');
            return true;
          }
        }
      }
      const gasBlocker = this.buyGasBlockers(riskWallet, mode, cfg.minEthGas)[0];
      if (gasBlocker) {
        this.blockReason = gasBlocker;
        return true;
      }
      // 成交后的二次读取失败时，只用已核实金额判断哪些旧单应回撤；本拍新单由 postFill 强制阻断。
      if (mode === 'vault' && !this.onchainWallet && budgetOnlyWallet) return false;
      if (mode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          this.blockReason = this.onchainWalletError ?? '尚未读到通用金库链上状态，暂停挂新买单';
          return true;
        }
        if (v.error) {
          this.blockReason = `读取通用金库状态失败：${v.error}`;
          return true;
        }
        if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
          this.blockReason = '金库 orderEpoch 无效（<= 0），暂停挂新买单';
          return true;
        }
        if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) {
          this.blockReason = '金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单';
          return true;
        }
        if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
          this.blockReason = `金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`;
          return true;
        }
        if (cfg.orderTtlSec > v.maxOrderDuration) {
          this.blockReason = `配置 orderTtlSec（${cfg.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`;
          return true;
        }
      }
    } else if (this.mode === 'live' && this.walletMode() === 'vault') {
      this.blockReason = this.onchainWalletError ?? '尚未读到通用金库链上状态，暂停挂新买单';
      return true;
    }

    // 6) P1-13 / P0-2：开空前按实际可同时在链上成交的总毛买单敞口校验 Binance 可用保证金 / 维持保证金率 / 强平距离
    if (this.mode === 'live' && this.hedger.configured()) {
      const nowSec = Math.floor(t / 1000);
      const concurrentBuyUsdc = this.computeMaxConcurrentBuyExposureUsdc(cfg, nowSec, 0, this.onchainWallet);
      const targetNotional = concurrentBuyUsdc * cfg.hedgeRatio;
      const notionalIncreased = targetNotional > this.lastMarginPreflightNotional + 1e-6;
      if (t - this.lastMarginPreflightAt >= MARGIN_PREFLIGHT_CACHE_MS || !this.lastMarginPreflightResult.ok || notionalIncreased) {
        this.lastMarginPreflightAt = t;
        this.lastMarginPreflightNotional = targetNotional;
        try {
          this.lastMarginPreflightResult = await this.hedger.checkOpenMarginPreflight(targetNotional, signal);
        } catch (err) {
          this.lastMarginPreflightResult = { ok: false, reason: `Binance 保证金预检失败：${sanitizeExecError(err)}` };
        }
      }
      if (!this.lastMarginPreflightResult.ok) {
        this.blockReason = this.lastMarginPreflightResult.reason ?? 'Binance 账户可用保证金或强平距离不足，暂停挂新买单';
        return true;
      }
      if (this.l205Coordinator) {
        const quota = this.l205Coordinator.checkOpenQuota({
          accountKey: hedgeAccountKey(this.binanceBinding),
          notionalUsd: Number.isFinite(targetNotional) && targetNotional > 0 ? targetNotional : null,
        });
        if (!quota.ok) {
          this.blockReason = quota.reason;
          return true;
        }
      }
    }
    return false;
  }

  private kyberDustWalletAddress(): string | undefined {
    if (this.mode === 'observe') {
      return this.vaultAddress() ?? '0x0000000000000000000000000000000000000000';
    }
    return this.tradingAddress() ?? undefined;
  }

  private kyberBuyScope(): BuyLadderScope {
    const addr = this.kyberDustWalletAddress() ?? null;
    return {
      mode: this.mode,
      walletMode: this.mode === 'observe' ? 'vault' : this.walletMode(),
      tradingAddress: addr,
    };
  }

  private isVaultKyberGuardValid(v: ApyxOnchainVaultState): boolean {
    return v.vaultVersion === 3
      && Boolean(v.kyberProtocolMatches)
      && lower(v.limitOrderProtocol ?? '') === lower(KYBER_DSLO_CONTRACTS.protocol)
      && lower(v.protocolFeeRecipient ?? '') === lower(KYBER_DSLO_CONTRACTS.feeRecipient)
      && typeof v.maxProtocolFeeUnits === 'number'
      && v.maxProtocolFeeUnits >= Number(KYBER_DSLO_DEFAULT_FEE_UNITS);
  }

  private computeMinBuyTierRequirements(cfg: ApyxExecConfig): {
    hasEnabledTier: boolean;
    minCombinedUsdc: number;
    minCowUsdc: number;
    minKyberUsdc: number;
    minCombinedRaw: bigint;
    minCowRaw: bigint;
    minKyberRaw: bigint;
  } {
    const enabledAllTiers = [
      ...cfg.tiers.filter(t => t.enabled),
      ...(cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(t => t.enabled) : []),
    ];
    const hasEnabledTier = enabledAllTiers.length > 0;
    const minCombinedUsdc = hasEnabledTier ? Math.min(...enabledAllTiers.map(t => t.amountUsdc)) : 0;
    const cowSlices = enabledAllTiers.map(t => splitTierAmounts(t.amountUsdc, cfg).cowUsdc).filter(v => v > 0);
    const kyberSlices = enabledAllTiers.map(t => splitTierAmounts(t.amountUsdc, cfg).kyberUsdc).filter(v => v > 0);
    const minCowUsdc = cowSlices.length > 0 ? Math.min(...cowSlices) : 0;
    const minKyberUsdc = kyberSlices.length > 0 ? Math.min(...kyberSlices) : 0;
    return {
      hasEnabledTier,
      minCombinedUsdc,
      minCowUsdc,
      minKyberUsdc,
      minCombinedRaw: BigInt(Math.round(minCombinedUsdc * 1e6)),
      minCowRaw: BigInt(Math.round(minCowUsdc * 1e6)),
      minKyberRaw: BigInt(Math.round(minKyberUsdc * 1e6)),
    };
  }

  /** P0-2：计算当前实盘可同时在链上成交的最大毛买单敞口（有余额/授权物理封顶时按 min(毛敞口, min(余额, 授权)) 封顶）。 */
  private computeMaxConcurrentBuyExposureUsdc(
    cfg: ApyxExecConfig,
    nowSec: number,
    extraTierUsdc = 0,
    walletOverride: ApyxOnchainWalletState | null = this.onchainWallet,
  ): number {
    const enabledTiersSum = cfg.tiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + tier.amountUsdc, 0)
      + (cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + tier.amountUsdc, 0) : 0);
    const activePositions = this.store.listActivePositions(this.mode);
    const heldUsdc = activePositions.reduce((sum, p) => sum + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    const remainingBudget = Math.max(0, cfg.maxTotalUsdc - heldUsdc);
    const singleGenTarget = Math.min(enabledTiersSum, remainingBudget);
    const scope: BuyLadderScope = {
      mode: this.mode,
      walletMode: this.walletMode(),
      tradingAddress: this.tradingAddress(),
    };
    const kyberScope = this.kyberBuyScope();
    const trackingBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');
    const budget = computeBuyLadderBudget(trackingBuys, cfg, nowSec, scope);
    const activeKyberOrders = this.store.listActiveKyberOrders(this.mode);
    const kyberCommitted = computeKyberCommittedUsdc(
      activeKyberOrders,
      this.store.listKyberDust(this.kyberDustWalletAddress()),
      nowSec,
      { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
    );

    let imminentRelayUsdc = 0;
    let kyberRelayPeakTarget = 0;
    if (cfg.kyberEnabled && cfg.kyberSharePct > 0) {
      const enabledKyberSum = cfg.tiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + splitTierAmounts(tier.amountUsdc, cfg).kyberUsdc, 0)
        + (cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + splitTierAmounts(tier.amountUsdc, cfg).kyberUsdc, 0) : 0);
      // Kyber 短 TTL 0-Gas 自然到期接力窗口内新旧两代买单并存，峰值在途毛敞口可达该分片的 2 倍
      kyberRelayPeakTarget = singleGenTarget + Math.min(enabledKyberSum, remainingBudget);
    }
    if (extraTierUsdc === 0) {
      for (let idx = 0; idx < cfg.tiers.length; idx++) {
        const tier = cfg.tiers[idx]!;
        if (!tier.enabled) continue;
        const split = splitTierAmounts(tier.amountUsdc, cfg);
        const bucket = budget.buckets.get(idx);
        const live = bucket?.live ?? [];
        if (live.length === 1 && live[0]!.validTo > nowSec && isNearExpiryOpenTail(live[0]!, cfg, nowSec)) {
          imminentRelayUsdc += split.cowUsdc;
        }
        if (cfg.kyberEnabled && cfg.kyberSharePct > 0 && split.kyberUsdc >= 50) {
          const kyberLive = activeKyberOrders.filter(
            o => o.side === 'buy'
              && o.baseAsset === 'apxUSD'
              && o.tierIndex === idx
              && nowSec < o.expiredAt
              && isTrackingKyberStatus(o.status)
              && (!kyberScope.tradingAddress || lower(o.vaultAddress ?? o.owner) === lower(kyberScope.tradingAddress)),
          );
          if (kyberLive.length === 1 && kyberLive[0]!.status === 'open' && kyberLive[0]!.expiredAt - nowSec <= cfg.refreshLeadSec) {
            imminentRelayUsdc += split.kyberUsdc;
          }
        }
      }
      if (cfg.apyUsdEnabled) {
        for (let idx = 0; idx < cfg.apyUsdTiers.length; idx++) {
          const tier = cfg.apyUsdTiers[idx]!;
          if (!tier.enabled) continue;
          const split = splitTierAmounts(tier.amountUsdc, cfg);
          const bucket = budget.buckets.get(APY_COW_TIER_INDEX_OFFSET + idx);
          const live = bucket?.live ?? [];
          if (live.length === 1 && live[0]!.validTo > nowSec && isNearExpiryOpenTail(live[0]!, cfg, nowSec)) {
            imminentRelayUsdc += split.cowUsdc;
          }
          if (cfg.kyberEnabled && cfg.kyberSharePct > 0 && split.kyberUsdc >= 50) {
            const kyberLive = activeKyberOrders.filter(
              o => o.side === 'buy'
                && o.baseAsset === 'apyUSD'
                && o.tierIndex === idx
                && nowSec < o.expiredAt
                && isTrackingKyberStatus(o.status)
                && (!kyberScope.tradingAddress || lower(o.vaultAddress ?? o.owner) === lower(kyberScope.tradingAddress)),
            );
            if (kyberLive.length === 1 && kyberLive[0]!.status === 'open' && kyberLive[0]!.expiredAt - nowSec <= cfg.refreshLeadSec) {
              imminentRelayUsdc += split.kyberUsdc;
            }
          }
        }
      }
    }

    const rawGrossExposure = Math.max(
      singleGenTarget,
      kyberRelayPeakTarget,
      budget.liveGrossUsdc + kyberCommitted.liveGrossUsdc + (extraTierUsdc > 0 ? extraTierUsdc : imminentRelayUsdc),
    );
    const hardGrossCap = Math.max(0, 2 * cfg.maxTotalUsdc - heldUsdc);
    const cappedByHardMax = Math.min(hardGrossCap, rawGrossExposure);

    if (walletOverride) {
      const walletBal = scaleBigInt(BigInt(walletOverride.usdcBalanceRaw), APYX_DECIMALS.usdc, 4);
      const cowAllow = scaleBigInt(BigInt(walletOverride.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4);
      const kyberAllow = cfg.kyberEnabled && cfg.kyberSharePct > 0 && walletOverride.kyberUsdcAllowanceRaw
        ? scaleBigInt(BigInt(walletOverride.kyberUsdcAllowanceRaw), APYX_DECIMALS.usdc, 4)
        : 0;
      const totalAllow = cowAllow + kyberAllow;
      const physicalCap = Math.max(0, Math.min(walletBal, totalAllow));
      return Math.min(cappedByHardMax, physicalCap);
    }
    return cappedByHardMax;
  }

  private dailyLossReason(at: number, cfg: ApyxExecConfig, mode: ApyxExecMode = this.mode): string | null {
    const pnl = this.store.sumTodayRealizedPnl(utcDayStart(at), mode);
    return pnl <= -cfg.maxDailyLossUsd ? `当日已实现亏损 $${Math.abs(pnl).toFixed(2)} 达到上限 $${cfg.maxDailyLossUsd}` : null;
  }

  private async refreshL205Status(signal: AbortSignal, force: boolean): Promise<void> {
    if (!this.binance || !this.binanceBinding) {
      this.l205BlockedReason = '未配置 Binance 执行账户';
      return;
    }
    const t = this.now();
    const acctKey = hedgeAccountKey(this.binanceBinding);
    const hedgeVersion = this.l205Coordinator && acctKey
      ? this.l205Coordinator.accountVersion(acctKey)
      : this.hedger.executionVersion();
    const inFlight = this.l205Coordinator && acctKey
      ? this.l205Coordinator.accountInFlightCount(acctKey)
      : this.hedger.activeInFlightCount();
    if (!force && inFlight === 0 && this.lastL205HedgeVersion === hedgeVersion && t - this.lastL205CheckAt < L205_REFRESH_MS) return;
    this.lastL205CheckAt = t;
    this.lastL205HedgeVersion = hedgeVersion;

    if (this.l205Coordinator) {
      try {
        const activeLive = this.store.listActivePositions('live');
        const issue = this.binanceExposureIssue(activeLive);
        if (issue) {
          this.l205BlockedReason = issue;
          return;
        }
        const check = await this.l205Coordinator.verifyAccount({
          engineId: 'cow',
          binance: this.binance,
          binding: this.binanceBinding,
          signal,
          queued: force,
          extraExternal: this.l205ExternalChecks(),
        });
        if (check.status === 'busy_inflight') {
          // 严禁在同账户存在在途对冲时 fail-open 清空既有 l205BlockedReason！
          return;
        }
        if (check.status === 'blocked') {
          this.l205BlockedReason = check.reason ?? 'L205 共享账本校验未通过';
          return;
        }
        this.l205BlockedReason = null;
      } catch (error) {
        this.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`;
      }
      return;
    }

    try {
      // 1) 同进程本地锁与原生跨所规则（fail-closed）
      if (this.readLocalL205) {
        const local = this.readLocalL205();
        const hit = local.get(APYX_HEDGE_SYMBOL);
        if (hit) {
          this.l205BlockedReason = `L205 本地冲突：${hit}`;
          return;
        }
      }
      // 2) CEX 接针等兄弟模块忙碌校验
      if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被其他模块使用`;
        return;
      }
      // 3) 先核对原绑定，再以该 UID 的 STRCUSDT 快照检查外部多头、挂单和实际净仓。
      const activeLive = this.store.listActivePositions('live');
      const issue = this.binanceExposureIssue(activeLive);
      if (issue) {
        this.l205BlockedReason = issue;
        return;
      }
      const account = await this.hedger.readBoundAccount(signal);
      // 即使在途对冲中，外部多头也零容忍立即阻断
      const extLong = account.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'long' && !isZero(p.quantity));
      if (extLong) {
        this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${extLong.quantity}`;
        return;
      }
      if (!force && (inFlight > 0 || this.hedger.activeInFlightCount() > 0)) {
        // 在途对冲期间不做空仓净额差误判，也绝不清空既有 l205BlockedReason
        return;
      }
      const netIssue = this.hedger.netPositionIssue(account);
      if (netIssue) {
        this.l205BlockedReason = `L205 冲突：${netIssue}`;
        return;
      }
      if (account.openOrders.some(o => o.symbol === APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：Binance 账户存在未成交的 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
        return;
      }
      this.l205BlockedReason = null;
    } catch (error) {
      // fail-closed：读取 L205 状态失败时拒绝开新单
      this.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`;
    }
  }

  /** CoW API 连续 5xx/超时仅冻结新买单，绝不阻塞退出卖单与残余平空。 */
  private freezeCowBuyLadder(reason: string): void {
    const t = this.now();
    const alreadyFrozen = this.cowApiFrozenUntil > t;
    this.cowApiFrozenUntil = t + this.cowApiFreezeMs;
    this.cowApiFreezeReason = reason;
    this.blockReason = reason;
    if (!alreadyFrozen) {
      this.onAlert?.('apyx-fault', `【Apyx CoW 买单暂冻结】${reason}（仅冻结新买单，退出卖单与残余 STRC 平空继续运行）`);
    }
  }

  private async prefetchRemoteCowOrders(
    orders: readonly ApyxCowOrderRecord[],
    signal: AbortSignal,
    epoch: number,
  ): Promise<Map<string, { ok: true; remote: CowRemoteOrder | null } | { ok: false; error: unknown }>> {
    const results = new Map<string, { ok: true; remote: CowRemoteOrder | null } | { ok: false; error: unknown }>();
    if (orders.length === 0) return results;
    let cursor = 0;
    const workerCount = Math.min(COW_GET_ORDER_CONCURRENCY, orders.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < orders.length) {
        if (signal.aborted || epoch !== this.walletEpoch) return;
        const idx = cursor++;
        const order = orders[idx]!;
        try {
          const remote = await this.cow.getOrder(order.orderUid, signal);
          results.set(order.orderUid, { ok: true, remote });
        } catch (error) {
          results.set(order.orderUid, { ok: false, error });
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** 持续跟踪所有未终态 CoW 订单，核对实盘订单簿回报和最终链状态（S5：有界并发拉取远端订单，串行落账）。 */
  private async reconcileTrackingCowOrders(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{ hadAnyLiveFill: boolean; filledBuyTiers: Set<number>; erroredBuyTiers: Set<number> }> {
    const owner = this.tradingAddress();
    const tracking = this.store.listTrackingCowOrders();
    if (owner) tracking.push(...this.store.attentionExitOrders(owner));
    const epoch = this.walletEpoch;
    if (this.lastFinalizingPollEpoch !== epoch) {
      this.lastFinalizingPollEpoch = epoch;
      this.lastFinalizingPollAt.clear();
    }
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    // 优先高频跟踪未过期/刚过期在途单，再处理已过宽限、仅待 finalized 确认的常规接力尾巴
    const orderedTracking = [...tracking].sort((a, b) => {
      const aTail = a.mode === 'live' && isFinalizingRolloverTail(a, nowSec) && nowSec >= a.validTo + COW_EXPIRE_CHAIN_GRACE_SEC ? 1 : 0;
      const bTail = b.mode === 'live' && isFinalizingRolloverTail(b, nowSec) && nowSec >= b.validTo + COW_EXPIRE_CHAIN_GRACE_SEC ? 1 : 0;
      return aTail - bTail;
    });
    const trackingUids = new Set(tracking.map(o => o.orderUid));
    for (const uid of this.lastFinalizingPollAt.keys()) {
      if (!trackingUids.has(uid)) this.lastFinalizingPollAt.delete(uid);
    }

    // 预筛本拍需查单的实盘订单并以有界并发 4 预取，缩短多单轮询尾延迟
    const liveToFetch: ApyxCowOrderRecord[] = [];
    const throttledUids = new Set<string>();
    for (const order of orderedTracking) {
      if (order.mode !== 'live') continue;
      const isThrottledFinalizingTail = order.status === 'attention' || (isFinalizingRolloverTail(order, nowSec)
        && nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC);
      if (isThrottledFinalizingTail) {
        const lastPoll = this.lastFinalizingPollAt.get(order.orderUid);
        if (lastPoll !== undefined && nowMs >= lastPoll && nowMs - lastPoll < FINALIZING_TAIL_POLL_INTERVAL_MS) {
          throttledUids.add(order.orderUid);
          continue;
        }
        this.lastFinalizingPollAt.set(order.orderUid, nowMs);
      }
      if (order.status !== 'attention') liveToFetch.push(order);
    }
    const prefetched = liveToFetch.length > 1
      ? await this.prefetchRemoteCowOrders(liveToFetch, signal, epoch)
      : null;
    if (signal.aborted || epoch !== this.walletEpoch) {
      return { hadAnyLiveFill: false, filledBuyTiers: new Set(), erroredBuyTiers: new Set() };
    }

    let hadAnyLiveFill = false;
    const filledBuyTiers = new Set<number>();
    const erroredBuyTiers = new Set<number>();

    for (const order of orderedTracking) {
      if (signal.aborted) break;

      if (order.mode === 'observe') {
        const obsFilled = await this.reconcileObserveCowOrder(order, snap, nowMs, nowSec, signal);
        if (obsFilled > 0n && order.side === 'buy_apx' && order.tierIndex !== null) {
          filledBuyTiers.add(order.tierIndex);
        }
        continue;
      }

      if (throttledUids.has(order.orderUid)) continue;

      // 实盘 CoW 订单查单
      const lookupFailKey = `${epoch}:${order.orderUid}`;
      const recordFill = (fillInfo: CowFillResult) => {
        if (!fillInfo.isLiveFill) return;
        hadAnyLiveFill = true;
        if (fillInfo.buyUsdcRaw > 0n) {
          if (order.tierIndex !== null) filledBuyTiers.add(order.tierIndex);
          this.recordUnverifiedLiveBuyFill(epoch, order.tierIndex, fillInfo);
        }
      };
      try {
        if (order.status === 'attention') {
          recordFill(await this.reconcileCowWithoutDetails(order, signal, '重新核对原卖单的最终收付'));
          continue;
        }
        const cached = prefetched?.get(order.orderUid);
        let remote: CowRemoteOrder | null;
        if (cached) {
          if (!cached.ok) throw cached.error;
          remote = cached.remote;
        } else {
          remote = await this.cow.getOrder(order.orderUid, signal);
        }
        if (signal.aborted || epoch !== this.walletEpoch) {
          return { hadAnyLiveFill, filledBuyTiers, erroredBuyTiers };
        }
        this.expiredCowLookupFailures.delete(lookupFailKey);
        this.consecutiveCowErrors = 0;
        if (this.cowApiFrozenUntil > 0) {
          this.cowApiFrozenUntil = 0;
          this.cowApiFreezeReason = null;
        }
        if (remote) {
          recordFill(await this.applyRemoteCowOrderState(order, remote, signal));
        } else {
          // 404 查无：若曾做过 2 确认预对冲且预确认块已被重组否定，立即自动减险平清并停机（红线 #2 d）
          await this.checkProvisionalOrderReorg(order, 'CoW API 查无先前预确认成交订单', signal);
          // 仅在已过 validTo + 60s 宽限且链上 GPv2Settlement.filledAmount === 0 或 INVALIDATED 才判过期
          if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
            if (order.status === 'open' && order.cancelRequestedAt === null) {
              this.store.markCowNaturalExpired(order.orderUid);
            }
            recordFill(await this.reconcileCowWithoutDetails(order, signal));
          } else if (order.status === 'canceling' && order.cancelRequestedAt === null) {
            if (order.walletMode !== 'vault' || !this.hasPendingVaultCancelFor(order)) {
              // 先前撤单请求未成功送达，继续尝试发送撤单
              await this.cancelOrderBatch([order], order.error ?? '重试撤销 CoW 挂单', signal);
            }
          } else if (order.status === 'canceling' && order.cancelRequestedAt !== null && nowMs - order.cancelRequestedAt >= this.cancelGraceMs) {
            // 未查到且已过撤单宽限，但尚未过 validTo，保持 unknown 等待到期后链上确认
            this.notePendingCowOrder(order, 'CoW API 查无此单，等待过期后链上复核');
          }
        }
      } catch (error) {
        if (signal.aborted || epoch !== this.walletEpoch) break;
        const reason = sanitizeExecError(error);
        this.consecutiveCowErrors++;
        if (order.side === 'buy_apx' && order.tierIndex !== null) erroredBuyTiers.add(order.tierIndex);
        // 单次查单 503/429 抖动不将已确认 open 订单降级为 unknown（防破坏槽位核算、误撤无辜档位或丢失 natural_expired）
        this.noteTransientOpenCowError(order, reason);
        this.log(`查询 CoW 订单 ${order.orderUid.slice(0, 12)} 失败：${reason}`);
        if (this.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS && this.status === 'running' && this.mode === 'live') {
          this.freezeCowBuyLadder(`CoW OrderBook API 连续异常 ${this.consecutiveCowErrors} 次：${reason}`);
        }
        // P1 #3：过期后单次 CoW API 查询失败绝不直接落入无明细异常熔断；
        // 对已落盘预对冲数量的订单可直接凭主网 finalized Trade 证据完成晋升；其余订单保留待核对态按有界次数重试，仅耗尽后才转链上无明细核查。
        if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
          const hasPersistedProvisional = isActiveProvisionalFill(order)
            && order.provisionalSellRaw != null
            && order.provisionalBuyRaw != null;
          if (hasPersistedProvisional || this.isExitForAttention(order)) {
            const promo = await this.reconcileCowWithoutDetails(
              order,
              signal,
              `CoW API 查询失败（改用已落盘预对冲数量核验主网终局）：${reason}`,
            );
            recordFill(promo);
            const afterPromo = this.store.getCowOrder(order.orderUid);
            if (!afterPromo || !isTrackingCowStatus(afterPromo.status)) {
              this.expiredCowLookupFailures.delete(lookupFailKey);
            }
          } else {
            const failCount = (this.expiredCowLookupFailures.get(lookupFailKey) ?? 0) + 1;
            this.expiredCowLookupFailures.set(lookupFailKey, failCount);
            if (failCount < MAX_EXPIRED_COW_LOOKUP_RETRIES) {
              this.noteTransientOpenCowError(
                order,
                `CoW API 查单失败（${failCount}/${MAX_EXPIRED_COW_LOOKUP_RETRIES}），暂保留待核对并在下一拍重试：${reason}`,
              );
            } else {
              if (order.status === 'open' && order.cancelRequestedAt === null) {
                this.store.markCowNaturalExpired(order.orderUid);
              }
              recordFill(await this.reconcileCowWithoutDetails(
                order,
                signal,
                `${reason}（过期后连续 ${failCount} 次查单失败，转链上终局核对）`,
              ));
              const afterFallback = this.store.getCowOrder(order.orderUid);
              if (!afterFallback || !isTrackingCowStatus(afterFallback.status)) {
                this.expiredCowLookupFailures.delete(lookupFailKey);
              }
            }
          }
        }
      }
    }
    return { hadAnyLiveFill, filledBuyTiers, erroredBuyTiers };
  }

  private async reconcileObserveCowOrder(
    order: ApyxCowOrderRecord,
    snap: ApyxSnapshotView,
    nowMs: number,
    nowSec: number,
    signal: AbortSignal,
  ): Promise<bigint> {
    if (order.status === 'canceling') {
      this.store.updateCowOrder({ ...order, status: 'canceled', updatedAt: nowMs });
      return 0n;
    }
    if (nowSec >= order.validTo) {
      this.store.updateCowOrder({ ...order, status: 'expired', updatedAt: nowMs });
      return 0n;
    }
    const orderAsset: ApyxBaseAsset = order.baseAsset ?? (order.buyToken === APY_LOWER || order.sellToken === APY_LOWER ? 'apyUSD' : 'apxUSD');
    const curveSell = curveSpotPriceForAsset(snap, orderAsset, 'sell');
    const curveBuy = curveSpotPriceForAsset(snap, orderAsset, 'buy');
    if ((order.side === 'buy_apx' && curveSell !== null && curveSell <= order.limitPriceUsd)
        || (order.side === 'sell_apx' && curveBuy !== null && curveBuy >= order.limitPriceUsd)) {
      const res = await this.accountCowFill(order, order.sellAmountRaw, order.buyAmountRaw, signal);
      return res.buyUsdcRaw;
    }
    return 0n;
  }

  private effectiveHedgeRatioForSnapshot(snap: ApyxSnapshotView, cfg: ApyxExecConfig, liveEstimatedCr: number | null): number {
    return computeEffectiveHedgeRatio({
      baseHedgeRatio: cfg.hedgeRatio,
      cappedCrAtCap: snap.protocol.cappedCrAtCap,
      cappedCr: snap.protocol.cappedCr,
      liveEstimatedCr,
    });
  }

  /** 返回成交摘要：isLiveFill 驱动外层统一强刷钱包，buyUsdcRaw 驱动买单成交后 L054 余额证明与超额回撤。 */
  private async accountCowFill(order: ApyxCowOrderRecord, sold: string, bought: string, signal: AbortSignal, finalized?: CowBlockProof & { number?: number }): Promise<CowFillResult> {
    const params = { orderUid: order.orderUid, executedSellRaw: sold, executedBuyRaw: bought, updatedAt: this.now(), finalized };
    const snap = this.getMonitorSnapshot();
    const cfg = this.configState.config;
    const bookNow = this.hedger.lastBook();
    const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : snap.strc.markPrice;
    const anchorNow = this.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, this.now(), bookNow !== null);
    const effectiveRatio = this.effectiveHedgeRatioForSnapshot(snap, cfg, anchorNow.liveEstimatedCr);
    let claim;
    try {
      claim = order.side === 'buy_apx'
        ? this.store.claimBuyFillAndOpenPosition({ ...params, positionId: randomUUID(), hedgeRatio: effectiveRatio })
        : this.store.claimSellFillAndRecordExit(params);
    } catch (error) {
      await this.markCowAttention(order, `认领 CoW 成交失败：${sanitizeExecError(error)}（卖出 ${sold}，买入 ${bought}）`);
      return NO_COW_FILL;
    }
    if (!claim) return NO_COW_FILL;
    if (order.side === 'buy_apx') {
      await this.hedgeOpenedPosition(claim.order, claim.position, claim.deltaApxRaw, claim.deltaUsdcRaw, signal);
    } else {
      await this.unwindAfterSellFill(claim.position, signal);
    }
    const buyUsdcRaw = order.side === 'buy_apx' ? claim.deltaUsdcRaw : 0n;
    return {
      isLiveFill: order.mode === 'live',
      buyUsdcRaw,
      blockNumber: finalized?.number ?? null,
    };
  }

  /** 红线 #2 (d)：当 >2 块重组否定先前 2 确认预对冲成交时，先单事务原子落盘状态，再异步 reduceOnly 平清预对冲空单并停机告警。 */
  private async handleProvisionalReorgNegation(
    order: ApyxCowOrderRecord,
    detail: string,
    signal: AbortSignal,
  ): Promise<void> {
    const reverted = this.store.markProvisionalReorgReverted(order.orderUid, detail, this.now());
    if (!reverted) return;
    await this.finishProvisionalReorgNegation(reverted.order, reverted.position, reverted.fullReason, signal);
  }

  /** R3 P1：执行预对冲重组否定后的异步闭环（买单 reduceOnly 平清孤儿空单、确认 attention 标记、熔断停机与告警）。 */
  private async finishProvisionalReorgNegation(
    order: ApyxCowOrderRecord,
    position: ApyxPositionRecord | null,
    fullReason: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.log(fullReason);
    this.onAlert?.('apyx-fault', `【Apyx 深重组否定预对冲】${fullReason}`);
    if (order.side === 'buy_apx' && position) {
      const posId = position.id;
      await this.enqueuePositionWork(posId, async () => {
        const latest = this.store.getPosition(posId);
        if (!latest || latest.status === 'closed') return;
        const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          await this.hedger.unwindShort(latest.id, this.configState.config, signal, {
            manualClose: true,
            reorgUnwind: true,
          });
        }
        const afterUnwind = this.store.getPosition(posId);
        if (afterUnwind && afterUnwind.status !== 'closed' && afterUnwind.status !== 'attention') {
          this.store.updatePosition({
            ...afterUnwind,
            status: 'attention',
            attentionReason: fullReason,
            updatedAt: this.now(),
          });
        }
      });
    } else if (order.side === 'sell_apx' && position) {
      // P0-2（红线 #2 d）：退出卖单 2 确认预平空遭深重组否定时，链上仍持有 apxUSD 而 STRC 空单可能已平清（裸多风险），必须转 attention 阻断静默复启
      const posId = position.id;
      const sellReorgReason = fullReason.includes('退出卖单预平空遭重组否定')
        ? fullReason
        : `${fullReason}；退出卖单预平空遭重组否定，链上仍持有 apxUSD 而 STRC 空单已平清（裸多风险），请立即人工核对并重补对冲或卖出`;
      await this.enqueuePositionWork(posId, async () => {
        const latest = this.store.getPosition(posId);
        if (!latest || latest.status === 'closed') return;
        if (latest.status !== 'attention' || latest.attentionReason !== sellReorgReason) {
          this.store.updatePosition({
            ...latest,
            status: 'attention',
            attentionReason: sellReorgReason,
            updatedAt: this.now(),
          });
        }
      });
    }
    await this.triggerHalt(fullReason);
  }

  private async checkProvisionalOrderReorg(
    order: ApyxCowOrderRecord,
    contextReason: string,
    signal: AbortSignal,
  ): Promise<'canonical' | 're_included_pending' | 'negated' | 'unknown'> {
    if (order.provisionalState !== 'provisional_hedging' && order.provisionalState !== 'provisional_hedged') return 'canonical';
    if (order.provisionalBlockNumber == null || !order.provisionalBlockHash || !this.wallet) return 'unknown';
    const expectedHash = lower(order.provisionalBlockHash);
    if (!HASH_HEX_RE.test(expectedHash)) return 'unknown';
    const rpc = this.rpcForWallet(this.wallet, signal);

    // P2 #2：在成对链上读取间锁定同一规范 latest blockHash（requireCanonical=true）并核验高度与哈希连续性，
    // 绝不因两次未锁块 RPC 读到滞后节点或裂脑分叉而误平空单与熔断。
    let pinnedLatest: { number: number; hash: string };
    let observedProvHash: string;
    let latestFilled: bigint;
    try {
      const [chainReply, latestReply, provBlockReply] = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
        { method: 'eth_getBlockByNumber', params: [toQuantity(order.provisionalBlockNumber), false] },
      ]);
      if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) return 'unknown';
      if (!latestReply?.ok || latestReply.result == null || !provBlockReply?.ok || provBlockReply.result == null) return 'unknown';
      const latest = parseApyxBlockHeader(latestReply.result);
      const provBlock = parseApyxBlockHeader(provBlockReply.result);
      if (latest.number < order.provisionalBlockNumber || provBlock.number !== order.provisionalBlockNumber) return 'unknown';
      if (provBlock.hash === expectedHash) return 'canonical';
      if (latest.number === order.provisionalBlockNumber && provBlock.hash !== latest.hash) return 'unknown';
      pinnedLatest = { number: latest.number, hash: latest.hash };
      observedProvHash = provBlock.hash;

      const fillCall = { to: SETTLEMENT_LOWER, data: encodeCowFilledAmountCall(order.orderUid) };
      const [chain2, latestCheckReply, provCheckReply, fillReply] = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: [toQuantity(pinnedLatest.number), false] },
        { method: 'eth_getBlockByNumber', params: [toQuantity(order.provisionalBlockNumber), false] },
        { method: 'eth_call', params: [fillCall, { blockHash: pinnedLatest.hash, requireCanonical: true }] },
      ]);
      if (!chain2?.ok || quantity(chain2.result) !== ETH_MAINNET_CHAIN_ID) return 'unknown';
      if (!latestCheckReply?.ok || latestCheckReply.result == null || !provCheckReply?.ok || provCheckReply.result == null) return 'unknown';
      const latestCheck = parseApyxBlockHeader(latestCheckReply.result);
      const provCheck = parseApyxBlockHeader(provCheckReply.result);
      if (latestCheck.number !== pinnedLatest.number || latestCheck.hash !== pinnedLatest.hash) return 'unknown';
      if (provCheck.number !== order.provisionalBlockNumber || provCheck.hash !== observedProvHash || provCheck.hash === expectedHash) {
        return 'unknown';
      }
      if (!fillReply?.ok || typeof fillReply.result !== 'string' || !HASH_HEX_RE.test(fillReply.result)) return 'unknown';
      latestFilled = BigInt(fillReply.result);
    } catch {
      return 'unknown';
    }

    // P1-3：原预确认区块哈希被替换时，按已锁定规范 blockHash 核查 GPv2Settlement.filledAmount(orderUid)，区分「兄弟块重入规范链」与「真正否定成交」
    const expectedSell = order.provisionalSellRaw != null ? BigInt(order.provisionalSellRaw) : BigInt(order.sellAmountRaw);
    const expectedBuy = order.provisionalBuyRaw != null ? BigInt(order.provisionalBuyRaw) : BigInt(order.buyAmountRaw);
    if (expectedSell > 0n && latestFilled === expectedSell) {
      let refreshed = null;
      try {
        refreshed = await readOnchainCowProvisionalFill(rpc, order, expectedSell, expectedBuy, this.provisionalConfirmations);
      } catch {
        refreshed = null;
      }
      if (refreshed) {
        this.store.updateProvisionalOrderBlock(order.orderUid, refreshed.blockNumber, refreshed.blockHash, this.now());
        this.log(
          `CoW 单 ${order.orderUid.slice(0, 12)} 原块 #${order.provisionalBlockNumber} 遭兄弟块重组但交易已重入规范块 #${refreshed.blockNumber}（${refreshed.confirmations} 确认），已刷新预确认块并保留对冲`,
        );
        return 'canonical';
      }
      return 're_included_pending';
    }
    if (latestFilled === 0n || latestFilled === COW_INVALIDATED_FILLED_AMOUNT) {
      await this.handleProvisionalReorgNegation(
        order,
        `${contextReason}，原预确认区块 #${order.provisionalBlockNumber}（${order.provisionalBlockHash.slice(0, 10)}…）已在规范块 #${pinnedLatest.number}（${pinnedLatest.hash.slice(0, 10)}…）下被替换为 ${observedProvHash.slice(0, 10)}… 且锁块 filledAmount=${latestFilled === 0n ? '0' : 'INVALIDATED'}`,
        signal,
      );
      return 'negated';
    }
    return 'unknown';
  }

  /** 红线 #2 (a)(b)：在 finalized 尚未追上时，经 >=2 确认规范 Trade 日志 + filledAmount 核验后先落盘再执行快轨预对冲，绝不释放买单槽位。 */
  private async maybeExecuteProvisionalPreHedge(
    local: ApyxCowOrderRecord,
    sold: bigint,
    bought: bigint,
    signal: AbortSignal,
  ): Promise<CowFillResult> {
    if (local.mode !== 'live' || local.provisionalState !== null || !this.wallet) return NO_COW_FILL;
    const orphan = local.side === 'buy_apx' ? local.tierIndex === null : local.positionId === null;
    if (orphan || this.store.wasArchivedCowOrder(local.orderUid)) return NO_COW_FILL;
    if (this.tradingAddress() !== local.owner.toLowerCase() || this.walletMode() !== local.walletMode) return NO_COW_FILL;
    if (!isTrackingCowStatus(local.status)) return NO_COW_FILL;

    const epoch = this.walletEpoch;
    let prov;
    try {
      const rpc = this.rpcForWallet(this.wallet, signal);
      prov = await readOnchainCowProvisionalFill(rpc, local, sold, bought, this.provisionalConfirmations);
    } catch {
      return NO_COW_FILL;
    }
    if (!prov || epoch !== this.walletEpoch || signal.aborted) return NO_COW_FILL;

    const cfg = this.configState.config;
    if (local.side === 'buy_apx') {
      const snap = this.getMonitorSnapshot();
      const bookNow = this.hedger.lastBook();
      const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : snap.strc.markPrice;
      const anchorNow = this.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, this.now(), bookNow !== null);
      const effectiveRatio = this.effectiveHedgeRatioForSnapshot(snap, cfg, anchorNow.liveEstimatedCr);
      // 红线 #2 (a)：发 Binance 空单前原子落盘 provisional_hedging（L212），买单仍保持 tracking 不释放预算槽位（红线 #2 b）
      const claim = this.store.claimProvisionalBuyFill({
        orderUid: local.orderUid,
        positionId: randomUUID(),
        hedgeRatio: effectiveRatio,
        executedSellRaw: prov.sold,
        executedBuyRaw: prov.bought,
        blockNumber: prov.blockNumber,
        blockHash: prov.blockHash,
        updatedAt: this.now(),
      });
      if (!claim) return NO_COW_FILL;
      // P0-3：买单预对冲状态推进纳入 positionId 串行互斥
      await this.enqueuePositionWork(claim.position.id, async () => {
        const latestPos = this.store.getPosition(claim.position.id);
        if (!latestPos || latestPos.status !== 'provisional_hedging') return;
        const res = await this.hedger.hedgePosition(latestPos.id, cfg, signal, { provisional: true });
        if (res.ok) {
          this.store.markProvisionalHedged(local.orderUid, latestPos.id, this.now());
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 2 确认快轨预对冲完成】CoW 买单 ${local.orderUid.slice(0, 12)} 已在区块 #${prov.blockNumber}（${prov.confirmations} 确认）预做空 STRCUSDT ${res.filledQty}（均价 $${res.avgPrice ?? '-'}），槽位将待 finalized 终局后再释放`,
          );
        }
      });
      // P1-8：买单 2-conf 预对冲落盘后返回实盘成交摘要，驱动统一 needsPostFillRefresh 与 unverifiedLiveBuyFills 扣减
      return { isLiveFill: true, buyUsdcRaw: BigInt(prov.sold), blockNumber: prov.blockNumber };
    }

    const targetPosId = local.positionId!;
    // P0-3 + P2-5：卖单 2-conf 预平空纳入 positionId 串行互斥，并在检测到 ADL 漂移时立即告警熔断
    const sellOutcome = await this.enqueuePositionWork(targetPosId, async (): Promise<{ claimed: boolean; adlHaltReason: string | null }> => {
      // 人工平空/异常仓仍可在 finalized 时认领真实卖出，等待期间不触发新的预平空。
      if (this.store.getPosition(targetPosId)?.status === 'attention') return { claimed: false, adlHaltReason: null };
      const claim = this.store.claimProvisionalSellFill({
        orderUid: local.orderUid,
        executedSellRaw: prov.sold,
        executedBuyRaw: prov.bought,
        blockNumber: prov.blockNumber,
        blockHash: prov.blockHash,
        updatedAt: this.now(),
      });
      if (!claim) return { claimed: false, adlHaltReason: null };
      const netShort = sub(claim.position.hedgedStrcQty, claim.position.unwoundStrcQty);
      if (cmp(netShort, '0') > 0) {
        const res = await this.hedger.unwindShort(claim.position.id, cfg, signal, {
          provisionalSoldApxRaw: sold,
          preferMaker: true,
        });
        if (res.ok) {
          this.store.markProvisionalHedged(local.orderUid, null, this.now());
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 2 确认快轨预平空完成】CoW 卖单 ${local.orderUid.slice(0, 12)} 已在区块 #${prov.blockNumber}（${prov.confirmations} 确认）预平空 STRCUSDT ${res.filledQty}，等待 finalized 终局结清`,
          );
        }
        if (res.adlDetected) {
          const reason = `卖单 2 确认快轨预平空过程中检测到 Binance ADL 漂移（缺口 ${res.adlDeficit ?? '0'} STRC），已平清远端可平空仓，须人工核对`;
          const after = this.store.getPosition(claim.position.id);
          if (after && after.status !== 'closed' && after.status !== 'attention') {
            this.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: this.now() });
          }
          this.onAlert?.('apyx-fault', `【Apyx 预平空 ADL 漂移熔断】持仓 ${claim.position.id.slice(0, 8)} ${reason}`);
          return { claimed: true, adlHaltReason: reason };
        }
      } else {
        this.store.markProvisionalHedged(local.orderUid, null, this.now());
      }
      return { claimed: true, adlHaltReason: null };
    });
    if (sellOutcome.adlHaltReason) {
      await this.triggerHalt(sellOutcome.adlHaltReason);
    }
    if (!sellOutcome.claimed) return NO_COW_FILL;
    return { isLiveFill: true, buyUsdcRaw: 0n, blockNumber: prov.blockNumber };
  }

  private async markCowAttention(order: ApyxCowOrderRecord, detail: string, fill?: { sold: bigint; bought: bigint }): Promise<void> {
    const reason = `CoW 单 ${order.orderUid.slice(0, 12)} 待人工核对：${detail}。请核对钱包收付与 STRC 对冲`;
    if (this.store.recordCowFillAttention({
      orderUid: order.orderUid, previousStatus: order.status, fill, reason, positionId: randomUUID(),
      hedgeRatio: this.configState.config.hedgeRatio, now: this.now(),
    })) await this.triggerHalt(reason);
  }

  private async withCowProof<T>(uid: string, stage: 'expiry' | 'trade', read: (progress: CowProofProgress) => Promise<T>): Promise<T> {
    const epoch = this.walletEpoch;
    const key = cowProofKey(uid, stage);
    const before = this.store.getMeta(key);
    const progress = restoreCowProof(before);
    try {
      return await read(progress);
    } finally {
      const next = progress.work ? JSON.stringify(progress.work) : null;
      if (!this.closed && epoch === this.walletEpoch && next !== before) {
        this.store.tx(() => {
          if (this.store.getMeta(key) === before) this.store.setMeta(key, next);
        });
      }
    }
  }

  private readCowFillAt(rpc: RpcClient, uid: string): Promise<CowFinalizedFill> {
    return this.withCowProof(uid, 'expiry', progress => readOnchainCowFilledAmount(rpc, uid, progress));
  }

  private async tryReadCowFill(order: ApyxCowOrderRecord, signal: AbortSignal): Promise<CowOrderEvidence | null> {
    const epoch = this.walletEpoch;
    try {
      const uid = unpackCowOrderUid(order.orderUid);
      if (uid.owner !== order.owner.toLowerCase() || uid.validTo !== order.validTo) throw new Error('本地交易主体或有效期与 UID 不一致');
    } catch (error) {
      await this.markCowAttention(order, sanitizeExecError(error));
      return null;
    }
    try {
      if (!this.wallet) throw new Error('未配置主网 RPC');
      const fill = await this.readCowFillAt(this.rpcForWallet(this.wallet, signal), order.orderUid);
      return epoch === this.walletEpoch && !signal.aborted ? { ...fill, walletEpoch: epoch } : null;
    } catch (error) {
      if (!signal.aborted && epoch === this.walletEpoch) this.notePendingCowOrder(order, `等待主网 finalized 规范区块核验：${sanitizeExecError(error)}`);
      return null;
    }
  }

  private async verifyCowAmounts(order: ApyxCowOrderRecord, fill: CowOrderEvidence, sold: bigint, bought: bigint, signal: AbortSignal): Promise<boolean> {
    if (fill.walletEpoch !== this.walletEpoch || signal.aborted) return false;
    const finalExpiry = fill.coversExpiry && this.now() >= (order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
    let reason: string;
    if (fill.amount !== sold) {
      reason = `CoW 报全额成交，主网 finalized 的 filledAmount=${fill.amount} 与签名卖量 ${sold} 不一致`;
    } else {
      try {
        if (!this.wallet) throw new Error('未配置主网 RPC');
        const rpc = this.rpcForWallet(this.wallet, signal);
        const matches = await this.withCowProof(order.orderUid, 'trade', progress => matchesFinalizedCowTrade(rpc, fill, order, sold, bought, progress));
        if (fill.walletEpoch !== this.walletEpoch || signal.aborted) return false;
        if (matches) return true;
      } catch (error) {
        if (!signal.aborted && fill.walletEpoch === this.walletEpoch) this.notePendingCowOrder(order, `等待主网最终 Trade 日志核验：${sanitizeExecError(error)}`);
        return false;
      }
      reason = `主网 finalized 的 filledAmount=${fill.amount}，同一 UID 的最终 GPv2 Trade 与订单簿收付不一致`;
    }
    if (finalExpiry || (fill.amount > 0n && fill.amount !== sold)) {
      await this.markCowAttention(order, reason);
    } else {
      this.notePendingCowOrder(order, `${reason}，等待最终链覆盖有效期及结算宽限`);
    }
    return false;
  }

  /** 返回成交摘要：isLiveFill 驱动外层统一强刷钱包，buyUsdcRaw/blockNumber 驱动买单成交后 L054 余额证明。 */
  private async applyRemoteCowOrderState(
    observed: ApyxCowOrderRecord,
    remote: CowRemoteOrder,
    signal: AbortSignal,
    chainFill?: CowOrderEvidence,
  ): Promise<CowFillResult> {
    if (signal.aborted || (chainFill && chainFill.walletEpoch !== this.walletEpoch)) return NO_COW_FILL;
    const local = this.store.getCowOrder(observed.orderUid);
    if (!local) return NO_COW_FILL;
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const afterGrace = nowSec >= local.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
    const tracking = isTrackingCowStatus(local.status);
    if (local.status === 'attention') return this.isExitForAttention(local)
      ? await this.reconcileCowWithoutDetails(local, signal, '重新核对原卖单的最终收付', chainFill) : NO_COW_FILL;
    if (!tracking && !hasReportedCowFill(remote)) return NO_COW_FILL;
    const sold = BigInt(remote.executedSellAmount);
    const bought = BigInt(remote.executedBuyAmount);
    // 重启时订单簿可能仍返回重组前的盈余。已经认领的最终 Trade 不能被迟到的回报覆盖。
    if (local.status === 'filled' && BigInt(local.accountedApxRaw) === BigInt(local.side === 'buy_apx' ? local.executedBuyRaw : local.executedSellRaw)
        && ((sold === BigInt(local.executedSellRaw) && bought === BigInt(local.executedBuyRaw)) || this.store.hasFinalizedCowFill(local.orderUid))) return NO_COW_FILL;
    try {
      verifyApyxCowOrder(remote, local.owner, local.walletMode === 'vault' ? 'eip1271' : 'eip712', local);
      verifyApyxCowExecution(remote);
    } catch (error) {
      const reason = sanitizeExecError(error);
      if (chainFill || afterGrace || !tracking) {
        return await this.reconcileCowWithoutDetails(local, signal, reason, chainFill);
      } else {
        this.notePendingCowOrder(local, reason);
      }
      return NO_COW_FILL;
    }

    if (remote.status === 'fulfilled') {
      const fill = chainFill ?? await this.tryReadCowFill(local, signal);
      // 红线 #2：当主网 finalized 尚未覆盖该成交时，先走 >=2 确认快轨预对冲（绝不释放槽位）；若先前已预对冲则持续检测深重组。
      if (!fill || (fill.amount === 0n && !fill.coversExpiry)) {
        let provFill: CowFillResult = NO_COW_FILL;
        if (local.provisionalState === null) {
          provFill = await this.maybeExecuteProvisionalPreHedge(local, sold, bought, signal);
        } else {
          await this.checkProvisionalOrderReorg(local, '等待 finalized 期间检测预确认区块规范性', signal);
        }
        if (!fill) return provFill;
        if (!provFill.isLiveFill) {
          this.notePendingCowOrder(local, `CoW 报全额成交，主网 finalized 的 filledAmount=${fill.amount}，等待最终链覆盖有效期及结算宽限`);
        }
        return provFill;
      }
      // R3 P1：finalized 已覆盖有效期且宽限已过但链上仍为 0 成交，且曾做过预对冲 -> 单事务原子归档并转 reorg_reverted / 标仓 / 写停机，再异步平空与停机
      if (fill.amount === 0n && fill.coversExpiry && afterGrace
          && (local.provisionalState === 'provisional_hedging' || local.provisionalState === 'provisional_hedged')) {
        const archived = this.store.archiveFinalizedProvisionalNegation(
          local,
          'expired',
          fill,
          '主网 finalized 已覆盖订单有效期与结算宽限且 filledAmount=0，确认先前 2 确认预对冲成交未进入最终链',
          this.now(),
        );
        if (archived) {
          await this.finishProvisionalReorgNegation(archived.order, archived.position, archived.fullReason, signal);
        }
        return NO_COW_FILL;
      }
      if (fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT
          && (isActiveProvisionalFill(local) || this.isExitForAttention(local))) {
        return await this.reconcileCowWithoutDetails(local, signal, '核对原单的最终收付', fill);
      }
      if (!await this.verifyCowAmounts(local, fill, sold, bought, signal) || fill.walletEpoch !== this.walletEpoch || signal.aborted) return NO_COW_FILL;
      // RPC 在途时，另一条恢复路径可能已经记账、撤单或改变钱包。
      const current = this.store.getCowOrder(local.orderUid);
      if (!current || current.status === 'attention') return NO_COW_FILL;
      if (current.status === 'filled' && sold === BigInt(current.executedSellRaw) && bought === BigInt(current.executedBuyRaw)) return NO_COW_FILL;
      const orphan = current.side === 'buy_apx' ? current.tierIndex === null : current.positionId === null;
      if (!isTrackingCowStatus(current.status) || orphan || this.store.wasArchivedCowOrder(current.orderUid)
          || this.tradingAddress() !== current.owner.toLowerCase() || this.walletMode() !== current.walletMode) {
        await this.markCowAttention(current, `最终链确认卖出 ${sold}、买入 ${bought}，需核对历史归档、订单归属和既有对冲`, { sold, bought });
        return NO_COW_FILL;
      }
      // 红线 #2 (c)：若该 orderUid 已完成 2 确认预对冲，finalized 到达按 UID 精确去重终结，绝不双倍对冲或双倍平空！
      if (current.provisionalState === 'provisional_hedging' || current.provisionalState === 'provisional_hedged') {
        return await this.promoteFinalizedProvisionalOrder(current, remote.executedSellAmount, remote.executedBuyAmount, fill, signal);
      }
      return await this.accountCowFill(current, remote.executedSellAmount, remote.executedBuyAmount, signal, fill);
    }
    if (chainFill) {
      return await this.reconcileCowWithoutDetails(local, signal, `订单簿报告 ${remote.status} 未成交`, chainFill);
    }

    // 非 fulfilled 状态下若先前曾做过 2 确认预对冲，立即检测是否发生深重组
    if (isActiveProvisionalFill(local)) {
      const reorgOutcome = await this.checkProvisionalOrderReorg(local, `订单簿回报状态变为 ${remote.status}`, signal);
      if (reorgOutcome === 'negated') {
        // #68 P1：handleProvisionalReorgNegation 已标 reorg_reverted 并经 triggerHalt -> cancelAllActiveBuyOrders 撤销活买单，绝不用旧 local 快照覆写回 open
        return NO_COW_FILL;
      }
    }

    if (remote.status === 'expired' || nowSec >= local.validTo) {
      // 仅对正常 open 且未发起过撤单的买单落盘 natural_expired 接力标记，严防 prepared/unknown/canceling 被漂白
      if (local.side === 'buy_apx' && local.status === 'open' && local.cancelRequestedAt === null) {
        this.store.markCowNaturalExpired(local.orderUid);
      }
      if (afterGrace) {
        return await this.reconcileCowWithoutDetails(local, signal);
      } else {
        this.notePendingCowOrder(local, '订单到期，等待结算宽限和主网最终区块核验');
      }
      return NO_COW_FILL;
    }

    if (remote.status === 'cancelled') {
      const canceling = { ...local, status: 'canceling' as const, updatedAt: nowMs,
        cancelRequestedAt: local.cancelRequestedAt,
        error: '等待主网最终确认作废或到期零成交' };
      this.store.updateCowOrder(canceling);
      return await this.reconcileCowWithoutDetails(canceling, signal, '订单簿报告 cancelled');
    }

    if (remote.status === 'open') {
      const orphan = local.side === 'buy_apx' ? local.tierIndex === null : local.positionId === null;
      if (local.status === 'canceling' || local.cancelRequestedAt !== null || orphan || (local.provisionalState === 'reorg_reverted' && nowSec < local.validTo)) {
        if (local.walletMode === 'vault') {
          // Vault 模式下若链上作废/递增代次/emergencyPause 已发出（cancelRequestedAt !== null）或在途，绝不因 CoW API 索引延迟重复打链上交易
          if (local.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(local)) {
            await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 Vault 链上撤单', signal);
          }
        } else {
          // EOA 模式下先前撤单失败或未生效，远端仍处于 open 时立即持续重发链下撤单
          await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 CoW 撤单', signal);
        }
      } else if (local.provisionalState === null && (local.status !== 'open' || local.error !== null)) {
        this.store.updateCowOrder({ ...local, status: 'open', updatedAt: nowMs, error: null });
      }
    }
    return NO_COW_FILL;
  }

  private noteTransientOpenCowError(order: ApyxCowOrderRecord, reason: string): void {
    const current = this.store.getCowOrder(order.orderUid);
    if (!current) return;
    if (current.status === 'open') {
      this.store.updateCowOrder({ ...current, updatedAt: this.now(), error: reason });
      return;
    }
    this.notePendingCowOrder(order, reason);
  }

  private notePendingCowOrder(order: ApyxCowOrderRecord, reason: string): void {
    const current = this.store.getCowOrder(order.orderUid);
    if (!current) return;
    if (!isTrackingCowStatus(current.status)) {
      // 冷启动发现旧终态有新的成交回报，缺最终证据时留给下一轮账户历史核对。
      if (current.status === order.status && current.status !== 'attention'
          && !this.store.deferArchivedCowOrder(current, this.now(), reason)) throw new Error(reason);
      return;
    }
    this.store.updateCowOrder({ ...current, status: current.status === 'canceling' ? 'canceling' : 'unknown',
      updatedAt: this.now(), error: reason });
  }

  private async promoteFinalizedProvisionalOrder(
    current: ApyxCowOrderRecord,
    executedSellRaw: string,
    executedBuyRaw: string,
    fill: CowOrderEvidence,
    signal: AbortSignal,
  ): Promise<CowFillResult> {
    try {
      const claimParams = { orderUid: current.orderUid, executedSellRaw, executedBuyRaw, updatedAt: this.now(), finalized: fill };
      if (current.side === 'buy_apx') {
        if (!current.positionId) throw new Error('预对冲买单缺少关联持仓');
        const finalizedBuy = await this.enqueuePositionWork(current.positionId, async () =>
          fill.walletEpoch === this.walletEpoch && !signal.aborted ? this.store.finalizeProvisionalBuyFill(claimParams) : null);
        if (!finalizedBuy) return NO_COW_FILL;
        if (finalizedBuy.haltReason) {
          await this.triggerHalt(finalizedBuy.haltReason, {
            ...finalizedBuy.order, binanceAccountKey: finalizedBuy.order.binanceAccountKey ?? finalizedBuy.position.binanceAccountKey,
          });
        } else if (finalizedBuy.position.status === 'hedging') {
          await this.hedgeOpenedPosition(finalizedBuy.order, finalizedBuy.position, finalizedBuy.deltaApxRaw, finalizedBuy.deltaUsdcRaw, signal);
        }
        return { isLiveFill: current.mode === 'live', buyUsdcRaw: finalizedBuy.deltaUsdcRaw, blockNumber: fill.number };
      }
      const finalizedSell = this.store.finalizeProvisionalSellFill(claimParams);
      if (!finalizedSell) return NO_COW_FILL;
      await this.unwindAfterSellFill(finalizedSell.position, signal);
      return { isLiveFill: current.mode === 'live', buyUsdcRaw: 0n, blockNumber: fill.number };
    } catch (error) {
      await this.markCowAttention(current, `预对冲订单终局核对失败：${sanitizeExecError(error)}`);
      return NO_COW_FILL;
    }
  }

  private isExitForAttention(order: ApyxCowOrderRecord): boolean {
    return order.side === 'sell_apx' && order.positionId !== null && order.provisionalState === null
      && this.tradingAddress() === order.owner.toLowerCase() && this.walletMode() === order.walletMode
      && this.store.getPosition(order.positionId)?.status === 'attention';
  }

  private async reconcileCowWithoutDetails(
    order: ApyxCowOrderRecord, signal: AbortSignal, reason = '订单簿未提供可核实的成交明细', chainFill?: CowOrderEvidence,
  ): Promise<CowFillResult> {
    const fill = chainFill ?? await this.tryReadCowFill(order, signal);
    if (!fill || fill.walletEpoch !== this.walletEpoch || signal.aborted) return NO_COW_FILL;
    const current = this.store.getCowOrder(order.orderUid);
    if (!current || (current.status !== order.status && !isTrackingCowStatus(current.status))) return NO_COW_FILL;
    const afterGrace = Math.floor(this.now() / 1000) >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
    const detail = `${reason}，主网 finalized 的 filledAmount=${fill.amount}`;
    const invalidated = fill.amount === COW_INVALIDATED_FILLED_AMOUNT;
    // 同一 FOK 可在重组后以不同盈余结算。最终收付由规范 Trade 决定，预确认数量仅用于核对原仓与已有对冲。
    const provisional = isActiveProvisionalFill(current) && current.provisionalSellRaw != null && current.provisionalBuyRaw != null;
    const zeroOrInvalidated = invalidated || fill.amount === 0n;
    const exitFromAttention = current.side === 'sell_apx' && current.positionId !== null && current.provisionalState === null
      && this.store.getPosition(current.positionId)?.status === 'attention';
    if (current.status === 'attention' || (zeroOrInvalidated && exitFromAttention)) {
      if (!this.isExitForAttention(current) || fill.orderUid !== current.orderUid) return NO_COW_FILL;
      if (zeroOrInvalidated) {
        const id = this.store.archiveUnfilledExitForAttention(current.orderUid, fill, this.now());
        if (id) this.tryFinalizePosition(id, true);
        return NO_COW_FILL;
      }
    }
    if (!invalidated && fill.amount > 0n && (provisional || this.isExitForAttention(current))) {
      let trade;
      try {
        if (!provisional) verifyStoredCowUid(current);
        if (!this.wallet) throw new Error('未配置主网 RPC');
        const rpc = this.rpcForWallet(this.wallet, signal);
        trade = await this.withCowProof(current.orderUid, 'trade', progress => readFinalizedCowTrade(rpc, fill, current, progress));
      } catch (error) {
        if (fill.walletEpoch === this.walletEpoch && !signal.aborted) this.notePendingCowOrder(current, `等待主网最终 Trade 日志核验：${sanitizeExecError(error)}`);
        return NO_COW_FILL;
      }
      if (fill.walletEpoch !== this.walletEpoch || signal.aborted) return NO_COW_FILL;
      const { sold, bought } = trade;
      if (sold !== fill.amount || sold !== BigInt(current.sellAmountRaw) || bought <= 0n || bought < BigInt(current.buyAmountRaw)) {
        await this.markCowAttention(current, `最终 Trade 卖出 ${sold}、买入 ${bought}，与 filledAmount=${fill.amount} 或签名 FOK 条款不一致`);
        return NO_COW_FILL;
      }
      const latest = this.store.getCowOrder(current.orderUid);
      if (!latest) return NO_COW_FILL;
      if (latest.status === 'filled' && sold === BigInt(latest.executedSellRaw) && bought === BigInt(latest.executedBuyRaw)) {
        return NO_COW_FILL;
      }
      if (this.isExitForAttention(latest)) {
        const pos = this.store.claimExitForAttention({ orderUid: latest.orderUid, executedSellRaw: sold.toString(),
          executedBuyRaw: bought.toString(), updatedAt: this.now(), finalized: fill });
        if (pos) {
          this.tryFinalizePosition(pos.id, true);
          return { isLiveFill: true, buyUsdcRaw: 0n, blockNumber: fill.number };
        }
        await this.markCowAttention(latest, '最终 Trade 与原仓累计或账户不一致，保留原账');
        return NO_COW_FILL;
      }
      const orphan = latest.side === 'buy_apx' ? latest.tierIndex === null : latest.positionId === null;
      if (!isTrackingCowStatus(latest.status) || orphan || this.store.wasArchivedCowOrder(latest.orderUid)
          || this.tradingAddress() !== latest.owner.toLowerCase() || this.walletMode() !== latest.walletMode) {
        await this.markCowAttention(latest, `最终链确认卖出 ${sold}、买入 ${bought}，需核对历史归档、订单归属和既有对冲`, { sold, bought });
        return NO_COW_FILL;
      }
      return await this.promoteFinalizedProvisionalOrder(latest, sold.toString(), bought.toString(), fill, signal);
    }
    if (!invalidated && !(fill.coversExpiry && afterGrace)) {
      this.notePendingCowOrder(current, `${detail}，等待完整成交明细或最终链覆盖有效期及结算宽限`);
    } else if ((invalidated && current.walletMode !== 'vault') || (!invalidated && fill.amount > 0n) || current.status === 'filled') {
      // Vault 的 invalidateOrders 只会把零写成 max；EOA 自行调用 GPv2 则可能覆盖先前成交。
      await this.markCowAttention(current, `${detail}，实际收付待核`);
    } else {
      const hadActiveProvisional = current.provisionalState === 'provisional_hedging' || current.provisionalState === 'provisional_hedged';
      const finalStatus = invalidated ? 'canceled' : 'expired';
      if (hadActiveProvisional) {
        // R3 P1：单事务原子归档 + reorg_reverted + 仓位异常 + 持久 halt_reason，消除归档与重组否定间的崩溃半状态
        const archived = this.store.archiveFinalizedProvisionalNegation(
          current,
          finalStatus,
          fill,
          `${detail}，最终链确认该预对冲订单已${invalidated ? '链上作废' : '过期零成交'}`,
          this.now(),
        );
        if (archived) {
          await this.finishProvisionalReorgNegation(archived.order, archived.position, archived.fullReason, signal);
        }
      } else {
        this.store.confirmCowArchive(current, finalStatus, fill, this.now());
      }
    }
    return NO_COW_FILL;
  }

  private async hedgeOpenedPosition(
    order: ApyxCowOrderRecord,
    pos: ApyxPositionRecord,
    deltaApxRaw: bigint,
    deltaUsdcRaw: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    await this.enqueuePositionWork(pos.id, async () => {
      const latest = this.store.getPosition(pos.id);
      if (!latest || latest.status !== 'hedging') return;
      const cfg = this.configState.config;
      const apxNum = scaleBigInt(deltaApxRaw, APYX_DECIMALS.apxUsd, 6);
      const usdcNum = scaleBigInt(deltaUsdcRaw, APYX_DECIMALS.usdc, 6);
      const avgPrice = latest.entryAvgPriceUsd;

      const hedgeRes = await this.hedger.hedgePosition(latest.id, cfg, signal);
      const updated = this.store.getPosition(latest.id);
      if (hedgeRes.ok && updated?.status === 'hedging') {
        this.store.updatePosition({ ...updated, status: 'hedged', updatedAt: this.now() });
        this.onAlert?.(
          'apyx-progress',
          `【Apyx 接针成交并完成对冲】${order.mode === 'live' ? '实盘' : '观察'}买入 ${apxNum.toFixed(2)} apxUSD（均价 $${avgPrice.toFixed(4)}，花 $${usdcNum.toFixed(2)} USDC），同步做空 STRCUSDT ${hedgeRes.filledQty}（均价 $${hedgeRes.avgPrice ?? '-'}）`,
        );
      }
    });
  }

  private async unwindAfterSellFill(
    pos: ApyxPositionRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const adlHaltReason = await this.enqueuePositionWork(pos.id, async (): Promise<string | null> => {
      const latest = this.store.getPosition(pos.id);
      if (latest?.status === 'attention' && this.store.hasManualShortClose(latest)) this.tryFinalizePosition(pos.id, true);
      if (!latest || latest.status === 'closed' || latest.status === 'attention') return null;
      let adlDetected = false;
      let adlDeficit = '0';
      if (cmp(latest.hedgedStrcQty, latest.unwoundStrcQty) > 0) {
        const unwind = await this.hedger.unwindShort(latest.id, this.configState.config, signal, { preferMaker: true });
        if (!unwind.ok) return null;
        if (unwind.adlDetected) {
          adlDetected = true;
          adlDeficit = unwind.adlDeficit ?? '0';
        }
      }
      this.tryFinalizePosition(latest.id, false);
      // P3-1：若卖出后平空检测到 ADL 漂移截断且账本仍剩残余空单未能结仓，立即转 attention 并停机告警（不依赖下一拍 running/paused 轮询）
      if (adlDetected) {
        const after = this.store.getPosition(latest.id);
        if (after && after.status !== 'closed' && after.status !== 'attention') {
          const netShort = sub(after.hedgedStrcQty, after.unwoundStrcQty);
          const minStep = this.hedger.lastRules()?.minQty ?? '0.01';
          if (!isZero(netShort) && cmp(netShort, minStep) >= 0) {
            const reason = `平空过程中检测到 Binance ADL 漂移（缺口 ${adlDeficit} STRC），已平清远端可平空仓但账本仍剩 ${netShort} STRC，须人工核对`;
            this.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: this.now() });
            this.onAlert?.('apyx-fault', `【Apyx ADL 漂移待核对】持仓 ${after.id.slice(0, 8)} ${reason}`);
            return reason;
          }
        }
      }
      return null;
    });
    if (adlHaltReason) {
      await this.triggerHalt(adlHaltReason);
    }
  }

  private tryFinalizePosition(positionId: string, forceClose: boolean): void {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed' || (pos.status === 'attention' && (!forceClose || !this.store.hasManualShortClose(pos)))) return;
    if (this.store.listUnsettledHedges().some(h => h.positionId === positionId)) return;
    if (this.store.hasUnsettledExitOrder(pos)) return;
    // P0-3：无论是否 forceClose，只要该仓仍存在未终局 provisional_hedging/provisional_hedged 买单或卖单，禁止提前标为 closed
    if (this.store.hasActiveProvisionalOrderForPosition(positionId)) return;
    const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
    const minStep = this.hedger.lastRules()?.minQty ?? '0.01';
    const apxCleared = forceClose || isPositionApxCleared(pos);
    if (!apxCleared || cmp(netShort, minStep) >= 0) return;
    if (pos.mode === 'live' && !isZero(netShort)) {
      if (pos.status !== 'attention') {
        const reason = `Binance 原仓位仍有 ${netShort} STRC 的账本差额，低于可下单量，须人工核对后归档`;
        this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
        this.onAlert?.('apyx-fault', reason);
      }
      return;
    }
    if (this.store.positionFillState(pos) !== 'verified' || (pos.mode === 'live' && pos.status === 'attention' && (this.store.hasRevertedFillForPosition(pos.id) || this.hedger.positionExecutionIssue(pos)
        || (this.tradingAddress() !== null && (this.tradingAddress() !== pos.tradingAddress?.toLowerCase() || this.walletMode() !== pos.walletMode))))) return;
    const realizedPnl = cowRealizedPnlUsd(pos);
    if (realizedPnl === null || (pos.mode === 'live' && !this.store.hasConfirmedSellTotal(pos))) {
      const reason = '累计已卖数量、实收 USDC 或成本与原仓位的已认领卖单不一致，须人工核对';
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
      this.scheduleHalt(reason);
      return;
    }

    const at = this.now();
    if (pos.status === 'attention' && !this.store.canArchiveManualShortClose(pos)) {
      if (pos.realizedPnlUsd !== realizedPnl || pos.closedAt === null) this.store.updatePosition({
        ...pos, realizedPnlUsd: realizedPnl, closedAt: pos.closedAt ?? at, updatedAt: at,
      });
      return;
    }
    this.store.updatePosition({
      ...pos,
      status: 'closed',
      attentionReason: null,
      realizedPnlUsd: realizedPnl,
      closedAt: pos.closedAt ?? at,
      updatedAt: at,
    });
    this.onAlert?.(
      'apyx-progress',
      `【Apyx 回归平仓完成】持仓 ${pos.id.slice(0, 8)}（${pos.mode === 'live' ? '实盘' : '观察'}）已结清，实现净盈亏 ${realizedPnl >= 0 ? '+' : ''}$${realizedPnl.toFixed(2)}`,
    );
  }

  /** 评估已对冲持仓是否达到回归目标或最大持仓时长，自动挂出 CoW 卖单退出（halted 时仅续平 apxUSD 已清零仓位的残余裸空 L084）。 */
  private async evaluateExitPositions(
    snap: ApyxSnapshotView,
    strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null,
    signal: AbortSignal,
    residualUnwindOnly = false,
  ): Promise<void> {
    const active = this.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
    if (active.length === 0) return;
    const cfg = this.configState.config;
    const nowMs = this.now();
    const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    const rpcFresh = snap.sources.rpc.ok && rpcAgeMs <= cfg.maxRpcStaleSec * 1000;

    for (const pos of active) {
      if (signal.aborted || this.draining) break;
      if (isPositionApxCleared(pos)) {
        // apxUSD/apyUSD 已卖清（含 >=99.5% 残尘口径）但上次平空中断留有净空单时，按 positionId 串行互斥续平 STRC 空单
        await this.enqueuePositionWork(pos.id, async () => {
          const latest = this.store.getPosition(pos.id);
          if (!latest || latest.status === 'closed' || latest.status === 'hedging' || latest.status === 'provisional_hedging' || !isPositionApxCleared(latest)) return;
          const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            await this.hedger.unwindShort(latest.id, cfg, signal, { preferMaker: !residualUnwindOnly });
          }
          this.tryFinalizePosition(latest.id, false);
        });
        continue;
      }
      if (residualUnwindOnly) continue;
      const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
      const curveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
      if (!rpcFresh || curveSell === null || curveSell <= 0) continue;

      const existingSell = this.store.listTrackingCowOrders(pos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
      if (existingSell) continue;

      const strcLive = this.resolveFreshStrcPrice(pos.mode, snap, strcBinanceBook, nowMs, maxStrcAgeMs);
      const anchor = this.computeAnchorForSnapshot(
        snap,
        strcLive.price,
        cfg.minCappedCr,
        nowMs,
        strcLive.source === 'binance_connector',
      );

      const timedOut = nowMs - pos.openedAt >= cfg.maxHoldHours * 3_600_000;
      const anchorReady = anchor.ok && anchor.anchorCr !== null;
      const posApyRate = posAsset === 'apyUSD' ? validSaneVaultRate(snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null) : null;
      const targetAnchorNav = anchorReady
        ? (posAsset === 'apyUSD' ? (posApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, posApyRate) : null) : anchor.anchorCr!)
        : null;
      // 实盘非紧急退场（无论美股盘中或休市）均须具备新鲜 Binance STRC 盘口，避免对冲端不可用时盲卖或盘中滞后退回高 cappedCr
      const liveStrcReady = pos.mode !== 'live' || strcLive.fresh;
      // S5 + P1-2：computeNetCarryDailyBps 返回「日净成本 bps」（正值=做空付资费/负 carry，负值=做空收资费/正 carry）；
      // 仅在负 carry（netCarryDailyBps > 0，持仓持续付资费失血）时随持有天数平滑下调退出目标，正 carry 时不提前折价卖出
      const effectiveExitTargetRatio = automaticExitTargetRatio(cfg, pos, snap, nowMs);
      const targetReached = anchorReady && targetAnchorNav !== null && targetAnchorNav > 0 && liveStrcReady
        && (curveSell / targetAnchorNav) >= effectiveExitTargetRatio;

      // 非紧急退场（含 unwinding 续挂）严格要求保守锚与实盘 Binance 盘口均就绪，否则 fail-closed 等待恢复；超时强平不受此限（L084）
      if (timedOut || (anchorReady && targetAnchorNav !== null && liveStrcReady && (pos.status === 'unwinding' || targetReached))) {
        try {
          await this.submitExitSellOrderForPosition(pos.id, timedOut, signal, undefined, cfg);
        } catch (error) {
          this.log(`持仓 ${pos.id.slice(0, 8)} 自动挂退出卖单失败：${sanitizeExecError(error)}`);
        }
      }
    }
  }

  private async fetchCowExitQuotePrice(
    actualSellRaw: bigint,
    tradeAddr: string,
    signingScheme: 'eip712' | 'eip1271',
    urgent: boolean,
    signal: AbortSignal,
    baseAsset: ApyxBaseAsset = 'apxUSD',
  ): Promise<number | null> {
    if (typeof this.cow.getQuote !== 'function') return null;
    const quoteSignal = anySignal([signal], COW_QUOTE_TIMEOUT_MS);
    try {
      const quote = await this.cow.getQuote({
        sellToken: baseAsset === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd,
        buyToken: APYX_CONTRACTS.usdc,
        from: tradeAddr,
        receiver: tradeAddr,
        sellAmountBeforeFee: actualSellRaw.toString(),
        signingScheme,
        priceQuality: urgent ? 'fast' : 'optimal',
        appData: COW_DEFAULT_APP_DATA,
        appDataHash: COW_DEFAULT_APP_DATA_HASH,
      }, quoteSignal);
      if (!quote) return null;
      const qSell = BigInt(quote.sellAmount);
      const qBuy = BigInt(quote.buyAmount);
      if (qSell <= 0n || qBuy <= 0n) return null;
      const price = (Number(qBuy) / 1e6) / (Number(qSell) / 1e18);
      return Number.isFinite(price) && price > 0 ? price : null;
    } catch {
      return null;
    }
  }

  private submitExitSellOrderForPosition(
    positionId: string,
    urgent: boolean,
    signal: AbortSignal,
    markDispatched?: () => void,
    automaticConfig?: ApyxExecConfig,
  ): Promise<void> {
    return this.enqueuePositionWork(positionId, async () => {
      const initialPos = this.store.positionForExecution(positionId);
      if (!initialPos || initialPos.status === 'closed') {
        if (markDispatched && initialPos?.status === 'closed') {
          throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        }
        return;
      }
      if (initialPos.status === 'hedging' || initialPos.status === 'provisional_hedging' || initialPos.status === 'provisional_hedged') {
        if (markDispatched) {
          throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲或等待主网 finalized 终局，请稍后再操作');
        }
        return;
      }
      if (!await this.checkPositionForExecution(initialPos, Boolean(markDispatched))) return;
      if (initialPos.status === 'attention') {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${initialPos.status}）不可发退出卖单`);
        return;
      }
      const cfg = this.configState.config;
      const remainingApx = BigInt(initialPos.apxQtyRaw) - BigInt(initialPos.apxSoldRaw);
      if (isPositionApxCleared(initialPos) || remainingApx <= 0n) {
        const netShort = sub(initialPos.hedgedStrcQty, initialPos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          markDispatched?.();
          await this.hedger.unwindShort(initialPos.id, cfg, signal);
        }
        this.tryFinalizePosition(initialPos.id, false);
        return;
      }
      const existingSell = this.store.listTrackingCowOrders(initialPos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === initialPos.id);
      if (existingSell) return;

      const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;

      if (initialPos.mode === 'observe') {
        // L100/L091：先读取最新 STRC 盘口，再同步获取监控快照与时间戳并在同一时间窗计算保守锚与底线；urgent 绑定短超时防阻塞减险（L084/L206）
        const binanceBook = await this.readFreshStrcBook(
          maxStrcAgeMs,
          signal,
          urgent ? { timeoutMs: this.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
        );
        if (!markDispatched && (this.draining || this.closed || (this.status !== 'running' && this.status !== 'paused'))) {
          return;
        }
        const pos = this.store.getPosition(positionId);
        if (!pos || pos.status === 'closed') {
          if (markDispatched && pos?.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
          return;
        }
        if (pos.status === 'hedging' || pos.status === 'attention') {
          if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
          return;
        }
        const remApx = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
        if (isPositionApxCleared(pos) || remApx <= 0n) return;
        if (this.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
          return;
        }

        const latestCfg = this.configState.config;
        const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
        const snap = this.getMonitorSnapshot();
        const nowMs = this.now();
        const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
        if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
          throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
        }
        const strcLive = this.resolveFreshStrcPrice('observe', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
        const anchor = this.computeAnchorForSnapshot(
          snap,
          strcLive.price,
          latestCfg.minCappedCr,
          nowMs,
          strcLive.source === 'binance_connector',
        );
        const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
        const isApyPos = posAsset === 'apyUSD';
        const posCurveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
        if (automaticConfig && (automaticConfig !== latestCfg || (urgent && nowMs - pos.openedAt < latestCfg.maxHoldHours * 3_600_000))) return;
        const targetRatio = automaticConfig ? automaticExitTargetRatio(latestCfg, pos, snap, nowMs) : latestCfg.exitTargetRatio;
        const pricing = computeExitSellPricing({
          curveSellPrice: posCurveSell,
          urgent,
          exitTargetRatio: targetRatio,
          exitDiscountBps: latestCfg.exitDiscountBps,
          anchor,
          fallbackAnchorCr: pos.anchorCrAtEntry,
          baseAsset: posAsset,
          apyVaultRate: snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null,
        });
        if (!pricing.ok) {
          throw new ContractError(502, pricing.code, pricing.reason);
        }
        const obsApyRate = isApyPos ? validSaneVaultRate(snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null) : null;
        const navAnchor = isApyPos
          ? (obsApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, obsApyRate) : null)
          : anchor.anchorCr!;
        if (!urgent && pos.status === 'hedged' && (!navAnchor || (posCurveSell! / navAnchor) < targetRatio)) {
          return;
        }

        const { sellAmountRaw, buyAmountRaw, effectiveLimitPrice } = computeSellOrderAmounts(remApx, pricing.sellLimitPrice);
        const nowSec = Math.floor(nowMs / 1000);
        const validTo = nowSec + latestCfg.orderTtlSec;
        markDispatched?.();
        const uid = `obs-sell-${pos.id.slice(0, 8)}-${nowMs}`;
        this.store.tx(() => {
          this.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: nowMs });
          this.store.insertCowOrder({
            orderUid: uid,
            mode: 'observe',
            side: 'sell_apx',
            baseAsset: posAsset,
            entryVaultRate: pos.entryVaultRate ?? snap.protocol.apyVaultRate ?? null,
            tierIndex: null,
            positionId: pos.id,
            owner: this.tradingAddress() ?? '0x0000000000000000000000000000000000000000',
            sellToken: isApyPos ? APY_LOWER : APX_LOWER,
            buyToken: USDC_LOWER,
            sellAmountRaw: sellAmountRaw.toString(),
            buyAmountRaw: buyAmountRaw.toString(),
            executedSellRaw: '0',
            executedBuyRaw: '0',
            accountedApxRaw: '0',
            limitPriceUsd: effectiveLimitPrice,
            anchorCrAtCreate: pricing.anchorCrAtCreate,
            discountPct: null,
            validTo,
            status: 'open',
            createdAt: nowMs,
            updatedAt: nowMs,
            cancelRequestedAt: null,
            error: null,
            walletMode: 'eoa',
            vaultAddress: null,
            signingScheme: 'eip712',
            operatorAddress: null,
            vaultEpoch: null,
          });
        });
        return;
      }

      // 实盘退出卖单：核对钱包匹配、Vault 安全开关与最低卖价保护、apxUSD 余额与授权额度
      const curMode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
      const vaultAddr = this.vaultAddress();
      if (!curMode || !opAddr || !tradeAddr || !this.wallet) {
        throw new ContractError(409, 'wallet_missing', '未配置热钱包，无法挂出退出卖单');
      }
      if (initialPos.walletMode !== curMode || initialPos.tradingAddress?.toLowerCase() !== tradeAddr) {
        throw new ContractError(409, 'position_wallet_mismatch', '该持仓所属交易钱包与当前已配置钱包不一致，请切回原钱包或改用「仅平清 STRC 空单」');
      }
      const walletEpoch = this.walletEpoch;
      // 并行刷新链上钱包/Vault 状态与 Binance STRC 盘口缩短观测时间差；urgent 绑定短超时并允许审计回落 lastBook（L084/L100/L206）
      const [walletState, binanceBook] = await Promise.all([
        this.refreshWalletOnchainState(signal, true),
        this.readFreshStrcBook(
          maxStrcAgeMs,
          signal,
          urgent ? { timeoutMs: this.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
        ),
      ]);
      await this.hedger.readBoundAccount(signal);
      if (walletEpoch !== this.walletEpoch) throw new ContractError(409, 'position_wallet_mismatch', '钱包配置已更新，请重新核对退出卖单');

      // L091：异步刷新链上状态与 Binance STRC 盘口后二次复核运行状态、持仓、钱包配置与在途卖单状态
      if (!markDispatched && (this.draining || this.closed || (this.status !== 'running' && this.status !== 'paused'))) {
        return;
      }
      const pos = this.store.getPosition(positionId);
      if (!pos || pos.status === 'closed') {
        if (markDispatched) throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
        return;
      }
      if (pos.status === 'hedging' || pos.status === 'attention') {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
        return;
      }
      const issue = this.hedger.positionExecutionIssue(pos);
      if (issue) throw new ContractError(409, issue.code, issue.reason);
      if (isPositionApxCleared(pos)) return;
      if (this.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
        return;
      }
      if (
        !this.wallet
        || this.walletMode() !== curMode
        || this.operatorAddress() !== opAddr
        || this.tradingAddress() !== tradeAddr
        || this.vaultAddress() !== vaultAddr
      ) {
        throw new ContractError(409, 'wallet_changed', '挂单前热钱包/金库配置已变更，已中止本次退出卖单');
      }

      if (!walletState) throw new ContractError(502, 'rpc_unavailable', '本次未能核实热钱包或金库的 apxUSD 余额与授权');
      if (this.onchainWallet !== walletState.onchain) {
        throw new ContractError(409, 'wallet_changed', '核对账户期间钱包状态已刷新，请重新核对退出卖单');
      }

      const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
      const isApyPos = posAsset === 'apyUSD';
      const assetLabel = isApyPos ? 'apyUSD' : 'apxUSD';
      if (curMode === 'vault') {
        const v = walletState.vault;
        if (!v || v.error) throw new ContractError(409, 'vault_not_ready', v?.error ?? 'Vault 链上状态未就绪');
        const minHeight = this.wallet.mode === 'vault' ? (this.getVaultReadHistory(this.wallet)?.height ?? 0) : 0;
        const issue = vaultSigningError(v, walletExpectedOwner(this.wallet), walletState.onchain, this.now(), minHeight);
        if (issue) throw issue;
        if (isApyPos) {
          if (v.vaultVersion !== 3 || !v.secondaryBaseMatches) {
            throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 apyUSD 次标的的 v3 金库，请改用「仅平清 STRC 空单」');
          }
          if (!v.allowSecondarySellOrders) {
            throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apyUSD（allowSecondarySellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
          }
          if (!v.secondaryMinSellPriceRaw || BigInt(v.secondaryMinSellPriceRaw) <= 0n) {
            throw new ContractError(409, 'vault_not_ready', 'Vault 链上 apyUSD 静态最低卖价保护参数未就绪，无法签发退出卖单');
          }
        } else {
          if (!v.allowSellOrders) {
            throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apxUSD（allowSellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
          }
          if (v.minSellPriceRaw === null || BigInt(v.minSellPriceRaw) <= 0n) {
            throw new ContractError(409, 'vault_not_ready', 'Vault 链上静态最低卖价保护参数未就绪，无法签发退出卖单');
          }
        }
      }

      const apxBal = BigInt(isApyPos ? (walletState.onchain.apyBalanceRaw ?? '0') : walletState.onchain.apxBalanceRaw);
      const apxAllow = BigInt(isApyPos ? (walletState.onchain.apyAllowanceRaw ?? '0') : walletState.onchain.apxAllowanceRaw);
      const remainingAfterRecheck = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
      const actualSell = apxBal < remainingAfterRecheck ? apxBal : remainingAfterRecheck;
      if (actualSell <= 0n) {
        throw new ContractError(
          409,
          'no_apx_balance',
          curMode === 'vault'
            ? `Vault 金库 ${assetLabel} 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」`
            : `热钱包 ${assetLabel} 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」`,
        );
      }
      if (actualSell < 1_000_000_000_000_000n) {
        throw new ContractError(409, 'apx_dust_too_small', `待卖出 ${assetLabel} 余额不足 0.001（微尘量），请改用「仅平清 STRC 空单」`);
      }
      if (apxAllow < actualSell) {
        throw new ContractError(
          409,
          'apx_allowance_low',
          curMode === 'vault'
            ? `Vault 金库 ${assetLabel} 对 CoW VaultRelayer 授权不足，请由冷钱包 Owner 在链上授权 ${assetLabel}`
            : `热钱包 ${assetLabel} 对 CoW VaultRelayer 授权不足，请先在「热钱包与授权」页签授权 ${assetLabel}`,
        );
      }

      // S5 + P2-3：退出卖单发单前先查 CoW quote 动态定价，回包后复核 closed/walletEpoch/仓位状态并对 quote 应用安全带
      const cowQuotePrice = await this.fetchCowExitQuotePrice(
        actualSell,
        tradeAddr,
        curMode === 'vault' ? 'eip1271' : 'eip712',
        urgent,
        signal,
        posAsset,
      );
      if (signal.aborted || this.closed) {
        if (markDispatched && this.closed) throw new ContractError(503, 'stopping', '服务已关闭');
        return;
      }
      if (
        walletEpoch !== this.walletEpoch
        || !this.wallet
        || this.walletMode() !== curMode
        || this.operatorAddress() !== opAddr
        || this.tradingAddress() !== tradeAddr
        || this.vaultAddress() !== vaultAddr
      ) {
        throw new ContractError(409, 'wallet_changed', '获取 CoW 退出报价期间钱包或金库配置已变更，已中止本次退出卖单');
      }
      if (!markDispatched && (this.draining || (this.status !== 'running' && this.status !== 'paused'))) {
        return;
      }
      const posAfterQuote = this.store.getPosition(positionId);
      if (!posAfterQuote || posAfterQuote.status === 'closed') {
        if (markDispatched && posAfterQuote?.status === 'closed') throw new ContractError(409, 'already_closed', '获取 CoW 退出报价期间持仓已平仓结清');
        return;
      }
      if (
        posAfterQuote.status === 'hedging'
        || posAfterQuote.status === 'provisional_hedging'
        || posAfterQuote.status === 'provisional_hedged'
        || posAfterQuote.status === 'attention'
      ) {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${posAfterQuote.status}）不可发退出卖单`);
        return;
      }
      const issueAfterQuote = this.hedger.positionExecutionIssue(posAfterQuote);
      if (issueAfterQuote) throw new ContractError(409, issueAfterQuote.code, issueAfterQuote.reason);
      if (isPositionApxCleared(posAfterQuote)) return;
      if (this.store.listTrackingCowOrders(posAfterQuote.mode).some(o => o.side === 'sell_apx' && o.positionId === posAfterQuote.id)) {
        return;
      }
      const remAfterQuote = BigInt(posAfterQuote.apxQtyRaw) - BigInt(posAfterQuote.apxSoldRaw);
      if (remAfterQuote < actualSell) return;

      if (this.onchainWallet !== walletState.onchain || this.onchainVault !== walletState.vault || this.onchainWalletError !== null) {
        throw new ContractError(409, 'wallet_changed', '获取 CoW 退出报价期间链上钱包或金库状态已更新，请按最新余额和授权重试');
      }
      if (walletState.vault && this.wallet.mode === 'vault') {
        const issue = vaultSigningError(walletState.vault, walletExpectedOwner(this.wallet), walletState.onchain,
          this.now(), this.getVaultReadHistory(this.wallet)?.height ?? 0);
        if (issue) throw issue;
      }
      // L100：在同一时间窗校验主网监控快照与 Binance STRC 盘口，计算与触发判定同源的保守定价锚与卖单底线
      const latestCfg = this.configState.config;
      const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
      const snap = this.getMonitorSnapshot();
      const nowMs = this.now();
      const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
      if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
        throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
      }
      const strcLive = this.resolveFreshStrcPrice('live', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
      // 实盘非紧急退场无论是否休市均强制要求 Binance STRC 盘口新鲜，与买单门禁一致（L100）；urgent 强平跳过此限（L084）
      if (!urgent && !strcLive.fresh) {
        throw new ContractError(
          502,
          'anchor_unavailable',
          'Binance STRCUSDT 实时盘口过期或不可用，按 fail-closed 暂停挂出非紧急退出卖单',
        );
      }
      const anchor = this.computeAnchorForSnapshot(
        snap,
        strcLive.price,
        latestCfg.minCappedCr,
        nowMs,
        strcLive.source === 'binance_connector',
      );
      const posCurveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
      if (automaticConfig && (automaticConfig !== latestCfg || (urgent && nowMs - posAfterQuote.openedAt < latestCfg.maxHoldHours * 3_600_000))) return;
      const targetRatio = automaticConfig ? automaticExitTargetRatio(latestCfg, posAfterQuote, snap, nowMs) : latestCfg.exitTargetRatio;
      const pricing = computeExitSellPricing({
        curveSellPrice: posCurveSell,
        urgent,
        exitTargetRatio: targetRatio,
        exitDiscountBps: latestCfg.exitDiscountBps,
        anchor,
        fallbackAnchorCr: posAfterQuote.anchorCrAtEntry,
        baseAsset: posAsset,
        apyVaultRate: snap.protocol.apyVaultRate ?? posAfterQuote.entryVaultRate ?? null,
      });
      if (!pricing.ok) {
        throw new ContractError(502, pricing.code, pricing.reason);
      }
      const liveApyRate = isApyPos ? validSaneVaultRate(snap.protocol.apyVaultRate ?? posAfterQuote.entryVaultRate ?? null) : null;
      const navAnchor = isApyPos
        ? (liveApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, liveApyRate) : null)
        : anchor.anchorCr!;
      if (!urgent && posAfterQuote.status === 'hedged' && (!navAnchor || (posCurveSell! / navAnchor) < targetRatio)) {
        return;
      }

      let finalSellLimitPrice = pricing.sellLimitPrice;
      const quoteMaxBound = isApyPos ? 3.5 : 1.05;
      const saneCowQuotePrice = cowQuotePrice !== null
        && Number.isFinite(cowQuotePrice)
        && cowQuotePrice >= 0.1
        && cowQuotePrice <= quoteMaxBound
        ? cowQuotePrice
        : null;
      if (cowQuotePrice !== null && saneCowQuotePrice === null) {
        this.log(`忽略越界 CoW 退出报价（$${cowQuotePrice} 超出安全区间 [0.1, ${quoteMaxBound}]），回退本地定价 $${pricing.sellLimitPrice.toFixed(6)}`);
      }
      if (saneCowQuotePrice !== null) {
        const quoteNetLimit = saneCowQuotePrice * (1 - latestCfg.exitDiscountBps / 10_000);
        if (urgent) {
          // 紧急退出：若 CoW quote 优于 Curve 现货则取更高价；若略低（<=1.5%）则贴近真实成交价提高成交率
          finalSellLimitPrice = quoteNetLimit >= pricing.sellLimitPrice
            ? quoteNetLimit
            : Math.max(pricing.sellLimitPrice * 0.985, quoteNetLimit);
        } else if (anchor.ok && navAnchor !== null) {
          const floorTarget = navAnchor * targetRatio;
          if (quoteNetLimit >= pricing.sellLimitPrice) {
            finalSellLimitPrice = quoteNetLimit;
          } else if (quoteNetLimit >= floorTarget) {
            finalSellLimitPrice = quoteNetLimit;
          } else {
            finalSellLimitPrice = Math.max(floorTarget, pricing.sellLimitPrice);
          }
        }
      }

      // 保持与 VAULT_MIN_PRICE_BOUND ($0.10) 对齐，避免 CR=$0.10 边界叠加 exitDiscountBps / 0.985 跌破 $0.10 护栏
      finalSellLimitPrice = Math.max(0.1, finalSellLimitPrice);

      let recomputed = computeSellOrderAmounts(actualSell, finalSellLimitPrice);
      if (recomputed.sellAmountRaw <= 0n || recomputed.buyAmountRaw <= 0n) {
        throw new ContractError(409, 'apx_dust_too_small', `待卖出 ${assetLabel} 金额过小无法构成有效 CoW 卖单，请改用「仅平清 STRC 空单」`);
      }
      if (curMode === 'vault') {
        const v = walletState.vault!;
        const effectiveMinSell1e8 = BigInt(isApyPos ? v.secondaryMinSellPriceRaw! : v.minSellPriceRaw!);
        if (effectiveMinSell1e8 > 0n && !vaultSellOrderSatisfiesGuard(recomputed.sellAmountRaw, recomputed.buyAmountRaw, effectiveMinSell1e8)) {
          const minBuy = (recomputed.sellAmountRaw * effectiveMinSell1e8 + 10n ** 20n - 1n) / (10n ** 20n);
          if (minBuy > recomputed.buyAmountRaw && minBuy - recomputed.buyAmountRaw <= (recomputed.buyAmountRaw / 10_000n) + 1n) {
            recomputed = {
              sellAmountRaw: recomputed.sellAmountRaw,
              buyAmountRaw: minBuy,
              effectiveLimitPrice: Number((minBuy * 10n ** 20n) / recomputed.sellAmountRaw) / 1e8,
            };
          } else {
            throw new ContractError(
              409,
              'vault_min_sell_blocked',
              `退出卖价 $${recomputed.effectiveLimitPrice.toFixed(6)} 低于 Vault 最低卖价保护线（${assetLabel}）$${(Number(effectiveMinSell1e8) / 1e8).toFixed(4)}，请等待价差修复或改用「仅平清 STRC 空单」`,
            );
          }
        }
      }

      const nowSec = Math.floor(nowMs / 1000);
      const sellWindow = this.computeOrderWindowSec(
        nowSec,
        latestCfg,
        walletState.vault,
        walletState.onchain,
      );
      if (sellWindow.invalidReason) {
        throw new ContractError(409, 'order_window_invalid', sellWindow.invalidReason);
      }
      const liveValidTo = sellWindow.validTo;
      const diskWallet = this.requireActiveWalletOnDisk();
      const opKey = walletOperatorPrivateKey(diskWallet);
      const sellVaultDomain = curMode === 'vault' ? walletVaultDomain(diskWallet)! : null;
      const sellTokenAddr = isApyPos ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd;
      let signed: ReturnType<typeof signVaultCowOrder>;
      try {
        signed = curMode === 'vault'
          ? signVaultCowOrder({
            sellToken: sellTokenAddr,
            buyToken: APYX_CONTRACTS.usdc,
            receiver: tradeAddr,
            sellAmount: recomputed.sellAmountRaw,
            buyAmount: recomputed.buyAmountRaw,
            validTo: liveValidTo,
          }, {
            vaultAddress: vaultAddr!,
            operatorPrivateKey: opKey,
            orderEpoch: BigInt(walletState.vault!.orderEpoch!),
            validFrom: sellWindow.validFrom,
            domainName: sellVaultDomain!.domainName,
            domainVersion: sellVaultDomain!.domainVersion,
            nowSec,
            allowSecondaryBase: isApyPos
              && walletState.vault?.vaultVersion === 3
              && Boolean(walletState.vault.secondaryBaseMatches),
          })
          : signCowOrder({
            sellToken: sellTokenAddr,
            buyToken: APYX_CONTRACTS.usdc,
            receiver: tradeAddr,
            sellAmount: recomputed.sellAmountRaw,
            buyAmount: recomputed.buyAmountRaw,
            validTo: liveValidTo,
          }, opKey, nowSec);
      } catch (err) {
        throw new ContractError(409, 'cow_sign_rejected', `CoW 退出卖单签名被拒：${sanitizeExecError(err)}`);
      }

      const prevStatus = posAfterQuote.status;
      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'sell_apx',
        baseAsset: posAsset,
        entryVaultRate: pos.entryVaultRate ?? snap.protocol.apyVaultRate ?? null,
        tierIndex: null,
        positionId: pos.id,
        binanceAccountKey: pos.binanceAccountKey,
        owner: tradeAddr,
        sellToken: isApyPos ? APY_LOWER : APX_LOWER,
        buyToken: USDC_LOWER,
        sellAmountRaw: recomputed.sellAmountRaw.toString(),
        buyAmountRaw: recomputed.buyAmountRaw.toString(),
        executedSellRaw: '0',
        executedBuyRaw: '0',
        accountedApxRaw: '0',
        limitPriceUsd: recomputed.effectiveLimitPrice,
        anchorCrAtCreate: pricing.anchorCrAtCreate,
        discountPct: null,
        validTo: liveValidTo,
        status: 'prepared',
        createdAt: nowMs,
        updatedAt: nowMs,
        cancelRequestedAt: null,
        error: null,
        walletMode: curMode,
        vaultAddress: vaultAddr,
        signingScheme: signed.signingScheme,
        operatorAddress: opAddr,
        vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
      };
      const prepared = this.store.tx(() => {
        if (!this.store.insertCowOrder(rec)) return false;
        this.store.updatePosition({ ...posAfterQuote, status: 'unwinding', updatedAt: nowMs });
        return true;
      });
      if (!prepared) {
        if (markDispatched) throw new ContractError(409, 'order_uid_exists', '本秒相同条款的 CoW 订单已有记录，请核对原单并在下一秒重试');
        return;
      }
      try {
        await this.cow.postOrder(signed.payload, signed.orderUid, signal);
        markDispatched?.();
        const curOrder = this.store.getCowOrder(rec.orderUid);
        if (curOrder && curOrder.status === 'prepared') {
          this.store.updateCowOrder({ ...curOrder, status: 'open', updatedAt: this.now() });
        }
      } catch (error) {
        let msg = sanitizeExecError(error);
        if (error instanceof CowApiError && error.kind === 'rejected') {
          if (curMode === 'vault' && vaultAddr && this.wallet) {
            const rpc = this.rpcForWallet(this.wallet, signal);
            const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, opAddr, signed.orderDigest, signed.signature);
            if (diag && !diag.valid) {
              msg = `${msg} [Vault=ERC1271_INVALID]`;
              await this.maybeRefreshAfterVaultReject(signal);
            }
          }
          this.store.tx(() => {
            const curOrder = this.store.getCowOrder(rec.orderUid);
            if (curOrder && curOrder.status === 'prepared') {
              this.store.updateCowOrder({ ...curOrder, status: 'rejected', updatedAt: this.now(), error: msg });
              const cur = this.store.getPosition(pos!.id);
              if (cur && cur.status === 'unwinding' && prevStatus === 'hedged') {
                this.store.updatePosition({ ...cur, status: 'hedged', updatedAt: this.now() });
              }
            }
          });
          throw new ContractError(502, 'cow_rejected', `CoW 拒绝退出卖单：${msg}`);
        }
        markDispatched?.();
        const curOrder = this.store.getCowOrder(rec.orderUid);
        if (curOrder && curOrder.status === 'prepared') {
          this.store.updateCowOrder({ ...curOrder, status: 'unknown', updatedAt: this.now(), error: msg });
        }
      }
    });
  }

  /** 按三档梯度与总上限同步 CoW 买单（含红线 #1 分级改价短 validTo=120s 0 Gas 接力、>80bps 急跌链上作废、L054 余额证明与超额回撤）。 */
  private async syncBuyLadder(
    anchor: ConservativeAnchorResult,
    snap: ApyxSnapshotView,
    strcLivePrice: number | null,
    strcLiveSource: string,
    signal: AbortSignal,
    tickEpoch: number,
    tickSessionId: string | null,
    hedgeVersion: number,
    cfg: ApyxExecConfig,
    postFill: PostFillWalletGuard = EMPTY_POST_FILL_GUARD,
  ): Promise<void> {
    const anchorCr = anchor.anchorCr!;
    const effectiveHedgeRatio = this.effectiveHedgeRatioForSnapshot(snap, cfg, anchor.liveEstimatedCr);
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const trackingBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');

    // 1) 判断哪些现有买单因锚价偏移或改档需要撤销
    // 红线 #1（Vault 模式）：80–150 bps 温和下移走短 validTo=120s 自然到期 0 Gas 接力，严禁提前释放槽位；>= 150 bps 急跌或改档才链上作废
    const signingWallet = this.wallet;
    const curMode = this.walletMode();
    const tradeAddr = this.tradingAddress();
    const opAddr = this.operatorAddress();
    const vaultAddr = this.vaultAddress();
    const isVaultLive = this.mode === 'live' && curMode === 'vault';
    const vaultUrgentRepriceBps = Math.max(cfg.repriceThresholdBps, APYX_VAULT_URGENT_REPRICE_BPS);
    const scope: BuyLadderScope = { mode: this.mode, walletMode: curMode, tradingAddress: tradeAddr };
    const apyRateForDrift = cfg.apyUsdEnabled ? validSaneVaultRate(snap.protocol.apyVaultRate) : null;
    const toCancel: ApyxCowOrderRecord[] = [];
    for (const order of trackingBuys) {
      if (order.status !== 'open' || !canCancelProvisionalState(order, nowSec)) continue;
      if (!isOrderInBuyScope(order, scope)) continue;
      const isApyOrder = order.baseAsset === 'apyUSD' || order.buyToken === APY_LOWER
        || (order.tierIndex !== null && order.tierIndex >= APY_COW_TIER_INDEX_OFFSET);
      const tier = isApyOrder
        ? (cfg.apyUsdEnabled && order.tierIndex !== null ? cfg.apyUsdTiers[order.tierIndex - APY_COW_TIER_INDEX_OFFSET] : undefined)
        : (order.tierIndex !== null ? cfg.tiers[order.tierIndex] : undefined);
      const expectedCowUsdc = tier && tier.enabled ? splitTierAmounts(tier.amountUsdc, cfg).cowUsdc : 0;
      const tierChanged = !tier || !tier.enabled
        || expectedCowUsdc < 50
        || tier.discountPct !== order.discountPct
        || Math.abs(orderNotionalUsdc(order) - expectedCowUsdc) > 0.01;
      // P2-4：apyUSD CoW 买单按含息全价（anchorCr * vaultRate）而非裸 apxUSD anchorCr 核算偏移
      const currentRef = isApyOrder
        ? (apyRateForDrift !== null ? computeApyFullNavUsd(anchorCr, apyRateForDrift) : null)
        : anchorCr;
      const createdRef = isApyOrder
        ? (order.entryVaultRate && order.entryVaultRate > 0 ? computeApyFullNavUsd(order.anchorCrAtCreate, order.entryVaultRate) : order.anchorCrAtCreate)
        : order.anchorCrAtCreate;
      if (isVaultLive) {
        const downwardDriftBps = currentRef === null || createdRef <= 0
          ? Infinity
          : (currentRef < createdRef ? ((createdRef - currentRef) / createdRef) * 10_000 : 0);
        if (downwardDriftBps >= vaultUrgentRepriceBps || tierChanged) {
          toCancel.push(order);
        } else if (downwardDriftBps >= cfg.repriceThresholdBps) {
          // 温和下移区间（80–150 bps）：不发链上作废，开启短 validTo=120s 0 Gas 自然到期接力窗口
          this.vaultShortTtlUntil = Math.max(this.vaultShortTtlUntil, nowMs + VAULT_SHORT_TTL_WINDOW_MS);
        }
      } else {
        const driftBps = currentRef === null || createdRef <= 0
          ? Infinity
          : Math.abs((currentRef - createdRef) / createdRef) * 10_000;
        if (driftBps >= cfg.repriceThresholdBps || tierChanged) {
          toCancel.push(order);
        }
      }
    }

    // 2) 重叠期某档成交、持仓上升或余额/授权收缩（含 L054 跨拍滞后/失败保守扣减）导致在途 open 买单超出上限时，与改价撤单合并单批回撤
    const toCancelUids = new Set(toCancel.map(o => o.orderUid));
    const repriceCancelCount = toCancel.length;
    const activePositions = this.store.listActivePositions(this.mode);
    const heldUsdc = activePositions.reduce((sum, p) => sum + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    const trimWallet = this.onchainWallet ?? postFill.budgetOnlyWallet;
    const rawWalletUsdcBal = trimWallet ? scaleBigInt(BigInt(trimWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 4) : 0;
    const rawWalletUsdcAllow = trimWallet ? scaleBigInt(BigInt(trimWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4) : 0;
    const walletUsdcBal = postFill.conservativeUsdcBalRaw !== null
      ? Math.min(rawWalletUsdcBal, scaleBigInt(postFill.conservativeUsdcBalRaw, APYX_DECIMALS.usdc, 4))
      : rawWalletUsdcBal;
    const walletUsdcAllow = postFill.conservativeUsdcAllowRaw !== null
      ? Math.min(rawWalletUsdcAllow, scaleBigInt(postFill.conservativeUsdcAllowRaw, APYX_DECIMALS.usdc, 4))
      : rawWalletUsdcAllow;

    // P1-1：已进入 2 确认预对冲态且已建活跃仓位的买单，其 USDC 已计入 heldUsdc 与链上扣款余额，Step 2 预算回撤核验不再重复计入 nonCancelingBudget（避免误撤无辜档位）；
    // 同时 Step 3 fitsTotalBudget / planBuyTier 仍保留原买单占位直至 finalized（严守硬红线 #1 / #2(b)）。
    const isProvisionalAccountedBuy = (o: ApyxCowOrderRecord): boolean => (
      isActiveProvisionalFill(o) && o.positionId !== null
    );
    const remainingNonCanceling = () => trackingBuys.filter(
      o => !toCancelUids.has(o.orderUid)
        && o.status !== 'canceling'
        && !isFinalizingRolloverTail(o, nowSec)
        && !isProvisionalAccountedBuy(o),
    );
    const kyberScope = this.kyberBuyScope();
    const kyberCommittedNow = computeKyberCommittedUsdc(
      this.store.listActiveKyberOrders(this.mode),
      this.store.listKyberDust(this.kyberDustWalletAddress()),
      nowSec,
      { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
    );
    const allowedOpenUsdc = Math.min(
      Math.max(0, cfg.maxTotalUsdc - heldUsdc - kyberCommittedNow.effectiveUsdc),
      this.mode === 'live' && (trimWallet || postFill.conservativeUsdcBalRaw !== null)
        ? Math.min(walletUsdcBal, walletUsdcAllow)
        : Infinity,
    );
    let nonCancelingBudget = computeBuyLadderBudget(remainingNonCanceling(), cfg, nowSec, scope, { allowUnknownRolloverPair: true });
    if (nonCancelingBudget.effectiveUsdc > allowedOpenUsdc + 1e-6) {
      const activePool = remainingNonCanceling();
      const anomalousTiers = new Set<number>(postFill.erroredBuyTiers);
      for (const order of activePool) {
        if (order.tierIndex !== null && isOrderInBuyScope(order, scope) && (order.status === 'unknown' || order.status === 'prepared')) {
          anomalousTiers.add(order.tierIndex);
        }
      }
      const openByGroup = new Map<string, { priority: number; tierOrder: number; orders: ApyxCowOrderRecord[] }>();
      for (const order of activePool) {
        if (order.status !== 'open' || !isOrderInBuyScope(order, scope)) continue;
        const key = order.tierIndex !== null ? `tier:${order.tierIndex}` : `orphan:${order.orderUid}`;
        const existing = openByGroup.get(key);
        if (existing) {
          existing.orders.push(order);
        } else {
          const priority = order.tierIndex !== null && postFill.filledBuyTiers.has(order.tierIndex)
            ? 0
            : (order.tierIndex === null ? 1 : (anomalousTiers.has(order.tierIndex) ? 2 : 3));
          openByGroup.set(key, { priority, tierOrder: order.tierIndex ?? -1, orders: [order] });
        }
      }
      const trimGroups = [...openByGroup.values()].sort((a, b) => (a.priority - b.priority) || (a.tierOrder - b.tierOrder));
      for (const group of trimGroups) {
        if (nonCancelingBudget.effectiveUsdc <= allowedOpenUsdc + 1e-6) break;
        for (const order of group.orders) {
          if (!toCancelUids.has(order.orderUid)) {
            toCancelUids.add(order.orderUid);
            toCancel.push(order);
          }
        }
        nonCancelingBudget = computeBuyLadderBudget(remainingNonCanceling(), cfg, nowSec, scope, { allowUnknownRolloverPair: true });
      }
    }

    if (toCancel.length > 0) {
      const trimCancelCount = toCancel.length - repriceCancelCount;
      const cancelReason = repriceCancelCount > 0 && trimCancelCount > 0
        ? '滚动重挂/锚价更新与预算回撤'
        : (trimCancelCount > 0 ? '持仓或余额变动超限，自动回撤多余买单' : '滚动重挂/锚价更新');
      await this.cancelOrderBatch(toCancel, cancelReason, signal);
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    if (this.mode === 'live' && !this.wallet) {
      await this.triggerHalt('热钱包或通用金库配置已从磁盘移除（L207 吊销），实盘自动熔断停机');
      return;
    }
    // D3/D4 fail-closed：本拍或先前拍次仍有未送达撤单、触发缺 Gas/风控冻结，或链上钱包/成交余额核验异常时，绝不继续新挂买单
    if (this.blockReason !== null) return;
    if (
      isVaultLive
      && this.lastVaultCancelFailEthWei !== null
      && (!this.onchainWallet || BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei))
    ) {
      return;
    }
    const hasUndeliveredBuyCancel = (checkNowSec: number) => {
      const isUndeliveredLiveCancel = (cur: ApyxCowOrderRecord): boolean => (
        isTrackingCowStatus(cur.status)
        && isOrderInBuyScope(cur, scope)
        && cur.cancelRequestedAt === null
        && !(cur.walletMode === 'vault' && this.hasPendingVaultCancelFor(cur))
      );
      const hasCurrentBatchUndelivered = toCancel.some(orig => {
        const cur = this.store.getCowOrder(orig.orderUid);
        return cur ? isUndeliveredLiveCancel(cur) : false;
      });
      const hasPriorUndelivered = this.store.listTrackingCowOrders('live').some(
        cur => cur.side === 'buy_apx' && cur.status === 'canceling' && checkNowSec < cur.validTo && isUndeliveredLiveCancel(cur),
      );
      return hasCurrentBatchUndelivered || hasPriorUndelivered;
    };
    if (this.mode === 'live' && (postFill.blockNewPlacements || this.onchainWalletError !== null
      || hasUndeliveredBuyCancel(Math.floor(this.now() / 1000)))) return;

    // 3) 计算当前槽位有效占用（含活跃仓位成本 + 全部未终态买单，仅合法接力对与待最终化常规尾巴按槽位 max 核算）
    // 实盘加载 Binance 规则用于每档最小对冲量硬预检
    let strcRules: ApyxStrcRulesView | null = this.hedger.lastRules();
    if (this.mode === 'live' && !strcRules) {
      try { strcRules = await this.hedger.readRules(signal); } catch { strcRules = null; }
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;

    const maxTotalRaw = BigInt(Math.round(cfg.maxTotalUsdc * 1e6));
    // P2 #1：2 确认预对冲态买单仍保留在 trackingOrders 中占住原档位槽（严守红线 #2b 绝不提前释放），
    // 同时其成交 USDC 已落盘到对应活跃持仓 entryUsdcRaw；核算总预算与钱包余额时去重该重叠额，避免双重计数误拒邻档接力重挂。
    const computeProvisionalBudgetOverlap = (trackingOrders: readonly ApyxCowOrderRecord[]) => {
      const currentActivePos = this.store.listActivePositions(this.mode);
      const activePosIds = new Set(currentActivePos.map(p => p.id));
      const provOrderByPos = new Map<string, bigint>();
      let provisionalAccountedOrderRaw = 0n;
      for (const o of trackingOrders) {
        if (o.side === 'buy_apx' && isActiveProvisionalFill(o) && o.positionId !== null && activePosIds.has(o.positionId)) {
          const amt = BigInt(o.sellAmountRaw);
          provOrderByPos.set(o.positionId, (provOrderByPos.get(o.positionId) ?? 0n) + amt);
          provisionalAccountedOrderRaw += amt;
        }
      }
      let nonOverlappingHeldRaw = 0n;
      for (const p of currentActivePos) {
        const entryRaw = BigInt(p.entryUsdcRaw);
        const alreadyInOrders = provOrderByPos.get(p.id) ?? 0n;
        if (entryRaw > alreadyInOrders) {
          nonOverlappingHeldRaw += entryRaw - alreadyInOrders;
        }
      }
      return { nonOverlappingHeldRaw, provisionalAccountedOrderRaw };
    };
    const fitsTotalBudget = (
      effectiveUsdc: number,
      liveGrossUsdc: number,
      newTierUsdc: number,
      trackingOrders: readonly ApyxCowOrderRecord[],
    ) => {
      const kyberNow = computeKyberCommittedUsdc(
        this.store.listActiveKyberOrders(this.mode),
        this.store.listKyberDust(this.kyberDustWalletAddress()),
        Math.floor(this.now() / 1000),
        { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
      );
      const kyberEffectiveRaw = BigInt(Math.round(kyberNow.effectiveUsdc * 1e6));
      const kyberLiveGrossRaw = BigInt(Math.round(kyberNow.liveGrossUsdc * 1e6));
      const { nonOverlappingHeldRaw } = computeProvisionalBudgetOverlap(trackingOrders);
      if (nonOverlappingHeldRaw + kyberEffectiveRaw + BigInt(Math.round(effectiveUsdc * 1e6)) > maxTotalRaw) return false;
      // P0-2：未过期活单毛敞口硬顶 heldUsdc + liveGrossUsdc + kyberLiveGrossUsdc + newTierUsdc <= 2 * cfg.maxTotalUsdc
      const activeHeldRaw = this.store.listActivePositions(this.mode).reduce((s, p) => s + BigInt(p.entryUsdcRaw), 0n);
      const liveGrossRaw = BigInt(Math.round(liveGrossUsdc * 1e6));
      const newTierRaw = BigInt(Math.round(newTierUsdc * 1e6));
      return activeHeldRaw + liveGrossRaw + kyberLiveGrossRaw + newTierRaw <= maxTotalRaw * 2n;
    };
    const rolloverCancelTargets: ApyxCowOrderRecord[] = [];
    const cowTierJobs: Array<{
      baseAsset: ApyxBaseAsset;
      slotIdx: number;
      tier: ApyxExecConfig['tiers'][number];
      cowUsdc: number;
      apyVaultRate: number | null;
      navPriceUsd: number | null;
    }> = [];
    for (let idx = 0; idx < cfg.tiers.length; idx++) {
      const tier = cfg.tiers[idx]!;
      const cowUsdc = splitTierAmounts(tier.amountUsdc, cfg).cowUsdc;
      cowTierJobs.push({ baseAsset: 'apxUSD', slotIdx: idx, tier, cowUsdc, apyVaultRate: null, navPriceUsd: anchorCr });
    }
    if (cfg.apyUsdEnabled) {
      const apyRate = validSaneVaultRate(snap.protocol.apyVaultRate);
      if (apyRate !== null) {
        const apyNav = computeApyFullNavUsd(anchorCr, apyRate);
        for (let idx = 0; idx < cfg.apyUsdTiers.length; idx++) {
          const tier = cfg.apyUsdTiers[idx]!;
          const cowUsdc = splitTierAmounts(tier.amountUsdc, cfg).cowUsdc;
          cowTierJobs.push({
            baseAsset: 'apyUSD',
            slotIdx: APY_COW_TIER_INDEX_OFFSET + idx,
            tier,
            cowUsdc,
            apyVaultRate: apyRate,
            navPriceUsd: apyNav,
          });
        }
      }
    }
    for (const job of cowTierJobs) {
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const { baseAsset, slotIdx: idx, tier, cowUsdc, apyVaultRate, navPriceUsd } = job;
      if (!tier.enabled || cowUsdc < 50 || !navPriceUsd || navPriceUsd <= 0) continue;
      if (this.mode === 'live' && postFill.erroredBuyTiers.has(idx)) continue;

      const before = this.now();
      const beforeTracking = this.store.listTrackingCowOrders(this.mode);
      const planned = planBuyTier(beforeTracking, cfg, scope, idx, Math.floor(before / 1000), cowUsdc);
      if (!planned || !fitsTotalBudget(planned.effectiveUsdc, planned.liveGrossUsdc, cowUsdc, beforeTracking)) continue;
      // 每笔实盘金库订单使用签名前的同一次角色、护栏和代次快照。
      const tierState = isVaultLive ? await this.refreshWalletOnchainState(signal, true) : null;
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId) || this.wallet !== signingWallet) break;
      if (isVaultLive && (!tierState || this.onchainWallet !== tierState.onchain)) break;
      const stepNowMs = this.now();
      const stepNowSec = Math.floor(stepNowMs / 1000);
      if (this.mode === 'live' && (this.blockReason !== null || hasUndeliveredBuyCancel(stepNowSec)
        || this.currentUnverifiedBuyFills().length > 0)) break;
      const stepTracking = isVaultLive ? this.store.listTrackingCowOrders(this.mode) : beforeTracking;
      const plan = isVaultLive ? planBuyTier(stepTracking, cfg, scope, idx, stepNowSec, cowUsdc) : planned;
      if (!plan || plan.openRelayTail?.orderUid !== planned.openRelayTail?.orderUid
        || (isVaultLive && !fitsTotalBudget(plan.effectiveUsdc, plan.liveGrossUsdc, cowUsdc, stepTracking))) continue;
      const { openRelayTail } = plan;
      const tierVault = tierState?.vault ?? null;
      const tierWallet = isVaultLive ? tierState?.onchain ?? null : this.onchainWallet;
      let hedgePrice = strcLivePrice;
      let effectiveMaxBuy1e8: bigint | null = null;
      if (isVaultLive) {
        const v = tierVault;
        const minHeight = signingWallet?.mode === 'vault' ? (this.getVaultReadHistory(signingWallet)?.height ?? 0) : 0;
        if (!v || v.error || !signingWallet || !tierWallet || vaultSigningError(v, walletExpectedOwner(signingWallet), tierWallet, stepNowMs, minHeight) || v.maxBuyPriceRaw === null) {
          break;
        }
        const gasBlocker = this.buyGasBlockers(tierWallet, 'vault', cfg.minEthGas)[0];
        if (gasBlocker) {
          this.blockReason = gasBlocker;
          break;
        }
        if (v.maxOrderDuration === null || v.maxOrderDuration < COW_MIN_TTL_SEC || cfg.orderTtlSec > v.maxOrderDuration) break;
        if (baseAsset === 'apyUSD') {
          if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || !v.secondaryMaxBuyPriceRaw) continue;
          effectiveMaxBuy1e8 = BigInt(v.secondaryMaxBuyPriceRaw);
        } else {
          effectiveMaxBuy1e8 = BigInt(v.maxBuyPriceRaw);
        }
        if (effectiveMaxBuy1e8 <= 0n) continue;
      } else if (this.mode === 'live' && baseAsset === 'apyUSD') {
        // 传统 EOA 不开放 apyUSD 买单，仅限 v3 通用金库
        continue;
      }
      // P2 #5（L100）：Vault、EOA 实盘与 observe 路径在每档挂单提交前统一复核主网行情与 STRC 盘口新鲜度及锚价稳定性
      const market = this.getMonitorSnapshot();
      if (!market.sources.rpc.ok || market.sources.rpc.at === null
        || stepNowMs - market.sources.rpc.at > cfg.maxRpcStaleSec * 1000) break;
      if (this.mode === 'live') {
        const freshStrc = this.resolveFreshStrcPrice('live', market, this.hedger.lastBook(), stepNowMs, cfg.maxStrcStaleSec * 1000);
        if (!freshStrc.fresh || freshStrc.price === null) break;
        hedgePrice = freshStrc.price;
        const stepAnchor = this.computeAnchorForSnapshot(market, hedgePrice, cfg.minCappedCr, stepNowMs, true);
        if (!stepAnchor.ok || stepAnchor.anchorCr !== anchorCr) break;
      } else {
        if (strcLiveSource === 'binance_connector') {
          const curBook = this.hedger.lastBook();
          if (!curBook || Math.max(0, stepNowMs - curBook.receivedAt) > cfg.maxStrcStaleSec * 1000) break;
        }
        const freshStrc = this.resolveFreshStrcPrice('observe', market, this.hedger.lastBook(), stepNowMs, cfg.maxStrcStaleSec * 1000);
        if (strcLivePrice !== null && (!freshStrc.fresh || freshStrc.price === null)) break;
        hedgePrice = freshStrc.price;
        const stepAnchor = this.computeAnchorForSnapshot(
          market,
          hedgePrice,
          cfg.minCappedCr,
          stepNowMs,
          freshStrc.source === 'binance_connector',
        );
        if (!stepAnchor.ok || stepAnchor.anchorCr !== anchorCr) break;
      }

      const rawLimit = navPriceUsd * (1 - tier.discountPct / 100);
      const limitPriceUsd = isVaultLive
        ? Math.floor(rawLimit * 1e8) / 1e8
        : Math.round(rawLimit * 1e6) / 1e6;
      if (limitPriceUsd <= 0) continue;

      if (this.mode === 'live') {
        if (!tradeAddr || !opAddr || !this.wallet) break;
        const { provisionalAccountedOrderRaw } = computeProvisionalBudgetOverlap(stepTracking);
        const effectiveRaw = BigInt(Math.round(plan.effectiveUsdc * 1e6));
        const openRequiredRaw = effectiveRaw > provisionalAccountedOrderRaw ? effectiveRaw - provisionalAccountedOrderRaw : 0n;
        const tierRaw = BigInt(Math.round(cowUsdc * 1e6));
        const requiredRaw = openRequiredRaw > tierRaw ? openRequiredRaw : tierRaw;
        if (!tierWallet || BigInt(tierWallet.usdcBalanceRaw) < requiredRaw || BigInt(tierWallet.usdcAllowanceRaw) < requiredRaw
          || (postFill.conservativeUsdcBalRaw !== null && postFill.conservativeUsdcBalRaw < requiredRaw)
          || (postFill.conservativeUsdcAllowRaw !== null && postFill.conservativeUsdcAllowRaw < requiredRaw)) continue;
        // P0-2：接力新单导致毛敞口超过已预检敞口或 1x maxTotalUsdc（且无链上余额/授权物理封顶）时，按实际可同时成交总毛敞口复核 Binance 保证金
        if (this.hedger.configured()) {
          const stepExecutableGrossUsdc = this.computeMaxConcurrentBuyExposureUsdc(cfg, stepNowSec, cowUsdc, tierWallet);
          const stepProjectedNotional = stepExecutableGrossUsdc * cfg.hedgeRatio;
          if (stepProjectedNotional > this.lastMarginPreflightNotional + 1e-6 || !this.lastMarginPreflightResult.ok) {
            this.lastMarginPreflightAt = stepNowMs;
            this.lastMarginPreflightNotional = stepProjectedNotional;
            try {
              this.lastMarginPreflightResult = await this.hedger.checkOpenMarginPreflight(stepProjectedNotional, signal);
            } catch (err) {
              this.lastMarginPreflightResult = { ok: false, reason: `Binance 保证金预检失败：${sanitizeExecError(err)}` };
            }
            if (!this.isQuoteContextValid(tickEpoch, tickSessionId) || this.wallet !== signingWallet) break;
            if (!this.lastMarginPreflightResult.ok) {
              this.blockReason = this.lastMarginPreflightResult.reason ?? 'Binance 账户可用保证金不足以覆盖重叠接力并发买单敞口，暂停挂接力新单';
              continue;
            }
          }
        }
        if (!strcRules || hedgePrice === null) continue;
        const hedgeCheck = this.hedger.checkTierHedgeable({
          amountUsdc: cowUsdc,
          limitPriceUsd,
          anchorCr,
          hedgeRatio: effectiveHedgeRatio,
          strcRefPrice: hedgePrice.toFixed(4),
          rules: strcRules,
          baseAsset,
          apyVaultRate,
        });
        if (!hedgeCheck.ok) continue;
      }

      const buyAmounts = computeBuyOrderAmounts(cowUsdc, limitPriceUsd);
      const sellAmountRaw = buyAmounts.sellAmountRaw;
      let buyAmountRaw = buyAmounts.buyAmountRaw;
      let effectiveLimitPrice = buyAmounts.effectiveLimitPrice;
      if (isVaultLive && effectiveMaxBuy1e8 !== null) {
        if (!vaultBuyOrderSatisfiesGuard(sellAmountRaw, buyAmountRaw, effectiveMaxBuy1e8)) {
          const minBuy = (sellAmountRaw * 10n ** 20n + effectiveMaxBuy1e8 - 1n) / effectiveMaxBuy1e8;
          if (minBuy > buyAmountRaw && minBuy - buyAmountRaw <= (buyAmountRaw / 100_000n) + 1n) {
            buyAmountRaw = minBuy;
            effectiveLimitPrice = (Number(sellAmountRaw) / 1e6) / (Number(buyAmountRaw) / 1e18);
          } else {
            continue;
          }
        }
      }
      const shortVaultTtl = isVaultLive && stepNowMs < this.vaultShortTtlUntil
        ? Math.min(cfg.orderTtlSec, Math.max(APYX_SHORT_TTL_SEC, cfg.refreshLeadSec + 15, COW_MIN_TTL_SEC))
        : undefined;
      const buyWindow = this.computeOrderWindowSec(
        stepNowSec,
        cfg,
        tierVault,
        tierWallet,
        shortVaultTtl,
      );
      if (buyWindow.invalidReason) {
        this.log(`跳过第 ${idx} 档 CoW 买单（${baseAsset}）：${buyWindow.invalidReason}`);
        continue;
      }
      const validTo = buyWindow.validTo;
      // 硬护栏 3：严防 blockTimestamp 钳制导致新单 TTL < 60s、出生即临期或与既有单同 validTo/orderUid
      if (validTo - stepNowSec < COW_MIN_TTL_SEC || validTo - stepNowSec <= cfg.refreshLeadSec) continue;
      if (validTo <= plan.maxExistingValidTo) continue;
      if (tierVault?.maxOrderDuration != null && tierWallet
        && validTo > Math.floor(tierWallet.blockTimestamp / 1000) + tierVault.maxOrderDuration) continue;

      const buyTokenContract = baseAsset === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd;
      const buyTokenLower = baseAsset === 'apyUSD' ? APY_LOWER : APX_LOWER;

      if (this.mode === 'observe') {
        if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
        const uid = `obs-buy-${baseAsset === 'apyUSD' ? 'apy-' : ''}t${idx}-${stepNowMs}-${Math.floor(Math.random() * 1000)}`;
        const obsRec: ApyxCowOrderRecord = {
          orderUid: uid,
          mode: 'observe',
          side: 'buy_apx',
          baseAsset,
          entryVaultRate: apyVaultRate,
          tierIndex: idx,
          positionId: null,
          owner: tradeAddr ?? '0x0000000000000000000000000000000000000000',
          sellToken: USDC_LOWER,
          buyToken: buyTokenLower,
          sellAmountRaw: sellAmountRaw.toString(),
          buyAmountRaw: buyAmountRaw.toString(),
          executedSellRaw: '0',
          executedBuyRaw: '0',
          accountedApxRaw: '0',
          limitPriceUsd: effectiveLimitPrice,
          anchorCrAtCreate: anchorCr,
          discountPct: tier.discountPct,
          validTo,
          status: 'open',
          createdAt: stepNowMs,
          updatedAt: stepNowMs,
          cancelRequestedAt: null,
          rolloverState: null,
          error: null,
          walletMode: 'eoa',
          vaultAddress: null,
          signingScheme: 'eip712',
          operatorAddress: null,
          vaultEpoch: null,
        };
        if (this.store.insertCowOrder(obsRec) && openRelayTail) rolloverCancelTargets.push(openRelayTail);
        continue;
      }

      // 实盘：再次复核控制代次 -> 签名 -> L095/L212 先落库 prepared -> POST /api/v1/orders（登记至 inFlightOrderSubmits 供急停/撤单同步等待）
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const lossReason = this.dailyLossReason(this.now(), this.configState.config);
      if (lossReason) {
        await this.triggerHalt(lossReason);
        break;
      }
      if (this.configState.config !== cfg || this.hedger.activeInFlightCount() > 0 || this.hedger.executionVersion() !== hedgeVersion) break;
      let releaseL205Quota: (() => void) | undefined;
      if (this.l205Coordinator) {
        const orderNotionalUsd = cowUsdc * Math.max(effectiveHedgeRatio, 1);
        const quota = this.l205Coordinator.reserveOpenQuota({
          accountKey: hedgeAccountKey(this.binanceBinding),
          notionalUsd: Number.isFinite(orderNotionalUsd) && orderNotionalUsd > 0 ? orderNotionalUsd : cowUsdc,
          reason: `apyx cow buy tier ${idx}`,
        });
        if (!quota.ok) {
          this.blockReason = quota.reason;
          continue;
        }
        releaseL205Quota = quota.release;
      }
      let diskWallet: ApyxWalletFile;
      try {
        diskWallet = this.requireActiveWalletOnDisk();
      } catch (err) {
        try { releaseL205Quota?.(); } catch { /* best effort */ }
        await this.triggerHalt(sanitizeExecError(err));
        break;
      }
      const opKey = walletOperatorPrivateKey(diskWallet);
      const buyVaultDomain = isVaultLive ? walletVaultDomain(diskWallet)! : null;
      let signed: ReturnType<typeof signVaultCowOrder>;
      try {
        signed = isVaultLive
          ? signVaultCowOrder({
            sellToken: APYX_CONTRACTS.usdc,
            buyToken: buyTokenContract,
            receiver: tradeAddr!,
            sellAmount: sellAmountRaw,
            buyAmount: buyAmountRaw,
            validTo,
          }, {
            vaultAddress: vaultAddr!,
            operatorPrivateKey: opKey,
            orderEpoch: BigInt(tierVault!.orderEpoch!),
            validFrom: buyWindow.validFrom,
            domainName: buyVaultDomain!.domainName,
            domainVersion: buyVaultDomain!.domainVersion,
            nowSec: stepNowSec,
            allowSecondaryBase: baseAsset === 'apyUSD'
              && tierVault?.vaultVersion === 3
              && Boolean(tierVault.secondaryBaseMatches),
          })
          : signCowOrder({
            sellToken: APYX_CONTRACTS.usdc,
            buyToken: buyTokenContract,
            receiver: tradeAddr!,
            sellAmount: sellAmountRaw,
            buyAmount: buyAmountRaw,
            validTo,
          }, opKey, stepNowSec);
      } catch (err) {
        try { releaseL205Quota?.(); } catch { /* best effort */ }
        const msg = sanitizeExecError(err);
        const displayTier = baseAsset === 'apyUSD' ? idx - APY_COW_TIER_INDEX_OFFSET + 1 : idx + 1;
        this.log(`CoW ${baseAsset} 第 ${displayTier} 档签名失败（已跳过本档，不影响其他档位与 Kyber 通道）：${msg}`);
        if (stepNowMs - this.lastCowSignAlertAt >= 60_000) {
          this.lastCowSignAlertAt = stepNowMs;
          this.onAlert?.('apyx-fault', `【Apyx CoW 买单签名失败】${baseAsset} 第 ${displayTier} 档签名被拒（其余档位与 Kyber 照常）：${msg}`);
        }
        continue;
      }

      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'buy_apx',
        baseAsset,
        entryVaultRate: apyVaultRate,
        tierIndex: idx,
        positionId: null,
        owner: tradeAddr!,
        binanceAccountKey: hedgeAccountKey(this.binanceBinding),
        sellToken: USDC_LOWER,
        buyToken: buyTokenLower,
        sellAmountRaw: sellAmountRaw.toString(),
        buyAmountRaw: buyAmountRaw.toString(),
        executedSellRaw: '0',
        executedBuyRaw: '0',
        accountedApxRaw: '0',
        limitPriceUsd: effectiveLimitPrice,
        anchorCrAtCreate: anchorCr,
        discountPct: tier.discountPct,
        validTo,
        status: 'prepared',
        createdAt: stepNowMs,
        updatedAt: stepNowMs,
        cancelRequestedAt: null,
        rolloverState: null,
        error: null,
        walletMode: curMode!,
        vaultAddress: vaultAddr,
        signingScheme: signed.signingScheme,
        operatorAddress: opAddr!,
        vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
      };
      // UID 取决于完整签名条款及秒级 validTo，重启或同秒重挂可能再次得到相同 UID。
      if (!this.store.insertCowOrder(rec)) {
        try { releaseL205Quota?.(); } catch { /* best effort */ }
        continue;
      }

      let cowFreezeReason: string | null = null;
      let vaultRejected = false;
      let postedOpen = false;
      const submitWork = (async () => {
        try {
          await this.cow.postOrder(signed.payload, signed.orderUid, signal);
          if (this.closed) return;
          this.consecutiveCowErrors = 0;
          if (this.cowApiFrozenUntil > 0) {
            this.cowApiFrozenUntil = 0;
            this.cowApiFreezeReason = null;
          }
          // 若发送期间已被急停/暂停/停止，保持 prepared/canceling 交由紧随其后的 cancelAllActiveBuyOrders 撤销
          const current = this.store.getCowOrder(rec.orderUid);
          if (current && current.status === 'prepared') {
            this.store.updateCowOrder({ ...current, status: 'open', updatedAt: this.now() });
            postedOpen = true;
          }
        } catch (error) {
          if (this.closed) return;
          let msg = sanitizeExecError(error);
          if (error instanceof CowApiError && error.kind === 'rejected') {
            if (isVaultLive && vaultAddr && this.wallet) {
              const rpc = this.rpcForWallet(this.wallet, signal);
              const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, opAddr!, signed.orderDigest, signed.signature);
              if (diag && !diag.valid) {
                msg = `${msg} [Vault=ERC1271_INVALID]`;
                vaultRejected = true;
                await this.maybeRefreshAfterVaultReject(signal);
              }
            }
            const current = this.store.getCowOrder(rec.orderUid);
            if (current && current.status === 'prepared') {
              this.store.updateCowOrder({ ...current, status: 'rejected', updatedAt: this.now(), error: msg });
            }
          } else {
            this.consecutiveCowErrors++;
            const current = this.store.getCowOrder(rec.orderUid);
            if (current && current.status === 'prepared') {
              this.store.updateCowOrder({ ...current, status: 'unknown', updatedAt: this.now(), error: msg });
            }
            if (this.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS) {
              // 严禁在 submitWork 内部 await cancelAllActiveBuyOrders，否则等待 inFlightOrderSubmits 会造成自等待死锁；
              // 且 CoW 连续 5xx 仅冻结新买单，绝不 triggerHalt 阻断退出卖单与残余平空！
              cowFreezeReason = `CoW 挂单连续异常 ${this.consecutiveCowErrors} 次：${msg}`;
            }
          }
        }
      })().finally(() => {
        this.inFlightOrderSubmits.delete(submitWork);
        try { releaseL205Quota?.(); } catch { /* best effort */ }
      });
      this.inFlightOrderSubmits.add(submitWork);
      await submitWork;
      if (cowFreezeReason) {
        this.freezeCowBuyLadder(cowFreezeReason);
        await this.cancelAllActiveBuyOrders(cowFreezeReason, signal, 0);
        break;
      }
      if (vaultRejected) {
        // 链上金库拒签说明 epoch/paused/护栏/owner 可能已变更，立即中断后续档位交由下一拍重跑完整 checkRiskAndMaybeHalt 与余额预检
        break;
      }
      // EOA 模式仅在接力新单确认 open 且未发生并发暂停/切态时，将原临期旧单纳入统一批量免费撤单队列（新单拒收/超时失败则保留旧单护航）
      if (postedOpen && openRelayTail && !isVaultLive) {
        rolloverCancelTargets.push(openRelayTail);
      }
    }

    // 4) EOA / 观察模式：所有档位接力新单落盘 open 后，合并 1 次批量撤掉被替换的临期旧单并原子落盘 eoa_rollover_canceled（Vault 保持 0 Gas 自然到期）
    if (rolloverCancelTargets.length > 0 && !isVaultLive && this.isQuoteContextValid(tickEpoch, tickSessionId)) {
      await this.cancelOrderBatch(rolloverCancelTargets, COW_ROLLOVER_CANCEL_REASON, signal, { rolloverCancel: true });
    }

    // 5) 同步并行 KyberSwap DSLO 买单梯队（与 CoW 共享 maxTotalUsdc 预算与 Binance 对冲额度，不阻塞 CoW）
    if (this.isQuoteContextValid(tickEpoch, tickSessionId)) {
      await this.kyberChannel.syncBuyLadder(this.kyberHost(tickEpoch, tickSessionId), {
        anchor,
        snap,
        strcLivePrice,
        cfg,
        effectiveHedgeRatio,
        strcRules,
        signal,
      });
    }
  }

  private async cancelAllActiveBuyOrders(
    reason: string,
    signal: AbortSignal,
    waitInFlightMs = 2_000,
    options: { urgentGas?: boolean; allowAfterTipReceipt?: boolean; cowOrder?: ApyxCowOrderRecord } = {},
  ): Promise<void> {
    // 有界等待已进入 postOrder 的在途发单落定（响应 signal 并在上限退出），防止单笔挂起拖垮急停或 drain 撤单
    if (waitInFlightMs > 0 && this.inFlightOrderSubmits.size > 0 && !signal.aborted) {
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, waitInFlightMs);
        timer.unref?.();
        signal.addEventListener('abort', finish, { once: true });
        void Promise.allSettled([...this.inFlightOrderSubmits]).then(finish);
      });
    }
    if (this.closed) return;
    // 覆盖 prepared / open / canceling / unknown 全部未终态买单，防止先前的撤单失败被跳过；
    // #68 P1：仅跳过活跃 2 确认预对冲态（provisional_hedging/provisional_hedged），未过期的 reorg_reverted 活买单必须撤销，防 CoW Solver 在平空后二次撮合成交造成裸多！
    const nowSec = Math.floor(this.now() / 1000);
    const scope = options.cowOrder;
    if (scope) {
      await this.retryUidOnlyCowCancels(signal, scope);
      return;
    }
    const active = this.store.listTrackingCowOrders().filter(
      o => o.side === 'buy_apx'
        && nowSec < o.validTo
        && !isFinalizingRolloverTail(o, nowSec)
        && canCancelProvisionalState(o, nowSec)
        && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
    );
    const activeKyber = this.store.listActiveKyberOrders().filter(o => o.side === 'buy' && nowSec < o.expiredAt);
    const vault = this.vaultAddress();
    const liveVaultCow = active.filter(o => o.mode === 'live' && o.walletMode === 'vault' && lower(o.owner) === vault);
    const liveVaultKyber = activeKyber.filter(o => isLiveKyberOrderInVault(o, vault) && !this.hasProvenKyberCancel(o));
    // 两个通道均有本仓活买单时只广播一笔暂停；旧金库的 DSLO nonce 是否推进由回执对账核实。
    let pauseInFlight = false;
    if (
      this.walletMode() === 'vault'
      && this.onchainVault?.vaultVersion === 3
      && Boolean(options.urgentGas)
      && liveVaultCow.length > 0
      && liveVaultKyber.length > 0
    ) {
      const pauseRes = await this.executeVaultOperatorTx(
        { kind: 'emergency_pause' },
        {
          reason,
          signal,
          urgentGas: true,
          allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
        },
      );
      if (pauseRes.tx?.status === 'sent' || pauseRes.broadcastOutcome === 'unknown') {
        pauseInFlight = true;
        const t = this.now();
        const broadcastUnknown = pauseRes.broadcastOutcome === 'unknown';
        const pauseNote = broadcastUnknown ? 'emergency_pause 广播结果未知，待链上对账' : '已发送 emergency_pause，待链上对账';
        for (const o of liveVaultCow) {
          this.store.updateCowOrder({
            ...o,
            status: 'canceling',
            cancelRequestedAt: broadcastUnknown ? o.cancelRequestedAt : (o.cancelRequestedAt ?? t),
            updatedAt: t,
            error: `${reason}（${pauseNote}）`,
          });
        }
        for (const ko of liveVaultKyber) {
          this.store.updateKyberOrder({
            ...ko,
            status: 'canceling',
            cancelRequestedAt: broadcastUnknown ? ko.cancelRequestedAt : (ko.cancelRequestedAt ?? t),
            updatedAt: t,
            error: `${reason}（${pauseNote}）`,
          });
        }
      }
    }
    const remainingCow = pauseInFlight
      ? active.filter(o => !(o.mode === 'live' && o.walletMode === 'vault' && lower(o.owner) === vault)) : active;
    if (remainingCow.length > 0) {
      await this.cancelOrderBatch(remainingCow, reason, signal, {
        urgentGas: options.urgentGas,
        cancelScope: 'wallet',
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      });
    }
    // 冷启动后的会话模式可能与历史挂单不同。观察单只在本地撤，当前金库的实盘单保留链上硬撤语义。
    const observedKyber = activeKyber.filter(o => o.mode === 'observe');
    for (const [mode, orders] of [['observe', observedKyber], ['live', pauseInFlight ? [] : liveVaultKyber]] as const) {
      if (orders.length === 0) continue;
      await this.kyberChannel.cancelOrderBatch({ ...this.kyberHost(), getMode: () => mode }, orders, reason, signal, {
        urgentGas: options.urgentGas,
        forceAdvanceNonce: Boolean(options.urgentGas),
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      });
    }
  }

  private pendingVaultCancelUids(owner: string): Set<string> | null {
    const uids = new Set<string>();
    for (const tx of this.store.listPendingVaultTxs(owner)) {
      if (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause') return null;
      if (tx.kind === 'invalidate_orders') {
        for (const uid of tx.orderUids) uids.add(uid.toLowerCase());
      }
    }
    return uids;
  }

  private hasPendingVaultCancelFor(order: ApyxCowOrderRecord): boolean {
    const pending = this.pendingVaultCancelUids(lower(order.vaultAddress ?? order.owner));
    return pending === null || pending.has(order.orderUid.toLowerCase());
  }

  private uidOnlyCowCancelScope(scope?: ApyxCowOrderRecord) {
    const owner = this.tradingAddress(), walletMode = this.walletMode(), vaultAddress = this.vaultAddress();
    if (!owner || !walletMode || this.closed || this.draining || this.rotatingOperator) return null;
    if (scope && (scope.walletMode !== walletMode || lower(scope.owner) !== owner || (scope.vaultAddress?.toLowerCase() ?? null) !== vaultAddress)) return null;
    const pending = walletMode === 'vault' ? this.pendingVaultCancelUids(owner) : new Set<string>();
    if (pending === null) return null;
    return { owner, walletMode, vaultAddress, accountKey: scope ? scope.binanceAccountKey ?? null : undefined, pendingUids: [...pending], now: this.now() };
  }

  private scheduleUidOnlyCowCancelWake(signal: AbortSignal): void {
    if (signal.aborted || this.closed || this.draining || this.rotatingOperator || this.uidCancelDispatch) return;
    this.clearUidCancelWake?.();
    const owner = this.tradingAddress();
    if (!owner) return;
    const now = this.now();
    const scope = this.uidOnlyCowCancelScope();
    const due = scope && this.store.nextUidOnlyCowCancelAt(scope);
    const pending = this.walletMode() === 'vault' ? this.store.pendingUidOnlyCowCancelReceipts(owner, now) : [];
    const pendingHashes = new Set(pending.map(tx => tx.hash));
    for (const hash of this.confirmedUidCancelBlocks.keys()) if (!pendingHashes.has(hash)) this.confirmedUidCancelBlocks.delete(hash);
    const receipts = pending.filter(tx => !this.confirmedUidCancelBlocks.has(tx.hash));
    const interval = receipts.reduce((ms, tx) => Math.min(ms, Math.max(1000, Math.floor((tx.expiresAt - now) / 2))), ACTIVE_TICK_MS);
    this.nextUidReceiptPollAt = receipts.length ? Math.min(this.nextUidReceiptPollAt || Infinity, now + interval) : 0;
    const receiptAt = receipts.length && !this.uidCancelReceiptWork ? this.nextUidReceiptPollAt : Infinity;
    const next = Math.min(due ?? Infinity, receiptAt);
    if (!Number.isFinite(next)) return;
    const clear = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', clear);
      this.clearUidCancelWake = null;
    };
    const timer = setTimeout(() => {
      clear();
      if (this.closed || this.draining || signal.aborted) return;
      if (receiptAt <= this.now() && !this.uidCancelReceiptWork) {
        this.nextUidReceiptPollAt = this.now() + interval;
        const receiptSignal = anySignal([signal, this.loopStopCtrl.signal]);
        this.uidCancelReceiptWork = this.reconcilePendingVaultTxs(receiptSignal, new Set(receipts.map(tx => tx.hash)));
        void this.uidCancelReceiptWork.finally(() => {
          this.uidCancelReceiptWork = null;
          this.scheduleUidOnlyCowCancelWake(signal);
        }).catch(error => this.log(`核对 CoW 作废回执失败：${sanitizeExecError(error)}`));
      }
      void this.retryUidOnlyCowCancels(signal).catch(error => {
        if (!this.closed && !this.draining && !signal.aborted) this.log(`补撤已登记的 CoW UID 失败：${sanitizeExecError(error)}`);
      });
    }, Math.max(1, next - now));
    timer.unref?.();
    this.clearUidCancelWake = clear;
    signal.addEventListener('abort', clear, { once: true });
  }

  private async retryUidOnlyCowCancels(signal: AbortSignal, orderScope?: ApyxCowOrderRecord): Promise<void> {
    if (signal.aborted) return;
    if (this.uidCancelDispatch) return this.uidCancelDispatch;
    const scope = this.uidOnlyCowCancelScope(orderScope);
    if (!scope) { this.scheduleUidOnlyCowCancelWake(signal); return; }
    const orders = this.store.claimUidOnlyCowCancelBatch({
      ...scope, limit: scope.walletMode === 'vault' ? VAULT_MAX_INVALIDATE_BATCH : COW_MAX_BATCH_CANCEL, retryMs: COW_UID_CANCEL_RETRY_MS,
    });
    try {
      if (!orders.length) return;
      const dispatchSignal = anySignal([signal, this.loopStopCtrl.signal]);
      this.uidCancelDispatch = this.cancelOrderBatch(orders, '终局到账与预对冲不同，按已登记的 CoW UID 撤单', dispatchSignal, {
        cancelScope: 'uids', urgentGas: true, allowAfterTipReceipt: true,
      });
      await this.uidCancelDispatch;
    } finally {
      this.uidCancelDispatch = null;
      this.scheduleUidOnlyCowCancelWake(signal);
    }
  }

  private computeValidToSec(
    nowSec: number,
    cfg: ApyxExecConfig,
    vault: ApyxOnchainVaultState | null,
    wallet: ApyxOnchainWalletState | null,
    overrideTtlSec?: number,
  ): number {
    return this.computeOrderWindowSec(nowSec, cfg, vault, wallet, overrideTtlSec).validTo;
  }

  /**
   * 联合计算 CoW 订单 validTo 与 CowSignerVault v2 的 validFrom（uint32）：
   * - 有链上估计块时间时令 refSec = estBlockSec，绝不被较慢本机时间拖低 validFrom，也严禁将 validFrom 推到 estBlockSec 之后；
   * - 严格满足 validTo <= validFrom + maxOrderDuration；
   * - 若钳制后 validTo - nowSec < COW_MIN_TTL_SEC 或 hasEstBlock && validTo <= estBlockSec + 10，返回 invalidReason 交调用方拒签/跳过；
   * - 支持红线 #1 的短 validTo=120s 覆盖。
   */
  private computeOrderWindowSec(
    nowSec: number,
    cfg: ApyxExecConfig,
    vault: ApyxOnchainVaultState | null,
    wallet: ApyxOnchainWalletState | null,
    overrideTtlSec?: number,
  ): { validTo: number; validFrom: number; hasEstBlock: boolean; estBlockSec: number; invalidReason: string | null } {
    const ttlSec = overrideTtlSec ?? cfg.orderTtlSec;
    let validTo = nowSec + ttlSec;
    let estBlockSec = nowSec;
    let hasEstBlock = false;
    if (vault && vault.maxOrderDuration !== null && wallet !== null) {
      const blockSec = Math.floor(wallet.blockTimestamp / 1000);
      const checkedSec = Math.floor(wallet.checkedAt / 1000);
      const skewSec = checkedSec - blockSec;
      const elapsedSec = nowSec - checkedSec;
      if (
        Math.abs(skewSec) <= 60
        && elapsedSec >= -5
        && elapsedSec <= MAX_VALID_TO_EXTRAPOLATE_SEC
        && vault.maxOrderDuration > 10
      ) {
        estBlockSec = blockSec + Math.max(0, elapsedSec);
        hasEstBlock = true;
        const clamped = estBlockSec + vault.maxOrderDuration - 10;
        if (clamped > estBlockSec && clamped > nowSec) {
          const floorSec = nowSec + COW_MIN_TTL_SEC;
          validTo = Math.min(validTo, Math.max(clamped, floorSec));
        }
      }
    }
    const maxDur = vault?.maxOrderDuration ?? null;
    const refSec = hasEstBlock ? estBlockSec : nowSec;
    let validFrom = Math.max(1, refSec - 15);
    if (maxDur !== null && maxDur > 0 && validTo > validFrom + maxDur) {
      validFrom = Math.max(1, Math.min(refSec, validTo - maxDur));
      // 严禁将 validFrom 推到 estBlockSec 之后；若仍超出 validFrom + maxDur，同步钳制 validTo（与 CowSignerVault.sol:474 严格一致）
      if (validTo > validFrom + maxDur) {
        validTo = validFrom + maxDur;
      }
    }
    let invalidReason: string | null = null;
    if (validTo - nowSec < COW_MIN_TTL_SEC) {
      invalidReason = `订单有效窗口不足：钳制后剩余有效期 ${validTo - nowSec}s 低于最小要求 ${COW_MIN_TTL_SEC}s（now=${nowSec}${hasEstBlock ? `, estBlock=${estBlockSec}` : ''}, validFrom=${validFrom}, validTo=${validTo}）`;
    } else if (hasEstBlock && validTo <= estBlockSec + 10) {
      invalidReason = `订单链上剩余窗口不足：钳制后 validTo(${validTo}) 距估计区块时间 estBlock(${estBlockSec}) 仅 ${validTo - estBlockSec}s（需 > 10s）`;
    }
    return { validTo, validFrom, hasEstBlock, estBlockSec, invalidReason };
  }

  private async cancelOrderBatch(
    orders: readonly ApyxCowOrderRecord[],
    reason: string,
    signal: AbortSignal,
    options: { rolloverCancel?: boolean; urgentGas?: boolean; allowAfterTipReceipt?: boolean; cancelScope?: 'uids' | 'wallet' } = {},
  ): Promise<void> {
    const nowMs = this.now();
    const obs = orders.filter(o => o.mode === 'observe');
    for (const o of obs) {
      try {
        this.store.updateCowOrder({ ...o, status: 'canceled', cancelRequestedAt: nowMs, updatedAt: nowMs, error: reason });
      } catch (err) {
        this.log(`更新观察撤单状态失败：${sanitizeExecError(err)}`);
      }
    }
    // 已登记按 UID 的意图由独立队列限频重投。订单簿 open / 404 不能触发额外发送或覆盖已送达时间。
    const live = orders.filter(o => o.mode === 'live' && (options.cancelScope || !this.store.isUidOnlyCowCancel(o.orderUid)));
    if (live.length === 0 || !this.wallet) return;

    const curMode = this.walletMode()!;
    const tradeAddr = this.tradingAddress()!;
    const epoch = this.walletEpoch;
    const nowSec = Math.floor(nowMs / 1000);
    const matched: ApyxCowOrderRecord[] = [];
    for (const order of live.filter(o => o.walletMode === curMode && lower(o.owner) === tradeAddr)) {
      // P0-1：非 rolloverCancel 场景严格跳过已过期活单与 finalizing 尾巴（rolloverCancel 允许落盘 EOA 标记，但发往 CoW 撤单仍严格过滤 nowSec < validTo）
      if (!options.rolloverCancel && (nowSec >= order.validTo || isFinalizingRolloverTail(order, nowSec))) {
        continue;
      }
      const orphan = order.side === 'buy_apx' ? order.tierIndex === null : order.positionId === null;
      if (orphan) {
        // 旧库也可能已有孤儿行。发起新的撤销前重新核实本模块签名与 Vault 当前代次（兼容新旧无特征 appDataHash）。
        try {
          const remote = await this.cow.getOrder(order.orderUid, signal);
          if (!remote || !isKnownCowAppDataHash(remote.appDataHash)) throw new Error('孤儿单缺少本模块的签名订单');
          verifyApyxCowOrder(remote, tradeAddr, order.signingScheme, order);
          const rpc = this.rpcForWallet(this.wallet, signal);
          const fill = await this.readCowFillAt(rpc, order.orderUid);
          if (fill.amount !== 0n || fill.coversExpiry || nowMs >= order.validTo * 1000) continue;
          const proof = await verifyCowOrphanApproval(
            rpc,
            fill.hash,
            apyxCowApproval(remote, walletVaultDomain(this.wallet) ?? undefined),
            tradeAddr,
            this.operatorAddress()!,
            this.wallet.mode === 'vault' ? this.wallet.expectedOwner : undefined,
          );
          if (!proof.current) throw new Error('孤儿单的签名或 Vault 代次无法确认');
        } catch (error) {
          if (!signal.aborted && epoch === this.walletEpoch) this.notePendingCowOrder(order, sanitizeExecError(error));
          continue;
        }
      }
      matched.push(order);
    }
    if (epoch !== this.walletEpoch || signal.aborted) return;
    const mismatched = live.filter(o => o.walletMode !== curMode || lower(o.owner) !== tradeAddr);
    for (const o of mismatched) {
      this.log(`跳过非当前钱包挂单 ${o.orderUid.slice(0, 12)}（owner=${o.owner.slice(0, 8)}, mode=${o.walletMode}），保持只读追踪至到期`);
    }
    if (matched.length === 0) return;

    if (curMode === 'eoa') {
      // EOA 模式先尽量落库为 canceling（暂不写入 cancelRequestedAt，待 CoW 撤单成功再刷新）；即便 SQLite 写失败也不阻断发出紧急链下撤单
      for (const o of matched) {
        try {
          if (options.rolloverCancel && this.store.markCowEoaRolloverCanceling(o.orderUid, nowMs, reason)) {
            continue;
          }
          this.store.updateCowOrder({
            ...o,
            status: 'canceling',
            cancelRequestedAt: o.cancelRequestedAt,
            updatedAt: nowMs,
            error: reason,
          });
        } catch (err) {
          this.log(`落盘 canceling 失败（仍继续发送 CoW 链下撤单）：${sanitizeExecError(err)}`);
        }
      }
      // P0-1：EOA 发送撤单严格过滤 nowSec < o.validTo，按 validTo DESC 优先最新活单并按 COW_MAX_BATCH_CANCEL(50) 分批签名发送
      const sendNowSec = Math.floor(this.now() / 1000);
      const toSendEoa = matched
        .filter(o => sendNowSec < o.validTo)
        .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
      for (let i = 0; i < toSendEoa.length; i += COW_MAX_BATCH_CANCEL) {
        if (signal.aborted || this.closed || epoch !== this.walletEpoch) break;
        const batch = toSendEoa.slice(i, i + COW_MAX_BATCH_CANCEL);
        try {
          const signed = signCowCancellations(batch.map(o => o.orderUid), walletOperatorPrivateKey(this.requireActiveWalletOnDisk()));
          await this.cow.cancelOrders(signed.payload, signal);
          this.consecutiveCowErrors = 0;
          const ackMs = this.now();
          for (const o of batch) {
            try {
              const cur = this.store.getCowOrder(o.orderUid) ?? o;
              if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
                this.store.updateCowOrder({
                  ...cur,
                  status: 'canceling',
                  cancelRequestedAt: ackMs,
                  updatedAt: ackMs,
                  error: reason,
                });
              }
            } catch (err) {
              this.log(`回写撤单确认时间失败：${sanitizeExecError(err)}`);
            }
          }
        } catch (error) {
          this.log(`批量撤单 CoW 请求失败（第 ${Math.floor(i / COW_MAX_BATCH_CANCEL) + 1} 批 ${batch.length} 笔，保持 canceling 将在下一拍继续重撤）：${sanitizeExecError(error)}`);
        }
      }
      return;
    }

    // Vault 模式：走链上白名单 invalidateOrders / bumpOrderEpoch（大批量 >8 或高 Gas 失败时自动回退省 8x Gas 的 bumpOrderEpoch + L084 高 Gas 预算）
    for (const o of matched) {
      try {
        this.store.updateCowOrder({
          ...o,
          status: 'canceling',
          cancelRequestedAt: o.cancelRequestedAt,
          updatedAt: nowMs,
          error: reason,
        });
      } catch (err) {
        this.log(`落盘 Vault canceling 失败：${sanitizeExecError(err)}`);
      }
    }
    const vaultNowSec = Math.floor(this.now() / 1000);
    // P0-1：严格过滤未过期活单并按 validTo DESC（最新活单优先）排序，杜绝截断最新活单
    const toCancelNow = matched
      .filter(o => vaultNowSec < o.validTo && o.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(o))
      .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
    if (toCancelNow.length === 0) return;
    const allowAfterTipReceipt = Boolean(options.allowAfterTipReceipt || options.urgentGas);
    const pendingVaultTxs = this.store.listPendingVaultTxs(tradeAddr);
    if (pendingVaultTxs.length > 0 && !allowAfterTipReceipt) {
      this.log(`Vault 存在 ${pendingVaultTxs.length} 笔在途链上交易等待确认，暂缓普通撤单（${toCancelNow.length} 笔，原因：${reason}）`);
      return;
    }
    if (
      !options.urgentGas
      && this.onchainWallet
      && this.lastVaultCancelFailEthWei !== null
      && BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei)
      && nowMs - this.lastVaultCancelFailAt < VAULT_CANCEL_FAIL_ALERT_MS
    ) {
      return;
    }

    const cancelAccounts = new Set(toCancelNow.map(o => o.binanceAccountKey ?? null));
    const cancelUids = new Set(toCancelNow.map(o => o.orderUid));
    // 预对冲终局差异只撤已落盘的 UID。逐笔重试和冷启动补撤都要保留同库的其他签名。
    const uidOnly = options.cancelScope === 'uids';
    const requiresUidInvalidation = uidOnly || this.store.listTrackingCowOrders('live').some(
      o => o.walletMode === 'vault' && lower(o.owner) === tradeAddr && !cancelUids.has(o.orderUid)
        && (o.side === 'sell_apx' || (o.validTo > vaultNowSec && !cancelAccounts.has(o.binanceAccountKey ?? null))),
    );
    const preferBumpEpoch = toCancelNow.length > VAULT_BUMP_EPOCH_BATCH_THRESHOLD && !requiresUidInvalidation;
    let usedBumpEpoch = false;
    let coveredOrders: ApyxCowOrderRecord[] = toCancelNow.slice(0, VAULT_MAX_INVALIDATE_BATCH);
    const overflowCount = !preferBumpEpoch && toCancelNow.length > VAULT_MAX_INVALIDATE_BATCH
      ? toCancelNow.length - coveredOrders.length
      : 0;
    if (overflowCount > 0) {
      const overflowMsg = `Vault 待撤未过期活买单共 ${toCancelNow.length} 笔超过单批上限 ${VAULT_MAX_INVALIDATE_BATCH}，已按 UID 优先作废最新 ${coveredOrders.length} 笔，尚余 ${overflowCount} 笔保持 canceling 待后续批次继续作废`;
      this.log(overflowMsg);
      this.onAlert?.('apyx-fault', `【Apyx Vault 分批作废告警】${overflowMsg}`);
    }
    let res: { tx: ApyxVaultTxRecord | null; broadcastOutcome?: 'sent' | 'unknown' | 'rejected'; error?: string; errorCode?: string };

    if (preferBumpEpoch) {
      usedBumpEpoch = true;
      coveredOrders = toCancelNow;
      res = await this.executeVaultOperatorTx({ kind: 'bump_epoch' }, {
        reason: `${reason}（待撤 ${toCancelNow.length} 笔，自动改用 O(1) bumpOrderEpoch 省 Gas 全撤）`,
        signal,
        throwOnError: false,
        urgentGas: options.urgentGas ?? true,
        allowAfterTipReceipt,
      });
    } else {
      const action: VaultOperatorTxAction = { kind: 'invalidate_orders', orderUids: coveredOrders.map(o => o.orderUid.toLowerCase()) };
      res = await this.executeVaultOperatorTx(action, {
        reason,
        signal,
        throwOnError: false,
        urgentGas: options.urgentGas,
        allowAfterTipReceipt,
        // 本批排除了已有交易覆盖的 UID，不能用同 nonce 替换另一批尚未确认的作废。
        scopedCowCancel: uidOnly,
      });
      const ethWeiNow = this.onchainWallet ? BigInt(this.onchainWallet.ethWei) : 0n;
      const canTryBumpFallback = !res.tx && (
        res.errorCode === 'fee_too_high'
        || res.errorCode === 'gas_too_high'
        || (res.errorCode === 'low_eth_gas' && toCancelNow.length >= 2 && ethWeiNow >= VAULT_DRAIN_MIN_ETH_WEI)
      );
      if (canTryBumpFallback && !requiresUidInvalidation && (allowAfterTipReceipt || this.store.listPendingVaultTxs(tradeAddr).length === 0)) {
        // P1-10 + L084：高 Gas / 费用超限（且 Operator 仍有非零 ETH）时自动回退省 8x Gas 的 O(1) bumpOrderEpoch（启用减险独立高 Gas 预算）
        this.log(`Vault invalidateOrders 因 ${res.errorCode} 受阻，自动回退 O(1) bumpOrderEpoch() 全撤`);
        usedBumpEpoch = true;
        coveredOrders = toCancelNow;
        res = await this.executeVaultOperatorTx({ kind: 'bump_epoch' }, {
          reason: `${reason}（高 Gas 自动回退 bumpOrderEpoch 全撤）`,
          signal,
          throwOnError: false,
          urgentGas: true,
          allowAfterTipReceipt,
        });
      } else if (canTryBumpFallback && requiresUidInvalidation && !options.urgentGas && res.errorCode === 'fee_too_high' && (allowAfterTipReceipt || this.store.listPendingVaultTxs(tradeAddr).length === 0)) {
        // 需要保留同金库其他订单时，启用减险 Gas 预算重试按 UID 作废。
        res = await this.executeVaultOperatorTx(action, {
          reason: `${reason}（L084 高 Gas 减险通道）`,
          signal,
          throwOnError: false,
          urgentGas: true,
          allowAfterTipReceipt,
        });
      }
    }

    if (!res.tx && res.error) {
      this.log(`Vault 链上批量作废未发出：${res.error}`);
    }
    if (res.tx && res.tx.status === 'sent' && res.broadcastOutcome === 'unknown') {
      // P2-4：广播结果不确定时绝不清除失败冻结标志，也不写死 cancelRequestedAt，发明确告警等待后续链上核对/RBF 重播
      const unknownMsg = `Vault 链上作废交易（${res.tx.kind}，${res.tx.txHash.slice(0, 12)}…）广播结果待核对（${res.error ?? 'unknown'}），保留冻结标志与未确认标记持续对账`;
      this.log(unknownMsg);
      this.onAlert?.('apyx-fault', `【Apyx Vault 链上作废广播结果待核对】${unknownMsg}`);
      return;
    }
    if (res.tx && res.tx.status === 'sent') {
      // P2-3：回退 bump_epoch 或 L084 高 Gas 通道成功发出后，清除前次 invalidateOrders 失败写入的冻结标志
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      if (this.blockReason?.startsWith('Vault 链上风控交易')) {
        this.blockReason = null;
      }
      // P2-3：bumpOrderEpoch() 在链上作废该金库全部旧 epoch 挂单，需同步将同金库所有旧 epoch 活动挂单标记为 canceling
      const targetsToMark = new Map<string, ApyxCowOrderRecord>();
      for (const o of coveredOrders) targetsToMark.set(o.orderUid, o);
      const ackMs = this.now();
      const ackSec = Math.floor(ackMs / 1000);
      if (usedBumpEpoch) {
        for (const o of this.store.listTrackingCowOrders('live')) {
          if (
            o.walletMode === 'vault'
            && lower(o.owner) === tradeAddr
            && canCancelProvisionalState(o, ackSec)
            && !isFinalizingRolloverTail(o, ackSec)
            && (o.status === 'open' || o.status === 'prepared' || o.status === 'canceling' || o.status === 'unknown')
          ) {
            targetsToMark.set(o.orderUid, o);
          }
        }
      }
      for (const o of targetsToMark.values()) {
        try {
          const cur = this.store.getCowOrder(o.orderUid) ?? o;
          if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
            this.store.updateCowOrder({
              ...cur,
              status: 'canceling',
              cancelRequestedAt: ackMs,
              updatedAt: ackMs,
              error: reason,
            });
          }
        } catch (err) {
          this.log(`回写 Vault 链上撤单时间失败：${sanitizeExecError(err)}`);
        }
      }
    }
  }

  private async triggerHalt(reason: string, cowOrder?: ApyxCowOrderRecord): Promise<void> {
    this.controlEpoch++;
    const hadPending = this.pendingAutoResume;
    this.pendingAutoResume = null;
    if (hadPending || this.autoResumeView.state === 'pending') {
      this.autoResumeView = {
        state: 'blocked',
        targetStatus: hadPending?.intent.desiredStatus ?? this.autoResumeView.targetStatus,
        targetMode: hadPending?.intent.mode ?? this.autoResumeView.targetMode,
        message: `触发熔断停机，已终止自动恢复：${reason}`,
        at: this.now(),
        attempts: (hadPending?.attempts ?? this.autoResumeView.attempts) + 1,
        lastError: reason,
      };
    }
    if (this.status === 'halted' && this.haltReason === reason) return;
    this.status = 'halted';
    this.haltReason = reason;
    this.releaseL205ActiveClaim();
    try {
      this.store.tx(() => {
        this.store.setMeta('halt_reason', reason);
        this.store.clearRuntimeIntent();
      });
    } catch (err) {
      this.log(`落盘 halt_reason 失败：${sanitizeExecError(err)}`);
    }
    await this.cancelAllActiveBuyOrders(`熔断停机：${reason}`, this.ioStopCtrl.signal, 2_000, { urgentGas: true, cowOrder }).catch(() => undefined);
    this.onAlert?.('apyx-fault', `【Apyx 脱锚执行熔断停机】${reason}`);
  }

  // ---- 状态视图与历史查询 ----

  private binanceExposureIssue(positions: ApyxPositionRecord[]): string | null {
    const key = hedgeAccountKey(this.binanceBinding);
    if (positions.some(pos => !key || pos.binanceAccountKey !== key)) return '未结持仓的原 Binance 账户缺失或与当前配置不符';
    if (this.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && (!key || o.binanceAccountKey !== key))) {
      return '未结 CoW 买单的原 Binance 对冲账户缺失或与当前配置不符';
    }
    if (this.store.listActiveKyberOrders('live').some(o => o.side === 'buy' && (!key || o.binanceAccountKey !== key))) {
      return '未结 KyberSwap 买单的原 Binance 对冲账户缺失或与当前配置不符';
    }
    if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
      return '仍有在途 STRC 委托，须按原 Binance 账户核清后再开新单';
    }
    return null;
  }

  private buyGasBlockers(wallet: ApyxOnchainWalletState, mode: ApyxWalletMode | null, minEthGas: number): string[] {
    const wei = BigInt(wallet.ethWei);
    const eth = scaleBigInt(wei, 18, 6);
    const blockers: string[] = [];
    if (eth < minEthGas) {
      blockers.push(`${mode === 'vault' ? 'Vault Operator' : '热钱包'} ETH 余额（${eth.toFixed(4)}）低于警戒线 ${minEthGas} ETH`);
    }
    if (mode === 'vault' && this.lastVaultCancelFailEthWei !== null && wei <= BigInt(this.lastVaultCancelFailEthWei)) {
      blockers.push('Vault 上次链上撤单因 Operator ETH Gas 不足或费用超限失败，已冻结新买单直至补充 ETH');
    }
    return blockers;
  }

  private computeLiveBlockers(): string[] {
    const blockers: string[] = [];
    if (!this.bootRecovered) blockers.push(this.bootRecoveryError ?? '冷启动恢复尚未完成');
    const mode = this.walletMode();
    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    if (!mode || !opAddr || !tradeAddr || !this.wallet) blockers.push('尚未录入以太坊主网专用热钱包');
    if (this.walletError) blockers.push(this.walletError);
    if (!this.hedger.configured()) blockers.push('未配置 oil 的 Binance 执行账户（需先在配置启用 Binance 执行账户）');
    if (this.l205BlockedReason) blockers.push(this.l205BlockedReason);

    const activeLivePos = this.store.listActivePositions('live');
    const bindingIssue = this.binanceExposureIssue(activeLivePos);
    if (bindingIssue && bindingIssue !== this.l205BlockedReason) blockers.push(bindingIssue);
    const attention = activeLivePos.filter(p => p.status === 'attention');
    if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的异常持仓`);
    if (this.store.hasAttentionKyberOrder('live')) {
      blockers.push('存在待人工核对的异常 KyberSwap 挂单');
    }
    if (mode && tradeAddr) {
      const foreignPos = activeLivePos.filter(p => p.walletMode !== mode || p.tradingAddress?.toLowerCase() !== tradeAddr);
      if (foreignPos.length > 0) blockers.push(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓，请先结清或切回原钱包`);
      const foreignOrders = this.store.listTrackingCowOrders('live').filter(o => o.walletMode !== mode || lower(o.owner) !== tradeAddr);
      if (foreignOrders.length > 0) blockers.push(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单，请等其到期结清后再启动`);
      const foreignKyberOrders = this.store.listActiveKyberOrders('live').filter(
        o => o.walletMode !== mode
          || lower(o.owner) !== tradeAddr
          || (o.vaultAddress !== null && lower(o.vaultAddress) !== tradeAddr),
      );
      if (foreignKyberOrders.length > 0) blockers.push(`存在 ${foreignKyberOrders.length} 笔属于其他交易钱包的未结实盘 Kyber 挂单，请等其硬撤或到期结清后再启动`);
    }

    const cfg = this.configState.config;
    if ((this.onchainWallet || opAddr) && this.onchainWalletError) {
      blockers.push(`执行钱包主网 RPC 读取失败：${this.onchainWalletError}`);
    }
    if (this.onchainWallet) {
      const usdcRaw = BigInt(this.onchainWallet.usdcBalanceRaw);
      const cowAllowRaw = BigInt(this.onchainWallet.usdcAllowanceRaw);
      const kyberAllowRaw = BigInt(this.onchainWallet.kyberUsdcAllowanceRaw ?? '0');
      const usdc = scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 2);
      const allowUsdc = scaleBigInt(cowAllowRaw, APYX_DECIMALS.usdc, 2);
      const kyberAllowUsdc = scaleBigInt(kyberAllowRaw, APYX_DECIMALS.usdc, 2);
      const tierReq = this.computeMinBuyTierRequirements(cfg);
      const fundPrefix = mode === 'vault' ? 'Vault 金库' : '热钱包';
      blockers.push(...this.buyGasBlockers(this.onchainWallet, mode, cfg.minEthGas));
      if (tierReq.hasEnabledTier && usdcRaw < tierReq.minCombinedRaw) {
        blockers.push(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCombinedUsdc}`);
      }
      if (tierReq.minCowUsdc > 0 && cowAllowRaw < tierReq.minCowRaw) {
        blockers.push(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小 CoW 单档份额 $${tierReq.minCowUsdc.toFixed(2)}${mode === 'vault' ? '（请由冷钱包 Owner 在链上授权）' : ''}`);
      }
      if ((tierReq.minKyberUsdc > 0 || (cfg.kyberEnabled && cfg.kyberSharePct > 0)) && mode !== 'vault') {
        blockers.push('已启用 KyberSwap DSLO 通道，但当前绑定的不是支持 DSLO 的 v3 通用金库');
      }
      if (mode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          blockers.push('尚未读到通用金库合约链上状态');
        } else {
          const issue = vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null);
          if (issue) {
            blockers.push(issue.message);
          } else if (v.error) {
            blockers.push(`读取通用金库状态失败：${v.error}`);
          }
          if (!v.error) {
            if (v.paused !== false) blockers.push('金库当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
            if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) blockers.push('金库 orderEpoch 无效（须 > 0）');
            if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) blockers.push('金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单');
            if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
              blockers.push(`金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`);
            }
            if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
              blockers.push(`配置 orderTtlSec（${cfg.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
            }
            if (cfg.kyberEnabled && cfg.kyberSharePct > 0) {
              if (!this.isVaultKyberGuardValid(v)) {
                blockers.push('已启用 KyberSwap DSLO 通道，但当前绑定的金库不是支持 DSLO 的 v3 金库（可关闭 Kyber 通道或升级金库）');
              } else if (tierReq.minKyberUsdc > 0 && kyberAllowRaw < tierReq.minKyberRaw) {
                blockers.push(`Vault 金库 USDC 对 KyberSwap DSLO 授权（$${kyberAllowUsdc.toFixed(2)}）低于单档 Kyber 份额 $${tierReq.minKyberUsdc.toFixed(2)}（请由冷钱包 Owner 通过 approveSpender 授权）`);
              }
            }
            if (cfg.apyUsdEnabled) {
              if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || lower(v.secondaryBaseToken ?? '') !== lower(APYX_CONTRACTS.apyUsd)) {
                blockers.push('已启用 apyUSD/USDC 接针，但当前金库未配置 apyUSD 次标的（需升级至 v3 金库）');
              } else if (!v.secondaryMaxBuyPriceRaw || BigInt(v.secondaryMaxBuyPriceRaw) <= 0n) {
                blockers.push('已启用 apyUSD/USDC 接针，但金库 secondaryMaxBuyPrice 为 0（需由冷钱包 Owner 配置）');
              }
            }
          }
        }
      }
    } else if (opAddr && !this.onchainWalletError) {
      blockers.push('尚未读到热钱包主网链上状态');
    }
    return blockers;
  }

  stateView(options: { touch?: boolean } = {}): ApyxExecStateView {
    const snap = this.getMonitorSnapshot();
    const cfg = this.configState.config;
    const t = this.now();
    if (options.touch) this.lastViewedAt = t;
    const rawBook = this.hedger.lastBook();
    // L049：禁止在 stateView() 静默展示已超期的 Binance 盘口与陈旧锚价；实盘运行/暂停态禁止回退监控公开报价
    const book = rawBook && t - rawBook.receivedAt <= cfg.maxStrcStaleSec * 1000 ? rawBook : null;
    const isLiveActive = this.mode === 'live' && (this.status === 'running' || this.status === 'paused');
    const strcRefPrice = book
      ? (Number(book.bid) + Number(book.ask)) / 2
      : (isLiveActive ? null : (snap.sources.strc.ok ? snap.strc.markPrice : null));
    const strcSource = book
      ? 'binance_connector'
      : (isLiveActive ? (rawBook ? 'stale' : 'none') : (snap.sources.strc.ok ? snap.strc.source : 'none'));
    const anchor = this.computeAnchorForSnapshot(snap, strcRefPrice, cfg.minCappedCr, t, book !== null);
    const effectiveHedgeRatio = this.effectiveHedgeRatioForSnapshot(snap, cfg, anchor.liveEstimatedCr);
    const drops = this.computeStrcDrops();
    const activeOrders = this.store.listTrackingCowOrders();
    const activeKyberOrders = this.store.listActiveKyberOrders();
    const kyberDust = this.store.listKyberDust(this.kyberDustWalletAddress());
    const activePositions = this.store.listActivePositions();
    const rules = this.hedger.lastRules();

    const walletMode = this.walletMode();
    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    const vaultAddr = this.vaultAddress();
    const effectiveMaxBuy1e8 = walletMode === 'vault'
      && this.onchainVault
      && !this.onchainVault.error
      && this.onchainVault.maxBuyPriceRaw !== null
      ? BigInt(this.onchainVault.maxBuyPriceRaw)
      : null;
    const effectiveSecondaryMaxBuy1e8 = walletMode === 'vault'
      && this.onchainVault
      && !this.onchainVault.error
      && this.onchainVault.vaultVersion === 3
      && this.onchainVault.secondaryBaseMatches
      && this.onchainVault.secondaryMaxBuyPriceRaw
      ? BigInt(this.onchainVault.secondaryMaxBuyPriceRaw)
      : null;

    const buildTierPreview = (
      baseAsset: ApyxBaseAsset,
      tier: ApyxExecConfig['tiers'][number],
      idx: number,
    ): ApyxTierPreview => {
      const isApy = baseAsset === 'apyUSD';
      const apyRate = isApy ? validSaneVaultRate(snap.protocol.apyVaultRate) : null;
      const navUsd = anchor.ok && anchor.anchorCr !== null
        ? (isApy ? (apyRate !== null ? computeApyFullNavUsd(anchor.anchorCr, apyRate) : null) : anchor.anchorCr)
        : null;
      const rawLimit = navUsd !== null ? navUsd * (1 - tier.discountPct / 100) : null;
      const limitPriceUsd = rawLimit !== null
        ? (walletMode === 'vault' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6)
        : null;
      const estApxQty = limitPriceUsd && limitPriceUsd > 0 ? Math.round((tier.amountUsdc / limitPriceUsd) * 100) / 100 : null;
      const split = splitTierAmounts(tier.amountUsdc, cfg);
      let estStrcQty: string | null = null;
      let estStrcNotionalUsd: number | null = null;
      let hedgeable = true;
      let hedgeBlockReason: string | null = null;
      if (limitPriceUsd && anchor.anchorCr && strcRefPrice && strcRefPrice > 0) {
        if (rules) {
          const chk = this.hedger.checkTierHedgeable({
            amountUsdc: tier.amountUsdc,
            limitPriceUsd,
            anchorCr: anchor.anchorCr,
            hedgeRatio: effectiveHedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            rules,
            baseAsset,
            apyVaultRate: apyRate,
          });
          estStrcQty = chk.qty;
          estStrcNotionalUsd = Math.round(chk.notionalUsd * 100) / 100;
          hedgeable = chk.ok;
          hedgeBlockReason = chk.reason;
        } else if (!isApy || apyRate) {
          const estBaseRaw = BigInt(Math.round((tier.amountUsdc / limitPriceUsd) * 1e6)) * 10n ** 12n;
          const comp = computeStrcHedgeQtyForAsset({
            baseAsset,
            filledQtyRaw: estBaseRaw,
            anchorCr: anchor.anchorCr,
            apyVaultRate: apyRate,
            hedgeRatio: effectiveHedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            qtyStep: '0.01',
          });
          estStrcQty = comp.qty;
          estStrcNotionalUsd = Math.round(comp.targetNotionalUsd * 100) / 100;
        }
      }
      const maxBuy1e8 = isApy ? effectiveSecondaryMaxBuy1e8 : effectiveMaxBuy1e8;
      let vaultAllowed = true;
      let vaultBlockReason: string | null = null;
      if (walletMode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          vaultAllowed = false;
          vaultBlockReason = '尚未读到金库链上状态';
        } else if (vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null)) {
          vaultAllowed = false;
          vaultBlockReason = '金库合约或冷热分权校验未通过';
        } else if (v.error) {
          vaultAllowed = false;
          vaultBlockReason = `读取金库状态失败：${v.error}`;
        } else if (v.paused !== false) {
          vaultAllowed = false;
          vaultBlockReason = '金库当前处于链上暂停状态';
        } else if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
          vaultAllowed = false;
          vaultBlockReason = '金库 orderEpoch 无效';
        } else if (isApy && (v.vaultVersion !== 3 || !v.secondaryBaseMatches)) {
          vaultAllowed = false;
          vaultBlockReason = '当前金库不是支持 apyUSD 的 v3 金库';
        } else if (maxBuy1e8 === null || maxBuy1e8 <= 0n) {
          vaultAllowed = false;
          vaultBlockReason = `金库 ${baseAsset} 静态买价上限为 0 或未就绪`;
        } else if (limitPriceUsd && limitPriceUsd > 0) {
          const amounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
          let ok = vaultBuyOrderSatisfiesGuard(amounts.sellAmountRaw, amounts.buyAmountRaw, maxBuy1e8);
          if (!ok) {
            const minBuy = (amounts.sellAmountRaw * 10n ** 20n + maxBuy1e8 - 1n) / maxBuy1e8;
            ok = minBuy > amounts.buyAmountRaw && minBuy - amounts.buyAmountRaw <= (amounts.buyAmountRaw / 100_000n) + 1n;
          }
          if (!ok) {
            vaultAllowed = false;
            vaultBlockReason = `买单限价 $${limitPriceUsd.toFixed(4)} 高于金库链上静态上限 $${(Number(maxBuy1e8) / 1e8).toFixed(4)}`;
          }
        }
      }
      const cowSlotIdx = isApy ? APY_COW_TIER_INDEX_OFFSET + idx : idx;
      const tierOrders = activeOrders
        .filter(o => o.side === 'buy_apx' && o.tierIndex === cowSlotIdx)
        .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
      const matchedOrder = tierOrders[0] ?? null;
      const rolloverOrder = tierOrders[1] ?? null;
      const kOrders = activeKyberOrders
        .filter(o => o.side === 'buy' && o.baseAsset === baseAsset && o.tierIndex === idx)
        .sort((a, b) => (b.expiredAt - a.expiredAt) || (b.createdAt - a.createdAt));
      const matchedKyber = kOrders[0] ?? null;
      return {
        tierIndex: idx,
        baseAsset,
        discountPct: tier.discountPct,
        amountUsdc: tier.amountUsdc,
        cowAmountUsdc: split.cowUsdc,
        kyberAmountUsdc: split.kyberUsdc,
        enabled: tier.enabled,
        limitPriceUsd,
        estApxQty,
        estStrcQty,
        estStrcNotionalUsd,
        hedgeable,
        hedgeBlockReason,
        vaultAllowed,
        vaultBlockReason,
        activeOrderUid: matchedOrder?.orderUid ?? null,
        activeOrderStatus: matchedOrder?.status ?? null,
        rolloverOrderUid: rolloverOrder?.orderUid ?? null,
        rolloverOrderStatus: rolloverOrder?.status ?? null,
        kyberActiveOrderHash: matchedKyber?.orderHash ?? null,
        kyberActiveOrderStatus: matchedKyber?.status ?? null,
      };
    };

    const tierPreviews: ApyxTierPreview[] = cfg.tiers.map((tier, idx) => buildTierPreview('apxUSD', tier, idx));
    const apyTierPreviews: ApyxTierPreview[] = cfg.apyUsdTiers.map((tier, idx) => buildTierPreview('apyUSD', tier, idx));

    const nowSecForView = Math.floor(t / 1000);
    const buyBudget = computeBuyLadderBudget(
      activeOrders.filter(o => o.side === 'buy_apx'),
      cfg,
      nowSecForView,
      { mode: this.mode, walletMode, tradingAddress: tradeAddr },
    );
    const kyberCommittedView = computeKyberCommittedUsdc(
      activeKyberOrders,
      kyberDust,
      nowSecForView,
      { scope: this.kyberBuyScope(), refreshLeadSec: cfg.refreshLeadSec },
    );
    const activeBuyNotionalUsdc = Math.round((buyBudget.effectiveUsdc + kyberCommittedView.effectiveUsdc) * 100) / 100;
    const grossBuyNotionalUsdc = Math.round((buyBudget.grossUsdc + kyberCommittedView.liveGrossUsdc) * 100) / 100;
    const rolloverOrderCount = buyBudget.rolloverOrderCount;
    const heldApxRaw = activePositions.reduce((s, p) => s + (BigInt(p.apxQtyRaw) - BigInt(p.apxSoldRaw)), 0n);
    const heldCostUsdc = Math.round(
      activePositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0) * 100,
    ) / 100;
    const activePosIdsForSummary = new Set(activePositions.map(p => p.id));
    const provOrderByPosSummary = new Map<string, bigint>();
    for (const o of activeOrders) {
      if (o.side === 'buy_apx' && isActiveProvisionalFill(o) && o.positionId !== null && activePosIdsForSummary.has(o.positionId)) {
        provOrderByPosSummary.set(o.positionId, (provOrderByPosSummary.get(o.positionId) ?? 0n) + BigInt(o.sellAmountRaw));
      }
    }
    let provisionalOverlapRaw = 0n;
    for (const p of activePositions) {
      const overlap = provOrderByPosSummary.get(p.id) ?? 0n;
      const entryRaw = BigInt(p.entryUsdcRaw);
      if (overlap > 0n) provisionalOverlapRaw += overlap < entryRaw ? overlap : entryRaw;
    }
    const provisionalOverlapUsdc = scaleBigInt(provisionalOverlapRaw, APYX_DECIMALS.usdc, 4);
    let netShortStrcQty = '0';
    for (const p of activePositions) {
      const net = sub(p.hedgedStrcQty, p.unwoundStrcQty);
      if (cmp(net, '0') > 0) netShortStrcQty = add(netShortStrcQty, net);
    }
    const todayRealizedPnlUsd = Math.round(this.store.sumTodayRealizedPnl(utcDayStart(t), this.mode) * 100) / 100;
    const liveBlockers = this.computeLiveBlockers();

    return {
      available: !this.closed,
      mode: this.mode,
      status: this.status,
      sessionId: this.sessionId,
      bootRecovered: this.bootRecovered,
      bootRecoveryError: this.bootRecoveryError,
      haltReason: this.haltReason,
      // STRC 急跌冷却已取消，字段保留供页面与只读接口兼容，恒为 null
      cooldownUntil: null,
      cooldownReason: null,
      blockReason: this.blockReason,
      config: cfg,
      configRevision: this.configState.revision,
      configUpdatedAt: this.configState.updatedAt,
      anchor: {
        ...anchor,
        strcRefPrice,
        strcSource,
        strcDrop1mPct: drops.drop1mPct,
        strcDrop5mPct: drops.drop5mPct,
        curveApxSpotSell: snap.curves.apxUsdc.spotSellPrice,
      },
      tierPreviews,
      apyTierPreviews,
      kyber: {
        enabled: cfg.kyberEnabled,
        sharePct: cfg.kyberSharePct,
        vaultReady: Boolean(this.onchainVault && this.onchainVault.vaultVersion === 3 && this.onchainVault.kyberProtocolMatches && !this.onchainVault.error),
        protocolNonce: this.onchainVault?.protocolNonce ?? null,
        provisionalHedgeEnabled: cfg.kyberProvisionalHedgeEnabled,
        maxUnhedgedDustUsd: cfg.maxUnhedgedDustUsd,
        apiFreeze: this.kyberChannel.apiFreezeInfo(t),
        activeOrders: activeKyberOrders,
        recentOrders: this.store.listRecentKyberOrders(30),
        dust: kyberDust,
        activeBuyNotionalUsdc: Math.round(kyberCommittedView.effectiveUsdc * 100) / 100,
        dustUsdc: Math.round(kyberCommittedView.dustUsdc * 100) / 100,
      },
      wallet: {
        configured: Boolean(this.wallet),
        filePresent: hasApyxWalletFile(this.dataDir),
        invalidFilePresent: !this.wallet && this.walletFileInvalid && hasApyxWalletFile(this.dataDir),
        mode: walletMode,
        address: tradeAddr,
        tradingAddress: tradeAddr,
        operatorAddress: opAddr,
        vaultAddress: vaultAddr,
        expectedCodeHash: this.wallet ? walletExpectedCodeHash(this.wallet) : null,
        domainName: this.wallet ? (walletVaultDomain(this.wallet)?.domainName ?? null) : null,
        domainVersion: this.wallet ? (walletVaultDomain(this.wallet)?.domainVersion ?? null) : null,
        expectedOwner: this.wallet ? walletExpectedOwner(this.wallet) : null,
        approveSupported: walletMode === 'eoa',
        rpcHost: walletRpcHost(this.wallet?.rpcUrl),
        customRpc: Boolean(this.wallet?.rpcUrl),
        error: this.walletError,
        onchain: this.onchainWallet,
        vault: this.onchainVault,
        onchainError: this.onchainWalletError,
        pendingApproves: this.store.listPendingApproveTxs(),
        recentApproves: this.store.listRecentApproveTxs(10),
        pendingVaultTxs: this.store.listPendingVaultTxs(),
        recentVaultTxs: this.store.listRecentVaultTxs(10, vaultAddr ?? undefined),
      },
      binance: {
        configured: this.hedger.configured(),
        accountId: this.hedger.accountId(),
        accountMode: this.hedger.accountMode(),
        symbol: APYX_HEDGE_SYMBOL,
        rules,
        book,
        l205BlockedReason: this.l205BlockedReason,
      },
      summary: {
        activeOrderCount: activeOrders.length + activeKyberOrders.length,
        activeBuyNotionalUsdc,
        grossBuyNotionalUsdc,
        rolloverOrderCount,
        openPositionCount: activePositions.length,
        attentionPositionCount: activePositions.filter(p => p.status === 'attention').length,
        heldApxUsd: Math.round(scaleBigInt(heldApxRaw, APYX_DECIMALS.apxUsd, 4) * 100) / 100,
        heldCostUsdc,
        netShortStrcQty,
        todayRealizedPnlUsd,
        remainingBudgetUsdc: Math.max(0, Math.round((cfg.maxTotalUsdc - heldCostUsdc - activeBuyNotionalUsdc + provisionalOverlapUsdc) * 100) / 100),
      },
      liveReady: liveBlockers.length === 0,
      liveBlockers,
      activeOrders,
      recentOrders: this.store.listRecentCowOrders(30),
      activePositions,
      recentHedges: this.store.listRecentHedges(30),
      autoResume: { ...this.autoResumeView },
      updatedAt: this.lastTickAt || t,
    };
  }

  historyView(options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }): {
    items: (ApyxPositionRecord & { hedges: ApyxHedgeRecord[] })[];
    nextCursor: PageCursor | null;
  } {
    const page = this.store.listClosedPositions(options);
    return {
      items: page.items.map(pos => ({
        ...pos,
        hedges: this.store.listHedgesByPosition(pos.id),
      })),
      nextCursor: page.nextCursor,
    };
  }

  shutdown(): void {
    this.draining = true;
    this.clearUidCancelWake?.();
    this.controlEpoch++;
    if (!this.loopStopCtrl.signal.aborted) {
      this.loopStopCtrl.abort(new DOMException('Apyx 执行循环正在停止', 'AbortError'));
    }
  }

  /** 优雅停机（幂等）：停接新单 -> 有界等待在途 tick/控制命令/Binance 对冲完成 -> 独立撤单时窗撤清全部活动 CoW 买单 -> 关闭数据库。 */
  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      if (this.drained) return;
      this.drained = true;
      this.shutdown();
      const drainCtrl = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled([
            this.tickInflight ?? Promise.resolve(),
            this.legacyReceiptWork ?? Promise.resolve(),
            this.uidCancelDispatch ?? Promise.resolve(),
            this.uidCancelReceiptWork ?? Promise.resolve(),
            this.lifecycleQueue,
            this.vaultTxQueue,
            ...this.positionLocks.values(),
            ...this.pendingHalts,
            ...this.inFlightOrderSubmits,
            this.hedger.waitIdle(DRAIN_WAIT_MS),
          ]),
          this.sleep(DRAIN_WAIT_MS),
        ]);
        if (!this.closed) {
          // 撤单窗口独立在等待阶段之后创建，且 waitInFlightMs=0（上方已等满 DRAIN_WAIT_MS），确保单笔挂起绝不耗尽撤单超时
          const cancelSignal = anySignal([drainCtrl.signal], DRAIN_CANCEL_TIMEOUT_MS);
          const ethWei = this.onchainWallet !== null ? BigInt(this.onchainWallet.ethWei) : null;
          const skipLiveVaultZeroEthCancel = this.walletMode() === 'vault'
            && this.configState.config.minEthGas === 0
            && (
              ethWei === null
              || ethWei < VAULT_DRAIN_MIN_ETH_WEI
              || (this.lastVaultCancelFailEthWei !== null && ethWei <= BigInt(this.lastVaultCancelFailEthWei))
            );
          if (skipLiveVaultZeroEthCancel) {
            const obsActive = this.store.listTrackingCowOrders('observe').filter(
              o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
            );
            if (obsActive.length > 0) {
              await this.cancelOrderBatch(obsActive, '服务停止撤单', cancelSignal).catch(() => undefined);
            }
            const liveActive = this.store.listTrackingCowOrders('live').filter(
              o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
            );
            if (liveActive.length > 0) {
              this.log('Vault 零 ETH 模式停机跳过实盘买单链上作废，重启后将继续跟踪或按短 TTL 自然到期');
            }
          } else {
            await this.cancelAllActiveBuyOrders('服务停止撤单', cancelSignal, 0).catch(() => undefined);
          }
          // #14 P2-3：优雅停机落盘 drainedAt 时间戳，供重启后计算真实停机时长 TTL
          if ((this.status === 'running' || this.status === 'paused') && this.store.getRuntimeIntentRaw()) {
            try {
              this.persistRuntimeIntent(this.status, this.now());
            } catch (err) {
              this.log(`停机写入 drainedAt 失败：${sanitizeExecError(err)}`);
            }
          }
        }
      } finally {
        drainCtrl.abort();
        if (!this.ioStopCtrl.signal.aborted) {
          this.ioStopCtrl.abort(new DOMException('Apyx 执行服务已停机', 'AbortError'));
        }
        this.close();
      }
    })();
    return this.drainPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shutdown();
    this.releaseL205ActiveClaim();
    this.unregisterL205Participant?.();
    this.unregisterL205Participant = null;
    if (!this.ioStopCtrl.signal.aborted) {
      this.ioStopCtrl.abort(new DOMException('Apyx 执行服务已关闭', 'AbortError'));
    }
    this.store.close();
  }
}

export { formatRawUnits };
export type { Hex };
