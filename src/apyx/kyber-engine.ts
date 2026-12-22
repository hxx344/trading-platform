// Apyx KyberSwap DSLO 并行限价单引擎（支持 apxUSD/USDC + apyUSD/USDC 双标的，docs/apyx.md §13，R3）。
// 职责：
// - 与 CoW Swap 严格共享 maxTotalUsdc 预算与 Binance STRCUSDT L205 对冲通道；
// - 常规 35–80 bps 漂移采用 120–180s 短 TTL 0-Gas 自然到期接力；锚价急跌达到改价作废阈值、风控拦截或碎单时走 v3 金库链上硬撤单；
// - 增量扫描 DSLOProtocol.OrderFilled / OrderCanceled，按逐笔成交金额计费、开仓对冲与累计碎单；
// - 支持 2 确认快轨预对冲、深重组自动 reduceOnly 平空回滚，以及 EIP-2935 finalized 终局 + remainingRaw 守恒核验。
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { FinalityProofPending, checkedBlockNumber, type FinalityBlockHeader } from '../chain-finality.ts';
import { lower, quantity, type Hex } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';
import { scaleBigInt } from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  ETH_MAINNET_CHAIN_ID,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
} from './contracts.ts';
import {
  APYX_SHORT_TTL_SEC,
  APYX_VAULT_URGENT_REPRICE_BPS,
  DEFAULT_APYX_EXEC_CONFIG,
  computeApyFullNavUsd,
  computeBuyOrderAmounts,
  isTrackingKyberStatus,
  sanitizeExecError,
  vaultBuyOrderSatisfiesGuard,
  type ApyxBaseAsset,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxKyberDustRecord,
  type ApyxKyberOrderRecord,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import type { BuyLadderScope } from './exec-engine.ts';
import type { ApyxExecStore } from './exec-store.ts';
import type { ApyxStrcHedger, ApyxStrcRulesView } from './hedger.ts';
import { KyberApiError, type KyberClient } from './kyber-client.ts';
import {
  computeKyberMakerFeeRaw,
  computeKyberOrderDigest,
  decodeKyberOrderFilledLog,
  KYBER_ORDER_FILLED_TOPIC,
  signVaultKyberOrder,
  unpackKyberFeeConfig,
  validateKyberOrderPolicy,
  type KyberDsloOrder,
  type KyberOrderFilledEvent,
  type RawRpcLogLike,
} from './kyber-eip712.ts';
import {
  decodeKyberCancelLog,
  readFinalizedKyberOrderCancel,
  KYBER_ORDER_CANCELED_TOPIC,
  kyberCancelBlockKey,
  kyberFillBlockKey,
  verifiedKyberCancelKey,
  readKyberRemainingRawAtBlock,
  verifyKyberOrderFinality,
  verifyKyberBlockFinalized,
  type KyberFinalityProgress,
  type KyberCancelMismatch,
} from './kyber-finality.ts';
import type { ApyxSnapshotView } from './model.ts';
import { VAULT_MAX_ORDER_DURATION_SEC, type VaultDomainIdentity } from './vault-codec.ts';
import {
  parseApyxBlockHeader,
  type ApyxOnchainVaultState,
  type ApyxOnchainWalletState,
  type VaultOperatorTxAction,
} from './wallet.ts';

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const KYBER_DSLO_LOWER = lower(KYBER_DSLO_CONTRACTS.protocol);

export const KYBER_FILL_SCAN_CURSOR_KEY = 'kyber_fill_scan_block';
const KYBER_CANCEL_RESCANS_KEY = 'kyber_cancel_rescans';
const cancelRescanProofKey = (orderHash: string) => `kyber_cancel_rescan_done:${orderHash}`;
const fullRescanProofKey = (orderHash: string) => `kyber_full_rescan_done:${orderHash.toLowerCase()}`;
type KyberCancelRescan = { orderHash: string; blockHash: string; nextBlock: number; endBlock: number; attention?: boolean; forMissingCancel?: boolean };

function parseFullRescanProof(raw: string | null): { endBlock: number; blockHash: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf(':');
  if (idx <= 0) return null;
  const endBlock = Number(raw.slice(0, idx));
  const blockHash = raw.slice(idx + 1).toLowerCase();
  if (!Number.isSafeInteger(endBlock) || endBlock < 0 || !/^0x[0-9a-f]{64}$/.test(blockHash)) return null;
  return { endBlock, blockHash };
}

function restoreCancelRescans(store: ApyxExecStore): KyberCancelRescan[] {
  try {
    const rows: unknown = JSON.parse(store.getMeta(KYBER_CANCEL_RESCANS_KEY) ?? '[]');
    if (Array.isArray(rows)) return rows.filter((r): r is KyberCancelRescan => r && /^0x[0-9a-f]{64}$/.test(r.orderHash)
      && /^0x[0-9a-f]{64}$/.test(r.blockHash) && Number.isSafeInteger(r.nextBlock) && r.nextBlock >= 0
      && Number.isSafeInteger(r.endBlock) && r.endBlock >= r.nextBlock
      && (r.forMissingCancel === undefined || typeof r.forMissingCancel === 'boolean'));
  } catch { /* 缺失的补扫进度会在下一次规范撤单核对时重建 */ }
  return [];
}
export const KYBER_MIN_TTL_SEC = 90;
export const KYBER_MAX_CANCEL_BATCH = 8;
export const KYBER_SCAN_REORG_OVERLAP_BLOCKS = 10;
export const KYBER_SCAN_MAX_SPAN_BLOCKS = 2_000;
export const KYBER_SCAN_CHUNK_BLOCKS = 50;
export const KYBER_MAX_CONSECUTIVE_API_ERRORS = 3;
export const KYBER_API_FREEZE_MS = 60_000;
export const KYBER_MAX_EXPIRED_TAIL_ORDERS = 24;
export const KYBER_MAX_EXPIRED_TAIL_AGE_SEC = 30 * 60;

function walletEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function serializeKyberOrder(ord: KyberDsloOrder): string {
  return JSON.stringify({
    salt: ord.salt.toString(),
    makerAsset: lower(ord.makerAsset),
    takerAsset: lower(ord.takerAsset),
    maker: lower(ord.maker),
    receiver: lower(ord.receiver),
    allowedSender: lower(ord.allowedSender),
    makingAmount: ord.makingAmount.toString(),
    takingAmount: ord.takingAmount.toString(),
    feeConfig: ord.feeConfig.toString(),
    makerAssetData: ord.makerAssetData,
    takerAssetData: ord.takerAssetData,
    getMakerAmount: ord.getMakerAmount,
    getTakerAmount: ord.getTakerAmount,
    predicate: ord.predicate,
    interaction: ord.interaction,
  });
}

export function deserializeKyberOrder(json: string): KyberDsloOrder | null {
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.maker !== 'string') return null;
    return {
      salt: BigInt(String(o.salt)),
      makerAsset: lower(String(o.makerAsset)),
      takerAsset: lower(String(o.takerAsset)),
      maker: lower(String(o.maker)),
      receiver: lower(String(o.receiver)),
      allowedSender: lower(String(o.allowedSender)),
      makingAmount: BigInt(String(o.makingAmount)),
      takingAmount: BigInt(String(o.takingAmount)),
      feeConfig: BigInt(String(o.feeConfig)),
      makerAssetData: String(o.makerAssetData) as Hex,
      takerAssetData: String(o.takerAssetData) as Hex,
      getMakerAmount: String(o.getMakerAmount) as Hex,
      getTakerAmount: String(o.getTakerAmount) as Hex,
      predicate: String(o.predicate) as Hex,
      interaction: String(o.interaction) as Hex,
    };
  } catch {
    return null;
  }
}

export function baseTokenAddressFor(asset: ApyxBaseAsset): string {
  return asset === 'apyUSD' ? APY_LOWER : APX_LOWER;
}

export function baseTokenDecimalsFor(asset: ApyxBaseAsset): number {
  return asset === 'apyUSD' ? APYX_DECIMALS.apyUsd : APYX_DECIMALS.apxUsd;
}

/** 按配置比例拆分单档金额为 CoW 与 Kyber 份额（总和严格等于 tierAmountUsdc）。 */
export function splitTierAmounts(
  tierAmountUsdc: number,
  cfg: Pick<ApyxExecConfig, 'kyberEnabled' | 'kyberSharePct'>,
): { cowUsdc: number; kyberUsdc: number } {
  if (!cfg.kyberEnabled || cfg.kyberSharePct <= 0) {
    return { cowUsdc: tierAmountUsdc, kyberUsdc: 0 };
  }
  if (cfg.kyberSharePct >= 100) {
    return { cowUsdc: 0, kyberUsdc: tierAmountUsdc };
  }
  const kyberUsdc = Math.round(((tierAmountUsdc * cfg.kyberSharePct) / 100) * 100) / 100;
  const cowUsdc = Math.round((tierAmountUsdc - kyberUsdc) * 100) / 100;
  return { cowUsdc: Math.max(0, cowUsdc), kyberUsdc: Math.max(0, kyberUsdc) };
}

/** 计算当前未终态 Kyber 买单剩余占用 + 碎单桶 USDC（与 CoW 共享 1.0x maxTotalUsdc 预算，同槽位临期接力与自然到期尾巴共享档位 max）。 */
export function computeKyberCommittedUsdc(
  activeKyberOrders: readonly ApyxKyberOrderRecord[],
  dustRecords: readonly ApyxKyberDustRecord[],
  nowSec: number,
  options?: { scope?: BuyLadderScope; refreshLeadSec?: number },
): {
  effectiveUsdc: number;
  liveGrossUsdc: number;
  dustUsdc: number;
  activeCount: number;
  expiredTailCount: number;
  staleExpiredTailCount: number;
  tailCapTripped: boolean;
  slotEffectiveUsdc: ReadonlyMap<string, number>;
} {
  const scope = options?.scope;
  const refreshLeadSec = Math.max(0, options?.refreshLeadSec ?? DEFAULT_APYX_EXEC_CONFIG.refreshLeadSec);
  let unslottedEffectiveRaw = 0n;
  let liveGrossRaw = 0n;
  let activeCount = 0;
  let expiredTailCount = 0;
  let staleExpiredTailCount = 0;

  interface KyberSlotBucket {
    normalTailMaxRaw: bigint;
    overflowTailRaw: bigint;
    relayOldRems: bigint[];
    freshLiveRems: bigint[];
  }
  const slotBuckets = new Map<string, KyberSlotBucket>();

  for (const order of activeKyberOrders) {
    if (order.side !== 'buy' || !isTrackingKyberStatus(order.status)) continue;
    if (scope) {
      if (order.mode !== scope.mode) continue;
      if (scope.tradingAddress) {
        const makerWallet = order.vaultAddress ?? order.owner;
        if (!walletEqual(makerWallet, scope.tradingAddress) && !walletEqual(order.owner, scope.tradingAddress)) {
          continue;
        }
      }
    }
    activeCount++;
    const making = BigInt(order.makingAmountRaw);
    const filled = BigInt(order.filledMakingRaw);
    const rem = making > filled ? making - filled : 0n;
    if (nowSec < order.expiredAt) {
      liveGrossRaw += rem;
    }
    if (order.tierIndex === null) {
      unslottedEffectiveRaw += rem;
      if (nowSec >= order.expiredAt) {
        expiredTailCount++;
        if (nowSec - order.expiredAt > KYBER_MAX_EXPIRED_TAIL_AGE_SEC) {
          staleExpiredTailCount++;
        }
      }
      continue;
    }
    const slotKey = `${order.baseAsset}:${order.tierIndex}`;
    let bucket = slotBuckets.get(slotKey);
    if (!bucket) {
      bucket = { normalTailMaxRaw: 0n, overflowTailRaw: 0n, relayOldRems: [], freshLiveRems: [] };
      slotBuckets.set(slotKey, bucket);
    }
    if (nowSec >= order.expiredAt) {
      expiredTailCount++;
      const isStale = nowSec - order.expiredAt > KYBER_MAX_EXPIRED_TAIL_AGE_SEC;
      if (isStale) staleExpiredTailCount++;
      if (isStale || expiredTailCount > KYBER_MAX_EXPIRED_TAIL_ORDERS) {
        bucket.overflowTailRaw += rem;
      } else if (rem > bucket.normalTailMaxRaw) {
        bucket.normalTailMaxRaw = rem;
      }
    } else if (order.expiredAt - nowSec <= refreshLeadSec || order.status === 'canceling') {
      bucket.relayOldRems.push(rem);
    } else {
      bucket.freshLiveRems.push(rem);
    }
  }

  let slottedEffectiveRaw = 0n;
  const slotEffectiveUsdc = new Map<string, number>();
  for (const [slotKey, bucket] of slotBuckets) {
    const freshDesc = [...bucket.freshLiveRems].sort((a, b) => (b > a ? 1 : (b < a ? -1 : 0)));
    const oldDesc = [...bucket.relayOldRems].sort((a, b) => (b > a ? 1 : (b < a ? -1 : 0)));
    let sharedMaxRaw = bucket.normalTailMaxRaw;
    let extraLiveRaw = 0n;
    if (freshDesc.length >= 1) {
      if (freshDesc[0]! > sharedMaxRaw) sharedMaxRaw = freshDesc[0]!;
      for (let i = 1; i < freshDesc.length; i++) extraLiveRaw += freshDesc[i]!;
      if (oldDesc.length >= 1 && oldDesc[0]! > sharedMaxRaw) sharedMaxRaw = oldDesc[0]!;
      for (let i = 1; i < oldDesc.length; i++) extraLiveRaw += oldDesc[i]!;
    } else {
      if (oldDesc.length >= 1 && oldDesc[0]! > sharedMaxRaw) sharedMaxRaw = oldDesc[0]!;
      if (oldDesc.length >= 2 && oldDesc[1]! > sharedMaxRaw) sharedMaxRaw = oldDesc[1]!;
      for (let i = 2; i < oldDesc.length; i++) extraLiveRaw += oldDesc[i]!;
    }
    const slotTotalRaw = sharedMaxRaw + extraLiveRaw + bucket.overflowTailRaw;
    slottedEffectiveRaw += slotTotalRaw;
    slotEffectiveUsdc.set(slotKey, scaleBigInt(slotTotalRaw, APYX_DECIMALS.usdc, 4));
  }

  let dustRaw = 0n;
  for (const d of dustRecords) {
    if (scope?.tradingAddress && !walletEqual(d.walletAddress, scope.tradingAddress)) continue;
    dustRaw += BigInt(d.accumulatedUsdcRaw);
  }
  const effectiveRaw = unslottedEffectiveRaw + slottedEffectiveRaw;
  const tailCapTripped = expiredTailCount > KYBER_MAX_EXPIRED_TAIL_ORDERS || staleExpiredTailCount > 0;
  return {
    effectiveUsdc: scaleBigInt(effectiveRaw + dustRaw, APYX_DECIMALS.usdc, 4),
    liveGrossUsdc: scaleBigInt(liveGrossRaw, APYX_DECIMALS.usdc, 4),
    dustUsdc: scaleBigInt(dustRaw, APYX_DECIMALS.usdc, 4),
    activeCount,
    expiredTailCount,
    staleExpiredTailCount,
    tailCapTripped,
    slotEffectiveUsdc,
  };
}

