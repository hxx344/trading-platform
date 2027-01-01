// Apyx CoW/Kyber 执行引擎共享常量、类型与买单档位预算纯辅助函数。
import { createHash } from 'node:crypto';
import type { VenueConnector } from '../../connector.ts';
import { ContractError } from '../../contracts.ts';
import type { AccountBinding } from '../../contracts.ts';
import { lower } from '../../mev/codec.ts';
import type { FetchLike, RpcClient } from '../../mev/rpc.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, COW_CONTRACTS, vaultHeadIsCurrent } from '../contracts.ts';
import type { CowClient, CowRemoteOrder } from '../cow-client.ts';
import { computeNetCarryDailyBps } from '../exec-types.ts';
import type { ApyxApproveTxRecord, ApyxAutoResumeView, ApyxBaseAsset, ApyxCowOrderRecord, ApyxExecConfig, ApyxExecMode, ApyxExecStatus, ApyxHedgeRecord, ApyxKyberDustRecord, ApyxKyberOrderRecord, ApyxPositionRecord, ApyxVaultTxRecord, ApyxWalletMode, ConservativeAnchorResult } from '../exec-types.ts';
import type { ApyxStrcRulesView } from '../hedger.ts';
import type { KyberClient } from '../kyber-client.ts';
import type { ApyxL205Coordinator } from '../l205-coordinator.ts';
import type { ApyxSnapshotView } from '../model.ts';
import type { ApyxOnchainVaultState, ApyxOnchainWalletState, CowFinalizedFill } from '../wallet.ts';

export const EMPTY_OWNER = '0x' + '0'.repeat(40);

export function verifiedKyberNonceKey(vault: string): string {
  return `kyber_verified_protocol_nonce:${lower(vault)}`;
}

export function vaultIdentityError(v: ApyxOnchainVaultState, owner: string | null): ContractError | null {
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

export function vaultSigningError(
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

export const ACTIVE_TICK_MS = 5_000;

export const IDLE_TICK_MS = 15_000;

export const CANCEL_SETTLE_GRACE_MS = 30_000;

export const COW_MAX_REFRESH_LEAD_SEC = 120;

export const MAX_FINALIZING_TAILS_PER_TIER = 12;

export const MAX_FINALIZING_TAIL_AGE_SEC = 1_800;

export const FINALIZING_TAIL_POLL_INTERVAL_MS = 30_000;

export const COW_ROLLOVER_CANCEL_REASON = '临期接力已挂新单，自动撤销旧单';

export type CowOrderEvidence = CowFinalizedFill & { walletEpoch: number };

export const MAX_CONSECUTIVE_COW_ERRORS = 3;

export const MAX_EXPIRED_COW_LOOKUP_RETRIES = 3;

export const COW_API_FREEZE_MS = 60_000;

export const COW_UID_CANCEL_RETRY_MS = 10_000;

export const COW_GET_ORDER_CONCURRENCY = 4;

export const COW_QUOTE_TIMEOUT_MS = 2_500;

export const RUNTIME_INTENT_HEARTBEAT_MS = 60_000;

export const VAULT_SHORT_TTL_WINDOW_MS = 10 * 60_000;

export const VAULT_BUMP_EPOCH_BATCH_THRESHOLD = 8;

export const MARGIN_PREFLIGHT_CACHE_MS = 15_000;

export const PROVISIONAL_MIN_CONFIRMATIONS = 2;

export const DRAIN_WAIT_MS = 4_000;

export const DRAIN_CANCEL_TIMEOUT_MS = 3_000;

export const URGENT_STRC_BOOK_TIMEOUT_MS = 2_000;

export const STRC_HISTORY_WINDOW_MS = 6 * 60_000;

export const WALLET_POLL_FAST_MS = 15_000;

export const WALLET_POLL_RUNNING_MS = 20_000;

export const WALLET_POLL_VIEWER_MS = 30_000;

export const WALLET_POLL_IDLE_MS = 300_000;

export const VIEWER_ACTIVE_TTL_MS = 120_000;

export const VAULT_REJECT_REFRESH_COOLDOWN_MS = 5_000;

export const MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS = 10_000;

export const MAX_VALID_TO_EXTRAPOLATE_SEC = 120;

export const L205_REFRESH_MS = 15_000;

export const VAULT_CANCEL_FAIL_ALERT_MS = 60_000;

export const COW_BOOT_PAGE_SIZE = 50;

export const MAX_COW_BOOT_PAGES = 20;

export const COW_ORPHAN_CHECK_BATCH = 64;

export const AUTO_RESUME_BACKOFF_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

export const AUTO_RESUME_MAX_ATTEMPTS = 30;

export const AUTO_RESUME_MAX_WAIT_MS = 10 * 60_000;

export const AUTO_RESUME_ATTEMPT_TIMEOUT_MS = 15_000;

export const VAULT_DRAIN_MIN_ETH_WEI = 10n ** 14n;

export const USDC_LOWER = lower(APYX_CONTRACTS.usdc);

export const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);

export const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);

