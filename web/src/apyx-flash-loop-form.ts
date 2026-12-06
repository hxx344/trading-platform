// Apyx apyUSD 单块原子循环贷前端无 DOM 纯逻辑模块（R3）：
// - 共享接口视图类型（严格对齐 /api/apyx/flash-loop/* 契约）
// - 策略参数表单校验（1:1 复用后端 FLASH_LOOP_CONFIG_BOUNDS 与 URL 校验器）
// - 防周末陈旧 CR 爆仓 LTV / 杠杆 / 健康因子实时预览（复用后端 computeRealAnchorLtvCapBps）
// - 金库部署暂存、绑定、冷钱包 Owner Calldata 构造与 Safe Transaction Builder v1.0 JSON 导出
// - 实盘启动预检、二次确认防漂移文案、UnlockReceipt 3–20 天费率计算与状态标签
import { APYX_CONTRACTS, APYX_DECIMALS, validEthRpcUrl } from '../../src/apyx/contracts.ts';
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  MORPHO_APY_USDC_LLTV_BPS,
  validBuilderUrl,
  validWsRpcUrl,
  type FlashLoopConfig,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopStatus,
  type FlashLoopSubmitMode,
} from '../../src/apyx/flash-loop-types.ts';
import type {
  FlashLoopHistoryView,
  FlashLoopQuoteSnapshot,
  FlashLoopRouteCandidateView,
  FlashLoopSetupView,
  FlashLoopSizingPlanView,
  FlashLoopStateView,
  SerializedFlashLoopOnchainStatus,
  SerializedFlashLoopPositionState,
  SerializedFlashLoopVaultState,
} from '../../src/apyx/flash-loop-engine.ts';
import type {
  FlashLoopOwnerCalldataReply,
  FlashLoopPendingDeploy,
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
  format1e8,
  formatRawToken,
  isEthAddress,
  isNonZeroEthAddress,
  isZeroEthAddress,
  parseDecimalToScaledString,
  shortHex,
  ZERO_ETH_ADDRESS,
} from './apyx-exec-form.ts';

export {
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  MORPHO_APY_USDC_LLTV_BPS,
  type FlashLoopConfig,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopStatus,
  type FlashLoopSubmitMode,
};
export type {
  FlashLoopHistoryView,
  FlashLoopQuoteSnapshot,
  FlashLoopRouteCandidateView,
  FlashLoopSetupView,
  FlashLoopSizingPlanView,
  FlashLoopStateView,
  SerializedFlashLoopOnchainStatus,
  SerializedFlashLoopPositionState,
  SerializedFlashLoopVaultState,
  FlashLoopOwnerCalldataReply,
  FlashLoopPendingDeploy,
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
  isZeroEthAddress,
  shortHex,
  ZERO_ETH_ADDRESS,
} from './apyx-exec-form.ts';

export const APYX_FLASH_LOOP_BASE = '/api/apyx/flash-loop';
export const FLASH_LOOP_POLL_MS = 4_000;
export const FLASH_LOOP_BACKGROUND_POLL_MS = 20_000;
export const FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS = 5 * 60_000;
export const FLASH_LOOP_MAX_DEPOSIT_USDC = 10_000_000;

// 与 src/apyx/flash-loop-deploy.ts 的 FLASH_LOOP_GUARD_BOUNDS 保持 1:1 一致（纯常数，不引入合约部署字节码）
export const FLASH_LOOP_GUARD_UI_BOUNDS = {
  minOracleCrMinRaw: 10_000_000n,
  minOracleCrMaxRaw: 105_000_000n,
  maxOracleCrMaxRaw: 105_000_000n,
  maxOracleStaleSecMin: 3_600,
  maxOracleStaleSecMax: 14 * 86_400,
  ownerMaxBuyPriceMinRaw: 10_000_000n,
  ownerMaxBuyPriceMaxRaw: 105_000_000n,
  minBuyDiscountBpsMin: 0,
  minBuyDiscountBpsMax: 9_500,
  ownerMaxLtvBpsMin: 1_000,
  ownerMaxLtvBpsMax: 8_200,
  ownerMaxTotalDebtUsdcMinRaw: 0n,
  ownerMaxTotalDebtUsdcMaxRaw: 10_000_000n * 1_000_000n,
  maxEquityPerTxUsdcMinRaw: 0n,
  maxEquityPerTxUsdcMaxRaw: 10_000_000n * 1_000_000n,
  ownerMinSellPriceMinRaw: 10_000_000n,
  ownerMinSellPriceMaxRaw: 120_000_000n,
  minSellCrRatioBpsMin: 0,
  minSellCrRatioBpsMax: 10_500,
  maxEquityTopUpPerTxUsdcMinRaw: 0n,
  maxEquityTopUpPerTxUsdcMaxRaw: 10_000_000n * 1_000_000n,
  maxVaultRateMinRaw: 10n ** 18n,
  maxVaultRateMaxRaw: 5n * 10n ** 18n,
} as const;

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
  auto: '自动三路比价（推荐）',
  paraswap: 'ParaSwap V6.2',
  pendle: 'Pendle V4',
  direct: 'Direct（Curve / Vault）',
};

