// Apyx CoW Swap 执行与对冲前端无 DOM 表单校验、确认文案、Vault Calldata 校验与格式化（供页面与单元测试共用）。
import type { ApyxExecStateView, ApyxVaultSetupView } from '../../src/apyx/exec-engine.ts';
import type { ApyxOnchainVaultState, SerializedVaultGuardConfig, VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { normalizedApyxAddress } from './apyx-address.ts';
import type { ApyxCowOrderRecord, ApyxExecConfig, ApyxExecMode, ApyxExecStatus, ApyxPositionStatus, ApyxVaultTxKind, ApproveTxStatus } from '../../src/apyx/exec-types.ts';
import {
  APYX_MAX_DISCOUNT_PCT,
  APYX_MAX_TIERS,
  APYX_MIN_DISCOUNT_PCT,
} from '../../src/apyx/exec-types.ts';
export { insecurePage } from './page-transport.ts';

export type ApyxTab = 'monitor' | 'trade' | 'wallet' | 'history' | 'flash-loop';

export const APYX_TABS: readonly { id: ApyxTab; label: string }[] = [
  { id: 'monitor', label: '行情监控' },
  { id: 'trade', label: 'CoW 执行与对冲' },
  { id: 'wallet', label: '热钱包与授权' },
  { id: 'history', label: '成交记录' },
  { id: 'flash-loop', label: 'apyUSD 循环贷' },
];

export const APYX_EXEC_BASE = '/api/apyx/exec';
export const ZERO_ETH_ADDRESS = '0x0000000000000000000000000000000000000000';
export const VAULT_MAX_INVALIDATE_BATCH = 50;
export const VAULT_DEPLOY_REDEPLOY_AFTER_MS = 5 * 60_000;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// 与 src/apyx/vault-deploy.ts 护栏硬边界保持一致（纯常数，避免浏览器包引入部署字节码）
export const VAULT_BOUNDS = {
  minOracleCr: 0.1,
  maxOracleCr: 1.05,
  maxSellPrice: 1.2,
  minStaleSec: 3_600,
  maxStaleSec: 14 * 86_400,
  maxBuyDiscountBps: 9_500,
  minOrderDurationSec: 60,
  maxOrderDurationSec: 600,
  maxSellCrRatioBps: 10_500,
  maxRelayerApproveTokens: 10_000_000,
} as const;

export function apyxHref(tab: ApyxTab): string {
  return tab === 'monitor' ? '#/apyx' : `#/apyx/${tab}`;
}

export const EXEC_STATUS_LABELS: Record<ApyxExecStatus, string> = {
  stopped: '已停止',
  running: '运行中',
  paused: '已暂停',
  halted: '熔断停机',
};

export const EXEC_STATUS_TONES: Record<ApyxExecStatus, 'muted' | 'ok' | 'warn' | 'err'> = {
  stopped: 'muted',
  running: 'ok',
  paused: 'warn',
  halted: 'err',
};

export const POS_STATUS_LABELS: Record<ApyxPositionStatus, string> = {
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '回归退出中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const POS_STATUS_TONES: Record<ApyxPositionStatus, 'info' | 'ok' | 'warn' | 'muted' | 'err'> = {
  hedging: 'info',
  hedged: 'ok',
  unwinding: 'warn',
  closed: 'muted',
  attention: 'err',
};

export const COW_STATUS_LABELS: Record<string, string> = {
  prepared: '已入库待发',
  open: '挂单中',
  canceling: '撤单保护窗',
  filled: '已成交',
  canceled: '已撤单',
  expired: '已过期',
  rejected: '被拒收',
  unknown: '待核对',
  attention: '待人工核对',
};

export const TX_STATUS_LABELS: Record<ApproveTxStatus, string> = {
  prepared: '已签待发',
  unverified: '历史结果待核实',
  sent: '广播待核实',
  confirmed: '已上链确认',
  reverted: '链上回滚',
  replaced: '已被替换',
  rejected: '节点拒收',
};

export const TX_STATUS_TONES: Record<ApproveTxStatus, 'muted' | 'warn' | 'ok' | 'err'> = {
  prepared: 'warn',
  unverified: 'warn',
  sent: 'warn',
  confirmed: 'ok',
  reverted: 'err',
  replaced: 'muted',
  rejected: 'err',
};

export const VAULT_TX_KIND_LABELS: Record<ApyxVaultTxKind, string> = {
  invalidate_orders: '作废 CoW 挂单',
  bump_epoch: '递增 orderEpoch',
  emergency_pause: '链上锁定金库',
};

export interface ApyxTierDraft {
  discountPct: string;
  amountUsdc: string;
  enabled: boolean;
}

export interface ApyxExecConfigDraft {
  tiers: ApyxTierDraft[];
  maxTotalUsdc: string;
  orderTtlSec: string;
  refreshLeadSec: string;
  repriceThresholdBps: string;
  hedgeRatio: string;
  hedgeSlip1Bps: string;
  hedgeSlip2Bps: string;
  hedgeMarketFallback: boolean;
  hedgeMaxSpreadBps: string;
  exitTargetRatio: string;
  exitDiscountBps: string;
  maxHoldHours: string;
  strcDrop1mPct: string;
  strcDrop5mPct: string;
  strcCooldownSec: string;
  crDropStepPct: string;
  minCappedCr: string;
  maxRpcStaleSec: string;
  maxStrcStaleSec: string;
  maxDailyLossUsd: string;
  minEthGas: string;
}

export function configToDraft(cfg: ApyxExecConfig): ApyxExecConfigDraft {
  return {
    tiers: cfg.tiers.map(t => ({
      discountPct: String(t.discountPct),
      amountUsdc: String(t.amountUsdc),
      enabled: t.enabled,
    })),
    maxTotalUsdc: String(cfg.maxTotalUsdc),
    orderTtlSec: String(cfg.orderTtlSec),
    refreshLeadSec: String(cfg.refreshLeadSec),
    repriceThresholdBps: String(cfg.repriceThresholdBps),
    hedgeRatio: String(cfg.hedgeRatio),
    hedgeSlip1Bps: String(cfg.hedgeSlip1Bps),
    hedgeSlip2Bps: String(cfg.hedgeSlip2Bps),
    hedgeMarketFallback: cfg.hedgeMarketFallback,
    hedgeMaxSpreadBps: String(cfg.hedgeMaxSpreadBps),
    exitTargetRatio: String(cfg.exitTargetRatio),
    exitDiscountBps: String(cfg.exitDiscountBps),
    maxHoldHours: String(cfg.maxHoldHours),
    strcDrop1mPct: String(cfg.strcDrop1mPct),
    strcDrop5mPct: String(cfg.strcDrop5mPct),
    strcCooldownSec: String(cfg.strcCooldownSec),
    crDropStepPct: String(cfg.crDropStepPct),
    minCappedCr: String(cfg.minCappedCr),
    maxRpcStaleSec: String(cfg.maxRpcStaleSec),
    maxStrcStaleSec: String(cfg.maxStrcStaleSec),
    maxDailyLossUsd: String(cfg.maxDailyLossUsd),
    minEthGas: String(cfg.minEthGas),
  };
}

function parseFinite(raw: string, min: number, max: number, label: string, integer = false): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} 不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || (integer && !Number.isSafeInteger(n)) || n < min || n > max) {
    return { ok: false, error: `${label} 须为介于 ${min} 与 ${max} 之间的${integer ? '整数' : '数字'}` };
  }
  return { ok: true, value: n };
}

