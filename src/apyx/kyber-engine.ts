// Apyx KyberSwap DSLO 并行限价单引擎（支持 apxUSD/USDC + apyUSD/USDC 双标的，docs/apyx.md §13，R3）。
// 职责：
// - 与 CoW Swap 严格共享 maxTotalUsdc 预算与 Binance STRCUSDT L205 对冲通道；
// - 常规 35–80 bps 漂移采用 120–180s 短 TTL 0-Gas 自然到期接力；急跌 >=80 bps、STRC 熔断或碎单时走 v3 金库链上硬撤单；
// - 增量 eth_getLogs 扫描 DSLOProtocol.OrderFilled + FeeCollected，按 Chunk-per-Fill 增量开仓对冲与 Dust Accumulator 防粉尘攻击；
// - 支持 2 确认快轨预对冲、深重组自动 reduceOnly 平空回滚，以及 EIP-2935 finalized 终局 + remainingRaw 守恒核验。
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { FinalityProofPending } from '../chain-finality.ts';
import { lower, type Hex } from '../mev/codec.ts';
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
  type ApyxVaultTxRecord,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import type { ApyxExecStore } from './exec-store.ts';
import type { ApyxStrcHedger, ApyxStrcRulesView } from './hedger.ts';
import { KyberApiError, type KyberClient } from './kyber-client.ts';
import {
  computeKyberMakerFeeRaw,
  decodeKyberFeeCollectedLog,
  decodeKyberOrderFilledLog,
  KYBER_FEE_COLLECTED_TOPIC,
  KYBER_ORDER_FILLED_TOPIC,
  signVaultKyberOrder,
  unpackKyberFeeConfig,
  validateKyberOrderPolicy,
  type KyberDsloOrder,
  type RawRpcLogLike,
} from './kyber-eip712.ts';
import {
  readKyberRemainingRawAtBlock,
  verifyKyberOrderFinality,
} from './kyber-finality.ts';
import type { ApyxSnapshotView } from './model.ts';
import type { VaultDomainIdentity } from './vault-codec.ts';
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
export const KYBER_MIN_TTL_SEC = 90;
export const KYBER_MAX_CANCEL_BATCH = 8;
export const KYBER_SCAN_REORG_OVERLAP_BLOCKS = 10;
export const KYBER_SCAN_MAX_SPAN_BLOCKS = 2_000;
export const KYBER_SCAN_CHUNK_BLOCKS = 100;
export const KYBER_MAX_CONSECUTIVE_API_ERRORS = 3;
export const KYBER_API_FREEZE_MS = 60_000;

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

/** 计算当前未终态 Kyber 买单剩余占用 + 碎单桶 USDC（与 CoW 共享 1.0x maxTotalUsdc 预算）。 */
export function computeKyberCommittedUsdc(
  activeKyberOrders: readonly ApyxKyberOrderRecord[],
  dustRecords: readonly ApyxKyberDustRecord[],
  nowSec: number,
): {
  effectiveUsdc: number;
  liveGrossUsdc: number;
  dustUsdc: number;
  activeCount: number;
} {
  let effectiveRaw = 0n;
  let liveGrossRaw = 0n;
  let activeCount = 0;
  for (const order of activeKyberOrders) {
    if (order.side !== 'buy' || !isTrackingKyberStatus(order.status)) continue;
    activeCount++;
    const making = BigInt(order.makingAmountRaw);
    const filled = BigInt(order.filledMakingRaw);
    const rem = making > filled ? making - filled : 0n;
    effectiveRaw += rem;
    if (nowSec < order.expiredAt) {
      liveGrossRaw += rem;
    }
  }
  let dustRaw = 0n;
  for (const d of dustRecords) {
    dustRaw += BigInt(d.accumulatedUsdcRaw);
  }
  return {
    effectiveUsdc: scaleBigInt(effectiveRaw + dustRaw, APYX_DECIMALS.usdc, 4),
    liveGrossUsdc: scaleBigInt(liveGrossRaw, APYX_DECIMALS.usdc, 4),
    dustUsdc: scaleBigInt(dustRaw, APYX_DECIMALS.usdc, 4),
    activeCount,
  };
}