export const FLASH_LOOP_ROUTER_SHORT: Record<FlashLoopRouterMode, string> = {
  direct: 'Direct',
  paraswap: 'ParaSwap V6.2',
  pendle: 'Pendle V4',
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
  emergency_pause: '链上锁定',
  deploy: '部署金库',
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

export function rawToBigInt(value: RawNumeric | null | undefined, fallback = 0n): bigint {
  const s = rawToString(value);
  return s !== null ? BigInt(s) : fallback;
}

export function formatHealthFactor1e4(raw: RawNumeric | null | undefined): string {
  const s = rawToString(raw);
  if (s === null) return '—';
  const n = BigInt(s);
  if (n <= 0n) return '—';
  // 合约无债时通常返回 max uint256 或 0
  if (n >= 1_000_000_000n) return '∞';
  return (Number(n) / 10_000).toFixed(3);
}

export function formatLtvBps(raw: RawNumeric | number | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'number' ? raw : Number(rawToBigInt(raw, -1n));
  if (!Number.isFinite(num) || num < 0) return '—';
  return `${(num / 100).toFixed(2)}%`;
}

// ---- 策略配置表单（1:1 对齐后端 FLASH_LOOP_CONFIG_BOUNDS） ----

export interface FlashLoopConfigDraft {
  enabled: boolean;
  minDiscountPct: string;
  targetExitCrRatioPct: string;
  equityPerTradeUsdc: string;
  maxTotalDebtUsdc: string;
  targetSafeLtvPct: string;
  emergencyDeLoopLtvPct: string;
  minMorphoAvailableUsdc: string;
  morphoLiquidityBufferPct: string;
  maxMorphoBorrowApyPct: string;
  routerPreference: FlashLoopRouterPreference;
  maxSlippageBps: string;
  submitMode: FlashLoopSubmitMode;
  maxGasGwei: string;
  priorityFeeGwei: string;
  minEthGas: string;
  blockDeadlineOffset: string;
  builderEndpointsText: string;
  enableBinanceHedge: boolean;
  hedgeRatio: string;
  hedgeMaxSpreadBps: string;
  maxStrcDropPct: string;
  cooldownSec: string;
  maxConsecutiveReverts: string;
}

export function flashLoopConfigToDraft(cfg: FlashLoopConfig): FlashLoopConfigDraft {
  return {
    enabled: cfg.enabled,
    minDiscountPct: String(cfg.minDiscountPct),
    targetExitCrRatioPct: String(cfg.targetExitCrRatioPct),
    equityPerTradeUsdc: String(cfg.equityPerTradeUsdc),
    maxTotalDebtUsdc: String(cfg.maxTotalDebtUsdc),
    targetSafeLtvPct: String(cfg.targetSafeLtvPct),
    emergencyDeLoopLtvPct: String(cfg.emergencyDeLoopLtvPct),
    minMorphoAvailableUsdc: String(cfg.minMorphoAvailableUsdc),
    morphoLiquidityBufferPct: String(cfg.morphoLiquidityBufferPct),
    maxMorphoBorrowApyPct: String(cfg.maxMorphoBorrowApyPct),
    routerPreference: cfg.routerPreference,
    maxSlippageBps: String(cfg.maxSlippageBps),
    submitMode: cfg.submitMode,
    maxGasGwei: String(cfg.maxGasGwei),
    priorityFeeGwei: String(cfg.priorityFeeGwei),
    minEthGas: String(cfg.minEthGas),
    blockDeadlineOffset: String(cfg.blockDeadlineOffset),
    builderEndpointsText: cfg.builderEndpoints.join('\n'),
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

export function validateFlashLoopConfigDraft(
  draft: FlashLoopConfigDraft,
): { ok: true; config: FlashLoopConfig } | { ok: false; error: string } {
  const B = FLASH_LOOP_CONFIG_BOUNDS;

  const minDiscount = parseFiniteNum(draft.minDiscountPct, B.minDiscountPct.min, B.minDiscountPct.max, '最低折价触发线(%)');
  if (!minDiscount.ok) return minDiscount;
  const minDiscountPct = roundScale(minDiscount.value, 100);

  const targetExit = parseFiniteNum(draft.targetExitCrRatioPct, B.targetExitCrRatioPct.min, B.targetExitCrRatioPct.max, '回归退出目标比率(%)');
  if (!targetExit.ok) return targetExit;
  const targetExitCrRatioPct = roundScale(targetExit.value, 100);

  const entryMaxCrRatioPct = roundScale(100 - minDiscountPct, 100);
  if (targetExitCrRatioPct <= entryMaxCrRatioPct) {
    return {
      ok: false,
      error: `回归退出比率（${targetExitCrRatioPct}%）须严格高于最高开仓比率（${entryMaxCrRatioPct}%）`,
    };
  }

  const equity = parseFiniteNum(draft.equityPerTradeUsdc, B.equityPerTradeUsdc.min, B.equityPerTradeUsdc.max, '单笔自有本金(USDC)');
  if (!equity.ok) return equity;
  const maxTotalDebt = parseFiniteNum(draft.maxTotalDebtUsdc, B.maxTotalDebtUsdc.min, B.maxTotalDebtUsdc.max, '最大总负债上限(USDC)');
  if (!maxTotalDebt.ok) return maxTotalDebt;

  const targetSafeLtv = parseFiniteNum(draft.targetSafeLtvPct, B.targetSafeLtvPct.min, B.targetSafeLtvPct.max, '真实锚安全目标 LTV(%)');
  if (!targetSafeLtv.ok) return targetSafeLtv;
  const targetSafeLtvPct = roundScale(targetSafeLtv.value, 100);

  const minEmergencyLtv = roundScale(targetSafeLtvPct + B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct, 100);
  const emergencyDeLoop = parseFiniteNum(
    draft.emergencyDeLoopLtvPct,
    minEmergencyLtv,
    B.emergencyDeLoopLtvPct.max,
    '紧急减仓触发 LTV(%)',
  );
  if (!emergencyDeLoop.ok) {
    return {
      ok: false,
      error: `紧急减仓触发 LTV(%) 须介于 ${minEmergencyLtv} 与 ${B.emergencyDeLoopLtvPct.max} 之间（至少高于安全目标 LTV ${B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct} 个百分点）`,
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

  if (!['auto', 'paraswap', 'pendle', 'direct'].includes(draft.routerPreference)) {
    return { ok: false, error: '路由偏好须为 auto / paraswap / pendle / direct' };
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
  const cooldown = parseFiniteNum(draft.cooldownSec, B.cooldownSec.min, B.cooldownSec.max, '执行冷却秒数', true);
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
      minDiscountPct,
      targetExitCrRatioPct,
      equityPerTradeUsdc: roundScale(equity.value, 100),
      maxTotalDebtUsdc: roundScale(maxTotalDebt.value, 100),
      targetSafeLtvPct,
      emergencyDeLoopLtvPct: roundScale(emergencyDeLoop.value, 100),
      minMorphoAvailableUsdc: roundScale(minMorphoAvail.value, 100),
      morphoLiquidityBufferPct: roundScale(morphoBuf.value, 100),
      maxMorphoBorrowApyPct: roundScale(maxBorrowApy.value, 100),
      routerPreference: draft.routerPreference,
      maxSlippageBps: maxSlip.value,
      submitMode: draft.submitMode,
      maxGasGwei,
      priorityFeeGwei,
      minEthGas: roundScale(minEthGas.value, 10_000),
      blockDeadlineOffset: blockDeadline.value,
      builderEndpoints,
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
  targetSafeLtvPct: number;
  vaultMaxLtvBps: number;
  cappedCr: number | null;
  liveEstimatedCr: number | null;
  spotApyPriceUsdc: number | null;
  oraclePriceUsdc: number | null;
  morphoAvailableUsdc: number | null;
  morphoLiquidityBufferPct: number;
  minMorphoAvailableUsdc: number;
  currentDebtUsdc?: number;
  maxTotalDebtUsdc?: number;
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
}

export function previewFlashLoopLeverage(input: FlashLoopLeveragePreviewInput): FlashLoopLeveragePreview {
  const {
    equityUsdc,
    targetSafeLtvPct,
    vaultMaxLtvBps,
    cappedCr,
    liveEstimatedCr,
    spotApyPriceUsdc,
    oraclePriceUsdc,
    morphoAvailableUsdc,
    morphoLiquidityBufferPct,
    minMorphoAvailableUsdc,
    currentDebtUsdc = 0,
    maxTotalDebtUsdc = Number.POSITIVE_INFINITY,
  } = input;

  if (
    !Number.isFinite(equityUsdc) || equityUsdc <= 0
    || !Number.isFinite(targetSafeLtvPct) || targetSafeLtvPct <= 0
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
    };
  }

  const effectiveAnchorCr = liveEstimatedCr !== null && Number.isFinite(liveEstimatedCr) && liveEstimatedCr > 0
    ? Math.min(cappedCr, liveEstimatedCr)
    : cappedCr;
  const weekendClamped = effectiveAnchorCr < cappedCr - 1e-6;

  const targetSafeBps = Math.round(targetSafeLtvPct * 100);
  const safeVaultMaxBps = Number.isFinite(vaultMaxLtvBps) && vaultMaxLtvBps > 0 ? Math.floor(vaultMaxLtvBps) : 6_800;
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
    };
  }

  const k = (targetOracleLtvCapBps / 10_000) * (oraclePriceUsdc / spotApyPriceUsdc);
  let estFlashUsdc = k >= 0.995 ? equityUsdc * 10 : (equityUsdc * k) / (1 - k);
  let cappedBy: FlashLoopLeveragePreview['cappedBy'] = weekendClamped
    ? 'weekend_cr'
    : (safeVaultMaxBps < targetSafeBps ? 'vault_ltv' : 'none');

  const remainingDebt = Math.max(0, maxTotalDebtUsdc - Math.max(0, currentDebtUsdc));
  if (estFlashUsdc > remainingDebt) {
    estFlashUsdc = remainingDebt;
    cappedBy = 'debt_cap';
  }
  if (morphoAvailableUsdc !== null && Number.isFinite(morphoAvailableUsdc)) {
    if (morphoAvailableUsdc < minMorphoAvailableUsdc) {
      estFlashUsdc = 0;
      cappedBy = 'morpho_liquidity';
    } else {
      const safeCap = morphoAvailableUsdc * (Math.min(100, Math.max(1, morphoLiquidityBufferPct)) / 100);
      if (estFlashUsdc > safeCap) {
        estFlashUsdc = safeCap;
        cappedBy = 'morpho_liquidity';
      }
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
  // 若周一开盘 Chainlink CR 补跌至 effectiveAnchorCr，真实预言机价等比回落，健康因子同步收敛
  const crRatio = cappedCr > 0 ? effectiveAnchorCr / cappedCr : 1;
  const estRealAnchorHf = estOracleHf !== null ? estOracleHf * crRatio : null;

  let note: string;
  if (cappedBy === 'morpho_liquidity') {
    note = estFlashUsdc <= 0
      ? 'Morpho 可用 USDC 低于最低准入门槛，当前拒绝开新杠杆仓'
      : '已按 Morpho 可用流动性安全缓冲自动缩量，避免竞态 revert';
  } else if (cappedBy === 'debt_cap') {
    note = '已按最大总负债上限自动缩量';
  } else if (weekendClamped) {
    note = `美股/周末 STRC 走弱：已自动将链上 LTV 硬顶从 ${targetSafeLtvPct.toFixed(1)}% 下压至 ${targetOracleLtvCapPct.toFixed(2)}%，防止周一开盘 Chainlink CR 补跌击穿 86% 清算线`;
  } else if (cappedBy === 'vault_ltv') {
    note = `已受金库合约链上硬顶 ${(safeVaultMaxBps / 100).toFixed(2)}% 约束`;
  } else {
    note = `按目标安全 LTV ${targetOracleLtvCapPct.toFixed(2)}% 规划单块 0% 闪电贷杠杆`;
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
  };
}

// ---- 金库护栏草稿、一键部署暂存与绑定校验 ----

export interface FlashLoopGuardDraft {
  minOracleCr: string;
  maxOracleCr: string;
  maxOracleStaleSec: string;
  ownerMaxBuyPrice: string;
  minBuyDiscountBps: string;
  ownerMaxLtvBps: string;
  ownerMaxTotalDebtUsdc: string;
  maxEquityPerTxUsdc: string;
  allowOperatorDeLoop: boolean;
  ownerMinSellPrice: string;
  minSellCrRatioBps: string;
  maxEquityTopUpPerTxUsdc: string;
  allowParaswapRouter: boolean;
  allowPendleRouter: boolean;
  maxVaultRate: string;
}

export const DEFAULT_FLASH_LOOP_GUARD_DRAFT: FlashLoopGuardDraft = {
  minOracleCr: '0.70',
  maxOracleCr: '1.00',
  maxOracleStaleSec: '604800',
  ownerMaxBuyPrice: '0.92',
  minBuyDiscountBps: '800',
  ownerMaxLtvBps: '6800',
  ownerMaxTotalDebtUsdc: '50000',
  maxEquityPerTxUsdc: '20000',
  allowOperatorDeLoop: true,
  ownerMinSellPrice: '0.94',
  minSellCrRatioBps: '9400',
  maxEquityTopUpPerTxUsdc: '2000',
  allowParaswapRouter: true,
  allowPendleRouter: true,
  maxVaultRate: '3',
};

export function guardDraftFromFlashLoopSerialized(
  cfg: SerializedFlashLoopGuardConfig | SerializedFlashLoopVaultState | null | undefined,
): FlashLoopGuardDraft {
  if (!cfg) return { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT };
  return {
    minOracleCr: format1e8(rawToString(cfg.minOracleCr), 8),
    maxOracleCr: format1e8(rawToString(cfg.maxOracleCr), 8),
    maxOracleStaleSec: String(cfg.maxOracleStaleSec),
    ownerMaxBuyPrice: format1e8(rawToString(cfg.ownerMaxBuyPrice), 8),
    minBuyDiscountBps: String(cfg.minBuyDiscountBps),
    ownerMaxLtvBps: String(cfg.ownerMaxLtvBps),
    ownerMaxTotalDebtUsdc: formatRawToken(rawToString(cfg.ownerMaxTotalDebtUsdc), APYX_DECIMALS.usdc, 6),
    maxEquityPerTxUsdc: formatRawToken(rawToString(cfg.maxEquityPerTxUsdc), APYX_DECIMALS.usdc, 6),
    allowOperatorDeLoop: Boolean(cfg.allowOperatorDeLoop),
    ownerMinSellPrice: format1e8(rawToString(cfg.ownerMinSellPrice), 8),
    minSellCrRatioBps: String(cfg.minSellCrRatioBps),
    maxEquityTopUpPerTxUsdc: formatRawToken(rawToString(cfg.maxEquityTopUpPerTxUsdc), APYX_DECIMALS.usdc, 6),
    allowParaswapRouter: Boolean(cfg.allowParaswapRouter),
    allowPendleRouter: Boolean(cfg.allowPendleRouter),
    maxVaultRate: formatRawToken(rawToString(cfg.maxVaultRate), 18, 6),
  };
}

export function validateFlashLoopGuardDraft(
  draft: FlashLoopGuardDraft,
): { ok: true; guardConfig: SerializedFlashLoopGuardConfig } | { ok: false; error: string } {
  const b = FLASH_LOOP_GUARD_UI_BOUNDS;
  const minOracleCr = parseDecimalToScaledString(draft.minOracleCr, 8, 'CR 预言机下限', {
    minRaw: b.minOracleCrMinRaw,
    maxRaw: b.minOracleCrMaxRaw,
  });
  if (!minOracleCr.ok) return minOracleCr;

  const maxOracleCr = parseDecimalToScaledString(draft.maxOracleCr, 8, 'CR 预言机上限', {
    minRaw: b.minOracleCrMinRaw,
    maxRaw: b.maxOracleCrMaxRaw,
  });
  if (!maxOracleCr.ok) return maxOracleCr;
  if (BigInt(minOracleCr.value) > BigInt(maxOracleCr.value)) {
    return { ok: false, error: 'CR 预言机下限不能高于上限' };
  }

  const maxOracleStaleSec = parseFiniteNum(
    draft.maxOracleStaleSec,
    b.maxOracleStaleSecMin,
    b.maxOracleStaleSecMax,
    '预言机陈旧上限(秒)',
    true,
  );
  if (!maxOracleStaleSec.ok) return maxOracleStaleSec;

  const ownerMaxBuyPrice = parseDecimalToScaledString(draft.ownerMaxBuyPrice, 8, 'Owner 最高买价', {
    minRaw: b.ownerMaxBuyPriceMinRaw,
    maxRaw: b.ownerMaxBuyPriceMaxRaw,
  });
  if (!ownerMaxBuyPrice.ok) return ownerMaxBuyPrice;

  const minBuyDiscountBps = parseFiniteNum(
    draft.minBuyDiscountBps,
    b.minBuyDiscountBpsMin,
    b.minBuyDiscountBpsMax,
    '最小买单折价(bps)',
    true,
  );
  if (!minBuyDiscountBps.ok) return minBuyDiscountBps;

  const ownerMaxLtvBps = parseFiniteNum(
    draft.ownerMaxLtvBps,
    b.ownerMaxLtvBpsMin,
    b.ownerMaxLtvBpsMax,
    '链上 LTV 硬顶(bps)',
    true,
  );
  if (!ownerMaxLtvBps.ok) return ownerMaxLtvBps;

  const ownerMaxTotalDebtUsdc = parseDecimalToScaledString(draft.ownerMaxTotalDebtUsdc, APYX_DECIMALS.usdc, '总债务硬顶(USDC)', {
    minRaw: b.ownerMaxTotalDebtUsdcMinRaw,
    maxRaw: b.ownerMaxTotalDebtUsdcMaxRaw,
  });
  if (!ownerMaxTotalDebtUsdc.ok) return ownerMaxTotalDebtUsdc;

  const maxEquityPerTxUsdc = parseDecimalToScaledString(draft.maxEquityPerTxUsdc, APYX_DECIMALS.usdc, '单笔自有本金硬顶(USDC)', {
    minRaw: b.maxEquityPerTxUsdcMinRaw,
    maxRaw: b.maxEquityPerTxUsdcMaxRaw,
  });
  if (!maxEquityPerTxUsdc.ok) return maxEquityPerTxUsdc;

  const ownerMinSellPrice = parseDecimalToScaledString(draft.ownerMinSellPrice, 8, 'Owner 最低卖价', {
    minRaw: b.ownerMinSellPriceMinRaw,
    maxRaw: b.ownerMinSellPriceMaxRaw,
  });
  if (!ownerMinSellPrice.ok) return ownerMinSellPrice;

  const minSellCrRatioBps = parseFiniteNum(
    draft.minSellCrRatioBps,
    b.minSellCrRatioBpsMin,
    b.minSellCrRatioBpsMax,
    '平仓相对 CR 最低比例(bps)',
    true,
  );
  if (!minSellCrRatioBps.ok) return minSellCrRatioBps;

  const maxEquityTopUpPerTxUsdc = parseDecimalToScaledString(
    draft.maxEquityTopUpPerTxUsdc,
    APYX_DECIMALS.usdc,
    '单笔平仓补债上限(USDC)',
    { minRaw: b.maxEquityTopUpPerTxUsdcMinRaw, maxRaw: b.maxEquityTopUpPerTxUsdcMaxRaw },
  );
  if (!maxEquityTopUpPerTxUsdc.ok) return maxEquityTopUpPerTxUsdc;

  const maxVaultRate = parseDecimalToScaledString(draft.maxVaultRate, 18, 'apyUSD 兑换率上限', {
    minRaw: b.maxVaultRateMinRaw,
    maxRaw: b.maxVaultRateMaxRaw,
  });
  if (!maxVaultRate.ok) return maxVaultRate;

  if (draft.allowOperatorDeLoop) {
    if (BigInt(ownerMinSellPrice.value) <= BigInt(ownerMaxBuyPrice.value)) {
      return { ok: false, error: '开启热钱包平仓时，Owner 最低卖价必须严格高于最高买价（防对敲洗空）' };
    }
    if (minSellCrRatioBps.value > 0 && minSellCrRatioBps.value <= 10_000 - minBuyDiscountBps.value) {
      return {
        ok: false,
        error: '开启热钱包平仓且启用相对 CR 比例下限时，minSellCrRatioBps 须严格大于 10000 - minBuyDiscountBps',
      };
    }
  }

  return {
    ok: true,
    guardConfig: {
      minOracleCr: minOracleCr.value,
      maxOracleCr: maxOracleCr.value,
      maxOracleStaleSec: maxOracleStaleSec.value,
      ownerMaxBuyPrice: ownerMaxBuyPrice.value,
      minBuyDiscountBps: minBuyDiscountBps.value,
      ownerMaxLtvBps: ownerMaxLtvBps.value,
      ownerMaxTotalDebtUsdc: ownerMaxTotalDebtUsdc.value,
      maxEquityPerTxUsdc: maxEquityPerTxUsdc.value,
      allowOperatorDeLoop: draft.allowOperatorDeLoop,
      ownerMinSellPrice: ownerMinSellPrice.value,
      minSellCrRatioBps: minSellCrRatioBps.value,
      maxEquityTopUpPerTxUsdc: maxEquityTopUpPerTxUsdc.value,
      allowParaswapRouter: draft.allowParaswapRouter,
      allowPendleRouter: draft.allowPendleRouter,
      maxVaultRate: maxVaultRate.value,
    },
  };
}

export function flashLoopGuardSummary(
  cfg: SerializedFlashLoopGuardConfig | SerializedFlashLoopVaultState | null | undefined,
): string {
  if (!cfg) return '推荐默认护栏：LTV ≤ 68% · 总债 ≤ $50k · 买折价 ≥ 8% · ParaSwap + Pendle 开启';
  const ltv = `${(cfg.ownerMaxLtvBps / 100).toFixed(2).replace(/\.00$/, '')}%`;
  const debtCap = `$${formatRawToken(rawToString(cfg.ownerMaxTotalDebtUsdc), APYX_DECIMALS.usdc, 0)}`;
  const buyCap = `$${format1e8(rawToString(cfg.ownerMaxBuyPrice), 4)}`;
  const minDisc = `${(cfg.minBuyDiscountBps / 100).toFixed(2).replace(/\.00$/, '')}%`;
  const routers = [
    'Direct',
    cfg.allowParaswapRouter ? 'ParaSwap' : null,
    cfg.allowPendleRouter ? 'Pendle' : null,
  ].filter(Boolean).join('+');
  return `LTV ≤ ${ltv} · 总债 ≤ ${debtCap} · 买价 ≤ ${buyCap} · 折价 ≥ ${minDisc} · 路由 ${routers}`;
}

export interface FlashLoopStageDraft {
  expectedOwner: string;
  operatorPrivateKey: string;
  rpcUrl: string;
  wsRpcUrl: string;
  guard: FlashLoopGuardDraft;
}

export function validateFlashLoopStageDraft(
  draft: FlashLoopStageDraft,
): {
  ok: true;
  payload: {
    expectedOwner: string;
    operatorPrivateKey: string;
    guardConfig: SerializedFlashLoopGuardConfig;
    rpcUrl?: string;
    wsRpcUrl?: string;
  };
} | { ok: false; error: string } {
  const owner = draft.expectedOwner.trim();
  if (!isNonZeroEthAddress(owner)) {
    return { ok: false, error: '请填写有效的冷钱包 Owner 地址（硬件钱包或 Safe 多签地址，不可为零地址）' };
  }
  const pk = draft.operatorPrivateKey.trim();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(pk)) {
    return { ok: false, error: 'Operator 代理热私钥须为 64 位十六进制字符串（可点上方「一键生成新热私钥」）' };
  }
  const rpc = draft.rpcUrl.trim();
  if (rpc && !validEthRpcUrl(rpc)) {
    return { ok: false, error: '以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash' };
  }
  const ws = draft.wsRpcUrl.trim();
  if (ws && !validWsRpcUrl(ws)) {
    return { ok: false, error: 'WebSocket RPC 须为 wss:// 或本机/内网/Tailscale ws:// 地址，且不能含账密或 hash' };
  }
  const guard = validateFlashLoopGuardDraft(draft.guard);
  if (!guard.ok) return guard;
  return {
    ok: true,
    payload: {
      expectedOwner: owner,
      operatorPrivateKey: pk.startsWith('0x') || pk.startsWith('0X') ? `0x${pk.slice(2)}` : `0x${pk}`,
      guardConfig: guard.guardConfig,
      ...(rpc ? { rpcUrl: rpc } : {}),
      ...(ws ? { wsRpcUrl: ws } : {}),
    },
  };
}

export interface FlashLoopBindDraft {
  vaultAddress: string;
  operatorPrivateKey: string;
  expectedOwner: string;
  rpcUrl: string;
  wsRpcUrl: string;
}

export function validateFlashLoopBindDraft(
  draft: FlashLoopBindDraft,
): {
  ok: true;
  payload: {
    vaultAddress: string;
    operatorPrivateKey: string;
    expectedOwner?: string;
    rpcUrl?: string;
    wsRpcUrl?: string;
  };
} | { ok: false; error: string } {
  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: 'ApyxFlashLoopVault 合约地址须为有效的非零以太坊地址' };
  }
  const pk = draft.operatorPrivateKey.trim();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(pk)) {
    return { ok: false, error: 'Operator 代理热私钥须为 64 位十六进制字符串（可带 0x）' };
  }
  const expectedOwner = draft.expectedOwner.trim();
  if (expectedOwner) {
    if (!isNonZeroEthAddress(expectedOwner)) {
      return { ok: false, error: '预期冷钱包 Owner 地址格式无效或为零地址' };
    }
    if (expectedOwner.toLowerCase() === vaultAddress.toLowerCase()) {
      return { ok: false, error: '冷钱包 Owner 地址不能与 Vault 合约地址相同' };
    }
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
      operatorPrivateKey: pk.startsWith('0x') || pk.startsWith('0X') ? `0x${pk.slice(2)}` : `0x${pk}`,
      ...(expectedOwner ? { expectedOwner } : {}),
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

export function flashLoopDeployBlocker(
  setup: FlashLoopSetupView,
  nowMs: number,
  liveError: string | null,
): string | null {
  if (liveError) return `状态刷新异常（${liveError}），请恢复后再部署`;
  if (setup.deploy) {
    const leftMs = FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS - Math.max(0, nowMs - setup.deploy.at);
    if (leftMs > 0) {
      const leftSec = Math.ceil(leftMs / 1_000);
      return `部署交易已发出，等待主网确认中（若 ${leftSec} 秒后仍未上链可同 Nonce 加价重发）`;
    }
  }
  if (setup.ethWei === null) {
    return setup.rpcError ? `主网节点暂不可读：${setup.rpcError}` : '正在读取 Operator 热钱包余额与部署 Gas 估算…';
  }
  const bal = BigInt(setup.ethWei);
  if (bal === 0n) {
    const need = setup.estDeployFeeWei ? `${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH` : '少量 ETH';
    return `Operator 热钱包余额为 0 ETH，请先转入至少约 ${need}（建议多留 0.02 ETH 作为单块循环贷 Gas）`;
  }
  if (setup.estDeployFeeWei && bal < BigInt(setup.estDeployFeeWei)) {
    return `Operator 余额（${formatRawToken(setup.ethWei, 18, 5)} ETH）低于当前预估部署上限（${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH）`;
  }
  return null;
}

export function flashLoopDeployConfirmText(setup: FlashLoopSetupView): string {
  const isRetry = Boolean(setup.deploy);
  const feeText = setup.estDeployFeeWei
    ? `约 ${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH（最坏上限，实际按链上 Gas 结算）`
    : '按主网实时 Gas 结算';
  return [
    isRetry
      ? '确认在原 Nonce 上加价 25% 重发 ApyxFlashLoopVault 部署交易？（合约地址不变，不会重复部署两个合约）'
      : '确认由 Operator 热钱包在以太坊主网一键部署 ApyxFlashLoopVault 单块循环贷金库合约？',
    `冷钱包 Owner（资产/解杠杆/解锁独占）：${setup.expectedOwner}`,
    `代理 Operator（仅调 executeFlashLoop / executeDeLoop / emergencyPause，零提币权）：${setup.operatorAddress}`,
    `链上护栏：${flashLoopGuardSummary(setup.guardConfig)}`,
    `预估部署费用：${feeText}（当前余额 ${formatRawToken(setup.ethWei, 18, 5)} ETH）`,
    `主网节点：${setup.rpcHost}`,
    '部署完成后请由冷钱包向金库转入自有 USDC 本金即可启动。',
  ].join('\n');
}

// ---- 冷钱包 Owner Calldata 构造与 Safe Transaction Builder v1.0 JSON ----

export type FlashLoopOwnerActionId =
  | 'deploy'
  | 'depositUsdc'
  | 'setRouterEnabled'
  | 'ownerDeLoop'
  | 'ownerStartUnlock'
  | 'ownerClaimUnlock'
  | 'ownerRepay'
  | 'ownerWithdrawCollateral'
  | 'setGuardConfig'
  | 'setOperator'
  | 'pause'
  | 'unpause'
  | 'withdrawToken'
  | 'rescueERC20'
  | 'withdrawETH'
  | 'transferOwnership'
  | 'acceptOwnership'
  | 'cancelOwnershipTransfer';

export const FLASH_LOOP_OWNER_ACTIONS: readonly { id: FlashLoopOwnerActionId; label: string; hint: string }[] = [
  { id: 'setGuardConfig', label: 'setGuardConfig · 修改链上循环贷护栏', hint: '调整 LTV 硬顶、总债务上限、折价/买卖价边界与路由开关' },
  { id: 'setRouterEnabled', label: 'setRouterEnabled · 启停外部路由白名单', hint: '独立开关 ParaSwap V6.2 / Pendle Router V4 熔断' },
  { id: 'ownerDeLoop', label: 'ownerDeLoop · 冷钱包危机逃生单块平仓', hint: '绕过 paused 与 CR 护栏，仅守 minUsdcOut 强行解杠杆' },
  { id: 'ownerRepay', label: 'ownerRepay · 金库自有 USDC 直接还 Morpho 债', hint: '不换币直接偿还 Morpho 借款资产或 borrowShares' },
  { id: 'ownerWithdrawCollateral', label: 'ownerWithdrawCollateral · 提取 Morpho 抵押 apyUSD', hint: '在安全健康因子下从 Morpho 撤出抵押品' },
  { id: 'ownerStartUnlock', label: 'ownerStartUnlock · 发起 apyUSD 解锁赎回', hint: '扣 0.10% 预付费铸造 UnlockReceipt（硬锁 3 天，Day3 2.60%→Day20 0.10%）' },
  { id: 'ownerClaimUnlock', label: 'ownerClaimUnlock · 领取 UnlockReceipt 净 apxUSD', hint: '满 3 天后按 tokenId 领取净 apxUSD 至指定地址' },
  { id: 'depositUsdc', label: 'depositUsdc · 向金库转入 USDC 本金', hint: '由任意持有 USDC 的冷钱包向金库转入自有本金' },
  { id: 'withdrawToken', label: 'withdrawToken · 提取金库指定数额代币', hint: '按最小单位从金库提取 USDC/apxUSD/apyUSD 或任意 ERC-20' },
  { id: 'rescueERC20', label: 'rescueERC20 · 一键提取金库代币全部余额', hint: '将金库内该 ERC-20 全部余额转至指定接收地址' },
  { id: 'withdrawETH', label: 'withdrawETH · 提取金库滞留 ETH', hint: '从金库合约提取意外滞留的原生 ETH（wei）' },
  { id: 'setOperator', label: 'setOperator · 更换或吊销 Operator 热钱包', hint: '传入零地址立即撤销服务器自动循环贷权限' },
  { id: 'pause', label: 'pause · 暂停金库全部 Operator 执行', hint: '链上暂停 executeFlashLoop 与 executeDeLoop' },
  { id: 'unpause', label: 'unpause · 解除金库链上锁定', hint: '仅 Owner 可解除 emergencyPause 或 pause' },
  { id: 'transferOwnership', label: 'transferOwnership · 两步移交 Owner', hint: '发起所有权转移（需新冷钱包调 acceptOwnership 生效）' },
  { id: 'acceptOwnership', label: 'acceptOwnership · 新 Owner 确认接管', hint: '由待接收的新冷钱包 Owner 地址签名执行' },
  { id: 'cancelOwnershipTransfer', label: 'cancelOwnershipTransfer · 取消移交 Owner', hint: '取消尚未接受的所有权转移' },
  { id: 'deploy', label: 'deploy · 部署新 ApyxFlashLoopVault 合约', hint: '冷钱包直接发送合约部署交易（to = null）' },
];

export type FlashLoopQuickWithdrawAsset = 'USDC' | 'apxUSD' | 'apyUSD' | 'ETH';

export function buildFlQuickDepositRequest(
  vaultAddress: string,
  amount: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const amt = parseDecimalToScaledString(amount, APYX_DECIMALS.usdc, '转入 USDC 数量', {
    minRaw: 1n,
    maxRaw: BigInt(FLASH_LOOP_MAX_DEPOSIT_USDC) * 10n ** BigInt(APYX_DECIMALS.usdc),
  });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'depositUsdc', vaultAddress: vaultAddress.trim(), amount: amount.trim() },
  };
}

export function buildFlQuickWithdrawRequest(input: {
  vaultAddress: string;
  asset: FlashLoopQuickWithdrawAsset;
  withdrawAll: boolean;
  amount: string;
  to: string;
  vaultEthWei?: string | null;
}): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  if (!isNonZeroEthAddress(input.to)) return { ok: false, error: '接收地址须为有效的非零以太坊地址' };
  const vaultAddress = input.vaultAddress.trim();
  const to = input.to.trim();

  if (input.asset === 'ETH') {
    if (input.withdrawAll) {
      const wei = input.vaultEthWei && /^\d+$/.test(input.vaultEthWei) ? BigInt(input.vaultEthWei) : 0n;
      if (wei <= 0n) return { ok: false, error: '金库当前没有滞留的 ETH 可提取' };
      return { ok: true, body: { action: 'withdrawETH', vaultAddress, to, amountWei: wei.toString() } };
    }
    const amt = parseDecimalToScaledString(input.amount, 18, '提取 ETH 数量', { minRaw: 1n });
    if (!amt.ok) return amt;
    return { ok: true, body: { action: 'withdrawETH', vaultAddress, to, amountEth: input.amount.trim() } };
  }

  const tokenAddress = input.asset === 'USDC'
    ? APYX_CONTRACTS.usdc
    : input.asset === 'apxUSD'
      ? APYX_CONTRACTS.apxUsd
      : APYX_CONTRACTS.apyUsd;
  if (input.withdrawAll) {
    return { ok: true, body: { action: 'rescueERC20', vaultAddress, tokenAddress, to } };
  }
  const decimals = input.asset === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apyUsd;
  const amt = parseDecimalToScaledString(input.amount, decimals, `提取 ${input.asset} 数量`, { minRaw: 1n });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'withdrawToken', vaultAddress, tokenAddress, to, amount: input.amount.trim() },
  };
}

