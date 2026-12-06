// Apyx 以太坊主网 CoW Swap 动态限价单 + Binance STRCUSDT 自动对冲核心引擎（docs/apyx.md 第 6 节，R3）。
// 核心设计：
// - 冷启动一律 stopped，先执行 boot 恢复（核对未结 approve / CoW 孤儿单 / Binance 未知对冲单），再由人工确认启动；
// - 实盘以保守实时锚 min(cappedCr, liveEstimatedCr) 挂出三档 >=8% 折价 Fill-or-Kill 短有效期 CoW 买单；
// - 实盘撤单保留档位，按主网最终规范区块核清作废、到期零成交或实际收付后释放额度；
// - 暂停/停机/熔断期间持续跟踪未到期 CoW 挂单，杜绝晚成交漏对冲；
// - 全部编号写操作串行队列执行、并发去重并持久保存 accepted / rejected 回执（L204）。
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import type { CurrentFinalityCursor } from '../chain-finality.ts';
import { ContractError, type AccountBinding, type PageCursor } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { add, cmp, isZero, sub } from '../decimal.ts';
import { addressOf, isAddress, lower, quantity, type Hex } from '../mev/codec.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, APYX_VAULT_SETUP_FILE, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID, isVaultRecoveryAction, vaultHeadIsCurrent } from './contracts.ts';
import { apyxCowApproval, createCowClient, CowApiError, verifyApyxCowExecution, verifyApyxCowOrder, type CowClient, type CowRemoteOrder } from './cow-client.ts';
import {
  computeCowOrderDigest, COW_DEFAULT_APP_DATA_HASH, COW_INVALIDATED_FILLED_AMOUNT, COW_MAX_BATCH_CANCEL, COW_MIN_TTL_SEC,
  hashCowOrderStruct, packCowOrderUid, signCowCancellations, signCowOrder, signVaultCowOrder, unpackCowOrderUid,
} from './cow-eip712.ts';
import { ApyxExecStore, cowProofKey, type CowBlockProof, type DeployReplacement } from './exec-store.ts';
import { restoreCowProof, type CowProofProgress } from './cow-finality.ts';
import { readLegacyDeployIdentity } from './legacy-deploy.ts';
import {
  computeBuyOrderAmounts,
  computeConservativeAnchor,
  computeExitSellPricing,
  computeSellOrderAmounts,
  computeStrcHedgeQty,
  computeVaultEffectiveMaxBuy1e8,
  computeVaultEffectiveMinSell1e8,
  hedgeAccountKey,
  isPositionApxCleared,
  isTrackingCowStatus,
  sanitizeExecError,
  validateApyxExecConfig,
  vaultBuyOrderSatisfiesGuard,
  vaultSellOrderSatisfiesGuard,
  type ApyxApproveTxRecord,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecStatus,
  type ApyxHedgeRecord,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ApyxWalletMode,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import { ApyxStrcHedger, type ApyxStrcRulesView } from './hedger.ts';
import type { ApyxSnapshotView } from './model.ts';
import {
  VAULT_DEPLOY_MISSING_LIMIT,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  broadcastSignedTransaction,
  buildVaultOwnerCalldata,
  checkApproveReceipt,
  cleanApyxVaultSetupTemps,
  checkLegacyNonceBeforeSigning,
  type ApyxReceiptSearches,
  cleanApyxWalletTemps,
  createEthMainnetRpc,
  deserializeVaultGuardConfig,
  findExistingVaultContracts,
  finalizedVaultAbsent,
  formatRawUnits,
  hasApyxVaultSetupFile,
  hasApyxWalletFile,
  historicalVaultHashes,
  inspectOnchainVaultSignature,
  matchesFinalizedCowTrade,
  storedVaultDeploymentIntentHash,
  parseApyxWalletRpc,
  parseApyxWalletSetup,
  parseDecimalToRaw,
  parseVaultStageSetup,
  pendingVaultHashes,
  planApproveTransaction,
  planVaultDeployment,
  planVaultOperatorTx,
  readApyxVaultSetup,
  readApyxVaultKnown,
  readApyxWallet,
  readOnchainCowFilledAmount,
  readOnchainVaultWalletState,
  readOnchainWalletState,
  readVaultSetupOnchainStatus,
  removeApyxVaultSetup,
  removeApyxWallet,
  resolveWalletRpcUrl,
  signApproveTransaction,
  signVaultDeployment,
  signVaultOperatorTx,
  tokenContractFor,
  verifyCowOrphanApproval,
  walletExpectedOwner,
  walletModeOf,
  walletOperatorAddress,
  walletOperatorPrivateKey,
  walletRpcHost,
  walletTradingAddress,
  walletVaultAddress,
  writeApyxVaultKnown,
  writeApyxVaultSetup,
  writeApyxWallet,
  type ApyxApproveToken,
  type ApyxOnchainVaultState,
  type ApyxOnchainWalletState,
  type ApyxPendingVaultDeploy,
  type ApyxPendingVaultDeployTx,
  type ApyxVaultSetupFile,
  type ApyxVaultWalletFile,
  type ApyxVaultSetupOnchainStatus,
  type ApyxWalletFile,
  type ExistingVaultCandidates,
  type SerializedVaultGuardConfig,
  type CowFinalizedFill,
  type VaultOperatorTxAction,
  type VaultOwnerCalldataReply,
  vaultDeployIntentHash,
} from './wallet.ts';
import { encodeVaultDeploymentData, VAULT_MAX_INVALIDATE_BATCH, vaultDeploymentDigest } from './vault-deploy.ts';
import { computeCreateAddress, verifyVaultCreation, type VaultCreationRequest } from './vault-proof.ts';

const EMPTY_OWNER = '0x' + '0'.repeat(40);

function confirmedVaultDeployment(setup: ApyxVaultSetupFile, confirmOperator: unknown, deploymentDigest: unknown) {
  const stagedOp = lower(addressOf(setup.operatorPrivateKey));
  if (typeof confirmOperator !== 'string' || lower(confirmOperator.trim()) !== stagedOp) {
    throw new ContractError(409, 'wallet_mismatch', '确认的 Operator 地址与当前待部署配置不一致');
  }
  const guard = deserializeVaultGuardConfig(setup.guardConfig);
  const digest = vaultDeploymentDigest(encodeVaultDeploymentData(setup.expectedOwner, stagedOp, guard));
  if (typeof deploymentDigest !== 'string' || lower(deploymentDigest) !== digest) {
    throw new ContractError(409, 'deployment_intent_mismatch', '金库部署参数已变更，请重新核对 Owner、Operator 与全部护栏');
  }
  return { stagedOp, guard, digest };
}

function vaultIdentityError(v: ApyxOnchainVaultState, owner: string | null, allowLegacy = false): ContractError | null {
  if (v.owner === null || v.pendingOwner === null || v.operator === null) {
    return new ContractError(502, 'rpc_incomplete', v.error ?? 'RPC 未返回完整的金库角色');
  }
  if (!v.codeVerified && !(allowLegacy && v.legacy)) {
    return new ContractError(409, 'vault_code_mismatch', v.legacy ? '旧版金库仅支持撤权与迁移' : (v.error ?? '金库字节码未通过核验'));
  }
  if (!owner || v.owner !== owner) return new ContractError(409, 'owner_mismatch', '链上 Vault Owner 与预期冷钱包 expectedOwner 不一致');
  if (!v.operatorMatches) return new ContractError(409, 'operator_mismatch', '链上金库 Operator 与当前热钱包不一致');
  if (!v.ownerSeparationOk) return new ContractError(409, 'wallet_confusion', '金库冷热角色冲突');
  if (v.pendingOwner !== EMPTY_OWNER) return new ContractError(409, 'pending_owner', '金库待接管地址须经链上确认已清零');
  if (!v.creationVerified && !(allowLegacy && v.legacy)) return new ContractError(409, 'creation_unverified', v.error ?? '金库创建交易来源尚未核验');
  return null;
}

function vaultSigningError(vault: ApyxOnchainVaultState, owner: string | null, wallet: ApyxOnchainWalletState, now: number): ContractError | null {
  const issue = vaultIdentityError(vault, owner);
  if (issue) return issue;
  if (vault.creationHeight === null || !vaultHeadIsCurrent(wallet.blockNumber, wallet.blockTimestamp, now, vault.creationHeight)) {
    return new ContractError(409, 'creation_unverified', '签名前的主网区块已失效，请重新核对');
  }
  if (vault.paused) return new ContractError(409, 'vault_paused', 'ApyxCowVault 当前处于链上暂停状态，无法签发订单');
  return null;
}

function checkStagedGuards(v: ApyxOnchainVaultState, guard: SerializedVaultGuardConfig): void {
  const actual: Record<keyof SerializedVaultGuardConfig, string | number | boolean | null> = {
    minOracleCr: v.minOracleCrRaw, maxOracleCr: v.maxOracleCrRaw, maxOracleStaleSec: v.maxOracleStaleSec,
    ownerMaxBuyPrice: v.ownerMaxBuyPriceRaw, minBuyDiscountBps: v.minBuyDiscountBps,
    maxOrderDuration: v.maxOrderDuration, allowSellOrders: v.allowSellOrders,
    ownerMinSellPrice: v.ownerMinSellPriceRaw, minSellCrRatioBps: v.minSellCrRatioBps,
  };
  const differences = (Object.keys(actual) as (keyof SerializedVaultGuardConfig)[])
    .filter(key => actual[key] !== guard[key])
    .map(key => `${key}（链上 ${actual[key]}，本次 ${guard[key]}）`);
  if (differences.length) throw new ContractError(409, 'vault_guard_mismatch', `金库交易护栏不一致：${differences.join('、')}`);
}

const ACTIVE_TICK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
const CANCEL_SETTLE_GRACE_MS = 30_000;
const COW_EXPIRE_CHAIN_GRACE_SEC = 60;
const COW_MAX_REFRESH_LEAD_SEC = 120;
export const MAX_FINALIZING_TAILS_PER_TIER = 12;
export const MAX_FINALIZING_TAIL_AGE_SEC = 1_800;
export const FINALIZING_TAIL_POLL_INTERVAL_MS = 30_000;
export const COW_ROLLOVER_CANCEL_REASON = '临期接力已挂新单，自动撤销旧单';
type CowOrderEvidence = CowFinalizedFill & { walletEpoch: number };
const MAX_CONSECUTIVE_COW_ERRORS = 3;
const DRAIN_WAIT_MS = 4_000;
const DRAIN_CANCEL_TIMEOUT_MS = 3_000;
const URGENT_STRC_BOOK_TIMEOUT_MS = 2_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const WALLET_POLL_FAST_MS = 15_000;
const WALLET_POLL_RUNNING_MS = 20_000;
const WALLET_POLL_VIEWER_MS = 30_000;
const WALLET_POLL_IDLE_MS = 300_000;
const VIEWER_ACTIVE_TTL_MS = 120_000;
const VAULT_DEPLOYING_POLL_MS = 12_000;
const VAULT_REJECT_REFRESH_COOLDOWN_MS = 5_000;
const MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS = 10_000;
const MAX_VALID_TO_EXTRAPOLATE_SEC = 120;
const L205_REFRESH_MS = 15_000;
const VAULT_CANCEL_FAIL_ALERT_MS = 60_000;
const COW_BOOT_PAGE_SIZE = 50;
const MAX_COW_BOOT_PAGES = 20;
const COW_ORPHAN_CHECK_BATCH = 64;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);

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
  cowClient?: CowClient;
  createRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWakeFeed?: () => void;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  log?: (line: string) => void;
  cancelGraceMs?: number;
  urgentStrcTimeoutMs?: number;
}

export interface ApyxTierPreview {
  tierIndex: number;
  discountPct: number;
  amountUsdc: number;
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
}

export interface ApyxVaultSetupView {
  setupId: string;
  stage: 'staged' | 'deploying';
  operatorAddress: string;
  expectedOwner: string;
  guardConfig: SerializedVaultGuardConfig;
  rpcHost: string;
  customRpc: boolean;
  ethWei: string | null;
  nonce: number | null;
  estDeployGas: string | null;
  estDeployFeeWei: string | null;
  gasEstimated: boolean;
  deploy: {
    hash: string;
    nonce: number;
    expectedVaultAddress: string;
    gasLimit: string;
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
    at: number;
  } | null;
  deployError: string | null;
  reuseConflict: boolean;
  rpcError: string | null;
  checkedAt: number | null;
}

