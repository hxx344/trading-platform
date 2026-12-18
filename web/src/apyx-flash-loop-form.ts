// Apyx apyUSD 单块原子循环贷前端无 DOM 纯逻辑模块（R3）：
// - 共享接口视图类型（严格对齐 /api/apyx/flash-loop/* 契约）
// - 策略参数表单校验（1:1 复用后端 FLASH_LOOP_CONFIG_BOUNDS 与 URL 校验器）
// - 防周末陈旧 CR 爆仓 LTV / 杠杆 / 健康因子实时预览（复用后端 computeRealAnchorLtvCapBps）
// - 私有仓 MorphoLoopVault profile.json 导入解析、5 元组绑定校验、强类型 Owner 意图构造与中性 Safe Transaction Builder v1.0 JSON 导出
// - 实盘启动预检、二次确认防漂移文案、UnlockReceipt 3–20 天费率计算与状态标签
import { APYX_CONTRACTS, APYX_DECIMALS, validEthRpcUrl } from '../../src/apyx/contracts.ts';
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  findFlashLoopMarketById,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DISCOUNT_LADDER_PRESETS,
  FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS,
  FLASH_LOOP_MARKET_DEFAULTS,
  FLASH_LOOP_MARKETS,
  getDefaultFlashLoopConfigForMarket,
  getFlashLoopMarket,
  getFlashLoopMinDiscountMin,
  MORPHO_APY_USDC_LLTV_18,
  MORPHO_APY_USDC_LLTV_BPS,
  resolveFlashLoopEntryPolicy,
  validBuilderUrl,
  validFlashLoopHttpRpcUrl,
  validWsRpcUrl,
  type FlashLoopConfig,
  type FlashLoopDiscountLadderRung,
  type FlashLoopMarketDescriptor,
  type FlashLoopMarketKey,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopStatus,
  type FlashLoopSubmitMode,
} from '../../src/apyx/flash-loop-types.ts';
import type {
  FlashLoopHistoryView,
  FlashLoopLiveTestCloseLtvCheck,
  FlashLoopLiveTestCloseTopUpCheck,
  FlashLoopLiveTestCloseUnwindCheck,
  FlashLoopLiveTestGuardCheck,
  FlashLoopLiveTestOpenHedgeCheck,
  FlashLoopLiveTestPreview,
  FlashLoopQuoteSnapshot,
  FlashLoopRouteCandidateView,
  FlashLoopSizingPlanView,
  FlashLoopStateView,
  SerializedFlashLoopOnchainStatus,
  SerializedFlashLoopPositionState,
  SerializedFlashLoopVaultState,
} from '../../src/apyx/flash-loop-engine.ts';
import type {
  FlashLoopOwnerCalldataReply,
  SerializedFlashLoopGuardConfig,
} from '../../src/apyx/flash-loop-wallet.ts';
import type {
  FlashLoopPositionRecord,
  FlashLoopPositionStatus,
  FlashLoopStats,
  FlashLoopTxKind,
  FlashLoopTxRecord,
  FlashLoopTxStatus,
  FlashLoopUnlockRecord,
  FlashLoopUnlockStatus,
} from '../../src/apyx/flash-loop-store.ts';
import type { BlockHeadWatcherState, BlockHeadWatcherStatus } from '../../src/apyx/flash-loop-watcher.ts';
import {
  buildCommonVaultOwnerActionRequest,
  buildVaultQuickDepositRequest,
  buildVaultQuickWithdrawRequest,
  buildVaultSafeTxBuilderJson,
  formatVaultCalldataPayloadJson,
  parseVaultProfileEnvelope,
  parseVaultProfileRoles,
} from './apyx-form-shared.ts';
import {
  format1e8,
  formatRawToken,
  isEthAddress,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  parseDecimalToScaledString,
  shortHex,
  ZERO_ETH_ADDRESS,
} from './apyx-exec-form.ts';

export {
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  findFlashLoopMarketById,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DISCOUNT_LADDER_PRESETS,
  FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS,
  FLASH_LOOP_MARKETS,
  getFlashLoopMarket,
  MORPHO_APY_USDC_LLTV_18,
  MORPHO_APY_USDC_LLTV_BPS,
  resolveFlashLoopEntryPolicy,
  validFlashLoopHttpRpcUrl,
  type FlashLoopConfig,
  type FlashLoopDiscountLadderRung,
  type FlashLoopMarketDescriptor,
  type FlashLoopMarketKey,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopStatus,
  type FlashLoopSubmitMode,
};
export type {
  FlashLoopHistoryView,
  FlashLoopLiveTestCloseLtvCheck,
  FlashLoopLiveTestCloseTopUpCheck,
  FlashLoopLiveTestCloseUnwindCheck,
  FlashLoopLiveTestGuardCheck,
  FlashLoopLiveTestOpenHedgeCheck,
  FlashLoopLiveTestPreview,
  FlashLoopQuoteSnapshot,
  FlashLoopRouteCandidateView,
  FlashLoopSizingPlanView,
  FlashLoopStateView,
  SerializedFlashLoopOnchainStatus,
  SerializedFlashLoopPositionState,
  SerializedFlashLoopVaultState,
  FlashLoopOwnerCalldataReply,
  SerializedFlashLoopGuardConfig,
  BlockHeadWatcherStatus,
  FlashLoopPositionRecord,
  FlashLoopPositionStatus,
  FlashLoopStats,
  FlashLoopTxKind,
  FlashLoopTxRecord,
  FlashLoopTxStatus,
  FlashLoopUnlockRecord,
  FlashLoopUnlockStatus,
};
export {
  insecurePage,
  generateRandomEthPrivateKey,
  etherscanAddressUrl,
  etherscanTxUrl,
  format1e8,
  formatRawToken,
  isEthAddress,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  shortHex,
  ZERO_ETH_ADDRESS,
} from './apyx-exec-form.ts';

export const APYX_FLASH_LOOP_BASE = '/api/apyx/flash-loop';
export const FLASH_LOOP_POLL_MS = 4_000;
export const FLASH_LOOP_BACKGROUND_POLL_MS = 20_000;
export const FLASH_LOOP_MAX_DEPOSIT_USDC = 10_000_000;
/** 主网 Curve Router NG v1.2（零 API 兜底本地编码路由器）。 */
export const CURVE_ROUTER_NG_ADDRESS = '0x16C6521Dff6baB339122a0FE25a9116693265353';

export function resolveKnownEscapeRouterLabel(router: string | null | undefined, adapterAddress?: string | null): string | null {
  if (!router || !isNonZeroEthAddress(router)) return null;
  const lower = router.trim().toLowerCase();
  if (lower === FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase()) return 'ParaSwap V6.2';
  if (lower === FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase()) return 'Pendle Router V4';
  if (lower === CURVE_ROUTER_NG_ADDRESS.toLowerCase()) return 'Curve Router NG';
  if (adapterAddress && isNonZeroEthAddress(adapterAddress) && lower === adapterAddress.trim().toLowerCase()) {
    return 'PoolSwapAdapter';
  }
  return null;
}

const BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT128_MAX = (1n << 128n) - 1n;
const UINT96_MAX = (1n << 96n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;
export const FLASH_LOOP_UINT256_MAX_STR = UINT256_MAX.toString();

export function isValidBytes32Hex(value: unknown): value is string {
  return typeof value === 'string' && BYTES32_HEX_RE.test(value.trim());
}

// 前端护栏合理单位边界（P2：收窄至 apyUSD 现实单价区间，绝不照搬合约 1..1e18 极端值，拦截 10x/1000x/百分比/bps/1e8 原始整数等错单位输入）
export const FLASH_LOOP_GUARD_UI_BOUNDS = {
  maxBuyPriceMinRaw: 10_000_000n, // $0.10 (loan/apyUSD, 1e8 标度)
  maxBuyPriceMaxRaw: 500_000_000n, // $5.00 (loan/apyUSD, 1e8 标度)
  minSellPriceMinRaw: 10_000_000n, // $0.10
  minSellPriceMaxRaw: 500_000_000n, // $5.00
  emergencyMinSellPriceMinRaw: 10_000_000n, // $0.10（允许深度脱锚紧急降杠杆，仍拦截 10x 填小/最小单位错位）
  emergencyMinSellPriceMaxRaw: 500_000_000n, // $5.00
  /** 存在参考预言机价时，常规买/卖价允许偏离区间 [0.25x, 2.5x]，紧急卖价允许 [0.15x, 2.5x]。 */
  referencePriceMinRatio: 0.25,
  referencePriceEmergencyMinRatio: 0.15,
  referencePriceMaxRatio: 2.5,
  maxLtvBpsMin: 1_000,
  maxLtvBpsMax: 8_599,
  maxLtvBpsAbsoluteMax: 9_999,
  minEmergencyLtvGapBps: 200,
  maxTotalDebtMinRaw: 0n,
  maxTotalDebtMaxRaw: UINT128_MAX,
  maxDebtIncreasePerTxMinRaw: 0n,
  maxDebtIncreasePerTxMaxRaw: UINT128_MAX,
  maxEquityPerTxMinRaw: 0n,
  maxEquityPerTxMaxRaw: UINT128_MAX,
  maxEquityTopUpPerTxMinRaw: 0n,
  maxEquityTopUpPerTxMaxRaw: UINT128_MAX,
  maxBribeWeiMinRaw: 0n,
  maxBribeWeiMaxRaw: UINT96_MAX,
} as const;

export const MORPHO_ORACLE_PRICE_SCALE = 10n ** 36n;
/** ownerDeLoop 相对独立节点预言机参考产出的默认安全下限比率（90.00% = 9000 bps，最大容忍 10% 折价/滑点）。 */
export const OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS = 9_000;
/** ownerDeLoop 极危红线（70.00% = 7000 bps，折价超 30%）。 */
export const OWNER_DELOOP_CRITICAL_FLOOR_RATIO_BPS = 7_000;

export interface OwnerDeLoopOracleReference {
  oraclePriceRaw: bigint;
  withdrawCollateralRaw: bigint;
  oracleReferenceLoanOutRaw: bigint;
  safeFloorLoanOutRaw: bigint;
  safeFloorRatioBps: number;
  quotedMinLoanOutRaw: bigint;
  /** minLoanOut / oracleReferenceLoanOut 比率（bps，10000 = 100.00%）。 */
  minOutToOracleBps: number;
  /** 相对独立预言机的折价百分比（正值=低于预言机，负值=高于预言机）。 */
  discountVsOraclePct: number;
  /** 可选：eth_call 预演换回 / 预言机参考比率（bps）。 */
  simOutToOracleBps: number | null;
  /** 可选：eth_call 预演换回与 minLoanOut 之间的差价留白（bps，揭示潜在三明治/MEV 夹击敞口）。 */
  mevSpreadVsSimBps: number | null;
  belowSafeFloor: boolean;
  criticalLow: boolean;
  summary: string;
}

/** 将 Morpho 预言机原始价（36 + loanDecimals - collateralDecimals 标度）安全转换为人类可读单价（loan/apyUSD）。 */
export function morphoOraclePriceToNumber(
  oraclePriceRaw: RawNumeric | null | undefined,
  loanDecimals: number = APYX_DECIMALS.usdc,
  collateralDecimals: number = APYX_DECIMALS.apyUsd,
): number | null {
  const raw = rawToBigInt(oraclePriceRaw, 0n);
  if (raw <= 0n) return null;
  const scaleDecimals = 36 + loanDecimals - collateralDecimals;
  if (scaleDecimals < 0) return null;
  const parsed = Number(formatRawToken(raw.toString(), scaleDecimals, 8));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 基于独立节点 getPositionState().oraclePrice 纯 BigInt 计算 ownerDeLoop 理论参考产出与安全下限（P1 #7）：
 * - 独立于后端报价，直接计算 (withdrawCollateral * oraclePrice) / 1e36 与 minLoanOut / oracleRef 比率；
 * - 显式揭示折价比例、是否低于安全下限（默认 90%）及预演换回与 minLoanOut 之间的三明治/MEV 敞口。
 */
export function evaluateOwnerDeLoopOracleFloor(input: {
  withdrawCollateralRaw: bigint;
  oraclePriceRaw: bigint;
  quotedMinLoanOutRaw: bigint;
  simLoanFromSwapRaw?: bigint | null;
  loanDecimals?: number;
  loanSymbol?: string;
  safeFloorRatioBps?: number;
}): OwnerDeLoopOracleReference | null {
  if (input.withdrawCollateralRaw <= 0n || input.oraclePriceRaw <= 0n || input.quotedMinLoanOutRaw < 0n) {
    return null;
  }
  const oracleReferenceLoanOutRaw = (input.withdrawCollateralRaw * input.oraclePriceRaw) / MORPHO_ORACLE_PRICE_SCALE;
  if (oracleReferenceLoanOutRaw <= 0n) return null;

  const loanDecimals = input.loanDecimals ?? APYX_DECIMALS.usdc;
  const loanSymbol = input.loanSymbol ?? (loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC');
  const safeFloorRatioBps = input.safeFloorRatioBps ?? OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS;
  const safeFloorLoanOutRaw = (oracleReferenceLoanOutRaw * BigInt(safeFloorRatioBps)) / 10_000n;

  const minOutBpsBig = (input.quotedMinLoanOutRaw * 10_000n) / oracleReferenceLoanOutRaw;
  const minOutToOracleBps = minOutBpsBig > 1_000_000n ? 1_000_000 : Number(minOutBpsBig);
  const discountBpsBig = ((oracleReferenceLoanOutRaw - input.quotedMinLoanOutRaw) * 10_000n) / oracleReferenceLoanOutRaw;
  const clampedDiscountBps = discountBpsBig > 100_000n
    ? 100_000
    : discountBpsBig < -1_000_000n
      ? -1_000_000
      : Number(discountBpsBig);
  const discountVsOraclePct = Math.round(clampedDiscountBps) / 100;

  let simOutToOracleBps: number | null = null;
  let mevSpreadVsSimBps: number | null = null;
  if (input.simLoanFromSwapRaw !== undefined && input.simLoanFromSwapRaw !== null && input.simLoanFromSwapRaw > 0n) {
    const simBpsBig = (input.simLoanFromSwapRaw * 10_000n) / oracleReferenceLoanOutRaw;
    simOutToOracleBps = simBpsBig > 1_000_000n ? 1_000_000 : Number(simBpsBig);
    mevSpreadVsSimBps = input.simLoanFromSwapRaw >= input.quotedMinLoanOutRaw
      ? Number(((input.simLoanFromSwapRaw - input.quotedMinLoanOutRaw) * 10_000n) / input.simLoanFromSwapRaw)
      : 0;
  }

  const belowSafeFloor = input.quotedMinLoanOutRaw < safeFloorLoanOutRaw;
  const criticalLow = input.quotedMinLoanOutRaw * 10_000n < oracleReferenceLoanOutRaw * BigInt(OWNER_DELOOP_CRITICAL_FLOOR_RATIO_BPS);
  const ratioText = `${(minOutToOracleBps / 100).toFixed(2)}%`;
  const diffText = discountVsOraclePct >= 0
    ? `折价 ${discountVsOraclePct.toFixed(2)}%`
    : `溢价 ${(-discountVsOraclePct).toFixed(2)}%`;
  const refText = `${formatRawToken(oracleReferenceLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}`;
  const floorText = `${formatRawToken(safeFloorLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}`;
  const quotedText = `${formatRawToken(input.quotedMinLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}`;
  const summary = belowSafeFloor
    ? `低于安全底线：minLoanOut ${quotedText} 仅为独立预言机参考值 ${refText} 的 ${ratioText}（${diffText}，安全底线 ${(safeFloorRatioBps / 100).toFixed(2)}% = ${floorText}）`
    : `独立预言机核对通过：minLoanOut ${quotedText} 占独立预言机参考值 ${refText} 的 ${ratioText}（${diffText}，高于 ${(safeFloorRatioBps / 100).toFixed(2)}% 安全底线 ${floorText}）`;

  return {
    oraclePriceRaw: input.oraclePriceRaw,
    withdrawCollateralRaw: input.withdrawCollateralRaw,
    oracleReferenceLoanOutRaw,
    safeFloorLoanOutRaw,
    safeFloorRatioBps,
    quotedMinLoanOutRaw: input.quotedMinLoanOutRaw,
    minOutToOracleBps,
    discountVsOraclePct,
    simOutToOracleBps,
    mevSpreadVsSimBps,
    belowSafeFloor,
    criticalLow,
    summary,
  };
}

/**
 * 统一裁决 ownerDeLoop 低预言机底线风险确认复选框可见性与生效态（P1 #1）：
 * - 已加载独立节点快照且当前 minLoanOut 不低于安全底线（或未构成低于底线）时，隐藏复选框、强制 effectiveAllow=false 并触发状态复位；
 * - 防止复选框隐藏后残留 true 隐式绕过 90% 独立预言机门禁。
 */
export function resolveOwnerDeLoopLowFloorAck(input: {
  hasIndependentSnapshot: boolean;
  belowSafeFloor: boolean | null | undefined;
  checked: boolean;
}): { showCheckbox: boolean; effectiveAllow: boolean; shouldReset: boolean } {
  const showCheckbox = !input.hasIndependentSnapshot || Boolean(input.belowSafeFloor);
  const isChecked = Boolean(input.checked);
  return {
    showCheckbox,
    effectiveAllow: showCheckbox && isChecked,
    shouldReset: !showCheckbox && isChecked,
  };
}

export interface IndependentSnapshotState<TSnap> {
  snapshot: TSnap | null;
  stale: boolean;
  staleReason: string | null;
  loading: boolean;
  epoch: number;
  updatedAt: number | null;
  lastError: string | null;
  /** L054：按金库/绑定单调递增的已确认链上交易最低块高水位（切换金库/绑定时清零）。 */
  minBlockNumber: number;
}

export interface IndependentSnapshotRefreshResult<TSnap> {
  applied: boolean;
  superseded: boolean;
  snapshot: TSnap | null;
  error?: unknown;
}

export interface IndependentSnapshotController<TSnap> {
  getState(): IndependentSnapshotState<TSnap>;
  subscribe(listener: (state: IndependentSnapshotState<TSnap>) => void): () => void;
  /** 记录已确认链上交易块高，按单调递增（Math.max）推进最低块高水位（L054）。 */
  noteConfirmedBlock(blockNumber: number | null | undefined): number;
  /** 立即作废缓存并递增代次，使所有此前发出的在途读取返回时自动丢弃（L089）。 */
  invalidate(reason?: string | null, opts?: { onlyIfActive?: boolean; resetWatermark?: boolean }): number;
  /** 启动一轮独立节点读取；透传当前单调块高水位，若返回时代次已被写操作或更新读取递增，则标 superseded=true 并丢弃旧结果。 */
  refresh(
    fetcher: (minBlockNumber: number) => Promise<TSnap>,
    opts?: { now?: () => number },
  ): Promise<IndependentSnapshotRefreshResult<TSnap>>;
  /** 链上交易确认后先推进单调块高水位，再原子作废旧缓存与在途读取，并在提供 fetcher 时立即重读最新独立节点快照（L054 / L089）。 */
  onTxConfirmed(
    fetcher?: ((minBlockNumber: number) => Promise<TSnap>) | null,
    opts?: { reason?: string; minBlockNumber?: number | null; now?: () => number },
  ): Promise<IndependentSnapshotRefreshResult<TSnap>>;
}

export function createIndependentSnapshotController<TSnap>(): IndependentSnapshotController<TSnap> {
  let state: IndependentSnapshotState<TSnap> = {
    snapshot: null,
    stale: false,
    staleReason: null,
    loading: false,
    epoch: 0,
    updatedAt: null,
    lastError: null,
    minBlockNumber: 0,
  };
  const listeners = new Set<(next: IndependentSnapshotState<TSnap>) => void>();

  const emit = (next: IndependentSnapshotState<TSnap>) => {
    state = next;
    for (const fn of listeners) fn(state);
  };

  const noteConfirmedBlock = (blockNumber: number | null | undefined): number => {
    if (typeof blockNumber === 'number' && Number.isSafeInteger(blockNumber) && blockNumber > state.minBlockNumber) {
      const snapBlock = state.snapshot && typeof state.snapshot === 'object' && 'blockNumber' in state.snapshot
        ? (state.snapshot as { blockNumber?: unknown }).blockNumber
        : undefined;
      const snapshotLagging = state.snapshot !== null && (
        typeof snapBlock !== 'number'
        || !Number.isSafeInteger(snapBlock)
        || snapBlock < blockNumber
      );
      emit({
        ...state,
        ...(snapshotLagging
          ? {
            snapshot: null,
            stale: true,
            staleReason: '链上交易已确认，请从独立节点刷新最新状态',
          }
          : {}),
        loading: false,
        epoch: state.epoch + 1,
        minBlockNumber: blockNumber,
      });
    }
    return state.minBlockNumber;
  };

  const invalidate = (
    reason?: string | null,
    opts?: { onlyIfActive?: boolean; resetWatermark?: boolean },
  ): number => {
    const nextWatermark = opts?.resetWatermark ? 0 : state.minBlockNumber;
    if (opts?.onlyIfActive && state.snapshot === null && !state.loading && !state.stale) {
      if (nextWatermark !== state.minBlockNumber) {
        emit({ ...state, minBlockNumber: nextWatermark });
      }
      return state.epoch;
    }
    const nextEpoch = state.epoch + 1;
    emit({
      snapshot: null,
      stale: true,
      staleReason: reason ?? '独立节点快照已失效，请重新读取',
      loading: false,
      epoch: nextEpoch,
      updatedAt: state.updatedAt,
      lastError: null,
      minBlockNumber: nextWatermark,
    });
    return nextEpoch;
  };

  const refresh = async (
    fetcher: (minBlockNumber: number) => Promise<TSnap>,
    opts?: { now?: () => number },
  ): Promise<IndependentSnapshotRefreshResult<TSnap>> => {
    const myEpoch = state.epoch + 1;
    const minBlock = state.minBlockNumber;
    emit({
      ...state,
      loading: true,
      epoch: myEpoch,
      lastError: null,
    });
    try {
      const next = await fetcher(minBlock);
      if (state.epoch !== myEpoch) {
        return { applied: false, superseded: true, snapshot: state.snapshot };
      }
      const snapBlock = next && typeof next === 'object' && 'blockNumber' in next
        ? (next as { blockNumber?: unknown }).blockNumber
        : undefined;
      if (
        state.minBlockNumber > 0
        && typeof snapBlock === 'number'
        && (!Number.isSafeInteger(snapBlock) || snapBlock < state.minBlockNumber)
      ) {
        throw new Error(`独立节点快照块高 #${Number.isFinite(snapBlock) ? snapBlock : '?'} 落后于已确认交易区块 #${state.minBlockNumber}，已丢弃旧快照`);
      }
      emit({
        snapshot: next,
        stale: false,
        staleReason: null,
        loading: false,
        epoch: myEpoch,
        updatedAt: (opts?.now ?? Date.now)(),
        lastError: null,
        minBlockNumber: state.minBlockNumber,
      });
      return { applied: true, superseded: false, snapshot: next };
    } catch (error) {
      if (state.epoch !== myEpoch) {
        return { applied: false, superseded: true, snapshot: state.snapshot, error };
      }
      const msg = error instanceof Error ? error.message : String(error);
      emit({
        ...state,
        snapshot: null,
        stale: true,
        staleReason: state.staleReason ?? '独立节点刷新失败，当前快照不可用',
        loading: false,
        lastError: msg,
      });
      return { applied: false, superseded: false, snapshot: null, error };
    }
  };

  const onTxConfirmed = async (
    fetcher?: ((minBlockNumber: number) => Promise<TSnap>) | null,
    opts?: { reason?: string; minBlockNumber?: number | null; now?: () => number },
  ): Promise<IndependentSnapshotRefreshResult<TSnap>> => {
    if (opts?.minBlockNumber !== undefined) {
      noteConfirmedBlock(opts.minBlockNumber);
    }
    invalidate(opts?.reason ?? '链上交易已确认，正在从独立节点刷新最新状态');
    if (!fetcher) {
      return { applied: false, superseded: false, snapshot: null };
    }
    return refresh(fetcher, opts);
  };

  return {
    getState: () => state,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    noteConfirmedBlock,
    invalidate,
    refresh,
    onTxConfirmed,
  };
}

export function maxLtvBpsUpperBound(lltvRaw: RawNumeric | null | undefined = MORPHO_APY_USDC_LLTV_18): number {
  const lltv = rawToBigInt(lltvRaw, MORPHO_APY_USDC_LLTV_18);
  if (lltv <= 10n ** 14n) return FLASH_LOOP_GUARD_UI_BOUNDS.maxLtvBpsMin;
  const strictMax = Number((lltv - 1n) / 10n ** 14n);
  return Math.max(
    FLASH_LOOP_GUARD_UI_BOUNDS.maxLtvBpsMin,
    Math.min(FLASH_LOOP_GUARD_UI_BOUNDS.maxLtvBpsAbsoluteMax, strictMax),
  );
}

export type RawNumeric = string | number | bigint;

// ---- 状态标签与色板映射 ----

export const FLASH_LOOP_STATUS_LABELS: Record<FlashLoopStatus, string> = {
  stopped: '已停止',
  running: '运行中',
  paused: '已暂停',
  halted: '熔断停机',
};

export const FLASH_LOOP_STATUS_TONES: Record<FlashLoopStatus, 'muted' | 'ok' | 'warn' | 'err'> = {
  stopped: 'muted',
  running: 'ok',
  paused: 'warn',
  halted: 'err',
};

export const FLASH_LOOP_WATCHER_LABELS: Record<BlockHeadWatcherState, string> = {
  stopped: '未监听',
  connecting: 'WS 连接中',
  ws_connected: 'WS newHeads',
  http_fallback: 'HTTP 兜底',
};

export const FLASH_LOOP_WATCHER_TONES: Record<BlockHeadWatcherState, 'muted' | 'warn' | 'ok' | 'info'> = {
  stopped: 'muted',
  connecting: 'warn',
  ws_connected: 'ok',
  http_fallback: 'warn',
};

export const FLASH_LOOP_ROUTER_LABELS: Record<FlashLoopRouterPreference, string> = {
  auto: '自动比价（Curve NG / Adapter / ParaSwap / Pendle，推荐）',
  curve_ng: 'Curve Router NG（零 API）',
  adapter: 'PoolSwapAdapter（无状态）',
  paraswap: 'ParaSwap V6.2',
  pendle: 'Pendle V4',
};

export const FLASH_LOOP_ROUTER_SHORT: Record<FlashLoopRouterMode, string> = {
  direct: 'Direct（只读参考）',
  curve_ng: 'Curve NG',
  adapter: 'Adapter',
  paraswap: 'ParaSwap V6.2',
  pendle: 'Pendle V4',
};

export const FLASH_LOOP_MARKET_LABELS: Record<FlashLoopMarketKey, string> = {
  'apyusd-usdc': 'apyUSD / USDC（需 STRC 对冲）',
  'apyusd-apxusd': 'apyUSD / apxUSD（零 STRC 风险池）',
};

export const FLASH_LOOP_SUBMIT_LABELS: Record<FlashLoopSubmitMode, string> = {
  bundle: '多 Builder Bundle（防夹 · 失败零 Gas）',
  private_tx: '私有 Protect RPC（防夹）',
  public_rpc: '公开 RPC（高风险 · 仅调试）',
};

export const FLASH_LOOP_POS_STATUS_LABELS: Record<FlashLoopPositionStatus, string> = {
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '平仓解杠杆中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const FLASH_LOOP_POS_STATUS_TONES: Record<FlashLoopPositionStatus, 'info' | 'ok' | 'warn' | 'muted' | 'err'> = {
  hedging: 'info',
  hedged: 'ok',
  unwinding: 'warn',
  closed: 'muted',
  attention: 'err',
};

export const FLASH_LOOP_TX_KIND_LABELS: Record<FlashLoopTxKind, string> = {
  open: '单块开仓',
  deloop: '单块平仓',
  operator_repay: '热钱包直还',
  emergency_pause: '链上锁定',
  deploy: '历史部署',
};

export const FLASH_LOOP_TX_STATUS_LABELS: Record<FlashLoopTxStatus, string> = {
  prepared: '待发',
  inflight: '打包中',
  confirmed: '已确认',
  reverted: '已回滚',
  dropped: '已丢弃',
  replaced: '已替换',
  rejected: '被拒收',
};

export const FLASH_LOOP_TX_STATUS_TONES: Record<FlashLoopTxStatus, 'muted' | 'warn' | 'ok' | 'err'> = {
  prepared: 'warn',
  inflight: 'warn',
  confirmed: 'ok',
  reverted: 'err',
  dropped: 'muted',
  replaced: 'muted',
  rejected: 'err',
};

export function rawToString(value: RawNumeric | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value).toString() : null;
  const trimmed = value.trim();
  return /^-?\d+$/.test(trimmed) ? trimmed : null;
}

/** 按本机固定 pin.marketId 优先推导当前循环贷市场（观察模式回退 state.morpho.marketKey / state.config.marketKey）。 */
export function resolveActiveFlashLoopMarket(
  state: Pick<FlashLoopStateView, 'wallet' | 'morpho' | 'config'>,
  binding?: { marketId?: string | null } | null,
): FlashLoopMarketDescriptor {
  const byId = findFlashLoopMarketById(
    binding?.marketId ?? state.wallet.marketId ?? state.wallet.onchain?.vaultState?.marketId ?? '',
  );
  if (byId) return byId;
  return getFlashLoopMarket(state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
}

/** 将链上借出币原始整数按真实 loanDecimals（6 位 USDC / 18 位 apxUSD）安全换算为人类可读数值，防 18d 市场放大 10^12 倍。 */
export function rawLoanToNumber(raw: RawNumeric | null | undefined, loanDecimals: number): number {
  const formatted = formatRawToken(rawToString(raw), loanDecimals, 6);
  const parsed = Number(formatted);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function rawToBigInt(value: RawNumeric | null | undefined, fallback = 0n): bigint {
  const s = rawToString(value);
  return s !== null ? BigInt(s) : fallback;
}

export function formatHealthFactor1e4(raw: RawNumeric | null | undefined): string {
  const s = rawToString(raw);
  if (s === null) return '—';
  const n = BigInt(s);
  if (n <= 0n) return '—';
  if (n >= 1_000_000_000n) return '∞';
  return (Number(n) / 10_000).toFixed(3);
}

export function formatLtvBps(raw: RawNumeric | number | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'number' ? raw : Number(rawToBigInt(raw, -1n));
  if (!Number.isFinite(num) || num < 0) return '—';
  return `${(num / 100).toFixed(2)}%`;
}

/** 格式化循环贷本金/负债金额：小额试单（0 < |x| < 100）保留 2 位小数，大额保持整位展示。 */
export function formatFlashLoopSmallAmount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs > 0 && abs < 100) return value.toFixed(2);
  return value.toFixed(0);
}

// ---- 策略配置表单（1:1 对齐后端 FLASH_LOOP_CONFIG_BOUNDS） ----

export interface FlashLoopDiscountLadderRungDraft {
  minDiscountPct: string;
  maxDebtSharePct: string;
  targetSafeLtvPct: string;
  offHoursMaxSafeLtvPct: string;
}

export interface FlashLoopConfigDraft {
  /** 页面不再提供开关，按已保存值原样提交（引擎不读取）。 */
  enabled: boolean;
  /** 折价阶梯是唯一的入场配置，至少 1 档；基础三项在提交时由首档生成兼容镜像。 */
  discountLadder: FlashLoopDiscountLadderRungDraft[];
  maxDiscountPct: string;
  crDropStepPct: string;
  minCappedCr: string;
  targetExitCrRatioPct: string;
  equityPerTradeUsdc: string;
  maxTotalDebtUsdc: string;
  emergencyDeLoopLtvPct: string;
  /** 引擎不再读取，页面不提供输入框，按已保存值原样提交。 */
  minMorphoAvailableUsdc: string;
  morphoLiquidityBufferPct: string;
  /** 引擎不再读取，页面不提供输入框，按已保存值原样提交。 */
  maxMorphoBorrowApyPct: string;
  marketKey: FlashLoopMarketKey;
  routerPreference: FlashLoopRouterPreference;
  maxSlippageBps: string;
  submitMode: FlashLoopSubmitMode;
  maxGasGwei: string;
  priorityFeeGwei: string;
  dynamicPriorityFee: boolean;
  maxBribeEth: string;
  minEthGas: string;
  blockDeadlineOffset: string;
  builderEndpointsText: string;
  mevShareEnabled: boolean;
  rpcUrlsText: string;
  enableBinanceHedge: boolean;
  hedgeRatio: string;
  hedgeMaxSpreadBps: string;
  maxStrcDropPct: string;
  cooldownSec: string;
  maxConsecutiveReverts: string;
}

/**
 * 与后端归一化一致：阶梯开启且非空时直接用阶梯；旧形态（阶梯关闭或为空）按基础三项合成一档、累计负债上限 100%。
 */
export function flashLoopConfigLadder(
  cfg: Pick<FlashLoopConfig, 'discountLadderEnabled' | 'discountLadder' | 'minDiscountPct' | 'targetSafeLtvPct' | 'offHoursMaxSafeLtvPct'>,
): FlashLoopDiscountLadderRung[] {
  if (cfg.discountLadderEnabled === true && Array.isArray(cfg.discountLadder) && cfg.discountLadder.length > 0) {
    return cfg.discountLadder.map(r => ({ ...r }));
  }
  const targetSafeLtvPct = cfg.targetSafeLtvPct;
  const offHoursMaxSafeLtvPct = typeof cfg.offHoursMaxSafeLtvPct === 'number'
    ? cfg.offHoursMaxSafeLtvPct
    : Math.min(DEFAULT_FLASH_LOOP_CONFIG.offHoursMaxSafeLtvPct, targetSafeLtvPct);
  return [{ minDiscountPct: cfg.minDiscountPct, maxDebtSharePct: 100, targetSafeLtvPct, offHoursMaxSafeLtvPct }];
}

export function flashLoopConfigMaxTargetLtvPct(
  cfg: Pick<FlashLoopConfig, 'discountLadderEnabled' | 'discountLadder' | 'minDiscountPct' | 'targetSafeLtvPct' | 'offHoursMaxSafeLtvPct'>,
): number {
  return Math.max(...flashLoopConfigLadder(cfg).map(r => r.targetSafeLtvPct));
}

/**
 * 「高级参数」区字段的校验错误：主区字段替换为当前市场默认值后再校验，
 * 只有高级区字段本身不合法时才返回错误，供页面自动展开高级区。
 */
export function flashLoopAdvancedDraftError(draft: FlashLoopConfigDraft): string | null {
  const marketKey: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc';
  const base = flashLoopConfigToDraft(getDefaultFlashLoopConfigForMarket(marketKey));
  const probe: FlashLoopConfigDraft = {
    ...base,
    crDropStepPct: draft.crDropStepPct,
    minCappedCr: draft.minCappedCr,
    morphoLiquidityBufferPct: draft.morphoLiquidityBufferPct,
    maxStrcDropPct: draft.maxStrcDropPct,
    cooldownSec: draft.cooldownSec,
    maxConsecutiveReverts: draft.maxConsecutiveReverts,
    hedgeMaxSpreadBps: draft.hedgeMaxSpreadBps,
    routerPreference: draft.routerPreference,
    maxSlippageBps: draft.maxSlippageBps,
    submitMode: draft.submitMode,
    maxGasGwei: draft.maxGasGwei,
    priorityFeeGwei: draft.priorityFeeGwei,
    dynamicPriorityFee: draft.dynamicPriorityFee,
    maxBribeEth: draft.maxBribeEth,
    minEthGas: draft.minEthGas,
    blockDeadlineOffset: draft.blockDeadlineOffset,
    builderEndpointsText: draft.builderEndpointsText,
    rpcUrlsText: draft.rpcUrlsText,
    mevShareEnabled: draft.mevShareEnabled,
  };
  const checked = validateFlashLoopConfigDraft(probe);
  return checked.ok ? null : checked.error;
}

export function flashLoopConfigToDraft(cfg: FlashLoopConfig): FlashLoopConfigDraft {
  const routerPref: FlashLoopRouterPreference =
    cfg.routerPreference === 'paraswap'
    || cfg.routerPreference === 'pendle'
    || cfg.routerPreference === 'curve_ng'
    || cfg.routerPreference === 'adapter'
      ? cfg.routerPreference
      : 'auto';
  const marketKey: FlashLoopMarketKey = cfg.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc';
  return {
    enabled: cfg.enabled,
    discountLadder: ladderRungsToDraft(flashLoopConfigLadder(cfg)),
    maxDiscountPct: String(cfg.maxDiscountPct ?? DEFAULT_FLASH_LOOP_CONFIG.maxDiscountPct),
    crDropStepPct: String(cfg.crDropStepPct ?? DEFAULT_FLASH_LOOP_CONFIG.crDropStepPct),
    minCappedCr: String(cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr),
    targetExitCrRatioPct: String(cfg.targetExitCrRatioPct),
    equityPerTradeUsdc: String(cfg.equityPerTradeUsdc),
    maxTotalDebtUsdc: String(cfg.maxTotalDebtUsdc),
    emergencyDeLoopLtvPct: String(cfg.emergencyDeLoopLtvPct),
    minMorphoAvailableUsdc: String(cfg.minMorphoAvailableUsdc),
    morphoLiquidityBufferPct: String(cfg.morphoLiquidityBufferPct),
    maxMorphoBorrowApyPct: String(cfg.maxMorphoBorrowApyPct),
    marketKey,
    routerPreference: routerPref,
    maxSlippageBps: String(cfg.maxSlippageBps),
    submitMode: cfg.submitMode,
    maxGasGwei: String(cfg.maxGasGwei),
    priorityFeeGwei: String(cfg.priorityFeeGwei),
    dynamicPriorityFee: cfg.dynamicPriorityFee ?? DEFAULT_FLASH_LOOP_CONFIG.dynamicPriorityFee,
    maxBribeEth: String(cfg.maxBribeEth ?? DEFAULT_FLASH_LOOP_CONFIG.maxBribeEth),
    minEthGas: String(cfg.minEthGas),
    blockDeadlineOffset: String(cfg.blockDeadlineOffset),
    builderEndpointsText: cfg.builderEndpoints.join('\n'),
    mevShareEnabled: cfg.mevShareEnabled ?? DEFAULT_FLASH_LOOP_CONFIG.mevShareEnabled,
    rpcUrlsText: (cfg.rpcUrls ?? []).join('\n'),
    enableBinanceHedge: cfg.enableBinanceHedge,
    hedgeRatio: String(cfg.hedgeRatio),
    hedgeMaxSpreadBps: String(cfg.hedgeMaxSpreadBps),
    maxStrcDropPct: String(cfg.maxStrcDropPct),
    cooldownSec: String(cfg.cooldownSec),
    maxConsecutiveReverts: String(cfg.maxConsecutiveReverts),
  };
}

function parseFiniteNum(
  raw: string,
  min: number,
  max: number,
  label: string,
  integer = false,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} 不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { ok: false, error: `${label} 须为有效数字` };
  if (integer && !Number.isSafeInteger(n)) return { ok: false, error: `${label} 须为整数` };
  if (n < min || n > max) return { ok: false, error: `${label} 须介于 ${min} 与 ${max} 之间` };
  return { ok: true, value: n };
}

function roundScale(value: number, scale: number): number {
  return Math.round(value * scale) / scale;
}

function ladderRungsToDraft(rungs: readonly FlashLoopDiscountLadderRung[]): FlashLoopDiscountLadderRungDraft[] {
  return rungs.map(r => ({
    minDiscountPct: String(r.minDiscountPct),
    maxDebtSharePct: String(r.maxDebtSharePct),
    targetSafeLtvPct: String(r.targetSafeLtvPct),
    offHoursMaxSafeLtvPct: String(r.offHoursMaxSafeLtvPct),
  }));
}

function ladderRungsMatch(
  draftRungs: readonly FlashLoopDiscountLadderRungDraft[],
  rungs: readonly FlashLoopDiscountLadderRung[],
): boolean {
  if (draftRungs.length !== rungs.length) return false;
  return rungs.every((p, idx) => {
    const r = draftRungs[idx]!;
    return Math.abs(Number(r.minDiscountPct.trim()) - p.minDiscountPct) < 1e-6
      && Math.abs(Number(r.maxDebtSharePct.trim()) - p.maxDebtSharePct) < 1e-6
      && Math.abs(Number(r.targetSafeLtvPct.trim()) - p.targetSafeLtvPct) < 1e-6
      && Math.abs(Number(r.offHoursMaxSafeLtvPct.trim()) - p.offHoursMaxSafeLtvPct) < 1e-6;
  });
}

/** 市场的推荐阶梯：默认单档与多档预设；用户没自定义阶梯时切换市场随之同步。 */
function marketLadderTemplates(marketKey: FlashLoopMarketKey): readonly (readonly FlashLoopDiscountLadderRung[])[] {
  return [getDefaultFlashLoopConfigForMarket(marketKey).discountLadder, FLASH_LOOP_DISCOUNT_LADDER_PRESETS[marketKey]];
}

function syncLadderToMarket(
  draftRungs: FlashLoopDiscountLadderRungDraft[],
  fromMarkets: readonly FlashLoopMarketKey[],
  toMarket: FlashLoopMarketKey,
): FlashLoopDiscountLadderRungDraft[] {
  const target = marketLadderTemplates(toMarket);
  for (const from of fromMarkets) {
    const source = marketLadderTemplates(from);
    for (let i = 0; i < source.length; i++) {
      if (ladderRungsMatch(draftRungs, source[i]!)) return ladderRungsToDraft(target[i]!);
    }
  }
  return draftRungs;
}

export function applyFlashLoopDiscountLadderPresetToDraft(
  draft: FlashLoopConfigDraft,
  marketKey: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc',
): FlashLoopConfigDraft {
  const preset = FLASH_LOOP_DISCOUNT_LADDER_PRESETS[marketKey] ?? FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'];
  return {
    ...draft,
    discountLadder: ladderRungsToDraft(preset),
  };
}
export function createNextLadderRungDraft(draft: FlashLoopConfigDraft): FlashLoopDiscountLadderRungDraft {
  const marketKey: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc';
  if (draft.discountLadder.length === 0) {
    const first = FLASH_LOOP_DISCOUNT_LADDER_PRESETS[marketKey][0]!;
    return {
      minDiscountPct: String(first.minDiscountPct),
      maxDebtSharePct: String(first.maxDebtSharePct),
      targetSafeLtvPct: String(first.targetSafeLtvPct),
      offHoursMaxSafeLtvPct: String(first.offHoursMaxSafeLtvPct),
    };
  }
  const last = draft.discountLadder[draft.discountLadder.length - 1]!;
  const lastDisc = Number(last.minDiscountPct.trim());
  const lastShare = Number(last.maxDebtSharePct.trim());
  const lastLtv = Number(last.targetSafeLtvPct.trim());
  const lastOff = Number(last.offHoursMaxSafeLtvPct.trim());
  const nextDisc = roundScale(Math.min(40, (Number.isFinite(lastDisc) ? lastDisc : 8) + 2), 100);
  const nextShare = roundScale(Math.min(100, (Number.isFinite(lastShare) ? lastShare : 50) + 20), 100);
  const nextLtv = roundScale(Math.min(78, (Number.isFinite(lastLtv) ? lastLtv : 65) + 5), 100);
  const nextOff = roundScale(Math.min(nextLtv, Math.min(78, (Number.isFinite(lastOff) ? lastOff : 58) + 5)), 100);
  return {
    minDiscountPct: String(nextDisc),
    maxDebtSharePct: String(nextShare),
    targetSafeLtvPct: String(nextLtv),
    offHoursMaxSafeLtvPct: String(nextOff),
  };
}

export function applyFlashLoopMarketSwitchToDraft(
  draft: FlashLoopConfigDraft,
  nextMarket: FlashLoopMarketKey,
): FlashLoopConfigDraft {
  const prevMarket: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc';
  if (prevMarket === nextMarket) return { ...draft, marketKey: nextMarket };
  const prevPreset = FLASH_LOOP_MARKET_DEFAULTS[prevMarket];
  const nextPreset = FLASH_LOOP_MARKET_DEFAULTS[nextMarket];
  const sameNum = (raw: string, target: number): boolean => {
    const n = Number(raw.trim());
    return Number.isFinite(n) && Math.abs(n - target) < 1e-6;
  };
  return {
    ...draft,
    marketKey: nextMarket,
    discountLadder: syncLadderToMarket(draft.discountLadder, [prevMarket], nextMarket),
    targetExitCrRatioPct: sameNum(draft.targetExitCrRatioPct, prevPreset.targetExitCrRatioPct) ? String(nextPreset.targetExitCrRatioPct) : draft.targetExitCrRatioPct,
    enableBinanceHedge: draft.enableBinanceHedge === prevPreset.enableBinanceHedge ? nextPreset.enableBinanceHedge : draft.enableBinanceHedge,
  };
}

export function applyFlashLoopMarketPresetToDraft(
  draft: FlashLoopConfigDraft,
  marketKey: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc',
): FlashLoopConfigDraft {
  const preset = FLASH_LOOP_MARKET_DEFAULTS[marketKey];
  const otherMarket: FlashLoopMarketKey = marketKey === 'apyusd-apxusd' ? 'apyusd-usdc' : 'apyusd-apxusd';
  return {
    ...draft,
    marketKey,
    discountLadder: syncLadderToMarket(draft.discountLadder, [otherMarket], marketKey),
    targetExitCrRatioPct: String(preset.targetExitCrRatioPct),
    enableBinanceHedge: preset.enableBinanceHedge,
  };
}
export function validateFlashLoopConfigDraft(
  draft: FlashLoopConfigDraft,
): { ok: true; config: FlashLoopConfig } | { ok: false; error: string } {
  const B = FLASH_LOOP_CONFIG_BOUNDS;
  const marketKey: FlashLoopMarketKey = draft.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc';
  const minDiscountMin = getFlashLoopMinDiscountMin(marketKey);

  const rawRungs = Array.isArray(draft.discountLadder) ? draft.discountLadder : [];
  if (rawRungs.length === 0) {
    return { ok: false, error: `折价阶梯至少须配置 1 个档位（最多 ${B.discountLadderMaxCount} 档）` };
  }
  if (rawRungs.length > B.discountLadderMaxCount) {
    return { ok: false, error: `动态折价阶梯最多配置 ${B.discountLadderMaxCount} 个档位` };
  }
  const discountLadder: FlashLoopDiscountLadderRung[] = [];
  for (let i = 0; i < rawRungs.length; i++) {
    const rawRung = rawRungs[i]!;
    const rMinDisc = parseFiniteNum(rawRung.minDiscountPct, minDiscountMin, B.minDiscountPct.max, `第 ${i + 1} 档最低折价触发线(%)`);
    if (!rMinDisc.ok) return rMinDisc;
    const rMinDiscountPct = roundScale(rMinDisc.value, 100);

    const rMaxShare = parseFiniteNum(rawRung.maxDebtSharePct, B.ladderMaxDebtSharePct.min, B.ladderMaxDebtSharePct.max, `第 ${i + 1} 档累计负债比例(%)`);
    if (!rMaxShare.ok) return rMaxShare;
    const rMaxDebtSharePct = roundScale(rMaxShare.value, 100);

    const rTarget = parseFiniteNum(rawRung.targetSafeLtvPct, B.targetSafeLtvPct.min, B.targetSafeLtvPct.max, `第 ${i + 1} 档目标安全 LTV(%)`);
    if (!rTarget.ok) return rTarget;
    const rTargetSafeLtvPct = roundScale(rTarget.value, 100);

    const rOff = parseFiniteNum(rawRung.offHoursMaxSafeLtvPct, B.offHoursMaxSafeLtvPct.min, B.offHoursMaxSafeLtvPct.max, `第 ${i + 1} 档休市期最大安全 LTV(%)`);
    if (!rOff.ok) return rOff;
    const rOffHoursMaxSafeLtvPct = roundScale(rOff.value, 100);

    if (rOffHoursMaxSafeLtvPct > rTargetSafeLtvPct) {
      return {
        ok: false,
        error: `第 ${i + 1} 档休市期最大安全 LTV（${rOffHoursMaxSafeLtvPct}%）不能高于本档目标安全 LTV（${rTargetSafeLtvPct}%）`,
      };
    }
    const prev = discountLadder[i - 1];
    if (prev) {
      if (rMinDiscountPct <= prev.minDiscountPct) {
        return { ok: false, error: `第 ${i + 1} 档最低折价（${rMinDiscountPct}%）须严格高于上一档（${prev.minDiscountPct}%）` };
      }
      if (rMaxDebtSharePct <= prev.maxDebtSharePct) {
        return { ok: false, error: `第 ${i + 1} 档累计负债比例（${rMaxDebtSharePct}%）须严格高于上一档（${prev.maxDebtSharePct}%）` };
      }
      if (rTargetSafeLtvPct < prev.targetSafeLtvPct) {
        return { ok: false, error: `第 ${i + 1} 档目标安全 LTV（${rTargetSafeLtvPct}%）不能低于上一档（${prev.targetSafeLtvPct}%）` };
      }
      if (rOffHoursMaxSafeLtvPct < prev.offHoursMaxSafeLtvPct) {
        return { ok: false, error: `第 ${i + 1} 档休市期最大安全 LTV（${rOffHoursMaxSafeLtvPct}%）不能低于上一档（${prev.offHoursMaxSafeLtvPct}%）` };
      }
    }
    discountLadder.push({
      minDiscountPct: rMinDiscountPct,
      maxDebtSharePct: rMaxDebtSharePct,
      targetSafeLtvPct: rTargetSafeLtvPct,
      offHoursMaxSafeLtvPct: rOffHoursMaxSafeLtvPct,
    });
  }
  const firstRung = discountLadder[0]!;
  const highestRung = discountLadder[discountLadder.length - 1]!;

  const maxDiscount = parseFiniteNum(draft.maxDiscountPct, B.maxDiscountPct.min, B.maxDiscountPct.max, '防接飞刀最高折价上限(%)');
  if (!maxDiscount.ok) return maxDiscount;
  const maxDiscountPct = roundScale(maxDiscount.value, 100);
  if (highestRung.minDiscountPct >= maxDiscountPct) {
    return {
      ok: false,
      error: `最高阶梯折价（${highestRung.minDiscountPct}%）须严格低于防接飞刀上限 maxDiscountPct（${maxDiscountPct}%）`,
    };
  }

  const crDropStep = parseFiniteNum(draft.crDropStepPct, B.crDropStepPct.min, B.crDropStepPct.max, 'CR 单次骤降熔断步长(%)');
  if (!crDropStep.ok) return crDropStep;
  const crDropStepPct = roundScale(crDropStep.value, 100);

  const minCappedCrParsed = parseFiniteNum(draft.minCappedCr, B.minCappedCr.min, B.minCappedCr.max, '最低允许链上 Capped CR');
  if (!minCappedCrParsed.ok) return minCappedCrParsed;
  const minCappedCr = roundScale(minCappedCrParsed.value, 10_000);

  const targetExit = parseFiniteNum(draft.targetExitCrRatioPct, B.targetExitCrRatioPct.min, B.targetExitCrRatioPct.max, '回归退出目标比率(%)');
  if (!targetExit.ok) return targetExit;
  const targetExitCrRatioPct = roundScale(targetExit.value, 100);
  const firstRungEntryMaxCr = roundScale(100 - firstRung.minDiscountPct, 100);
  if (targetExitCrRatioPct <= firstRungEntryMaxCr) {
    return {
      ok: false,
      error: `回归退出比率（${targetExitCrRatioPct}%）须严格高于首档最高开仓比率（${firstRungEntryMaxCr}%）`,
    };
  }

  const equity = parseFiniteNum(draft.equityPerTradeUsdc, B.equityPerTradeUsdc.min, B.equityPerTradeUsdc.max, '单笔自有本金(USDC)');
  if (!equity.ok) return equity;
  const maxTotalDebt = parseFiniteNum(draft.maxTotalDebtUsdc, B.maxTotalDebtUsdc.min, B.maxTotalDebtUsdc.max, '最大总负债上限(USDC)');
  if (!maxTotalDebt.ok) return maxTotalDebt;

  const maxTargetLtvForEmergency = Math.max(...discountLadder.map(r => r.targetSafeLtvPct));
  const minEmergencyLtv = roundScale(maxTargetLtvForEmergency + B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct, 100);
  const emergencyDeLoop = parseFiniteNum(
    draft.emergencyDeLoopLtvPct,
    minEmergencyLtv,
    B.emergencyDeLoopLtvPct.max,
    '紧急减仓触发 LTV(%)',
  );
  if (!emergencyDeLoop.ok) {
    return {
      ok: false,
      error: `紧急减仓触发 LTV(%) 须介于 ${minEmergencyLtv} 与 ${B.emergencyDeLoopLtvPct.max} 之间（至少高于最高目标 LTV ${B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct} 个百分点）`,
    };
  }

  const minMorphoAvail = parseFiniteNum(
    draft.minMorphoAvailableUsdc,
    B.minMorphoAvailableUsdc.min,
    B.minMorphoAvailableUsdc.max,
    'Morpho 最低可用流动性(USDC)',
  );
  if (!minMorphoAvail.ok) return minMorphoAvail;

  const morphoBuf = parseFiniteNum(
    draft.morphoLiquidityBufferPct,
    B.morphoLiquidityBufferPct.min,
    B.morphoLiquidityBufferPct.max,
    'Morpho 流动性安全缓冲比例(%)',
  );
  if (!morphoBuf.ok) return morphoBuf;

  const maxBorrowApy = parseFiniteNum(
    draft.maxMorphoBorrowApyPct,
    B.maxMorphoBorrowApyPct.min,
    B.maxMorphoBorrowApyPct.max,
    'Morpho 最高借款 APY(%)',
  );
  if (!maxBorrowApy.ok) return maxBorrowApy;
  const maxMorphoBorrowApyPct = roundScale(maxBorrowApy.value, 100);

  if (draft.marketKey !== 'apyusd-usdc' && draft.marketKey !== 'apyusd-apxusd') {
    return { ok: false, error: '目标 Morpho 市场须为 apyusd-usdc 或 apyusd-apxusd' };
  }

  if (!['auto', 'paraswap', 'pendle', 'curve_ng', 'adapter'].includes(draft.routerPreference)) {
    return { ok: false, error: '路由偏好须为 auto / curve_ng / adapter / paraswap / pendle（Direct 仅作只读参考基准）' };
  }
  const maxSlip = parseFiniteNum(draft.maxSlippageBps, B.maxSlippageBps.min, B.maxSlippageBps.max, '最大滑点(bps)', true);
  if (!maxSlip.ok) return maxSlip;

  if (!['bundle', 'private_tx', 'public_rpc'].includes(draft.submitMode)) {
    return { ok: false, error: '提交通道须为 bundle / private_tx / public_rpc' };
  }

  const maxGas = parseFiniteNum(draft.maxGasGwei, B.maxGasGwei.min, B.maxGasGwei.max, '最高 Gas 费(gwei)');
  if (!maxGas.ok) return maxGas;
  const maxGasGwei = roundScale(maxGas.value, 100);

  const prioFee = parseFiniteNum(draft.priorityFeeGwei, B.priorityFeeGwei.min, B.priorityFeeGwei.max, '优先小费(gwei)');
  if (!prioFee.ok) return prioFee;
  const priorityFeeGwei = roundScale(prioFee.value, 100);
  if (priorityFeeGwei > maxGasGwei) {
    return { ok: false, error: '优先小费 priorityFeeGwei 不能高于最高 Gas 费 maxGasGwei' };
  }

  const maxBribe = parseFiniteNum(draft.maxBribeEth, B.maxBribeEth.min, B.maxBribeEth.max, '单笔 Operator 条件贿赂上限(ETH)');
  if (!maxBribe.ok) return maxBribe;
  const maxBribeEth = roundScale(maxBribe.value, 1_000_000);

  const minEthGas = parseFiniteNum(draft.minEthGas, B.minEthGas.min, B.minEthGas.max, 'ETH Gas 警戒下限(ETH)');
  if (!minEthGas.ok) return minEthGas;
  const blockDeadline = parseFiniteNum(
    draft.blockDeadlineOffset,
    B.blockDeadlineOffset.min,
    B.blockDeadlineOffset.max,
    '目标块偏移量',
    true,
  );
  if (!blockDeadline.ok) return blockDeadline;

  const rawLines = draft.builderEndpointsText
    .split(/[\r\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (rawLines.length > B.builderEndpointsMaxCount) {
    return { ok: false, error: `Builder 端点最多配置 ${B.builderEndpointsMaxCount} 个` };
  }
  const builderEndpoints: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawLines.length; i++) {
    const entry = rawLines[i]!;
    let normalizedOrigin: string | null = null;
    try {
      const parsed = new URL(entry);
      const cleanOrigin = parsed.protocol === 'https:'
        && Boolean(parsed.hostname)
        && parsed.pathname === '/'
        && parsed.search === ''
        && !parsed.username
        && !parsed.password
        && !parsed.hash;
      if (cleanOrigin) normalizedOrigin = parsed.origin;
    } catch {
      normalizedOrigin = null;
    }
    if (!normalizedOrigin || !validBuilderUrl(entry)) {
      return { ok: false, error: `第 ${i + 1} 个 Builder 端点须为纯净源站 https://<host>（禁止携带路径凭据、查询参数、账密或 hash）` };
    }
    if (!seen.has(normalizedOrigin)) {
      seen.add(normalizedOrigin);
      builderEndpoints.push(normalizedOrigin);
    }
  }
  if (draft.submitMode !== 'public_rpc' && builderEndpoints.length === 0) {
    return { ok: false, error: `${draft.submitMode} 提交模式至少须配置 1 个 Builder 端点` };
  }

  const rawRpcLines = draft.rpcUrlsText
    .split(/[\r\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (rawRpcLines.length > B.rpcUrlsMaxCount) {
    return { ok: false, error: `备选主网 HTTP RPC 节点最多配置 ${B.rpcUrlsMaxCount} 个` };
  }
  const rpcUrls: string[] = [];
  const seenRpc = new Set<string>();
  for (let i = 0; i < rawRpcLines.length; i++) {
    const entry = rawRpcLines[i]!;
    if (!validFlashLoopHttpRpcUrl(entry)) {
      return { ok: false, error: `第 ${i + 1} 个备选 RPC URL 无效（须为 https:// 或本机/内网 http://，禁带账密或 hash）` };
    }
    if (!seenRpc.has(entry)) {
      seenRpc.add(entry);
      rpcUrls.push(entry);
    }
  }

  const hedgeRatio = parseFiniteNum(draft.hedgeRatio, B.hedgeRatio.min, B.hedgeRatio.max, 'STRC 对冲比率');
  if (!hedgeRatio.ok) return hedgeRatio;
  const hedgeSpread = parseFiniteNum(
    draft.hedgeMaxSpreadBps,
    B.hedgeMaxSpreadBps.min,
    B.hedgeMaxSpreadBps.max,
    '对冲盘口点差上限(bps)',
    true,
  );
  if (!hedgeSpread.ok) return hedgeSpread;
  const maxStrcDrop = parseFiniteNum(draft.maxStrcDropPct, B.maxStrcDropPct.min, B.maxStrcDropPct.max, 'STRC 急跌熔断阈值(%)');
  if (!maxStrcDrop.ok) return maxStrcDrop;
  const cooldown = parseFiniteNum(draft.cooldownSec, B.cooldownSec.min, B.cooldownSec.max, 'STRC 急跌后暂停开仓(秒)', true);
  if (!cooldown.ok) return cooldown;
  const maxReverts = parseFiniteNum(
    draft.maxConsecutiveReverts,
    B.maxConsecutiveReverts.min,
    B.maxConsecutiveReverts.max,
    '连续失败熔断次数',
    true,
  );
  if (!maxReverts.ok) return maxReverts;

  return {
    ok: true,
    config: {
      enabled: draft.enabled,
      minDiscountPct: firstRung.minDiscountPct,
      discountLadderEnabled: true,
      discountLadder,
      maxDiscountPct,
      crDropStepPct,
      minCappedCr,
      targetExitCrRatioPct,
      equityPerTradeUsdc: roundScale(equity.value, 100),
      maxTotalDebtUsdc: roundScale(maxTotalDebt.value, 100),
      targetSafeLtvPct: firstRung.targetSafeLtvPct,
      offHoursMaxSafeLtvPct: firstRung.offHoursMaxSafeLtvPct,
      emergencyDeLoopLtvPct: roundScale(emergencyDeLoop.value, 100),
      minMorphoAvailableUsdc: roundScale(minMorphoAvail.value, 100),
      morphoLiquidityBufferPct: roundScale(morphoBuf.value, 100),
      maxMorphoBorrowApyPct,
      marketKey: draft.marketKey,
      routerPreference: draft.routerPreference,
      maxSlippageBps: maxSlip.value,
      submitMode: draft.submitMode,
      maxGasGwei,
      priorityFeeGwei,
      dynamicPriorityFee: draft.dynamicPriorityFee,
      maxBribeEth,
      minEthGas: roundScale(minEthGas.value, 10_000),
      blockDeadlineOffset: blockDeadline.value,
      builderEndpoints,
      mevShareEnabled: draft.mevShareEnabled,
      rpcUrls,
      enableBinanceHedge: draft.enableBinanceHedge,
      hedgeRatio: roundScale(hedgeRatio.value, 1_000),
      hedgeMaxSpreadBps: hedgeSpread.value,
      maxStrcDropPct: roundScale(maxStrcDrop.value, 100),
      cooldownSec: cooldown.value,
      maxConsecutiveReverts: maxReverts.value,
    },
  };
}

// ---- 防周末陈旧 CR 爆仓 LTV / 杠杆 / 健康因子实时预览 ----

export interface FlashLoopLeveragePreviewInput {
  equityUsdc: number;
  vaultMaxLtvBps: number;
  cappedCr: number | null;
  liveEstimatedCr: number | null;
  spotApyPriceUsdc: number | null;
  oraclePriceUsdc: number | null;
  morphoAvailableUsdc: number | null;
  morphoLiquidityBufferPct: number;
  currentDebtUsdc?: number;
  maxTotalDebtUsdc?: number;
  /** 折价阶梯（唯一入场配置）；折价未到首档时按首档预览（与手动开仓一致）。 */
  discountLadder: readonly (FlashLoopDiscountLadderRung | FlashLoopDiscountLadderRungDraft)[];
  currentDiscountPct?: number | null;
  offHours?: boolean;
  /** 是否存在真实的链上金库 vaultState（未绑定金库时回退 LLTV-400 且不触发合约钳制告警）。 */
  hasOnchainVaultState?: boolean;
}
export interface FlashLoopLeveragePreview {
  valid: boolean;
  conservativeAnchorCr: number | null;
  weekendClamped: boolean;
  targetOracleLtvCapBps: number;
  targetOracleLtvCapPct: number;
  estFlashUsdc: number;
  estTotalUsdc: number;
  estLeverage: number;
  estApyOut: number;
  estOracleHf: number | null;
  estRealAnchorHf: number | null;
  cappedBy: 'none' | 'weekend_cr' | 'vault_ltv' | 'morpho_liquidity' | 'debt_cap' | 'insufficient_inputs';
  note: string;
  activeLadderRungIndex?: number | null;
  activeMaxDebtSharePct?: number | null;
  vaultMaxLtvClamped?: boolean;
}

function parsePreviewLadderRungs(
  rungs: readonly (FlashLoopDiscountLadderRung | FlashLoopDiscountLadderRungDraft)[] | undefined,
): FlashLoopDiscountLadderRung[] {
  if (!Array.isArray(rungs) || rungs.length === 0) return [];
  const out: FlashLoopDiscountLadderRung[] = [];
  for (const r of rungs) {
    const minDiscountPct = Number(r.minDiscountPct);
    const maxDebtSharePct = Number(r.maxDebtSharePct);
    const targetSafeLtvPct = Number(r.targetSafeLtvPct);
    const offHoursMaxSafeLtvPct = Number(r.offHoursMaxSafeLtvPct);
    if (
      Number.isFinite(minDiscountPct) && minDiscountPct > 0
      && Number.isFinite(maxDebtSharePct) && maxDebtSharePct > 0
      && Number.isFinite(targetSafeLtvPct) && targetSafeLtvPct > 0
      && Number.isFinite(offHoursMaxSafeLtvPct) && offHoursMaxSafeLtvPct > 0
    ) {
      out.push({ minDiscountPct, maxDebtSharePct, targetSafeLtvPct, offHoursMaxSafeLtvPct });
    }
  }
  return out;
}

export function previewFlashLoopLeverage(input: FlashLoopLeveragePreviewInput): FlashLoopLeveragePreview {
  const {
    equityUsdc,
    vaultMaxLtvBps,
    cappedCr,
    liveEstimatedCr,
    spotApyPriceUsdc,
    oraclePriceUsdc,
    morphoAvailableUsdc,
    morphoLiquidityBufferPct,
    currentDebtUsdc = 0,
    maxTotalDebtUsdc = Number.POSITIVE_INFINITY,
    discountLadder,
    currentDiscountPct = null,
    offHours = false,
    hasOnchainVaultState = Number.isFinite(vaultMaxLtvBps) && vaultMaxLtvBps > 0,
  } = input;

  const parsedRungs = parsePreviewLadderRungs(discountLadder);
  let activeLadderRungIndex: number | null = null;
  if (currentDiscountPct !== null && Number.isFinite(currentDiscountPct)) {
    for (let i = parsedRungs.length - 1; i >= 0; i--) {
      if (currentDiscountPct >= parsedRungs[i]!.minDiscountPct) {
        activeLadderRungIndex = i;
        break;
      }
    }
  }
  const activeRung = activeLadderRungIndex !== null ? parsedRungs[activeLadderRungIndex]! : (parsedRungs[0] ?? null);
  const effectiveTargetSafeLtvPct = activeRung
    ? (offHours ? Math.min(activeRung.targetSafeLtvPct, activeRung.offHoursMaxSafeLtvPct) : activeRung.targetSafeLtvPct)
    : Number.NaN;
  const activeMaxDebtSharePct = activeRung ? activeRung.maxDebtSharePct : null;
  const effectiveMaxTotalDebtUsdc = activeRung && Number.isFinite(maxTotalDebtUsdc)
    ? (maxTotalDebtUsdc * activeRung.maxDebtSharePct) / 100
    : maxTotalDebtUsdc;
  const maxConfiguredTargetLtvPct = parsedRungs.length > 0 ? Math.max(...parsedRungs.map(r => r.targetSafeLtvPct)) : 0;
  const safeVaultMaxBps = Number.isFinite(vaultMaxLtvBps) && vaultMaxLtvBps > 0
    ? Math.floor(vaultMaxLtvBps)
    : (MORPHO_APY_USDC_LLTV_BPS - 400);
  const vaultMaxLtvClamped = Boolean(hasOnchainVaultState && safeVaultMaxBps < Math.round(maxConfiguredTargetLtvPct * 100));

  if (
    !Number.isFinite(equityUsdc) || equityUsdc <= 0
    || !Number.isFinite(effectiveTargetSafeLtvPct) || effectiveTargetSafeLtvPct <= 0
    || cappedCr === null || !Number.isFinite(cappedCr) || cappedCr <= 0
  ) {
    return {
      valid: false,
      conservativeAnchorCr: null,
      weekendClamped: false,
      targetOracleLtvCapBps: 0,
      targetOracleLtvCapPct: 0,
      estFlashUsdc: 0,
      estTotalUsdc: 0,
      estLeverage: 1,
      estApyOut: 0,
      estOracleHf: null,
      estRealAnchorHf: null,
      cappedBy: 'insufficient_inputs',
      note: '等待链上 Capped CR 与配置参数就绪',
      activeLadderRungIndex,
      activeMaxDebtSharePct,
      vaultMaxLtvClamped,
    };
  }

  const effectiveAnchorCr = liveEstimatedCr !== null && Number.isFinite(liveEstimatedCr) && liveEstimatedCr > 0
    ? Math.min(cappedCr, liveEstimatedCr)
    : cappedCr;
  const weekendClamped = effectiveAnchorCr < cappedCr - 1e-6;

  const targetSafeBps = Math.round(effectiveTargetSafeLtvPct * 100);
  const targetOracleLtvCapBps = computeRealAnchorLtvCapBps(
    targetSafeBps,
    cappedCr,
    effectiveAnchorCr,
    safeVaultMaxBps,
  );
  const targetOracleLtvCapPct = targetOracleLtvCapBps / 100;

  if (
    targetOracleLtvCapBps <= 0
    || spotApyPriceUsdc === null || !Number.isFinite(spotApyPriceUsdc) || spotApyPriceUsdc <= 0
    || oraclePriceUsdc === null || !Number.isFinite(oraclePriceUsdc) || oraclePriceUsdc <= 0
  ) {
    return {
      valid: false,
      conservativeAnchorCr: effectiveAnchorCr,
      weekendClamped,
      targetOracleLtvCapBps,
      targetOracleLtvCapPct,
      estFlashUsdc: 0,
      estTotalUsdc: equityUsdc,
      estLeverage: 1,
      estApyOut: 0,
      estOracleHf: null,
      estRealAnchorHf: null,
      cappedBy: 'insufficient_inputs',
      note: '等待 Morpho 预言机价与 apyUSD 现货价就绪',
      activeLadderRungIndex,
      activeMaxDebtSharePct,
      vaultMaxLtvClamped,
    };
  }

  const k = (targetOracleLtvCapBps / 10_000) * (oraclePriceUsdc / spotApyPriceUsdc);
  let estFlashUsdc = k >= 0.995 ? equityUsdc * 10 : (equityUsdc * k) / (1 - k);
  let cappedBy: FlashLoopLeveragePreview['cappedBy'] = weekendClamped
    ? 'weekend_cr'
    : (hasOnchainVaultState && safeVaultMaxBps < targetSafeBps ? 'vault_ltv' : 'none');

  const remainingDebt = Math.max(0, effectiveMaxTotalDebtUsdc - Math.max(0, currentDebtUsdc));
  if (estFlashUsdc > remainingDebt) {
    estFlashUsdc = remainingDebt;
    cappedBy = 'debt_cap';
  }
  if (morphoAvailableUsdc !== null && Number.isFinite(morphoAvailableUsdc)) {
    const safeCap = Math.max(0, morphoAvailableUsdc) * (Math.min(100, Math.max(1, morphoLiquidityBufferPct)) / 100);
    if (estFlashUsdc > safeCap) {
      estFlashUsdc = safeCap;
      cappedBy = 'morpho_liquidity';
    }
  }
  estFlashUsdc = Math.max(0, Math.floor(estFlashUsdc * 100) / 100);
  const estTotalUsdc = equityUsdc + estFlashUsdc;
  const estLeverage = equityUsdc > 0 ? estTotalUsdc / equityUsdc : 1;
  const estApyOut = estTotalUsdc / spotApyPriceUsdc;
  const collateralOracleUsd = estApyOut * oraclePriceUsdc;
  const oracleLtv = collateralOracleUsd > 0 ? estFlashUsdc / collateralOracleUsd : 0;
  const lltv = MORPHO_APY_USDC_LLTV_BPS / 10_000;
  const estOracleHf = oracleLtv > 0 ? lltv / oracleLtv : null;
  const crRatio = cappedCr > 0 ? effectiveAnchorCr / cappedCr : 1;
  const estRealAnchorHf = estOracleHf !== null ? estOracleHf * crRatio : null;

  const rungPrefix = activeRung && activeLadderRungIndex !== null
    ? `阶梯第 ${activeLadderRungIndex + 1} 档（≥${activeRung.minDiscountPct}% · 负债上限 ${activeRung.maxDebtSharePct}%）：`
    : (activeRung ? `当前折价未达首档 ${activeRung.minDiscountPct}%，按首档预览（手动开仓口径）：` : '');

  let note: string;
  if (cappedBy === 'morpho_liquidity') {
    note = estFlashUsdc <= 0
      ? 'Morpho 缓冲后可借额为零，当前无法开新杠杆仓'
      : '已按 Morpho 可用流动性安全缓冲自动缩量，避免竞态 revert';
  } else if (cappedBy === 'debt_cap') {
    note = activeRung
      ? `${rungPrefix}已达本档累计负债上限，等待更深折价解锁后续档位`
      : '已按最大总负债上限自动缩量';
  } else if (weekendClamped) {
    note = `${rungPrefix}美股/周末 STRC 走弱：已自动将链上 LTV 硬顶从 ${effectiveTargetSafeLtvPct.toFixed(1)}% 下压至 ${targetOracleLtvCapPct.toFixed(2)}%，防止周一开盘 Chainlink CR 补跌击穿 86% 清算线`;
  } else if (cappedBy === 'vault_ltv') {
    note = `${rungPrefix}已受金库合约链上硬顶 ${(safeVaultMaxBps / 100).toFixed(2)}% 约束`;
  } else {
    note = `${rungPrefix}按目标安全 LTV ${targetOracleLtvCapPct.toFixed(2)}% 规划单块 0% 闪电贷杠杆`;
  }

  return {
    valid: true,
    conservativeAnchorCr: effectiveAnchorCr,
    weekendClamped,
    targetOracleLtvCapBps,
    targetOracleLtvCapPct,
    estFlashUsdc,
    estTotalUsdc,
    estLeverage,
    estApyOut,
    estOracleHf,
    estRealAnchorHf,
    cappedBy,
    note,
    activeLadderRungIndex,
    activeMaxDebtSharePct,
    vaultMaxLtvClamped,
  };
}

// ---- 私有仓 MorphoLoopVault profile.json 导入与 5 元组绑定校验 ----

export interface ParsedMorphoLoopProfile {
  vaultAddress: string;
  expectedCodeHash: string;
  marketId: string;
  owner?: string;
  operator?: string;
  adapterAddress?: string;
  adapterCodeHash?: string;
}

/** 解析私有合约仓导出的 MorphoLoopVault profile.json（零私钥，强校验主网链号、Morpho 市场与代码指纹）。 */
export function parseFlashLoopProfileJson(
  raw: string,
): { ok: true; profile: ParsedMorphoLoopProfile } | { ok: false; error: string } {
  const env = parseVaultProfileEnvelope(raw, 'MorphoLoopVault');
  if (!env.ok) return env;
  const { obj, vaultAddress, expectedCodeHash } = env;

  if (obj.morpho !== undefined && obj.morpho !== null && obj.morpho !== '') {
    if (typeof obj.morpho !== 'string' || obj.morpho.trim().toLowerCase() !== APYX_CONTRACTS.morphoBlue.toLowerCase()) {
      return { ok: false, error: `profile.json 的 morpho 与以太坊主网 Morpho Blue (${APYX_CONTRACTS.morphoBlue}) 不一致` };
    }
  }

  const marketId = typeof obj.marketId === 'string' ? obj.marketId.trim().toLowerCase() : '';
  const marketSpec = isValidBytes32Hex(marketId) ? findFlashLoopMarketById(marketId) : null;
  if (!marketSpec) {
    return { ok: false, error: 'profile.json 的 marketId 不在已支持的 Morpho 市场（apyUSD/USDC 或 apyUSD/apxUSD）白名单中' };
  }

  if (obj.marketParams !== undefined && obj.marketParams !== null) {
    if (typeof obj.marketParams !== 'object' || Array.isArray(obj.marketParams)) {
      return { ok: false, error: 'profile.json 的 marketParams 须为对象' };
    }
    const mp = obj.marketParams as Record<string, unknown>;
    if (typeof mp.loanToken !== 'string' || mp.loanToken.trim().toLowerCase() !== marketSpec.loanToken.toLowerCase()) {
      return { ok: false, error: `profile.json 的 marketParams.loanToken 与 ${marketSpec.label} 借出代币 (${marketSpec.loanToken}) 不一致` };
    }
    if (typeof mp.collateralToken !== 'string' || mp.collateralToken.trim().toLowerCase() !== marketSpec.collateralToken.toLowerCase()) {
      return { ok: false, error: `profile.json 的 marketParams.collateralToken 与主网 apyUSD (${marketSpec.collateralToken}) 不一致` };
    }
    if (marketSpec.oracle && (typeof mp.oracle !== 'string' || mp.oracle.trim().toLowerCase() !== marketSpec.oracle.toLowerCase())) {
      return { ok: false, error: `profile.json 的 marketParams.oracle 与 ${marketSpec.label} 市场预言机不一致` };
    }
    if (typeof mp.irm !== 'string' || mp.irm.trim().toLowerCase() !== marketSpec.irm.toLowerCase()) {
      return { ok: false, error: `profile.json 的 marketParams.irm 与 ${marketSpec.label} 市场 IRM 不一致` };
    }
    const lltvStr = typeof mp.lltv === 'string' || typeof mp.lltv === 'number' ? String(mp.lltv).trim() : '';
    if (!/^\d+$/.test(lltvStr) || BigInt(lltvStr) !== marketSpec.lltv18) {
      return { ok: false, error: 'profile.json 的 marketParams.lltv 与 86% LLTV 不一致' };
    }
  }

  const roles = parseVaultProfileRoles(obj, vaultAddress);
  if (!roles.ok) return roles;
  const { owner, operator } = roles;

  const rawAdapterAddr = obj.adapterAddress ?? obj.poolSwapAdapterAddress;
  const rawAdapterHash = obj.adapterCodeHash ?? obj.poolSwapAdapterCodeHash;
  let adapterAddress: string | undefined;
  let adapterCodeHash: string | undefined;
  const hasAnyAdapterField = (rawAdapterAddr !== undefined && rawAdapterAddr !== null && rawAdapterAddr !== '')
    || (rawAdapterHash !== undefined && rawAdapterHash !== null && rawAdapterHash !== '');
  if (hasAnyAdapterField) {
    if (typeof rawAdapterAddr !== 'string' || !isNonZeroEthAddress(rawAdapterAddr)) {
      return { ok: false, error: 'profile.json 中的 adapterAddress 须为有效的非零以太坊地址' };
    }
    if (typeof rawAdapterHash !== 'string' || !isValidExpectedCodeHashInput(rawAdapterHash)) {
      return { ok: false, error: 'profile.json 配置 PoolSwapAdapter 时须同时提供有效的 32 字节 adapterCodeHash' };
    }
    const cleanAdapter = rawAdapterAddr.trim();
    if (
      cleanAdapter.toLowerCase() === vaultAddress.toLowerCase()
      || (owner && cleanAdapter.toLowerCase() === owner.toLowerCase())
      || (operator && !isZeroEthAddress(operator) && cleanAdapter.toLowerCase() === operator.toLowerCase())
    ) {
      return { ok: false, error: 'profile.json 中的 adapterAddress 不能与 vaultAddress / owner / operator 重合' };
    }
    adapterAddress = cleanAdapter;
    adapterCodeHash = rawAdapterHash.trim().toLowerCase();
  }

  return {
    ok: true,
    profile: {
      vaultAddress,
      expectedCodeHash,
      marketId,
      ...(owner ? { owner } : {}),
      ...(operator ? { operator } : {}),
      ...(adapterAddress && adapterCodeHash ? { adapterAddress, adapterCodeHash } : {}),
    },
  };
}

// ---- 金库 v2 11 项静态护栏草稿与 5 元组绑定校验 ----

export interface FlashLoopGuardDraft {
  maxBuyPrice: string;
  minSellPrice: string;
  emergencyMinSellPrice: string;
  maxLtvBps: string;
  emergencyLtvBps: string;
  maxTotalDebt: string;
  maxDebtIncreasePerTx: string;
  maxEquityPerTx: string;
  maxEquityTopUpPerTx: string;
  maxBribeEth: string;
  allowOperatorDeLoop: boolean;
}

export const DEFAULT_FLASH_LOOP_GUARD_DRAFT: FlashLoopGuardDraft = {
  maxBuyPrice: '1.26',
  minSellPrice: '1.28',
  emergencyMinSellPrice: '1.00',
  maxLtvBps: '6800',
  emergencyLtvBps: '7500',
  maxTotalDebt: '50000',
  maxDebtIncreasePerTx: '25000',
  maxEquityPerTx: '20000',
  maxEquityTopUpPerTx: '2000',
  maxBribeEth: '0',
  allowOperatorDeLoop: true,
};

export const FLASH_LOOP_MARKET_GUARD_DRAFT_PRICES: Readonly<Record<
  FlashLoopMarketKey,
  Pick<FlashLoopGuardDraft, 'maxBuyPrice' | 'minSellPrice' | 'emergencyMinSellPrice'>
>> = {
  'apyusd-usdc': {
    maxBuyPrice: '1.26',
    minSellPrice: '1.28',
    emergencyMinSellPrice: '1.00',
  },
  'apyusd-apxusd': {
    maxBuyPrice: '1.43',
    minSellPrice: '1.44',
    emergencyMinSellPrice: '1.15',
  },
};

export function defaultFlashLoopGuardDraftForMarket(
  marketKey: FlashLoopMarketKey = 'apyusd-usdc',
  base?: Partial<FlashLoopGuardDraft>,
): FlashLoopGuardDraft {
  const prices = FLASH_LOOP_MARKET_GUARD_DRAFT_PRICES[marketKey] ?? FLASH_LOOP_MARKET_GUARD_DRAFT_PRICES['apyusd-usdc'];
  return {
    ...DEFAULT_FLASH_LOOP_GUARD_DRAFT,
    ...base,
    ...prices,
  };
}

function fmtPrice2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

/**
 * 按实时预言机参考价（loan/apyUSD）推算贴合当前净值的静态护栏三价：
 * - apyusd-usdc：买 ≤ 0.94×ref（覆盖 -8% 插针并留 2% 裕度），卖 ≥ max(买+0.02, 0.955×ref)（放行 97.5% 回归），紧急卖 ≥ 0.75×ref；
 * - apyusd-apxusd：买 ≤ 0.972×ref（覆盖 -3.5% 纯汇率折价），卖 ≥ max(买+0.01, 0.979×ref)（放行 98.5% 回归），紧急卖 ≥ 0.78×ref；
 * - 始终严守 minSellPrice > maxBuyPrice >= emergencyMinSellPrice，且落在前端合理边界与 [0.25x, 2.5x]（紧急 [0.15x, 2.5x]）内。
 */
export function recommendFlashLoopGuardDraft(
  referencePrice: number | null | undefined,
  marketKey: FlashLoopMarketKey = 'apyusd-usdc',
  base?: Partial<FlashLoopGuardDraft>,
  strategyConfig?: Partial<Pick<FlashLoopConfig, 'discountLadder'>> | null,
): FlashLoopGuardDraft {
  const b = FLASH_LOOP_GUARD_UI_BOUNDS;
  const marketSpec = getFlashLoopMarket(marketKey);
  const lltvBps = marketSpec.lltvBps;
  const fallbackRaw = defaultFlashLoopGuardDraftForMarket(marketKey, base);
  const maxLtvVal = Number(fallbackRaw.maxLtvBps.trim());
  const emgLtvVal = Number(fallbackRaw.emergencyLtvBps.trim());
  const emergencyFloorAllowed = Number.isInteger(maxLtvVal)
    && Number.isInteger(emgLtvVal)
    && emgLtvVal > 0
    && emgLtvVal >= maxLtvVal + b.minEmergencyLtvGapBps;

  const ladderTargets = Array.isArray(strategyConfig?.discountLadder)
    ? strategyConfig.discountLadder
      .map(r => r?.targetSafeLtvPct)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    : [];
  const maxTargetLtvPct = ladderTargets.length > 0 ? Math.max(...ladderTargets) : 0;
  let recommendedMaxLtvBps = fallbackRaw.maxLtvBps;
  let recommendedEmgLtvBps = fallbackRaw.emergencyLtvBps;
  if (maxTargetLtvPct > 68) {
    const maxAllowedBps = Math.max(b.maxLtvBpsMin, lltvBps - 300);
    const recMaxBps = Math.min(maxAllowedBps, Math.max(6_800, Math.round(maxTargetLtvPct * 100) + 100));
    recommendedMaxLtvBps = String(recMaxBps);
    if (emergencyFloorAllowed) {
      const minEmg = recMaxBps + b.minEmergencyLtvGapBps;
      const curEmg = Number.isInteger(emgLtvVal) ? emgLtvVal : 0;
      recommendedEmgLtvBps = String(Math.min(lltvBps - 1, Math.max(curEmg, minEmg)));
    } else {
      recommendedEmgLtvBps = '0';
    }
  }

  const ltvBasePatch: Pick<FlashLoopGuardDraft, 'maxLtvBps' | 'emergencyLtvBps'> = {
    maxLtvBps: recommendedMaxLtvBps,
    emergencyLtvBps: recommendedEmgLtvBps,
  };
  const fallback: FlashLoopGuardDraft = emergencyFloorAllowed
    ? { ...fallbackRaw, ...ltvBasePatch }
    : { ...fallbackRaw, ...ltvBasePatch, emergencyMinSellPrice: fallbackRaw.minSellPrice };

  if (typeof referencePrice !== 'number' || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return fallback;
  }

  let minCents = Math.max(
    Math.ceil(Number(b.maxBuyPriceMinRaw) / 1e6),
    Math.ceil(referencePrice * b.referencePriceMinRatio * 100 - 1e-9),
  );
  if (minCents / 100 < referencePrice * b.referencePriceMinRatio) minCents += 1;
  let maxCents = Math.min(
    Math.floor(Number(b.minSellPriceMaxRaw) / 1e6),
    Math.floor(referencePrice * b.referencePriceMaxRatio * 100 + 1e-9),
  );
  if (maxCents / 100 > referencePrice * b.referencePriceMaxRatio) maxCents -= 1;
  if (!Number.isFinite(minCents) || !Number.isFinite(maxCents) || maxCents - minCents < 1) {
    return fallback;
  }

  const isApx = marketKey === 'apyusd-apxusd';
  const buyRatio = isApx ? 0.972 : 0.94;
  const sellRatio = isApx ? 0.979 : 0.955;
  const minGapCents = isApx ? 1 : 2;
  const emgRatio = isApx ? 0.78 : 0.75;

  const clampCents = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v)));
  const maxBuyCents = clampCents(referencePrice * buyRatio * 100, minCents, maxCents - 1);
  const minSellCents = clampCents(Math.max(maxBuyCents + minGapCents, referencePrice * sellRatio * 100), maxBuyCents + 1, maxCents);

  let emgCents = minSellCents;
  if (emergencyFloorAllowed) {
    let emgMinCents = Math.max(
      Math.ceil(Number(b.emergencyMinSellPriceMinRaw) / 1e6),
      Math.ceil(referencePrice * b.referencePriceEmergencyMinRatio * 100 - 1e-9),
    );
    if (emgMinCents / 100 < referencePrice * b.referencePriceEmergencyMinRatio) emgMinCents += 1;
    if (emgMinCents <= maxBuyCents) {
      emgCents = clampCents(referencePrice * emgRatio * 100, emgMinCents, maxBuyCents);
    } else if (emgMinCents <= minSellCents) {
      emgCents = clampCents(referencePrice * emgRatio * 100, emgMinCents, minSellCents);
    }
  }

  return {
    ...DEFAULT_FLASH_LOOP_GUARD_DRAFT,
    ...base,
    ...ltvBasePatch,
    maxBuyPrice: fmtPrice2(maxBuyCents / 100),
    minSellPrice: fmtPrice2(minSellCents / 100),
    emergencyMinSellPrice: fmtPrice2(emgCents / 100),
  };
}

export { FLASH_LOOP_MARKET_DEFAULTS, getDefaultFlashLoopConfigForMarket, getFlashLoopMinDiscountMin };

export function guardDraftFromFlashLoopSerialized(
  cfg: SerializedFlashLoopGuardConfig | SerializedFlashLoopVaultState | null | undefined,
  loanDecimals: number = APYX_DECIMALS.usdc,
): FlashLoopGuardDraft {
  if (!cfg) return { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT };
  const emgRaw = rawToString(cfg.emergencyMinSellPrice);
  const maxDebtIncRaw = rawToString(cfg.maxDebtIncreasePerTx);
  const maxBribeRaw = rawToString(cfg.maxBribeWei);
  return {
    maxBuyPrice: format1e8(rawToString(cfg.maxBuyPrice), 8),
    minSellPrice: format1e8(rawToString(cfg.minSellPrice), 8),
    emergencyMinSellPrice: emgRaw ? format1e8(emgRaw, 8) : DEFAULT_FLASH_LOOP_GUARD_DRAFT.emergencyMinSellPrice,
    maxLtvBps: String(cfg.maxLtvBps),
    emergencyLtvBps: cfg.emergencyLtvBps !== undefined ? String(cfg.emergencyLtvBps) : DEFAULT_FLASH_LOOP_GUARD_DRAFT.emergencyLtvBps,
    maxTotalDebt: formatRawToken(rawToString(cfg.maxTotalDebt), loanDecimals, loanDecimals),
    maxDebtIncreasePerTx: maxDebtIncRaw ? formatRawToken(maxDebtIncRaw, loanDecimals, loanDecimals) : DEFAULT_FLASH_LOOP_GUARD_DRAFT.maxDebtIncreasePerTx,
    maxEquityPerTx: formatRawToken(rawToString(cfg.maxEquityPerTx), loanDecimals, loanDecimals),
    maxEquityTopUpPerTx: formatRawToken(rawToString(cfg.maxEquityTopUpPerTx), loanDecimals, loanDecimals),
    maxBribeEth: maxBribeRaw ? formatRawToken(maxBribeRaw, 18, 18) : DEFAULT_FLASH_LOOP_GUARD_DRAFT.maxBribeEth,
    allowOperatorDeLoop: Boolean(cfg.allowOperatorDeLoop),
  };
}

function parseGuardPrice1e8(
  raw: string,
  label: string,
  opts: {
    minRaw: bigint;
    maxRaw: bigint;
    referencePrice?: number | null;
    minRefRatio: number;
    maxRefRatio: number;
  },
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const syntax = parseDecimalToScaledString(trimmed, 8, label, { minRaw: 1n });
  if (!syntax.ok) {
    return {
      ok: false,
      error: `${label} 须为正小数单价（单位 loanToken / apyUSD，最多 8 位小数，例如 1.02）`,
    };
  }
  const scaled = BigInt(syntax.value);
  if (scaled > opts.maxRaw) {
    return {
      ok: false,
      error: `${label}（${trimmed}）超出前端合理单价上限 ${format1e8(opts.maxRaw.toString(), 2)}（单位须为 loanToken / apyUSD 小数单价，如 1.02；请勿填入百分比、bps 或 1e8 原始整数）`,
    };
  }
  if (scaled < opts.minRaw) {
    return {
      ok: false,
      error: `${label}（${trimmed}）低于前端合理单价下限 ${format1e8(opts.minRaw.toString(), 2)}（单位须为 loanToken / apyUSD 小数单价，如 1.02；请核对小数位是否填错或倒置精度）`,
    };
  }
  if (typeof opts.referencePrice === 'number' && Number.isFinite(opts.referencePrice) && opts.referencePrice > 0) {
    const minProd = opts.referencePrice * opts.minRefRatio * 1e8;
    const maxProd = opts.referencePrice * opts.maxRefRatio * 1e8;
    if (!Number.isFinite(minProd) || !Number.isFinite(maxProd)) {
      return {
        ok: false,
        error: `${label} 无法核对参考价区间：预言机参考价数值溢出，请先刷新独立节点快照后重试`,
      };
    }
    const refMinRaw = BigInt(Math.max(1, Math.floor(minProd)));
    const refMaxRaw = BigInt(Math.max(1, Math.ceil(maxProd)));
    if (scaled < refMinRaw || scaled > refMaxRaw) {
      return {
        ok: false,
        error: `${label}（${trimmed}）偏离当前预言机参考价（${opts.referencePrice.toFixed(4)} loan/apyUSD）过大，合理区间约 ${(opts.referencePrice * opts.minRefRatio).toFixed(4)}–${(opts.referencePrice * opts.maxRefRatio).toFixed(4)}（请确认单价单位，防误签错位护栏）`,
      };
    }
  }
  return syntax;
}

export function validateFlashLoopGuardDraft(
  draft: FlashLoopGuardDraft,
  marketLltvRaw: RawNumeric | null | undefined = MORPHO_APY_USDC_LLTV_18,
  loanDecimals: number = APYX_DECIMALS.usdc,
  options: { referencePrice?: number | null } = {},
): { ok: true; guardConfig: SerializedFlashLoopGuardConfig } | { ok: false; error: string } {
  const b = FLASH_LOOP_GUARD_UI_BOUNDS;
  const maxBuyPrice = parseGuardPrice1e8(draft.maxBuyPrice, '静态最高买价 (loan/apyUSD)', {
    minRaw: b.maxBuyPriceMinRaw,
    maxRaw: b.maxBuyPriceMaxRaw,
    referencePrice: options.referencePrice,
    minRefRatio: b.referencePriceMinRatio,
    maxRefRatio: b.referencePriceMaxRatio,
  });
  if (!maxBuyPrice.ok) return maxBuyPrice;

  const minSellPrice = parseGuardPrice1e8(draft.minSellPrice, '静态最低卖价 (loan/apyUSD)', {
    minRaw: b.minSellPriceMinRaw,
    maxRaw: b.minSellPriceMaxRaw,
    referencePrice: options.referencePrice,
    minRefRatio: b.referencePriceMinRatio,
    maxRefRatio: b.referencePriceMaxRatio,
  });
  if (!minSellPrice.ok) return minSellPrice;

  const emergencyMinSellPrice = parseGuardPrice1e8(draft.emergencyMinSellPrice, '紧急降杠杆最低卖价 (loan/apyUSD)', {
    minRaw: b.emergencyMinSellPriceMinRaw,
    maxRaw: b.emergencyMinSellPriceMaxRaw,
    referencePrice: options.referencePrice,
    minRefRatio: b.referencePriceEmergencyMinRatio,
    maxRefRatio: b.referencePriceMaxRatio,
  });
  if (!emergencyMinSellPrice.ok) return emergencyMinSellPrice;
  if (BigInt(emergencyMinSellPrice.value) > BigInt(minSellPrice.value)) {
    return {
      ok: false,
      error: `紧急降杠杆最低卖价（${draft.emergencyMinSellPrice.trim()}）不能高于静态最低卖价 minSellPrice（${draft.minSellPrice.trim()}）`,
    };
  }

  const ltvCap = maxLtvBpsUpperBound(marketLltvRaw);
  const maxLtvBps = parseFiniteNum(draft.maxLtvBps, b.maxLtvBpsMin, ltvCap, '链上 LTV 硬顶(bps，须严格低于 LLTV)', true);
  if (!maxLtvBps.ok) return maxLtvBps;

  const emergencyLtvBps = parseFiniteNum(draft.emergencyLtvBps, 0, b.maxLtvBpsAbsoluteMax, '紧急降杠杆触发 LTV(bps)', true);
  if (!emergencyLtvBps.ok) return emergencyLtvBps;
  if (BigInt(emergencyMinSellPrice.value) < BigInt(minSellPrice.value)) {
    if (emergencyLtvBps.value < maxLtvBps.value + b.minEmergencyLtvGapBps) {
      return {
        ok: false,
        error: `启用紧急低卖价（emergencyMinSellPrice < minSellPrice）时，紧急 LTV 阈值须至少高于 maxLtvBps + ${b.minEmergencyLtvGapBps} bps`,
      };
    }
    if (emergencyLtvBps.value > ltvCap) {
      return { ok: false, error: '紧急降杠杆触发 LTV 须严格低于当前 Morpho 市场清算阈值 LLTV' };
    }
  } else if (emergencyLtvBps.value !== 0) {
    if (emergencyLtvBps.value < maxLtvBps.value) {
      return { ok: false, error: '紧急降杠杆触发 LTV 非零时不得低于链上 LTV 硬顶 maxLtvBps' };
    }
    if (emergencyLtvBps.value > ltvCap) {
      return { ok: false, error: '紧急降杠杆触发 LTV 须严格低于当前 Morpho 市场清算阈值 LLTV' };
    }
  }

  const maxTotalDebt = parseDecimalToScaledString(draft.maxTotalDebt, loanDecimals, '总债务硬顶', {
    minRaw: b.maxTotalDebtMinRaw,
    maxRaw: b.maxTotalDebtMaxRaw,
  });
  if (!maxTotalDebt.ok) return maxTotalDebt;

  const maxDebtIncreasePerTx = parseDecimalToScaledString(draft.maxDebtIncreasePerTx, loanDecimals, '单笔新增债务上限', {
    minRaw: b.maxDebtIncreasePerTxMinRaw,
    maxRaw: b.maxDebtIncreasePerTxMaxRaw,
  });
  if (!maxDebtIncreasePerTx.ok) return maxDebtIncreasePerTx;

  const maxEquityPerTx = parseDecimalToScaledString(draft.maxEquityPerTx, loanDecimals, '单笔自有本金硬顶', {
    minRaw: b.maxEquityPerTxMinRaw,
    maxRaw: b.maxEquityPerTxMaxRaw,
  });
  if (!maxEquityPerTx.ok) return maxEquityPerTx;

  const maxEquityTopUpPerTx = parseDecimalToScaledString(
    draft.maxEquityTopUpPerTx,
    loanDecimals,
    '单笔平仓补债上限',
    { minRaw: b.maxEquityTopUpPerTxMinRaw, maxRaw: b.maxEquityTopUpPerTxMaxRaw },
  );
  if (!maxEquityTopUpPerTx.ok) return maxEquityTopUpPerTx;

  const maxBribeWei = parseDecimalToScaledString(draft.maxBribeEth, 18, '单笔条件贿赂硬顶(ETH)', {
    minRaw: b.maxBribeWeiMinRaw,
    maxRaw: b.maxBribeWeiMaxRaw,
  });
  if (!maxBribeWei.ok) return maxBribeWei;

  if (draft.allowOperatorDeLoop && BigInt(minSellPrice.value) <= BigInt(maxBuyPrice.value)) {
    return { ok: false, error: '开启热钱包平仓时，静态最低卖价必须严格高于静态最高买价（防对敲洗空）' };
  }

  return {
    ok: true,
    guardConfig: {
      maxBuyPrice: maxBuyPrice.value,
      minSellPrice: minSellPrice.value,
      emergencyMinSellPrice: emergencyMinSellPrice.value,
      maxLtvBps: maxLtvBps.value,
      emergencyLtvBps: emergencyLtvBps.value,
      maxTotalDebt: maxTotalDebt.value,
      maxDebtIncreasePerTx: maxDebtIncreasePerTx.value,
      maxEquityPerTx: maxEquityPerTx.value,
      maxEquityTopUpPerTx: maxEquityTopUpPerTx.value,
      maxBribeWei: maxBribeWei.value,
      allowOperatorDeLoop: draft.allowOperatorDeLoop,
    },
  };
}

export function flashLoopGuardSummary(
  cfg: SerializedFlashLoopGuardConfig | SerializedFlashLoopVaultState | null | undefined,
  routes?: { paraswapAllowed?: boolean | null; pendleAllowed?: boolean | null; curveNgAllowed?: boolean | null; adapterAllowed?: boolean | null },
): string {
  if (!cfg) {
    return '推荐 v2 静态护栏：买价 ≤ $1.26 · 卖价 ≥ $1.28 · 紧急卖价 ≥ $1.00 · LTV ≤ 68% · 紧急 LTV 75% · 总债 ≤ $50k · 单笔债增 ≤ $25k · 单笔本金 ≤ $20k · 单笔补债 ≤ $2k · 贿赂顶 0 ETH · 热钱包平仓 开';
  }
  const loanDecimals = 'loanDecimals' in cfg && typeof cfg.loanDecimals === 'number' ? cfg.loanDecimals : APYX_DECIMALS.usdc;
  const ltv = `${(cfg.maxLtvBps / 100).toFixed(2).replace(/\.00$/, '')}%`;
  const emgLtvText = cfg.emergencyLtvBps !== undefined
    ? ` · 紧急 LTV ${cfg.emergencyLtvBps === 0 ? '关闭(0)' : `${(cfg.emergencyLtvBps / 100).toFixed(2).replace(/\.00$/, '')}%`}`
    : '';
  const debtCap = `$${formatRawToken(rawToString(cfg.maxTotalDebt), loanDecimals, 0)}`;
  const debtIncCap = cfg.maxDebtIncreasePerTx !== undefined
    ? ` · 单笔债增 ≤ $${formatRawToken(rawToString(cfg.maxDebtIncreasePerTx), loanDecimals, 0)}`
    : '';
  const equityCap = `$${formatRawToken(rawToString(cfg.maxEquityPerTx), loanDecimals, 0)}`;
  const topUpCap = `$${formatRawToken(rawToString(cfg.maxEquityTopUpPerTx), loanDecimals, 0)}`;
  const buyCap = `$${format1e8(rawToString(cfg.maxBuyPrice), 4)}`;
  const sellFloor = `$${format1e8(rawToString(cfg.minSellPrice), 4)}`;
  const emgSellText = cfg.emergencyMinSellPrice !== undefined
    ? ` · 紧急卖价 ≥ $${format1e8(rawToString(cfg.emergencyMinSellPrice), 4)}`
    : '';
  const bribeText = cfg.maxBribeWei !== undefined
    ? ` · 贿赂顶 ${formatRawToken(rawToString(cfg.maxBribeWei), 18, 4)} ETH`
    : '';
  const budgetText = 'remainingEquityBudget' in cfg && cfg.remainingEquityBudget !== undefined
    ? ` · 剩余本金预算 $${formatRawToken(rawToString(cfg.remainingEquityBudget), loanDecimals, 2)}`
    : '';
  const opDeLoopText = cfg.allowOperatorDeLoop ? '热钱包平仓 开' : '热钱包平仓 关';
  const routeParts: string[] = [];
  if (routes?.paraswapAllowed) routeParts.push('ParaSwap');
  if (routes?.pendleAllowed) routeParts.push('Pendle');
  if (routes?.curveNgAllowed) routeParts.push('Curve NG');
  if (routes?.adapterAllowed) routeParts.push('Adapter');
  const routeText = routes
    ? ` · 白名单 ${routeParts.length > 0 ? routeParts.join('+') : '未开启'}`
    : '';
  return `LTV ≤ ${ltv}${emgLtvText} · 总债 ≤ ${debtCap}${debtIncCap} · 单笔本金 ≤ ${equityCap} · 单笔补债 ≤ ${topUpCap} · 买价 ≤ ${buyCap} · 卖价 ≥ ${sellFloor}${emgSellText}${bribeText}${budgetText} · ${opDeLoopText}${routeText}`;
}

export interface FlashLoopBindDraft {
  vaultAddress: string;
  expectedOwner: string;
  expectedCodeHash: string;
  marketId: string;
  operatorPrivateKey: string;
  rpcUrl: string;
  wsRpcUrl: string;
}

export function validateFlashLoopBindDraft(
  draft: FlashLoopBindDraft,
): {
  ok: true;
  payload: {
    vaultAddress: string;
    expectedOwner: string;
    expectedCodeHash: string;
    marketId: string;
    operatorPrivateKey: string;
    rpcUrl?: string;
    wsRpcUrl?: string;
  };
} | { ok: false; error: string } {
  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: '循环贷金库合约地址须为有效的非零以太坊地址' };
  }
  const expectedOwner = draft.expectedOwner.trim();
  if (!isNonZeroEthAddress(expectedOwner)) {
    return { ok: false, error: '预期冷钱包 Owner 地址为必填项，且不能为零地址' };
  }
  if (expectedOwner.toLowerCase() === vaultAddress.toLowerCase()) {
    return { ok: false, error: '冷钱包 Owner 地址不能与金库合约地址相同' };
  }
  const expectedCodeHash = draft.expectedCodeHash.trim().toLowerCase();
  if (!isValidExpectedCodeHashInput(expectedCodeHash)) {
    return { ok: false, error: 'expectedCodeHash 须为有效的 32 字节 keccak256 哈希（不能为零哈希或空字节码哈希）' };
  }
  const defaultMarketId = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();
  const marketId = draft.marketId.trim() ? draft.marketId.trim().toLowerCase() : defaultMarketId;
  if (!isValidBytes32Hex(marketId) || !findFlashLoopMarketById(marketId)) {
    return { ok: false, error: 'marketId 不在已支持的 Morpho 市场（apyUSD/USDC 或 apyUSD/apxUSD）白名单中' };
  }
  const pk = draft.operatorPrivateKey.trim();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(pk)) {
    return { ok: false, error: 'Operator 代理热私钥须为 64 位十六进制字符串（可带 0x）' };
  }
  const rpc = draft.rpcUrl.trim();
  if (rpc && !validEthRpcUrl(rpc)) {
    return { ok: false, error: '以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash' };
  }
  const ws = draft.wsRpcUrl.trim();
  if (ws && !validWsRpcUrl(ws)) {
    return { ok: false, error: 'WebSocket RPC 须为 wss:// 或本机/内网/Tailscale ws:// 地址，且不能含账密或 hash' };
  }
  return {
    ok: true,
    payload: {
      vaultAddress,
      expectedOwner,
      expectedCodeHash,
      marketId,
      operatorPrivateKey: pk.startsWith('0x') || pk.startsWith('0X') ? `0x${pk.slice(2)}` : `0x${pk}`,
      ...(rpc ? { rpcUrl: rpc } : {}),
      ...(ws ? { wsRpcUrl: ws } : {}),
    },
  };
}