export function validateConfigDraft(draft: ApyxExecConfigDraft): { ok: true; config: ApyxExecConfig } | { ok: false; error: string } {
  if (!Array.isArray(draft.tiers) || draft.tiers.length < 1 || draft.tiers.length > APYX_MAX_TIERS) {
    return { ok: false, error: `挂单档位须为 1–${APYX_MAX_TIERS} 档` };
  }
  const tiers: ApyxExecConfig['tiers'] = [];
  const seen = new Set<string>();
  let enabledCount = 0;
  let minEnabledDiscount = Infinity;
  for (let i = 0; i < draft.tiers.length; i++) {
    const row = draft.tiers[i]!;
    const d = parseFinite(row.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `第 ${i + 1} 档脱锚折价(%)`);
    if (!d.ok) return d;
    const a = parseFinite(row.amountUsdc, 50, 500_000, `第 ${i + 1} 档金额(USDC)`);
    if (!a.ok) return a;
    const discountPct = Math.round(d.value * 100) / 100;
    const amountUsdc = Math.round(a.value * 100) / 100;
    const key = discountPct.toFixed(2);
    if (seen.has(key)) return { ok: false, error: `档位折价 ${discountPct}% 重复` };
    seen.add(key);
    if (row.enabled) {
      enabledCount++;
      if (discountPct < minEnabledDiscount) minEnabledDiscount = discountPct;
    }
    tiers.push({ discountPct, amountUsdc, enabled: row.enabled });
  }
  if (enabledCount === 0) return { ok: false, error: '至少须启用一个挂单档位' };
  tiers.sort((a, b) => a.discountPct - b.discountPct);

  const maxTotalUsdc = parseFinite(draft.maxTotalUsdc, 100, 1_000_000, '总仓位上限(USDC)');
  if (!maxTotalUsdc.ok) return maxTotalUsdc;
  const maxTotalRounded = Math.round(maxTotalUsdc.value * 100) / 100;
  for (const tier of tiers) {
    if (tier.enabled && tier.amountUsdc > maxTotalRounded) {
      return { ok: false, error: `启用档位（-${tier.discountPct}%）金额 ${tier.amountUsdc} 不能超过总上限 ${maxTotalRounded}` };
    }
  }
  const orderTtlSec = parseFinite(draft.orderTtlSec, 120, 300, '挂单有效期(秒)', true);
  if (!orderTtlSec.ok) return orderTtlSec;
  const refreshLeadSec = parseFinite(draft.refreshLeadSec, 10, 120, '提前接力重挂秒数', true);
  if (!refreshLeadSec.ok) return refreshLeadSec;
  if (refreshLeadSec.value >= orderTtlSec.value - 30) {
    return { ok: false, error: '提前接力重挂秒数须至少比挂单有效期小 30 秒' };
  }
  const repriceThresholdBps = parseFinite(draft.repriceThresholdBps, 10, 500, '改价重挂阈值(bps)', true);
  if (!repriceThresholdBps.ok) return repriceThresholdBps;
  const hedgeRatio = parseFinite(draft.hedgeRatio, 0.5, 1.0, 'STRC 对冲比率');
  if (!hedgeRatio.ok) return hedgeRatio;
  const hedgeSlip1Bps = parseFinite(draft.hedgeSlip1Bps, 5, 300, '首轮对冲滑点(bps)', true);
  if (!hedgeSlip1Bps.ok) return hedgeSlip1Bps;
  const hedgeSlip2Bps = parseFinite(draft.hedgeSlip2Bps, 10, 500, '二轮对冲滑点(bps)', true);
  if (!hedgeSlip2Bps.ok) return hedgeSlip2Bps;
  if (hedgeSlip2Bps.value < hedgeSlip1Bps.value) return { ok: false, error: '二轮对冲滑点不能小于首轮滑点' };
  const hedgeMaxSpreadBps = parseFinite(draft.hedgeMaxSpreadBps, 10, 500, '市价兜底点差上限(bps)', true);
  if (!hedgeMaxSpreadBps.ok) return hedgeMaxSpreadBps;
  const exitTargetRatio = parseFinite(draft.exitTargetRatio, 0.85, 1.01, '回归退出目标比率');
  if (!exitTargetRatio.ok) return exitTargetRatio;
  const exitTargetRounded = Math.round(exitTargetRatio.value * 10000) / 10000;
  const shallowest = 1 - minEnabledDiscount / 100;
  if (exitTargetRounded <= shallowest + 0.01) {
    return { ok: false, error: `回归退出目标比率须高于最浅买单比率（${shallowest.toFixed(4)}）至少 0.01` };
  }
  const exitDiscountBps = parseFinite(draft.exitDiscountBps, 0, 200, '退出卖单让利(bps)', true);
  if (!exitDiscountBps.ok) return exitDiscountBps;
  const maxHoldHours = parseFinite(draft.maxHoldHours, 1, 720, '最长持仓小时数', true);
  if (!maxHoldHours.ok) return maxHoldHours;
  const strcDrop1mPct = parseFinite(draft.strcDrop1mPct, 0.5, 20, 'STRC 1分钟急跌熔断(%)');
  if (!strcDrop1mPct.ok) return strcDrop1mPct;
  const strcDrop5mPct = parseFinite(draft.strcDrop5mPct, 1.0, 30, 'STRC 5分钟急跌熔断(%)');
  if (!strcDrop5mPct.ok) return strcDrop5mPct;
  if (strcDrop5mPct.value < strcDrop1mPct.value) return { ok: false, error: 'STRC 5分钟急跌阈值不能小于 1分钟阈值' };
  const strcCooldownSec = parseFinite(draft.strcCooldownSec, 30, 3600, '急跌熔断冷却(秒)', true);
  if (!strcCooldownSec.ok) return strcCooldownSec;
  const crDropStepPct = parseFinite(draft.crDropStepPct, 0.2, 20, 'CR 单轮下移熔断(%)');
  if (!crDropStepPct.ok) return crDropStepPct;
  const minCappedCr = parseFinite(draft.minCappedCr, 0.5, 0.99, 'CR 绝对下限');
  if (!minCappedCr.ok) return minCappedCr;
  const maxRpcStaleSec = parseFinite(draft.maxRpcStaleSec, 15, 180, '主网 RPC 陈旧上限(秒)', true);
  if (!maxRpcStaleSec.ok) return maxRpcStaleSec;
  const maxStrcStaleSec = parseFinite(draft.maxStrcStaleSec, 5, 120, 'STRC 报价陈旧上限(秒)', true);
  if (!maxStrcStaleSec.ok) return maxStrcStaleSec;
  const maxDailyLossUsd = parseFinite(draft.maxDailyLossUsd, 20, 100_000, '单日亏损硬熔断(USD)');
  if (!maxDailyLossUsd.ok) return maxDailyLossUsd;
  // 允许配置 0（Vault 零 Gas 纯短有效期模式），对齐后端 validateApyxExecConfig
  const minEthGas = parseFinite(draft.minEthGas, 0, 1.0, 'ETH Gas 警戒下限');
  if (!minEthGas.ok) return minEthGas;

  return {
    ok: true,
    config: {
      tiers,
      maxTotalUsdc: maxTotalRounded,
      orderTtlSec: orderTtlSec.value,
      refreshLeadSec: refreshLeadSec.value,
      repriceThresholdBps: repriceThresholdBps.value,
      hedgeRatio: Math.round(hedgeRatio.value * 1000) / 1000,
      hedgeSlip1Bps: hedgeSlip1Bps.value,
      hedgeSlip2Bps: hedgeSlip2Bps.value,
      hedgeMarketFallback: draft.hedgeMarketFallback,
      hedgeMaxSpreadBps: hedgeMaxSpreadBps.value,
      exitTargetRatio: exitTargetRounded,
      exitDiscountBps: exitDiscountBps.value,
      maxHoldHours: maxHoldHours.value,
      strcDrop1mPct: Math.round(strcDrop1mPct.value * 100) / 100,
      strcDrop5mPct: Math.round(strcDrop5mPct.value * 100) / 100,
      strcCooldownSec: strcCooldownSec.value,
      crDropStepPct: Math.round(crDropStepPct.value * 100) / 100,
      minCappedCr: Math.round(minCappedCr.value * 10000) / 10000,
      maxRpcStaleSec: maxRpcStaleSec.value,
      maxStrcStaleSec: maxStrcStaleSec.value,
      maxDailyLossUsd: Math.round(maxDailyLossUsd.value * 100) / 100,
      minEthGas: Math.round(minEthGas.value * 10000) / 10000,
    },
  };
}