export function buildFlRouterToggleRequest(
  vaultAddress: string,
  allowParaswap: boolean,
  allowPendle: boolean,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  return {
    ok: true,
    body: {
      action: 'setRouterEnabled',
      vaultAddress: vaultAddress.trim(),
      allowParaswap,
      allowPendle,
    },
  };
}

export function buildFlOwnerDeLoopRequest(input: {
  vaultAddress: string;
  repayShares: string;
  withdrawCollateralApy: string;
  minUsdcOut: string;
  routerMode: FlashLoopRouterMode;
  routerData?: string;
  deadlineBlock: string;
  currentBorrowShares?: RawNumeric | null;
  allowZeroRepay?: boolean;
}): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const repayRaw = input.repayShares.trim();
  if (!/^\d+$/.test(repayRaw)) {
    return { ok: false, error: '还债份额 repayShares 须为非负整数 borrowShares（0 仅表示不还债、只撤抵押，并非全部还债）' };
  }
  if (BigInt(repayRaw) === 0n && !input.allowZeroRepay) {
    if (input.currentBorrowShares === null) {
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
  const minUsdc = parseDecimalToScaledString(input.minUsdcOut, APYX_DECIMALS.usdc, '最低收回 USDC', {
    minRaw: 0n,
  });
  if (!minUsdc.ok) return minUsdc;
  const deadlineRaw = input.deadlineBlock.trim();
  if (!/^\d+$/.test(deadlineRaw) || BigInt(deadlineRaw) <= 0n) {
    return { ok: false, error: 'deadlineBlock 须为正整数区块高度' };
  }
  const routerData = input.routerData?.trim() || '0x';
  if (routerData !== '0x' && (!/^0x[0-9a-fA-F]+$/.test(routerData) || routerData.length % 2 !== 0)) {
    return { ok: false, error: 'routerData 须为合法十六进制 calldata（Direct 路由留 0x）' };
  }
  if (input.routerMode !== 'direct' && routerData === '0x') {
    return { ok: false, error: 'ParaSwap / Pendle 外部路由须填入有效 routerData，或切回 direct（内置 Curve）危机逃生' };
  }
  return {
    ok: true,
    body: {
      action: 'ownerDeLoop',
      vaultAddress: input.vaultAddress.trim(),
      repayShares: repayRaw,
      withdrawCollateralApy: withdrawApy.value,
      minUsdcOut: minUsdc.value,
      routerMode: input.routerMode,
      routerData,
      deadlineBlock: deadlineRaw,
    },
  };
}

export function buildFlStartUnlockRequest(
  vaultAddress: string,
  apyAmount: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const amt = parseDecimalToScaledString(apyAmount, APYX_DECIMALS.apyUsd, '解锁 apyUSD 数量', { minRaw: 1n });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'ownerStartUnlock', vaultAddress: vaultAddress.trim(), amount: apyAmount.trim() },
  };
}