export function buildFlashLoopRpcPatch(input: {
  rpcUrl: string;
  clearRpc?: boolean;
  wsRpcUrl: string;
  clearWsRpc?: boolean;
}): { ok: true; body: { rpcUrl?: string | null; wsRpcUrl?: string | null } } | { ok: false; error: string } {
  const rpcTrim = input.rpcUrl.trim();
  const wsTrim = input.wsRpcUrl.trim();
  const clearRpc = Boolean(input.clearRpc);
  const clearWsRpc = Boolean(input.clearWsRpc);

  const body: { rpcUrl?: string | null; wsRpcUrl?: string | null } = {};
  if (clearRpc) {
    body.rpcUrl = null;
  } else if (rpcTrim) {
    if (!validEthRpcUrl(rpcTrim)) {
      return { ok: false, error: '以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash' };
    }
    body.rpcUrl = rpcTrim;
  }

  if (clearWsRpc) {
    body.wsRpcUrl = null;
  } else if (wsTrim) {
    if (!validWsRpcUrl(wsTrim)) {
      return { ok: false, error: 'WebSocket RPC 须为 wss:// 或本机/内网/Tailscale ws:// 地址，且不能含账密或 hash' };
    }
    body.wsRpcUrl = wsTrim;
  }

  if (Object.keys(body).length === 0) {
    return { ok: false, error: '请至少填写一个要更新的 RPC 地址，或勾选显式恢复默认 / 清除项' };
  }
  return { ok: true, body };
}