export function isEthAddress(raw: string): boolean {
  return normalizedApyxAddress(raw) !== null;
}

export function isZeroEthAddress(addr: string | null | undefined): boolean {
  return typeof addr === 'string' && addr.trim().toLowerCase() === ZERO_ETH_ADDRESS;
}

export function isNonZeroEthAddress(raw: string): boolean {
  return isEthAddress(raw) && !isZeroEthAddress(raw);
}

/** 精确十进制转 BigInt 定点字符串（避免浮点精度误差）。 */
export function parseDecimalToScaledString(
  raw: string,
  decimals: number,
  label: string,
  bounds?: { minRaw?: bigint; maxRaw?: bigint },
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} 不能为空` };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: `${label} 须为非负十进制数字` };
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > decimals) {
    return { ok: false, error: `${label} 小数位不能超过 ${decimals} 位` };
  }
  const scaled = BigInt(wholePart!) * (10n ** BigInt(decimals)) + BigInt(fracPart.padEnd(decimals, '0') || '0');
  if (bounds?.minRaw !== undefined && scaled < bounds.minRaw) {
    return { ok: false, error: `${label} 低于允许下限` };
  }
  if (bounds?.maxRaw !== undefined && scaled > bounds.maxRaw) {
    return { ok: false, error: `${label} 超过允许上限` };
  }
  return { ok: true, value: scaled.toString() };
}

export function format1e8(raw: string | null | undefined, digits = 4): string {
  return formatRawToken(raw, 8, digits);
}

export type WalletSetupMode = 'vault' | 'eoa';

export interface WalletSetupDraft {
  mode: WalletSetupMode;
  vaultAddress: string;
  operatorPrivateKey: string;
  expectedOwner: string;
  creationTxHash?: string;
  legacyRecovery?: boolean;
  privateKey: string;
  rpcUrl: string;
}

export type WalletSetupPayload =
  | { mode: 'vault'; vaultAddress: string; operatorPrivateKey: string; expectedOwner: string; creationTxHash?: string; rpcUrl?: string }
  | { mode: 'eoa'; privateKey: string; rpcUrl?: string };

export function validateWalletSetupDraft(
  draft: WalletSetupDraft,
): { ok: true; payload: WalletSetupPayload } | { ok: false; error: string } {
  const rpc = draft.rpcUrl.trim();
  if (rpc) {
    if (!/^https?:\/\/[^\s@]+$/i.test(rpc)) {
      return { ok: false, error: '以太坊主网 RPC 须为 http(s):// 地址，且不能含内联账号密码' };
    }
  }
  if (draft.mode === 'eoa') {
    const pk = draft.privateKey.trim();
    if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(pk)) {
      return { ok: false, error: '请输入有效的 64 位十六进制以太坊热钱包私钥（可带 0x）' };
    }
    return {
      ok: true,
      payload: {
        mode: 'eoa',
        privateKey: pk.startsWith('0x') || pk.startsWith('0X') ? `0x${pk.slice(2)}` : `0x${pk}`,
        ...(rpc ? { rpcUrl: rpc } : {}),
      },
    };
  }

  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: 'Vault 合约地址须为有效的非零以太坊地址' };
  }
  const opPk = draft.operatorPrivateKey.trim();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(opPk)) {
    return { ok: false, error: 'Operator 代理热私钥须为 64 位十六进制字符串（可带 0x）' };
  }
  const expectedOwner = draft.expectedOwner.trim();
  if (!isNonZeroEthAddress(expectedOwner)) {
    return { ok: false, error: '请填写有效的预期冷钱包 Owner 地址' };
  }
  if (expectedOwner.toLowerCase() === vaultAddress.toLowerCase()) {
    return { ok: false, error: '冷钱包 Owner 地址不能与 Vault 合约地址相同' };
  }
  const creationTxHash = draft.creationTxHash?.trim() ?? '';
  if ((!creationTxHash && !draft.legacyRecovery) || (creationTxHash && !/^0x[0-9a-f]{64}$/i.test(creationTxHash))) {
    return { ok: false, error: '请填写主网上创建该金库的交易哈希（0x 加 64 位十六进制）' };
  }
  return {
    ok: true,
    payload: {
      mode: 'vault',
      vaultAddress,
      operatorPrivateKey: opPk.startsWith('0x') || opPk.startsWith('0X') ? `0x${opPk.slice(2)}` : `0x${opPk}`,
      expectedOwner,
      ...(creationTxHash ? { creationTxHash } : {}),
      ...(rpc ? { rpcUrl: rpc } : {}),
    },
  };
}

export interface VaultGuardDraft {
  minOracleCr: string;
  maxOracleCr: string;
  maxOracleStaleSec: string;
  ownerMaxBuyPrice: string;
  minBuyDiscountBps: string;
  maxOrderDuration: string;
  allowSellOrders: boolean;
  ownerMinSellPrice: string;
  minSellCrRatioBps: string;
}

export const DEFAULT_VAULT_GUARD_DRAFT: VaultGuardDraft = {
  minOracleCr: '0.80',
  maxOracleCr: '1.00',
  maxOracleStaleSec: '604800',
  ownerMaxBuyPrice: '0.92',
  minBuyDiscountBps: '800',
  maxOrderDuration: '600',
  allowSellOrders: false,
  ownerMinSellPrice: '0.94',
  minSellCrRatioBps: '9500',
};

export function guardDraftFromVaultState(vault: ApyxOnchainVaultState | null | undefined): VaultGuardDraft {
  if (!vault) return { ...DEFAULT_VAULT_GUARD_DRAFT };
  return {
    minOracleCr: vault.minOracleCrRaw ? format1e8(vault.minOracleCrRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.minOracleCr,
    maxOracleCr: vault.maxOracleCrRaw ? format1e8(vault.maxOracleCrRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.maxOracleCr,
    maxOracleStaleSec: vault.maxOracleStaleSec !== null ? String(vault.maxOracleStaleSec) : DEFAULT_VAULT_GUARD_DRAFT.maxOracleStaleSec,
    ownerMaxBuyPrice: vault.ownerMaxBuyPriceRaw ? format1e8(vault.ownerMaxBuyPriceRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.ownerMaxBuyPrice,
    minBuyDiscountBps: vault.minBuyDiscountBps !== null ? String(vault.minBuyDiscountBps) : DEFAULT_VAULT_GUARD_DRAFT.minBuyDiscountBps,
    maxOrderDuration: vault.maxOrderDuration !== null ? String(vault.maxOrderDuration) : DEFAULT_VAULT_GUARD_DRAFT.maxOrderDuration,
    allowSellOrders: vault.allowSellOrders ?? DEFAULT_VAULT_GUARD_DRAFT.allowSellOrders,
    ownerMinSellPrice: vault.ownerMinSellPriceRaw ? format1e8(vault.ownerMinSellPriceRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.ownerMinSellPrice,
    minSellCrRatioBps: vault.minSellCrRatioBps !== null ? String(vault.minSellCrRatioBps) : DEFAULT_VAULT_GUARD_DRAFT.minSellCrRatioBps,
  };
}

export function validateVaultGuardDraft(draft: VaultGuardDraft): { ok: true; guardConfig: SerializedVaultGuardConfig } | { ok: false; error: string } {
  const minOracleCr = parseDecimalToScaledString(draft.minOracleCr, 8, 'CR 预言机下限', {
    minRaw: 10_000_000n,
    maxRaw: 105_000_000n,
  });
  if (!minOracleCr.ok) return minOracleCr;
  const maxOracleCr = parseDecimalToScaledString(draft.maxOracleCr, 8, 'CR 预言机上限', {
    minRaw: 10_000_000n,
    maxRaw: 105_000_000n,
  });
  if (!maxOracleCr.ok) return maxOracleCr;
  if (BigInt(minOracleCr.value) > BigInt(maxOracleCr.value)) {
    return { ok: false, error: 'CR 预言机下限不能高于 CR 预言机上限' };
  }
  const maxOracleStaleSec = parseFinite(draft.maxOracleStaleSec, VAULT_BOUNDS.minStaleSec, VAULT_BOUNDS.maxStaleSec, '预言机陈旧上限(秒)', true);
  if (!maxOracleStaleSec.ok) return maxOracleStaleSec;
  const ownerMaxBuyPrice = parseDecimalToScaledString(draft.ownerMaxBuyPrice, 8, 'Owner 最高买价', {
    minRaw: 10_000_000n,
    maxRaw: 105_000_000n,
  });
  if (!ownerMaxBuyPrice.ok) return ownerMaxBuyPrice;
  const minBuyDiscountBps = parseFinite(draft.minBuyDiscountBps, 0, VAULT_BOUNDS.maxBuyDiscountBps, '最小买单折价(bps)', true);
  if (!minBuyDiscountBps.ok) return minBuyDiscountBps;
  const maxOrderDuration = parseFinite(draft.maxOrderDuration, VAULT_BOUNDS.minOrderDurationSec, VAULT_BOUNDS.maxOrderDurationSec, '订单最长有效期(秒)', true);
  if (!maxOrderDuration.ok) return maxOrderDuration;
  const ownerMinSellPrice = parseDecimalToScaledString(draft.ownerMinSellPrice, 8, 'Owner 最低卖价', {
    minRaw: 10_000_000n,
    maxRaw: 120_000_000n,
  });
  if (!ownerMinSellPrice.ok) return ownerMinSellPrice;
  const minSellCrRatioBps = parseFinite(draft.minSellCrRatioBps, 0, VAULT_BOUNDS.maxSellCrRatioBps, '卖单相对 CR 最低比例(bps)', true);
  if (!minSellCrRatioBps.ok) return minSellCrRatioBps;

  if (draft.allowSellOrders) {
    if (BigInt(ownerMinSellPrice.value) <= BigInt(ownerMaxBuyPrice.value)) {
      return { ok: false, error: '开启卖单时 Owner 最低卖价须严格高于 Owner 最高买价（防高买低卖对敲洗空）' };
    }
    if (minSellCrRatioBps.value > 0 && minSellCrRatioBps.value <= 10_000 - minBuyDiscountBps.value) {
      return { ok: false, error: '开启卖单且启用相对 CR 比例时，minSellCrRatioBps 须严格大于 10000 - minBuyDiscountBps' };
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
      maxOrderDuration: maxOrderDuration.value,
      allowSellOrders: draft.allowSellOrders,
      ownerMinSellPrice: ownerMinSellPrice.value,
      minSellCrRatioBps: minSellCrRatioBps.value,
    },
  };
}

export type VaultOwnerActionId =
  | 'deploy'
  | 'approveRelayer'
  | 'revokeRelayerApprovals'
  | 'setGuardConfig'
  | 'setOperator'
  | 'pause'
  | 'unpause'
  | 'bumpOrderEpoch'
  | 'withdrawToken'
  | 'rescueERC20'
  | 'transferOwnership'
  | 'acceptOwnership'
  | 'cancelOwnershipTransfer'
  | 'withdrawETH';

export const VAULT_OWNER_ACTIONS: readonly { id: VaultOwnerActionId; label: string; hint: string }[] = [
  { id: 'deploy', label: 'deploy · 部署新 ApyxCowVault 合约', hint: '冷钱包/Safe 发送部署交易（to = null）' },
  { id: 'approveRelayer', label: 'approveRelayer · 有界授权 GPv2VaultRelayer', hint: '授权 USDC 或 apxUSD 给官方 Relayer（0 = 撤销）' },
  { id: 'revokeRelayerApprovals', label: 'revokeRelayerApprovals · 一键撤销全部 Relayer 授权', hint: '同时归零 USDC 与 apxUSD 授权' },
  { id: 'setGuardConfig', label: 'setGuardConfig · 修改链上风控护栏参数', hint: '设置最高买价、最小折价、预言机区间与卖单开关' },
  { id: 'setOperator', label: 'setOperator · 更换或吊销 Operator 热钱包', hint: '传入零地址可立即吊销服务器代理签单权' },
  { id: 'pause', label: 'pause · 暂停金库全部 CoW 签单', hint: '链上暂停 ERC-1271 签名，需 unpause 恢复' },
  { id: 'unpause', label: 'unpause · 解除金库链上锁定', hint: '仅 Owner 可解除 emergencyPause 或 pause' },
  { id: 'bumpOrderEpoch', label: 'bumpOrderEpoch · 递增 orderEpoch 全撤', hint: 'O(1) 立即作废当前代次所有 CoW 挂单' },
  { id: 'withdrawToken', label: 'withdrawToken · 提取指定数额代币', hint: '按最小单位从金库转出 USDC/apxUSD 或任意代币' },
  { id: 'rescueERC20', label: 'rescueERC20 · 提取代币全部余额', hint: '将金库内该 ERC-20 全部余额转至接收地址' },
  { id: 'transferOwnership', label: 'transferOwnership · 两步移交 Owner', hint: '发起所有权转移（需新 Owner 调 acceptOwnership）' },
  { id: 'acceptOwnership', label: 'acceptOwnership · 新 Owner 接受所有权', hint: '由待接收的新冷钱包 Owner 地址签名执行' },
  { id: 'cancelOwnershipTransfer', label: 'cancelOwnershipTransfer · 取消移交 Owner', hint: '取消尚未接受的所有权转移' },
  { id: 'withdrawETH', label: 'withdrawETH · 提取误转入金库的 ETH', hint: '从金库合约提取意外滞留的原生 ETH（wei）' },
];

export interface VaultOwnerCalldataDraft {
  action: VaultOwnerActionId;
  vaultAddress: string;
  owner: string;
  operator: string;
  newOperator: string;
  newOwner: string;
  token: 'USDC' | 'apxUSD';
  approveAmount: string;
  tokenAddress: string;
  to: string;
  amountRaw: string;
  amountWei: string;
  guard: VaultGuardDraft;
}

export type VaultIntent =
  | { action: 'deploy'; owner: string; operator: string; guardConfig: SerializedVaultGuardConfig }
  | { action: 'setGuardConfig'; vaultAddress: string; guardConfig: SerializedVaultGuardConfig }
  | { action: 'approveRelayer'; vaultAddress: string; token: 'USDC' | 'apxUSD'; amount: string; expectedAllowanceRaw: string }
  | { action: 'depositUsdc'; vaultAddress: string; amount: string }
  | { action: 'setOperator'; vaultAddress: string; newOperator: string }
  | { action: 'transferOwnership'; vaultAddress: string; newOwner: string }
  | { action: 'withdrawToken'; vaultAddress: string; tokenAddress: string; to: string; amountRaw: string }
  | { action: 'withdrawETH'; vaultAddress: string; to: string; amountWei: string }
  | { action: 'rescueERC20'; vaultAddress: string; tokenAddress: string; to: string }
  | { action: 'revokeRelayerApprovals' | 'pause' | 'unpause' | 'bumpOrderEpoch' | 'acceptOwnership' | 'cancelOwnershipTransfer'; vaultAddress: string };

type VaultRequestResult = { ok: true; body: VaultIntent } | { ok: false; error: string };

export function buildOwnerCalldataRequest(
  draft: VaultOwnerCalldataDraft,
  expectedAllowanceRaw: string | null = null,
): VaultRequestResult {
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
    const guard = validateVaultGuardDraft(draft.guard);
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
    return { ok: false, error: '请填写有效的 Vault 金库合约地址' };
  }

  switch (action) {
    case 'approveRelayer':
      return buildQuickApproveRequest(vaultAddress, draft.token, draft.approveAmount, expectedAllowanceRaw);
    case 'revokeRelayerApprovals':
    case 'pause':
    case 'unpause':
    case 'bumpOrderEpoch':
    case 'acceptOwnership':
    case 'cancelOwnershipTransfer':
      return { ok: true, body: { action, vaultAddress } };
    case 'setGuardConfig': {
      const guard = validateVaultGuardDraft(draft.guard);
      if (!guard.ok) return guard;
      return { ok: true, body: { action, vaultAddress, guardConfig: guard.guardConfig } };
    }
    case 'setOperator': {
      if (!isEthAddress(draft.newOperator)) {
        return { ok: false, error: '新 Operator 地址格式无效（传入 0x000…0 可吊销热钱包权限）' };
      }
      if (draft.newOperator.trim().toLowerCase() === vaultAddress.toLowerCase()) {
        return { ok: false, error: 'newOperator 不能等于 Vault 金库合约地址' };
      }
      return { ok: true, body: { action, vaultAddress, newOperator: draft.newOperator.trim() } };
    }
    case 'transferOwnership': {
      if (!isNonZeroEthAddress(draft.newOwner)) {
        return { ok: false, error: '新冷钱包 Owner 地址须为有效的非零以太坊地址' };
      }
      if (draft.newOwner.trim().toLowerCase() === vaultAddress.toLowerCase()) {
        return { ok: false, error: 'newOwner 不能等于 Vault 金库合约地址' };
      }
      return { ok: true, body: { action, vaultAddress, newOwner: draft.newOwner.trim() } };
    }
    case 'withdrawToken': {
      if (!isNonZeroEthAddress(draft.tokenAddress)) {
        return { ok: false, error: '代币合约地址须为有效的非零以太坊地址' };
      }
      if (!isNonZeroEthAddress(draft.to)) {
        return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      }
      const raw = draft.amountRaw.trim();
      if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) {
        return { ok: false, error: 'amountRaw 须为正整数最小单位（如 USDC 为 6 位、apxUSD 为 18 位）' };
      }
      return {
        ok: true,
        body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim(), amountRaw: raw },
      };
    }
    case 'rescueERC20': {
      if (!isNonZeroEthAddress(draft.tokenAddress)) {
        return { ok: false, error: '代币合约地址须为有效的非零以太坊地址' };
      }
      if (!isNonZeroEthAddress(draft.to)) {
        return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      }
      return {
        ok: true,
        body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim() },
      };
    }
    case 'withdrawETH': {
      if (!isNonZeroEthAddress(draft.to)) {
        return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      }
      const wei = draft.amountWei.trim();
      if (!/^\d+$/.test(wei) || BigInt(wei) <= 0n) {
        return { ok: false, error: 'amountWei 须为正整数 Wei' };
      }
      return {
        ok: true,
        body: { action, vaultAddress, to: draft.to.trim(), amountWei: wei },
      };
    }
  }
}

export function formatOwnerCalldataPayloadJson(reply: VaultOwnerCalldataReply): string {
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

export function vaultGuardSummaryText(vault: ApyxOnchainVaultState | null | undefined): string {
  if (!vault) return '尚未读取链上护栏参数';
  const buyCap = vault.ownerMaxBuyPriceRaw ? `$${format1e8(vault.ownerMaxBuyPriceRaw, 8)}` : '—';
  const minDisc = vault.minBuyDiscountBps !== null ? `${(vault.minBuyDiscountBps / 100).toFixed(2)}%` : '—';
  const crRange = vault.minOracleCrRaw && vault.maxOracleCrRaw
    ? `${format1e8(vault.minOracleCrRaw, 8)}–${format1e8(vault.maxOracleCrRaw, 8)}`
    : '—';
  const ttlCap = vault.maxOrderDuration !== null ? `${vault.maxOrderDuration}s` : '—';
  const sellInfo = vault.allowSellOrders
    ? `允许卖单(底价 $${format1e8(vault.ownerMinSellPriceRaw, 8)})`
    : '禁止卖单';
  return `买价≤${buyCap} · 最小折价≥${minDisc} · CR [${crRange}] · TTL≤${ttlCap} · ${sellInfo} · Epoch ${vault.orderEpoch ?? '—'}`;
}

export function filterActiveVaultOrders(state: ApyxExecStateView): ApyxCowOrderRecord[] {
  const vaultAddr = (state.wallet.vaultAddress ?? state.wallet.tradingAddress ?? '').toLowerCase();
  if (state.wallet.mode !== 'vault' || !vaultAddr) return [];
  return state.activeOrders.filter(o =>
    o.mode === 'live'
    && o.walletMode === 'vault'
    && (o.vaultAddress ?? o.owner).toLowerCase() === vaultAddr
    && ['prepared', 'open', 'canceling', 'unknown'].includes(o.status),
  );
}

/** 入金、扩大授权与实盘共享同一组来源及当前权限证据。空 pendingOwner 表示未读到。 */
export function vaultFundingBlocker(w: ApyxExecStateView['wallet']): string | null {
  const v = w.vault;
  if (!w.configured || w.mode !== 'vault' || !v || !w.onchain || w.error || w.onchainError) {
    return '尚未核实金库主网状态';
  }
  if (v.legacy !== false || v.creationVerified !== true) return '金库缺少新版创建证明，仅可进行撤权、暂停或提取等恢复操作';
  if (v.creationHeight === null || !Number.isSafeInteger(v.creationHeight) || v.creationHeight < 0 || w.onchain.blockNumber < v.creationHeight) return '金库状态尚未覆盖已确认的创建区块';
  if (v.codeVerified !== true || v.codeHashMismatch !== false || v.error) return '金库合约字节码未通过核验';
  const vaultAddress = w.vaultAddress?.toLowerCase();
  if (!vaultAddress || !isNonZeroEthAddress(vaultAddress) || v.vaultAddress.toLowerCase() !== vaultAddress
    || w.tradingAddress?.toLowerCase() !== vaultAddress || w.onchain.address.toLowerCase() !== vaultAddress || w.onchain.chainId !== 1) {
    return '资金地址与当前主网金库不一致';
  }
  const owner = w.expectedOwner?.toLowerCase();
  const operator = w.operatorAddress?.toLowerCase();
  if (!owner || !isNonZeroEthAddress(owner) || owner !== v.owner?.toLowerCase()) return '链上 Owner 与预期冷钱包不一致';
  if (!operator || !isNonZeroEthAddress(operator) || operator !== v.operator?.toLowerCase() || !v.operatorMatches) return '链上 Operator 与本地热钱包不一致';
  if (!v.ownerSeparationOk || new Set([vaultAddress, owner, operator]).size !== 3) return 'Owner、Operator 与金库地址必须相互独立';
  if (!isZeroEthAddress(v.pendingOwner)) return '尚未核实所有权移交已清除（pendingOwner 必须为零地址）';
  return null;
}

export function liveStartBlocker(state: ApyxExecStateView, liveError: string | null): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再启动实盘`;
  if (state.liveBlockers.length > 0) return state.liveBlockers[0]!;

  const w = state.wallet;
  if (!w.configured) return '尚未录入以太坊主网专用热钱包或代理金库';
  if (w.error) return w.error;
  if (!state.binance.configured) return '未配置 oil 的 Binance 执行账户';
  if (state.binance.l205BlockedReason) return state.binance.l205BlockedReason;

  const enabledTiers = state.config.tiers.filter(t => t.enabled);
  const minTierUsdc = enabledTiers.length > 0 ? Math.min(...enabledTiers.map(t => t.amountUsdc)) : 0;
  const minTierUsdcRaw = BigInt(Math.round(minTierUsdc * 1e6));

  if (w.mode === 'vault') {
    if (!w.vaultAddress) return '缺少 Vault 金库合约地址';
    if (!w.operatorAddress) return '缺少 Operator 代理热钱包地址';
    const v = w.vault;
    if (!v) return '尚未读到 ApyxCowVault 合约链上状态';
    if (v.error) return `读取 ApyxCowVault 状态失败：${v.error}`;
    if (!v.codeVerified) {
      return v.codeHashMismatch
        ? 'Vault 地址合约字节码与 ApyxCowVault 标准产物不一致'
        : 'Vault 地址未检测到已校验的 ApyxCowVault 合约代码';
    }
    if (!v.operatorMatches) return 'ApyxCowVault 链上 operator 与当前 Operator 热钱包不一致';
    if (!v.ownerSeparationOk) return 'ApyxCowVault 链上 owner 与 operator/vault 地址重合（违反冷热分权）';
    const fundingError = vaultFundingBlocker(w);
    if (fundingError) return fundingError;
    if (v.paused !== false) return 'ApyxCowVault 当前处于链上锁定状态（paused=true），需冷钱包 Owner 执行 unpause';
    if (v.oracleValid !== true) return '金库预言机状态未核实或已超合约陈旧/界限，Vault 合约将拒签 CoW 订单';
    if (!w.onchain) return w.onchainError ?? '尚未读到 Vault 与 Operator 主网链上状态';
    if (enabledTiers.length > 0) {
      if (BigInt(w.onchain.usdcBalanceRaw) < minTierUsdcRaw) {
        return `Vault 金库 USDC 余额不足最小单档金额 $${minTierUsdc}`;
      }
      if (BigInt(w.onchain.usdcAllowanceRaw) < minTierUsdcRaw) {
        return `Vault 金库 USDC 对 GPv2VaultRelayer 授权不足最小单档金额 $${minTierUsdc}（请由冷钱包 Owner 在链上授权）`;
      }
    }
    if (state.config.minEthGas > 0) {
      const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
      if (BigInt(w.onchain.ethWei) < minEthWei) {
        return `Vault Operator ETH 余额低于警戒线 ${state.config.minEthGas} ETH`;
      }
    }
    const enabledPreviews = state.tierPreviews.filter(t => t.enabled);
    if (enabledPreviews.length > 0 && !enabledPreviews.some(t => t.vaultAllowed)) {
      return enabledPreviews.find(t => t.vaultBlockReason)?.vaultBlockReason
        ?? '没有任何启用档位满足 Vault 链上护栏限制';
    }
  } else if (w.onchain) {
    if (enabledTiers.length > 0) {
      if (BigInt(w.onchain.usdcBalanceRaw) < minTierUsdcRaw) {
        return `热钱包 USDC 余额不足最小单档金额 $${minTierUsdc}`;
      }
      if (BigInt(w.onchain.usdcAllowanceRaw) < minTierUsdcRaw) {
        return `热钱包 USDC 对 GPv2VaultRelayer 授权不足最小单档金额 $${minTierUsdc}`;
      }
    }
    if (state.config.minEthGas > 0) {
      const minEthWei = BigInt(Math.round(state.config.minEthGas * 1e18));
      if (BigInt(w.onchain.ethWei) < minEthWei) {
        return `热钱包 ETH 余额低于警戒线 ${state.config.minEthGas} ETH`;
      }
    }
  } else {
    return w.onchainError ?? '尚未读到热钱包主网链上状态';
  }

  return null;
}