export function buildFlClaimUnlockRequest(
  vaultAddress: string,
  tokenId: string,
  receiver: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的循环贷金库地址' };
  const id = tokenId.trim();
  if (!/^\d+$/.test(id)) return { ok: false, error: 'UnlockReceipt tokenId 须为非负整数' };
  if (!isNonZeroEthAddress(receiver)) return { ok: false, error: '接收地址须为有效的非零以太坊地址' };
  return {
    ok: true,
    body: { action: 'ownerClaimUnlock', vaultAddress: vaultAddress.trim(), tokenId: id, receiver: receiver.trim() },
  };
}

export interface FlashLoopOwnerCalldataDraft {
  action: FlashLoopOwnerActionId;
  vaultAddress: string;
  owner: string;
  operator: string;
  newOperator: string;
  newOwner: string;
  depositUsdcAmount: string;
  allowParaswap: boolean;
  allowPendle: boolean;
  repayAssetsUsdc: string;
  repayShares: string;
  repayBy: 'assets' | 'shares';
  allowZeroRepay?: boolean;
  withdrawCollateralApy: string;
  minUsdcOut: string;
  routerMode: FlashLoopRouterMode;
  routerData: string;
  deadlineBlock: string;
  unlockApyAmount: string;
  unlockTokenId: string;
  tokenAddress: string;
  to: string;
  amountRaw: string;
  amountWei: string;
  guard: FlashLoopGuardDraft;
}