export const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);

export const APY_COW_TIER_INDEX_OFFSET = 100;

export function automaticExitTargetRatio(config: ApyxExecConfig, pos: ApyxPositionRecord, snap: ApyxSnapshotView, nowMs: number): number {
  const netCarry = computeNetCarryDailyBps({ strcFundingAnnualized: snap.strc.fundingAnnualized, hedgeRatio: pos.hedgeRatio });
  const heldDays = Math.max(0, (nowMs - pos.openedAt) / 86_400_000);
  const discount = netCarry !== null && netCarry > 0 ? Math.min(0.015, netCarry / 10_000 * heldDays) : 0;
  return Math.max(Math.min(0.95, config.exitTargetRatio), config.exitTargetRatio - discount);
}

export function curveSpotPriceForAsset(snap: ApyxSnapshotView, baseAsset: ApyxBaseAsset, direction: 'sell' | 'buy'): number | null {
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

export const HASH_HEX_RE = /^0x[0-9a-f]{64}$/i;

export const MAX_SANE_APY_VAULT_RATE = 100;

export function validSaneVaultRate(value: unknown): number | null {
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
  frozenStrc?: import('../strc-review.ts').FrozenStrcView[];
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

export function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${JSON.stringify(payload ?? null)}`).digest('hex');
}

export function utcDayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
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

export function rejectionCodeOf(error: ContractError): 'invalid_request' | 'precondition_failed' | 'not_permitted' {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

export function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !/^apx-s-[0-9-]+$/.test(raw) || raw.length > 64) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的 expectedSessionId');
  }
  return raw;
}

export interface InFlightCommandEntry {
  subject: string;
  operation: string;
  payloadHash: string;
  promise: Promise<unknown>;
}

export function hasReportedCowFill(remote: CowRemoteOrder): boolean {
  return remote.status === 'fulfilled' || [remote.executedSellAmount, remote.executedBuyAmount,
    remote.executedSellAmountBeforeFees, remote.executedFeeAmount].some(amount => BigInt(amount) !== 0n);
}

export interface BuyLadderScope {
  mode: ApyxExecMode;
  walletMode: ApyxWalletMode | null;
  tradingAddress: string | null;
}

export interface CowFillResult {
  isLiveFill: boolean;
  buyUsdcRaw: bigint;
  blockNumber: number | null;
}

export const NO_COW_FILL: CowFillResult = { isLiveFill: false, buyUsdcRaw: 0n, blockNumber: null };

export interface UnverifiedLiveBuyFill {
  tierIndex: number | null;
  usdcRaw: bigint;
  blockNumber: number | null;
  observedAtPollSeq: number;
}

export interface PostFillWalletGuard {
  filledBuyTiers: ReadonlySet<number>;
  erroredBuyTiers: ReadonlySet<number>;
  conservativeUsdcBalRaw: bigint | null;
  conservativeUsdcAllowRaw: bigint | null;
  blockNewPlacements: boolean;
  budgetOnlyWallet?: ApyxOnchainWalletState;
}

export const EMPTY_POST_FILL_GUARD: PostFillWalletGuard = {
  filledBuyTiers: new Set(),
  erroredBuyTiers: new Set(),
  conservativeUsdcBalRaw: null,
  conservativeUsdcAllowRaw: null,
  blockNewPlacements: false,
};

export function isOrderInBuyScope(order: ApyxCowOrderRecord, scope: BuyLadderScope): boolean {
  if (order.side !== 'buy_apx' || order.mode !== scope.mode) return false;
  if (scope.mode === 'live') {
    if (!scope.walletMode || !scope.tradingAddress) return false;
    return order.walletMode === scope.walletMode && lower(order.owner) === scope.tradingAddress;
  }
  return true;
}

export function orderNotionalUsdc(order: ApyxCowOrderRecord): number {
  return scaleBigInt(BigInt(order.sellAmountRaw), APYX_DECIMALS.usdc, APYX_DECIMALS.usdc);
}

/** 处于临期接力窗内、且尚未发起撤单的正常 open 买单。 */
export function isActiveProvisionalFill(order: ApyxCowOrderRecord): boolean {
  return order.provisionalState === 'provisional_hedging' || order.provisionalState === 'provisional_hedged';
}

/** 统一撤单口径：活跃 2 确认预对冲态不可撤；仅未过期活单可撤，已过期则不再白烧 EOA 配额或 Vault Gas。 */
export function canCancelProvisionalState(order: ApyxCowOrderRecord, nowSec: number): boolean {
  if (isActiveProvisionalFill(order)) return false;
  if (order.provisionalState === 'reorg_reverted') return nowSec < order.validTo;
  return order.provisionalState === null && nowSec < order.validTo;
}

export function isNearExpiryOpenTail(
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

export function planBuyTier(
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