// ---- 冷钱包 Owner 强类型意图、Calldata 请求构造与中性 Safe Transaction Builder v1.0 JSON ----

export type FlashLoopOwnerActionId =
  | 'depositUsdc'
  | 'depositApxUsd'
  | 'setGuardConfig'
  | 'setRemainingEquityBudget'
  | 'addEquityBudget'
  | 'setRouter'
  | 'setMarket'
  | 'ownerDeLoop'
  | 'ownerRepay'
  | 'ownerWithdrawCollateral'
  | 'withdrawToken'
  | 'rescueERC20'
  | 'withdrawETH'
  | 'setOperator'
  | 'pause'
  | 'unpause'
  | 'emergencyPause'
  | 'transferOwnership'
  | 'acceptOwnership'
  | 'cancelOwnershipTransfer';

export interface SerializedMorphoMarketParamsInput {
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  lltv: string;
}

export type FlashLoopVaultIntent =
  | { action: 'depositUsdc'; vaultAddress: string; amount: string }
  | { action: 'depositApxUsd'; vaultAddress: string; amount: string }
  | { action: 'setGuardConfig'; vaultAddress: string; guardConfig: SerializedFlashLoopGuardConfig }
  | { action: 'setRemainingEquityBudget'; vaultAddress: string; expectedBudget: string; newBudget: string }
  | { action: 'addEquityBudget'; vaultAddress: string; delta: string }
  | { action: 'setRouter'; vaultAddress: string; router: string; allowed: boolean }
  | { action: 'setMarket'; vaultAddress: string; marketParams: SerializedMorphoMarketParamsInput; guardConfig: SerializedFlashLoopGuardConfig }
  | {
    action: 'ownerDeLoop';
    vaultAddress: string;
    repayShares: string;
    withdrawCollateral: string;
    minLoanOut: string;
    router: string;
    routerData: string;
    deadlineBlock: string;
  }
  | { action: 'ownerRepay'; vaultAddress: string; assets: string; shares: string }
  | { action: 'ownerWithdrawCollateral'; vaultAddress: string; to: string; withdrawAll?: boolean; amount?: string; amountRaw?: string }
  | { action: 'withdrawToken'; vaultAddress: string; tokenAddress: string; to: string; amount?: string; amountRaw?: string }
  | { action: 'rescueERC20'; vaultAddress: string; tokenAddress: string; to: string }
  | { action: 'withdrawETH'; vaultAddress: string; to: string; amountEth?: string; amountWei?: string }
  | { action: 'setOperator'; vaultAddress: string; newOperator: string }
  | { action: 'pause'; vaultAddress: string }
  | { action: 'unpause'; vaultAddress: string }
  | { action: 'emergencyPause'; vaultAddress: string }
  | { action: 'transferOwnership'; vaultAddress: string; newOwner: string }
  | { action: 'acceptOwnership'; vaultAddress: string }
  | { action: 'cancelOwnershipTransfer'; vaultAddress: string };