export function buildFlashLoopOwnerCalldataRequest(
  draft: FlashLoopOwnerCalldataDraft,
  context: { currentBorrowShares?: RawNumeric | null } = {},
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const action = draft.action;
  if (action === 'deploy') {
    if (!isNonZeroEthAddress(draft.owner)) {
      return { ok: false, error: '冷钱包 Owner 地址须为有效的非零以太坊地址' };
    }
    if (!isEthAddress(draft.operator)) {
      return { ok: false, error: 'Operator 地址格式无效（允许传零地址 0x000…0 暂不启用）' };
    }
    if (draft.owner.trim().toLowerCase() === draft.operator.trim().toLowerCase()) {
      return { ok: false, error: '冷热分权拦截：Owner 与 Operator 不能为同一个地址' };
    }
    const guard = validateFlashLoopGuardDraft(draft.guard);
    if (!guard.ok) return guard;
    return {
      ok: true,
      body: {
        action,
        owner: draft.owner.trim(),
        operator: draft.operator.trim(),
        guardConfig: guard.guardConfig,
      },
    };
  }

  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: '请填写有效的 ApyxFlashLoopVault 合约地址' };
  }

  switch (action) {
    case 'depositUsdc':
      return buildFlQuickDepositRequest(vaultAddress, draft.depositUsdcAmount);
    case 'setRouterEnabled':
      return buildFlRouterToggleRequest(vaultAddress, draft.allowParaswap, draft.allowPendle);
    case 'ownerDeLoop':
      return buildFlOwnerDeLoopRequest({
        vaultAddress,
        repayShares: draft.repayShares,
        withdrawCollateralApy: draft.withdrawCollateralApy,
        minUsdcOut: draft.minUsdcOut,
        routerMode: draft.routerMode,
        routerData: draft.routerData,
        deadlineBlock: draft.deadlineBlock,
        currentBorrowShares: context.currentBorrowShares,
        allowZeroRepay: draft.allowZeroRepay,
      });
    case 'ownerStartUnlock':
      return buildFlStartUnlockRequest(vaultAddress, draft.unlockApyAmount);
    case 'ownerClaimUnlock':
      return buildFlClaimUnlockRequest(vaultAddress, draft.unlockTokenId, draft.to);
    case 'ownerRepay': {
      if (draft.repayBy === 'assets') {
        const assets = parseDecimalToScaledString(draft.repayAssetsUsdc, APYX_DECIMALS.usdc, '直接还债 USDC 数量', { minRaw: 1n });
        if (!assets.ok) return assets;
        return { ok: true, body: { action, vaultAddress, assets: assets.value, shares: '0' } };
      }
      const shares = draft.repayShares.trim();
      if (!/^\d+$/.test(shares) || BigInt(shares) <= 0n) {
        return { ok: false, error: 'repayShares 须为正整数' };
      }
      return { ok: true, body: { action, vaultAddress, assets: '0', shares } };
    }
    case 'ownerWithdrawCollateral': {
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      const amt = parseDecimalToScaledString(draft.withdrawCollateralApy, APYX_DECIMALS.apyUsd, '提取抵押 apyUSD 数量', { minRaw: 1n });
      if (!amt.ok) return amt;
      return { ok: true, body: { action, vaultAddress, to: draft.to.trim(), amount: draft.withdrawCollateralApy.trim() } };
    }
    case 'setGuardConfig': {
      const guard = validateFlashLoopGuardDraft(draft.guard);
      if (!guard.ok) return guard;
      return { ok: true, body: { action, vaultAddress, guardConfig: guard.guardConfig } };
    }
    case 'setOperator': {
      if (!isEthAddress(draft.newOperator)) {
        return { ok: false, error: '新 Operator 地址格式无效（传入 0x000…0 可立即撤销服务器权限）' };
      }
      if (draft.newOperator.trim().toLowerCase() === vaultAddress.toLowerCase()) {
        return { ok: false, error: 'newOperator 不能等于金库合约地址' };
      }
      return { ok: true, body: { action, vaultAddress, newOperator: draft.newOperator.trim() } };
    }
    case 'transferOwnership': {
      if (!isNonZeroEthAddress(draft.newOwner)) {
        return { ok: false, error: '新冷钱包 Owner 地址须为有效的非零以太坊地址' };
      }
      if (draft.newOwner.trim().toLowerCase() === vaultAddress.toLowerCase()) {
        return { ok: false, error: 'newOwner 不能等于金库合约地址' };
      }
      return { ok: true, body: { action, vaultAddress, newOwner: draft.newOwner.trim() } };
    }
    case 'pause':
    case 'unpause':
    case 'acceptOwnership':
    case 'cancelOwnershipTransfer':
      return { ok: true, body: { action, vaultAddress } };
    case 'withdrawToken': {
      if (!isNonZeroEthAddress(draft.tokenAddress)) return { ok: false, error: '代币合约地址须为有效的非零以太坊地址' };
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      const raw = draft.amountRaw.trim();
      if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) {
        return { ok: false, error: 'amountRaw 须为正整数最小单位（USDC 6 位 / apyUSD 18 位）' };
      }
      return {
        ok: true,
        body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim(), amountRaw: raw },
      };
    }
    case 'rescueERC20': {
      if (!isNonZeroEthAddress(draft.tokenAddress)) return { ok: false, error: '代币合约地址须为有效的非零以太坊地址' };
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      return {
        ok: true,
        body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim() },
      };
    }
    case 'withdrawETH': {
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      const wei = draft.amountWei.trim();
      if (!/^\d+$/.test(wei) || BigInt(wei) <= 0n) {
        return { ok: false, error: 'amountWei 须为正整数 Wei' };
      }
      return { ok: true, body: { action, vaultAddress, to: draft.to.trim(), amountWei: wei } };
    }
  }
}