export function liveStartConfirmText(state: ApyxExecStateView): string {
  const tiers = state.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}% / $${t.amountUsdc}`).join('，');
  const w = state.wallet;
  if (w.mode === 'vault') {
    const v = w.vault;
    const pendingNote = v?.pendingOwner && !isZeroEthAddress(v.pendingOwner)
      ? `（待接收移交：${v.pendingOwner}）`
      : '';
    return [
      '确认启动以太坊主网 CoW Swap 实盘挂单（ERC-1271 代理金库）与 Binance STRCUSDT 自动对冲？',
      `Vault 金库地址：${w.vaultAddress ?? w.address ?? '未配置'}`,
      `冷钱包 Owner：${v?.owner ?? '未知'}${pendingNote}`,
      `代理 Operator：${w.operatorAddress ?? '未配置'}（节点：${w.rpcHost}）`,
      `对冲账户：Binance #${state.binance.accountId ?? '未配置'}（${state.binance.accountMode ?? '-'}，对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`,
      `链上护栏摘要：${vaultGuardSummaryText(v)}`,
      `买单档位：${tiers}；总仓位上限：$${state.config.maxTotalUsdc} USDC；挂单 TTL：${state.config.orderTtlSec}s`,
      `熔断：STRC 1m/5m 跌 ${state.config.strcDrop1mPct}%/${state.config.strcDrop5mPct}% 撤单，CR 跌破 ${state.config.minCappedCr} 或日亏 $${state.config.maxDailyLossUsd} 停机`,
      state.haltReason ? `上次停机原因：${state.haltReason}` : null,
    ].filter(Boolean).join('\n');
  }
  return [
    '确认启动以太坊主网 CoW Swap 实盘挂单与 Binance STRCUSDT 自动对冲？',
    `热钱包：${w.address ?? '未配置'}（节点：${w.rpcHost}）`,
    `对冲账户：Binance #${state.binance.accountId ?? '未配置'}（${state.binance.accountMode ?? '-'}，对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`,
    `买单档位：${tiers}；总仓位上限：$${state.config.maxTotalUsdc} USDC；挂单 TTL：${state.config.orderTtlSec}s`,
    `熔断：STRC 1m/5m 跌 ${state.config.strcDrop1mPct}%/${state.config.strcDrop5mPct}% 撤单，CR 跌破 ${state.config.minCappedCr} 或日亏 $${state.config.maxDailyLossUsd} 停机`,
    state.haltReason ? `上次停机原因：${state.haltReason}` : null,
  ].filter(Boolean).join('\n');
}