export interface ApyxExecStateView {
  available: boolean;
  mode: ApyxExecMode;
  status: ApyxExecStatus;
  sessionId: string | null;
  bootRecovered: boolean;
  bootRecoveryError: string | null;
  haltReason: string | null;
  cooldownUntil: number | null;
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
  wallet: {
    configured: boolean;
    mode: ApyxWalletMode | null;
    address: string | null;
    tradingAddress: string | null;
    operatorAddress: string | null;
    vaultAddress: string | null;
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
    vaultSetup?: ApyxVaultSetupView | null;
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
export function isNearExpiryOpenTail(
  order: ApyxCowOrderRecord,
  cfg: ApyxExecConfig,
  nowSec: number,
): boolean {
  return order.side === 'buy_apx'
    && order.status === 'open'
    && order.cancelRequestedAt === null
    && order.validTo - nowSec <= cfg.refreshLeadSec;
}

/** 已过 validTo、且经持久化 rolloverState 确认为常规接力到期/撤单、仅待主网 finalized 规范链归档的旧买单。 */
export function isFinalizingRolloverTail(order: ApyxCowOrderRecord, nowSec: number): boolean {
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
  let rolloverOrderCount = 0;

  for (const order of trackingBuys) {
    if (order.side !== 'buy_apx') continue;
    const usd = orderNotionalUsdc(order);
    grossUsdc += usd;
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

  return { effectiveUsdc, grossUsdc, rolloverOrderCount, buckets };
}

function planBuyTier(orders: ApyxCowOrderRecord[], cfg: ApyxExecConfig, scope: BuyLadderScope, idx: number, nowSec: number) {
  const budget = computeBuyLadderBudget(orders, cfg, nowSec, scope);
  const bucket = budget.buckets.get(idx);
  const live = bucket?.live ?? [];
  const finalizing = bucket?.finalizing ?? [];
  if (finalizing.length >= MAX_FINALIZING_TAILS_PER_TIER
    || finalizing.some(t => nowSec - t.validTo > MAX_FINALIZING_TAIL_AGE_SEC)) return null;
  const openRelayTail = live[0] ?? null;
  if (live.length > 1 || (openRelayTail && (openRelayTail.validTo <= nowSec || !isNearExpiryOpenTail(openRelayTail, cfg, nowSec)))) return null;
  const slotUsdc = Math.max(0, ...(bucket?.all ?? []).map(orderNotionalUsdc));
  return {
    openRelayTail,
    maxExistingValidTo: Math.max(0, ...(bucket?.all ?? []).map(o => o.validTo)),
    effectiveUsdc: budget.effectiveUsdc + Math.max(0, cfg.tiers[idx]!.amountUsdc - slotUsdc),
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
  private readonly cow: CowClient;
  private readonly makeRpc: (url: string, signal: AbortSignal) => RpcClient;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onWakeFeed?: () => void;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly cancelGraceMs: number;
  private readonly urgentStrcTimeoutMs: number;

  // loopStopCtrl 中止周期轮询；ioStopCtrl 保持存活至 drain 完成，防止停机瞬间打断在途对冲或撤单
  private readonly loopStopCtrl = new AbortController();
  private readonly ioStopCtrl = new AbortController();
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
  private cooldownUntil: number | null = null;
  private cooldownReason: string | null = null;
  private blockReason: string | null = null;

  private bootRecovered = false;
  private bootRecoveryError: string | null = null;
  private bootRecoveryPromise: Promise<void> | null = null;
  private consecutiveCowErrors = 0;
  private lastTickAt = 0;

  // 钱包与主网状态
  private walletEpoch = 0;
  private receiptSearches: ApyxReceiptSearches = new Map();
  private legacyReceiptWork: Promise<void> | null = null;
  private lastAttemptedRecoveryEpoch = -1;
  private wallet: ApyxWalletFile | null = null;
  private walletError: string | null = null;
  private onchainWallet: ApyxOnchainWalletState | null = null;
  private onchainVault: ApyxOnchainVaultState | null = null;
  private onchainWalletError: string | null = null;
  private lastWalletPollAt = 0;
  private walletPollSeq = 0;
  private walletPollAppliedSeq = 0;
  private lastVaultCancelFailAt = 0;
  private lastVaultCancelFailEthWei: string | null = null;
  private lastVaultRejectRefreshAt = 0;
  private unverifiedLiveBuyFills: { walletEpoch: number; fills: UnverifiedLiveBuyFill[] } | null = null;
  private lastFinalizingPollEpoch = -1;
  private readonly lastFinalizingPollAt = new Map<string, number>();
  private lastManualOnchainRefresh: { epoch: number; at: number } | null = null;
  private manualOnchainRefreshInflight: { epoch: number; promise: Promise<void> } | null = null;
  private lastViewedAt = 0;
  // 金库一键部署暂存状态（未上链转正前隔离在 apyx-vault-setup.json，不污染 apyx-wallet.json）
  private vaultSetup: ApyxVaultSetupFile | null = null;
  private vaultSetupStatus: ApyxVaultSetupOnchainStatus | null = null;
  private vaultSetupRpcError: string | null = null;
  private vaultSetupDeployError: string | null = null;
  private vaultSetupMissingCount = 0;
  private vaultSetupScannedNonce: number | null = null;
  private lastVaultSetupPollAt = 0;
  private vaultSetupPollSeq = 0;
  private vaultSetupPollInflight: { epoch: number; promise: Promise<void> } | null = null;
  private vaultSetupReuseConflict = false;
  private readonly provenWallets = new WeakMap<ApyxVaultWalletFile, number>();
  private readonly vaultReadHistory = new WeakMap<ApyxVaultWalletFile, { height: number; budget: ApyxOnchainWalletState | null }>();
  private readonly vaultCreationCursors = new Map<string, CurrentFinalityCursor>();

  // L205 缓存与 STRC 价格急跌跟踪
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private lastL205HedgeVersion = -1;
  private readonly strcSamples: { at: number; price: number }[] = [];
  private lastSeenCrRoundId: string | null = null;
  private lastSeenCrValue: number | null = null;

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
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onWakeFeed = deps.onWakeFeed;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-exec] ${line}\n`));
    this.cancelGraceMs = deps.cancelGraceMs ?? CANCEL_SETTLE_GRACE_MS;
    this.urgentStrcTimeoutMs = deps.urgentStrcTimeoutMs ?? URGENT_STRC_BOOK_TIMEOUT_MS;

    this.cow = deps.cowClient ?? createCowClient({ fetchImpl: deps.fetchImpl });
    this.makeRpc = deps.createRpcClient ?? ((url, signal) => createEthMainnetRpc(url, { fetchImpl: deps.fetchImpl, signal }));

    this.store = ApyxExecStore.openInDir(this.dataDir);
    this.configState = this.store.loadConfig(this.now);
    this.haltReason = this.store.getMeta('halt_reason');
    this.lastSeenCrRoundId = this.store.getMeta('last_cr_round_id');
    const savedCr = this.store.getMeta('last_cr_value');
    this.lastSeenCrValue = savedCr && Number.isFinite(Number(savedCr)) ? Number(savedCr) : null;

    this.hedger = new ApyxStrcHedger({
      store: this.store,
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      now: this.now,
      sleep: this.sleep,
      onAlert: this.onAlert,
      onHaltNeeded: reason => { this.scheduleHalt(reason); },
      log: this.log,
    });

    this.reloadWalletFromDisk();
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

  private clearVaultSetupMemory(): void {
    this.vaultSetupReuseConflict = false;
    this.vaultSetup = null;
    this.vaultSetupStatus = null;
    this.vaultSetupRpcError = null;
    this.vaultSetupDeployError = null;
    this.vaultSetupMissingCount = 0;
    this.vaultSetupScannedNonce = null;
    this.invalidateVaultSetupPollState();
  }

  /** 同代次 vaultSetup 切态（staged<->deploying）时统一作废旧轮询与手动刷新单飞/冷却（L089）。 */
  private invalidateVaultSetupPollState(): void {
    this.lastVaultSetupPollAt = 0;
    this.vaultSetupPollSeq++;
    this.vaultSetupPollInflight = null;
    this.manualOnchainRefreshInflight = null;
    this.lastManualOnchainRefresh = null;
  }

  private stagedOperatorAddress(): string | null {
    return this.vaultSetup ? lower(addressOf(this.vaultSetup.operatorPrivateKey)) : null;
  }

  private async recoverSignedDeploys(rpc: RpcClient, records: { txHash: string; at: number }[]): Promise<boolean> {
    if (!records.length) return true;
    const replies = await rpc.batch(records.map(row => ({ method: 'eth_getTransactionByHash', params: [row.txHash] }))).catch(() => []);
    if (this.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
    let verified = 0;
    for (const [index, row] of records.entries()) {
      const reply = replies[index];
      const identity = reply?.ok && readLegacyDeployIdentity(reply.result, row.txHash);
      if (identity) {
        this.store.importDeployNonce({ ...identity, txHash: row.txHash, at: row.at });
        verified++;
      }
    }
    return verified === records.length;
  }

  private async verifyPriorDeployIntents(rpc: RpcClient, sender: string, setup: ApyxVaultSetupFile): Promise<void> {
    if (!setup.deploy) return;
    // 通常只需一批。长期挂起并多次加价的旧部署可继续取下一批，每次请求保留已核实的进度。
    const deadline = performance.now() + 5_000;
    do {
      const earlier = this.store.unprovenDeploys(sender, setup.deploy.nonce);
      if (!earlier.length) return;
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，已中止旧部署核对');
      if (!this.ensureStagedSetupOnDisk(setup)) throw new ContractError(409, 'vault_setup_missing', '原部署暂存已移除或更换');
      const guard = deserializeVaultGuardConfig(setup.guardConfig);
      const missing = [];
      for (const row of earlier) {
        const originalIntent = row.staged && storedVaultDeploymentIntentHash(row.staged, setup.operatorPrivateKey, setup.expectedOwner, guard);
        if (originalIntent) {
          this.store.importDeployNonce({ sender, nonce: setup.deploy.nonce, txHash: row.txHash, intentHash: originalIntent, at: row.at });
        } else {
          missing.push(row);
        }
      }
      if (!await this.recoverSignedDeploys(rpc, missing)) return;
    } while (performance.now() < deadline);
  }

  private async checkWalletNonceBeforeSigning(rpc: RpcClient, sender: string, planned: number, replacement?: DeployReplacement, confirmation?: unknown): Promise<void> {
    const unlocated = this.store.takeUnlocatedDeploys(sender);
    if (unlocated.length) {
      const spellings = new Set([sender]);
      if (typeof confirmation === 'string' && lower(confirmation.trim()) === sender) spellings.add(confirmation);
      for (const prior of unlocated) {
        // 旧 HTTP 按原确认文本生成摘要。只有命中才能确认归属。
        if (!prior.sender && [...spellings].some(confirmOperator =>
          hashPayload('vault-deploy', { requestId: prior.requestId, confirmOperator }) === prior.payloadHash)) {
          this.store.bindUnlocatedDeploySender(prior.txHash, sender);
        }
      }
      await this.recoverSignedDeploys(rpc, unlocated);
      const pending = this.store.unlocatedDeploys(sender, 1)[0];
      if (pending) throw new ContractError(409, 'wallet_tx_unverified', `旧金库部署 ${pending.txHash} 的原发送者或 nonce 尚待核实，请更换可读取原交易的主网 RPC 后重试`);
    }
    const highest = this.store.highestUnverifiedNonce(sender, replacement);
    const consumed = await checkLegacyNonceBeforeSigning(rpc, sender, highest, planned);
    if (this.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
    if (consumed !== null) this.store.consumeDeployNoncesThrough(sender, consumed);
  }

  /** L095 / L204：将已落盘至 apyx-vault-setup.json 的部署编号补录为 apyx_commands 的 accepted 回执，防止崩溃重启后丢失回执或误记 rejected。 */
  private syncStagedDeployCommands(setup: ApyxVaultSetupFile | null): void {
    if (!setup?.deploy) return;
    const entries: ApyxPendingVaultDeployTx[] = [];
    if (setup.deploy.previous) entries.push(setup.deploy.previous);
    entries.push(setup.deploy);
    const sender = lower(addressOf(setup.operatorPrivateKey));
    const intentHash = vaultDeployIntentHash(sender, setup.expectedOwner, setup.guardConfig);
    for (const tx of entries) {
      const record = { sender, nonce: tx.nonce, txHash: tx.hash, intentHash, at: tx.at };
      let verified = this.store.hasDeployNonce(record);
      if (!verified) {
        let disk: ApyxVaultSetupFile | null = null;
        try { disk = readApyxVaultSetup(this.dataDir); } catch { /* 损坏的暂存不能证明旧交易身份。 */ }
        if (disk && isDeepStrictEqual(disk, setup)) {
          const originalIntent = storedVaultDeploymentIntentHash(tx, disk.operatorPrivateKey, disk.expectedOwner, deserializeVaultGuardConfig(disk.guardConfig));
          if (originalIntent) {
            const original = { ...record, intentHash: originalIntent };
            this.store.importDeployNonce(original);
            verified = this.store.hasDeployNonce(original);
          }
        }
      }
      if (!tx.requestId || !tx.subject || !tx.payloadHash) continue;
      if (this.inFlightCommands.has(tx.requestId)) continue;
      if (this.store.getCommandAnySubject(tx.requestId)) continue;
      let responseJson: string;
      try {
        responseJson = JSON.stringify(verified ? this.stateView() : { recovered: true, referenceId: tx.hash });
      } catch {
        responseJson = JSON.stringify({ recovered: true, referenceId: tx.hash });
      }
      this.store.saveCommand({
        requestId: tx.requestId,
        subject: tx.subject,
        operation: 'vault-deploy',
        state: 'accepted',
        rejectionCode: null,
        referenceKind: 'apyx-vault-deploy',
        referenceId: tx.hash,
        payloadHash: tx.payloadHash,
        responseJson,
        acceptedAt: tx.at,
      });
    }
  }

  /** L207：每次读写或签名前核对磁盘上的 apyx-vault-setup.json 仍在且身份未变更，若已被人工删除吊销则立即清空内存并中止。 */
  private ensureStagedSetupOnDisk(expected: ApyxVaultSetupFile): ApyxVaultSetupFile | null {
    let disk: ApyxVaultSetupFile | null = null;
    try {
      disk = readApyxVaultSetup(this.dataDir);
    } catch {
      disk = null;
    }
    if (
      !disk
      || disk.setupId !== expected.setupId
      || disk.operatorPrivateKey !== expected.operatorPrivateKey
      || lower(disk.expectedOwner) !== lower(expected.expectedOwner)
      || disk.createdAt !== expected.createdAt || disk.rpcUrl !== expected.rpcUrl
      || !isDeepStrictEqual(disk.guardConfig, expected.guardConfig) || !isDeepStrictEqual(disk.deploy, expected.deploy)
    ) {
      this.clearVaultSetupMemory();
      this.walletEpoch++;
      this.log('检测到磁盘 apyx-vault-setup.json 已被移除或更换，已清空内存暂存热私钥');
      return null;
    }
    return disk;
  }

  private requireStagedSetupId(setup: ApyxVaultSetupFile, setupId: unknown): void {
    if (typeof setupId !== 'string' || !setupId) throw new ContractError(400, 'missing_field', '须提供本次确认的 setupId');
    if (this.vaultSetup !== setup || setupId !== setup.setupId) {
      throw new ContractError(409, 'vault_setup_changed', '暂存代次已变更，请重新核对向导');
    }
    if (!this.ensureStagedSetupOnDisk(setup)) {
      if (hasApyxVaultSetupFile(this.dataDir)) throw new ContractError(409, 'vault_setup_changed', '磁盘上的金库暂存已更换，请重新核对向导');
      throw new ContractError(409, 'vault_setup_missing', '磁盘上的 apyx-vault-setup.json 已被移除，暂存部署已吊销');
    }
  }

  private requireStagedDeploymentVersion(setup: ApyxVaultSetupFile, setupId: unknown, expectedHash: unknown): void {
    if (expectedHash === undefined) throw new ContractError(400, 'missing_field', '须提供本次确认的 expectedDeploymentHash');
    if (expectedHash !== null && (typeof expectedHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(expectedHash))) {
      throw new ContractError(400, 'invalid_deployment_hash', 'expectedDeploymentHash 须为已登记的交易哈希或 null');
    }
    if ((expectedHash === null ? null : lower(expectedHash)) !== (setup.deploy?.hash ?? null)) {
      throw new ContractError(409, 'vault_setup_changed', '已登记的部署交易已变更，请重新核对向导');
    }
    this.requireStagedSetupId(setup, setupId);
  }

  private reloadWalletFromDisk(): void {
    cleanApyxWalletTemps(this.dataDir);
    cleanApyxVaultSetupTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    this.onchainWallet = null;
    this.onchainVault = null;
    this.clearVaultSetupMemory();
    try {
      const loaded = readApyxWallet(this.dataDir);
      if (loaded) {
        const opAddr = walletOperatorAddress(loaded);
        const vaultAddr = walletVaultAddress(loaded);
        const others = this.otherWallets();
        if (others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr))) {
          this.walletError = '已录入钱包与 ASTER 或 MEV 共用地址，已拒绝采用，请更换专用钱包';
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
          // 若转正写完 apyx-wallet.json 后、删除 apyx-vault-setup.json 前发生崩溃，启动时先补录未入库部署编号再清理残留暂存
          try {
            const leftover = readApyxVaultSetup(this.dataDir);
            if (leftover) this.syncStagedDeployCommands(leftover);
          } catch { /* ignore corrupt leftover */ }
          removeApyxVaultSetup(this.dataDir);
        }
      }
    } catch (error) {
      this.walletError = sanitizeExecError(error);
      this.log(`读取热钱包失败：${this.walletError}`);
    }

    if (!this.wallet && !this.walletError) {
      try {
        const staged = readApyxVaultSetup(this.dataDir);
        if (staged) {
          const opAddr = lower(addressOf(staged.operatorPrivateKey));
          const others = this.otherWallets();
          if (others.some(o => lower(o) === opAddr)) {
            this.walletError = '待部署的金库 Operator 热钱包与 ASTER / MEV / Aster 接针共用地址，已拒绝采用，请移除或更换专用热钱包';
            this.log(this.walletError);
            this.syncStagedDeployCommands(staged);
          } else {
            this.vaultSetup = staged;
            this.syncStagedDeployCommands(staged);
          }
        }
      } catch (error) {
        this.walletError = sanitizeExecError(error);
        this.log(`读取金库部署暂存失败：${this.walletError}`);
      }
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

  /** 返回服务器热私钥地址（含暂存待部署的 Operator 地址）供全平台跨模块互斥检查。 */
  walletAddress(): string | null {
    return this.operatorAddress() ?? this.stagedOperatorAddress();
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (!this.wallet && Boolean(this.vaultSetup?.deploy)) return true;
    if (this.store.listTrackingCowOrders().length > 0) return true;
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
    if (this.store.listTrackingCowOrders('live').length > 0 || this.store.listActivePositions('live').length > 0) {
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
    if (this.closed || this.draining || signal?.aborted || (!this.wallet && !this.vaultSetup)) {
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
      } else if (this.vaultSetup) {
        await this.pollVaultSetup(this.ioStopCtrl.signal, true);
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
    }
    const livePositions = this.store.listActivePositions('live');
    if (livePositions.length > 0) {
      reasons.push(`Apyx 仍有 ${livePositions.length} 笔未平仓实盘持仓（含 STRCUSDT 对冲仓）`);
    }
    const liveOrders = this.store.listTrackingCowOrders('live');
    if (liveOrders.length > 0) {
      reasons.push(`Apyx 仍有 ${liveOrders.length} 笔未结清实盘 CoW 挂单`);
    }
    const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    if (unsettledHedges.length > 0) {
      reasons.push(`Apyx 仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
    }
    return reasons;
  }

  /** 供 native-spread 与 aster-wick L205 双向隔离使用。 */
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
      }