export const FLASH_LOOP_OWNER_ACTIONS: readonly { id: FlashLoopOwnerActionId; label: string; hint: string }[] = [
  { id: 'setGuardConfig', label: 'setGuardConfig · 修改 11 项链上静态护栏', hint: '调整买价上限、卖价/紧急卖价下限、LTV 硬顶、紧急 LTV 触发阈值、总债/单笔债增/本金/补债、贿赂顶与热钱包平仓开关' },
  { id: 'setRemainingEquityBudget', label: 'setRemainingEquityBudget · CAS 设定或清零本金预算', hint: '设 0 立即停开新仓（绕过 CAS），设正值按 expectedBudget CAS 校验更新累计可用本金预算' },
  { id: 'addEquityBudget', label: 'addEquityBudget · 累充累计自有本金预算', hint: '在不覆盖现有预算的前提下按 delta 累充 remainingEquityBudget' },
  { id: 'setRouter', label: 'setRouter · 启停单个路由器白名单', hint: '独立开关 Curve Router NG / PoolSwapAdapter / ParaSwap V6.2 / Pendle Router V4' },
  { id: 'ownerDeLoop', label: 'ownerDeLoop · 冷钱包危机逃生单块平仓', hint: '绕过 paused 与最低卖价护栏，仅守 minLoanOut 与白名单路由器强行解杠杆' },
  { id: 'ownerRepay', label: 'ownerRepay · 金库自有余额直接还 Morpho 债', hint: '不换币直接偿还 Morpho 借款资产或 borrowShares（支持 max 全额还清）' },
  { id: 'ownerWithdrawCollateral', label: 'ownerWithdrawCollateral · 提取 Morpho 抵押 apyUSD', hint: '在安全健康因子下从 Morpho 撤出抵押品（支持 max 实时全额防 1 wei 抢跑）' },
  { id: 'depositUsdc', label: 'depositUsdc · 向金库转入 USDC 本金', hint: '由任意持有 USDC 的冷钱包向金库转入自有本金' },
  { id: 'depositApxUsd', label: 'depositApxUsd · 向金库转入 apxUSD 本金', hint: '用于 apyUSD/apxUSD 零 STRC 市场，向金库转入 apxUSD 自有本金' },
  { id: 'withdrawToken', label: 'withdrawToken · 提取金库指定数额代币', hint: '从金库提取 USDC / apyUSD / apxUSD 或任意 ERC-20' },
  { id: 'rescueERC20', label: 'rescueERC20 · 一键提取金库代币全部余额', hint: '将金库内该 ERC-20 全部余额转至指定接收地址' },
  { id: 'withdrawETH', label: 'withdrawETH · 提取金库滞留 ETH', hint: '从金库合约提取意外滞留的原生 ETH（wei）' },
  { id: 'setOperator', label: 'setOperator · 更换或吊销 Operator 热钱包', hint: '传入零地址立即撤销服务器自动循环贷与链上状态读取权限' },
  { id: 'pause', label: 'pause · 暂停金库全部 Operator 执行', hint: '链上暂停 executeFlashLoop 与 executeDeLoop' },
  { id: 'unpause', label: 'unpause · 解除金库链上锁定', hint: '仅 Owner 可解除 emergencyPause 或 pause' },
  { id: 'emergencyPause', label: 'emergencyPause · 应急暂停金库', hint: 'Owner 或 Operator 均可触发链上紧急暂停' },
  { id: 'setMarket', label: 'setMarket · 空仓切换 Morpho 市场与护栏', hint: '仅当 Morpho 抵押与负债均归零时可切换市场并同步更新 11 项护栏（同时自动清零本金预算）' },
  { id: 'transferOwnership', label: 'transferOwnership · 两步移交 Owner', hint: '发起所有权转移（需新冷钱包调 acceptOwnership 生效）' },
  { id: 'acceptOwnership', label: 'acceptOwnership · 新 Owner 确认接管', hint: '由待接收的新冷钱包 Owner 地址签名执行' },
  { id: 'cancelOwnershipTransfer', label: 'cancelOwnershipTransfer · 取消移交 Owner', hint: '取消尚未接受的所有权转移' },
];