export function hasPendingVaultKyberCancelFor(store: ApyxExecStore, order: ApyxKyberOrderRecord): boolean {
  const owner = lower(order.vaultAddress ?? order.owner);
  const hashLower = order.orderHash.toLowerCase();
  for (const tx of store.listPendingVaultTxs(owner)) {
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
  isQuoteContextValid(): boolean;
}

export class ApyxKyberChannel {
  private consecutiveApiErrors = 0;
  private apiFrozenUntil = 0;
  private lastApiError: string | null = null;
  private shortTtlUntil = 0;
  private lastDustFreezeAlertAt = 0;
  private lastCancelFailAlertAt = 0;

  private hasPendingCancel(host: KyberEngineHost, order: ApyxKyberOrderRecord): boolean {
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
    const activeOrders = host.store.listActiveKyberOrders(mode);
    const isOrphanUndeliveredCancel = (o: ApyxKyberOrderRecord): boolean =>
      o.status === 'canceling' && o.cancelRequestedAt === null && !this.hasPendingCancel(host, o);

    // 0) 若关闭 Kyber 通道，硬撤全部未过期 Kyber 活买单（含未送达孤儿 canceling 单）后返回
    if (!cfg.kyberEnabled || cfg.kyberSharePct <= 0) {
      const toDrop = activeOrders.filter(
        o => o.side === 'buy'
          && nowSec < o.expiredAt
          && (o.status === 'open' || o.status === 'partial' || isOrphanUndeliveredCancel(o)),
      );
      if (toDrop.length > 0) {
        await this.cancelOrderBatch(host, toDrop, 'Kyber 通道已关闭，自动撤销存量挂单', signal, { urgentGas: false });
      }
      return;
    }

    const vault = host.getOnchainVault();
    const wallet = host.getOnchainWallet();
    const vaultAddr = host.getVaultAddress();
    const opAddr = host.getOperatorAddress();
    const opKey = host.getOperatorPrivateKey();
    const vaultDomain = host.getVaultDomain();

    if (mode === 'live') {
      if (!vault || !wallet || !vaultAddr || !opAddr || !opKey || !vaultDomain) return;
      if (vault.vaultVersion !== 3 || !vault.kyberProtocolMatches || vault.paused !== false) {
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
      if (order.side !== 'buy' || nowSec >= order.expiredAt) continue;
      if (isOrphanUndeliveredCancel(order)) {
        toCancel.push(order);
        continue;
      }
      if (order.status !== 'open' && order.status !== 'partial') continue;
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
            && o.status === 'canceling'
            && (nowSec < o.expiredAt || this.hasPendingCancel(host, o)),
        )
      )
    ) {
      return;
    }

    // 2) 检查 Kyber API 冻结或碎单熔断上限
    if (this.isApiFrozen(nowMs)) return;
    const ownerAddr = (vaultAddr ?? '0x0000000000000000000000000000000000000000').toLowerCase();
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

    const activePositions = host.store.listActivePositions(mode);
    const heldUsdc = activePositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    const cowBuyUsdc = host.getCowActiveBuyUsdc(cfg, nowSec);
    let currentKyberOrders = host.store.listActiveKyberOrders(mode);
    let kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, nowSec);

    const ttlSec = nowMs < this.shortTtlUntil
      ? Math.min(cfg.orderTtlSec, Math.max(APYX_SHORT_TTL_SEC, KYBER_MIN_TTL_SEC))
      : Math.max(KYBER_MIN_TTL_SEC, cfg.orderTtlSec);

    for (const group of assetsToSync) {
      if (!host.isQuoteContextValid() || signal.aborted || this.isApiFrozen(host.now())) break;
      const takerAsset = baseTokenAddressFor(group.baseAsset);

      for (let idx = 0; idx < group.tiers.length; idx++) {
        if (!host.isQuoteContextValid() || signal.aborted || this.isApiFrozen(host.now())) break;
        const tier = group.tiers[idx]!;
        if (!tier.enabled) continue;
        const { kyberUsdc } = splitTierAmounts(tier.amountUsdc, cfg);
        if (kyberUsdc < 50) continue;

        // 检查该 (baseAsset, tierIndex) 是否已有活跃挂单（仅当剩余寿命 <= refreshLeadSec 才允许临期接力）
        const sameSlot = currentKyberOrders.filter(
          o => o.side === 'buy'
            && o.baseAsset === group.baseAsset
            && o.tierIndex === idx
            && nowSec < o.expiredAt
            && isTrackingKyberStatus(o.status),
        );
        if (sameSlot.length >= 2) continue;
        if (sameSlot.length === 1) {
          const cur = sameSlot[0]!;
          if (cur.status !== 'open' || cur.expiredAt - nowSec > cfg.refreshLeadSec) continue;
        }

        // 严格共享 1.0x maxTotalUsdc 硬顶
        const projectedTotal = heldUsdc + cowBuyUsdc + kyberCommitted.effectiveUsdc + kyberUsdc;
        if (projectedTotal > cfg.maxTotalUsdc + 1e-6) continue;

        const rawLimit = group.refUsd * (1 - tier.discountPct / 100);
        const limitPriceUsd = mode === 'live' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6;
        if (limitPriceUsd <= 0) continue;

        const amounts = computeBuyOrderAmounts(kyberUsdc, limitPriceUsd);
        let makingAmountRaw = amounts.sellAmountRaw;
        let takingAmountRaw = amounts.buyAmountRaw;
        let effectiveLimitPrice = amounts.effectiveLimitPrice;

        if (mode === 'live') {
          if (!vault || !wallet || !vaultAddr || !opAddr || !opKey || !vaultDomain) break;
          if (group.maxBuyPrice1e8 === null || group.maxBuyPrice1e8 <= 0n) continue;
          if (!vaultBuyOrderSatisfiesGuard(makingAmountRaw, takingAmountRaw, group.maxBuyPrice1e8)) {
            const minTake = (makingAmountRaw * 10n ** 20n + group.maxBuyPrice1e8 - 1n) / group.maxBuyPrice1e8;
            if (minTake > takingAmountRaw && minTake - takingAmountRaw <= (takingAmountRaw / 100_000n) + 1n) {
              takingAmountRaw = minTake;
              effectiveLimitPrice = (Number(makingAmountRaw) / 1e6) / (Number(takingAmountRaw) / 1e18);
            } else {
              continue;
            }
          }
          // 检查钱包余额（含 CoW 活单共同占用）与 Kyber DSLO 授权额度
          const kyberAllowRaw = BigInt(wallet.kyberUsdcAllowanceRaw ?? '0');
          const usdcBalRaw = BigInt(wallet.usdcBalanceRaw);
          const kyberNeededRaw = BigInt(Math.round((kyberCommitted.liveGrossUsdc + kyberUsdc) * 1e6));
          const combinedNeededRaw = BigInt(Math.round((cowBuyUsdc + kyberCommitted.liveGrossUsdc + kyberUsdc) * 1e6));
          if (usdcBalRaw < combinedNeededRaw || kyberAllowRaw < kyberNeededRaw) continue;

          // 检查 Binance 最小对冲门槛（支持 apyUSD vaultRate 缩放）
          if (!strcRules || strcLivePrice === null) continue;
          const hedgeCheck = host.hedger.checkTierHedgeable({
            baseAsset: group.baseAsset,
            apyVaultRate: group.vaultRate,
            amountUsdc: kyberUsdc,
            limitPriceUsd: effectiveLimitPrice,
            anchorCr,
            hedgeRatio: effectiveHedgeRatio,
            strcRefPrice: strcLivePrice.toFixed(4),
            rules: strcRules,
          });
          if (!hedgeCheck.ok) continue;
        }

        const stepNowMs = host.now();
        const stepNowSec = Math.floor(stepNowMs / 1000);
        let validFrom = Math.max(0, stepNowSec - 30);
        let expiredAt = stepNowSec + ttlSec;
        if (mode === 'live' && vault?.maxOrderDuration != null && wallet) {
          const blockSec = Math.floor(wallet.blockTimestamp / 1000);
          validFrom = Math.max(0, blockSec - 30);
          // P1-5：链上 Vault v3 校验 expiry <= validFrom + maxOrderDuration，须联合 validFrom 约束上限
          const maxAllowedExpiry = validFrom + vault.maxOrderDuration;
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
          kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, stepNowSec);
          continue;
        }

        // 实盘：请求 Kyber sign-message -> 本地零信任校验 -> 金库 v3 签发 -> 落盘 prepared -> postOrder
        let insertedOrderHash: string | null = null;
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

          const protocolNonce = BigInt(vault!.protocolNonce ?? '0');
          const parsedPred = validateKyberOrderPolicy(signResp.order, {
            expectedMaker: vaultAddr!,
            expectedNonce: protocolNonce,
            maxFeeUnits: vault!.maxProtocolFeeUnits ?? Number(KYBER_DSLO_DEFAULT_FEE_UNITS),
            expectedFeeRecipient: vault!.protocolFeeRecipient ?? KYBER_DSLO_CONTRACTS.feeRecipient,
            nowSec: stepNowSec,
            maxTtlSec: vault!.maxOrderDuration ?? Math.max(ttlSec, 300),
          });
          if (vault!.maxOrderDuration != null && parsedPred.expiredAt > validFrom + vault!.maxOrderDuration) {
            throw new Error(`Kyber 订单过期时间（${parsedPred.expiredAt}）超出金库窗口 validFrom(${validFrom}) + maxOrderDuration(${vault!.maxOrderDuration})`);
          }
          if (
            lower(signResp.order.makerAsset) !== USDC_LOWER
            || lower(signResp.order.takerAsset) !== takerAsset
            || signResp.order.makingAmount > makingAmountRaw
            || signResp.order.takingAmount < takingAmountRaw
            || !vaultBuyOrderSatisfiesGuard(signResp.order.makingAmount, signResp.order.takingAmount, group.maxBuyPrice1e8!)
          ) {
            throw new Error('Kyber 订单数量或价格超出本地与金库静态护栏上限');
          }

          const vaultEpoch = BigInt(vault!.orderEpoch!);
          const { orderHash, signature } = signVaultKyberOrder(signResp.order, {
            vaultAddress: vaultAddr!,
            vaultEpoch,
            operatorPrivateKey: opKey!,
            vaultDomain: vaultDomain!,
            validFrom,
          });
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
          host.store.insertKyberOrder(prepared);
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
          host.store.updateKyberOrder({
            orderHash: orderHash.toLowerCase(),
            status: 'open',
            updatedAt: ackMs,
            cancelRequestedAt: null,
            error: null,
          });
          currentKyberOrders = [...currentKyberOrders, { ...prepared, status: 'open', updatedAt: ackMs }];
          kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, Math.floor(ackMs / 1000));
        } catch (err) {
          if (insertedOrderHash) {
            const failMs = host.now();
            const isExplicitReject = err instanceof KyberApiError && err.kind === 'rejected';
            host.store.updateKyberOrder({
              orderHash: insertedOrderHash,
              status: isExplicitReject ? 'rejected' : 'unknown',
              updatedAt: failMs,
              cancelRequestedAt: null,
              error: sanitizeExecError(err),
            });
            currentKyberOrders = host.store.listActiveKyberOrders(mode);
            kyberCommitted = computeKyberCommittedUsdc(currentKyberOrders, dustRecords, Math.floor(failMs / 1000));
          }
          this.recordApiFailure(host, err);
          host.log(`挂出 Kyber ${group.baseAsset} 第 ${idx} 档买单失败：${sanitizeExecError(err)}`);
        }
      }
    }
  }

  /**
   * 增量扫描以太坊主网 DSLOProtocol.OrderFilled 与 FeeCollected 日志，处理：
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
  ): Promise<{ filledCount: number; dustCancelTriggered: boolean }> {
    const { cfg, effectiveHedgeRatio, strcLivePrice, strcRules, signal } = params;
    const mode = host.getMode();
    const nowMs = host.now();
    const nowSec = Math.floor(nowMs / 1000);
    let filledCount = 0;
    let dustCancelTriggered = false;

    const activeOrders = host.store.listActiveKyberOrders(mode);
    const provisionalFills = host.store.listProvisionalKyberFillEvents();

    // 观察模式：仅做自然过期清理
    if (mode === 'observe') {
      for (const order of activeOrders) {
        if (nowSec > order.expiredAt) {
          host.store.updateKyberOrder({
            orderHash: order.orderHash,
            status: 'expired',
            updatedAt: nowMs,
            cancelRequestedAt: order.cancelRequestedAt,
            error: null,
          });
        }
      }
      return { filledCount: 0, dustCancelTriggered: false };
    }

    if (activeOrders.length === 0 && provisionalFills.length === 0) {
      return { filledCount: 0, dustCancelTriggered: false };
    }

    const rpc = host.createRpc(signal);
    if (!rpc) return { filledCount: 0, dustCancelTriggered: false };

    let latestBlock: ReturnType<typeof parseApyxBlockHeader>;
    let finalizedBlock: ReturnType<typeof parseApyxBlockHeader>;
    try {
      const [latestRaw, finalizedRaw] = await Promise.all([
        rpc.request('eth_getBlockByNumber', ['latest', false]),
        rpc.request('eth_getBlockByNumber', ['finalized', false]),
      ]);
      latestBlock = parseApyxBlockHeader(latestRaw);
      finalizedBlock = parseApyxBlockHeader(finalizedRaw);
    } catch (err) {
      host.log(`Kyber 轮询读取区块头失败：${sanitizeExecError(err)}`);
      return { filledCount: 0, dustCancelTriggered: false };
    }

    // 1) 增量扫描 DSLO OrderFilled + FeeCollected 日志
    const recentOrders = host.store.listRecentKyberOrders(60, 'live');
    const trackedByHash = new Map<string, ApyxKyberOrderRecord>();
    for (const o of [...activeOrders, ...recentOrders]) {
      trackedByHash.set(o.orderHash.toLowerCase(), o);
    }

    const savedCursorStr = host.store.getMeta(KYBER_FILL_SCAN_CURSOR_KEY);
    const savedCursor = savedCursorStr && /^\d+$/.test(savedCursorStr) ? Number(savedCursorStr) : null;
    const fromBlock = savedCursor !== null
      ? Math.max(0, Math.min(latestBlock.number, Math.max(0, savedCursor - KYBER_SCAN_REORG_OVERLAP_BLOCKS)))
      : Math.max(0, latestBlock.number - 64);
    const toBlock = Math.min(latestBlock.number, fromBlock + KYBER_SCAN_MAX_SPAN_BLOCKS);

    if (trackedByHash.size > 0 && toBlock >= fromBlock) {
      try {
        // P0-1：按 <=100 块分片拉取 eth_getLogs，防止公共 RPC 拒收大跨度查询导致漏扫
        const fillLogs: RawRpcLogLike[] = [];
        const feeLogs: RawRpcLogLike[] = [];
        for (let chunkStart = fromBlock; chunkStart <= toBlock; chunkStart += KYBER_SCAN_CHUNK_BLOCKS) {
          if (signal.aborted) break;
          const chunkEnd = Math.min(toBlock, chunkStart + KYBER_SCAN_CHUNK_BLOCKS - 1);
          const [fillLogsRaw, feeLogsRaw] = await Promise.all([
            rpc.request('eth_getLogs', [{
              address: KYBER_DSLO_LOWER,
              topics: [KYBER_ORDER_FILLED_TOPIC],
              fromBlock: `0x${chunkStart.toString(16)}`,
              toBlock: `0x${chunkEnd.toString(16)}`,
            }]),
            rpc.request('eth_getLogs', [{
              address: KYBER_DSLO_LOWER,
              topics: [KYBER_FEE_COLLECTED_TOPIC],
              fromBlock: `0x${chunkStart.toString(16)}`,
              toBlock: `0x${chunkEnd.toString(16)}`,
            }]),
          ]);
          if (Array.isArray(fillLogsRaw)) fillLogs.push(...(fillLogsRaw as RawRpcLogLike[]));
          if (Array.isArray(feeLogsRaw)) feeLogs.push(...(feeLogsRaw as RawRpcLogLike[]));
        }

        const feeByTx = new Map<string, bigint>();
        for (const fl of feeLogs) {
          const decodedFee = decodeKyberFeeCollectedLog(fl);
          if (!decodedFee || decodedFee.token !== USDC_LOWER) continue;
          const k = decodedFee.txHash.toLowerCase();
          feeByTx.set(k, (feeByTx.get(k) ?? 0n) + decodedFee.amount);
        }

        const dustCancelOrders = new Map<string, ApyxKyberOrderRecord>();
        for (const rawLog of fillLogs) {
          const decoded = decodeKyberOrderFilledLog(rawLog);
          if (!decoded) continue;
          const order = trackedByHash.get(decoded.orderHash.toLowerCase());
          if (!order) continue;

          const logBlockNum = decoded.blockNumber;
          const logIndex = decoded.logIndex;
          const confirmations = Math.max(0, latestBlock.number - logBlockNum + 1);
          const atOrBelowFinalized = logBlockNum <= finalizedBlock.number;

          if (!atOrBelowFinalized && (!cfg.kyberProvisionalHedgeEnabled || confirmations < host.provisionalConfirmations)) {
            continue;
          }
          if (host.store.getKyberFillEvent(decoded.txHash, logIndex)) {
            continue;
          }

          const orderFeeUnits = unpackKyberFeeConfig(BigInt(order.feeConfig)).feeUnits;
          const expectedFeeRaw = computeKyberMakerFeeRaw(decoded.makingAmount, orderFeeUnits);
          const txFeeRaw = feeByTx.get(decoded.txHash.toLowerCase()) ?? 0n;
          const feeRaw = txFeeRaw > 0n && (expectedFeeRaw === 0n || txFeeRaw <= expectedFeeRaw)
            ? txFeeRaw
            : expectedFeeRaw;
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
              const outcome = await host.hedger.hedgePosition(claimed.position.id, cfg, signal, { provisional: true });
              if (outcome.ok) {
                host.store.markKyberFillProvisionalHedged(decoded.txHash, logIndex, host.now());
                const latestPos = host.store.getPosition(claimed.position.id);
                if (latestPos && latestPos.status === 'provisional_hedging') {
                  host.store.updatePosition({ ...latestPos, status: 'provisional_hedged', updatedAt: host.now() });
                }
              }
            }
          } else {
            // 碎单累加 + 立即对剩余挂单发起链上硬撤，防止被反复粉尘攻击
            // P1-2：合并碎单开仓仅在当前碎单已达到 finalized 高度（将经 Step 2 EIP-2935 验真）时触发，避免多笔未终局碎单交叉重组
            const prevDust = host.store.getKyberDust(order.baseAsset, order.owner);
            const combinedUsdc = scaleBigInt(
              BigInt(prevDust?.accumulatedUsdcRaw ?? '0') + decoded.makingAmount,
              APYX_DECIMALS.usdc,
              4,
            );
            let combinedHedgeable = false;
            if (atOrBelowFinalized && strcRules && strcLivePrice && strcLivePrice > 0) {
              const chk = host.hedger.checkTierHedgeable({
                baseAsset: order.baseAsset,
                apyVaultRate: order.entryVaultRate,
                amountUsdc: combinedUsdc,
                limitPriceUsd: fillPrice,
                anchorCr: order.anchorCrAtCreate,
                hedgeRatio: effectiveHedgeRatio,
                strcRefPrice: strcLivePrice.toFixed(4),
                rules: strcRules,
              });
              combinedHedgeable = chk.ok;
            }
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
              openPosition: combinedHedgeable
                ? {
                  positionId: `kyb-dust-${randomUUID().slice(0, 12)}`,
                  hedgeRatio: effectiveHedgeRatio,
                  provisional: true,
                }
                : undefined,
            });
            if (dustRes) {
              filledCount += 1;
              if (dustRes.position) {
                const outcome = await host.hedger.hedgePosition(dustRes.position.id, cfg, signal, { provisional: true });
                if (outcome.ok) {
                  host.store.markKyberFillProvisionalHedged(decoded.txHash, logIndex, host.now());
                  const latestPos = host.store.getPosition(dustRes.position.id);
                  if (latestPos && latestPos.status === 'provisional_hedging') {
                    host.store.updatePosition({ ...latestPos, status: 'provisional_hedged', updatedAt: host.now() });
                  }
                }
              }
              if (dustRes.order.status !== 'filled' && nowSec < dustRes.order.expiredAt) {
                dustCancelOrders.set(dustRes.order.orderHash, dustRes.order);
              }
            }
          }
        }

        if (dustCancelOrders.size > 0) {
          dustCancelTriggered = true;
          await this.cancelOrderBatch(
            host,
            [...dustCancelOrders.values()],
            'Kyber 挂单遭遇碎单部分成交，立即链上硬撤剩余挂单防粉尘攻击',
            signal,
            { urgentGas: true },
          );
        }

        // P0-1：游标推进严守“已达最小确认/终局高度”上界，避免尚未满足确认或终局条件的真实成交滑出扫描窗
        const safeCursorCeiling = cfg.kyberProvisionalHedgeEnabled
          ? Math.min(toBlock, Math.max(0, latestBlock.number - Math.max(0, host.provisionalConfirmations - 1)))
          : Math.min(toBlock, finalizedBlock.number);
        const nextCursor = savedCursor !== null ? Math.max(savedCursor, safeCursorCeiling) : safeCursorCeiling;
        if (nextCursor >= fromBlock) {
          host.store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, String(nextCursor));
        }
      } catch (err) {
        host.log(`扫描 Kyber OrderFilled 日志失败：${sanitizeExecError(err)}`);
      }
    }

    // 2) 2 确认预对冲单的重组监控与 EIP-2935 finalized 终局证明 + remainingRaw 守恒核验
    const pendingFills = host.store.listProvisionalKyberFillEvents();
    for (const fill of pendingFills) {
      if (signal.aborted) break;
      const order = host.store.getKyberOrder(fill.orderHash);
      if (!order) continue;

      if (fill.blockNumber <= finalizedBlock.number) {
        try {
          const orderFills = host.store.listKyberFillEventsByOrder(order.orderHash);
          const candidateHeights = [...new Set(orderFills.filter(f => f.state !== 'reorg_reverted').map(f => f.blockNumber))];
          const feeUnits = unpackKyberFeeConfig(BigInt(order.feeConfig)).feeUnits;
          const verified = await verifyKyberOrderFinality(rpc, {
            orderHash: fill.orderHash as Hex,
            makingAmountRaw: BigInt(order.makingAmountRaw),
            feeUnits,
            makerAsset: order.makerAsset,
            candidateBlockNumbers: candidateHeights.length > 0 ? candidateHeights : [fill.blockNumber],
            finalHeader: finalizedBlock,
            canceledOnchain: order.status === 'canceling' || order.status === 'canceled',
          });
          const matchedCanonical = verified.canonicalFills.find(
            cf => cf.txHash === fill.txHash.toLowerCase() && cf.logIndex === fill.logIndex,
          );
          if (verified.conservationOk && matchedCanonical) {
            host.store.promoteKyberProvisionalFill(fill.txHash, fill.logIndex, host.now());
            continue;
          }
          if (!matchedCanonical) {
            // 真实重组：该笔预对冲成交不在 finalized 规范块中 -> 回滚订单记录并 reduceOnly 平空 + 停机
            const reason = `Kyber 预对冲成交（${fill.txHash.slice(0, 12)}…#${fill.logIndex}）在主网 finalized 规范块中不存在（发生重组回滚）`;
            await this.handleReorgOrMismatch(host, fill.txHash, fill.logIndex, fill.positionId, reason, cfg, signal);
          } else {
            // P0-2：规范成交已不可逆落链但订单总账守恒失配 -> 严禁平空或标 reorg_reverted，保留既有空单并停机告警人工核对
            const reason = `Kyber 规范成交已终局但订单总账守恒失配（保留既有 STRC 空单不平仓）：${verified.conservationError ?? '未知失配'}`;
            await this.handleConservationMismatch(host, order.orderHash, fill.txHash, fill.logIndex, fill.positionId, reason);
          }
        } catch (err) {
          if (err instanceof FinalityProofPending) continue;
          host.log(`Kyber 终局核验暂遇 RPC 异常（${fill.txHash.slice(0, 12)}…）：${sanitizeExecError(err)}`);
        }
      } else {
        // 尚未到达 finalized，检测 >2 块重组是否导致原区块哈希脱离规范链
        try {
          const blk = await rpc.request('eth_getBlockByNumber', [`0x${fill.blockNumber.toString(16)}`, false]);
          const canonicalHeader = blk ? parseApyxBlockHeader(blk) : null;
          if (canonicalHeader && canonicalHeader.hash.toLowerCase() !== fill.blockHash.toLowerCase()) {
            const receipt = await rpc.request('eth_getTransactionReceipt', [fill.txHash]);
            if (!receipt) {
              const reason = `Kyber 预对冲成交块 #${fill.blockNumber} 发生主网重组（原哈希 ${fill.blockHash.slice(0, 12)}… 已脱离规范链且交易回执不存在），触发自动平空回滚与停机`;
              await this.handleReorgOrMismatch(host, fill.txHash, fill.logIndex, fill.positionId, reason, cfg, signal);
            }
          }
        } catch {
          // 暂不因瞬态节点抖动误判重组
        }
      }
    }

    // 3) 终结已过期的 Kyber 活单（必须在 finalizedBlock.timestamp > expiredAt + 60 且 remainingRaw 守恒通过后归档，P0-1）
    const activeAfter = host.store.listActiveKyberOrders('live');
    for (const order of activeAfter) {
      if (signal.aborted) break;
      const finalizedSec = Math.floor(finalizedBlock.timestamp / 1000);
      if (finalizedSec <= order.expiredAt + 60) continue;
      // 若尚有未终局预对冲事件，等待 Step 2 核清后再归档
      const orderFills = host.store.listKyberFillEventsByOrder(order.orderHash);
      if (orderFills.some(f => f.state === 'provisional_hedging' || f.state === 'provisional_hedged')) continue;
      try {
        const rem = await readKyberRemainingRawAtBlock(rpc, order.orderHash as Hex, finalizedBlock.hash.toLowerCase() as Hex);
        const filledMaking = BigInt(order.filledMakingRaw);
        const totalMaking = BigInt(order.makingAmountRaw);
        const hasCancelRecord = order.status === 'canceling' || order.cancelRequestedAt !== null;

        let nextStatus: 'expired' | 'filled' | 'canceled' | null = null;
        if (rem === 0n && filledMaking === 0n) {
          nextStatus = 'expired';
        } else if (rem === 1n && filledMaking >= totalMaking) {
          nextStatus = 'filled';
        } else if (rem === 1n && hasCancelRecord) {
          nextStatus = 'canceled';
        } else if (rem > 1n && totalMaking >= filledMaking && rem - 1n === totalMaking - filledMaking) {
          nextStatus = 'expired';
        }

        if (!nextStatus) {
          const reason = `过期 Kyber 挂单 ${order.orderHash.slice(0, 12)}… 链上 remainingRaw=${rem} 与本地已记成交 making=${filledMaking}/${totalMaking} 不守恒（疑似漏扫真实成交），已拒绝静默归档并停机`;
          await this.handleConservationMismatch(host, order.orderHash, null, null, null, reason);
          continue;
        }
        host.store.updateKyberOrder({
          orderHash: order.orderHash,
          status: nextStatus,
          updatedAt: host.now(),
          cancelRequestedAt: order.cancelRequestedAt,
          error: null,
        });
      } catch (err) {
        host.log(`归档过期 Kyber 挂单 ${order.orderHash.slice(0, 12)}… 时读取 remainingRaw 失败：${sanitizeExecError(err)}`);
      }
    }

    return { filledCount, dustCancelTriggered };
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
    if (positionId) {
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
    options: { urgentGas?: boolean; forceAdvanceNonce?: boolean; allowAfterTipReceipt?: boolean } = {},
  ): Promise<void> {
    if (orders.length === 0) return;
    const nowMs = host.now();
    const mode = host.getMode();

    if (mode === 'observe') {
      for (const o of orders) {
        host.store.updateKyberOrder({
          orderHash: o.orderHash,
          status: 'canceled',
          updatedAt: nowMs,
          cancelRequestedAt: nowMs,
          error: reason,
        });
      }
      return;
    }

    const targetOrders = (!options.urgentGas && !options.forceAdvanceNonce)
      ? orders.filter(o => !this.hasPendingCancel(host, o))
      : [...orders];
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

    const useAdvanceNonce = Boolean(options.forceAdvanceNonce)
      || targetOrders.length > KYBER_MAX_CANCEL_BATCH
      || parsed.length !== targetOrders.length;
    let actualAdvanceNonce = useAdvanceNonce;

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
      res = await host.executeVaultOperatorTx({ kind: 'cancel_kyber_orders', orders: parsed }, {
        reason,
        signal,
        throwOnError: false,
        urgentGas: options.urgentGas ?? true,
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      });
      if (!res.tx && (res.errorCode === 'fee_too_high' || res.errorCode === 'gas_too_high' || res.errorCode === 'low_eth_gas')) {
        host.log(`Kyber cancelProtocolOrders 因 ${res.errorCode} 受阻，自动回退 O(1) advanceProtocolNonce() 硬撤`);
        actualAdvanceNonce = true;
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
        targetHashes.add(o.orderHash.toLowerCase());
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
          if (active.side !== 'buy' || active.walletMode !== 'vault') continue;
          if (lower(active.vaultAddress ?? active.owner) !== ownerLower) continue;
          if (active.status === 'open' || active.status === 'partial' || (active.status === 'canceling' && active.cancelRequestedAt === null)) {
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
            if (active.side !== 'buy' || active.walletMode !== 'vault') continue;
            if (lower(active.vaultAddress ?? active.owner) !== ownerLower) continue;
            if (active.status === 'open' || active.status === 'partial' || active.status === 'canceling') {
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
    // 若无其他在途 Vault 撤单交易覆盖本单且未写入 cancelRequestedAt，统一回滚到 open / partial，避免频道永久卡死
    const failMs = host.now();
    const failDetail = res.error ? sanitizeExecError(res.error) : (res.errorCode ?? '交易未发出');
    const failMsg = `Kyber 链上硬撤失败（${reason}）：${failDetail}`;
    for (const o of targetOrders) {
      const cur = host.store.getKyberOrder(o.orderHash);
      if (!cur || cur.status !== 'canceling') continue;
      if (cur.cancelRequestedAt !== null || this.hasPendingCancel(host, cur)) continue;
      const restoredStatus = BigInt(cur.filledMakingRaw) > 0n ? 'partial' : 'open';
      host.store.rollbackKyberCancelingOrder({
        orderHash: cur.orderHash,
        status: restoredStatus,
        updatedAt: failMs,
        error: failMsg,
        requireUndelivered: true,
      });
    }
    host.log(`${failMsg}（已回退未送达挂单状态，下拍按条件重评/重试）`);
    if (failMs - this.lastCancelFailAlertAt >= 60_000) {
      this.lastCancelFailAlertAt = failMs;
      host.onAlert?.('apyx-fault', `【Apyx Kyber 链上硬撤失败】${targetOrders.length} 笔未送达挂单已回退原状态待重试：${failDetail}`);
    }
  }
}