      this.mode = input.mode;
      this.status = 'running';
      this.sessionSeq++;
      this.sessionId = `apx-s-${this.now()}-${this.sessionSeq}`;
      this.controlEpoch++;
      this.haltReason = null;
      this.cooldownUntil = null;
      this.cooldownReason = null;
      this.blockReason = null;
      this.consecutiveCowErrors = 0;
      this.store.setMeta('halt_reason', null);
      const walletMode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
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
      this.onWakeFeed?.();
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 脱锚执行已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，档位 ${this.configState.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}%/$${t.amountUsdc}`).join('、')}，总上限 $${this.configState.config.maxTotalUsdc}，对冲率 ${(this.configState.config.hedgeRatio * 100).toFixed(0)}%`,
      );
      return { referenceId: this.sessionId, value: this.stateView() };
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
      if (this.status !== 'halted') {
        this.status = 'stopped';
        this.sessionId = null;
      }
      markDispatched();
      await this.cancelAllActiveBuyOrders('手动停止会话', this.ioStopCtrl.signal);
      return { referenceId: expectedSessionId, value: this.stateView() };
    });
  }

  emergencyCancel(input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<ApyxExecStateView> {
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
      this.store.setMeta('halt_reason', this.haltReason);
      markDispatched();
      await this.cancelAllActiveBuyOrders('手动一键急停全撤', this.ioStopCtrl.signal);
      this.onAlert?.('apyx-fault', '【Apyx 一键急停全撤】已撤销全部在途 CoW 买单并冻结新开仓，后台将继续追踪未到期订单与既有持仓');
      return { referenceId: this.sessionId ?? 'emergency', value: this.stateView() };
    });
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
        // 仅平清 Binance STRC 空单（例如用户已在链上自行卖出 apxUSD），与 tick 退出平仓按 positionId 串行互斥
        await this.enqueuePositionWork(pos.id, async () => {
          if (pos.mode === 'live' && this.store.listUnsettledHedges().some(h => h.positionId === pos.id)
              && this.store.positionFillState(pos) === 'verified') {
            const checked = await this.hedger.recoverUnsettledHedges(this.ioStopCtrl.signal, pos.id);
            if (checked.settled !== checked.checked) throw new ContractError(409, 'position_hedge_pending', '原 Binance 委托尚待核清，已保留在途数量');
          }
          const latestPos = this.store.positionForExecution(pos.id);
          if (!latestPos) throw new ContractError(404, 'not_found', '持仓记录不存在');
          if (latestPos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
          if (latestPos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
          if (!await this.checkPositionForExecution(latestPos, true)) return;
          const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            if (latestPos.mode === 'live' && !this.hedger.configured()) {
              throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
            }
            // 一旦进入交易所下单阶段即标为已受理，即使减仓部分完成或转 attention 也绝不落盘 rejected（L204）
            markDispatched();
            await this.hedger.unwindShort(latestPos.id, this.configState.config, this.ioStopCtrl.signal, true);
          }
          this.tryFinalizePosition(latestPos.id, true);
        });
        return { referenceId: pos.id, value: this.stateView() };
      }

      await this.submitExitSellOrderForPosition(pos.id, true, this.ioStopCtrl.signal, markDispatched);
      return { referenceId: pos.id, value: this.stateView() };
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('dismiss', input.requestId, subject, input, 'apyx-position', async () => {
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
        throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
      }
      const pos = this.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
      if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');
      const at = this.now();
      const note = typeof input.note === 'string' && input.note.trim() ? sanitizeExecError(input.note, 120) : null;
      this.store.updatePosition({
        ...pos,
        status: 'closed',
        closedAt: at,
        updatedAt: at,
        attentionReason: note ? `人工核实归档：${note}` : '人工核实归档',
      });
      return { referenceId: pos.id, value: this.stateView() };
    });
  }

  // ---- 热钱包与有界链上授权接口 ----

  /** 手工录入可以接替已确认的暂存。旧版损坏文件只在链上核验前后内容相同时清理。 */
  private checkManualWalletStage(expectedId: string | null): string | null {
    let stage = this.vaultSetup && this.ensureStagedSetupOnDisk(this.vaultSetup);
    let invalidFileHash: string | null = null;
    if (!stage && hasApyxVaultSetupFile(this.dataDir)) {
      try {
        stage = readApyxVaultSetup(this.dataDir);
      } catch {
        try {
          invalidFileHash = createHash('sha256').update(readFileSync(join(this.dataDir, APYX_VAULT_SETUP_FILE))).digest('hex');
        } catch {
          throw new ContractError(409, 'vault_setup_changed', '无法核对磁盘上的暂存配置，请重新载入');
        }
      }
    }
    if (stage?.deploy) throw new ContractError(409, 'vault_deploy_pending', '当前有在途金库部署交易等待确认，请等待上链或先取消部署向导后再手动录入');
    if ((stage?.setupId ?? null) !== expectedId) throw new ContractError(409, 'vault_setup_changed', '待接替的暂存配置已变更，请重新核对向导');
    return invalidFileHash;
  }

  async setupWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
      const { expectedSetupId = null, ...walletFields } = body as Record<string, unknown>;
      if (expectedSetupId !== null && (typeof expectedSetupId !== 'string' || !expectedSetupId)) {
        throw new ContractError(400, 'invalid_setup_id', 'expectedSetupId 须为当前暂存代次或 null');
      }
      const invalidFileHash = this.checkManualWalletStage(expectedSetupId);
      const parsed = parseApyxWalletSetup(walletFields, this.otherWallets());

      // 先在内存中做主网链上核对（expectedOwner 与 ownerSeparationOk），核验通过后再落盘与切换引擎状态，防竞态与半落盘污染 bootRecovered
      const rpc = this.makeRpc(resolveWalletRpcUrl(parsed.wallet), this.ioStopCtrl.signal);
      let preOnchainWallet: ApyxOnchainWalletState | null = null;
      let preOnchainVault: ApyxOnchainVaultState | null = null;
      let preOnchainError: string | null = null;
      try {
        if (parsed.wallet.mode === 'vault') {
          const res = await this.readBoundVault(rpc, parsed.wallet);
          preOnchainWallet = res.onchain;
          preOnchainVault = res.vault;
        } else {
          preOnchainWallet = await readOnchainWalletState(rpc, parsed.operatorAddress, this.now);
        }
      } catch (error) {
        preOnchainError = sanitizeExecError(error);
      }

      if (parsed.mode === 'vault') {
        if (!preOnchainVault) throw new ContractError(502, 'rpc_unavailable', `无法经 RPC 核验金库：${preOnchainError ?? '链上状态缺失'}`);
        const issue = vaultIdentityError(preOnchainVault, parsed.expectedOwner, true);
        if (issue) throw issue;
      }

      if (this.closed || (this.mode === 'live' && this.status === 'running')) {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      if (this.checkManualWalletStage(expectedSetupId) !== invalidFileHash) {
        throw new ContractError(409, 'vault_setup_changed', '核验期间磁盘暂存已更换，请重新核对向导');
      }

      writeApyxWallet(this.dataDir, parsed.wallet);
      removeApyxVaultSetup(this.dataDir);
      this.clearVaultSetupMemory();
      this.walletEpoch++;
      this.wallet = parsed.wallet;
      this.walletError = null;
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
          `【Apyx Vault 冷热金库已录入】金库 ${parsed.tradingAddress.slice(0, 6)}…${parsed.tradingAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`,
        );
      } else {
        this.onAlert?.('apyx-progress', `【Apyx 热钱包已录入】地址 ${parsed.address.slice(0, 6)}…${parsed.address.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`);
      }
      return this.stateView();
    });
  }

  private requireActiveWalletOnDisk(): ApyxWalletFile {
    const disk = readApyxWallet(this.dataDir);
    if (!disk || !this.wallet || walletOperatorPrivateKey(disk) !== walletOperatorPrivateKey(this.wallet)
      || walletModeOf(disk) !== walletModeOf(this.wallet) || walletVaultAddress(disk) !== walletVaultAddress(this.wallet)
      || walletExpectedOwner(disk) !== walletExpectedOwner(this.wallet) || disk.rpcUrl !== this.wallet.rpcUrl
      || (disk.mode === 'vault' && this.wallet.mode === 'vault' && disk.creationTxHash?.toLowerCase() !== this.wallet.creationTxHash?.toLowerCase())) {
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
      const nextRpc = parseApyxWalletRpc(body);
      const disk = this.requireActiveWalletOnDisk();
      const { rpcUrl: _previousRpc, ...identity } = disk;
      const updated: ApyxWalletFile = { ...identity, ...(nextRpc ? { rpcUrl: nextRpc } : {}) };
      writeApyxWallet(this.dataDir, updated);
      this.walletEpoch++;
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
      if (!tradeAddr || !this.wallet) throw new ContractError(409, 'wallet_missing', '当前未录入热钱包');
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== tradeAddr) {
        throw new ContractError(400, 'confirm_mismatch', this.walletMode() === 'vault' ? '确认地址与当前 Vault 金库地址不一致' : '确认地址与当前热钱包地址不一致');
      }
      if (this.store.listTrackingCowOrders('live').length > 0) {
        throw new ContractError(409, 'open_orders', '仍有未结清的实盘 CoW 挂单，请等其撤销或过期结清后再移除热钱包');
      }
      if (this.store.listActivePositions('live').length > 0) {
        throw new ContractError(409, 'open_positions', '仍有未平仓实盘持仓，请平仓或核实归档后再移除热钱包');
      }
      if (this.store.listPendingApproveTxs().length > 0) {
        throw new ContractError(409, 'approve_pending', '仍有在途主网授权交易等待确认，请等其终态后再移除热钱包');
      }
      if (this.store.listPendingVaultTxs().length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '仍有在途 Vault 链上风控交易等待确认，请等其终态后再移除热钱包');
      }
      if (this.wallet.mode === 'vault') {
        const knownOwner = walletExpectedOwner(this.wallet);
        if (knownOwner) {
          writeApyxVaultKnown(this.dataDir, {
            operator: walletOperatorAddress(this.wallet),
            owner: knownOwner,
            vaultAddress: lower(this.wallet.vaultAddress),
            creationTxHash: this.wallet.creationTxHash,
            updatedAt: this.now(),
          });
        }
      }
      removeApyxWallet(this.dataDir);
      this.walletEpoch++;
      this.wallet = null;
      this.walletError = null;
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;
      this.onAlert?.('apyx-progress', `【Apyx 钱包配置已移除】原交易地址 ${tradeAddr.slice(0, 6)}…${tradeAddr.slice(-4)} 已从磁盘删除`);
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
      const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planApproveTransaction(rpc, opAddr, token, amountRaw);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `估算主网授权交易失败：${sanitizeExecError(error)}`);
      }
      await this.checkWalletNonceBeforeSigning(rpc, opAddr, plan.nonce, undefined, input.confirmWallet);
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
        this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: null });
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

  private async verifyCreationOnRpc(rpc: RpcClient, url: string, request: VaultCreationRequest) {
    // 同一个节点的 client 会随轮询重建。并发读取各自推进，迟到响应不能覆盖另一轮已经保存的进度。
    const key = url + '\n' + lower(request.hash);
    const previous = this.vaultCreationCursors.get(key);
    const cursor: CurrentFinalityCursor = structuredClone(previous ?? {});
    try {
      const proof = await verifyVaultCreation(rpc, request, { cursor });
      delete cursor.work;
      return proof;
    } finally {
      if (this.vaultCreationCursors.get(key) === previous) {
        this.vaultCreationCursors.delete(key);
        if (cursor.work) {
          this.vaultCreationCursors.set(key, cursor);
          if (this.vaultCreationCursors.size > 64) this.vaultCreationCursors.delete(this.vaultCreationCursors.keys().next().value!);
        }
      }
    }
  }

  private async readBoundVault(rpc: RpcClient, wallet: ApyxVaultWalletFile) {
    let proofError: string | null = null;
    if (wallet.creationTxHash && !this.provenWallets.has(wallet)) {
      try {
        const proof = await this.verifyCreationOnRpc(rpc, resolveWalletRpcUrl(wallet), { hash: wallet.creationTxHash, vaultAddress: wallet.vaultAddress });
        this.provenWallets.set(wallet, proof.blockNumber);
      } catch (err) {
        proofError = `金库创建交易未核实：${sanitizeExecError(err)}`;
      }
    }
    // 来源证明可能跨越多个新区块，当前身份必须在核验它之后读取。
    const state = await readOnchainVaultWalletState(rpc, wallet.vaultAddress, walletOperatorAddress(wallet), this.now);
    const height = this.provenWallets.get(wallet);
    const seenHeight = this.vaultReadHistory.get(wallet)?.height ?? 0;
    const currentHead = height !== undefined && vaultHeadIsCurrent(state.onchain.blockNumber, state.onchain.blockTimestamp, this.now(), Math.max(height, seenHeight));
    if (state.vault.codeVerified) {
      state.vault.creationHeight = height ?? null;
      state.vault.creationVerified = currentHead;
      if (height !== undefined && !state.vault.creationVerified) state.vault.error = '节点最新区块滞后、超前或低于已核实的金库区块';
      if (proofError) state.vault.error = proofError;
    }
    if (currentHead) {
      const usable = !state.vault.error && !state.vault.paused && !vaultIdentityError(state.vault, walletExpectedOwner(wallet));
      this.vaultReadHistory.set(wallet, { height: state.onchain.blockNumber, budget: usable ? state.onchain : null });
    }
    return state;
  }

  async ownerCalldata(body: unknown): Promise<VaultOwnerCalldataReply> {
    const raw = body as Record<string, unknown> | null;
    if (raw?.action === 'deploy') return buildVaultOwnerCalldata(body, { operatorAddress: this.operatorAddress() ?? this.stagedOperatorAddress() });
    const wallet = this.wallet;
    if (wallet?.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '请先绑定金库');
    if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== lower(wallet.vaultAddress))) {
      throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定金库不一致');
    }
    const rpc = this.makeRpc(resolveWalletRpcUrl(wallet), this.ioStopCtrl.signal);
    const { vault } = await this.readBoundVault(rpc, wallet);
    if (this.closed || this.wallet !== wallet) throw new ContractError(409, 'wallet_changed', '核验期间钱包已更换');
    if (!vault.codeVerified && !vault.legacy) throw new ContractError(409, 'vault_code_mismatch', vault.error ?? '无法核实金库字节码');
    const reply = buildVaultOwnerCalldata(body, { vaultAddress: wallet.vaultAddress, operatorAddress: walletOperatorAddress(wallet), legacy: vault.legacy });
    const recovery = isVaultRecoveryAction({ action: reply.action, amount: raw?.amount, newOperator: raw?.newOperator });
    if (!vault.owner || vault.owner === EMPTY_OWNER || vault.owner === walletOperatorAddress(wallet) || vault.owner === lower(wallet.vaultAddress)) {
      throw new ContractError(409, 'wallet_confusion', '金库冷钱包所有权尚未核实');
    }
    if (!recovery) {
      const issue = vaultIdentityError(vault, walletExpectedOwner(wallet));
      if (issue) throw issue;
      if (vault.paused && (reply.action === 'depositUsdc' || reply.action === 'approveRelayer')) throw new ContractError(409, 'vault_paused', '暂停期间停止入金和新增授权');
    }
    return reply;
  }

  private async verifyStagedVault(
    rpc: RpcClient, setup: ApyxVaultSetupFile, address: string, hashes: readonly string[],
    creation?: { sender?: string; nonce?: number },
  ) {
    const operator = lower(addressOf(setup.operatorPrivateKey));
    let verifiedCreation: Awaited<ReturnType<typeof verifyVaultCreation>> | undefined;
    let lastError: unknown;
    for (const hash of new Set(hashes)) {
      try {
        const proof = await this.verifyCreationOnRpc(rpc, resolveWalletRpcUrl(setup), {
          hash, vaultAddress: address, ...creation,
          expected: creation && { owner: setup.expectedOwner, operator, guardConfig: deserializeVaultGuardConfig(setup.guardConfig) },
        });
        verifiedCreation = proof;
        break;
      } catch (error) {
        if (lastError === undefined || (lastError instanceof ContractError && lastError.code === 'vault_creation_mismatch')) lastError = error;
      }
    }
    if (!verifiedCreation) {
      if (lastError) throw lastError;
      throw new ContractError(409, 'creation_hash_required', '找到历史金库，但缺少可核验的创建交易哈希');
    }
    const state = await readOnchainVaultWalletState(rpc, address, operator, this.now);
    if (!vaultHeadIsCurrent(state.onchain.blockNumber, state.onchain.blockTimestamp, this.now(), verifiedCreation.blockNumber)) {
      throw new ContractError(502, 'rpc_incomplete', '节点最新区块滞后、超前或早于金库创建区块');
    }
    state.vault.creationVerified = true;
    state.vault.creationHeight = verifiedCreation.blockNumber;
    const issue = vaultIdentityError(state.vault, setup.expectedOwner);
    if (issue) throw issue;
    checkStagedGuards(state.vault, setup.guardConfig);
    if (this.otherWallets().some(other => lower(other) === lower(address))) throw new ContractError(409, 'wallet_conflict', '金库地址已由其他模块使用');
    return { ...state, creationTxHash: verifiedCreation.hash, creationHeight: verifiedCreation.blockNumber };
  }

  private async verifyHistoricalVault(rpc: RpcClient, setup: ApyxVaultSetupFile, candidates: ExistingVaultCandidates) {
    const known = readApyxVaultKnown(this.dataDir);
    let firstError: unknown;
    let unresolved: unknown;
    for (const address of candidates.addresses) {
      try {
        return await this.verifyStagedVault(rpc, setup, address, historicalVaultHashes(known, address));
      } catch (error) {
        firstError ??= error;
        if (!(error instanceof ContractError) || error.status >= 500 || error.code === 'vault_creation_pending') unresolved ??= error;
      }
    }
    if (!candidates.complete) throw new ContractError(502, 'rpc_incomplete', '历史金库候选未全部读完，请等节点恢复后重试');
    throw unresolved ?? firstError;
  }

  private noteReuseConflict(error: unknown): void {
    this.vaultSetupReuseConflict = error instanceof ContractError
      && ['creation_hash_required', 'vault_guard_mismatch', 'pending_owner', 'owner_mismatch', 'operator_mismatch', 'vault_creation_mismatch'].includes(error.code);
    this.vaultSetupDeployError = sanitizeExecError(error);
  }

  /** 保留已最终确认的创建交易，使重启及历史沿用能够重新核验来源。 */
  private adoptDeployedVault(
    setup: ApyxVaultSetupFile,
    vaultAddress: string,
    preState: { onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState; creationTxHash: string; creationHeight: number },
    how: string,
  ): void {
    const opAddr = lower(addressOf(setup.operatorPrivateKey));
    const vaultLower = lower(vaultAddress);
    const nextWallet: ApyxWalletFile = {
      mode: 'vault',
      operatorPrivateKey: setup.operatorPrivateKey,
      vaultAddress: vaultLower,
      expectedOwner: lower(setup.expectedOwner),
      creationTxHash: preState.creationTxHash,
      ...(setup.rpcUrl ? { rpcUrl: setup.rpcUrl } : {}),
    };
    // 严格落盘顺序（L095）：先补录在途部署编号、原子写标准钱包文件与历史线索，再删暂存文件，确保崩溃可无损恢复
    this.syncStagedDeployCommands(setup);
    writeApyxWallet(this.dataDir, nextWallet);
    writeApyxVaultKnown(this.dataDir, {
      operator: opAddr,
      owner: lower(setup.expectedOwner),
      vaultAddress: vaultLower,
      creationTxHash: preState.creationTxHash,
      updatedAt: this.now(),
    });
    removeApyxVaultSetup(this.dataDir);
    this.clearVaultSetupMemory();
    this.walletEpoch++;
    this.wallet = nextWallet;
    this.provenWallets.set(nextWallet, preState.creationHeight);
    this.walletError = null;
    this.onchainWallet = preState.onchain;
    this.onchainVault = preState.vault;
    this.onchainWalletError = null;
    this.lastWalletPollAt = this.now();
    this.lastVaultCancelFailAt = 0;
    this.lastVaultCancelFailEthWei = null;
    this.bootRecovered = false;
    this.bootRecoveryError = null;
    this.bootRecoveryPromise = null;
    this.log(`Vault 金库${how}：${vaultLower}（Owner ${setup.expectedOwner} / Operator ${opAddr}）`);
    this.onAlert?.(
      'apyx-progress',
      `【Apyx Vault 金库${how}】金库 ${vaultLower.slice(0, 6)}…${vaultLower.slice(-4)} / Owner ${setup.expectedOwner.slice(0, 6)}…${setup.expectedOwner.slice(-4)} / Operator ${opAddr.slice(0, 6)}…${opAddr.slice(-4)}，请向金库转入 USDC 并由冷钱包授权 GPv2VaultRelayer 后启动实盘`,
    );
  }

  /** 一键部署向导第 1 步：暂存 Operator 代理热私钥、冷钱包 Owner 地址与护栏参数，并即时读取余额/估算部署费或沿用历史金库。 */
  async stageVaultDeploy(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet || hasApyxWalletFile(this.dataDir)) {
        throw new ContractError(409, 'wallet_exists', '数据目录已存在 apyx-wallet.json（已配置或配置文件异常），请先修复或移除旧钱包后再一键部署');
      }
      if (this.vaultSetup) this.ensureStagedSetupOnDisk(this.vaultSetup);
      if (this.vaultSetup || hasApyxVaultSetupFile(this.dataDir)) {
        throw new ContractError(409, 'vault_setup_exists', '已有待部署的金库暂存配置（apyx-vault-setup.json），如需更换请先取消当前向导或清理残留暂存文件');
      }
      const parsed = parseVaultStageSetup(body, this.otherWallets(), this.now);
      writeApyxVaultSetup(this.dataDir, parsed.setup);
      this.walletEpoch++;
      this.walletError = null;
      this.clearVaultSetupMemory();
      this.vaultSetup = parsed.setup;

      const rpc = this.makeRpc(resolveWalletRpcUrl(parsed.setup), this.ioStopCtrl.signal);
      try {
        const status = await readVaultSetupOnchainStatus(rpc, parsed.setup, this.now);
        if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
          return this.stateView();
        }
        this.vaultSetupStatus = status;
        this.vaultSetupRpcError = null;
        this.lastVaultSetupPollAt = this.now();
        const found = await findExistingVaultContracts(
          rpc,
          this.dataDir,
          parsed.operatorAddress,
          parsed.setup.expectedOwner,
          status.nonce,
        );
        if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
          return this.stateView();
        }
        if (found) {
          const verified = await this.verifyHistoricalVault(rpc, parsed.setup, found);
          if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
            return this.stateView();
          }
          this.adoptDeployedVault(parsed.setup, verified.vault.vaultAddress, verified, '已自动沿用历史合约');
        } else if (found === null) {
          this.vaultSetupScannedNonce = status.nonce;
        }
      } catch (error) {
        if (!this.closed && this.vaultSetup === parsed.setup) {
          this.vaultSetupRpcError = sanitizeExecError(error);
          this.noteReuseConflict(error);
        }
      }
      this.onWakeFeed?.();
      return this.stateView();
    });
  }

  /** 一键部署向导第 2 步：由服务器 Operator 热钱包代发以太坊主网 ApyxCowVault 部署交易（支持历史沿用与 5 分钟同 Nonce 加价重发）。 */
  deployVault(input: { requestId: string; confirmOperator: unknown; deploymentDigest?: unknown; setupId?: unknown; expectedDeploymentHash?: unknown; freshDeployment?: boolean }, subject: string): Promise<ApyxExecStateView> {
    if (!this.closed && this.vaultSetup?.deploy) this.syncStagedDeployCommands(this.vaultSetup);
    const payloadHash = hashPayload('vault-deploy', input);
    return this.runIdempotent('vault-deploy', input.requestId, subject, input, 'apyx-vault-deploy', async markDispatched => {
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法部署金库');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库或热钱包已完成配置，无需重复部署');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '请先完成第 1 步录入冷钱包 Owner 地址与 Operator 热私钥');
      this.requireStagedDeploymentVersion(setup, input.setupId, input.expectedDeploymentHash);
      const { stagedOp, guard, digest } = confirmedVaultDeployment(setup, input.confirmOperator, input.deploymentDigest);
      if (setup.deploy && this.now() - setup.deploy.at < VAULT_DEPLOY_REDEPLOY_AFTER_MS) {
        throw new ContractError(409, 'deploy_pending', '部署交易已发出，正在等待以太坊主网确认（超过 5 分钟未上链后可同 Nonce 加价重发）');
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planVaultDeployment(rpc, setup, setup.deploy);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `规划金库主网部署交易失败：${sanitizeExecError(error)}`);
      }

      // 首次部署前 fail-closed 扫描历史合约：读不全或二次核验失败绝不滑落发新部署，命中则零 Gas 直接沿用
      if (!setup.deploy) {
        let existing: ExistingVaultCandidates | null | undefined;
        try {
          existing = await findExistingVaultContracts(rpc, this.dataDir, stagedOp, setup.expectedOwner, plan.nonce);
        } catch (error) {
          throw new ContractError(502, 'rpc_incomplete', `部署前扫描已有金库失败：${sanitizeExecError(error)}`);
        }
        if (existing === undefined) {
          throw new ContractError(502, 'rpc_incomplete', '核查该热钱包是否已部署过金库时节点读取不完整，为防重复花 Gas 已中止，请稍后重试');
        }
        if (existing) {
          let verified: Awaited<ReturnType<ApyxExecEngine['verifyStagedVault']>> | undefined;
          try {
            verified = await this.verifyHistoricalVault(rpc, setup, existing);
          } catch (error) {
            this.noteReuseConflict(error);
            if (!input.freshDeployment || !this.vaultSetupReuseConflict) throw error;
          }
          if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法部署金库');
          this.requireStagedDeploymentVersion(setup, input.setupId, input.expectedDeploymentHash);
          if (verified) {
            this.adoptDeployedVault(setup, verified.vault.vaultAddress, verified, '已自动沿用历史合约');
            return { referenceId: verified.vault.vaultAddress, value: this.stateView() };
          }
        }
      }

      const intentHash = vaultDeployIntentHash(stagedOp, setup.expectedOwner, setup.guardConfig);
      const replacement = setup.deploy ? { nonce: plan.nonce, previousHash: setup.deploy.hash, intentHash } : undefined;
      if (replacement) await this.verifyPriorDeployIntents(rpc, stagedOp, setup);
      await this.checkWalletNonceBeforeSigning(rpc, stagedOp, plan.nonce, replacement, input.confirmOperator);
      // nonce 核实之后再检查停机和磁盘凭据，首次部署与五分钟加价共用此边界。
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法部署金库');
      this.requireStagedDeploymentVersion(setup, input.setupId, input.expectedDeploymentHash);

      if (vaultDeploymentDigest(plan.tx.data) !== digest) {
        throw new ContractError(409, 'deployment_intent_mismatch', '待签名创建数据与本次确认不一致');
      }
      const signed = signVaultDeployment(plan, setup.operatorPrivateKey, setup.expectedOwner, guard, setup.deploy);
      const prevTx: ApyxPendingVaultDeployTx | undefined = setup.deploy
        ? {
          nonce: setup.deploy.nonce,
          hash: setup.deploy.hash,
          expectedVaultAddress: setup.deploy.expectedVaultAddress,
          gasLimit: setup.deploy.gasLimit,
          maxFeePerGas: setup.deploy.maxFeePerGas,
          maxPriorityFeePerGas: setup.deploy.maxPriorityFeePerGas,
          at: setup.deploy.at,
          ...(setup.deploy.requestId ? { requestId: setup.deploy.requestId } : {}),
          ...(setup.deploy.subject ? { subject: setup.deploy.subject } : {}),
          ...(setup.deploy.payloadHash ? { payloadHash: setup.deploy.payloadHash } : {}),
        }
        : undefined;
      const nextDeploy: ApyxPendingVaultDeploy = {
        nonce: signed.nonce,
        hash: signed.hash,
        expectedVaultAddress: signed.expectedVaultAddress,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        at: this.now(),
        requestId: input.requestId,
        subject,
        payloadHash,
        ...(prevTx ? { previous: prevTx } : {}),
        ...(setup.deploy?.previous ? { earlierHashes: [...new Set([...(setup.deploy.earlierHashes ?? []), setup.deploy.previous.hash])] } : {}),
      };
      const nextSetup: ApyxVaultSetupFile = { ...setup, deploy: nextDeploy };
      // 暂存文件可被用户删除。先持久化不含密钥的 nonce 占用和当前部署，再向节点广播。
      this.store.tx(() => {
        this.store.reserveDeployNonce({ sender: stagedOp, nonce: signed.nonce, txHash: signed.hash, intentHash, at: nextDeploy.at }, setup.deploy?.hash);
        writeApyxVaultSetup(this.dataDir, nextSetup);
      });
      this.vaultSetup = nextSetup;
      this.vaultSetupDeployError = null;
      this.vaultSetupMissingCount = 0;
      this.invalidateVaultSetupPollState();

      let rejectedReason: string | null = null;
      try {
        const res = await broadcastSignedTransaction(rpc, signed);
        if (res.outcome === 'rejected') {
          rejectedReason = sanitizeExecError(res.reason, 160);
        } else {
          markDispatched();
        }
      } catch (error) {
        // L204：网络超时或断连时绝不落盘 rejected，保留已落盘的部署交易交由后台按预期地址追踪
        markDispatched();
        this.vaultSetupDeployError = `广播结果待核对：${sanitizeExecError(error)}`;
      }

      if (rejectedReason !== null) {
        // 节点明拒：移出广播 try/catch 单独回滚写盘；先核对 L207 磁盘文件仍在（防复活已删私钥），若磁盘回滚失败按 500 暴露
        this.store.tx(() => {
          if (!this.closed && this.ensureStagedSetupOnDisk(nextSetup)) {
            writeApyxVaultSetup(this.dataDir, setup);
            this.vaultSetup = setup;
            this.invalidateVaultSetupPollState();
          }
          this.store.rejectDeployNonce(stagedOp, signed.nonce, signed.hash);
        });
        throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝金库部署交易：${rejectedReason}`);
      }

      this.onAlert?.(
        'apyx-progress',
        `【Apyx Vault 部署交易已发出】预计金库 ${signed.expectedVaultAddress.slice(0, 6)}…${signed.expectedVaultAddress.slice(-4)}，交易 ${signed.hash.slice(0, 12)}…（Nonce #${signed.nonce}）`,
      );
      this.onWakeFeed?.();
      return { referenceId: signed.hash, value: this.stateView() };
    });
  }

  /** 浏览器没有得到交易哈希时，以最终区块核实该次 CREATE 是否已确定落空。 */
  async stagedVaultAbsent(input: Record<string, unknown>): Promise<{ absent: boolean }> {
    const setup = this.vaultSetup;
    if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
    const epoch = this.walletEpoch;
    const requireCurrentSetup = () => {
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet || hasApyxWalletFile(this.dataDir)) throw new ContractError(409, 'wallet_exists', '金库或热钱包已完成配置');
      let disk: ApyxVaultSetupFile | null;
      try { disk = readApyxVaultSetup(this.dataDir); } catch { disk = null; }
      if (this.vaultSetup !== setup || this.walletEpoch !== epoch || !isDeepStrictEqual(disk, setup)) {
        throw new ContractError(409, 'vault_setup_missing', '部署暂存已移除或更换，请重新核对向导');
      }
      if (setup.deploy) throw new ContractError(409, 'deploy_pending', '服务器已发出部署交易，请等待该交易确认');
    };
    requireCurrentSetup();
    confirmedVaultDeployment(setup, input.confirmOperator, input.deploymentDigest);
    if (!isAddress(input.sender) || lower(input.sender) === EMPTY_OWNER) {
      throw new ContractError(400, 'invalid_sender', '浏览器部署者须为有效的非零以太坊地址');
    }
    if (typeof input.nonce !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(input.nonce)) {
      throw new ContractError(400, 'invalid_nonce', '部署 nonce 须为不带前导零的 uint64 十六进制数量');
    }
    const sender = lower(input.sender);
    const nonce = BigInt(input.nonce);
    const target = computeCreateAddress(sender, nonce);
    if (!isAddress(input.vaultAddress) || lower(input.vaultAddress) !== target) {
      throw new ContractError(400, 'invalid_vault_address', '金库地址与浏览器部署者及 nonce 推导的 CREATE 地址不符');
    }
    const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
    let absent: boolean;
    try {
      if (quantity(await rpc.request('eth_chainId', [])) !== ETH_MAINNET_CHAIN_ID) {
        throw new ContractError(409, 'wrong_chain', '核对浏览器部署结果须使用以太坊主网节点');
      }
      absent = await finalizedVaultAbsent(rpc, sender, nonce, target);
    } catch (error) {
      if (error instanceof ContractError) throw error;
      throw new ContractError(502, 'rpc_incomplete', `无法核实浏览器部署的最终区块状态：${sanitizeExecError(error)}`);
    }
    requireCurrentSetup();
    return { absent };
  }

  /** 第 2 步备选通道：用户使用浏览器钱包直接部署 ApyxCowVault 后，提交新合约地址由服务端链上强核验并转正（无需重填私钥）。 */
  async adoptStagedVault(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库或热钱包已完成配置');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      this.requireStagedSetupId(setup, raw.setupId);
      if (setup.deploy) throw new ContractError(409, 'deploy_pending', '服务器已发出部署交易，请等待该交易确认或先取消向导');
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      if (typeof raw.confirmOperator !== 'string' || lower(raw.confirmOperator.trim()) !== stagedOp) {
        throw new ContractError(409, 'wallet_mismatch', '确认的 Operator 地址与当前暂存配置不一致');
      }
      const vaultAddrRaw = typeof raw.vaultAddress === 'string' ? raw.vaultAddress.trim() : '';
      if (!isAddress(vaultAddrRaw) || /^0x0{40}$/i.test(vaultAddrRaw)) {
        throw new ContractError(400, 'invalid_vault_address', '请输入有效的已部署 Vault 合约地址');
      }
      const vaultAddr = lower(vaultAddrRaw);
      if (vaultAddr === stagedOp || vaultAddr === setup.expectedOwner) {
        throw new ContractError(400, 'wallet_confusion', 'Vault 合约地址不能与冷钱包 Owner 或 Operator 相同');
      }
      if (this.otherWallets().some(o => lower(o) === vaultAddr)) {
        throw new ContractError(409, 'wallet_conflict', 'Vault 合约地址不能与本平台其他模块（ASTER / MEV / Aster 接针）地址相同');
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
      if (typeof raw.creationTxHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw.creationTxHash)) {
        throw new ContractError(400, 'creation_hash_required', '接入金库必须提供创建交易哈希');
      }
      if (raw.creationSender !== undefined && !isAddress(raw.creationSender)) {
        throw new ContractError(400, 'invalid_creation_sender', '部署钱包地址无效');
      }
      const verified = await this.verifyStagedVault(rpc, setup, vaultAddr, [raw.creationTxHash], raw.historical === true
        ? undefined : { sender: typeof raw.creationSender === 'string' ? raw.creationSender : undefined });
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止');
      this.requireStagedDeploymentVersion(setup, raw.setupId, null);

      this.adoptDeployedVault(setup, vaultAddr, verified, '已核实创建交易并接入');
      return this.stateView();
    });
  }

  async updateVaultSetupRpc(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库已配置完成，请改用更换钱包节点接口');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      const { setupId, ...rpcFields } = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      this.requireStagedSetupId(setup, setupId);
      const nextRpc = parseApyxWalletRpc(rpcFields);
      const updated: ApyxVaultSetupFile = {
        setupId: setup.setupId,
        operatorPrivateKey: setup.operatorPrivateKey,
        expectedOwner: setup.expectedOwner,
        guardConfig: setup.guardConfig,
        ...(setup.deploy ? { deploy: setup.deploy } : {}),
        ...(nextRpc ? { rpcUrl: nextRpc } : {}),
        createdAt: setup.createdAt,
      };
      writeApyxVaultSetup(this.dataDir, updated);
      this.walletEpoch++;
      this.vaultSetup = updated;
      this.vaultSetupStatus = null;
      this.vaultSetupRpcError = null;
      this.vaultSetupMissingCount = 0;
      this.vaultSetupScannedNonce = null;
      try {
        const rpc = this.makeRpc(resolveWalletRpcUrl(updated), this.ioStopCtrl.signal);
        this.vaultSetupStatus = await readVaultSetupOnchainStatus(rpc, updated, this.now);
        this.lastVaultSetupPollAt = updated.deploy ? 0 : this.now();
      } catch (error) {
        this.vaultSetupRpcError = sanitizeExecError(error);
        this.lastVaultSetupPollAt = updated.deploy ? 0 : this.now();
      }
      return this.stateView();
    });
  }

  async resetVaultSetup(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库已完成配置，请使用移除金库配置');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== stagedOp) {
        throw new ContractError(400, 'confirm_mismatch', '确认地址与当前待部署 Operator 地址不一致');
      }
      this.requireStagedDeploymentVersion(setup, raw.setupId, raw.expectedDeploymentHash);
      this.syncStagedDeployCommands(setup);
      if (setup.deploy) {
        writeApyxVaultKnown(this.dataDir, {
          operator: stagedOp,
          owner: setup.expectedOwner,
          vaultAddress: setup.deploy.expectedVaultAddress,
          updatedAt: this.now(),
        }, pendingVaultHashes(setup.deploy));
      }
      removeApyxVaultSetup(this.dataDir);
      this.walletEpoch++;
      this.clearVaultSetupMemory();
      return this.stateView();
    });
  }

  vaultEmergencyPause(input: { requestId: string; confirmWallet?: unknown }, subject: string): Promise<ApyxExecStateView> {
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
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '已有在途 Vault 交易。需立即急停时，请在钱包页生成 pause() 调用并由冷 Owner 的独立账户提交，在途原哈希继续核对');
      }
      const res = await this.executeVaultOperatorTx({ kind: 'emergency_pause' }, {
        reason: '人工触发 Vault emergencyPause() 链上急停',
        signal: this.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
      });
      if (!res.tx) {
        throw new ContractError(502, 'vault_tx_failed', res.error ?? '未能发出 Vault emergencyPause() 链上急停交易');
      }
      const tx = res.tx;
      this.controlEpoch++;
      this.status = 'halted';
      this.haltReason = '人工触发 Vault 链上 emergencyPause()';
      this.store.setMeta('halt_reason', this.haltReason);
      const nowMs = this.now();
      for (const order of this.store.listTrackingCowOrders('live')) {
        if (order.walletMode === 'vault' && lower(order.owner) === vaultAddr && ['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) {
          this.store.updateCowOrder({
            ...order,
            status: 'canceling',
            cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
            updatedAt: nowMs,
            error: 'Vault 已触发 emergencyPause()，等待链上确认与订单结清',
          });
        }
      }
      this.onAlert?.('apyx-fault', `【Apyx Vault 链上紧急熔断已发出】已调用 emergencyPause()，交易 ${tx.txHash.slice(0, 12)}…`);
      return { referenceId: tx.txHash, value: this.stateView() };
    });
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
      const nowMs = this.now();
      const targetSet = action.kind === 'invalidate_orders' ? new Set(action.orderUids.map(u => u.toLowerCase())) : null;
      for (const order of this.store.listTrackingCowOrders('live')) {
        if (order.walletMode !== 'vault' || lower(order.owner) !== vaultAddr) continue;
        if (!['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) continue;
        if (targetSet === null || targetSet.has(order.orderUid.toLowerCase())) {
          this.store.updateCowOrder({
            ...order,
            status: 'canceling',
            cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
            updatedAt: nowMs,
            error: tx.error ?? '已发送链上作废交易',
          });
        }
      }
      this.onAlert?.('apyx-progress', `【Apyx Vault 链上作废交易已发出】动作 ${tx.kind}，交易 ${tx.txHash.slice(0, 12)}…`);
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

  private executeVaultOperatorTx(
    action: VaultOperatorTxAction,
    options: {
      reason: string;
      signal: AbortSignal;
      markDispatched?: () => void;
      throwOnError?: boolean;
    },
  ): Promise<{ tx: ApyxVaultTxRecord | null; error?: string }> {
    return this.enqueueVaultTxWork(async () => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        const err = new ContractError(409, 'vault_mode_required', '当前非 Vault 模式，无法执行链上金库风控交易');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message };
      }
      const vaultAddr = this.vaultAddress()!;
      const opAddr = this.operatorAddress()!;
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        const err = new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易等待确认');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message };
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), options.signal);
      let plan;
      try {
        plan = await planVaultOperatorTx(rpc, vaultAddr, opAddr, action);
      } catch (error) {
        if (options.throwOnError) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(502, 'rpc_failed', `估算 Vault 链上交易失败：${sanitizeExecError(error)}`);
        }
        await this.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
        return { tx: null, error: this.handleVaultTxFailure(error, action.kind) };
      }

      await this.checkWalletNonceBeforeSigning(rpc, opAddr, plan.nonce);
      if (this.vaultAddress() !== vaultAddr || this.operatorAddress() !== opAddr || options.signal.aborted) {
        throw new ContractError(409, 'wallet_changed', '原 Vault、Operator 或运行状态已变化');
      }
      const signed = signVaultOperatorTx(plan, walletOperatorPrivateKey(this.requireActiveWalletOnDisk()));
      const t = this.now();
      const rec: ApyxVaultTxRecord = {
        txHash: signed.hash,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        kind: signed.kind,
        orderUids: signed.orderUids,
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
      // L095 / L212：链上广播前先落盘 prepared
      this.store.tx(() => {
        this.store.insertVaultTx(rec, true);
      });
      this.store.beginWalletBroadcast('vault', rec.txHash);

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
          return { tx: rejectedRec, error: this.handleVaultTxFailure(new ContractError(502, 'tx_rejected', cleanReason), signed.kind) };
        }
        options.markDispatched?.();
        const sentRec: ApyxVaultTxRecord = { ...rec, status: 'sent', updatedAt: this.now(), error: options.reason };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        options.markDispatched?.();
        const sentRec: ApyxVaultTxRecord = {
          ...rec,
          status: 'sent',
          updatedAt: this.now(),
          error: `广播结果待核对：${sanitizeExecError(error)}`,
        };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec };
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
    if (this.tickInflight) return this.tickInflight;
    const work = this.runTick(signal).finally(() => {
      if (this.tickInflight === work) this.tickInflight = null;
    });
    this.tickInflight = work;
    return work;
  }

  private async runTick(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed || this.draining) return;
    this.lastTickAt = this.now();
    this.scheduleLegacyReceipts(signal);

    // 1. 首次冷启动恢复
    if (!this.bootRecovered) {
      await this.recoverOnBoot(signal);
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
      const pollIntervalMs = this.walletPollIntervalMs();
      if (this.lastWalletPollAt === 0 || this.now() - this.lastWalletPollAt >= pollIntervalMs) {
        await this.refreshWalletOnchainState(signal, false);
      }
    } else if (this.vaultSetup) {
      await this.pollVaultSetup(signal, false);
    }

    // 3. 记录 STRC 样本与检查 CR 跳变
    const snap = this.getMonitorSnapshot();
    const strcLive = await this.sampleStrcPrice(snap, signal);
    const cfg = this.configState.config;

    // 4. 始终跟踪所有未终态 CoW 订单（即使处于 paused / stopped / halted 也防漏晚成交！）
    const trackingRes = await this.reconcileTrackingCowOrders(snap, signal);

    // L049 / L054：待本轮全部实盘成交的对冲/平空推进完成后统一强刷 1 次钱包状态，并跨拍保留尚未被区块高度覆盖的实盘买单成交证明
    const epochNow = this.walletEpoch;
    const hadUnverifiedBeforeRefresh = this.currentUnverifiedBuyFills(epochNow).length > 0;
    const needsPostFillRefresh = trackingRes.hadAnyLiveFill || hadUnverifiedBeforeRefresh;
    let postFillRefreshFailed = false;
    if (needsPostFillRefresh && this.wallet && !signal.aborted && !this.closed && !this.draining) {
      const refreshed = await this.refreshWalletOnchainState(signal, true);
      postFillRefreshFailed = refreshed === null || this.onchainWalletError !== null;
      if (postFillRefreshFailed) {
        const previous = this.wallet?.mode === 'vault' ? this.vaultReadHistory.get(this.wallet)?.budget : null;
        this.pruneVerifiedLiveBuyFills(epochNow, this.onchainWallet ?? previous ?? null, false);
      }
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
        ? this.vaultReadHistory.get(this.wallet)?.budget : null;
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

    // 5. 仅在 running / paused 状态自动推进待退出或超时持仓（stopped / halted 绝不自动发实盘卖单）
    if ((this.status === 'running' || this.status === 'paused') && !this.draining) {
      await this.evaluateExitPositions(snap, strcLive.binanceBook, signal);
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

    // 9. 保守实时锚计算与梯度挂单同步
    const anchor = computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      strcOracleUsd: snap.protocol.strcOracleUsd,
      strcLiveUsd: strcLive.price,
      minCappedCr: cfg.minCappedCr,
    });
    if (!anchor.ok || anchor.anchorCr === null) {
      this.blockReason = anchor.reason ?? '定价锚不可用';
      await this.cancelAllActiveBuyOrders(this.blockReason, signal);
      return;
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    this.blockReason = null;
    await this.syncBuyLadder(anchor.anchorCr, strcLive.price, signal, tickEpoch, tickSessionId, hedgeVersion, cfg, postFill);
  }

  /** 冷启动核对（单飞互斥）：恢复未结 approve、Binance STRC 委托、中断中的 hedging/unwinding 持仓与远端孤儿 CoW 单。 */
  recoverOnBoot(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed) return Promise.resolve();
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
      await this.reconcilePendingApproves(signal);
      if (epoch !== this.walletEpoch) return;
      await this.reconcilePendingVaultTxs(signal);
      if (epoch !== this.walletEpoch) return;
      const hedgeRec = await this.hedger.recoverUnsettledHedges(signal);
      if (epoch !== this.walletEpoch) return;
      if (hedgeRec.attentionIds.length > 0) {
        await this.triggerHalt(`重启恢复发现 ${hedgeRec.attentionIds.length} 笔未结实盘 STRC 对冲异常，已转人工`);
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
          for (const remote of remoteOrders) {
            const local = this.store.getCowOrder(remote.uid);
            if (!local && remote.owner !== tradeAddr && remote.onchainUser === tradeAddr) continue;
            if (remote.owner !== tradeAddr) throw new Error('CoW 历史订单 owner 与所查交易主体不一致');
            if (local) {
              knownReports.push([local, remote]);
            } else {
              const pair = (remote.sellToken === USDC_LOWER && remote.buyToken === APX_LOWER)
                || (remote.sellToken === APX_LOWER && remote.buyToken === USDC_LOWER);
              if (pair && remote.appDataHash === COW_DEFAULT_APP_DATA_HASH) orphanReports.set(remote.uid, remote);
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
                if (!remote || remote.uid !== uid || remote.appDataHash !== COW_DEFAULT_APP_DATA_HASH) throw new Error('缺少原 UID 的本模块签名订单');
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
              if (res.tx.status === 'sent') {
                const ackMs = this.now();
                for (const uid of batch) {
                  const cur = this.store.getCowOrder(uid.toLowerCase());
                  if (cur && cur.status === 'canceling') {
                    this.store.updateCowOrder({ ...cur, cancelRequestedAt: ackMs, updatedAt: ackMs });
                  }
                }
              }
              this.log(`冷启动已发出 Vault 链上作废交易（${action.kind}），覆盖 ${batch.length} 笔远端孤儿挂单`);
            } else {
              for (let i = 0; i < orphanUids.length; i += COW_MAX_BATCH_CANCEL) {
                const batch = orphanUids.slice(i, i + COW_MAX_BATCH_CANCEL);
                const signed = signCowCancellations(batch, walletOperatorPrivateKey(walletSnap));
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
          const unsubmitted = this.store.listTrackingCowOrders('live').filter(o => o.walletMode === mode
            && lower(o.owner) === tradeAddr && o.status === 'canceling' && o.cancelRequestedAt === null
            && (mode === 'eoa' || !this.hasPendingVaultCancelFor(o)));
          if (historyError) throw new Error(historyError);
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
    const rpc = this.makeRpc(resolveWalletRpcUrl(wallet), signal);
    const fill = await this.readCowFillAt(rpc, remote.uid);
    if (epoch !== this.walletEpoch || signal.aborted) return false;
    const closedWindow = fill.coversExpiry && nowMs >= (remote.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
    const reportedFill = hasReportedCowFill(remote);
    const zeroAtExpiry = !reportedFill && closedWindow && fill.amount === 0n;
    let vaultEpoch: string | null = null;
    let approvalError: string | null = null;
    if (!zeroAtExpiry) {
      let approval;
      try { approval = apyxCowApproval(remote); }
      catch (error) { approvalError = sanitizeExecError(error); }
      if (approval) {
        const proof = await verifyCowOrphanApproval(rpc, fill.hash, approval, tradeAddr, opAddr);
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
        const digest = computeCowOrderDigest(hashCowOrderStruct({
          sellToken: order.sellToken, buyToken: order.buyToken, receiver: order.owner, sellAmount: BigInt(order.sellAmountRaw),
          buyAmount: BigInt(order.buyAmountRaw), validTo: order.validTo, appDataHash: COW_DEFAULT_APP_DATA_HASH,
        }));
        if (packCowOrderUid(digest, order.owner, order.validTo) !== order.orderUid) throw new Error('旧库签名条款无法还原 UID');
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

  private async checkPositionForExecution(pos: ApyxPositionRecord, manual = false): Promise<boolean> {
    const issue = this.hedger.positionExecutionIssue(pos);
    if (!issue) return true;
    if (issue.code !== 'position_fill_pending') {
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: issue.reason, updatedAt: this.now() });
      await this.triggerHalt(issue.reason);
    }
    if (manual) throw new ContractError(409, issue.code, issue.reason);
    return false;
  }

  private async recoverInterruptedPositions(signal: AbortSignal): Promise<void> {
    const activeLive = this.store.listActivePositions('live');
    for (const snapshot of activeLive) {
      if (signal.aborted) break;
      const pos = this.store.positionForExecution(snapshot.id);
      if (!pos || pos.status === 'attention' || pos.status === 'closed') continue;
      if (!await this.checkPositionForExecution(pos)) continue;
      if (pos.status === 'hedging') {
        const res = await this.hedger.hedgePosition(pos.id, this.configState.config, signal);
        const latest = this.store.getPosition(pos.id);
        if (res.ok && latest && latest.status === 'hedging') {
          this.store.updatePosition({ ...latest, status: 'hedged', updatedAt: this.now() });
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 重启续对冲完成】持仓 ${pos.id.slice(0, 8)} 已补齐 STRCUSDT 对冲（累计空单 ${latest.hedgedStrcQty}）`,
          );
        }
      } else if ((pos.status === 'unwinding' || pos.status === 'hedged') && BigInt(pos.apxSoldRaw) > 0n) {
        await this.unwindAfterSellFill(pos, signal);
      }
    }
  }

  private scheduleLegacyReceipts(signal: AbortSignal): void {
    if (!this.wallet || this.legacyReceiptWork) return;
    const wallet = this.wallet, epoch = this.walletEpoch;
    const rows = this.store.legacyReceipts(walletOperatorAddress(wallet), walletVaultAddress(wallet), this.now());
    if (!rows.length) return;
    const rpc = this.makeRpc(resolveWalletRpcUrl(wallet), signal);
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
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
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

  private async reconcilePendingVaultTxs(signal: AbortSignal): Promise<Set<number>> {
    const filledBuyTiers = new Set<number>();
    if (!this.wallet || !this.vaultAddress()) return filledBuyTiers;
    const epoch = this.walletEpoch, sender = walletOperatorAddress(this.wallet);
    const pending = this.store.listPendingVaultTxs(this.vaultAddress()!).filter(tx => tx.operatorAddress.toLowerCase() === sender);
    if (pending.length === 0) return filledBuyTiers;
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    for (const tx of pending) {
      if (signal.aborted || epoch !== this.walletEpoch) break;
      if (this.store.closeNeverBroadcast('vault', tx.txHash, this.now())) continue;
      try {
        if (!this.receiptSearches.has(tx.txHash)) this.receiptSearches.set(tx.txHash, this.store.loadPendingReceiptSearch('vault', tx.txHash));
        const res = await checkApproveReceipt(rpc, tx.operatorAddress, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt,
          searches: this.receiptSearches,
          now: this.now,
        });
        if (signal.aborted || this.closed || epoch !== this.walletEpoch) return filledBuyTiers;
        if (res.state === 'pending') {
          this.store.savePendingReceiptSearch('vault', tx.txHash, this.receiptSearches.get(tx.txHash));
          if (res.detail && res.detail !== tx.error) this.store.notePendingTx('vault', tx.txHash, res.detail, this.now());
          continue;
        }
        const nowMs = this.now();
        const changed = this.store.updateVaultTx({
          ...tx,
          status: res.state,
          blockNumber: res.blockNumber,
          blockHash: res.blockHash,
          updatedAt: nowMs,
          error: res.state === 'reverted' ? 'Vault 链上风控交易执行回滚' : res.detail ?? null,
        }, true);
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
                const remote = await this.cow.getOrder(uid, signal).catch(() => null);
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
              await this.reconcileCowWithoutDetails(local, signal, 'Vault 作废回执等待订单结算明细', fill);
            }
            if (hadLiveFill && this.wallet && !signal.aborted && !this.draining) {
              await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
            }
          } else {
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
          // reverted / replaced：解除已送达锁以便下拍重试或人工介入
          const resetUids = new Set(uids);
          for (const order of this.store.listTrackingCowOrders('live')) {
            if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
              if (tx.kind !== 'invalidate_orders' || resetUids.has(order.orderUid.toLowerCase())) {
                this.store.updateCowOrder({
                  ...order,
                  cancelRequestedAt: null,
                  updatedAt: nowMs,
                  error: `Vault 链上撤单交易（${tx.kind}）${res.state === 'reverted' ? '回滚' : '被替换'}，待重发`,
                });
              }
            }
          }
          this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）${res.state === 'reverted' ? '链上回滚' : '同 nonce 被替换'}`);
        }
      } catch (error) {
        this.log(`核对 Vault 链上交易回执失败：${sanitizeExecError(error)}`);
      }
    }
    return filledBuyTiers;
  }

  private async refreshWalletOnchainState(signal: AbortSignal, force: boolean): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState | null } | null> {
    const epoch = this.walletEpoch;
    const walletSnap = this.wallet;
    if (!walletSnap) return null;
    const opAddr = walletOperatorAddress(walletSnap);
    const startedAt = this.now();
    if (!force && this.lastWalletPollAt > 0 && startedAt - this.lastWalletPollAt < this.walletPollIntervalMs(startedAt)) {
      return null;
    }
    // L049 / L089：记录请求起点作节流基准，并以已落地高水位丢弃迟到的旧响应（不误弃先发先回的最新响应）
    const seq = ++this.walletPollSeq;
    this.lastWalletPollAt = startedAt;
    const rpc = this.makeRpc(resolveWalletRpcUrl(walletSnap), signal);
    try {
      const state = walletSnap.mode === 'vault'
        ? await this.readBoundVault(rpc, walletSnap)
        : { onchain: await readOnchainWalletState(rpc, opAddr, this.now), vault: null };
      if (epoch !== this.walletEpoch || seq <= this.walletPollAppliedSeq || this.closed || this.ioStopCtrl.signal.aborted || signal.aborted) {
        return null;
      }
      if (walletSnap.mode === 'vault' && state.onchain.blockNumber < (this.vaultReadHistory.get(walletSnap)?.height ?? 0)) {
        throw new ContractError(502, 'rpc_stale', '本次金库状态低于已核实的区块高度');
      }
      this.walletPollAppliedSeq = seq;
      this.onchainWallet = state.onchain;
      this.onchainVault = state.vault;
      if (this.lastVaultCancelFailEthWei !== null && BigInt(state.onchain.ethWei) > BigInt(this.lastVaultCancelFailEthWei)) {
        this.lastVaultCancelFailEthWei = null;
        this.lastVaultCancelFailAt = 0;
      }
      this.onchainWalletError = null;
      if (walletSnap.mode !== 'vault' || state.vault?.creationVerified) this.pruneVerifiedLiveBuyFills(epoch, state.onchain, true);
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

  /** Vault 挂单被 CoW 拒收且链上 inspectOrder 判无效时，受冷却保护即时强刷金库状态对齐 epoch/paused/护栏。 */
  private async maybeRefreshAfterVaultReject(signal: AbortSignal): Promise<void> {
    if (this.closed || this.draining || signal.aborted) return;
    const t = this.now();
    if (this.lastVaultRejectRefreshAt > 0 && t - this.lastVaultRejectRefreshAt < VAULT_REJECT_REFRESH_COOLDOWN_MS) return;
    this.lastVaultRejectRefreshAt = t;
    await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
  }

  /** 后台轮询待部署金库：单飞隔离 + 单调代次防乱序覆写（L089）+ 节流前磁盘删密核验（L207）；手动 force 刷新绝不累计缺码计数（L093）。 */
  private async pollVaultSetup(signal: AbortSignal, force = false): Promise<void> {
    const epoch = this.walletEpoch;
    const setup = this.vaultSetup;
    if (!setup || this.wallet || signal.aborted || this.closed) return;
    // L207：必须在 RPC 节流门控与单飞复用之前校验磁盘暂存文件仍在，保证人工删密吊销在下一次 tick 立即清空内存
    if (!this.ensureStagedSetupOnDisk(setup)) return;
    if (this.vaultSetupPollInflight && this.vaultSetupPollInflight.epoch === epoch) {
      await untilAborted(this.vaultSetupPollInflight.promise, signal);
      return;
    }
    const startedAt = this.now();
    const minIntervalMs = setup.deploy
      ? VAULT_DEPLOYING_POLL_MS
      : (this.isViewerActive(startedAt) ? WALLET_POLL_VIEWER_MS : WALLET_POLL_IDLE_MS);
    if (!force && this.lastVaultSetupPollAt > 0 && startedAt - this.lastVaultSetupPollAt < minIntervalMs) {
      return;
    }
    const seq = ++this.vaultSetupPollSeq;
    this.lastVaultSetupPollAt = startedAt;
    const allowMissingCount = !force;

    const work = (async () => {
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
      const isCurrent = (): boolean => (
        epoch === this.walletEpoch
        && seq === this.vaultSetupPollSeq
        && this.vaultSetup === setup
        && !this.wallet
        && !this.closed
        && !this.ioStopCtrl.signal.aborted
      );

      if (setup.deploy) {
        // 部署交易已广播待上链：跳过含 eth_estimateGas 的 readVaultSetupOnchainStatus，单次 Multicall3+getCode 同步核验上链与余额/Nonce
        const targetAddr = setup.deploy.expectedVaultAddress;
        let checked: { onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState } | null = null;
        try {
          checked = await readOnchainVaultWalletState(rpc, targetAddr, stagedOp, this.now);
        } catch (error) {
          if (this.ioStopCtrl.signal.aborted) return;
          if (isCurrent()) {
            this.vaultSetupRpcError = sanitizeExecError(error);
            this.vaultSetupMissingCount = 0;
          }
          return;
        }
        if (!isCurrent()) return;

        const prevStatus = this.vaultSetupStatus;
        this.vaultSetupStatus = {
          chainId: checked.onchain.chainId,
          blockNumber: checked.onchain.blockNumber,
          ethWei: checked.onchain.ethWei,
          nonce: checked.onchain.nonce,
          estDeployGas: prevStatus?.estDeployGas ?? setup.deploy.gasLimit,
          estDeployFeeWei: prevStatus?.estDeployFeeWei ?? (BigInt(setup.deploy.gasLimit) * BigInt(setup.deploy.maxFeePerGas)).toString(),
          gasEstimated: prevStatus?.gasEstimated ?? true,
          checkedAt: checked.onchain.checkedAt,
        };
        const codeReadOk = checked.vault.codeVerified || !checked.vault.error?.startsWith('读取金库合约代码失败');
        this.vaultSetupRpcError = codeReadOk ? null : (checked.vault.error ?? '读取金库合约代码失败');

        if (checked.vault.codeVerified) {
          this.vaultSetupMissingCount = 0;
          if (checked.vault.owner === null || checked.vault.operator === null || checked.vault.pendingOwner === null) return;
          const pending = setup.deploy;
          try {
            const hashes = [...pendingVaultHashes(pending), ...historicalVaultHashes(readApyxVaultKnown(this.dataDir), targetAddr)];
            const verified = await this.verifyStagedVault(rpc, setup, targetAddr, hashes, { sender: stagedOp, nonce: pending.nonce });
            await this.enqueueLifecycle(async () => {
              if (!isCurrent() || !this.ensureStagedSetupOnDisk(setup)) return;
              this.adoptDeployedVault(setup, targetAddr, verified, '已核验主网创建交易并部署');
            });
          } catch (error) {
            if (isCurrent()) this.vaultSetupDeployError = sanitizeExecError(error);
          }
          return;
        }

        if (checked.vault.legacy || checked.vault.codeHashMismatch) {
          this.vaultSetupDeployError = '预计地址存在旧版或未知合约，无法作为本次新金库接入，请核实创建交易并处理暂存部署';
          this.vaultSetupMissingCount = 0;
          return;
        }

        if (!codeReadOk || checked.onchain.nonce <= setup.deploy.nonce) {
          this.vaultSetupMissingCount = 0;
          return;
        }
        if (!allowMissingCount) return;
        const failedNonce = setup.deploy.nonce;
        const absent = await finalizedVaultAbsent(rpc, stagedOp, failedNonce, targetAddr).catch(() => false);
        if (!isCurrent()) return;
        this.vaultSetupMissingCount = absent ? this.vaultSetupMissingCount + 1 : 0;
        if (this.vaultSetupMissingCount < VAULT_DEPLOY_MISSING_LIMIT) return;
        await this.enqueueLifecycle(async () => {
          if (!isCurrent() || !this.ensureStagedSetupOnDisk(setup)) return;
          this.syncStagedDeployCommands(setup);
          const { deploy: _dropped, ...rest } = setup;
          writeApyxVaultSetup(this.dataDir, rest);
          this.vaultSetup = rest;
          this.vaultSetupMissingCount = 0;
          this.vaultSetupScannedNonce = null;
          this.invalidateVaultSetupPollState();
          this.vaultSetupDeployError = `部署交易未成功：Nonce #${failedNonce} 已被消耗，但预计地址上未检测到标准 ApyxCowVault 代码（可能已回滚或热钱包另发了交易），核对余额后可重新部署`;
          this.log(`Vault 部署未成功（Nonce #${failedNonce} 已消耗但目标地址无预期字节码）`);
        });
        return;
      }

      let status: ApyxVaultSetupOnchainStatus;
      try {
        status = await readVaultSetupOnchainStatus(rpc, setup, this.now);
      } catch (error) {
        if (this.ioStopCtrl.signal.aborted) return;
        if (isCurrent()) {
          this.vaultSetupRpcError = sanitizeExecError(error);
          this.vaultSetupMissingCount = 0;
        }
        return;
      }
      if (!isCurrent()) return;
      this.vaultSetupStatus = status;
      this.vaultSetupRpcError = null;

      if (this.vaultSetupScannedNonce !== status.nonce) {
        let found: ExistingVaultCandidates | null | undefined;
        try {
          found = await findExistingVaultContracts(rpc, this.dataDir, stagedOp, setup.expectedOwner, status.nonce);
        } catch {
          found = undefined;
        }
        if (!isCurrent()) return;
        if (found) {
          try {
            const verified = await this.verifyHistoricalVault(rpc, setup, found);
            await this.enqueueLifecycle(async () => {
              if (!isCurrent() || !this.ensureStagedSetupOnDisk(setup)) return;
              this.adoptDeployedVault(setup, verified.vault.vaultAddress, verified, '已自动沿用历史合约');
            });
          } catch (error) {
            if (isCurrent()) this.noteReuseConflict(error);
          }
        } else if (found === null) {
          this.vaultSetupScannedNonce = status.nonce;
        }
      }
    })().finally(() => {
      if (this.vaultSetupPollInflight?.promise === work) {
        this.vaultSetupPollInflight = null;
      }
    });
    this.vaultSetupPollInflight = { epoch, promise: work };
    await untilAborted(work, signal);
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
  ): { price: number | null; source: string; fresh: boolean; ageMs: number | null } {
    let price: number | null = null;
    let source = 'none';
    let updatedAt: number | null = null;

    if (binanceBook) {
      const mid = (Number(binanceBook.bid) + Number(binanceBook.ask)) / 2;
      const bookAge = Math.max(0, nowMs - binanceBook.receivedAt);
      if (Number.isFinite(mid) && mid > 0 && bookAge <= maxAgeMs) {
        price = mid;
        source = 'binance_connector';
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
      updatedAt = snap.sources.strc.at;
    }

    const ageMs = updatedAt !== null ? Math.max(0, nowMs - updatedAt) : null;
    const fresh = price !== null && ageMs !== null && ageMs <= maxAgeMs;
    return { price: fresh ? price : null, source, fresh, ageMs };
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
      this.strcSamples.push({ at: t, price: resolved.price });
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
    let high1m = latest.price;
    let high5m = latest.price;
    for (const s of this.strcSamples) {
      const dt = latest.at - s.at;
      if (dt <= 60_000 && s.price > high1m) high1m = s.price;
      if (dt <= 300_000 && s.price > high5m) high5m = s.price;
    }
    const drop1mPct = high1m > 0 ? Math.round(((high1m - latest.price) / high1m) * 10000) / 100 : null;
    const drop5mPct = high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
    return { drop1mPct, drop5mPct };
  }

  private async checkRiskAndMaybeHalt(
    snap: ApyxSnapshotView,
    strcLive: { price: number | null; fresh: boolean; ageMs: number | null },
    cfg: ApyxExecConfig,
    _signal: AbortSignal,
    budgetOnlyWallet?: ApyxOnchainWalletState,
  ): Promise<boolean> {
    const t = this.now();

    // 1) 检查链上 Capped CR 绝对下限与单轮骤降（触发 halted）
    const cr = snap.protocol.cappedCr;
    const crRound = snap.protocol.cappedCrRoundId;
    if (cr !== null) {
      if (cr < cfg.minCappedCr) {
        await this.triggerHalt(`链上 Capped CR（${cr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}`);
        return true;
      }
      if (crRound && crRound !== this.lastSeenCrRoundId) {
        if (this.lastSeenCrValue !== null && this.lastSeenCrValue > 0) {
          const dropPct = ((this.lastSeenCrValue - cr) / this.lastSeenCrValue) * 100;
          if (dropPct >= cfg.crDropStepPct) {
            this.lastSeenCrRoundId = crRound;
            this.lastSeenCrValue = cr;
            this.store.setMeta('last_cr_round_id', crRound);
            this.store.setMeta('last_cr_value', String(cr));
            await this.triggerHalt(`链上 Capped CR 单轮骤降 ${dropPct.toFixed(2)}%（触发 >= ${cfg.crDropStepPct}% 熔断）`);
            return true;
          }
        }
        this.lastSeenCrRoundId = crRound;
        this.lastSeenCrValue = cr;
        this.store.setMeta('last_cr_round_id', crRound);
        this.store.setMeta('last_cr_value', String(cr));
      }
    }

    // 2) 检查当日已实现亏损硬熔断
    const lossReason = this.dailyLossReason(t, cfg);
    if (lossReason) {
      await this.triggerHalt(lossReason);
      return true;
    }

    // 3) 检查待人工核对异常仓位
    const attention = this.store.listActivePositions(this.mode).filter(p => p.status === 'attention');
    if (attention.length > 0) {
      await this.triggerHalt(`存在 ${attention.length} 笔待人工核对的异常持仓`);
      return true;
    }

    // 4) 检查 STRC 1m / 5m 急跌（触发买单全撤 + 冷却）
    const { drop1mPct, drop5mPct } = this.computeStrcDrops();
    if (drop1mPct !== null && drop1mPct >= cfg.strcDrop1mPct) {
      this.cooldownUntil = t + cfg.strcCooldownSec * 1000;
      this.cooldownReason = `STRC 1分钟急跌 ${drop1mPct.toFixed(2)}%（>= ${cfg.strcDrop1mPct}%），已撤买单并冷却 ${cfg.strcCooldownSec}s`;
      this.blockReason = this.cooldownReason;
      this.onAlert?.('apyx-fault', `【Apyx 急跌熔断撤单】${this.cooldownReason}`);
      return true;
    }
    if (drop5mPct !== null && drop5mPct >= cfg.strcDrop5mPct) {
      this.cooldownUntil = t + cfg.strcCooldownSec * 1000;
      this.cooldownReason = `STRC 5分钟急跌 ${drop5mPct.toFixed(2)}%（>= ${cfg.strcDrop5mPct}%），已撤买单并冷却 ${cfg.strcCooldownSec}s`;
      this.blockReason = this.cooldownReason;
      this.onAlert?.('apyx-fault', `【Apyx 急跌熔断撤单】${this.cooldownReason}`);
      return true;
    }
    if (this.cooldownUntil !== null && t < this.cooldownUntil) {
      this.blockReason = this.cooldownReason ?? '急跌冷却中';
      return true;
    }
    this.cooldownUntil = null;
    this.cooldownReason = null;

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
          this.blockReason = this.onchainWalletError ?? '尚未读到 ApyxCowVault 链上状态，暂停挂新买单';
          return true;
        }
        if (v.error) {
          this.blockReason = `读取 ApyxCowVault 状态失败：${v.error}`;
          return true;
        }
        const identityError = vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null);
        if (identityError) {
          await this.triggerHalt(identityError.message);
          return true;
        }
        if (v.paused) {
          await this.triggerHalt('ApyxCowVault 当前处于链上暂停状态（paused=true）');
          return true;
        }
        if (v.oracleValid !== true) {
          this.blockReason = 'Chainlink CR 预言机在 Vault 视角下无效、越界或超期，暂停挂新买单';
          return true;
        }
        if (v.oracleUpdatedAtSec !== null && v.maxOracleStaleSec !== null) {
          const blockSec = Math.floor(riskWallet.blockTimestamp / 1000);
          const checkedSec = Math.floor(riskWallet.checkedAt / 1000);
          const estBlockSec = blockSec + Math.max(0, Math.floor(t / 1000) - checkedSec);
          if (estBlockSec - v.oracleUpdatedAtSec > v.maxOracleStaleSec) {
            this.blockReason = 'Chainlink CR 预言机在 Vault 视角下已超过 maxOracleStaleSec，暂停挂新买单';
            return true;
          }
        }
        if (v.maxOrderDuration !== null && v.maxOrderDuration < 60) {
          this.blockReason = `ApyxCowVault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）低于 60s 最低要求`;
          return true;
        }
        if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
          this.blockReason = `配置 orderTtlSec（${cfg.orderTtlSec}s）超出 Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`;
          return true;
        }
      }
    } else if (this.mode === 'live' && this.walletMode() === 'vault') {
      this.blockReason = this.onchainWalletError ?? '尚未读到 ApyxCowVault 链上状态，暂停挂新买单';
      return true;
    }
    return false;
  }

  private dailyLossReason(at: number, cfg: ApyxExecConfig): string | null {
    const pnl = this.store.sumTodayRealizedPnl(utcDayStart(at), this.mode);
    return pnl <= -cfg.maxDailyLossUsd ? `当日已实现亏损 $${Math.abs(pnl).toFixed(2)} 达到上限 $${cfg.maxDailyLossUsd}` : null;
  }

  private async refreshL205Status(signal: AbortSignal, force: boolean): Promise<void> {
    if (!this.binance || !this.binanceBinding) {
      this.l205BlockedReason = '未配置 Binance 执行账户';
      return;
    }
    const t = this.now();
    const hedgeVersion = this.hedger.executionVersion();
    if (!force && this.hedger.activeInFlightCount() === 0 && this.lastL205HedgeVersion === hedgeVersion && t - this.lastL205CheckAt < L205_REFRESH_MS) return;
    this.lastL205CheckAt = t;
    this.lastL205HedgeVersion = hedgeVersion;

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
      // 2) Aster 接针等兄弟模块忙碌校验
      if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被其他模块使用`;
        return;
      }
      // 3) 先核对原绑定，再以该 UID 的 STRCUSDT 快照检查普通/条件挂单和实际净仓。
      const activeLive = this.store.listActivePositions('live');
      const issue = this.binanceExposureIssue(activeLive);
      if (issue) {
        this.l205BlockedReason = issue;
        return;
      }
      const account = await this.hedger.readBoundAccount(signal);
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

  /** 持续跟踪所有未终态 CoW 订单，核对实盘订单簿回报和最终链状态。 */
  private async reconcileTrackingCowOrders(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{ hadAnyLiveFill: boolean; filledBuyTiers: Set<number>; erroredBuyTiers: Set<number> }> {
    const tracking = this.store.listTrackingCowOrders();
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

      const isThrottledFinalizingTail = isFinalizingRolloverTail(order, nowSec)
        && nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
      if (isThrottledFinalizingTail) {
        const lastPoll = this.lastFinalizingPollAt.get(order.orderUid);
        if (lastPoll !== undefined && nowMs >= lastPoll && nowMs - lastPoll < FINALIZING_TAIL_POLL_INTERVAL_MS) {
          continue;
        }
        this.lastFinalizingPollAt.set(order.orderUid, nowMs);
      }

      // 实盘 CoW 订单查单
      try {
        const remote = await this.cow.getOrder(order.orderUid, signal);
        if (signal.aborted || epoch !== this.walletEpoch) {
          return { hadAnyLiveFill, filledBuyTiers, erroredBuyTiers };
        }
        this.consecutiveCowErrors = 0;
        if (remote) {
          const fillInfo = await this.applyRemoteCowOrderState(order, remote, signal);
          if (fillInfo.isLiveFill) {
            hadAnyLiveFill = true;
            if (fillInfo.buyUsdcRaw > 0n) {
              if (order.tierIndex !== null) filledBuyTiers.add(order.tierIndex);
              this.recordUnverifiedLiveBuyFill(epoch, order.tierIndex, fillInfo);
            }
          }
        } else {
          // 404 查无：仅在已过 validTo + 60s 宽限且链上 GPv2Settlement.filledAmount === 0 或 INVALIDATED 才判过期
          if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
            if (order.status === 'open' && order.cancelRequestedAt === null) {
              this.store.markCowNaturalExpired(order.orderUid);
            }
            await this.reconcileCowWithoutDetails(order, signal);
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
          await this.triggerHalt(`CoW OrderBook API 连续异常 ${this.consecutiveCowErrors} 次：${reason}`);
        }
        // 已过期超 60s 时，即使 CoW API 挂掉也走主网 RPC 链上核查
        if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
          if (order.status === 'open' && order.cancelRequestedAt === null) {
            this.store.markCowNaturalExpired(order.orderUid);
          }
          await this.reconcileCowWithoutDetails(order, signal, reason);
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
    const curveSell = snap.curves.apxUsdc.spotSellPrice;
    const curveBuy = snap.curves.apxUsdc.spotBuyPrice;
    if ((order.side === 'buy_apx' && curveSell !== null && curveSell <= order.limitPriceUsd)
        || (order.side === 'sell_apx' && curveBuy !== null && curveBuy >= order.limitPriceUsd)) {
      const res = await this.accountCowFill(order, order.sellAmountRaw, order.buyAmountRaw, signal);
      return res.buyUsdcRaw;
    }
    return 0n;
  }

  /** 返回成交摘要：isLiveFill 驱动外层统一强刷钱包，buyUsdcRaw 驱动买单成交后 L054 余额证明与超额回撤。 */
  private async accountCowFill(order: ApyxCowOrderRecord, sold: string, bought: string, signal: AbortSignal, finalized?: CowBlockProof & { number?: number }): Promise<CowFillResult> {
    const params = { orderUid: order.orderUid, executedSellRaw: sold, executedBuyRaw: bought, updatedAt: this.now(), finalized };
    let claim;
    try {
      claim = order.side === 'buy_apx'
        ? this.store.claimBuyFillAndOpenPosition({ ...params, positionId: randomUUID(), hedgeRatio: this.configState.config.hedgeRatio })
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
      const fill = await this.readCowFillAt(this.makeRpc(resolveWalletRpcUrl(this.wallet), signal), order.orderUid);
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
        const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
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
    if (local.status === 'attention' || (!tracking && !hasReportedCowFill(remote))) return NO_COW_FILL;
    const sold = BigInt(remote.executedSellAmount);
    const bought = BigInt(remote.executedBuyAmount);
    // 已完成的相同收付无需再查询历史链状态；旧版导入的孤儿单可能把实际成交量存为了委托量。
    if (local.status === 'filled' && sold === BigInt(local.executedSellRaw) && bought === BigInt(local.executedBuyRaw)
        && BigInt(local.accountedApxRaw) === (local.side === 'buy_apx' ? bought : sold)) return NO_COW_FILL;
    try {
      verifyApyxCowOrder(remote, local.owner, local.walletMode === 'vault' ? 'eip1271' : 'eip712', local);
      verifyApyxCowExecution(remote);
    } catch (error) {
      const reason = sanitizeExecError(error);
      if (chainFill || afterGrace || !tracking) {
        await this.reconcileCowWithoutDetails(local, signal, reason, chainFill);
      } else {
        this.notePendingCowOrder(local, reason);
      }
      return NO_COW_FILL;
    }

    if (remote.status === 'fulfilled') {
      const fill = chainFill ?? await this.tryReadCowFill(local, signal);
      if (!fill) return NO_COW_FILL;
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
      return await this.accountCowFill(current, remote.executedSellAmount, remote.executedBuyAmount, signal, fill);
    }
    if (chainFill) {
      await this.reconcileCowWithoutDetails(local, signal, `订单簿报告 ${remote.status} 未成交`, chainFill);
      return NO_COW_FILL;
    }

    if (remote.status === 'expired' || nowSec >= local.validTo) {
      // 仅对正常 open 且未发起过撤单的买单落盘 natural_expired 接力标记，严防 prepared/unknown/canceling 被漂白
      if (local.side === 'buy_apx' && local.status === 'open' && local.cancelRequestedAt === null) {
        this.store.markCowNaturalExpired(local.orderUid);
      }
      if (afterGrace) {
        await this.reconcileCowWithoutDetails(local, signal);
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
      await this.reconcileCowWithoutDetails(canceling, signal, '订单簿报告 cancelled');
      return NO_COW_FILL;
    }

    if (remote.status === 'open') {
      const orphan = local.side === 'buy_apx' ? local.tierIndex === null : local.positionId === null;
      if (local.status === 'canceling' || local.cancelRequestedAt !== null || orphan) {
        if (local.walletMode === 'vault') {
          // Vault 模式下若链上作废/递增代次/emergencyPause 已发出（cancelRequestedAt !== null）或在途，绝不因 CoW API 索引延迟重复打链上交易
          if (local.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(local)) {
            await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 Vault 链上撤单', signal);
          }
        } else {
          // EOA 模式下先前撤单失败或未生效，远端仍处于 open 时立即持续重发链下撤单
          await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 CoW 撤单', signal);
        }
      } else if (local.status !== 'open' || local.error !== null) {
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

  private async reconcileCowWithoutDetails(
    order: ApyxCowOrderRecord, signal: AbortSignal, reason = '订单簿未提供可核实的成交明细', chainFill?: CowOrderEvidence,
  ): Promise<void> {
    const fill = chainFill ?? await this.tryReadCowFill(order, signal);
    if (!fill || fill.walletEpoch !== this.walletEpoch || signal.aborted) return;
    const current = this.store.getCowOrder(order.orderUid);
    if (!current || (current.status !== order.status && !isTrackingCowStatus(current.status))) return;
    const afterGrace = Math.floor(this.now() / 1000) >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
    const detail = `${reason}，主网 finalized 的 filledAmount=${fill.amount}`;
    const invalidated = fill.amount === COW_INVALIDATED_FILLED_AMOUNT;
    if (!invalidated && !(fill.coversExpiry && afterGrace)) {
      this.notePendingCowOrder(current, `${detail}，等待完整成交明细或最终链覆盖有效期及结算宽限`);
    } else if ((invalidated && current.walletMode !== 'vault') || (!invalidated && fill.amount > 0n) || current.status === 'filled') {
      // Vault 的 invalidateCowOrders 只会把零写成 max；EOA 自行调用 GPv2 则可能覆盖先前成交。
      await this.markCowAttention(current, `${detail}，实际收付待核`);
    } else {
      this.store.confirmCowArchive(current, invalidated ? 'canceled' : 'expired', fill, this.now());
    }
  }

  private async hedgeOpenedPosition(
    order: ApyxCowOrderRecord,
    pos: ApyxPositionRecord,
    deltaApxRaw: bigint,
    deltaUsdcRaw: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    const cfg = this.configState.config;
    const apxNum = scaleBigInt(deltaApxRaw, APYX_DECIMALS.apxUsd, 6);
    const usdcNum = scaleBigInt(deltaUsdcRaw, APYX_DECIMALS.usdc, 6);
    const avgPrice = pos.entryAvgPriceUsd;

    const hedgeRes = await this.hedger.hedgePosition(pos.id, cfg, signal);
    const updated = this.store.getPosition(pos.id);
    if (hedgeRes.ok && updated?.status === 'hedging') {
      this.store.updatePosition({ ...updated, status: 'hedged', updatedAt: this.now() });
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 接针成交并完成对冲】${order.mode === 'live' ? '实盘' : '观察'}买入 ${apxNum.toFixed(2)} apxUSD（均价 $${avgPrice.toFixed(4)}，花 $${usdcNum.toFixed(2)} USDC），同步做空 STRCUSDT ${hedgeRes.filledQty}（均价 $${hedgeRes.avgPrice ?? '-'}）`,
      );
    }
  }

  private async unwindAfterSellFill(
    pos: ApyxPositionRecord,
    signal: AbortSignal,
  ): Promise<void> {
    if (cmp(pos.hedgedStrcQty, pos.unwoundStrcQty) > 0) {
      const unwind = await this.hedger.unwindShort(pos.id, this.configState.config, signal);
      if (!unwind.ok) return;
    }
    this.tryFinalizePosition(pos.id, false);
  }

  private tryFinalizePosition(positionId: string, forceClose: boolean): void {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed' || pos.status === 'attention') return;
    if (this.store.listUnsettledHedges().some(h => h.positionId === positionId)) return;
    const soldApx = BigInt(pos.apxSoldRaw);
    const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
    const minStep = this.hedger.lastRules()?.minQty ?? '0.01';
    const shortCleared = isZero(netShort) || cmp(netShort, minStep) < 0;
    const apxCleared = forceClose || isPositionApxCleared(pos);
    if (!shortCleared || !apxCleared) return;
    if (this.store.positionFillState(pos) !== 'verified') return;
    if (!forceClose && pos.mode === 'live' && !this.store.hasConfirmedSellTotal(pos)) {
      const reason = '累计已卖 apxUSD 与原钱包的已认领卖单不一致，须人工核对';
      this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
      this.scheduleHalt(reason);
      return;
    }

    const entryUsdc = scaleBigInt(BigInt(pos.entryUsdcRaw), APYX_DECIMALS.usdc, 6);
    const exitUsdc = scaleBigInt(BigInt(pos.exitUsdcRaw), APYX_DECIMALS.usdc, 6);
    const spotPnl = forceClose && soldApx === 0n ? 0 : exitUsdc - entryUsdc;
    let hedgePnl = 0;
    if (pos.hedgeAvgPrice && pos.unwindAvgPrice && !isZero(pos.unwoundStrcQty)) {
      hedgePnl = (Number(pos.hedgeAvgPrice) - Number(pos.unwindAvgPrice)) * Number(pos.unwoundStrcQty);
    }
    const realizedPnl = Math.round((spotPnl + hedgePnl - pos.hedgeFeeUsd) * 100) / 100;
    const at = this.now();
    this.store.updatePosition({
      ...pos,
      status: 'closed',
      realizedPnlUsd: realizedPnl,
      closedAt: at,
      updatedAt: at,
    });
    this.onAlert?.(
      'apyx-progress',
      `【Apyx 回归平仓完成】持仓 ${pos.id.slice(0, 8)}（${pos.mode === 'live' ? '实盘' : '观察'}）已结清，实现净盈亏 ${realizedPnl >= 0 ? '+' : ''}$${realizedPnl.toFixed(2)}`,
    );
  }

  /** 评估已对冲持仓是否达到回归目标或最大持仓时长，自动挂出 CoW 卖单退出（仅 running/paused 且主网行情新鲜）。 */
  private async evaluateExitPositions(
    snap: ApyxSnapshotView,
    strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null,
    signal: AbortSignal,
  ): Promise<void> {
    const active = this.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
    if (active.length === 0) return;
    const cfg = this.configState.config;
    const nowMs = this.now();
    const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    const rpcFresh = snap.sources.rpc.ok && rpcAgeMs <= cfg.maxRpcStaleSec * 1000;
    const curveSell = snap.curves.apxUsdc.spotSellPrice;

    for (const pos of active) {
      if (signal.aborted || this.draining) break;
      if (isPositionApxCleared(pos)) {
        // apxUSD 已卖清（含 >=99.5% 残尘口径）但上次平空中断留有净空单时，按 positionId 串行互斥续平 STRC 空单
        await this.enqueuePositionWork(pos.id, async () => {
          const latest = this.store.getPosition(pos.id);
          if (!latest || latest.status === 'closed' || latest.status === 'hedging' || !isPositionApxCleared(latest)) return;
          const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            await this.hedger.unwindShort(latest.id, cfg, signal);
          }
          this.tryFinalizePosition(latest.id, false);
        });
        continue;
      }
      if (!rpcFresh || curveSell === null || curveSell <= 0) continue;

      const existingSell = this.store.listTrackingCowOrders(pos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
      if (existingSell) continue;

      const strcLive = this.resolveFreshStrcPrice(pos.mode, snap, strcBinanceBook, nowMs, maxStrcAgeMs);
      const anchor = computeConservativeAnchor({
        cappedCr: snap.protocol.cappedCr,
        cappedCrOffHours: snap.protocol.cappedCrOffHours,
        strcOracleUsd: snap.protocol.strcOracleUsd,
        strcLiveUsd: strcLive.price,
        minCappedCr: cfg.minCappedCr,
      });

      const timedOut = nowMs - pos.openedAt >= cfg.maxHoldHours * 3_600_000;
      const anchorReady = anchor.ok && anchor.anchorCr !== null;
      // 实盘非紧急退场（无论美股盘中或休市）均须具备新鲜 Binance STRC 盘口，避免对冲端不可用时盲卖或盘中滞后退回高 cappedCr
      const liveStrcReady = pos.mode !== 'live' || strcLive.fresh;
      const targetReached = anchorReady && liveStrcReady && (curveSell / anchor.anchorCr!) >= cfg.exitTargetRatio;

      // 非紧急退场（含 unwinding 续挂）严格要求保守锚与实盘 Binance 盘口均就绪，否则 fail-closed 等待恢复；超时强平不受此限（L084）
      if (timedOut || (anchorReady && liveStrcReady && (pos.status === 'unwinding' || targetReached))) {
        try {
          await this.submitExitSellOrderForPosition(pos.id, timedOut, signal);
        } catch (error) {
          this.log(`持仓 ${pos.id.slice(0, 8)} 自动挂退出卖单失败：${sanitizeExecError(error)}`);
        }
      }
    }
  }

  private submitExitSellOrderForPosition(
    positionId: string,
    urgent: boolean,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<void> {
    return this.enqueuePositionWork(positionId, async () => {
      const initialPos = this.store.positionForExecution(positionId);
      if (!initialPos || initialPos.status === 'closed') {
        if (markDispatched && initialPos?.status === 'closed') {
          throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        }
        return;
      }
      if (initialPos.status === 'hedging') {
        if (markDispatched) throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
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
        const anchor = computeConservativeAnchor({
          cappedCr: snap.protocol.cappedCr,
          cappedCrOffHours: snap.protocol.cappedCrOffHours,
          strcOracleUsd: snap.protocol.strcOracleUsd,
          strcLiveUsd: strcLive.price,
          minCappedCr: latestCfg.minCappedCr,
        });
        const pricing = computeExitSellPricing({
          curveSellPrice: snap.curves.apxUsdc.spotSellPrice,
          urgent,
          exitTargetRatio: latestCfg.exitTargetRatio,
          exitDiscountBps: latestCfg.exitDiscountBps,
          anchor,
          fallbackAnchorCr: pos.anchorCrAtEntry,
        });
        if (!pricing.ok) {
          throw new ContractError(502, pricing.code, pricing.reason);
        }
        if (!urgent && pos.status === 'hedged' && (snap.curves.apxUsdc.spotSellPrice! / anchor.anchorCr!) < latestCfg.exitTargetRatio) {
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
            tierIndex: null,
            positionId: pos.id,
            owner: this.tradingAddress() ?? '0x0000000000000000000000000000000000000000',
            sellToken: APX_LOWER,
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

      if (curMode === 'vault') {
        const v = walletState.vault;
        if (!v || v.error) throw new ContractError(409, 'vault_not_ready', v?.error ?? 'Vault 链上状态未就绪');
        const issue = vaultSigningError(v, walletExpectedOwner(this.wallet), walletState.onchain, this.now());
        if (issue) throw issue;
        if (!v.allowSellOrders) {
          throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apxUSD（allowSellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
        }
        if (v.oracleValid !== true || v.orderEpoch === null || v.oracleCrRaw === null || v.ownerMinSellPriceRaw === null || v.minSellCrRatioBps === null) {
          throw new ContractError(409, 'vault_oracle_invalid', 'ApyxCowVault CR 预言机当前无效、越界或超期，无法签发退出卖单');
        }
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
      const anchor = computeConservativeAnchor({
        cappedCr: snap.protocol.cappedCr,
        cappedCrOffHours: snap.protocol.cappedCrOffHours,
        strcOracleUsd: snap.protocol.strcOracleUsd,
        strcLiveUsd: strcLive.price,
        minCappedCr: latestCfg.minCappedCr,
      });
      const pricing = computeExitSellPricing({
        curveSellPrice: snap.curves.apxUsdc.spotSellPrice,
        urgent,
        exitTargetRatio: latestCfg.exitTargetRatio,
        exitDiscountBps: latestCfg.exitDiscountBps,
        anchor,
        fallbackAnchorCr: pos.anchorCrAtEntry,
      });
      if (!pricing.ok) {
        throw new ContractError(502, pricing.code, pricing.reason);
      }
      if (!urgent && pos.status === 'hedged' && (snap.curves.apxUsdc.spotSellPrice! / anchor.anchorCr!) < latestCfg.exitTargetRatio) {
        return;
      }

      const apxBal = BigInt(walletState.onchain.apxBalanceRaw);
      const apxAllow = BigInt(walletState.onchain.apxAllowanceRaw);
      const remainingAfterRecheck = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
      const actualSell = apxBal < remainingAfterRecheck ? apxBal : remainingAfterRecheck;
      if (actualSell <= 0n) {
        throw new ContractError(
          409,
          'no_apx_balance',
          curMode === 'vault'
            ? 'Vault 金库 apxUSD 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」'
            : '热钱包 apxUSD 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」',
        );
      }
      if (actualSell < 1_000_000_000_000_000n) {
        throw new ContractError(409, 'apx_dust_too_small', '待卖出 apxUSD 余额不足 0.001（微尘量），请改用「仅平清 STRC 空单」');
      }
      if (apxAllow < actualSell) {
        throw new ContractError(
          409,
          'apx_allowance_low',
          curMode === 'vault'
            ? 'Vault 金库 apxUSD 对 CoW VaultRelayer 授权不足，请由冷钱包 Owner 在链上授权 apxUSD'
            : '热钱包 apxUSD 对 CoW VaultRelayer 授权不足，请先在「热钱包与授权」页签授权 apxUSD',
        );
      }
      let recomputed = computeSellOrderAmounts(actualSell, pricing.sellLimitPrice);
      if (recomputed.sellAmountRaw <= 0n || recomputed.buyAmountRaw <= 0n) {
        throw new ContractError(409, 'apx_dust_too_small', '待卖出 apxUSD 金额过小无法构成有效 CoW 卖单，请改用「仅平清 STRC 空单」');
      }
      if (curMode === 'vault') {
        const v = walletState.vault!;
        const effectiveMinSell1e8 = computeVaultEffectiveMinSell1e8(
          BigInt(v.oracleCrRaw!),
          v.minSellCrRatioBps!,
          BigInt(v.ownerMinSellPriceRaw!),
        );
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
              `退出卖价 $${recomputed.effectiveLimitPrice.toFixed(6)} 低于 Vault 最低卖价保护线 $${(Number(effectiveMinSell1e8) / 1e8).toFixed(4)}，请等待价差修复或改用「仅平清 STRC 空单」`,
            );
          }
        }
      }

      const nowSec = Math.floor(nowMs / 1000);
      const liveValidTo = this.computeValidToSec(
        nowSec,
        latestCfg,
        walletState.vault,
        walletState.onchain,
      );
      const opKey = walletOperatorPrivateKey(this.requireActiveWalletOnDisk());
      const signed = curMode === 'vault'
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(walletState.vault!.orderEpoch!),
          nowSec,
        })
        : signCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, opKey, nowSec);

      const prevStatus = pos.status;
      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'sell_apx',
        tierIndex: null,
        positionId: pos.id,
        binanceAccountKey: pos.binanceAccountKey,
        owner: tradeAddr,
        sellToken: APX_LOWER,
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
        this.store.updatePosition({ ...pos!, status: 'unwinding', updatedAt: nowMs });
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
          if (curMode === 'vault' && vaultAddr) {
            const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
            const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, signed.orderDigest, signed.signature);
            if (diag && !diag.valid) {
              msg = `${msg} [Vault=${diag.reasonLabel}]`;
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

  /** 按三档梯度与总上限同步 CoW 买单（含临期重叠接力 0 空档、锚偏/风控最终链核验、L054 跨拍余额证明与超额自动回撤）。 */
  private async syncBuyLadder(
    anchorCr: number,
    strcLivePrice: number | null,
    signal: AbortSignal,
    tickEpoch: number,
    tickSessionId: string | null,
    hedgeVersion: number,
    cfg: ApyxExecConfig,
    postFill: PostFillWalletGuard = EMPTY_POST_FILL_GUARD,
  ): Promise<void> {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const trackingBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');

    // 1) 判断哪些现有买单因锚价偏移或改档需要撤销（常规临期改走下方重叠接力实现 0 空档；锚价偏移/改档仍严守原撤单最终链核验）
    const signingWallet = this.wallet;
    const curMode = this.walletMode();
    const tradeAddr = this.tradingAddress();
    const opAddr = this.operatorAddress();
    const vaultAddr = this.vaultAddress();
    const isVaultLive = this.mode === 'live' && curMode === 'vault';
    const scope: BuyLadderScope = { mode: this.mode, walletMode: curMode, tradingAddress: tradeAddr };
    const toCancel: ApyxCowOrderRecord[] = [];
    for (const order of trackingBuys) {
      if (order.status !== 'open') continue;
      if (!isOrderInBuyScope(order, scope)) continue;
      const tier = order.tierIndex !== null ? cfg.tiers[order.tierIndex] : undefined;
      const tierChanged = !tier || !tier.enabled
        || tier.discountPct !== order.discountPct
        || Math.abs(orderNotionalUsdc(order) - tier.amountUsdc) > 0.01;
      if (isVaultLive) {
        const downwardDriftBps = order.anchorCrAtCreate > 0 && anchorCr < order.anchorCrAtCreate
          ? ((order.anchorCrAtCreate - anchorCr) / order.anchorCrAtCreate) * 10_000
          : (order.anchorCrAtCreate <= 0 ? Infinity : 0);
        if (downwardDriftBps >= cfg.repriceThresholdBps || tierChanged) {
          toCancel.push(order);
        }
      } else {
        const driftBps = order.anchorCrAtCreate > 0
          ? Math.abs((anchorCr - order.anchorCrAtCreate) / order.anchorCrAtCreate) * 10_000
          : Infinity;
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

    const remainingNonCanceling = () => trackingBuys.filter(
      o => !toCancelUids.has(o.orderUid)
        && o.status !== 'canceling'
        && !isFinalizingRolloverTail(o, nowSec),
    );
    const allowedOpenUsdc = Math.min(
      Math.max(0, cfg.maxTotalUsdc - heldUsdc),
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
    const fitsTotalBudget = (effectiveUsdc: number) => {
      const heldRaw = this.store.listActivePositions(this.mode).reduce((sum, p) => sum + BigInt(p.entryUsdcRaw), 0n);
      return heldRaw + BigInt(Math.round(effectiveUsdc * 1e6)) <= maxTotalRaw;
    };
    const rolloverCancelTargets: ApyxCowOrderRecord[] = [];
    for (let idx = 0; idx < cfg.tiers.length; idx++) {
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const tier = cfg.tiers[idx]!;
      if (!tier.enabled) continue;
      if (this.mode === 'live' && postFill.erroredBuyTiers.has(idx)) continue;

      const before = this.now();
      const planned = planBuyTier(this.store.listTrackingCowOrders(this.mode), cfg, scope, idx, Math.floor(before / 1000));
      if (!planned || !fitsTotalBudget(planned.effectiveUsdc)) continue;
      // 每笔实盘金库订单使用签名前的同一次角色、护栏和代次快照。
      const tierState = isVaultLive ? await this.refreshWalletOnchainState(signal, true) : null;
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId) || this.wallet !== signingWallet) break;
      if (isVaultLive && (!tierState || this.onchainWallet !== tierState.onchain)) break;
      const stepNowMs = this.now();
      const stepNowSec = Math.floor(stepNowMs / 1000);
      if (this.mode === 'live' && (this.blockReason !== null || hasUndeliveredBuyCancel(stepNowSec)
        || this.currentUnverifiedBuyFills().length > 0)) break;
      const plan = isVaultLive ? planBuyTier(this.store.listTrackingCowOrders(this.mode), cfg, scope, idx, stepNowSec) : planned;
      if (!plan || plan.openRelayTail?.orderUid !== planned.openRelayTail?.orderUid
        || (isVaultLive && !fitsTotalBudget(plan.effectiveUsdc))) continue;
      const { openRelayTail } = plan;
      const tierVault = tierState?.vault ?? null;
      const tierWallet = isVaultLive ? tierState?.onchain ?? null : this.onchainWallet;
      let hedgePrice = strcLivePrice;
      let effectiveMaxBuy1e8: bigint | null = null;
      if (isVaultLive) {
        const v = tierVault;
        if (!v || v.error || !signingWallet || !tierWallet || vaultSigningError(v, walletExpectedOwner(signingWallet), tierWallet, stepNowMs) || !v.oracleValid || v.orderEpoch === null || v.oracleCrRaw === null || v.minBuyDiscountBps === null || v.ownerMaxBuyPriceRaw === null) {
          break;
        }
        const gasBlocker = this.buyGasBlockers(tierWallet, 'vault', cfg.minEthGas)[0];
        if (gasBlocker) {
          this.blockReason = gasBlocker;
          break;
        }
        if (v.maxOrderDuration === null || v.maxOrderDuration < COW_MIN_TTL_SEC || cfg.orderTtlSec > v.maxOrderDuration) break;
        effectiveMaxBuy1e8 = computeVaultEffectiveMaxBuy1e8(
          BigInt(v.oracleCrRaw),
          v.minBuyDiscountBps,
          BigInt(v.ownerMaxBuyPriceRaw),
        );
        if (effectiveMaxBuy1e8 <= 0n) break;
        const market = this.getMonitorSnapshot();
        if (!market.sources.rpc.ok || market.sources.rpc.at === null
          || stepNowMs - market.sources.rpc.at > cfg.maxRpcStaleSec * 1000) break;
        hedgePrice = this.resolveFreshStrcPrice('live', market, this.hedger.lastBook(), stepNowMs, cfg.maxStrcStaleSec * 1000).price;
        if (hedgePrice === null || computeConservativeAnchor({
          cappedCr: market.protocol.cappedCr, cappedCrOffHours: market.protocol.cappedCrOffHours,
          strcOracleUsd: market.protocol.strcOracleUsd, strcLiveUsd: hedgePrice, minCappedCr: cfg.minCappedCr,
        }).anchorCr !== anchorCr) break;
      }

      const rawLimit = anchorCr * (1 - tier.discountPct / 100);
      const limitPriceUsd = isVaultLive
        ? Math.floor(rawLimit * 1e8) / 1e8
        : Math.round(rawLimit * 1e6) / 1e6;
      if (limitPriceUsd <= 0) continue;

      if (this.mode === 'live') {
        if (!tradeAddr || !opAddr || !this.wallet) break;
        const requiredRaw = BigInt(Math.round(Math.max(plan.effectiveUsdc, tier.amountUsdc) * 1e6));
        if (!tierWallet || BigInt(tierWallet.usdcBalanceRaw) < requiredRaw || BigInt(tierWallet.usdcAllowanceRaw) < requiredRaw
          || (postFill.conservativeUsdcBalRaw !== null && postFill.conservativeUsdcBalRaw < requiredRaw)
          || (postFill.conservativeUsdcAllowRaw !== null && postFill.conservativeUsdcAllowRaw < requiredRaw)) continue;
        if (!strcRules || hedgePrice === null) continue;
        const hedgeCheck = this.hedger.checkTierHedgeable({
          amountUsdc: tier.amountUsdc,
          limitPriceUsd,
          anchorCr,
          hedgeRatio: cfg.hedgeRatio,
          strcRefPrice: hedgePrice.toFixed(4),
          rules: strcRules,
        });
        if (!hedgeCheck.ok) continue;
      }

      const buyAmounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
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
      const validTo = this.computeValidToSec(
        stepNowSec,
        cfg,
        tierVault,
        tierWallet,
      );
      // 硬护栏 3：严防 blockTimestamp 钳制导致新单 TTL < 60s、出生即临期或与既有单同 validTo/orderUid
      if (validTo - stepNowSec < COW_MIN_TTL_SEC || validTo - stepNowSec <= cfg.refreshLeadSec) continue;
      if (validTo <= plan.maxExistingValidTo) continue;
      if (tierVault?.maxOrderDuration != null && tierWallet
        && validTo > Math.floor(tierWallet.blockTimestamp / 1000) + tierVault.maxOrderDuration) continue;

      if (this.mode === 'observe') {
        if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
        const uid = `obs-buy-t${idx}-${stepNowMs}-${Math.floor(Math.random() * 1000)}`;
        const obsRec: ApyxCowOrderRecord = {
          orderUid: uid,
          mode: 'observe',
          side: 'buy_apx',
          tierIndex: idx,
          positionId: null,
          owner: tradeAddr ?? '0x0000000000000000000000000000000000000000',
          sellToken: USDC_LOWER,
          buyToken: APX_LOWER,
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
      const opKey = walletOperatorPrivateKey(this.requireActiveWalletOnDisk());
      const signed = isVaultLive
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: APYX_CONTRACTS.apxUsd,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(tierVault!.orderEpoch!),
          nowSec: stepNowSec,
        })
        : signCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: APYX_CONTRACTS.apxUsd,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, opKey, stepNowSec);

      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'buy_apx',
        tierIndex: idx,
        positionId: null,
        owner: tradeAddr!,
        binanceAccountKey: hedgeAccountKey(this.binanceBinding),
        sellToken: USDC_LOWER,
        buyToken: APX_LOWER,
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
      if (!this.store.insertCowOrder(rec)) continue;

      let haltReason: string | null = null;
      let vaultRejected = false;
      let postedOpen = false;
      const submitWork = (async () => {
        try {
          await this.cow.postOrder(signed.payload, signed.orderUid, signal);
          if (this.closed) return;
          this.consecutiveCowErrors = 0;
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
              const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
              const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, signed.orderDigest, signed.signature);
              if (diag && !diag.valid) {
                msg = `${msg} [Vault=${diag.reasonLabel}]`;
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
              // 严禁在 submitWork 内部 await triggerHalt，否则 cancelAllActiveBuyOrders 等待 inFlightOrderSubmits 会造成自等待死锁
              haltReason = `CoW 挂单连续异常 ${this.consecutiveCowErrors} 次：${msg}`;
            }
          }
        }
      })().finally(() => {
        this.inFlightOrderSubmits.delete(submitWork);
      });
      this.inFlightOrderSubmits.add(submitWork);
      await submitWork;
      if (haltReason) {
        await this.triggerHalt(haltReason);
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
  }

  private async cancelAllActiveBuyOrders(reason: string, signal: AbortSignal, waitInFlightMs = 2_000): Promise<void> {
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
    // 覆盖 prepared / open / canceling / unknown 全部未终态买单，防止先前的撤单失败被跳过
    const active = this.store.listTrackingCowOrders().filter(
      o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
    );
    if (active.length === 0) return;
    await this.cancelOrderBatch(active, reason, signal);
  }

  private hasPendingVaultCancelFor(order: ApyxCowOrderRecord): boolean {
    const owner = lower(order.vaultAddress ?? order.owner);
    for (const tx of this.store.listPendingVaultTxs(owner)) {
      if (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause') return true;
      if (tx.kind === 'invalidate_orders') {
        if (tx.orderUids.some(u => u.toLowerCase() === order.orderUid.toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  }

  private computeValidToSec(
    nowSec: number,
    cfg: ApyxExecConfig,
    vault: ApyxOnchainVaultState | null,
    wallet: ApyxOnchainWalletState | null,
  ): number {
    let validTo = nowSec + cfg.orderTtlSec;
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
        const estBlockSec = blockSec + Math.max(0, elapsedSec);
        const clamped = estBlockSec + vault.maxOrderDuration - 10;
        if (clamped > estBlockSec && clamped > nowSec) {
          const floorSec = nowSec + COW_MIN_TTL_SEC;
          validTo = Math.min(validTo, Math.max(clamped, floorSec));
        }
      }
    }
    return validTo;
  }

  private async cancelOrderBatch(
    orders: readonly ApyxCowOrderRecord[],
    reason: string,
    signal: AbortSignal,
    options: { rolloverCancel?: boolean } = {},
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
    const live = orders.filter(o => o.mode === 'live');
    if (live.length === 0 || !this.wallet) return;

    const curMode = this.walletMode()!;
    const tradeAddr = this.tradingAddress()!;
    const epoch = this.walletEpoch;
    const matched: ApyxCowOrderRecord[] = [];
    for (const order of live.filter(o => o.walletMode === curMode && lower(o.owner) === tradeAddr)) {
      const orphan = order.side === 'buy_apx' ? order.tierIndex === null : order.positionId === null;
      if (orphan) {
        // 旧库也可能已有孤儿行。发起新的撤销前重新核实本模块签名与 Vault 当前代次。
        try {
          const remote = await this.cow.getOrder(order.orderUid, signal);
          if (!remote || remote.appDataHash !== COW_DEFAULT_APP_DATA_HASH) throw new Error('孤儿单缺少本模块的签名订单');
          verifyApyxCowOrder(remote, tradeAddr, order.signingScheme, order);
          const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
          const fill = await this.readCowFillAt(rpc, order.orderUid);
          if (fill.amount !== 0n || fill.coversExpiry || nowMs >= order.validTo * 1000) continue;
          const proof = await verifyCowOrphanApproval(rpc, fill.hash, apyxCowApproval(remote), tradeAddr, this.operatorAddress()!);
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
      try {
        const signed = signCowCancellations(matched.map(o => o.orderUid), walletOperatorPrivateKey(this.wallet));
        await this.cow.cancelOrders(signed.payload, signal);
        this.consecutiveCowErrors = 0;
        const ackMs = this.now();
        for (const o of matched) {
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
        this.log(`批量撤单 CoW 请求失败（保持 canceling 将在下一拍继续重撤）：${sanitizeExecError(error)}`);
      }
      return;
    }

    // Vault 模式：走链上白名单 invalidateCowOrders / bumpOrderEpoch，按 pendingVaultTxs 去重；缺 Gas 时 fail-closed 不崩溃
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
    const toCancelNow = matched.filter(o => o.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(o));
    if (toCancelNow.length === 0) return;
    if (this.store.listPendingVaultTxs(tradeAddr).length > 0) return;
    if (
      this.onchainWallet
      && this.lastVaultCancelFailEthWei !== null
      && BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei)
      && nowMs - this.lastVaultCancelFailAt < VAULT_CANCEL_FAIL_ALERT_MS
    ) {
      return;
    }

    const batch = toCancelNow.slice(0, VAULT_MAX_INVALIDATE_BATCH);
    const action: VaultOperatorTxAction = { kind: 'invalidate_orders', orderUids: batch.map(o => o.orderUid.toLowerCase()) };
    const res = await this.executeVaultOperatorTx(action, { reason, signal, throwOnError: false });
    if (res.tx && res.tx.status === 'sent') {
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
          this.log(`回写 Vault 链上撤单时间失败：${sanitizeExecError(err)}`);
        }
      }
    }
  }

  private async triggerHalt(reason: string): Promise<void> {
    this.controlEpoch++;
    if (this.status === 'halted' && this.haltReason === reason) return;
    this.status = 'halted';
    this.haltReason = reason;
    try {
      this.store.setMeta('halt_reason', reason);
    } catch (err) {
      this.log(`落盘 halt_reason 失败：${sanitizeExecError(err)}`);
    }
    await this.cancelAllActiveBuyOrders(`熔断停机：${reason}`, this.ioStopCtrl.signal).catch(() => undefined);
    this.onAlert?.('apyx-fault', `【Apyx 脱锚执行熔断停机】${reason}`);
  }

  // ---- 状态视图与历史查询 ----

  private binanceExposureIssue(positions: ApyxPositionRecord[]): string | null {
    const key = hedgeAccountKey(this.binanceBinding);
    if (positions.some(pos => !key || pos.binanceAccountKey !== key)) return '未结持仓的原 Binance 账户缺失或与当前配置不符';
    if (this.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && (!key || o.binanceAccountKey !== key))) {
      return '未结 CoW 买单的原 Binance 对冲账户缺失或与当前配置不符';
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
    if (mode && tradeAddr) {
      const foreignPos = activeLivePos.filter(p => p.walletMode !== mode || p.tradingAddress?.toLowerCase() !== tradeAddr);
      if (foreignPos.length > 0) blockers.push(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓，请先结清或切回原钱包`);
      const foreignOrders = this.store.listTrackingCowOrders('live').filter(o => o.walletMode !== mode || lower(o.owner) !== tradeAddr);
      if (foreignOrders.length > 0) blockers.push(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单，请等其到期结清后再启动`);
    }

    const cfg = this.configState.config;
    if ((this.onchainWallet || opAddr) && this.onchainWalletError) {
      blockers.push(`执行钱包主网 RPC 读取失败：${this.onchainWalletError}`);
    }
    if (this.onchainWallet) {
      const usdc = scaleBigInt(BigInt(this.onchainWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 2);
      const allowUsdc = scaleBigInt(BigInt(this.onchainWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 2);
      const minTierUsdc = Math.min(...cfg.tiers.filter(t => t.enabled).map(t => t.amountUsdc));
      const fundPrefix = mode === 'vault' ? 'Vault 金库' : '热钱包';
      blockers.push(...this.buyGasBlockers(this.onchainWallet, mode, cfg.minEthGas));
      if (usdc < minTierUsdc) blockers.push(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}`);
      if (allowUsdc < minTierUsdc) {
        blockers.push(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}${mode === 'vault' ? '（请由冷钱包 Owner 在链上授权）' : ''}`);
      }
      if (mode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          blockers.push('尚未读到 ApyxCowVault 合约链上状态');
        } else {
          if (v.error) blockers.push(`读取 ApyxCowVault 状态失败：${v.error}`);
          const issue = vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null);
          if (issue) blockers.push(issue.message);
          if (v.paused) blockers.push('ApyxCowVault 当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
          if (v.oracleValid !== true) blockers.push('Chainlink CR 预言机当前无效、越界或超期，Vault 合约将拒签 CoW 订单');
          if (v.maxOrderDuration !== null && v.maxOrderDuration < 60) {
            blockers.push(`Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）低于 60s 最低要求`);
          }
          if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
            blockers.push(`配置 orderTtlSec（${cfg.orderTtlSec}s）超出 Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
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
    const anchor = computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      strcOracleUsd: snap.protocol.strcOracleUsd,
      strcLiveUsd: strcRefPrice,
      minCappedCr: cfg.minCappedCr,
    });
    const drops = this.computeStrcDrops();
    const activeOrders = this.store.listTrackingCowOrders();
    const activePositions = this.store.listActivePositions();
    const rules = this.hedger.lastRules();

    const walletMode = this.walletMode();
    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    const vaultAddr = this.vaultAddress();
    const effectiveMaxBuy1e8 = walletMode === 'vault'
      && this.onchainVault
      && this.onchainVault.oracleValid
      && this.onchainVault.oracleCrRaw !== null
      && this.onchainVault.minBuyDiscountBps !== null
      && this.onchainVault.ownerMaxBuyPriceRaw !== null
      ? computeVaultEffectiveMaxBuy1e8(
        BigInt(this.onchainVault.oracleCrRaw),
        this.onchainVault.minBuyDiscountBps,
        BigInt(this.onchainVault.ownerMaxBuyPriceRaw),
      )
      : null;

    const tierPreviews: ApyxTierPreview[] = cfg.tiers.map((tier, idx) => {
      const rawLimit = anchor.ok && anchor.anchorCr !== null
        ? anchor.anchorCr * (1 - tier.discountPct / 100)
        : null;
      const limitPriceUsd = rawLimit !== null
        ? (walletMode === 'vault' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6)
        : null;
      const estApxQty = limitPriceUsd && limitPriceUsd > 0 ? Math.round((tier.amountUsdc / limitPriceUsd) * 100) / 100 : null;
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
            hedgeRatio: cfg.hedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            rules,
          });
          estStrcQty = chk.qty;
          estStrcNotionalUsd = Math.round(chk.notionalUsd * 100) / 100;
          hedgeable = chk.ok;
          hedgeBlockReason = chk.reason;
        } else {
          const estApxRaw = BigInt(Math.round((tier.amountUsdc / limitPriceUsd) * 1e6)) * 10n ** 12n;
          const comp = computeStrcHedgeQty({
            filledApxRaw: estApxRaw,
            anchorCr: anchor.anchorCr,
            hedgeRatio: cfg.hedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            qtyStep: '0.01',
          });
          estStrcQty = comp.qty;
          estStrcNotionalUsd = Math.round(comp.targetNotionalUsd * 100) / 100;
        }
      }
      let vaultAllowed = true;
      let vaultBlockReason: string | null = null;
      if (walletMode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          vaultAllowed = false;
          vaultBlockReason = '尚未读到 Vault 链上状态';
        } else if (vaultIdentityError(v, this.wallet ? walletExpectedOwner(this.wallet) : null)) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 合约或冷热分权校验未通过';
        } else if (v.paused) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 当前处于链上暂停状态';
        } else if (effectiveMaxBuy1e8 === null) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault CR 预言机当前无效或未就绪';
        } else if (effectiveMaxBuy1e8 <= 0n) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 有效买价上限为 0（CR 低于 minOracleCr）';
        } else if (limitPriceUsd && limitPriceUsd > 0) {
          const amounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
          let ok = vaultBuyOrderSatisfiesGuard(amounts.sellAmountRaw, amounts.buyAmountRaw, effectiveMaxBuy1e8);
          if (!ok) {
            const minBuy = (amounts.sellAmountRaw * 10n ** 20n + effectiveMaxBuy1e8 - 1n) / effectiveMaxBuy1e8;
            ok = minBuy > amounts.buyAmountRaw && minBuy - amounts.buyAmountRaw <= (amounts.buyAmountRaw / 100_000n) + 1n;
          }
          if (!ok) {
            vaultAllowed = false;
            vaultBlockReason = `买单限价 $${limitPriceUsd.toFixed(4)} 高于 Vault 链上上限 $${(Number(effectiveMaxBuy1e8) / 1e8).toFixed(4)}`;
          }
        }
      }
      const tierOrders = activeOrders
        .filter(o => o.side === 'buy_apx' && o.tierIndex === idx)
        .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
      const matchedOrder = tierOrders[0] ?? null;
      const rolloverOrder = tierOrders[1] ?? null;
      return {
        tierIndex: idx,
        discountPct: tier.discountPct,
        amountUsdc: tier.amountUsdc,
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
      };
    });

    const buyBudget = computeBuyLadderBudget(
      activeOrders.filter(o => o.side === 'buy_apx'),
      cfg,
      Math.floor(t / 1000),
      { mode: this.mode, walletMode, tradingAddress: tradeAddr },
    );
    const activeBuyNotionalUsdc = Math.round(buyBudget.effectiveUsdc * 100) / 100;
    const grossBuyNotionalUsdc = Math.round(buyBudget.grossUsdc * 100) / 100;
    const rolloverOrderCount = buyBudget.rolloverOrderCount;
    const heldApxRaw = activePositions.reduce((s, p) => s + (BigInt(p.apxQtyRaw) - BigInt(p.apxSoldRaw)), 0n);
    const heldCostUsdc = Math.round(
      activePositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0) * 100,
    ) / 100;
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
      cooldownUntil: this.cooldownUntil,
      cooldownReason: this.cooldownReason,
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
      wallet: {
        configured: Boolean(this.wallet),
        mode: walletMode,
        address: tradeAddr,
        tradingAddress: tradeAddr,
        operatorAddress: opAddr,
        vaultAddress: vaultAddr,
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
        vaultSetup: !this.wallet && this.vaultSetup
          ? {
            setupId: this.vaultSetup.setupId,
            stage: this.vaultSetup.deploy ? 'deploying' : 'staged',
            operatorAddress: lower(addressOf(this.vaultSetup.operatorPrivateKey)),
            expectedOwner: this.vaultSetup.expectedOwner,
            guardConfig: this.vaultSetup.guardConfig,
            rpcHost: walletRpcHost(this.vaultSetup.rpcUrl),
            customRpc: Boolean(this.vaultSetup.rpcUrl),
            ethWei: this.vaultSetupStatus?.ethWei ?? null,
            nonce: this.vaultSetupStatus?.nonce ?? null,
            estDeployGas: this.vaultSetupStatus?.estDeployGas ?? null,
            estDeployFeeWei: this.vaultSetupStatus?.estDeployFeeWei ?? null,
            gasEstimated: this.vaultSetupStatus?.gasEstimated ?? false,
            deploy: this.vaultSetup.deploy
              ? {
                hash: this.vaultSetup.deploy.hash,
                nonce: this.vaultSetup.deploy.nonce,
                expectedVaultAddress: this.vaultSetup.deploy.expectedVaultAddress,
                gasLimit: this.vaultSetup.deploy.gasLimit,
                maxFeePerGas: this.vaultSetup.deploy.maxFeePerGas,
                maxPriorityFeePerGas: this.vaultSetup.deploy.maxPriorityFeePerGas,
                at: this.vaultSetup.deploy.at,
              }
              : null,
            deployError: this.vaultSetupDeployError,
            reuseConflict: this.vaultSetupReuseConflict,
            rpcError: this.vaultSetupRpcError,
            checkedAt: this.vaultSetupStatus?.checkedAt ?? null,
          }
          : null,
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
        activeOrderCount: activeOrders.length,
        activeBuyNotionalUsdc,
        grossBuyNotionalUsdc,
        rolloverOrderCount,
        openPositionCount: activePositions.length,
        attentionPositionCount: activePositions.filter(p => p.status === 'attention').length,
        heldApxUsd: Math.round(scaleBigInt(heldApxRaw, APYX_DECIMALS.apxUsd, 4) * 100) / 100,
        heldCostUsdc,
        netShortStrcQty,
        todayRealizedPnlUsd,
        remainingBudgetUsdc: Math.max(0, Math.round((cfg.maxTotalUsdc - heldCostUsdc - activeBuyNotionalUsdc) * 100) / 100),
      },
      liveReady: liveBlockers.length === 0,
      liveBlockers,
      activeOrders,
      recentOrders: this.store.listRecentCowOrders(30),
      activePositions,
      recentHedges: this.store.listRecentHedges(30),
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
          await this.cancelAllActiveBuyOrders('服务停止撤单', cancelSignal, 0).catch(() => undefined);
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
    if (!this.ioStopCtrl.signal.aborted) {
      this.ioStopCtrl.abort(new DOMException('Apyx 执行服务已关闭', 'AbortError'));
    }
    this.store.close();
  }
}

export { formatRawUnits };
export type { Hex };