export type FlashLoopQuickWithdrawAsset = 'USDC' | 'apxUSD' | 'apyUSD' | 'ETH';

export function buildFlQuickDepositRequest(
  vaultAddress: string,
  amount: string,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  return buildVaultQuickDepositRequest({
    vaultAddress,
    vaultMissingError: '缺少有效的循环贷金库地址',
    action: 'depositUsdc',
    amount,
    decimals: APYX_DECIMALS.usdc,
    label: '转入 USDC 数量',
    maxTokens: FLASH_LOOP_MAX_DEPOSIT_USDC,
  });
}

export function buildFlQuickWithdrawRequest(input: {
  vaultAddress: string;
  asset: FlashLoopQuickWithdrawAsset;
  withdrawAll: boolean;
  amount: string;
  to: string;
  vaultEthWei?: string | null;
}): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  return buildVaultQuickWithdrawRequest({
    ...input,
    vaultMissingError: '缺少有效的循环贷金库地址',
  });
}

export function buildFlSetRouterRequest(
  vaultAddress: string,
  router: string,
  allowed: boolean,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  if (!isNonZeroEthAddress(router)) return { ok: false, error: '路由器合约地址须为有效的非零以太坊地址' };
  if (router.trim().toLowerCase() === vaultAddress.trim().toLowerCase()) {
    return { ok: false, error: '路由器地址不能等于金库地址' };
  }
  return {
    ok: true,
    body: {
      action: 'setRouter',
      vaultAddress: vaultAddress.trim(),
      router: router.trim(),
      allowed,
    },
  };
}

export function buildFlQuickDepositApxRequest(
  vaultAddress: string,
  amount: string,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  return buildVaultQuickDepositRequest({
    vaultAddress,
    vaultMissingError: '缺少有效的循环贷金库地址',
    action: 'depositApxUsd',
    amount,
    decimals: APYX_DECIMALS.apxUsd,
    label: '转入 apxUSD 数量',
    maxTokens: FLASH_LOOP_MAX_DEPOSIT_USDC,
  });
}

export function buildFlSetRemainingEquityBudgetRequest(
  vaultAddress: string,
  expectedBudget: string,
  newBudget: string,
  loanDecimals: number = APYX_DECIMALS.usdc,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const exp = parseDecimalToScaledString(expectedBudget, loanDecimals, '预期当前本金预算', {
    minRaw: 0n,
    maxRaw: UINT128_MAX,
  });
  if (!exp.ok) return exp;
  const next = parseDecimalToScaledString(newBudget, loanDecimals, '新本金预算', {
    minRaw: 0n,
    maxRaw: UINT128_MAX,
  });
  if (!next.ok) return next;
  return {
    ok: true,
    body: {
      action: 'setRemainingEquityBudget',
      vaultAddress: vaultAddress.trim(),
      expectedBudget: exp.value,
      newBudget: next.value,
    },
  };
}

export function buildFlAddEquityBudgetRequest(
  vaultAddress: string,
  delta: string,
  loanDecimals: number = APYX_DECIMALS.usdc,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const parsed = parseDecimalToScaledString(delta, loanDecimals, '累充本金预算额度', {
    minRaw: 1n,
    maxRaw: UINT128_MAX,
  });
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    body: {
      action: 'addEquityBudget',
      vaultAddress: vaultAddress.trim(),
      delta: parsed.value,
    },
  };
}

export function buildFlOwnerWithdrawCollateralRequest(
  vaultAddress: string,
  amount: string,
  to: string,
  withdrawAll = false,
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  if (!isNonZeroEthAddress(to)) return { ok: false, error: '接收地址须为有效的非零以太坊地址' };
  if (withdrawAll || amount.trim().toLowerCase() === 'max') {
    return {
      ok: true,
      body: { action: 'ownerWithdrawCollateral', vaultAddress: vaultAddress.trim(), to: to.trim(), amount: 'max' },
    };
  }
  const amt = parseDecimalToScaledString(amount, APYX_DECIMALS.apyUsd, '提取抵押 apyUSD 数量', { minRaw: 1n });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'ownerWithdrawCollateral', vaultAddress: vaultAddress.trim(), to: to.trim(), amount: amount.trim() },
  };
}

export function buildFlOwnerDeLoopRequest(input: {
  vaultAddress: string;
  repayShares: string;
  withdrawCollateralApy: string;
  minUsdcOut: string;
  router: string;
  routerData: string;
  deadlineBlock: string;
  currentBorrowShares?: RawNumeric | null;
  allowZeroRepay?: boolean;
  adapterAddress?: string | null;
  loanDecimals?: number;
  loanSymbol?: string;
}): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const loanDecimals = input.loanDecimals ?? APYX_DECIMALS.usdc;
  const loanSymbol = input.loanSymbol ?? (loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC');
  const repayRaw = input.repayShares.trim();
  if (!/^\d+$/.test(repayRaw) || BigInt(repayRaw) > UINT256_MAX) {
    return { ok: false, error: '还债份额 repayShares 须为不超过 uint256 上限的非负整数 borrowShares（0 仅表示不还债、只撤抵押，并非全部还债）' };
  }
  if (BigInt(repayRaw) === 0n && !input.allowZeroRepay) {
    if (input.currentBorrowShares == null) {
      return {
        ok: false,
        error: '尚未读到链上借债份额，无法确认当前无负债，请刷新状态或在高级工具显式勾选确认零还债抽押。',
      };
    }
    const hasActiveDebt = rawToBigInt(input.currentBorrowShares, 0n) > 0n;
    if (hasActiveDebt) {
      return {
        ok: false,
        error: '当前金库存在未偿还 Morpho 负债（borrowShares > 0）：合约中 repayShares = 0 表示零还债、仅撤抵押，容易触发健康因子不足回滚。请点「带入全仓」填入完整 borrowShares，或前往高级工具显式勾选确认零还债抽押。',
      };
    }
  }
  const withdrawApy = parseDecimalToScaledString(input.withdrawCollateralApy, APYX_DECIMALS.apyUsd, '撤出抵押 apyUSD 数量', {
    minRaw: 1n,
  });
  if (!withdrawApy.ok) return withdrawApy;
  // P0-1 & P0-18d：按当前市场权威 loanDecimals（USDC=6 / apxUSD=18）缩放，严禁为空或 0
  const minLoan = parseDecimalToScaledString(input.minUsdcOut, loanDecimals, `最低收回 ${loanSymbol}（须严格大于 0）`, {
    minRaw: 1n,
  });
  if (!minLoan.ok) return minLoan;
  const deadlineRaw = input.deadlineBlock.trim();
  if (!/^\d+$/.test(deadlineRaw) || BigInt(deadlineRaw) <= 0n || BigInt(deadlineRaw) > UINT256_MAX) {
    return { ok: false, error: 'deadlineBlock 须为正整数区块高度且不超过 uint256 上限' };
  }
  const router = input.router.trim();
  if (!isNonZeroEthAddress(router)) {
    return { ok: false, error: 'ownerDeLoop 须指定已知白名单路由器地址（ParaSwap V6.2 / Pendle V4 / Curve Router NG / 通用 Adapter）' };
  }
  if (router.toLowerCase() === input.vaultAddress.trim().toLowerCase()) {
    return { ok: false, error: '路由器地址不能等于金库合约地址' };
  }
  if (!resolveKnownEscapeRouterLabel(router, input.adapterAddress)) {
    return { ok: false, error: `高危拦截：路由器地址 ${router} 不在冷钱包可本地解码的已知路由器清单（ParaSwap V6.2 / Pendle V4 / Curve Router NG / PoolSwapAdapter），禁止盲签` };
  }
  const routerData = input.routerData.trim();
  if (!/^0x[0-9a-fA-F]{8,}$/.test(routerData) || routerData.length % 2 !== 0) {
    return { ok: false, error: 'ownerDeLoop 须提供合法的十六进制白名单路由器 calldata（至少 4 字节，可点击上方实时比价后一键带入）' };
  }
  return {
    ok: true,
    body: {
      action: 'ownerDeLoop',
      vaultAddress: input.vaultAddress.trim(),
      repayShares: repayRaw,
      withdrawCollateral: withdrawApy.value,
      minLoanOut: minLoan.value,
      router,
      routerData: routerData.toLowerCase(),
      deadlineBlock: deadlineRaw,
    },
  };
}

export interface FlashLoopOwnerCalldataDraft {
  action: FlashLoopOwnerActionId;
  vaultAddress: string;
  newOperator: string;
  newOwner: string;
  depositUsdcAmount: string;
  depositApxAmount?: string;
  expectedEquityBudget?: string;
  newEquityBudget?: string;
  addEquityBudgetDelta?: string;
  routerAddress: string;
  routerAllowed: boolean;
  repayAssetsUsdc: string;
  repayShares: string;
  repayBy: 'assets' | 'shares';
  allowZeroRepay?: boolean;
  allowLowOracleFloor?: boolean;
  withdrawCollateralApy: string;
  withdrawAllCollateral?: boolean;
  minUsdcOut: string;
  routerData: string;
  deadlineBlock: string;
  tokenAddress: string;
  to: string;
  amountRaw: string;
  amountWei: string;
  marketLoanToken: string;
  marketCollateralToken: string;
  marketOracle: string;
  marketIrm: string;
  marketLltv: string;
  guard: FlashLoopGuardDraft;
}

export function buildFlashLoopOwnerCalldataRequest(
  draft: FlashLoopOwnerCalldataDraft,
  context: {
    currentBorrowShares?: RawNumeric | null;
    marketLltv?: RawNumeric | null;
    loanDecimals?: number;
    adapterAddress?: string | null;
    referencePrice?: number | null;
  } = {},
): { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string } {
  const action = draft.action;
  const vaultAddress = draft.vaultAddress.trim();
  const loanDecimals = context.loanDecimals ?? APYX_DECIMALS.usdc;
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: '请填写有效的循环贷金库合约地址' };
  }

  switch (action) {
    case 'depositUsdc':
      return buildFlQuickDepositRequest(vaultAddress, draft.depositUsdcAmount);
    case 'depositApxUsd':
      return buildFlQuickDepositApxRequest(vaultAddress, draft.depositApxAmount ?? draft.depositUsdcAmount);
    case 'setRemainingEquityBudget':
      return buildFlSetRemainingEquityBudgetRequest(
        vaultAddress,
        draft.expectedEquityBudget ?? '0',
        draft.newEquityBudget ?? '0',
        loanDecimals,
      );
    case 'addEquityBudget':
      return buildFlAddEquityBudgetRequest(vaultAddress, draft.addEquityBudgetDelta ?? '', loanDecimals);
    case 'setRouter':
      return buildFlSetRouterRequest(vaultAddress, draft.routerAddress, draft.routerAllowed);
    case 'ownerDeLoop':
      return buildFlOwnerDeLoopRequest({
        vaultAddress,
        repayShares: draft.repayShares,
        withdrawCollateralApy: draft.withdrawCollateralApy,
        minUsdcOut: draft.minUsdcOut,
        router: draft.routerAddress,
        routerData: draft.routerData,
        deadlineBlock: draft.deadlineBlock,
        currentBorrowShares: context.currentBorrowShares,
        allowZeroRepay: draft.allowZeroRepay,
        adapterAddress: context.adapterAddress,
        loanDecimals,
      });
    case 'ownerRepay': {
      if (draft.repayBy === 'assets') {
        if (draft.repayAssetsUsdc.trim().toLowerCase() === 'max') {
          return { ok: true, body: { action, vaultAddress, assets: 'max', shares: '0' } };
        }
        const assets = parseDecimalToScaledString(draft.repayAssetsUsdc, loanDecimals, '直接还债数量', { minRaw: 1n });
        if (!assets.ok) return assets;
        return { ok: true, body: { action, vaultAddress, assets: assets.value, shares: '0' } };
      }
      const shares = draft.repayShares.trim();
      if (shares.toLowerCase() === 'max') {
        return { ok: true, body: { action, vaultAddress, assets: '0', shares: 'max' } };
      }
      if (!/^\d+$/.test(shares) || BigInt(shares) <= 0n || BigInt(shares) > UINT256_MAX) {
        return { ok: false, error: 'repayShares 须为不超过 uint256 上限的正整数或 max' };
      }
      return { ok: true, body: { action, vaultAddress, assets: '0', shares } };
    }
    case 'ownerWithdrawCollateral':
      return buildFlOwnerWithdrawCollateralRequest(
        vaultAddress,
        draft.withdrawCollateralApy,
        draft.to,
        Boolean(draft.withdrawAllCollateral),
      );
    case 'setGuardConfig': {
      const guard = validateFlashLoopGuardDraft(
        draft.guard,
        context.marketLltv ?? MORPHO_APY_USDC_LLTV_18,
        loanDecimals,
        { referencePrice: context.referencePrice },
      );
      if (!guard.ok) return guard;
      return { ok: true, body: { action, vaultAddress, guardConfig: guard.guardConfig } };
    }
    case 'setMarket': {
      if (!isNonZeroEthAddress(draft.marketLoanToken)) return { ok: false, error: 'marketParams.loanToken 须为有效非零地址' };
      if (!isNonZeroEthAddress(draft.marketCollateralToken)) return { ok: false, error: 'marketParams.collateralToken 须为有效非零地址' };
      if (draft.marketLoanToken.trim().toLowerCase() === draft.marketCollateralToken.trim().toLowerCase()) {
        return { ok: false, error: 'marketParams.loanToken 与 collateralToken 不能相同' };
      }
      if (!isNonZeroEthAddress(draft.marketOracle)) return { ok: false, error: 'marketParams.oracle 须为有效非零地址' };
      if (!isNonZeroEthAddress(draft.marketIrm)) return { ok: false, error: 'marketParams.irm 须为有效非零地址' };
      const lltvRaw = draft.marketLltv.trim();
      if (!/^\d+$/.test(lltvRaw) || BigInt(lltvRaw) <= 0n || BigInt(lltvRaw) >= 10n ** 18n) {
        return { ok: false, error: 'marketParams.lltv 须为严格小于 1e18 的正整数（如 860000000000000000）' };
      }
      const nextLoanDecimals = draft.marketLoanToken.trim().toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase()
        ? APYX_DECIMALS.apxUsd
        : APYX_DECIMALS.usdc;
      const guard = validateFlashLoopGuardDraft(draft.guard, lltvRaw, nextLoanDecimals);
      if (!guard.ok) return guard;
      return {
        ok: true,
        body: {
          action,
          vaultAddress,
          marketParams: {
            loanToken: draft.marketLoanToken.trim(),
            collateralToken: draft.marketCollateralToken.trim(),
            oracle: draft.marketOracle.trim(),
            irm: draft.marketIrm.trim(),
            lltv: lltvRaw,
          },
          guardConfig: guard.guardConfig,
        },
      };
    }
    case 'pause':
    case 'unpause':
    case 'emergencyPause':
    case 'acceptOwnership':
    case 'cancelOwnershipTransfer':
      return { ok: true, body: { action, vaultAddress } };
    case 'setOperator':
    case 'transferOwnership':
    case 'withdrawToken':
    case 'rescueERC20':
    case 'withdrawETH':
      return buildCommonVaultOwnerActionRequest(action, vaultAddress, draft, {
        operatorHint: '传入 0x000…0 可立即撤销服务器权限',
        vaultName: '金库合约地址',
        amountRawError: 'amountRaw 须为不超过 uint256 上限的正整数最小单位（USDC 6 位 / apyUSD 18 位）',
        amountWeiError: 'amountWei 须为不超过 uint256 上限的正整数 Wei',
      });
  }
}