export function buildFlashLoopSafeTxBuilderJson(
  reply: FlashLoopOwnerCalldataReply,
  options: { createdAt?: number } = {},
): { ok: true; filename: string; json: string } | { ok: false; error: string } {
  if (!reply.to) {
    return {
      ok: false,
      error: 'Safe Transaction Builder 不支持直接导入 to = null 的部署交易，请使用「Operator 一键部署」或「浏览器钱包直接部署」',
    };
  }
  const safeSlug = reply.action.replace(/[^a-zA-Z0-9_-]/g, '-');
  const payload = {
    version: '1.0',
    chainId: '1',
    createdAt: options.createdAt ?? Date.now(),
    meta: {
      name: `ApyxFlashLoopVault · ${reply.action}`,
      description: reply.description,
      txBuilderVersion: '1.16.5',
    },
    transactions: [
      {
        to: reply.to,
        value: reply.value,
        data: reply.data,
        contractMethod: null,
        contractInputsValues: null,
      },
    ],
  };
  return {
    ok: true,
    filename: `apyx-flash-loop-${safeSlug}-safe.json`,
    json: JSON.stringify(payload, null, 2),
  };
}

export function formatFlashLoopCalldataJson(reply: FlashLoopOwnerCalldataReply): string {
  return JSON.stringify(
    {
      to: reply.to,
      value: reply.value,
      data: reply.data,
      summary: reply.description,
    },
    null,
    2,
  );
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

export function flashLoopReadyChecklist(state: FlashLoopStateView): FlashLoopReadyChecklist {
  const oc = state.wallet.onchain;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;

  const contractOk = Boolean(oc && oc.codeVerified && oc.operatorMatches && oc.ownerSeparationOk && vs && !vs.paused);
  const contractDetail = !oc || !vs
    ? (state.wallet.lastError ? `读取失败：${state.wallet.lastError}` : '正在读取循环贷金库链上状态…')
    : !oc.codeVerified
      ? (oc.codeHashMismatch ? '合约字节码与标准 ApyxFlashLoopVault 不一致' : '金库地址未检测到标准合约代码')
      : !oc.ownerSeparationOk
        ? '冷热分权异常，请核对 Owner / Operator / Vault 地址'
        : !oc.operatorMatches
          ? '链上 Operator 与本地热钱包不一致'
          : vs.paused
            ? '金库已链上锁定（paused = true），须冷钱包 Owner 调 unpause()'
            : '字节码、冷热分权与 Operator 权限均已核验';

  const needUsdcRaw = BigInt(Math.round(state.config.equityPerTradeUsdc * 1e6));
  const usdcBalRaw = ps ? rawToBigInt(ps.usdcBalance) : 0n;
  const depositOk = Boolean(ps && usdcBalRaw >= needUsdcRaw);
  const depositDetail = !ps
    ? '正在读取金库 USDC 余额…'
    : depositOk
      ? `当前可用 ${formatRawToken(rawToString(ps.usdcBalance), 6, 2)} USDC（满足单笔本金 $${state.config.equityPerTradeUsdc}）`
      : `当前余额 ${formatRawToken(rawToString(ps.usdcBalance), 6, 2)} USDC，需向金库转入至少 $${state.config.equityPerTradeUsdc} USDC`;

  const opEthWei = oc ? rawToBigInt(oc.operatorEthWei) : 0n;
  const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
  const ethOk = Boolean(oc && opEthWei >= minEthWei);
  const routeNote = vs
    ? `ParaSwap ${vs.allowParaswapRouter ? '开' : '关'} · Pendle ${vs.allowPendleRouter ? '开' : '关'}`
    : '路由读取中';
  const gasDetail = !oc
    ? '正在读取 Operator Gas 余额…'
    : ethOk
      ? `Operator 余额 ${formatRawToken(oc.operatorEthWei, 18, 4)} ETH（≥ ${state.config.minEthGas} ETH）· ${routeNote}`
      : `Operator 余额 ${formatRawToken(oc.operatorEthWei, 18, 4)} ETH 低于警戒线 ${state.config.minEthGas} ETH，请补充 Gas`;

  return {
    allDone: contractOk && depositOk && ethOk,
    steps: [
      { id: 'contract', title: '1. 循环贷金库已部署并核验', done: contractOk, detail: contractDetail },
      { id: 'deposit', title: '2. 向金库转入自有 USDC 本金', done: depositOk, detail: depositDetail },
      { id: 'gas_and_routes', title: '3. Operator Gas 与路由就绪', done: ethOk, detail: gasDetail },
    ],
  };
}

export function flashLoopLiveStartBlocker(state: FlashLoopStateView, liveError: string | null): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再启动实盘`;
  if (state.blockers.length > 0) return state.blockers[0]!;
  if (!state.wallet.configured || !state.wallet.vaultAddress) return '尚未部署或绑定 ApyxFlashLoopVault 循环贷金库';
  if (state.wallet.lastError) return state.wallet.lastError;

  const oc = state.wallet.onchain;
  if (!oc) return '尚未读到循环贷金库主网链上状态';
  if (oc.error) return `主网状态异常：${oc.error}`;
  if (!oc.codeVerified) {
    return oc.codeHashMismatch
      ? '金库合约字节码与 ApyxFlashLoopVault 标准产物不一致'
      : '未检测到有效的 ApyxFlashLoopVault 合约字节码';
  }
  if (!oc.operatorMatches) return '金库链上 Operator 与本地热钱包地址不一致';
  if (!oc.ownerSeparationOk) return '金库冷热分权核验失败（Owner / Operator / Vault 重合）';
  if (!oc.vaultState || oc.vaultState.paused) return '金库当前已链上锁定（paused = true），须冷钱包 Owner 调 unpause()';
  if (!oc.positionState || !oc.positionState.crValid) return '链上 CR 预言机校验未通过或已超合约陈旧上限';

  const needUsdcRaw = BigInt(Math.round(state.config.equityPerTradeUsdc * 1e6));
  const usdcBalRaw = rawToBigInt(oc.positionState.usdcBalance);
  if (usdcBalRaw < needUsdcRaw) {
    return `金库 USDC 余额（${formatRawToken(rawToString(oc.positionState.usdcBalance), 6, 2)}）不足单笔自有本金 $${state.config.equityPerTradeUsdc}`;
  }
  const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
  if (rawToBigInt(oc.operatorEthWei) < minEthWei) {
    return `Operator 热钱包 ETH 余额低于警戒下限 ${state.config.minEthGas} ETH`;
  }
  if (state.config.enableBinanceHedge) {
    if (!state.binance.configured) return '已开启 Binance STRCUSDT 自动对冲，但尚未配置 Binance 执行账户';
    if (state.binance.externalConflict) return state.binance.externalConflict;
  }
  if (state.morpho.availableUsdc !== null && state.morpho.availableUsdc < state.config.minMorphoAvailableUsdc) {
    return `Morpho 可用 USDC（$${Math.round(state.morpho.availableUsdc).toLocaleString()}）低于最低准入门槛 $${state.config.minMorphoAvailableUsdc.toLocaleString()}`;
  }
  if (state.morpho.borrowApy !== null && state.morpho.borrowApy * 100 > state.config.maxMorphoBorrowApyPct) {
    return `Morpho 借款年化（${(state.morpho.borrowApy * 100).toFixed(2)}%）高于策略上限 ${state.config.maxMorphoBorrowApyPct}%`;
  }
  return null;
}

export function flashLoopLiveStartConfirmText(state: FlashLoopStateView): string {
  const vs = state.wallet.onchain?.vaultState;
  const ltvCapText = state.anchor.realAnchorLtvCapBps !== null
    ? `${(state.anchor.realAnchorLtvCapBps / 100).toFixed(2)}%`
    : `${state.config.targetSafeLtvPct.toFixed(2)}%`;
  return [
    '确认启动以太坊主网 apyUSD 单块原子循环贷实盘模式？',
    `循环贷金库：${state.wallet.vaultAddress ?? '未配置'}`,
    `冷钱包 Owner：${vs?.owner ?? state.wallet.expectedOwner ?? '未知'}`,
    `代理 Operator：${state.wallet.operatorAddress ?? '未配置'}（节点：${state.wallet.rpcHost}）`,
    `策略参数：折价 ≥ ${state.config.minDiscountPct}% 开仓 · 单笔自有本金 $${state.config.equityPerTradeUsdc} · 退出比率 ${state.config.targetExitCrRatioPct}%`,
    `安全杠杆：目标 LTV ${state.config.targetSafeLtvPct}%（防周末陈旧 CR 钳制后上限 ${ltvCapText}）· 紧急减仓 ${state.config.emergencyDeLoopLtvPct}% · 总债上限 $${state.config.maxTotalDebtUsdc}`,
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
    state.mode === 'live' ? '将执行实时三路比价 + eth_call 模拟验真 + 多 Builder 私有打包上链（确认后按策略对冲 STRCUSDT）。' : '观察模式下仅模拟演练，绝不发送主网交易。',
  ].join('\n');
}

export function hasFlashLoopLiveToClose(state: FlashLoopStateView): boolean {
  return state.activePositions.some(p => p.mode === 'live' && p.status !== 'closed')
    || Boolean(state.wallet.configured && rawToBigInt(state.wallet.onchain?.positionState?.collateralApy) > 0n);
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
    '确认立即发送以太坊主网交易调用 ApyxFlashLoopVault.emergencyPause() 链上锁死金库？',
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

// ---- UnlockReceipt 3–20 天费率计算与 Builder 回执摘要 ----

export interface UnlockFeeInfo {
  phase: 'locked' | 'early_window' | 'matured';
  daysElapsed: number;
  feePct: number;
  label: string;
}

/**
 * Apyx UnlockReceipt 赎回费率模型（主网实证）：
 * - 发起时扣除 0.10% 不可退预付费，无 cancel()；
 * - [0, 3 天)：硬锁不可领取；
 * - [3 天, 20 天)：动态提前赎回费率由 Day 3 的 2.60% 线性递减至 Day 20 的 0.10%；
 * - >= 20 天：费率触底 0.10%。
 */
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
    label: `已满 20 天（最低费率 0.10%，可立即领取）`,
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

/** 计算持仓残余未平 Binance STRCUSDT 净空单数量（精确到小数点后 6 位，绝不返回负数）。 */
export function computeRemainingShortQty(hedgeQty: string | null | undefined, unwoundHedgeQty: string | null | undefined): number {
  const total = Number(hedgeQty ?? 0);
  const unwound = Number(unwoundHedgeQty ?? 0);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const safeUnwound = Number.isFinite(unwound) && unwound > 0 ? unwound : 0;
  const diff = Math.round((total - safeUnwound) * 1_000_000) / 1_000_000;
  return diff > 0 ? diff : 0;
}

/** 解析可选数值输入框：合法的 0 必须原样保留，仅空串或非法 NaN 回退至 fallback。 */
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