const kyberOrderConflictKey = (orderHash: string) => `kyber_order_fill_conflict:${orderHash}`;
const zeroRemainderGapKey = (orderHash: string) => `kyber_zero_remainder_gap:${orderHash}`;

type KyberMinedReceipt = { transactionHash?: string; blockHash?: string; blockNumber?: string; status?: string; logs?: unknown };

// 回执必须属于已证明的规范块。列表中保留其他订单，才能识别重入后变更的成交归属。
function confirmedKyberReceiptFills(receipt: KyberMinedReceipt | null | undefined, txHash: string, blockHash: string, height: number): KyberOrderFilledEvent[] | null {
  if (!receipt || receipt.transactionHash?.toLowerCase() !== txHash || receipt.blockHash?.toLowerCase() !== blockHash
    || checkedBlockNumber(receipt.blockNumber) !== height || !Array.isArray(receipt.logs)) return null;
  const { logs, status } = receipt;
  if (status === '0x0') return logs.length === 0 ? [] : null;
  if (status !== '0x1') return null;
  const events: KyberOrderFilledEvent[] = [];
  for (const row of logs as (RawRpcLogLike | null)[]) {
    if (!row || row.removed || row.transactionHash?.toLowerCase() !== txHash || row.blockHash?.toLowerCase() !== blockHash
      || checkedBlockNumber(row.blockNumber) !== height || !/^0x[0-9a-f]{40}$/i.test(row.address ?? '')
      || !Array.isArray(row.topics) || !row.topics.every(topic => /^0x[0-9a-f]{64}$/i.test(topic))) return null;
    if (row.address!.toLowerCase() !== KYBER_DSLO_LOWER || row.topics[0]?.toLowerCase() !== KYBER_ORDER_FILLED_TOPIC) continue;
    const fill = decodeKyberOrderFilledLog(row);
    if (!fill || fill.makingAmount <= 0n || fill.takingAmount <= 0n) return null;
    events.push(fill);
  }
  return events;
}

export function isLiveKyberOrderInVault(order: ApyxKyberOrderRecord, vault: string | null): boolean {
  if (!vault) return false;
  const address = lower(vault);
  return order.mode === 'live' && order.walletMode === 'vault' && lower(order.owner) === address
    && (order.vaultAddress === null || lower(order.vaultAddress) === address);
}

function hasCancelableRemainder(order: ApyxKyberOrderRecord | null, host: KyberEngineHost, forceAdvanceNonce = false): order is ApyxKyberOrderRecord {
  // 孤块尾笔不能阻断独立的紧急全撤。改价或碎单即便使用加急 Gas 也必须先补扫。
  return !!order && isLiveKyberOrderInVault(order, host.getVaultAddress()) && isTrackingKyberStatus(order.status)
    && BigInt(order.filledMakingRaw) < BigInt(order.makingAmountRaw)
    && (forceAdvanceNonce || !host.store.getMeta(zeroRemainderGapKey(order.orderHash)));
}

export function kyberHedgeBindingMatches(position: ApyxPositionRecord, vault: string | null, accountKey: string | null): boolean {
  return vault !== null && accountKey !== null && position.mode === 'live' && position.walletMode === 'vault'
    && position.tradingAddress?.toLowerCase() === lower(vault)
    && (position.vaultAddress === null || lower(position.vaultAddress) === lower(vault))
    && position.binanceAccountKey === accountKey;
}

export function hasPendingVaultKyberCancelFor(
  store: ApyxExecStore,
  order: ApyxKyberOrderRecord,
  minedTx?: Pick<ApyxVaultTxRecord, 'operatorAddress' | 'nonce'>,
): boolean {
  const owner = lower(order.vaultAddress ?? order.owner);
  const hashLower = order.orderHash.toLowerCase();
  for (const tx of store.listPendingVaultTxs(owner)) {
    if (minedTx && tx.nonce === minedTx.nonce && lower(tx.operatorAddress) === lower(minedTx.operatorAddress)) continue;
    if (tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause') return true;
    if (tx.kind === 'cancel_kyber_orders' && tx.orderUids.some(u => u.toLowerCase() === hashLower)) {
      return true;
    }
  }
  return false;
}

export interface KyberVaultTxResult {
  tx: ApyxVaultTxRecord | null;
  broadcastOutcome?: 'sent' | 'unknown' | 'rejected';
  error?: string;
  errorCode?: string;
}

export interface KyberEngineHost {
  readonly store: ApyxExecStore;
  readonly hedger: ApyxStrcHedger;
  readonly kyber: KyberClient;
  readonly now: () => number;
  readonly provisionalConfirmations: number;
  readonly log: (line: string) => void;
  readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  getMode(): ApyxExecMode;
  getVaultAddress(): string | null;
  getOperatorAddress(): string | null;
  getOperatorPrivateKey(): string | null;
  getVaultDomain(): VaultDomainIdentity | null;
  getBinanceAccountKey(): string | null;
  getOnchainWallet(): ApyxOnchainWalletState | null;
  getOnchainVault(): ApyxOnchainVaultState | null;
  createRpc(signal: AbortSignal): RpcClient | null;
  executeVaultOperatorTx(
    action: VaultOperatorTxAction,
    options: { reason: string; signal: AbortSignal; throwOnError?: boolean; urgentGas?: boolean; allowAfterTipReceipt?: boolean },
  ): Promise<KyberVaultTxResult>;
  hasPendingVaultKyberCancelFor?(order: ApyxKyberOrderRecord): boolean;
  triggerHalt(reason: string): Promise<void>;
  getCowActiveBuyUsdc(cfg: ApyxExecConfig, nowSec: number): number;
  getCowActiveBuyGrossUsdc?(cfg: ApyxExecConfig, nowSec: number): number;
  refreshWalletOnchainState?(signal: AbortSignal, force: boolean): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState | null } | null>;
  getVaultSigningError?(vault: ApyxOnchainVaultState, wallet: ApyxOnchainWalletState, nowMs: number): string | null;
  getBuyGasBlocker?(wallet: ApyxOnchainWalletState, minEthGas: number): string | null;
  getBlockReason?(): string | null;
  setBlockReason?(reason: string): void;
  hasUnverifiedLiveBuyFills?(): boolean;
  getLivePlacementGate?(params: { cfg: ApyxExecConfig; anchorCr: number; nowMs: number }): { ok: true; strcLivePrice: number; snap: ApyxSnapshotView } | { ok: false; haltReason?: string };
  checkMarginPreflight?(cfg: ApyxExecConfig, nowSec: number, newTierUsdc: number, wallet: ApyxOnchainWalletState, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }>;
  isQuoteContextValid(): boolean;
  reserveOpenQuota?(input: {
    notionalUsd: number;
    reason: string;
  }): { ok: true; release: () => void } | { ok: false; reason: string };
}

export class ApyxKyberChannel {
  private readonly finalityProgress: KyberFinalityProgress = {};
  private consecutiveApiErrors = 0;
  private apiFrozenUntil = 0;
  private lastApiError: string | null = null;
  private shortTtlUntil = 0;
  private lastDustFreezeAlertAt = 0;
  private lastCancelFailAlertAt = 0;

  hasPendingCancel(host: KyberEngineHost, order: ApyxKyberOrderRecord): boolean {
    if (host.hasPendingVaultKyberCancelFor) {
      return host.hasPendingVaultKyberCancelFor(order);
    }
    return hasPendingVaultKyberCancelFor(host.store, order);
  }

  isApiFrozen(nowMs: number): boolean {
    return nowMs < this.apiFrozenUntil;
  }

  apiFreezeInfo(nowMs: number): { frozen: boolean; until: number | null; consecutiveErrors: number; lastError: string | null } {
    const frozen = nowMs < this.apiFrozenUntil;
    return {
      frozen,
      until: frozen ? this.apiFrozenUntil : null,
      consecutiveErrors: this.consecutiveApiErrors,
      lastError: this.lastApiError,
    };
  }

  noteShortTtlWindow(nowMs: number, windowMs = 10 * 60_000): void {
    this.shortTtlUntil = Math.max(this.shortTtlUntil, nowMs + windowMs);
  }

  private recordApiSuccess(): void {
    this.consecutiveApiErrors = 0;
    this.apiFrozenUntil = 0;
    this.lastApiError = null;
  }

  private recordApiFailure(host: KyberEngineHost, err: unknown): void {
    const nowMs = host.now();
    this.consecutiveApiErrors += 1;
    this.lastApiError = sanitizeExecError(err);
    if (this.consecutiveApiErrors >= KYBER_MAX_CONSECUTIVE_API_ERRORS) {
      this.apiFrozenUntil = nowMs + KYBER_API_FREEZE_MS;
      host.log(`KyberSwap API 连续失败 ${this.consecutiveApiErrors} 次（${this.lastApiError}），冻结 Kyber 新买单 60s（不影响 CoW 买单与退场）`);
    }
  }