/** 生成完全中性的标准 Safe Transaction Builder v1.0 JSON（零业务合约名称或特征）。 */
export function buildFlashLoopSafeTxBuilderJson(
  reply: FlashLoopOwnerCalldataReply,
  options: { createdAt?: number } = {},
): { ok: true; filename: string; json: string } | { ok: false; error: string } {
  return buildVaultSafeTxBuilderJson(reply, {
    createdAt: options.createdAt,
    missingToError: 'Safe Transaction Builder 不支持目标地址为空的交易',
    neutralizeAction: action => (action === 'depositApxUsd' ? 'depositToken' : action),
  });
}

export function formatFlashLoopCalldataJson(reply: FlashLoopOwnerCalldataReply): string {
  return formatVaultCalldataPayloadJson(reply);
}

// ---- 实盘启动阻断项、开跑前 3 步检查清单与二次确认文案 ----

export interface FlashLoopChecklistStep {
  id: 'contract' | 'deposit' | 'gas_and_routes';
  title: string;
  done: boolean;
  detail: string;
}

export interface FlashLoopReadyChecklist {
  allDone: boolean;
  steps: readonly FlashLoopChecklistStep[];
}

function routerWhitelistBlocker(
  pref: FlashLoopRouterPreference,
  oc: SerializedFlashLoopOnchainStatus | null,
): string | null {
  if (!oc || oc.stateReadUnauthorized) return null;
  const ext = oc as SerializedFlashLoopOnchainStatus & { curveNgAllowed?: boolean | null; adapterAllowed?: boolean | null };
  const psOk = oc.paraswapAllowed === true;
  const pdOk = oc.pendleAllowed === true;
  const cgOk = ext.curveNgAllowed === true;
  const adOk = ext.adapterAllowed === true;
  if (pref === 'paraswap' && !psOk) return '金库链上尚未将 ParaSwap V6.2 加入路由器白名单（请冷钱包调用 setRouter）';
  if (pref === 'pendle' && !pdOk) return '金库链上尚未将 Pendle V4 加入路由器白名单（请冷钱包调用 setRouter）';
  if (pref === 'curve_ng' && !cgOk) return '金库链上尚未将 Curve Router NG 加入路由器白名单（请冷钱包调用 setRouter）';
  if (pref === 'adapter' && !adOk) return '金库链上尚未将 PoolSwapAdapter 加入路由器白名单（请冷钱包调用 setRouter）';
  if (!psOk && !pdOk && !cgOk && !adOk) return '金库链上未启用任何白名单路由器（Curve NG / Adapter / ParaSwap / Pendle 均为关闭），请冷钱包调用 setRouter';
  return null;
}

export function flashLoopReadyChecklist(state: FlashLoopStateView): FlashLoopReadyChecklist {
  const oc = state.wallet.onchain;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;
  const pendingNonZero = Boolean(vs?.pendingOwner && !isZeroEthAddress(vs.pendingOwner));

  const contractOk = Boolean(
    oc && oc.codeVerified && !oc.stateReadUnauthorized && oc.marketMatches && oc.operatorMatches && oc.ownerSeparationOk
    && vs && !vs.paused && !pendingNonZero,
  );
  const contractDetail = !oc
    ? (state.wallet.lastError ? `读取失败：${state.wallet.lastError}` : '正在读取循环贷金库链上状态…')
    : !oc.codeVerified
      ? (oc.codeMissing ? '金库地址未检测到已部署合约代码' : '合约代码指纹与预期 expectedCodeHash 不一致')
      : oc.stateReadUnauthorized
        ? '金库拒绝当前 Operator 读取 getState()（可能已撤权或错绑）'
        : !vs
          ? (oc.error ?? '正在读取金库完整状态…')
          : !oc.marketMatches
            ? '链上 Morpho 市场参数与 apyUSD/USDC 预期不一致'
            : !oc.ownerSeparationOk
              ? '冷热分权异常，请核对 Owner / Operator / Vault 地址'
              : !oc.operatorMatches
                ? '链上 Operator 与本地热钱包不一致'
                : pendingNonZero
                  ? '存在未完成的 Owner 移交（pendingOwner 非零），请先完成或取消'
                  : vs.paused
                    ? '金库已链上锁定（paused = true），须冷钱包 Owner 调 unpause()'
                    : '代码指纹、Morpho 市场、冷热分权与 Operator 均已核验';

  const activeMarket = findFlashLoopMarketById(state.wallet.marketId ?? vs?.marketId ?? '')
    ?? getFlashLoopMarket(state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
  const loanDecimals = vs?.loanDecimals ?? activeMarket.loanDecimals;
  const loanSymbol = state.morpho.loanSymbol ?? activeMarket.loanSymbol;
  const minEquity = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min;
  const minLoanRaw = BigInt(minEquity) * (10n ** BigInt(Math.max(0, loanDecimals)));
  const loanBalRaw = ps ? rawToBigInt(ps.loanBalance) : 0n;
  const depositOk = Boolean(ps && loanBalRaw >= minLoanRaw);
  const depositDetail = !ps
    ? `正在读取金库 ${loanSymbol} 余额…`
    : depositOk
      ? `当前可用 ${formatRawToken(rawToString(ps.loanBalance), loanDecimals, 2)} ${loanSymbol}（不低于单笔本金下限 ${minEquity} ${loanSymbol}，不足单笔本金时按余额缩量）`
      : `当前余额 ${formatRawToken(rawToString(ps.loanBalance), loanDecimals, 2)} ${loanSymbol}，需向金库转入至少 ${minEquity} ${loanSymbol}`;

  const opEthWei = oc ? rawToBigInt(oc.operatorEthWei) : 0n;
  const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
  const ethOk = Boolean(oc && opEthWei >= minEthWei);
  const routeErr = routerWhitelistBlocker(state.config.routerPreference, oc);
  const extOc = oc as (SerializedFlashLoopOnchainStatus & { curveNgAllowed?: boolean | null; adapterAllowed?: boolean | null }) | null;
  const routesOk = Boolean(
    oc && !oc.stateReadUnauthorized && !routeErr
    && (oc.paraswapAllowed === true || oc.pendleAllowed === true || extOc?.curveNgAllowed === true || extOc?.adapterAllowed === true),
  );
  const routeNote = oc && !oc.stateReadUnauthorized
    ? [
      `ParaSwap ${oc.paraswapAllowed ? '开' : '关'}`,
      `Pendle ${oc.pendleAllowed ? '开' : '关'}`,
      ...(extOc?.curveNgAllowed !== undefined ? [`Curve NG ${extOc.curveNgAllowed ? '开' : '关'}`] : []),
      ...(extOc?.adapterAllowed !== undefined ? [`Adapter ${extOc.adapterAllowed ? '开' : '关'}`] : []),
    ].join(' · ')
    : '路由白名单读取中';
  const gasAndRouteOk = ethOk && routesOk;
  const gasDetail = !oc
    ? '正在读取 Operator Gas 余额与路由白名单…'
    : !ethOk
      ? `Operator 余额 ${formatRawToken(oc.operatorEthWei, 18, 4)} ETH 低于警戒线 ${state.config.minEthGas} ETH，请补充 Gas`
      : routeErr
        ? routeErr
        : `Operator 余额 ${formatRawToken(oc.operatorEthWei, 18, 4)} ETH（≥ ${state.config.minEthGas} ETH）· ${routeNote}`;

  return {
    allDone: contractOk && depositOk && gasAndRouteOk,
    steps: [
      { id: 'contract', title: '1. 通用循环贷金库已绑定并核验', done: contractOk, detail: contractDetail },
      { id: 'deposit', title: `2. 向金库转入自有 ${loanSymbol} 本金`, done: depositOk, detail: depositDetail },
      { id: 'gas_and_routes', title: '3. Operator Gas 与路由白名单就绪', done: gasAndRouteOk, detail: gasDetail },
    ],
  };
}

export function flashLoopLiveStartBlocker(state: FlashLoopStateView, liveError: string | null): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再启动实盘`;
  if (state.blockers.length > 0) return state.blockers[0]!;
  if (!state.wallet.configured || !state.wallet.vaultAddress) return '尚未绑定通用循环贷金库（MorphoLoopVault）';
  if (state.wallet.lastError) return state.wallet.lastError;

  const oc = state.wallet.onchain;
  if (!oc) return '尚未读到循环贷金库主网链上状态';
  if (oc.error) return `主网状态异常：${oc.error}`;
  if (!oc.codeVerified) {
    return oc.codeMissing
      ? '金库地址未检测到已部署合约代码'
      : '金库合约代码指纹与预期 expectedCodeHash 不一致';
  }
  if (oc.stateReadUnauthorized) return '金库拒绝当前 Operator 读取链上状态（可能已撤权或错绑）';
  if (!oc.marketMatches) return '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致';
  if (!oc.operatorMatches) return '金库链上 Operator 与本地热钱包地址不一致';
  if (!oc.ownerSeparationOk) return '金库冷热分权核验失败（Owner / Operator / Vault 重合）';
  if (!oc.vaultState || oc.vaultState.paused) return '金库当前已链上锁定（paused = true），须冷钱包 Owner 调 unpause()';
  if (oc.vaultState.pendingOwner && !isZeroEthAddress(oc.vaultState.pendingOwner)) {
    return '金库存在未完成的所有权移交（pendingOwner 非零），请先完成或取消';
  }
  const routeErr = routerWhitelistBlocker(state.config.routerPreference, oc);
  if (routeErr) return routeErr;
  if (!oc.positionState) return '尚未读到金库链上仓位状态';

  const activeMarket = findFlashLoopMarketById(state.wallet.marketId ?? oc.vaultState.marketId ?? '')
    ?? getFlashLoopMarket(state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
  const loanDecimals = oc.vaultState.loanDecimals ?? activeMarket.loanDecimals;
  const loanSymbol = state.morpho.loanSymbol ?? activeMarket.loanSymbol;
  const minEquity = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min;
  const minLoanRaw = BigInt(minEquity) * (10n ** BigInt(Math.max(0, loanDecimals)));
  const loanBalRaw = rawToBigInt(oc.positionState.loanBalance);
  if (loanBalRaw < minLoanRaw) {
    return `金库 ${loanSymbol} 余额（${formatRawToken(rawToString(oc.positionState.loanBalance), loanDecimals, 2)}）低于单笔自有本金下限 ${minEquity} ${loanSymbol}`;
  }
  const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
  if (rawToBigInt(oc.operatorEthWei) < minEthWei) {
    return `Operator 热钱包 ETH 余额低于警戒下限 ${state.config.minEthGas} ETH`;
  }
  if (state.config.enableBinanceHedge) {
    if (!state.binance.configured) return '已开启 Binance STRCUSDT 自动对冲，但尚未配置 Binance 执行账户';
    if (state.binance.externalConflict) return state.binance.externalConflict;
  }
  return null;
}

export function flashLoopLiveStartConfirmText(state: FlashLoopStateView): string {
  const vs = state.wallet.onchain?.vaultState;
  const ladder = flashLoopConfigLadder(state.config);
  const maxTargetLtvPct = Math.max(...ladder.map(r => r.targetSafeLtvPct));
  const vaultClamped = Boolean(
    state.anchor.vaultMaxLtvClamped
    || (vs && vs.maxLtvBps < Math.round(maxTargetLtvPct * 100)),
  );
  const ltvCapText = state.anchor.realAnchorLtvCapBps !== null
    ? `${(state.anchor.realAnchorLtvCapBps / 100).toFixed(2)}%`
    : `${maxTargetLtvPct.toFixed(2)}%`;
  const ladderLine = `折价阶梯（${ladder.length} 档）：${ladder.map((r, i) => `R${i + 1} ≥${r.minDiscountPct}%→债${r.maxDebtSharePct}%/LTV ${r.targetSafeLtvPct}%`).join('；')}`;
  const clampedLine = vaultClamped
    ? `⚠️ 金库 maxLtvBps 钳制告警：金库链上 maxLtvBps=${vs ? `${(vs.maxLtvBps / 100).toFixed(2)}%` : '低于策略上限'} 低于策略最高目标 LTV ${maxTargetLtvPct.toFixed(2)}%，实盘开仓将强制钳制在合约上限；如需放开请由 Safe 在 Owner 操作台调整 maxLtvBps。`
    : null;
  return [
    '确认启动以太坊主网 apyUSD 单块原子循环贷实盘模式？',
    `循环贷金库：${state.wallet.vaultAddress ?? '未配置'}`,
    `代码指纹：${shortHex(state.wallet.expectedCodeHash, 10, 6)}`,
    `冷钱包 Owner：${vs?.owner ?? state.wallet.expectedOwner ?? '未知'}`,
    `代理 Operator：${state.wallet.operatorAddress ?? '未配置'}（节点：${state.wallet.rpcHost}）`,
    `策略参数：折价 ≥ ${ladder[0]!.minDiscountPct}% 开仓 · 单笔自有本金 $${state.config.equityPerTradeUsdc} · 退出比率 ${state.config.targetExitCrRatioPct}%`,
    ladderLine,
    `安全杠杆：目标 LTV ${maxTargetLtvPct}%（防周末陈旧 CR 钳制后上限 ${ltvCapText}）· 紧急减仓 ${state.config.emergencyDeLoopLtvPct}% · 总债上限 $${state.config.maxTotalDebtUsdc}`,
    clampedLine,
    `路由与通道：${FLASH_LOOP_ROUTER_LABELS[state.config.routerPreference]} · ${FLASH_LOOP_SUBMIT_LABELS[state.config.submitMode]}（Builder ${state.config.builderEndpoints.length} 个）`,
    state.config.enableBinanceHedge
      ? `Binance 对冲：已开启（账户 ${state.binance.account ?? '—'} · ${state.binance.symbol} · 对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`
      : 'Binance 对冲：已关闭（纯链上单块循环贷敞口）',
    state.haltReason ? `上次熔断原因：${state.haltReason}` : null,
  ].filter(Boolean).join('\n');
}

export function flashLoopManualTriggerConfirmText(
  state: FlashLoopStateView,
  equityUsdc: number,
  routerPreference: FlashLoopRouterPreference,
): string {
  return [
    `确认立即手动触发 1 笔单块原子循环贷开仓（当前模式：${state.mode === 'live' ? '实盘链上执行' : '观察演练'}）？`,
    `循环贷金库：${state.wallet.vaultAddress ?? (state.mode === 'observe' ? 'observe（观察演练）' : '—')}`,
    `投入自有本金：$${equityUsdc} USDC · 路由：${FLASH_LOOP_ROUTER_LABELS[routerPreference]} · 通道：${state.config.submitMode}`,
    `当前保守锚 CR：${state.anchor.effectiveAnchorCr !== null ? state.anchor.effectiveAnchorCr.toFixed(5) : '—'} · 当前折价：${state.anchor.discountPct !== null ? `${state.anchor.discountPct.toFixed(2)}%` : '—'}`,
    state.mode === 'live' ? '将执行 ParaSwap / Pendle 实时比价 + eth_call 模拟验真 + 多 Builder 私有打包上链（确认后按策略对冲 STRCUSDT）。' : '观察模式下仅模拟演练，绝不发送主网交易。',
  ].join('\n');
}

export function hasFlashLoopLiveToClose(state: FlashLoopStateView): boolean {
  return state.activePositions.some(p => p.mode === 'live' && p.status !== 'closed')
    || Boolean(state.wallet.configured && rawToBigInt(state.wallet.onchain?.positionState?.collateral) > 0n);
}

export function flashLoopDeLoopBlocker(
  state: FlashLoopStateView,
  opts: { positionId?: string } = {},
): string | null {
  if (!opts.positionId && state.wallet.configured && state.mode === 'observe' && !state.wallet.onchain?.positionState) {
    return '尚未读到金库链上状态，无法确认无链上实盘抵押，请先刷新状态';
  }
  return null;
}

export function resolveFlashLoopDeLoopMode(
  state: FlashLoopStateView,
  opts: { positionId?: string } = {},
): FlashLoopMode {
  const targetPos = opts.positionId
    ? state.activePositions.find(p => p.id === opts.positionId && p.status !== 'closed') ?? null
    : null;
  if (targetPos) return targetPos.mode;
  return state.mode === 'live' || hasFlashLoopLiveToClose(state) ? 'live' : 'observe';
}

export function flashLoopDeLoopConfirmText(
  state: FlashLoopStateView,
  opts: {
    positionId?: string;
    closeAll?: boolean;
    forceCloseShortOnly?: boolean;
    routerPreference?: FlashLoopRouterPreference;
    targetMode?: FlashLoopMode;
  },
): string {
  const effectiveMode: FlashLoopMode = opts.targetMode ?? resolveFlashLoopDeLoopMode(state, opts);
  const modeLabel = effectiveMode === 'live' ? '实盘模式（链上真实执行）' : '观察模式（模拟演练）';
  if (opts.forceCloseShortOnly) {
    return [
      `确认仅平清持仓 ${opts.positionId ? shortHex(opts.positionId, 8, 4) : '当前仓位'} 对应的 Binance STRCUSDT 空单（不触发链上 executeDeLoop）？`,
      `当前模式：${modeLabel}`,
      '适用于链上仓位已由冷钱包处理完毕、仅需补平 Binance 残余空单的场景。',
    ].join('\n');
  }
  const observeWithLiveWarn = effectiveMode === 'live' && state.mode === 'observe' && !opts.positionId
    ? '⚠️ 注意：当前会话处于观察模式，但检测到存在活跃实盘仓位或金库链上抵押，本次全部平仓将直接执行以太坊主网真实链上交易！'
    : null;
  return [
    opts.closeAll
      ? `确认执行单块零闪电贷平仓（executeDeLoop / onMorphoRepay）全部解杠杆（${modeLabel}）？`
      : `确认对持仓 ${opts.positionId ? shortHex(opts.positionId, 8, 4) : '选中仓位'} 执行单块零闪电贷平仓（executeDeLoop · ${modeLabel}）？`,
    observeWithLiveWarn,
    `循环贷金库：${effectiveMode === 'observe' ? 'observe（观察演练）' : (state.wallet.vaultAddress ?? '—')}`,
    `路由策略：${FLASH_LOOP_ROUTER_LABELS[opts.routerPreference ?? state.config.routerPreference]}（实测平仓优先自动比价让 Pendle V4 介入）`,
    effectiveMode === 'live'
      ? '采用 Morpho onMorphoRepay 零闪电贷解杠杆，即使 Morpho 利用率达 100% 仍可正常平仓退出。'
      : '观察模式下仅执行路由比价与本地平仓模拟，绝不发送主网交易或真实 Binance 委托。',
  ].filter(Boolean).join('\n');
}

export function flashLoopEmergencyPauseConfirmText(state: FlashLoopStateView): string {
  const vs = state.wallet.onchain?.vaultState;
  return [
    '确认立即发送以太坊主网交易调用循环贷金库 emergencyPause() 链上锁死金库？',
    `循环贷金库：${state.wallet.vaultAddress ?? '—'}`,
    `冷钱包 Owner：${vs?.owner ?? state.wallet.expectedOwner ?? '未知'}`,
    `代理 Operator：${state.wallet.operatorAddress ?? '—'}`,
    '',
    '⚠️ 危险提示：链上锁定后合约将拒绝 Operator 的 executeFlashLoop 与 executeDeLoop！',
    '服务器无法自行恢复，必须由冷钱包 Owner 链上调用 unpause() 解锁（期间冷钱包仍可直接调用 ownerDeLoop 危机逃生）。',
  ].join('\n');
}

export function flashLoopResetRevertsConfirmText(state: FlashLoopStateView): string {
  return [
    '确认重置当前循环贷金库的连续回滚熔断计数？',
    `循环贷金库：${state.wallet.vaultAddress ?? '—'}`,
    `代理 Operator：${state.wallet.operatorAddress ?? '—'}`,
    `当前连续回滚：${state.stats.consecutiveReverts}/${state.config.maxConsecutiveReverts}`,
    state.haltReason ? `当前熔断原因：${state.haltReason}` : null,
    '',
    '重置前请确认已排查并消除造成链上回滚的根因（如路由滑点、Morpho 流动性、CR 预言机或 Gas 护栏），重置后系统仅清零计数与熔断标记，不会自动启动实盘。',
  ].filter(Boolean).join('\n');
}

// ---- 主网小额实盘试单（开仓 / 平仓闭环）门禁与确认文案 ----

export type FlashLoopLiveTestCloseMode = 'all' | 'ratio_25' | 'ratio_50' | 'position' | 'custom' | 'short_only';

export function flashLoopLiveTestOpenBlocker(
  state: FlashLoopStateView,
  liveError: string | null,
  equityUsdc: number,
  routerPreference?: FlashLoopRouterPreference,
): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再试单`;
  if (state.status === 'halted') return `循环贷处于熔断停机态（${state.haltReason ?? '未知原因'}），请先排查原因`;
  if (state.autoResume && state.autoResume.state !== 'idle') return '循环贷正在等待重启自动恢复，请等待恢复完成或先取消自动恢复';
  if (state.status === 'running' && state.mode === 'observe') {
    return '当前正以观察模式自动运行，请先暂停或停止观察会话再执行主网实盘试单';
  }
  if (!state.wallet.configured || !state.wallet.vaultAddress) return '尚未绑定通用循环贷金库（MorphoLoopVault）';
  if (state.wallet.lastError) return state.wallet.lastError;

  const oc = state.wallet.onchain;
  if (!oc) return '尚未读到循环贷金库主网链上状态';
  if (oc.error) return `主网状态异常：${oc.error}`;
  if (!oc.codeVerified) {
    return oc.codeMissing
      ? '金库地址未检测到已部署合约代码'
      : '金库合约代码指纹与预期 expectedCodeHash 不一致';
  }
  if (oc.stateReadUnauthorized) return '金库拒绝当前 Operator 读取链上状态（可能已撤权或错绑）';
  if (!oc.marketMatches) return '金库链上 Morpho 市场参数与预期不一致';
  if (!oc.operatorMatches) return '金库链上 Operator 与本地热钱包地址不一致';
  if (!oc.ownerSeparationOk) return '金库冷热分权核验失败（Owner / Operator / Vault 重合）';
  if (!oc.vaultState || oc.vaultState.paused) return '金库当前已链上锁定（paused = true），须冷钱包 Owner 调 unpause()';
  if (oc.vaultState.pendingOwner && !isZeroEthAddress(oc.vaultState.pendingOwner)) {
    return '金库存在未完成的所有权移交（pendingOwner 非零），请先完成或取消';
  }
  const effectiveRouter = routerPreference ?? state.config.routerPreference;
  const routeErr = routerWhitelistBlocker(effectiveRouter, oc);
  if (routeErr) return routeErr;
  if (!oc.positionState) return '尚未读到金库链上仓位状态';

  const B = FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS;
  const activeMarket = resolveActiveFlashLoopMarket(state);
  const loanDecimals = oc.vaultState.loanDecimals ?? activeMarket.loanDecimals;
  const loanSymbol = state.morpho.loanSymbol ?? activeMarket.loanSymbol;
  if (!Number.isFinite(equityUsdc) || equityUsdc < B.min || equityUsdc > B.max) {
    return `试单自有本金须介于 ${B.min} 与 ${B.max} ${loanSymbol} 之间`;
  }
  const minLoanRaw = BigInt(B.min) * (10n ** BigInt(Math.max(0, loanDecimals)));
  const loanBalRaw = rawToBigInt(oc.positionState.loanBalance);
  if (loanBalRaw < minLoanRaw) {
    return `金库 ${loanSymbol} 余额（${formatRawToken(rawToString(oc.positionState.loanBalance), loanDecimals, 2)}）低于试单本金下限 ${B.min} ${loanSymbol}`;
  }
  const budgetRaw = rawToBigInt(oc.vaultState.remainingEquityBudget);
  if (budgetRaw < minLoanRaw) {
    return `金库链上剩余本金预算（${formatRawToken(rawToString(oc.vaultState.remainingEquityBudget), loanDecimals, 2)}）低于试单下限 ${B.min} ${loanSymbol}`;
  }
  const maxPerTxRaw = rawToBigInt(oc.vaultState.maxEquityPerTx);
  if (maxPerTxRaw < minLoanRaw) {
    return maxPerTxRaw === 0n
      ? '金库链上护栏 maxEquityPerTx 为 0，已禁止开新仓，请由冷钱包调整 GuardConfig'
      : `金库链上护栏 maxEquityPerTx（${formatRawToken(rawToString(oc.vaultState.maxEquityPerTx), loanDecimals, 2)}）低于试单下限 ${B.min} ${loanSymbol}`;
  }
  const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
  if (rawToBigInt(oc.operatorEthWei) < minEthWei) {
    return `Operator 热钱包 ETH 余额低于警戒下限 ${state.config.minEthGas} ETH`;
  }
  if (state.config.enableBinanceHedge && activeMarket.requiresStrcHedge) {
    if (!state.binance.configured) return '已开启 Binance STRCUSDT 自动对冲，但尚未配置 Binance 执行账户';
    if (state.binance.externalConflict) return state.binance.externalConflict;
  }
  return null;
}