export function formatRawToken(raw: string | null | undefined, decimals: number, fracDigits = 4): string {
  if (!raw || !/^-?\d+$/.test(raw)) return '—';
  const n = BigInt(raw);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rem = abs % base;
  const fracStr = rem.toString().padStart(decimals, '0').slice(0, fracDigits).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}${fracStr ? `.${fracStr}` : ''}`;
}

export function shortHex(hex: string | null | undefined, head = 8, tail = 6): string {
  if (!hex) return '—';
  return hex.length <= head + tail + 2 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function startModeLabel(mode: ApyxExecMode): string {
  return mode === 'live' ? '实盘模式' : '观察模式';
}

export type VaultEntryTab = 'deploy' | 'bind' | 'eoa';

/** 在浏览器本地使用加密安全随机源生成新的 secp256k1 私钥（用于专用零提币 Operator 热钱包）。 */
export function generateRandomEthPrivateKey(
  fillRandom: (bytes: Uint8Array) => Uint8Array = bytes => globalThis.crypto.getRandomValues(bytes),
): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const buf = fillRandom(new Uint8Array(32));
    if (buf.length !== 32) throw new Error('随机数源返回长度无效');
    let hex = '';
    for (let i = 0; i < 32; i++) hex += buf[i]!.toString(16).padStart(2, '0');
    const scalar = BigInt(`0x${hex}`);
    if (scalar > 0n && scalar < SECP256K1_N) return `0x${hex}`;
  }
  throw new Error('生成随机私钥失败，请重试');
}

export interface VaultStageDraft {
  expectedOwner: string;
  operatorPrivateKey: string;
  rpcUrl: string;
  guard: VaultGuardDraft;
}

export function validateVaultStageDraft(
  draft: VaultStageDraft,
): { ok: true; payload: { expectedOwner: string; operatorPrivateKey: string; guardConfig: SerializedVaultGuardConfig; rpcUrl?: string } } | { ok: false; error: string } {
  const owner = draft.expectedOwner.trim();
  if (!isNonZeroEthAddress(owner)) {
    return { ok: false, error: '请填写有效的冷钱包 Owner 地址（硬件钱包或 Safe 多签地址，不可为零地址）' };
  }
  const pk = draft.operatorPrivateKey.trim();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(pk)) {
    return { ok: false, error: 'Operator 代理热私钥须为 64 位十六进制字符串（可点上方「一键生成新热私钥」）' };
  }
  const rpc = draft.rpcUrl.trim();
  if (rpc && !/^https?:\/\/[^\s@]+$/i.test(rpc)) {
    return { ok: false, error: '以太坊主网 RPC 须为 http(s):// 地址，且不能含内联账号密码' };
  }
  const guard = validateVaultGuardDraft(draft.guard);
  if (!guard.ok) return guard;
  return {
    ok: true,
    payload: {
      expectedOwner: owner,
      operatorPrivateKey: pk.startsWith('0x') || pk.startsWith('0X') ? `0x${pk.slice(2)}` : `0x${pk}`,
      guardConfig: guard.guardConfig,
      ...(rpc ? { rpcUrl: rpc } : {}),
    },
  };
}

export function guardDraftFromSerialized(cfg: SerializedVaultGuardConfig | null | undefined): VaultGuardDraft {
  if (!cfg) return { ...DEFAULT_VAULT_GUARD_DRAFT };
  return {
    minOracleCr: format1e8(cfg.minOracleCr, 8),
    maxOracleCr: format1e8(cfg.maxOracleCr, 8),
    maxOracleStaleSec: String(cfg.maxOracleStaleSec),
    ownerMaxBuyPrice: format1e8(cfg.ownerMaxBuyPrice, 8),
    minBuyDiscountBps: String(cfg.minBuyDiscountBps),
    maxOrderDuration: String(cfg.maxOrderDuration),
    allowSellOrders: cfg.allowSellOrders,
    ownerMinSellPrice: format1e8(cfg.ownerMinSellPrice, 8),
    minSellCrRatioBps: String(cfg.minSellCrRatioBps),
  };
}

export function vaultSetupGuardSummary(cfg: SerializedVaultGuardConfig | null | undefined): string {
  if (!cfg) return '推荐默认护栏：买价 ≤ $0.92 · 折价 ≥ 8% · CR [0.80–1.00] · 默认禁卖单';
  const buyCap = `$${format1e8(cfg.ownerMaxBuyPrice, 4)}`;
  const minDisc = `${(cfg.minBuyDiscountBps / 100).toFixed(2).replace(/\.00$/, '')}%`;
  const crRange = `${format1e8(cfg.minOracleCr, 2)}–${format1e8(cfg.maxOracleCr, 2)}`;
  const sellText = cfg.allowSellOrders ? `允许卖单（底价 $${format1e8(cfg.ownerMinSellPrice, 4)}）` : '默认禁卖单';
  return `买价 ≤ ${buyCap} · 折价 ≥ ${minDisc} · CR [${crRange}] · TTL ≤ ${cfg.maxOrderDuration}s · ${sellText}`;
}

export function vaultDeployBlocker(
  setup: ApyxVaultSetupView,
  nowMs: number,
  liveError: string | null,
): string | null {
  if (liveError) return `状态刷新异常（${liveError}），请恢复后再部署`;
  if (setup.deploy) {
    const leftMs = VAULT_DEPLOY_REDEPLOY_AFTER_MS - Math.max(0, nowMs - setup.deploy.at);
    if (leftMs > 0) {
      const leftSec = Math.ceil(leftMs / 1000);
      return `部署交易已发出，等待主网确认中（若 ${leftSec} 秒后仍未上链可同 Nonce 加价重发）`;
    }
  }
  if (setup.ethWei === null) {
    return setup.rpcError ? `主网节点暂不可读：${setup.rpcError}` : '正在读取 Operator 热钱包余额与部署 Gas 估算…';
  }
  const bal = BigInt(setup.ethWei);
  if (bal === 0n) {
    const need = setup.estDeployFeeWei ? `${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH` : '少量 ETH';
    return `Operator 热钱包余额为 0 ETH，请先转入至少约 ${need}（建议多留 0.005 ETH 备用撤单 Gas）`;
  }
  if (setup.estDeployFeeWei && bal < BigInt(setup.estDeployFeeWei)) {
    return `Operator 余额（${formatRawToken(setup.ethWei, 18, 5)} ETH）低于当前预估部署上限（${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH）`;
  }
  return null;
}

export function vaultDeployConfirmText(setup: ApyxVaultSetupView, guardSummary = vaultSetupGuardSummary(setup.guardConfig)): string {
  const isRetry = Boolean(setup.deploy);
  const feeText = setup.estDeployFeeWei ? `约 ${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH（最坏上限，实际按链上 Gas 结算）` : '按主网实时 Gas 结算';
  return [
    isRetry
      ? '确认在原 Nonce 上加价 25% 重发 ApyxCowVault 部署交易？（合约地址与之前完全一致，不会重复部署两个合约）'
      : '确认由 Operator 热钱包在以太坊主网一键部署 ApyxCowVault 代理金库合约？',
    `冷钱包 Owner（资产与授权独占）：${setup.expectedOwner}`,
    `代理 Operator（仅付 Gas / 签单，零提币权限）：${setup.operatorAddress}`,
    `链上护栏：${guardSummary}`,
    `预估部署费用：${feeText}（当前余额 ${formatRawToken(setup.ethWei, 18, 5)} ETH）`,
    `主网节点：${setup.rpcHost}`,
    '部署者地址在合约内不具备任何管理特权，部署完成后请由冷钱包向金库转入 USDC 并授权 GPv2VaultRelayer。',
  ].join('\n');
}

export function buildQuickDepositRequest(
  vaultAddress: string,
  amount: string,
): VaultRequestResult {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的金库地址' };
  const amt = parseDecimalToScaledString(amount, APYX_DECIMALS.usdc, '转入 USDC 数量', {
    minRaw: 1n,
    maxRaw: BigInt(VAULT_BOUNDS.maxRelayerApproveTokens) * 10n ** BigInt(APYX_DECIMALS.usdc),
  });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'depositUsdc', vaultAddress: vaultAddress.trim(), amount: amount.trim() },
  };
}

export function buildQuickApproveRequest(
  vaultAddress: string,
  token: 'USDC' | 'apxUSD',
  amount: string,
  expectedAllowanceRaw: string | null,
): VaultRequestResult {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的金库地址' };
  const decimals = token === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
  const maxRaw = BigInt(VAULT_BOUNDS.maxRelayerApproveTokens) * 10n ** BigInt(decimals);
  const amt = parseDecimalToScaledString(amount, decimals, `${token} 授权额度`, { minRaw: 0n, maxRaw });
  if (!amt.ok) return amt;
  const previous = amt.value === '0' ? '0' : expectedAllowanceRaw;
  if (!previous || !/^\d{1,78}$/.test(previous) || BigInt(previous) >= 2n ** 256n) {
    return { ok: false, error: '尚未核实当前链上授权额度，请刷新后重试' };
  }
  return {
    ok: true,
    body: { action: 'approveRelayer', vaultAddress: vaultAddress.trim(), token, amount: amount.trim(), expectedAllowanceRaw: previous },
  };
}

export type QuickWithdrawAsset = 'USDC' | 'apxUSD' | 'ETH';

export function buildQuickWithdrawRequest(input: {
  vaultAddress: string;
  asset: QuickWithdrawAsset;
  withdrawAll: boolean;
  amount: string;
  to: string;
  vaultEthWei?: string | null;
}): VaultRequestResult {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: '缺少有效的金库地址' };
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
    return { ok: true, body: { action: 'withdrawETH', vaultAddress, to, amountWei: amt.value } };
  }

  const tokenAddress = input.asset === 'USDC' ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd;
  if (input.withdrawAll) {
    return { ok: true, body: { action: 'rescueERC20', vaultAddress, tokenAddress, to } };
  }
  const decimals = input.asset === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
  const amt = parseDecimalToScaledString(input.amount, decimals, `提取 ${input.asset} 数量`, { minRaw: 1n });
  if (!amt.ok) return amt;
  return {
    ok: true,
    body: { action: 'withdrawToken', vaultAddress, tokenAddress, to, amountRaw: amt.value },
  };
}

/** 生成标准 Safe Transaction Builder v1.0 JSON（可直接导入 app.safe.global 批量签发，无需逐字段复制）。 */
export function buildSafeTxBuilderJson(
  reply: VaultOwnerCalldataReply,
  options: { createdAt?: number } = {},
): { ok: true; filename: string; json: string } | { ok: false; error: string } {
  if (!reply.to) {
    return {
      ok: false,
      error: 'Safe Transaction Builder 不支持直接导入 to = null 的合约部署交易，请优先使用「Operator 一键部署」或「浏览器钱包直接部署」',
    };
  }
  const safeSlug = reply.action.replace(/[^a-zA-Z0-9_-]/g, '-');
  const payload = {
    version: '1.0',
    chainId: '1',
    createdAt: options.createdAt ?? Date.now(),
    meta: {
      name: `ApyxCowVault · ${reply.action}`,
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
    filename: `apyx-vault-${safeSlug}-safe.json`,
    json: JSON.stringify(payload, null, 2),
  };
}

export interface VaultChecklistStep {
  id: 'contract' | 'deposit' | 'approve';
  title: string;
  done: boolean;
  detail: string;
}

export interface VaultReadyChecklist {
  allDone: boolean;
  minTierUsdc: number;
  steps: readonly VaultChecklistStep[];
}

export function vaultReadyChecklist(state: ApyxExecStateView, localBlocker: string | null = null): VaultReadyChecklist {
  const enabledTiers = state.config.tiers.filter(t => t.enabled);
  const minTierUsdc = enabledTiers.length > 0 ? Math.min(...enabledTiers.map(t => t.amountUsdc)) : 500;
  const minTierRaw = BigInt(Math.round(minTierUsdc * 1e6));
  const v = state.wallet.vault;
  const oc = state.wallet.onchain;

  const fundingError = localBlocker ?? vaultFundingBlocker(state.wallet);
  const contractOk = !fundingError && v?.paused === false;
  const contractDetail = fundingError ?? (contractOk ? '创建来源、固定字节码与当前角色均已核验' : '金库已锁定或尚未读到暂停状态');

  const usdcBalRaw = oc ? BigInt(oc.usdcBalanceRaw) : 0n;
  const depositOk = Boolean(oc && usdcBalRaw >= minTierRaw);
  const depositDetail = !oc
    ? '正在读取金库 USDC 余额…'
    : depositOk
      ? `当前余额 ${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC（满足最小单档 $${minTierUsdc}）`
      : fundingError ? '入金已关闭' : `当前余额 ${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC，请向金库转入至少 $${minTierUsdc} USDC`;

  const usdcAllowRaw = oc ? BigInt(oc.usdcAllowanceRaw) : 0n;
  const approveOk = Boolean(oc && usdcAllowRaw >= minTierRaw);
  const approveDetail = !oc
    ? '正在读取 CoW Relayer 授权额度…'
    : approveOk
      ? `当前已授权 ${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC 给 GPv2VaultRelayer`
      : fundingError ? '新增授权已关闭' : `当前已授权 ${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC，请由冷钱包授权至少 $${minTierUsdc} USDC`;

  return {
    allDone: contractOk && depositOk && approveOk,
    minTierUsdc,
    steps: [
      { id: 'contract', title: '1. 金库合约已部署并核验', done: contractOk, detail: contractDetail },
      { id: 'deposit', title: '2. 向金库转入交易 USDC', done: depositOk, detail: depositDetail },
      { id: 'approve', title: '3. Owner 授权 USDC 给 CoW', done: approveOk, detail: approveDetail },
    ],
  };
}

export const etherscanAddressUrl = (addr: string): string => `https://etherscan.io/address/${addr}`;
export const etherscanTxUrl = (hash: string): string => `https://etherscan.io/tx/${hash}`;