  /**
   * 同步 KyberSwap DSLO 买单梯队（覆盖 apxUSD/USDC 与可选 apyUSD/USDC）：
   * - 常规 35–80 bps 漂移：开启短 TTL=120s 0-Gas 自然到期接力；
   * - 急跌 >=80 bps 或档位变更：走 v3 金库链上硬撤单（<=8 笔 cancelProtocolOrders，>8 笔 O(1) advanceProtocolNonce）；
   * - 严格遵守共享 maxTotalUsdc 预算与 Binance 最小对冲门槛预检。
   */
  async syncBuyLadder(
    host: KyberEngineHost,
    params: {
      anchor: ConservativeAnchorResult;
      snap: ApyxSnapshotView;
      strcLivePrice: number | null;
      cfg: ApyxExecConfig;
      effectiveHedgeRatio: number;
      strcRules: ApyxStrcRulesView | null;
      signal: AbortSignal;
    },
  ): Promise<void> {
    const { anchor, snap, strcLivePrice, cfg, effectiveHedgeRatio, strcRules, signal } = params;
    const mode = host.getMode();
    const nowMs = host.now();
    const nowSec = Math.floor(nowMs / 1000);
    const ownerAddr = (host.getVaultAddress() ?? '0x0000000000000000000000000000000000000000').toLowerCase();
    const belongsToCurrentWallet = (o: ApyxKyberOrderRecord): boolean =>
      walletEqual(o.vaultAddress ?? o.owner, ownerAddr) || walletEqual(o.owner, ownerAddr);
    const activeOrders = host.store.listActiveKyberOrders(mode);
    const isOrphanUndeliveredCancel = (o: ApyxKyberOrderRecord): boolean =>
      o.status === 'canceling' && o.cancelRequestedAt === null && !this.hasPendingCancel(host, o);

    // 0) 若关闭 Kyber 通道，硬撤全部未过期 Kyber 活买单（含 unknown / 非本拍在途 prepared / 未送达孤儿 canceling 单，P1-D19）后返回
    if (!cfg.kyberEnabled || cfg.kyberSharePct <= 0) {
      const toDrop = activeOrders.filter(
        o => o.side === 'buy'
          && belongsToCurrentWallet(o)
          && nowSec < o.expiredAt
          && (o.status === 'open' || o.status === 'partial' || o.status === 'unknown' || o.status === 'prepared' || isOrphanUndeliveredCancel(o)),
      );
      if (toDrop.length > 0) {
        await this.cancelOrderBatch(host, toDrop, 'Kyber 通道已关闭，自动撤销存量挂单', signal, { urgentGas: false });
      }
      return;
    }

    let vault = host.getOnchainVault();
    let wallet = host.getOnchainWallet();
    const vaultAddr = host.getVaultAddress();
    const opAddr = host.getOperatorAddress();
    const vaultDomain = host.getVaultDomain();

    if (mode === 'live') {
      if (!vault || !wallet || !vaultAddr || !opAddr || !host.getOperatorPrivateKey() || !vaultDomain) return;
      if (vault.error || vault.vaultVersion !== 3 || !vault.kyberProtocolMatches || vault.paused !== false) {
        return;
      }
      if (host.getVaultSigningError?.(vault, wallet, nowMs)) {
        return;
      }
    }

    if (!anchor.ok || anchor.anchorCr === null || anchor.anchorCr <= 0) return;
    const anchorCr = anchor.anchorCr;
    const apyVaultRate = typeof snap.protocol.apyVaultRate === 'number'
      && Number.isFinite(snap.protocol.apyVaultRate)
      && snap.protocol.apyVaultRate > 0
      ? snap.protocol.apyVaultRate
      : null;

    // 1) 检查在途 Kyber 买单是否需要急跌硬撤、档位变更、碎单续撤或未送达 canceling 孤儿单重试
    const urgentRepriceBps = Math.max(cfg.repriceThresholdBps, APYX_VAULT_URGENT_REPRICE_BPS);
    const toCancel: ApyxKyberOrderRecord[] = [];
    for (const order of activeOrders) {
      if (order.side !== 'buy' || !belongsToCurrentWallet(order) || nowSec >= order.expiredAt) continue;
      if (isOrphanUndeliveredCancel(order)) {
        toCancel.push(order);
        continue;
      }
      if (order.status !== 'open' && order.status !== 'partial' && order.status !== 'unknown' && order.status !== 'prepared') continue;
      const tierList = order.baseAsset === 'apyUSD' ? cfg.apyUsdTiers : cfg.tiers;
      const assetEnabled = order.baseAsset === 'apyUSD'
        ? (cfg.apyUsdEnabled && (mode === 'observe' || Boolean(vault?.secondaryBaseMatches)))
        : true;
      const tier = order.tierIndex !== null ? tierList[order.tierIndex] : undefined;
      const expectedSplit = tier ? splitTierAmounts(tier.amountUsdc, cfg) : { cowUsdc: 0, kyberUsdc: 0 };
      const orderMakingUsdc = scaleBigInt(BigInt(order.makingAmountRaw), APYX_DECIMALS.usdc, 4);
      const tierChanged = !assetEnabled
        || !tier
        || !tier.enabled
        || tier.discountPct !== order.discountPct
        || Math.abs(orderMakingUsdc - expectedSplit.kyberUsdc) > 0.05;

      const currentRefUsd = order.baseAsset === 'apyUSD'
        ? (apyVaultRate ? computeApyFullNavUsd(anchorCr, apyVaultRate) : null)
        : anchorCr;
      const createdRefUsd = order.baseAsset === 'apyUSD'
        ? (order.entryVaultRate ? computeApyFullNavUsd(order.anchorCrAtCreate, order.entryVaultRate) : order.anchorCrAtCreate)
        : order.anchorCrAtCreate;
      const downwardDriftBps = currentRefUsd === null
        ? Infinity
        : (createdRefUsd > 0 && currentRefUsd < createdRefUsd
          ? ((createdRefUsd - currentRefUsd) / createdRefUsd) * 10_000
          : 0);

      const dustNeedsRetry = order.status === 'partial' && (
        Boolean(order.error?.includes('碎单'))
        || host.store.listKyberFillEventsByOrder(order.orderHash).some(f => f.state === 'dust_accumulated')
      );

      if (tierChanged || downwardDriftBps >= urgentRepriceBps || dustNeedsRetry) {
        toCancel.push(order);
      } else if (downwardDriftBps >= cfg.repriceThresholdBps) {
        this.noteShortTtlWindow(nowMs);
      }
    }

    if (toCancel.length > 0) {
      await this.cancelOrderBatch(host, toCancel, 'Kyber 锚价急跌、档位变更或碎单防护，触发链上硬撤单', signal, { urgentGas: true });
      // P1-7：实盘刚触发链上硬撤单时本拍不急于重挂，待下拍确认回执并刷新最新 protocolNonce 后再挂新单
      if (mode === 'live' || !host.isQuoteContextValid() || signal.aborted) return;
    }
    const latestActiveOrders = host.store.listActiveKyberOrders(mode);
    const hasPendingGlobalKyberCancel = mode === 'live'
      && vaultAddr !== null
      && host.store.listPendingVaultTxs(vaultAddr).some(
        tx => tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause',
      );
    if (
      mode === 'live'
      && (
        hasPendingGlobalKyberCancel
        || latestActiveOrders.some(
          o => o.side === 'buy'
            && belongsToCurrentWallet(o)
            && o.status === 'canceling'
            && (nowSec < o.expiredAt || this.hasPendingCancel(host, o)),
        )
      )
    ) {
      return;
    }

    // 2) 检查实盘全局门禁、Kyber API 冻结或碎单熔断上限（P0-3）
    if (mode === 'live' && ((host.getBlockReason?.() ?? null) !== null || host.hasUnverifiedLiveBuyFills?.() === true)) return;
    if (this.isApiFrozen(nowMs)) return;
    const dustRecords = host.store.listKyberDust(ownerAddr);
    const dustUsdc = dustRecords.reduce((s, d) => s + scaleBigInt(BigInt(d.accumulatedUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    if (dustUsdc >= cfg.maxUnhedgedDustUsd) {
      if (nowMs - this.lastDustFreezeAlertAt >= 60_000) {
        this.lastDustFreezeAlertAt = nowMs;
        const msg = `Kyber 未对冲碎单累计 $${dustUsdc.toFixed(2)} 已达上限 $${cfg.maxUnhedgedDustUsd.toFixed(2)}，已冻结新挂 Kyber 买单`;
        host.log(msg);
        host.onAlert?.('apyx-fault', `【Apyx Kyber 碎单熔断】${msg}`);
      }
      return;
    }

    // 3) 依次同步 apxUSD 与（若启用且金库就绪）apyUSD 的 Kyber 挂单梯队
    const assetsToSync: Array<{ baseAsset: ApyxBaseAsset; tiers: typeof cfg.tiers; refUsd: number; vaultRate: number | null; maxBuyPrice1e8: bigint | null }> = [
      {
        baseAsset: 'apxUSD',
        tiers: cfg.tiers,
        refUsd: anchorCr,
        vaultRate: null,
        maxBuyPrice1e8: vault?.maxBuyPriceRaw ? BigInt(vault.maxBuyPriceRaw) : null,
      },
    ];
    if (cfg.apyUsdEnabled && apyVaultRate !== null && (mode === 'observe' || Boolean(vault?.secondaryBaseMatches))) {
      assetsToSync.push({
        baseAsset: 'apyUSD',
        tiers: cfg.apyUsdTiers,
        refUsd: computeApyFullNavUsd(anchorCr, apyVaultRate),
        vaultRate: apyVaultRate,
        maxBuyPrice1e8: vault?.secondaryMaxBuyPriceRaw ? BigInt(vault.secondaryMaxBuyPriceRaw) : null,
      });
    }

    const ladderScope: BuyLadderScope = {
      mode,
      walletMode: 'vault',
      tradingAddress: ownerAddr,
    };
    const commitOpts = { scope: ladderScope, refreshLeadSec: cfg.refreshLeadSec };
    const activePositions = host.store.listActivePositions(mode);
    const heldUsdc = activePositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    const cowBuyUsdc = host.getCowActiveBuyUsdc(cfg, nowSec);
    // P2-45（L208/L089）：2x 毛敞口上限与钱包 USDC 余额校验须使用 CoW 实际活单毛额（而非折算有效额）
    const cowBuyGrossUsdc = host.getCowActiveBuyGrossUsdc ? host.getCowActiveBuyGrossUsdc(cfg, nowSec) : cowBuyUsdc;
    let currentKyberOrders = host.store.listActiveKyberOrders(mode);
    let kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, nowSec, commitOpts);
    if (kyberCommitted.tailCapTripped) {
      host.log(`Kyber 待终局核验过期尾巴已达上限（count=${kyberCommitted.expiredTailCount}, stale=${kyberCommitted.staleExpiredTailCount}），暂缓新挂买单`);
      return;
    }

    const ttlSec = nowMs < this.shortTtlUntil
      ? Math.min(cfg.orderTtlSec, Math.max(APYX_SHORT_TTL_SEC, KYBER_MIN_TTL_SEC))
      : Math.max(KYBER_MIN_TTL_SEC, cfg.orderTtlSec);

    for (const group of assetsToSync) {
      if (!host.isQuoteContextValid() || signal.aborted || this.isApiFrozen(host.now())) return;
      const takerAsset = baseTokenAddressFor(group.baseAsset);

      for (let idx = 0; idx < group.tiers.length; idx++) {
        if (!host.isQuoteContextValid() || signal.aborted || this.isApiFrozen(host.now())) return;
        const tier = group.tiers[idx]!;
        if (!tier.enabled) continue;
        const { kyberUsdc } = splitTierAmounts(tier.amountUsdc, cfg);
        if (kyberUsdc < 50) continue;

        const checkSec = Math.floor(host.now() / 1000);
        // 检查该 (baseAsset, tierIndex) 是否已有活跃挂单（仅当剩余寿命 <= refreshLeadSec 才允许临期接力）
        const sameSlot = currentKyberOrders.filter(
          o => o.side === 'buy'
            && o.baseAsset === group.baseAsset
            && o.tierIndex === idx
            && checkSec < o.expiredAt
            && isTrackingKyberStatus(o.status)
            && (walletEqual(o.vaultAddress ?? o.owner, ownerAddr) || walletEqual(o.owner, ownerAddr)),
        );
        if (sameSlot.length >= 2) continue;
        if (sameSlot.length === 1) {
          const cur = sameSlot[0]!;
          if (cur.status !== 'open' || cur.expiredAt - checkSec > cfg.refreshLeadSec) continue;
        }

        // 同槽位临期接力与到期尾巴共享 1.0x maxTotalUsdc 预算，同时严守 2.0x maxTotalUsdc 毛敞口硬顶
        const slotKey = `${group.baseAsset}:${idx}`;
        const prevSlotUsdc = kyberCommitted.slotEffectiveUsdc.get(slotKey) ?? 0;
        const nextKyberEffective = Math.max(0, kyberCommitted.effectiveUsdc - prevSlotUsdc) + Math.max(prevSlotUsdc, kyberUsdc);
        const projectedTotal = heldUsdc + cowBuyUsdc + nextKyberEffective;
        if (projectedTotal > cfg.maxTotalUsdc + 1e-6) continue;
        if (heldUsdc + cowBuyGrossUsdc + kyberCommitted.liveGrossUsdc + kyberUsdc > cfg.maxTotalUsdc * 2 + 1e-6) continue;

        const rawLimit = group.refUsd * (1 - tier.discountPct / 100);
        const limitPriceUsd = mode === 'live' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6;
        if (limitPriceUsd <= 0) continue;

        const amounts = computeBuyOrderAmounts(kyberUsdc, limitPriceUsd);
        let makingAmountRaw = amounts.sellAmountRaw;
        let takingAmountRaw = amounts.buyAmountRaw;
        let effectiveLimitPrice = amounts.effectiveLimitPrice;
        let tierVault = vault;
        let tierWallet = wallet;
        let tierMaxBuyPrice1e8 = group.maxBuyPrice1e8;
        let stepStrcLivePrice = strcLivePrice;
        let stepNowMs = host.now();
        let stepNowSec = Math.floor(stepNowMs / 1000);

        if (mode === 'live') {
          // P0-3（L216/L100/L089）：每档签名前执行与 CoW 等价的实盘门禁（实时金库刷新、身份/区块/Gas、RPC/STRC/锚价、日亏与保证金预检）
          if (host.refreshWalletOnchainState) {
            const refreshed = await host.refreshWalletOnchainState(signal, true);
            if (!refreshed || !refreshed.vault) return;
            tierVault = refreshed.vault;
            tierWallet = refreshed.onchain;
            vault = tierVault;
            wallet = tierWallet;
          }
          if (!host.isQuoteContextValid() || signal.aborted) return;
          stepNowMs = host.now();
          stepNowSec = Math.floor(stepNowMs / 1000);
          if (!tierVault || !tierWallet || !vaultAddr || !opAddr || !host.getOperatorPrivateKey() || !vaultDomain) return;
          if (tierVault.error || tierVault.vaultVersion !== 3 || !tierVault.kyberProtocolMatches || tierVault.paused !== false) return;
          if (host.getVaultSigningError?.(tierVault, tierWallet, stepNowMs)) return;
          const gasBlocker = host.getBuyGasBlocker?.(tierWallet, cfg.minEthGas) ?? null;
          if (gasBlocker) {
            host.setBlockReason?.(gasBlocker);
            return;
          }
          if ((host.getBlockReason?.() ?? null) !== null || host.hasUnverifiedLiveBuyFills?.() === true) return;
          if (host.getLivePlacementGate) {
            const gate = host.getLivePlacementGate({ cfg, anchorCr, nowMs: stepNowMs });
            if (!gate.ok) {
              if (gate.haltReason) await host.triggerHalt(gate.haltReason);
              return;
            }
            stepStrcLivePrice = gate.strcLivePrice;
          }
          if (group.baseAsset === 'apyUSD') {
            if (!tierVault.secondaryBaseMatches || !tierVault.secondaryMaxBuyPriceRaw) continue;
            tierMaxBuyPrice1e8 = BigInt(tierVault.secondaryMaxBuyPriceRaw);
          } else {
            tierMaxBuyPrice1e8 = tierVault.maxBuyPriceRaw ? BigInt(tierVault.maxBuyPriceRaw) : null;
          }
          if (tierMaxBuyPrice1e8 === null || tierMaxBuyPrice1e8 <= 0n) continue;
          if (!vaultBuyOrderSatisfiesGuard(makingAmountRaw, takingAmountRaw, tierMaxBuyPrice1e8)) {
            const minTake = (makingAmountRaw * 10n ** 20n + tierMaxBuyPrice1e8 - 1n) / tierMaxBuyPrice1e8;
            if (minTake > takingAmountRaw && minTake - takingAmountRaw <= (takingAmountRaw / 100_000n) + 1n) {
              takingAmountRaw = minTake;
              effectiveLimitPrice = (Number(makingAmountRaw) / 1e6) / (Number(takingAmountRaw) / 1e18);
            } else {
              continue;
            }
          }
          // 检查钱包余额（含 CoW 活单毛额共同占用）与 Kyber DSLO 授权额度
          const kyberAllowRaw = BigInt(tierWallet.kyberUsdcAllowanceRaw ?? '0');
          const usdcBalRaw = BigInt(tierWallet.usdcBalanceRaw);
          const kyberNeededRaw = BigInt(Math.round((kyberCommitted.liveGrossUsdc + kyberUsdc) * 1e6));
          const combinedNeededRaw = BigInt(Math.round((cowBuyGrossUsdc + kyberCommitted.liveGrossUsdc + kyberUsdc) * 1e6));
          if (usdcBalRaw < combinedNeededRaw || kyberAllowRaw < kyberNeededRaw) continue;

          if (host.checkMarginPreflight) {
            const preflight = await host.checkMarginPreflight(cfg, stepNowSec, kyberUsdc, tierWallet, signal);
            if (!host.isQuoteContextValid() || signal.aborted) return;
            if (!preflight.ok) {
              host.setBlockReason?.(preflight.reason ?? 'Binance 账户可用保证金不足以覆盖并发买单敞口，暂停挂 Kyber 买单');
              return;
            }
            stepNowMs = host.now();
            stepNowSec = Math.floor(stepNowMs / 1000);
            // #90 P2-3（L091/L216）：跨 checkMarginPreflight await 后复核金库/钱包快照引用与签发门禁
            if (
              host.getOnchainVault() !== tierVault
              || host.getOnchainWallet() !== tierWallet
              || tierVault.error
              || tierVault.vaultVersion !== 3
              || !tierVault.kyberProtocolMatches
              || tierVault.paused !== false
              || (host.getVaultSigningError?.(tierVault, tierWallet, stepNowMs) ?? null) !== null
            ) {
              return;
            }
            if (host.getLivePlacementGate) {
              const postGate = host.getLivePlacementGate({ cfg, anchorCr, nowMs: stepNowMs });
              if (!postGate.ok) {
                if (postGate.haltReason) await host.triggerHalt(postGate.haltReason);
                return;
              }
              stepStrcLivePrice = postGate.strcLivePrice;
            }
          }

          // 检查 Binance 最小对冲门槛（支持 apyUSD vaultRate 缩放）
          if (!strcRules || stepStrcLivePrice === null) continue;
          const hedgeCheck = host.hedger.checkTierHedgeable({
            baseAsset: group.baseAsset,
            apyVaultRate: group.vaultRate,
            amountUsdc: kyberUsdc,
            limitPriceUsd: effectiveLimitPrice,
            anchorCr,
            hedgeRatio: effectiveHedgeRatio,
            strcRefPrice: stepStrcLivePrice.toFixed(4),
            rules: strcRules,
          });
          if (!hedgeCheck.ok) continue;
        }

        let validFrom = Math.max(0, stepNowSec - 30);
        let expiredAt = stepNowSec + ttlSec;
        if (mode === 'live' && tierVault?.maxOrderDuration != null && tierWallet) {
          const blockSec = Math.floor(tierWallet.blockTimestamp / 1000);
          validFrom = Math.max(0, blockSec - 30);
          // P1-5：链上 Vault v3 校验 expiry <= validFrom + maxOrderDuration，须联合 validFrom 约束上限
          const maxAllowedExpiry = validFrom + tierVault.maxOrderDuration;
          if (expiredAt > maxAllowedExpiry) {
            if (maxAllowedExpiry - stepNowSec >= KYBER_MIN_TTL_SEC) {
              expiredAt = maxAllowedExpiry;
            } else {
              continue;
            }
          }
        }

        if (mode === 'observe') {
          const obsHash = `0x${randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64)}`;
          const obsOrder: ApyxKyberOrderRecord = {
            orderHash: obsHash,
            binanceAccountKey: host.getBinanceAccountKey(),
            mode: 'observe',
            walletMode: 'vault',
            vaultAddress: vaultAddr,
            operatorAddress: opAddr,
            baseAsset: group.baseAsset,
            side: 'buy',
            tierIndex: idx,
            positionId: null,
            owner: ownerAddr,
            makerAsset: USDC_LOWER,
            takerAsset,
            makingAmountRaw: makingAmountRaw.toString(),
            takingAmountRaw: takingAmountRaw.toString(),
            filledMakingRaw: '0',
            filledTakingRaw: '0',
            accountedTakingRaw: '0',
            feeBps: 10,
            feeConfig: '0',
            salt: String(stepNowMs),
            predicateHex: '0x',
            orderJson: '{}',
            limitPriceUsd: effectiveLimitPrice,
            anchorCrAtCreate: anchorCr,
            entryVaultRate: group.vaultRate,
            discountPct: tier.discountPct,
            expiredAt,
            protocolNonce: '0',
            status: 'open',
            createdAt: stepNowMs,
            updatedAt: stepNowMs,
            cancelRequestedAt: null,
            error: null,
          };
          host.store.insertKyberOrder(obsOrder);
          currentKyberOrders = [...currentKyberOrders, obsOrder];
          kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, stepNowSec, commitOpts);
          continue;
        }

        // 实盘：请求 Kyber sign-message -> 本地零信任校验 -> 金库 v3 签发 -> L205 配额预留 -> 落盘 prepared -> postOrder
        let insertedOrderHash: string | null = null;
        let releaseL205Quota: (() => void) | undefined;
        try {
          const reqSignal = anySignal([signal], 8_000);
          const signResp = await host.kyber.requestSignMessage({
            chainId: String(ETH_MAINNET_CHAIN_ID),
            makerAsset: USDC_LOWER,
            takerAsset,
            maker: vaultAddr!,
            makingAmount: makingAmountRaw.toString(),
            takingAmount: takingAmountRaw.toString(),
            expiredAt,
          }, reqSignal);

          const protocolNonce = BigInt(tierVault!.protocolNonce ?? '0');
          const parsedPred = validateKyberOrderPolicy(signResp.order, {
            expectedMaker: vaultAddr!,
            expectedNonce: protocolNonce,
            maxFeeUnits: tierVault!.maxProtocolFeeUnits ?? Number(KYBER_DSLO_DEFAULT_FEE_UNITS),
            expectedFeeRecipient: tierVault!.protocolFeeRecipient ?? KYBER_DSLO_CONTRACTS.feeRecipient,
            nowSec: stepNowSec,
            maxTtlSec: tierVault!.maxOrderDuration ?? Math.max(ttlSec, 300),
          });
          if (tierVault!.maxOrderDuration != null && parsedPred.expiredAt > validFrom + tierVault!.maxOrderDuration) {
            throw new Error(`Kyber 订单过期时间（${parsedPred.expiredAt}）超出金库窗口 validFrom(${validFrom}) + maxOrderDuration(${tierVault!.maxOrderDuration})`);
          }
          // P1-D20（L216/L208）：强校验 /sign-message 返回的 makingAmount 与请求量精确一致，拒绝缩水碎单与无限烧 Gas 硬撤循环
          if (
            lower(signResp.order.makerAsset) !== USDC_LOWER
            || lower(signResp.order.takerAsset) !== takerAsset
            || signResp.order.makingAmount !== makingAmountRaw
            || signResp.order.takingAmount < takingAmountRaw
            || !vaultBuyOrderSatisfiesGuard(signResp.order.makingAmount, signResp.order.takingAmount, tierMaxBuyPrice1e8!)
          ) {
            throw new Error('Kyber 订单数量或价格超出本地与金库静态护栏上限');
          }

          // L207 + #90 P2-3（L091/L216）：每次 await 后签名与广播前实时读取磁盘 Operator 私钥并复核金库/钱包引用与签发门禁
          const signNowMs = host.now();
          const signingKey = host.getOperatorPrivateKey();
          const currentVaultAddr = host.getVaultAddress();
          const currentOpAddr = host.getOperatorAddress();
          const currentVaultDomain = host.getVaultDomain();
          if (
            !host.isQuoteContextValid()
            || signal.aborted
            || (host.getBlockReason?.() ?? null) !== null
            || !signingKey
            || !currentVaultAddr
            || !currentOpAddr
            || !currentVaultDomain
            || !walletEqual(currentVaultAddr, vaultAddr)
            || !walletEqual(currentOpAddr, opAddr)
            || !tierVault
            || !tierWallet
            || host.getOnchainVault() !== tierVault
            || host.getOnchainWallet() !== tierWallet
            || tierVault.error
            || tierVault.vaultVersion !== 3
            || !tierVault.kyberProtocolMatches
            || tierVault.paused !== false
            || (host.getVaultSigningError?.(tierVault, tierWallet, signNowMs) ?? null) !== null
          ) {
            return;
          }
          if (host.getLivePlacementGate) {
            const signGate = host.getLivePlacementGate({ cfg, anchorCr, nowMs: signNowMs });
            if (!signGate.ok) {
              if (signGate.haltReason) await host.triggerHalt(signGate.haltReason);
              return;
            }
          }
          const vaultEpoch = BigInt(tierVault!.orderEpoch!);
          const { orderHash, signature } = signVaultKyberOrder(signResp.order, {
            vaultAddress: currentVaultAddr,
            vaultEpoch,
            operatorPrivateKey: signingKey,
            vaultDomain: currentVaultDomain,
            validFrom,
          });
          if (!host.getOperatorPrivateKey() || !host.isQuoteContextValid() || signal.aborted) {
            return;
          }
          // P1-3（L205）：落盘 prepared 与发往 KyberSwap API 前原子预留平台级开仓配额，finally 释放
          if (host.reserveOpenQuota) {
            const orderUsdc = scaleBigInt(signResp.order.makingAmount, APYX_DECIMALS.usdc, 4);
            const rawNotional = orderUsdc * Math.max(effectiveHedgeRatio, 1);
            const notionalUsd = Number.isFinite(rawNotional) && rawNotional > 0 ? rawNotional : kyberUsdc;
            const quota = host.reserveOpenQuota({
              notionalUsd,
              reason: `apyx kyber ${group.baseAsset} buy tier ${idx}`,
            });
            if (!quota.ok) {
              host.log(`跳过 Kyber ${group.baseAsset} 第 ${idx} 档买单（L205 配额拦截）：${quota.reason}`);
              continue;
            }
            releaseL205Quota = quota.release;
          }
          const feeInfo = unpackKyberFeeConfig(signResp.order.feeConfig);
          const feeBps = Math.round(feeInfo.feeUnits / 10);

          const prepared: ApyxKyberOrderRecord = {
            orderHash: orderHash.toLowerCase(),
            binanceAccountKey: host.getBinanceAccountKey(),
            mode: 'live',
            walletMode: 'vault',
            vaultAddress: vaultAddr!,
            operatorAddress: opAddr!,
            baseAsset: group.baseAsset,
            side: 'buy',
            tierIndex: idx,
            positionId: null,
            owner: vaultAddr!.toLowerCase(),
            makerAsset: lower(signResp.order.makerAsset),
            takerAsset: lower(signResp.order.takerAsset),
            makingAmountRaw: signResp.order.makingAmount.toString(),
            takingAmountRaw: signResp.order.takingAmount.toString(),
            filledMakingRaw: '0',
            filledTakingRaw: '0',
            accountedTakingRaw: '0',
            feeBps,
            feeConfig: signResp.order.feeConfig.toString(),
            salt: signResp.order.salt.toString(),
            predicateHex: signResp.order.predicate,
            orderJson: serializeKyberOrder(signResp.order),
            limitPriceUsd: effectiveLimitPrice,
            anchorCrAtCreate: anchorCr,
            entryVaultRate: group.vaultRate,
            discountPct: tier.discountPct,
            expiredAt: parsedPred.expiredAt,
            protocolNonce: protocolNonce.toString(),
            status: 'prepared',
            createdAt: stepNowMs,
            updatedAt: stepNowMs,
            cancelRequestedAt: null,
            error: null,
          };
          // P1-D17（L092/L212/L216）：检查 insertKyberOrder 返回值，拒绝以重复 orderHash 重发并覆写既有 unknown/canceling 活单
          if (!host.store.insertKyberOrder(prepared)) {
            host.log(`跳过重复 Kyber orderHash ${prepared.orderHash.slice(0, 12)}…（库中已存在，拒绝覆盖原单）`);
            continue;
          }
          host.store.setMeta('kyber_channel_used', '1');
          insertedOrderHash = prepared.orderHash;

          const postSignal = anySignal([signal], 8_000);
          await host.kyber.postOrder({
            chainId: String(ETH_MAINNET_CHAIN_ID),
            makerAsset: signResp.order.makerAsset,
            takerAsset: signResp.order.takerAsset,
            maker: signResp.order.maker,
            receiver: signResp.order.receiver,
            makingAmount: signResp.order.makingAmount.toString(),
            takingAmount: signResp.order.takingAmount.toString(),
            feeConfig: signResp.order.feeConfig.toString(),
            salt: signResp.order.salt.toString(),
            makerAssetData: signResp.order.makerAssetData,
            takerAssetData: signResp.order.takerAssetData,
            getMakerAmount: signResp.order.getMakerAmount,
            getTakerAmount: signResp.order.getTakerAmount,
            predicate: signResp.order.predicate,
            interaction: signResp.order.interaction,
            expiredAt: parsedPred.expiredAt,
            signature,
          }, orderHash, postSignal);
          this.recordApiSuccess();
          const ackMs = host.now();
          host.store.recordKyberSubmissionResult({
            orderHash: orderHash.toLowerCase(),
            status: 'open',
            updatedAt: ackMs,
            error: null,
          });
          currentKyberOrders = host.store.listActiveKyberOrders(mode);
          kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, Math.floor(ackMs / 1000), commitOpts);
        } catch (err) {
          if (insertedOrderHash) {
            const failMs = host.now();
            const isExplicitReject = err instanceof KyberApiError && err.kind === 'rejected';
            host.store.recordKyberSubmissionResult({
              orderHash: insertedOrderHash,
              status: isExplicitReject ? 'rejected' : 'unknown',
              updatedAt: failMs,
              error: sanitizeExecError(err),
            });
            currentKyberOrders = host.store.listActiveKyberOrders(mode);
            kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, Math.floor(failMs / 1000), commitOpts);
          }
          this.recordApiFailure(host, err);
          host.log(`挂出 Kyber ${group.baseAsset} 第 ${idx} 档买单失败：${sanitizeExecError(err)}`);
        } finally {
          if (releaseL205Quota) {
            try { releaseL205Quota(); } catch { /* best effort */ }
          }
        }
      }
    }
  }

  /**
   * 增量扫描以太坊主网 DSLOProtocol.OrderFilled 与 OrderCanceled 日志，处理：
   * - Chunk-per-Fill（达到 Binance 对冲门槛立即独立建仓 + 2确认预对冲或终局对冲）；
   * - Dust Accumulator（碎单累加 + 立即对剩余挂单发起链上硬撤防粉尘攻击）；
   * - 2 确认预对冲单的重组监控（深重组自动 reduceOnly 回滚空单并停机告警）与 EIP-2935 finalized 终局升级 + remainingRaw 守恒核验。
   */
  async pollOrdersAndFills(
    host: KyberEngineHost,
    params: {
      cfg: ApyxExecConfig;
      effectiveHedgeRatio: number;
      strcLivePrice: number | null;
      strcRules: ApyxStrcRulesView | null;
      signal: AbortSignal;
    },
  ): Promise<{ filledCount: number; dustCancelTriggered: boolean; liveBuyFills: Array<{ blockNumber: number; makingAmountRaw: bigint }> }> {
    const { cfg, effectiveHedgeRatio, strcLivePrice, strcRules, signal } = params;
    const nowMs = host.now();
    const nowSec = Math.floor(nowMs / 1000);
    let filledCount = 0;
    let dustCancelTriggered = false;
    const liveBuyFills: Array<{ blockNumber: number; makingAmountRaw: bigint }> = [];

    // 会话模式只决定新挂单。历史观察单在本地过期，历史实盘风险在停止或观察期间也须按链上成交继续对账。
    for (const order of host.store.listActiveKyberOrders('observe')) {
      if (nowSec > order.expiredAt) {
        host.store.updateKyberOrder({ ...order, status: 'expired', updatedAt: nowMs, error: null });
      }
    }
    // 碎单在 2 确认时入桶，晋升终局后不会再经过入桶时的合仓判断：每拍对成员已全部终局的碎单桶重新判断合仓并对冲。
    await this.mergeFinalizedDustBuckets(host, { cfg, effectiveHedgeRatio, strcLivePrice, strcRules, signal });
    if (signal.aborted) return { filledCount: 0, dustCancelTriggered: false, liveBuyFills };

    const activeOrders = host.store.listActiveKyberOrders('live');
    const attentionOrders = host.store.listLiveAttentionKyberOrders()
      .filter(order => isLiveKyberOrderInVault(order, host.getVaultAddress()) && !host.store.getMeta(kyberOrderConflictKey(order.orderHash)));
    const provisionalFills = host.store.listProvisionalKyberFillEvents();
    if (activeOrders.length === 0 && provisionalFills.length === 0 && attentionOrders.length === 0) {
      return { filledCount: 0, dustCancelTriggered: false, liveBuyFills };
    }

    const rpc = host.createRpc(signal);
    if (!rpc) return { filledCount: 0, dustCancelTriggered: false, liveBuyFills };

    let latestBlock: ReturnType<typeof parseApyxBlockHeader>;
    let finalizedBlock: ReturnType<typeof parseApyxBlockHeader>;
    try {
      // P2-43（L223）：同批原子读取 eth_chainId + latest + finalized 并强校验主网 chainId === 1n
      const [chainReply, latestReply, finalizedReply] = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
        { method: 'eth_getBlockByNumber', params: ['finalized', false] },
      ]);
      if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) {
        throw new Error('RPC 链编号非以太坊主网（1）');
      }
      if (!latestReply?.ok || !finalizedReply?.ok) {
        throw (latestReply && !latestReply.ok ? latestReply.error : (!finalizedReply?.ok ? finalizedReply?.error : null))
          ?? new Error('节点未返回 latest 或 finalized 区块头');
      }
      latestBlock = parseApyxBlockHeader(latestReply.result);
      finalizedBlock = parseApyxBlockHeader(finalizedReply.result);
    } catch (err) {
      host.log(`Kyber 轮询读取区块头失败：${sanitizeExecError(err)}`);
      return { filledCount: 0, dustCancelTriggered: false, liveBuyFills };
    }

    // 1) 从最早未结订单起连续读取成交和撤单。旧版单一高度不能证明中断前已经完整扫过。
    if (latestBlock.number < finalizedBlock.number || latestBlock.timestamp < finalizedBlock.timestamp
      || (latestBlock.number === finalizedBlock.number && latestBlock.hash !== finalizedBlock.hash)
      || (latestBlock.number === finalizedBlock.number + 1 && latestBlock.parentHash !== null && latestBlock.parentHash !== finalizedBlock.hash)) {
      host.log('Kyber latest 与 finalized 区块不一致，等待节点同步');
      return { filledCount, dustCancelTriggered, liveBuyFills };
    }
    const trackedByHash = new Map([...activeOrders, ...attentionOrders].map(order => [order.orderHash.toLowerCase(), order]));
    for (const fill of provisionalFills) {
      if (trackedByHash.has(fill.orderHash)) continue;
      const order = host.store.getKyberOrder(fill.orderHash);
      if (order) trackedByHash.set(order.orderHash.toLowerCase(), order);
    }
    // 主网金库限制 expiry <= validFrom + maxOrderDuration，兼容本机时钟偏差及长期停机。
    const orderSinceSec = (order: ApyxKyberOrderRecord) =>
      Math.max(0, Math.min(Math.floor(order.createdAt / 1000), order.expiredAt - VAULT_MAX_ORDER_DURATION_SEC));
    let sinceSec = latestBlock.timestamp;
    for (const order of trackedByHash.values()) {
      sinceSec = Math.min(sinceSec, orderSinceSec(order));
    }
    // 主网每个 12 秒时隙至多有一个块；遗漏时隙只会使这个下界更早。
    const lookback = Math.max(64, Math.ceil((latestBlock.timestamp - sinceSec) / 12));
    let firstBlock = Math.max(0, latestBlock.number - lookback);
    for (const fill of provisionalFills) firstBlock = Math.min(firstBlock, fill.blockNumber);
    for (const order of host.store.listRecentKyberOrders(60, 'live')) {
      if (order.status === 'attention') continue;
      trackedByHash.set(order.orderHash.toLowerCase(), order);
    }

    // 旧游标可能在原单已转 attention、未参与扫描期间前进，不能作为该单完整覆盖的依据。
    const attention = attentionOrders.map(order => order.orderHash);
    let cursor = { version: 2, sinceSec, finalized: Math.min(firstBlock, finalizedBlock.number) - 1,
      observed: firstBlock - 1, expiryAfter: '', attention };
    try {
      const saved = JSON.parse(host.store.getMeta(KYBER_FILL_SCAN_CURSOR_KEY) ?? 'null') as typeof cursor | null;
      if (saved?.version === 2 && Number.isSafeInteger(saved.sinceSec) && saved.sinceSec >= 0 && saved.sinceSec <= sinceSec
        && Number.isSafeInteger(saved.finalized) && saved.finalized >= -1 && saved.finalized <= finalizedBlock.number
        && Number.isSafeInteger(saved.observed) && saved.observed >= saved.finalized && saved.observed <= latestBlock.number
        && firstBlock <= saved.observed + 1 && typeof saved.expiryAfter === 'string'
        && attention.every(hash => Array.isArray(saved.attention) && saved.attention.includes(hash))) {
        cursor = { ...saved, attention };
      }
    } catch { /* 不完整的游标按未结订单重新定位 */ }
    const saveCursor = () => host.store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, JSON.stringify(cursor));

    let rescans = restoreCancelRescans(host.store);
    const rescanOrders = new Set(rescans.map(task => task.orderHash));
    const saveRescans = (rows: KyberCancelRescan[]) => host.store.setMeta(KYBER_CANCEL_RESCANS_KEY, rows.length ? JSON.stringify(rows) : null);
    const finishRescanChunk = (task: KyberCancelRescan, nextBlock: number) => {
      const remaining = rescans.filter(row => row.orderHash !== task.orderHash);
      if (nextBlock <= task.endBlock) remaining.push({ ...task, nextBlock });
      host.store.tx(() => {
        if (nextBlock > task.endBlock) {
          if (!task.attention) {
            host.store.setMeta(cancelRescanProofKey(task.orderHash), task.blockHash);
          } else if (task.forMissingCancel) {
            // P0-5 + #90 P2-2：仅当观测到 remainingRaw===1n 缺撤单证据发起的完整补扫结束时落盘有界终局证明，避免历史普通补扫污染后续硬撤核验
            host.store.setMeta(fullRescanProofKey(task.orderHash), `${task.endBlock}:${task.blockHash}`);
          }
        }
        saveRescans(remaining);
      });
      rescans = remaining;
      if (nextBlock > task.endBlock) rescanOrders.delete(task.orderHash);
    };
    const enqueueRescan = (
      order: ApyxKyberOrderRecord,
      block: FinalityBlockHeader,
      includeCancels: boolean,
      options?: { forMissingCancel?: boolean },
    ) => {
      if (signal.aborted || rescanOrders.has(order.orderHash) || !isLiveKyberOrderInVault(order, host.getVaultAddress())) return;
      // 按规范块时间回到原单有效期起点。待核单可能同时缺成交和撤单，按原单只排一次。
      const span = Math.max(KYBER_SCAN_REORG_OVERLAP_BLOCKS, Math.ceil((block.timestamp - orderSinceSec(order)) / 12));
      const next = [...rescans, {
        orderHash: order.orderHash,
        blockHash: block.hash,
        attention: includeCancels,
        ...(options?.forMissingCancel ? { forMissingCancel: true } : {}),
        nextBlock: Math.max(0, block.number - span),
        endBlock: block.number,
      }];
      saveRescans(next);
      rescans = next;
      rescanOrders.add(order.orderHash);
    };
    const checkCancelMismatch = async (order: ApyxKyberOrderRecord, evidence: KyberCancelMismatch,
      fill?: { txHash: string; logIndex: number; positionId: string | null }) => {
      if (signal.aborted || rescanOrders.has(order.orderHash)) return;
      if (host.store.getMeta(cancelRescanProofKey(order.orderHash)) === evidence.blockHash) {
        const reason = `Kyber 挂单 ${order.orderHash.slice(0, 12)}… 已补扫订单有效期，${evidence.reason}，保留对冲并停机待核`;
        if (order.status !== 'attention' || order.error !== reason) {
          await this.handleConservationMismatch(host, order.orderHash, fill?.txHash ?? null, fill?.logIndex ?? null, fill?.positionId ?? null, reason);
        }
        return;
      }
      const block = evidence.blockNumber === finalizedBlock.number ? finalizedBlock : parseApyxBlockHeader(
        await rpc.request('eth_getBlockByNumber', [`0x${evidence.blockNumber.toString(16)}`, false]));
      if (signal.aborted || block.number !== evidence.blockNumber || block.hash !== evidence.blockHash) return;
      enqueueRescan(order, block, false);
    };

    // 未最终确认的扫描进度独立保存。重组后，所有新获最终确认的高度都会在最终区间再读一次。
    const finalizedStart = Math.max(0, cursor.finalized + 1 - KYBER_SCAN_REORG_OVERLAP_BLOCKS);
    const finalizedEnd = Math.min(finalizedBlock.number, finalizedStart + KYBER_SCAN_MAX_SPAN_BLOCKS - 1);
    const ranges = [{ start: finalizedStart, end: finalizedEnd }];
    const budgetLeft = KYBER_SCAN_MAX_SPAN_BLOCKS - (finalizedEnd - finalizedStart + 1);
    if (cfg.kyberProvisionalHedgeEnabled && finalizedEnd === finalizedBlock.number && budgetLeft > 0) {
      const start = Math.max(finalizedEnd + 1, cursor.observed + 1 - KYBER_SCAN_REORG_OVERLAP_BLOCKS);
      const end = Math.min(latestBlock.number, start + budgetLeft - 1);
      if (start === finalizedEnd + 1) ranges[0]!.end = end;
      else if (start <= end) ranges.push({ start, end });
    }
    const eligibleRescans = rescans
      .filter(task => task.endBlock <= finalizedBlock.number)
      .sort((a, b) => Number(Boolean(a.attention)) - Number(Boolean(b.attention)))
      .slice(0, 4);
    const chunks: { fromBlock: number; toBlock: number; rescan?: KyberCancelRescan }[] = [];
    // P2-43：单次 eth_getLogs 严格不超过 50 块，每个补扫任务每拍最多连续推进 2 片（100 块）保持原有收敛速度
    for (const rescan of eligibleRescans) {
      for (let step = 0; step < 2; step++) {
        const fromBlock = rescan.nextBlock + step * KYBER_SCAN_CHUNK_BLOCKS;
        if (fromBlock > rescan.endBlock) break;
        chunks.push({ fromBlock, toBlock: Math.min(rescan.endBlock, fromBlock + KYBER_SCAN_CHUNK_BLOCKS - 1), rescan });
      }
    }
    for (const range of ranges) {
      for (let fromBlock = range.start; fromBlock <= range.end; fromBlock += KYBER_SCAN_CHUNK_BLOCKS) {
        chunks.push({ fromBlock, toBlock: Math.min(range.end, fromBlock + KYBER_SCAN_CHUNK_BLOCKS - 1) });
      }
    }

    let scanCoversFinalized = false;
    let discoveredOlderOrder = false;
    // P2-43（L093）：eth_getLogs 遇区间限流/超限支持有界二分拆片，避免单次区间错误直接卡死整个扫描游标
    const chunkQueue = [...chunks];
    let splitBudget = 16;
    while (chunkQueue.length > 0) {
      if (signal.aborted) break;
      const item = chunkQueue.shift()!;
      const { fromBlock, toBlock, rescan } = item;
      let rawLogs: unknown;
      try {
        rawLogs = await rpc.request('eth_getLogs', [{
          address: KYBER_DSLO_LOWER,
          topics: rescan && !rescan.attention ? [KYBER_ORDER_FILLED_TOPIC, null, rescan.orderHash] : [[KYBER_ORDER_FILLED_TOPIC, KYBER_ORDER_CANCELED_TOPIC]],
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
        }]);
      } catch (err) {
        if (!signal.aborted && toBlock > fromBlock && splitBudget > 0) {
          splitBudget -= 1;
          const mid = fromBlock + Math.floor((toBlock - fromBlock) / 2);
          chunkQueue.unshift(
            { fromBlock, toBlock: mid, rescan },
            { fromBlock: mid + 1, toBlock, rescan },
          );
          continue;
        }
        if (!signal.aborted) host.log(`读取 Kyber 区块 ${fromBlock}–${toBlock} 日志失败：${sanitizeExecError(err)}`);
        if (rescan && !signal.aborted) {
          finishRescanChunk(rescan, fromBlock);
          for (let qi = chunkQueue.length - 1; qi >= 0; qi--) {
            if (chunkQueue[qi]!.rescan?.orderHash === rescan.orderHash) chunkQueue.splice(qi, 1);
          }
          continue;
        }
        break;
      }
      try {
        signal.throwIfAborted();
        if (!Array.isArray(rawLogs)) throw new Error('eth_getLogs 未返回日志数组');
        const fills = [];
        const cancels = [];
        for (const raw of rawLogs as RawRpcLogLike[]) {
          if (raw?.topics?.[0]?.toLowerCase() === KYBER_ORDER_CANCELED_TOPIC) {
            if (rescan && !rescan.attention) throw new Error('订单成交补扫返回了其他事件');
            const event = decodeKyberCancelLog(raw);
            if (!event || event.blockNumber < fromBlock || event.blockNumber > toBlock) throw new Error('撤单日志与查询区间不符');
            if (!rescan || event.orderHash === rescan.orderHash) cancels.push(event);
          } else {
            const event = decodeKyberOrderFilledLog(raw);
            if (!event || event.blockNumber < fromBlock || event.blockNumber > toBlock || event.makingAmount <= 0n || event.takingAmount <= 0n
              || (rescan && !rescan.attention && event.orderHash !== rescan.orderHash)) {
              throw new Error('成交日志的区块或数量无效');
            }
            if (!rescan || event.orderHash === rescan.orderHash) fills.push(event);
          }
        }

        const dustCancelOrders = new Set<string>();
        fills.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        // 终笔可能先于早期成交到达，甚至尚未达到预对冲确认数。先按单持久化禁撤提示，再处理本批任何成交。
        for (const event of fills) {
          if (event.remainingMakerAmount !== 0n) continue;
          const order = trackedByHash.get(event.orderHash.toLowerCase());
          if (!order || !isTrackingKyberStatus(order.status) || !isLiveKyberOrderInVault(order, host.getVaultAddress())) continue;
          const key = zeroRemainderGapKey(order.orderHash);
          const hint = `${event.blockNumber}:${event.blockHash}`;
          if (host.store.getMeta(key) !== hint) host.store.setMeta(key, hint);
        }
        for (const decoded of fills) {
          signal.throwIfAborted();
          const order = trackedByHash.get(decoded.orderHash.toLowerCase());
          if (!order) continue;

          const logBlockNum = decoded.blockNumber;
          const logIndex = decoded.logIndex;
          const confirmations = Math.max(0, latestBlock.number - logBlockNum + 1);
          const atOrBelowFinalized = logBlockNum <= finalizedBlock.number;

          if (!atOrBelowFinalized && (!cfg.kyberProvisionalHedgeEnabled || confirmations < host.provisionalConfirmations)) {
            continue;
          }
          const existing = host.store.getKyberFillEvent(decoded.txHash, logIndex);
          if (existing && existing.orderHash !== order.orderHash) {
            host.store.setMeta(kyberFillBlockKey(existing.orderHash, decoded.txHash), String(logBlockNum));
            if (atOrBelowFinalized) {
              const hash = await verifyKyberBlockFinalized(rpc, logBlockNum, finalizedBlock, this.finalityProgress);
              signal.throwIfAborted();
              if (hash === decoded.blockHash) await this.holdCrossOrderFill(host, decoded);
            }
            continue;
          }
          if (existing?.blockHash === decoded.blockHash || host.store.getMeta(kyberOrderConflictKey(order.orderHash))) continue;
          const previous = existing?.orderHash === order.orderHash ? [existing] : host.store.listKyberFillEventsByOrder(order.orderHash);
          if (previous.some(fill => fill.state !== 'reorg_reverted' && fill.orderHash === order.orderHash
            && fill.txHash === decoded.txHash && fill.blockHash !== decoded.blockHash)) {
            // 同笔交易重入新块时 logIndex 也可能改变，留给终局对账迁移原持仓。
            host.store.setMeta(kyberFillBlockKey(order.orderHash, decoded.txHash), String(logBlockNum));
            continue;
          }
          if (existing) continue;
          // 迟到成交可能来自本拍起点以前的历史订单。下拍将按刚入账的待核成交回补完整有效期。
          if (orderSinceSec(order) < cursor.sinceSec) discoveredOlderOrder = true;
          host.store.setMeta(fullRescanProofKey(order.orderHash), null);

          const orderFeeUnits = unpackKyberFeeConfig(BigInt(order.feeConfig)).feeUnits;
          const feeRaw = computeKyberMakerFeeRaw(decoded.makingAmount, orderFeeUnits);
          const fillUsdc = scaleBigInt(decoded.makingAmount, APYX_DECIMALS.usdc, 4);
          const baseDecimals = baseTokenDecimalsFor(order.baseAsset);
          const fillBase = scaleBigInt(decoded.takingAmount, baseDecimals, 6);
          const fillPrice = fillBase > 0 ? fillUsdc / fillBase : order.limitPriceUsd;

          // 判断单笔成交是否满足 Binance STRCUSDT 最小对冲量门槛
          let hedgeable = true;
          if (strcRules && strcLivePrice && strcLivePrice > 0) {
            const chk = host.hedger.checkTierHedgeable({
              baseAsset: order.baseAsset,
              apyVaultRate: order.entryVaultRate,
              amountUsdc: fillUsdc,
              limitPriceUsd: fillPrice,
              anchorCr: order.anchorCrAtCreate,
              hedgeRatio: effectiveHedgeRatio,
              strcRefPrice: strcLivePrice.toFixed(4),
              rules: strcRules,
            });
            hedgeable = chk.ok;
          } else if (fillUsdc < 10) {
            hedgeable = false;
          }

          // P1-1：严禁仅凭 logBlockNum <= finalizedBlock.number 跳过 EIP-2935 终局证明。
          // 统一先以 provisional=true 入库对冲，随后本拍 Step 2 立即执行 EIP-2935 祖先证明 + remainingRaw 守恒后晋升为 finalized。
          const claimNow = host.now();
          if (hedgeable) {
            const posId = `kyb-${randomUUID().slice(0, 12)}`;
            const claimed = host.store.claimKyberFillAndOpenPosition({
              orderHash: order.orderHash,
              txHash: decoded.txHash,
              logIndex,
              makingAmountRaw: decoded.makingAmount.toString(),
              takingAmountRaw: decoded.takingAmount.toString(),
              feeAmountRaw: feeRaw.toString(),
              blockNumber: logBlockNum,
              blockHash: decoded.blockHash,
              confirmations,
              provisional: true,
              positionId: posId,
              hedgeRatio: effectiveHedgeRatio,
              updatedAt: claimNow,
            });
            if (claimed) {
              filledCount += 1;
              liveBuyFills.push({ blockNumber: logBlockNum, makingAmountRaw: decoded.makingAmount });
              if (cfg.kyberProvisionalHedgeEnabled) await this.hedgeFill(host, cfg, signal, claimed.position.id, decoded, true);
            }
          } else {
            // P1-D18（L224）：碎单在 Step 1 统一仅入桶（dust_accumulated），待 Step 2 EIP-2935 将桶内全部成员晋升 finalized 后再由 mergeFinalizedDustBuckets 原子合仓对冲
            const dustRes = host.store.accumulateKyberDustAndMaybeOpenPosition({
              orderHash: order.orderHash,
              txHash: decoded.txHash,
              logIndex,
              makingAmountRaw: decoded.makingAmount.toString(),
              takingAmountRaw: decoded.takingAmount.toString(),
              feeAmountRaw: feeRaw.toString(),
              blockNumber: logBlockNum,
              blockHash: decoded.blockHash,
              confirmations,
              updatedAt: claimNow,
            });
            if (dustRes) {
              filledCount += 1;
              liveBuyFills.push({ blockNumber: logBlockNum, makingAmountRaw: decoded.makingAmount });
              if (hasCancelableRemainder(dustRes.order, host) && nowSec < dustRes.order.expiredAt) {
                dustCancelOrders.add(dustRes.order.orderHash);
              }
            }
          }
        }

        // 同批后续成交可能已补满第一笔碎单，不得据旧余量触发整个金库撤单。
        const dustTargets = [...dustCancelOrders].map(hash => host.store.getKyberOrder(hash))
          .filter((o): o is ApyxKyberOrderRecord => hasCancelableRemainder(o, host) && host.now() < o.expiredAt * 1000);
        if (dustTargets.length > 0) {
          signal.throwIfAborted();
          dustCancelTriggered = true;
          await this.cancelOrderBatch(
            { ...host, getMode: () => 'live' },
            dustTargets,
            'Kyber 挂单遭遇碎单部分成交，立即链上硬撤剩余挂单防粉尘攻击',
            signal,
            { urgentGas: true },
          );
        }

        signal.throwIfAborted();
        for (const event of cancels) {
          const owner = trackedByHash.get(event.orderHash)?.owner.toLowerCase();
          if (event.blockNumber <= finalizedBlock.number && owner === event.owner) {
            host.store.setMeta(kyberCancelBlockKey(event.orderHash), String(event.blockNumber));
            host.store.setMeta(fullRescanProofKey(event.orderHash), null);
          }
        }
        if (rescan) {
          finishRescanChunk(rescan, toBlock + 1);
          continue;
        }
        const finalThrough = Math.max(cursor.finalized, Math.min(toBlock, finalizedBlock.number));
        const confirmedHeight = Math.max(finalizedBlock.number, latestBlock.number - host.provisionalConfirmations + 1);
        const observedThrough = Math.max(cursor.observed, Math.min(toBlock, confirmedHeight));
        if (finalThrough !== cursor.finalized || observedThrough !== cursor.observed) {
          cursor.finalized = finalThrough;
          cursor.observed = observedThrough;
          saveCursor();
        }
        if (fromBlock <= finalizedBlock.number && toBlock >= finalizedBlock.number) scanCoversFinalized = true;
      } catch (err) {
        if (!signal.aborted) host.log(`读取 Kyber 区块 ${fromBlock}–${toBlock} 日志失败：${sanitizeExecError(err)}`);
        if (rescan && !signal.aborted) {
          finishRescanChunk(rescan, fromBlock);
          for (let qi = chunkQueue.length - 1; qi >= 0; qi--) {
            if (chunkQueue[qi]!.rescan?.orderHash === rescan.orderHash) chunkQueue.splice(qi, 1);
          }
          continue;
        }
        break;
      }
    }

    if (discoveredOlderOrder) scanCoversFinalized = false;

    // 2) 2 确认预对冲单的重组监控与 EIP-2935 finalized 终局证明 + remainingRaw 守恒核验
    const pendingFills = host.store.listProvisionalKyberFillEvents();
    const orderProofs = new Map<string, ReturnType<ApyxKyberChannel['proveOrderFills']>>();
    const receipts = new Map<string, Promise<KyberMinedReceipt | null | undefined>>();
    const readReceipt = (txHash: string) => {
      let receipt = receipts.get(txHash);
      if (!receipt) {
        receipt = rpc.request('eth_getTransactionReceipt', [txHash]) as Promise<KyberMinedReceipt | null | undefined>;
        receipts.set(txHash, receipt);
      }
      return receipt;
    };
    for (const fill of pendingFills) {
      if (signal.aborted) break;
      const order = host.store.getKyberOrder(fill.orderHash);
      if (!order || (order.status === 'attention' && host.store.getMeta(kyberOrderConflictKey(order.orderHash)))) continue;

      if (fill.blockNumber <= finalizedBlock.number) {
        if (!scanCoversFinalized) continue;
        try {
          let proof = orderProofs.get(order.orderHash);
          if (!proof) {
            proof = this.proveOrderFills(host, rpc, order, finalizedBlock, latestBlock.number, readReceipt, signal);
            orderProofs.set(order.orderHash, proof);
          }
          const { verified, localFills } = await proof;
          if (signal.aborted) break;
          const sameTx = verified.canonicalFills.filter(cf => cf.txHash === fill.txHash);
          const original = sameTx.find(cf => cf.blockHash === fill.blockHash && cf.logIndex === fill.logIndex);
          const moved = sameTx.length === 1 && localFills.filter(f => f.txHash === fill.txHash).length === 1
            && sameTx[0]!.blockHash !== fill.blockHash ? sameTx[0] : undefined;
          const match = original ?? moved;
          const hintKey = kyberFillBlockKey(order.orderHash, fill.txHash);
          const exactAmounts = match && match.makingAmount === BigInt(fill.makingAmountRaw)
            && match.takingAmount === BigInt(fill.takingAmountRaw);
          const gapKey = zeroRemainderGapKey(order.orderHash);
          const zeroGap = host.store.getMeta(gapKey) !== null;
          const shortOfTerminal = zeroGap && BigInt(order.filledMakingRaw) < BigInt(order.makingAmountRaw);
          // 规范块缺撤单证明本身也是不守恒。先排专用补扫，防止孤块零尾笔或待核状态反复抢占它。
          if (verified.awaitingCancelEvidence && (exactAmounts || shortOfTerminal || order.status === 'attention')) {
            if (rescanOrders.has(order.orderHash)) continue;
            const rescanProof = parseFullRescanProof(host.store.getMeta(fullRescanProofKey(order.orderHash)));
            if (!rescanProof || rescanProof.endBlock > finalizedBlock.number) {
              enqueueRescan(order, finalizedBlock, true, { forMissingCancel: true });
            } else if (order.status !== 'attention') {
              const reason = `Kyber 挂单 ${order.orderHash.slice(0, 12)}… 已补扫至最终块 #${rescanProof.endBlock}，链上 remainingRaw=1 但已核成交 ${verified.totalMakingRaw}/${order.makingAmountRaw} 且无规范撤单证据（疑似漏扫真实成交），保留对冲并停机待核`;
              await this.handleConservationMismatch(host, order.orderHash, fill.txHash, fill.logIndex, fill.positionId, reason);
            }
            continue;
          }
          if (verified.cancelMismatch) {
            await checkCancelMismatch(order, verified.cancelMismatch, fill);
            continue;
          }
          if ((order.status === 'attention' || shortOfTerminal) && (!verified.conservationOk
            || verified.totalMakingRaw > BigInt(order.filledMakingRaw))) {
            // 本单还有未终局成交时到期分支不会接手，须在这里补扫重叠窗口以外的旧块。
            enqueueRescan(order, finalizedBlock, true);
            continue;
          }
          if (exactAmounts && verified.conservationOk) {
            if (await this.holdCrossOrderFill(host, match)) continue;
            if (!host.store.promoteKyberProvisionalFill(fill.txHash, fill.logIndex, host.now(), match)) continue;
            if (zeroGap && verified.terminalOnchain && verified.totalMakingRaw === BigInt(order.filledMakingRaw)
              && !host.store.hasProvisionalKyberFillForOrder(order.orderHash)) host.store.setMeta(gapKey, null);
            if (host.store.getMeta(hintKey) !== null) host.store.setMeta(hintKey, null);
            if (fill.positionId) await this.hedgeFill(host, cfg, signal, fill.positionId, match, false);
          } else if (sameTx.length === 0) {
            // 同一个块哈希不能有两份不同的回执。索引缺项只能重读，不能据此平掉保护仓位。
            if (verified.blockHashes.get(fill.blockNumber) === fill.blockHash) continue;
            // proveOrderFills 已在整单守恒前补查原交易的重入位置与规范回执。
            if (finalizedBlock.timestamp <= order.expiredAt + 60 || !verified.conservationOk) continue;
            const reason = `Kyber 预对冲成交（${fill.txHash.slice(0, 12)}…#${fill.logIndex}）在主网 finalized 规范块中不存在（发生重组回滚）`;
            await this.handleReorgOrMismatch(host, fill.txHash, fill.logIndex, fill.positionId, reason, cfg, signal);
          } else {
            const reason = `Kyber 规范成交与本地账本不一致，保留 STRC 对冲待核：${verified.conservationError ?? '成交金额或日志归属不一致'}`;
            await this.handleConservationMismatch(host, order.orderHash, fill.txHash, fill.logIndex, fill.positionId, reason);
          }
        } catch (err) {
          if (err instanceof FinalityProofPending) continue;
          host.log(`Kyber 终局核验暂遇 RPC 异常（${fill.txHash.slice(0, 12)}…）：${sanitizeExecError(err)}`);
        }
      }
    }

    // P1-D18（L224）：Step 2 EIP-2935 验真将碎单成员晋升 finalized 后，立即对成员全部终局的碎单桶合仓并对冲
    if (!signal.aborted) {
      await this.mergeFinalizedDustBuckets(host, { cfg, effectiveHedgeRatio, strcLivePrice, strcRules, signal });
    }

    // 3) 到期只结束未来可成交的部分；先等成交扫描追平最终块，并核清已有预对冲及碎单。
    if (!scanCoversFinalized || signal.aborted) return { filledCount, dustCancelTriggered, liveBuyFills };
    // 未够确认数的终笔可能已重组。须由规范祖先和最终块的协议余量共同证明，才能恢复撤单。
    for (const order of activeOrders) {
      const key = zeroRemainderGapKey(order.orderHash);
      const hint = host.store.getMeta(key);
      if (!hint || host.store.hasProvisionalKyberFillForOrder(order.orderHash)) continue;
      const [height, hash] = hint.split(':');
      if (!hash || !Number.isSafeInteger(Number(height)) || Number(height) > finalizedBlock.number) continue;
      try {
        const canonical = await verifyKyberBlockFinalized(rpc, Number(height), finalizedBlock, this.finalityProgress);
        if (signal.aborted) break;
        if (canonical === hash) {
          enqueueRescan(order, finalizedBlock, true);
          continue;
        }
        const rem = await readKyberRemainingRawAtBlock(rpc, order.orderHash as Hex, finalizedBlock.hash as Hex);
        const current = host.store.getKyberOrder(order.orderHash);
        if (signal.aborted || host.store.getMeta(key) !== hint || !current || !isTrackingKyberStatus(current.status)
          || host.store.hasProvisionalKyberFillForOrder(order.orderHash)) continue;
        const filled = BigInt(current.filledMakingRaw);
        if ((rem === 0n && filled === 0n) || (rem > 1n && rem - 1n === BigInt(current.makingAmountRaw) - filled)) {
          host.store.setMeta(key, null);
        } else if (rem === 1n && filled < BigInt(current.makingAmountRaw) && finalizedBlock.timestamp > current.expiredAt + 60) {
          // 孤块尾笔已经消失，交给下方到期批次按原单核查撤前余量，保留禁撤提示直到证据完备。
          continue;
        } else enqueueRescan(current, finalizedBlock, true);
      } catch (err) {
        if (!signal.aborted) host.log(`核对 Kyber 尾笔余量提示失败：${sanitizeExecError(err)}`);
      }
    }
    const expiredOrders = [...host.store.listActiveKyberOrders('live'), ...host.store.listLiveAttentionKyberOrders()
      .filter(order => attention.includes(order.orderHash))]
      .filter(order => finalizedBlock.timestamp > order.expiredAt + 60)
      .sort((a, b) => a.orderHash.localeCompare(b.orderHash));
    const firstExpiry = Math.max(0, expiredOrders.findIndex(order => order.orderHash > cursor.expiryAfter));
    const expiryBatchSize = 8;
    for (let i = 0; i < Math.min(expiredOrders.length, expiryBatchSize); i++) {
      if (signal.aborted) break;
      const order = expiredOrders[(firstExpiry + i) % expiredOrders.length]!;
      if (expiredOrders.length > expiryBatchSize) cursor.expiryAfter = order.orderHash;
      if (rescanOrders.has(order.orderHash)) continue;
      try {
        const filledMaking = BigInt(order.filledMakingRaw);
        const totalMaking = BigInt(order.makingAmountRaw);
        const events = host.store.listKyberFillEventsByOrder(order.orderHash);
        if (events.some(fill => fill.state !== 'finalized' && fill.state !== 'reorg_reverted')) continue;
        const finalMaking = events.reduce((sum, fill) => fill.state === 'finalized' ? sum + BigInt(fill.makingAmountRaw) : sum, 0n);
        if (finalMaking !== filledMaking) continue;
        if (order.status === 'attention') {
          // 异常单须把每笔本地成交与锁定规范块的日志重新对应，数量和撤前余量都核清才解除原单。
          const { verified, localFills } = await this.proveOrderFills(host, rpc, order, finalizedBlock, latestBlock.number, readReceipt, signal);
          if (signal.aborted || !isLiveKyberOrderInVault(order, host.getVaultAddress())
            || host.store.getMeta(kyberOrderConflictKey(order.orderHash))) continue;
          if (verified.cancelMismatch) {
            await checkCancelMismatch(order, verified.cancelMismatch);
            continue;
          }
          if (verified.awaitingCancelEvidence) {
            const proof = parseFullRescanProof(host.store.getMeta(fullRescanProofKey(order.orderHash)));
            if (!proof || proof.endBlock > finalizedBlock.number) enqueueRescan(order, finalizedBlock, true, { forMissingCancel: true });
            continue;
          }
          if (!verified.conservationOk || (verified.remainingRawAtFinalized > 1n && filledMaking === 0n)
            || verified.totalMakingRaw !== filledMaking || verified.totalTakingRaw !== BigInt(order.filledTakingRaw)
            || verified.totalTakingRaw !== BigInt(order.accountedTakingRaw) || verified.canonicalFills.length !== localFills.length
            || !verified.canonicalFills.every(event => localFills.some(fill => fill.txHash === event.txHash
              && fill.logIndex === event.logIndex && fill.blockHash === event.blockHash && fill.blockNumber === event.blockNumber
              && BigInt(fill.makingAmountRaw) === event.makingAmount && BigInt(fill.takingAmountRaw) === event.takingAmount))) {
            enqueueRescan(order, finalizedBlock, true);
            continue;
          }
          const current = host.store.getKyberOrder(order.orderHash);
          if (current?.status !== 'attention' || current.updatedAt !== order.updatedAt || current.filledMakingRaw !== order.filledMakingRaw
            || current.filledTakingRaw !== order.filledTakingRaw || host.store.hasProvisionalKyberFillForOrder(order.orderHash)) continue;
          const status = verified.terminalOnchain ? (filledMaking === totalMaking ? 'filled' : 'canceled') : 'expired';
          if (host.store.archiveAttentionKyberOrder(order.orderHash, status, host.now()) && verified.terminalOnchain) {
            host.store.setMeta(zeroRemainderGapKey(order.orderHash), null);
          }
          continue;
        }
        const rem = await readKyberRemainingRawAtBlock(rpc, order.orderHash as Hex, finalizedBlock.hash.toLowerCase() as Hex);

        let nextStatus: 'expired' | 'filled' | 'canceled' | null = null;
        if (rem === 0n && filledMaking === 0n) {
          nextStatus = 'expired';
        } else if (rem === 1n && filledMaking === totalMaking) {
          nextStatus = 'filled';
        } else if (rem === 1n && filledMaking < totalMaking) {
          const candidate = host.store.getMeta(kyberCancelBlockKey(order.orderHash));
          const evidence = await readFinalizedKyberOrderCancel(rpc, order, finalizedBlock, candidate, this.finalityProgress);
          if (evidence.status === 'mismatch') {
            await checkCancelMismatch(order, evidence);
            continue;
          }
          if (evidence.status === 'confirmed') {
            host.store.setMeta(verifiedKyberCancelKey(order.orderHash), candidate ?? String(finalizedBlock.number));
            nextStatus = 'canceled';
          } else {
            // P0-5（L039/L093/L212）：rem===1n 且 filledMaking < totalMaking 缺规范撤单证据，先入队有界全量补扫，补扫后仍无证据则立即停机待核
            const rescanProof = parseFullRescanProof(host.store.getMeta(fullRescanProofKey(order.orderHash)));
            if (rescanProof && rescanProof.endBlock <= finalizedBlock.number) {
              const reason = `过期 Kyber 挂单 ${order.orderHash.slice(0, 12)}… 已补扫至最终块 #${rescanProof.endBlock}，链上 remainingRaw=1 但本地成交 ${filledMaking}/${totalMaking} 且无规范撤单证据（疑似漏扫真实成交），保留对冲并停机待核`;
              await this.handleConservationMismatch(host, order.orderHash, null, null, null, reason);
              continue;
            }
            enqueueRescan(order, finalizedBlock, true, { forMissingCancel: true });
            continue;
          }
        } else if (rem > 1n && filledMaking > 0n && rem - 1n === totalMaking - filledMaking) {
          nextStatus = 'expired';
        }

        const current = host.store.getKyberOrder(order.orderHash);
        if (signal.aborted || !current || !isTrackingKyberStatus(current.status) || current.filledMakingRaw !== order.filledMakingRaw) continue;
        if (!nextStatus) {
          const reason = `过期 Kyber 挂单 ${order.orderHash.slice(0, 12)}… 链上 remainingRaw=${rem} 与本地已记成交 making=${filledMaking}/${totalMaking} 不守恒（疑似漏扫真实成交），已拒绝静默归档并停机`;
          await this.handleConservationMismatch(host, order.orderHash, null, null, null, reason);
          continue;
        }
        host.store.updateKyberOrder({
          orderHash: order.orderHash,
          status: nextStatus,
          updatedAt: host.now(),
          cancelRequestedAt: current.cancelRequestedAt,
          error: null,
        });
      } catch (err) {
        if (!signal.aborted) host.log(`核对过期 Kyber 挂单 ${order.orderHash.slice(0, 12)}… 失败：${sanitizeExecError(err)}`);
      }
    }
    if (expiredOrders.length > expiryBatchSize) saveCursor();

    return { filledCount, dustCancelTriggered, liveBuyFills };
  }

  /**
   * 成员全部终局、来源一致且汇总达到 Binance 对冲门槛的碎单桶整桶开仓并按终局对冲。
   * 缺少 STRC 规则或现价时跳过，桶保持原状等待下一拍；开仓与清桶在同一事务内完成。
   */
  private async mergeFinalizedDustBuckets(
    host: KyberEngineHost,
    params: {
      cfg: ApyxExecConfig;
      effectiveHedgeRatio: number;
      strcLivePrice: number | null;
      strcRules: ApyxStrcRulesView | null;
      signal: AbortSignal;
    },
  ): Promise<number> {
    const { cfg, effectiveHedgeRatio, strcLivePrice, strcRules, signal } = params;
    const activeVault = host.getVaultAddress();
    const activeAccountKey = host.getBinanceAccountKey();
    if (!activeVault || !strcRules || strcLivePrice === null || !(strcLivePrice > 0)) return 0;
    let opened = 0;
    for (const dust of host.store.listKyberDust(activeVault)) {
      if (signal.aborted) break;
      const anchor = host.store.kyberDustBucketAnchor(dust.baseAsset, dust.walletAddress);
      if (!anchor || anchor.order.binanceAccountKey !== activeAccountKey) continue;
      const qtyRaw = BigInt(anchor.dust.accumulatedQtyRaw);
      const usdcRaw = BigInt(anchor.dust.accumulatedUsdcRaw);
      const combinedUsdc = scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 4);
      const combinedBase = scaleBigInt(qtyRaw, baseTokenDecimalsFor(anchor.order.baseAsset), 6);
      const avgPrice = combinedBase > 0 ? scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 6) / combinedBase : anchor.order.limitPriceUsd;
      const chk = host.hedger.checkTierHedgeable({
        baseAsset: anchor.order.baseAsset,
        apyVaultRate: anchor.order.entryVaultRate,
        amountUsdc: combinedUsdc,
        limitPriceUsd: avgPrice,
        anchorCr: anchor.order.anchorCrAtCreate,
        hedgeRatio: effectiveHedgeRatio,
        strcRefPrice: strcLivePrice.toFixed(4),
        rules: strcRules,
      });
      if (!chk.ok) continue;
      const position = host.store.openFinalizedKyberDustBucket({
        baseAsset: dust.baseAsset,
        owner: dust.walletAddress,
        positionId: `kyb-dust-${randomUUID().slice(0, 12)}`,
        hedgeRatio: effectiveHedgeRatio,
        updatedAt: host.now(),
      });
      if (!position) continue;
      opened += 1;
      host.log(`Kyber 碎单桶成员已全部终局，合仓 ${position.id}（${combinedUsdc.toFixed(2)} USDC）并发起 STRC 对冲`);
      await this.hedgeFill(host, cfg, signal, position.id, { txHash: position.sourceFillTxHash ?? '', logIndex: position.sourceFillLogIndex ?? 0 }, false);
    }
    return opened;
  }

  private async hedgeFill(host: KyberEngineHost, cfg: ApyxExecConfig, signal: AbortSignal, positionId: string,
    event: { txHash: string; logIndex: number }, provisional: boolean): Promise<void> {
    const pendingStatus = provisional ? 'provisional_hedging' : 'hedging';
    const position = host.store.getPosition(positionId);
    if (signal.aborted || !position || position.status !== pendingStatus
      || !kyberHedgeBindingMatches(position, host.getVaultAddress(), host.getBinanceAccountKey())) return;
    const outcome = await host.hedger.hedgePosition(positionId, cfg, signal, { provisional });
    if (!outcome.ok) return;
    host.store.tx(() => {
      if (provisional) host.store.markKyberFillProvisionalHedged(event.txHash, event.logIndex, host.now());
      const position = host.store.getPosition(positionId);
      if (position?.status === pendingStatus) {
        host.store.updatePosition({ ...position, status: provisional ? 'provisional_hedged' : 'hedged', updatedAt: host.now() });
      }
    });
  }

  private async proveOrderFills(host: KyberEngineHost, rpc: RpcClient, order: ApyxKyberOrderRecord, finalHeader: FinalityBlockHeader,
    latestHeight: number, readReceipt: (hash: string) => Promise<KyberMinedReceipt | null | undefined>, signal: AbortSignal) {
    const store = host.store;
    const localFills = store.listKyberFillEventsByOrder(order.orderHash).filter(f => f.state !== 'reorg_reverted');
    const heights = new Set(localFills.map(f => f.blockNumber).filter(n => n <= finalHeader.number));
    const displaced = new Map<string, KyberMinedReceipt | null>();
    for (const fill of localFills) {
      const hintKey = kyberFillBlockKey(order.orderHash, fill.txHash);
      const hint = store.getMeta(hintKey);
      if (hint !== null && /^\d+$/.test(hint) && Number(hint) <= finalHeader.number) heights.add(Number(hint));
      if (fill.state === 'finalized' || fill.blockNumber > finalHeader.number || displaced.has(fill.txHash)) continue;
      const canonical = await verifyKyberBlockFinalized(rpc, fill.blockNumber, finalHeader, this.finalityProgress);
      if (canonical === fill.blockHash) continue;
      // 先定位本单所有离链交易，再核对撤前余额。另一笔晚到的成交也会改变整单守恒。
      const row = await readReceipt(fill.txHash);
      signal.throwIfAborted();
      if (row === null) {
        if (hint !== null && Number(hint) > finalHeader.number) throw new FinalityProofPending('等待候选重入块最终确认');
        displaced.set(fill.txHash, null);
        continue;
      }
      if (row?.transactionHash?.toLowerCase() !== fill.txHash || !/^0x[0-9a-f]{64}$/i.test(row.blockHash ?? '')) {
        throw new FinalityProofPending('交易回执身份尚未核实');
      }
      const height = checkedBlockNumber(row.blockNumber);
      if (height > latestHeight) throw new FinalityProofPending('重入块超过本轮链头');
      if (hint !== String(height)) store.setMeta(hintKey, String(height));
      if (height > finalHeader.number) throw new FinalityProofPending('重入块尚未最终确认');
      heights.add(height);
      displaced.set(fill.txHash, row);
    }
    const verified = await verifyKyberOrderFinality(rpc, {
      orderHash: order.orderHash as Hex, makingAmountRaw: BigInt(order.makingAmountRaw),
      feeUnits: unpackKyberFeeConfig(BigInt(order.feeConfig)).feeUnits,
      candidateBlockNumbers: [...heights], finalHeader, progress: this.finalityProgress,
      cancelEvidence: { owner: order.owner, candidateHeight: store.getMeta(kyberCancelBlockKey(order.orderHash)) },
    });
    signal.throwIfAborted();
    for (const [txHash, row] of displaced) {
      const candidates = verified.canonicalFills.filter(event => event.txHash === txHash);
      if (row === null) {
        if (candidates.length) throw new FinalityProofPending('规范成交与暂缺回执待核对');
        continue;
      }
      const height = checkedBlockNumber(row.blockNumber);
      const hash = verified.blockHashes.get(height);
      const events = hash && confirmedKyberReceiptFills(row, txHash, hash, height);
      if (!events || await this.hasReceiptConflict(host, events)) throw new FinalityProofPending('完整规范回执或成交归属待核对');
      const own = events.filter(event => event.orderHash === order.orderHash);
      if (own.length !== candidates.length || !candidates.every(candidate => own.some(event => event.logIndex === candidate.logIndex
        && event.makingAmount === candidate.makingAmount && event.takingAmount === candidate.takingAmount
        && event.remainingMakerAmount === candidate.remainingMakerAmount))) throw new FinalityProofPending('回执与锁块成交尚不一致');
    }
    return { verified, localFills };
  }

  private async hasReceiptConflict(host: KyberEngineHost, events: KyberOrderFilledEvent[]): Promise<boolean> {
    let conflict = false;
    for (const event of events) {
      if (await this.holdCrossOrderFill(host, event)) conflict = true;
    }
    return conflict;
  }

  private async holdCrossOrderFill(host: KyberEngineHost, event: KyberOrderFilledEvent): Promise<boolean> {
    const { store } = host;
    const existing = store.getKyberFillEvent(event.txHash, event.logIndex);
    if (!existing || event.orderHash === existing.orderHash || !store.getKyberOrder(event.orderHash)) return false;
    const incident = `kyber_fill_conflict:${event.txHash}:${event.logIndex}:${event.blockHash}`;
    if (store.getMeta(incident)) return true;
    const reason = `Kyber 规范成交归属冲突：${event.txHash}#${event.logIndex} 在 ${event.blockHash} 归属 ${event.orderHash}`
      + `（支付 ${event.makingAmount}，买入 ${event.takingAmount}，原始单位），旧账归属 ${existing.orderHash}，保留对冲待核`;
    const updatedAt = host.now();
    store.tx(() => {
      store.setMeta(incident, event.orderHash);
      for (const orderHash of [existing.orderHash, event.orderHash]) {
        store.setMeta(kyberOrderConflictKey(orderHash), event.blockHash);
        const ids = new Set(store.listKyberFillEventsByOrder(orderHash).map(fill => fill.positionId));
        if (!ids.size) ids.add(null);
        for (const positionId of ids) store.markKyberConservationMismatch({ orderHash, positionId, txHash: event.txHash, logIndex: event.logIndex, reason, updatedAt });
      }
    });
    host.log(reason);
    host.onAlert?.('apyx-fault', reason);
    await host.triggerHalt(reason);
    return true;
  }

  private async handleConservationMismatch(
    host: KyberEngineHost,
    orderHash: string,
    txHash: string | null,
    logIndex: number | null,
    positionId: string | null,
    reason: string,
  ): Promise<void> {
    host.store.markKyberConservationMismatch({
      orderHash,
      txHash,
      logIndex,
      positionId,
      reason,
      updatedAt: host.now(),
    });
    host.log(reason);
    host.onAlert?.('apyx-fault', `【Apyx Kyber 守恒告警】${reason}`);
    await host.triggerHalt(reason);
  }

  private async handleReorgOrMismatch(
    host: KyberEngineHost,
    txHash: string,
    logIndex: number,
    positionId: string | null,
    reason: string,
    cfg: ApyxExecConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const reverted = host.store.revertKyberProvisionalReorg({
      txHash,
      logIndex,
      reason,
      updatedAt: host.now(),
    });
    if (!reverted) return;
    host.log(reason);
    host.onAlert?.('apyx-fault', `【Apyx Kyber 重组/守恒熔断】${reason}`);
    const position = positionId ? host.store.getPosition(positionId) : null;
    // 合并碎单的一笔回滚只影响部分敞口，无法用整仓平空接口安全撤回。
    if (positionId && position && kyberHedgeBindingMatches(position, host.getVaultAddress(), host.getBinanceAccountKey())
      && host.store.hasProvisionalReorgUnwind(position)) {
      try {
        await host.hedger.unwindShort(positionId, cfg, signal, { preferMaker: false, reorgUnwind: true });
      } catch (err) {
        host.log(`Kyber 重组回滚平清 STRC 空单失败（${positionId}）：${sanitizeExecError(err)}`);
      }
    }
    await host.triggerHalt(reason);
  }

  /**
   * 批量硬撤 KyberSwap DSLO 挂单（D3=A）：
   * - observe 模式直接本地标记 canceled；
   * - live v3 金库模式：<=8 笔走 cancelProtocolOrders(orders)，>8 笔或高 Gas 回退 O(1) advanceProtocolNonce()。
   */
  async cancelOrderBatch(
    host: KyberEngineHost,
    orders: readonly ApyxKyberOrderRecord[],
    reason: string,
    signal: AbortSignal,
    options: { urgentGas?: boolean; forceAdvanceNonce?: boolean; allowAdvanceNonceFallback?: boolean; keepCancelingOnFailure?: boolean; allowAfterTipReceipt?: boolean } = {},
  ): Promise<void> {
    if (orders.length === 0) return;
    const nowMs = host.now();
    if (host.getMode() === 'observe') {
      for (const order of orders) {
        if (order.mode !== 'observe') continue;
        host.store.updateKyberOrder({ ...order, status: 'canceled', updatedAt: nowMs, cancelRequestedAt: nowMs, error: reason });
      }
      return;
    }

    const vault = host.getVaultAddress();
    const targetOrders = orders.filter(order => isLiveKyberOrderInVault(order, vault))
      .map(order => host.store.getKyberOrder(order.orderHash))
      .filter((order): order is ApyxKyberOrderRecord => hasCancelableRemainder(order, host, options.forceAdvanceNonce === true)
        && (options.urgentGas || options.forceAdvanceNonce || !this.hasPendingCancel(host, order)));
    if (targetOrders.length === 0) return;

    const parsed: KyberDsloOrder[] = [];
    for (const o of targetOrders) {
      host.store.updateKyberOrder({
        orderHash: o.orderHash,
        status: 'canceling',
        updatedAt: nowMs,
        cancelRequestedAt: o.cancelRequestedAt,
        error: reason,
      });
      const obj = deserializeKyberOrder(o.orderJson);
      if (obj) parsed.push(obj);
    }

    const allowAdvanceFallback = options.allowAdvanceNonceFallback !== false;
    const useAdvanceNonce = Boolean(options.forceAdvanceNonce)
      || (allowAdvanceFallback && (targetOrders.length > KYBER_MAX_CANCEL_BATCH || parsed.length !== targetOrders.length));
    let actualAdvanceNonce = useAdvanceNonce;
    let sentHashes = new Set<string>();

    let res: KyberVaultTxResult;
    if (useAdvanceNonce) {
      res = await host.executeVaultOperatorTx({ kind: 'advance_kyber_nonce' }, {
        reason: `${reason}（O(1) advanceProtocolNonce 硬作废）`,
        signal,
        throwOnError: false,
        urgentGas: options.urgentGas ?? true,
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      });
    } else {
      const batchParsed = parsed.slice(0, KYBER_MAX_CANCEL_BATCH);
      if (batchParsed.length === 0) {
        res = { tx: null, errorCode: 'missing_order_json', error: 'Kyber 订单缺少有效链上结构（orderJson），无法逐单硬撤' };
      } else {
        sentHashes = new Set(batchParsed.map(o => computeKyberOrderDigest(o).toLowerCase()));
        res = await host.executeVaultOperatorTx({ kind: 'cancel_kyber_orders', orders: batchParsed }, {
          reason,
          signal,
          throwOnError: false,
          urgentGas: options.urgentGas ?? true,
          allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
        });
      }
      // P0-4（L222）+ #90 P2-1：若同 nonce 已有在途 cancel_kyber_orders 且新批不相交被拒，仅聚合当前 operator 最高 nonce 的同类在途撤单按并集覆盖
      if (!res.tx && res.errorCode === 'vault_tx_pending' && (options.urgentGas ?? true) && vault) {
        const opAddr = host.getOperatorAddress()?.toLowerCase() ?? null;
        const pendingForOp = opAddr
          ? host.store.listPendingVaultTxs(vault).filter(tx => lower(tx.operatorAddress) === opAddr)
          : [];
        const maxPendingNonce = pendingForOp.reduce((max, tx) => Math.max(max, tx.nonce), -1);
        const pendingHashes = new Set<string>();
        for (const tx of pendingForOp) {
          if (tx.kind === 'cancel_kyber_orders' && tx.nonce === maxPendingNonce) {
            for (const h of tx.orderUids) pendingHashes.add(h.toLowerCase());
          }
        }
        if (pendingHashes.size > 0) {
          const unionByHash = new Map<string, KyberDsloOrder>();
          let allDeserialized = true;
          for (const h of pendingHashes) {
            const rec = host.store.getKyberOrder(h);
            const obj = rec ? deserializeKyberOrder(rec.orderJson) : null;
            if (!obj) { allDeserialized = false; break; }
            unionByHash.set(h, obj);
          }
          for (const o of targetOrders) {
            const obj = deserializeKyberOrder(o.orderJson);
            const hashLower = o.orderHash.toLowerCase();
            if (obj) {
              if (!allowAdvanceFallback && !unionByHash.has(hashLower) && unionByHash.size >= KYBER_MAX_CANCEL_BATCH) continue;
              unionByHash.set(hashLower, obj);
            }
          }
          const unionCoversAnyTarget = targetOrders.some(o => unionByHash.has(o.orderHash.toLowerCase()));
          const unionDiffersFromAttempt = unionByHash.size !== sentHashes.size
            || [...unionByHash.keys()].some(h => !sentHashes.has(h));
          if (allDeserialized && unionByHash.size <= KYBER_MAX_CANCEL_BATCH && unionCoversAnyTarget && unionDiffersFromAttempt) {
            const unionOrders = [...unionByHash.values()];
            sentHashes = new Set(unionOrders.map(o => computeKyberOrderDigest(o).toLowerCase()));
            res = await host.executeVaultOperatorTx({ kind: 'cancel_kyber_orders', orders: unionOrders }, {
              reason: `${reason}（同 nonce 并集覆盖在途 Kyber 撤单）`,
              signal,
              throwOnError: false,
              urgentGas: true,
              allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
            });
          } else if (allowAdvanceFallback && (!allDeserialized || unionByHash.size > KYBER_MAX_CANCEL_BATCH)) {
            actualAdvanceNonce = true;
            sentHashes = new Set();
            res = await host.executeVaultOperatorTx({ kind: 'advance_kyber_nonce' }, {
              reason: `${reason}（同 nonce 撤单并集超批限或缺失结构，自动升级 advanceProtocolNonce）`,
              signal,
              throwOnError: false,
              urgentGas: true,
              allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
            });
          }
        }
      }
      if (!res.tx && allowAdvanceFallback && (res.errorCode === 'fee_too_high' || res.errorCode === 'gas_too_high' || res.errorCode === 'low_eth_gas')
        && targetOrders.some(order => hasCancelableRemainder(host.store.getKyberOrder(order.orderHash), host))) {
        host.log(`Kyber cancelProtocolOrders 因 ${res.errorCode} 受阻，自动回退 O(1) advanceProtocolNonce() 硬撤`);
        actualAdvanceNonce = true;
        sentHashes = new Set();
        res = await host.executeVaultOperatorTx({ kind: 'advance_kyber_nonce' }, {
          reason: `${reason}（高 Gas 自动回退 advanceProtocolNonce）`,
          signal,
          throwOnError: false,
          urgentGas: true,
          allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
        });
      }
    }

    if (res.tx && res.tx.status === 'sent' && res.broadcastOutcome !== 'unknown') {
      const ackMs = host.now();
      const targetHashes = new Set<string>();
      for (const o of targetOrders) {
        const hashLower = o.orderHash.toLowerCase();
        targetHashes.add(hashLower);
        // #90 P0-1（L095/L212/L222）：仅对实际送入链上交易（或 advanceProtocolNonce 全量覆盖）的订单写 cancelRequestedAt，
        // 超 8 单溢出与缺失有效 orderJson 的订单保持 cancelRequestedAt: null 待续批补撤或冷启动阻断。
        if (!actualAdvanceNonce && !sentHashes.has(hashLower)) continue;
        const cur = host.store.getKyberOrder(o.orderHash);
        if (!cur || !isTrackingKyberStatus(cur.status)) continue;
        host.store.updateKyberOrder({
          orderHash: cur.orderHash,
          status: 'canceling',
          updatedAt: ackMs,
          cancelRequestedAt: ackMs,
          error: reason,
        });
      }
      if (actualAdvanceNonce) {
        const ownerLower = lower(res.tx.vaultAddress);
        for (const active of host.store.listActiveKyberOrders('live')) {
          if (targetHashes.has(active.orderHash.toLowerCase())) continue;
          if (active.side !== 'buy' || !isLiveKyberOrderInVault(active, ownerLower)) continue;
          if (active.status !== 'canceling' || active.cancelRequestedAt === null) {
            host.store.updateKyberOrder({
              orderHash: active.orderHash,
              status: 'canceling',
              updatedAt: ackMs,
              cancelRequestedAt: ackMs,
              error: `${reason}（同金库 advanceProtocolNonce 覆盖）`,
            });
          }
        }
      }
      return;
    }

    if (res.broadcastOutcome === 'unknown') {
      // L213 / L220：广播结果未知时交易可能已在链上/内存池，绝不回滚 canceling，保持锁定等待回执对账
      const unkMs = host.now();
      const unkDetail = res.error ? sanitizeExecError(res.error) : '广播结果未知';
      const unkErr = `${reason}（链上硬撤广播结果未知，待回执对账：${unkDetail}）`;
      for (const o of targetOrders) {
        const cur = host.store.getKyberOrder(o.orderHash);
        if (!cur || !isTrackingKyberStatus(cur.status)) continue;
        host.store.updateKyberOrder({
          orderHash: cur.orderHash,
          status: 'canceling',
          updatedAt: unkMs,
          cancelRequestedAt: cur.cancelRequestedAt,
          error: unkErr,
        });
      }
      if (actualAdvanceNonce) {
        const ownerLower = lower(res.tx?.vaultAddress ?? host.getVaultAddress() ?? '');
        if (ownerLower) {
          const targetHashes = new Set(targetOrders.map(o => o.orderHash.toLowerCase()));
          for (const active of host.store.listActiveKyberOrders('live')) {
            if (targetHashes.has(active.orderHash.toLowerCase())) continue;
            if (active.side !== 'buy' || !isLiveKyberOrderInVault(active, ownerLower)) continue;
            if (isTrackingKyberStatus(active.status)) {
              host.store.updateKyberOrder({
                orderHash: active.orderHash,
                status: 'canceling',
                updatedAt: unkMs,
                cancelRequestedAt: active.cancelRequestedAt,
                error: `${unkErr}（同金库 advanceProtocolNonce 覆盖）`,
              });
            }
          }
        }
      }
      host.log(`Kyber 链上硬撤单广播结果未知（共 ${targetOrders.length} 笔，保持 canceling 待对账）：${unkDetail}`);
      if (unkMs - this.lastCancelFailAlertAt >= 60_000) {
        this.lastCancelFailAlertAt = unkMs;
        host.onAlert?.('apyx-fault', `【Apyx Kyber 链上撤单广播结果未知】${targetOrders.length} 笔挂单保持 canceling 待回执对账：${unkDetail}`);
      }
      return;
    }

    // 预检/发送前失败（如 vault_tx_pending、Gas 超限、RPC 不可达）或节点明确 rejected：
    // 常规改价撤单若无其他在途 Vault 撤单交易覆盖本单且未写入 cancelRequestedAt，统一回滚到 open / partial，避免频道永久卡死；
    // 停机或冷启动强制补撤（keepCancelingOnFailure=true）则保留 canceling 且 cancelRequestedAt=null 供后续重派，绝不回滚回 open。
    const failMs = host.now();
    const failDetail = res.error ? sanitizeExecError(res.error) : (res.errorCode ?? '交易未发出');
    const failMsg = `Kyber 链上硬撤失败（${reason}）：${failDetail}`;
    for (const o of targetOrders) {
      const cur = host.store.getKyberOrder(o.orderHash);
      if (!cur || cur.status !== 'canceling') continue;
      if (cur.cancelRequestedAt !== null || this.hasPendingCancel(host, cur)) continue;
      if (options.keepCancelingOnFailure) {
        host.store.updateKyberOrder({
          orderHash: cur.orderHash,
          status: 'canceling',
          updatedAt: failMs,
          cancelRequestedAt: null,
          error: failMsg,
        });
      } else {
        host.store.rollbackKyberCancelingOrder({
          orderHash: cur.orderHash,
          updatedAt: failMs,
          error: failMsg,
          requireUndelivered: true,
        });
      }
    }
    host.log(`${failMsg}（已回退未送达挂单状态，下拍按条件重评/重试）`);
    if (failMs - this.lastCancelFailAlertAt >= 60_000) {
      this.lastCancelFailAlertAt = failMs;
      host.onAlert?.('apyx-fault', `【Apyx Kyber 链上硬撤失败】${targetOrders.length} 笔未送达挂单已回退原状态待重试：${failDetail}`);
    }
  }
}