export function flashLoopLiveTestCloseBlocker(
  state: FlashLoopStateView,
  liveError: string | null,
  opts: {
    closeMode: FlashLoopLiveTestCloseMode;
    positionId?: string | null;
    routerPreference?: FlashLoopRouterPreference;
    customWithdrawApy?: string;
    customRepayShares?: string;
  },
): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再试单`;
  if (!state.wallet.configured || !state.wallet.vaultAddress) return '尚未绑定通用循环贷金库（MorphoLoopVault）';
  if (state.wallet.lastError) return state.wallet.lastError;

  const activeLive = state.activePositions.filter(p => p.mode === 'live' && p.status !== 'closed');
  if (opts.closeMode === 'short_only') {
    if (!state.binance.configured) return '尚未配置 Binance 执行账户，无法平清 STRC 空单';
    const target = opts.positionId
      ? activeLive.find(p => p.id === opts.positionId) ?? null
      : activeLive.find(p => computeRemainingShortQty(p.hedgeQty, p.unwoundHedgeQty) > 0) ?? null;
    if (!target) return '当前无可平清的实盘 STRC 空单持仓';
    if (target.status === 'hedging') return '该持仓正在执行 STRC 开空对冲，请待对冲落定后再平空单';
    if (computeRemainingShortQty(target.hedgeQty, target.unwoundHedgeQty) <= 0) return '该持仓当前无剩余 STRC 净空单';
    return null;
  }

  const oc = state.wallet.onchain;
  if (!oc || !oc.vaultState || !oc.positionState) return '尚未读到循环贷金库主网链上仓位状态';
  if (oc.error) return `主网状态异常：${oc.error}`;
  if (oc.vaultState.paused) return '金库链上处于暂停态（paused = true），Operator 无法平仓，请改用冷钱包 ownerDeLoop';
  if (!oc.vaultState.allowOperatorDeLoop) return '金库链上已关闭 allowOperatorDeLoop，请改用冷钱包 ownerDeLoop';
  const routeErr = routerWhitelistBlocker(opts.routerPreference ?? 'auto', oc);
  if (routeErr) return routeErr;

  const onchainCol = rawToBigInt(oc.positionState.collateral);
  const onchainShares = rawToBigInt(oc.positionState.borrowShares);
  if (onchainCol <= 0n) {
    return activeLive.length > 0
      ? '金库当前链上 apyUSD 抵押为 0，无法发链上平仓；如仍有 STRC 空单请改选「仅平清空单」或排查归档'
      : '当前无活跃实盘持仓或金库链上 apyUSD 抵押可平仓';
  }

  if (opts.closeMode === 'position') {
    if (!opts.positionId) return '请先选择要平仓的实盘持仓';
    const target = activeLive.find(p => p.id === opts.positionId) ?? null;
    if (!target) return '所选实盘持仓不存在或已结清';
    if (target.status === 'hedging') return '所选持仓正在执行 STRC 开空对冲，请待对冲落定后再手动平仓';
  } else if ((opts.closeMode === 'ratio_25' || opts.closeMode === 'ratio_50') && opts.positionId) {
    const target = activeLive.find(p => p.id === opts.positionId) ?? null;
    if (!target) return '所选实盘持仓不存在或已结清';
    if (target.status === 'hedging') return '所选持仓正在执行 STRC 开空对冲，请待对冲落定后再手动平仓';
  } else if (activeLive.some(p => p.status === 'hedging')) {
    return '存在正在执行 STRC 开空对冲的实盘持仓，请待对冲落定后再手动平仓';
  }

  if (opts.closeMode === 'custom') {
    const wStr = (opts.customWithdrawApy ?? '').trim();
    const sStr = (opts.customRepayShares ?? '').trim();
    if (!wStr) return '自定义平仓须输入大于 0 的撤回抵押数量（apyUSD）';
    const wParsed = parseDecimalToScaledString(wStr, APYX_DECIMALS.apyUsd, '撤回抵押数量（apyUSD）', { minRaw: 1n });
    if (!wParsed.ok) return wParsed.error;
    if (!/^\d+$/.test(sStr)) return '自定义平仓须输入非负整数归还份额（repayShares）';
    const wBig = BigInt(wParsed.value);
    const sBig = BigInt(sStr);
    if (onchainCol > 0n && wBig > onchainCol) return '撤回抵押数量超过金库当前链上 apyUSD 抵押总量';
    if (sBig > onchainShares) return '归还份额超过金库当前链上 borrowShares 总量';
  }

  return null;
}

export function flashLoopLiveTestOpenConfirmText(
  state: FlashLoopStateView,
  equityUsdc: number,
  routerPreference: FlashLoopRouterPreference,
  preview: FlashLoopLiveTestPreview | null,
): string {
  const activeMarket = resolveActiveFlashLoopMarket(state);
  const loanSymbol = state.morpho.loanSymbol ?? activeMarket.loanSymbol;
  const loanDecimals = state.wallet.onchain?.vaultState?.loanDecimals ?? activeMarket.loanDecimals;
  const useHedge = state.config.enableBinanceHedge && activeMarket.requiresStrcHedge;
  const guardLine = preview?.guardCheck?.message
    ? `金库买价护栏：${preview.guardCheck.message}`
    : (state.wallet.onchain?.vaultState
      ? `金库 maxBuyPrice：${format1e8(state.wallet.onchain.vaultState.maxBuyPrice, 6)} ${loanSymbol}/apyUSD`
      : null);
  const sizingLine = preview?.sizing
    ? `预检规模：本金 ${formatRawToken(preview.sizing.equityUsdc6, loanDecimals, 2)} ${loanSymbol} + 闪电贷 ${formatRawToken(preview.sizing.flashAmountUsdc6, loanDecimals, 2)} ${loanSymbol} · LTV ${formatLtvBps(preview.sizing.effectiveOracleLtvBps)} · 预期 HF ${preview.sizing.projectedHf !== null ? preview.sizing.projectedHf.toFixed(3) : '—'}`
    : null;
  const hedgeLine = useHedge
    ? `Binance 对冲：账户 ${state.binance.account ?? '—'} · ${state.binance.symbol}${preview?.hedgeCheck?.expectedQty ? ` · 预计开空 ${preview.hedgeCheck.expectedQty}（名义 ~$${preview.hedgeCheck.expectedNotionalUsd ?? '—'}）` : ''}`
    : 'Binance 对冲：未启用（纯链上循环贷敞口）';
  const stoppedWarn = state.status !== 'running'
    ? '⚠️ 提示：本次试单不会启动自动插针监控，也不会改变当前运行态；停止态下健康因子 Keeper 仅发送告警不自动平仓，建议验证后通过平仓试单结清，并在启动自动实盘前关闭测试仓位。'
    : '⚠️ 提示：当前正处于实盘运行态，本次将立即执行 1 笔小额主网实盘试单。';

  return [
    '确认在以太坊主网执行 1 笔小额实盘开仓试单（executeFlashLoop）？',
    `当前运行态：${FLASH_LOOP_STATUS_LABELS[state.status]}（${state.mode === 'live' ? '实盘' : '观察'}，试单不会改动运行态或模式）`,
    `循环贷金库：${state.wallet.vaultAddress ?? '—'}（代码指纹 ${shortHex(state.wallet.expectedCodeHash, 10, 6)}）`,
    `市场与本金：${activeMarket.label} · 投入自有本金 ${formatFlashLoopSmallAmount(equityUsdc)} ${loanSymbol}`,
    `执行路由：${FLASH_LOOP_ROUTER_LABELS[routerPreference]}${preview?.quote?.selected ? `（预检最优：${FLASH_LOOP_ROUTER_SHORT[preview.quote.selected.routerMode]}）` : ''} · 通道：${state.config.submitMode}`,
    sizingLine,
    guardLine,
    hedgeLine,
    stoppedWarn,
  ].filter(Boolean).join('\n');
}

export function flashLoopLiveTestCloseConfirmText(
  state: FlashLoopStateView,
  opts: {
    closeMode: FlashLoopLiveTestCloseMode;
    positionId?: string | null;
    routerPreference: FlashLoopRouterPreference;
    withdrawApyRaw?: string | null;
    repayShares?: string | null;
    preview: FlashLoopLiveTestPreview | null;
  },
): string {
  const activeMarket = resolveActiveFlashLoopMarket(state);
  const loanSymbol = state.morpho.loanSymbol ?? activeMarket.loanSymbol;
  const modeTitleMap: Record<FlashLoopLiveTestCloseMode, string> = {
    all: '全部平仓（清零抵押与债务）',
    ratio_25: '按比例部分平仓（25% 撤押）',
    ratio_50: '按比例部分平仓（50% 撤押）',
    position: `指定单仓平仓（${opts.positionId ? shortHex(opts.positionId, 8, 4) : '—'}）`,
    custom: '自定义撤押与还债份额平仓',
    short_only: '仅平清 Binance STRCUSDT 空单（不发链上平仓）',
  };
  if (opts.closeMode === 'short_only') {
    return [
      `确认执行主网实盘平仓试单：${modeTitleMap.short_only}？`,
      `目标仓位：${opts.positionId ? shortHex(opts.positionId, 8, 4) : '自动匹配唯一活跃仓位'}`,
      `Binance 账户：${state.binance.account ?? '—'} · 预计平空 ${opts.preview?.unwindCheck?.estimatedUnwindQty ?? '—'} ${state.binance.symbol}`,
      '仅平清 Binance 空单，不会归还链上 Morpho 借款；若链上仍有未结抵押/负债，持仓将转入待人工核对。',
    ].join('\n');
  }
  const wRaw = opts.withdrawApyRaw ?? opts.preview?.resolvedWithdrawApyRaw ?? null;
  const sRaw = opts.repayShares ?? opts.preview?.resolvedRepayShares ?? null;
  return [
    `确认在以太坊主网执行实盘平仓试单（executeDeLoop）：${modeTitleMap[opts.closeMode]}？`,
    `循环贷金库：${state.wallet.vaultAddress ?? '—'} · 市场：${activeMarket.label}`,
    `平仓路由：${FLASH_LOOP_ROUTER_LABELS[opts.routerPreference]}${opts.preview?.quote?.selected ? `（预检最优：${FLASH_LOOP_ROUTER_SHORT[opts.preview.quote.selected.routerMode]}）` : ''}`,
    wRaw ? `计划撤押：${formatRawToken(wRaw, 18, 4)} apyUSD · 归还份额：${sRaw ?? '按合约全额/自动计算'}` : null,
    opts.preview?.guardCheck?.message ? `金库卖价护栏：${opts.preview.guardCheck.message}` : null,
    opts.preview?.topUpCheck?.message ? `还债补足评估：${opts.preview.topUpCheck.message}` : null,
    opts.preview?.ltvCheck?.message ? `平仓后 LTV：${opts.preview.ltvCheck.message}` : null,
    opts.preview?.unwindCheck?.applicable
      ? `STRC 空单联动：当前净空 ${opts.preview.unwindCheck.currentNetShort} · 预计平空 ${opts.preview.unwindCheck.estimatedUnwindQty} · 残余 ${opts.preview.unwindCheck.remainingShortAfterClose}`
      : null,
    opts.preview?.unwindCheck?.warning ? `⚠️ ${opts.preview.unwindCheck.warning}` : null,
    `采用 Morpho onMorphoRepay 零闪电贷平仓，换回 ${loanSymbol} 并自动结清/按比例联动空单。`,
  ].filter(Boolean).join('\n');
}

// ---- UnlockReceipt 3–20 天费率计算与 Builder 回执摘要 ----

export interface UnlockFeeInfo {
  phase: 'locked' | 'early_window' | 'matured';
  daysElapsed: number;
  feePct: number;
  label: string;
}

export function computeUnlockReceiptFeeInfo(createdAtMs: number, nowMs: number): UnlockFeeInfo {
  const elapsedMs = Math.max(0, nowMs - createdAtMs);
  const days = elapsedMs / 86_400_000;
  if (days < 3) {
    const leftHours = Math.max(1, Math.ceil((3 - days) * 24));
    return {
      phase: 'locked',
      daysElapsed: days,
      feePct: 2.6,
      label: `3 天硬锁中（约 ${leftHours} 小时后可领，Day3 费率 2.60%）`,
    };
  }
  if (days < 20) {
    const progress = (days - 3) / 17;
    const feePct = Math.max(0.1, Math.round((2.6 - progress * 2.5) * 100) / 100);
    return {
      phase: 'early_window',
      daysElapsed: days,
      feePct,
      label: `可领取 · 第 ${days.toFixed(1)} 天（提前费率约 ${feePct.toFixed(2)}%，满 20 天降至 0.10%）`,
    };
  }
  return {
    phase: 'matured',
    daysElapsed: days,
    feePct: 0.1,
    label: '已满 20 天（最低费率 0.10%，可立即领取）',
  };
}

function summarizeBuilderEntries(entries: readonly unknown[]): string {
  if (entries.length === 0) return '—';
  const records = entries.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  if (records.length > 0 && records.every(r => r.endpointLabel === 'observe-sim')) {
    return '观察模拟';
  }
  const accepted = records.filter(r => r.disposition === 'accepted' || r.accepted === true || r.ok === true).length;
  const unknown = records.filter(r => r.disposition === 'unknown').length;
  return unknown > 0
    ? `${accepted}/${entries.length} Builder 受理（${unknown} 传输未知）`
    : `${accepted}/${entries.length} Builder 受理`;
}

export function parseBuilderSummaryBadge(summaryJson: string | null | undefined): string {
  if (!summaryJson) return '—';
  try {
    const parsed: unknown = JSON.parse(summaryJson);
    if (Array.isArray(parsed)) {
      return summarizeBuilderEntries(parsed);
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.results)) {
        return summarizeBuilderEntries(obj.results);
      }
      if (typeof obj.acceptedCount === 'number' && typeof obj.totalBuilders === 'number') {
        return `${obj.acceptedCount}/${obj.totalBuilders} Builder 受理`;
      }
      if (typeof obj.summary === 'string' && obj.summary.trim()) {
        return obj.summary.trim().slice(0, 48);
      }
      if (typeof obj.note === 'string' && obj.note.trim()) {
        return obj.note.trim().slice(0, 48);
      }
    }
    return '已记录';
  } catch {
    return summaryJson.slice(0, 40);
  }
}

export function computeRemainingShortQty(hedgeQty: string | null | undefined, unwoundHedgeQty: string | null | undefined): number {
  const total = Number(hedgeQty ?? 0);
  const unwound = Number(unwoundHedgeQty ?? 0);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const safeUnwound = Number.isFinite(unwound) && unwound > 0 ? unwound : 0;
  const diff = Math.round((total - safeUnwound) * 1_000_000) / 1_000_000;
  return diff > 0 ? diff : 0;
}

export function parseOptionalFiniteNumber(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

export function formatBuilderHosts(endpoints: readonly string[]): string[] {
  return endpoints.map(ep => {
    try {
      return new URL(ep).hostname;
    } catch {
      return ep;
    }
  });
}

export function computeRouteSlippageBps(expectedOutRaw: string, minOutRaw: string): number | null {
  try {
    const exp = BigInt(expectedOutRaw);
    const min = BigInt(minOutRaw);
    if (exp <= 0n || min < 0n || min > exp) return null;
    return Number(((exp - min) * 10_000n) / exp);
  } catch {
    return null;
  }
}
