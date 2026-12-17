// Apyx CoW Swap 执行与对冲前端无 DOM 表单校验、确认文案、Vault Calldata 校验与格式化（供页面与单元测试共用）。
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import type { ApyxOnchainVaultState, SerializedVaultGuardConfig, VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, COW_CONTRACTS, KYBER_DSLO_CONTRACTS, validEthRpcUrl } from '../../src/apyx/contracts.ts';
export { validEthRpcUrl };
import {
  buildCommonVaultOwnerActionRequest,
  buildVaultQuickDepositRequest,
  buildVaultQuickWithdrawRequest,
  buildVaultSafeTxBuilderJson,
  EMPTY_BYTECODE_HASH,
  formatVaultCalldataPayloadJson,
  isEthAddress,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  parseDecimalToScaledString,
  parseVaultProfileEnvelope,
  parseVaultProfileRoles,
  ZERO_BYTES32,
  ZERO_ETH_ADDRESS,
} from './apyx-form-shared.ts';
export {
  EMPTY_BYTECODE_HASH,
  isEthAddress,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  parseDecimalToScaledString,
  ZERO_BYTES32,
  ZERO_ETH_ADDRESS,
} from './apyx-form-shared.ts';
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
export const VAULT_MAX_INVALIDATE_BATCH = 50;

// 与 src/apyx/vault-codec.ts 护栏硬边界保持一致（纯常数，零字节码）
export const VAULT_BOUNDS = {
  minPrice: 0.1,
  maxBuyPrice: 1.05,
  maxSellPrice: 1.2,
  secondaryMaxBuyPrice: 3.0,
  secondaryMaxSellPrice: 3.5,
  maxProtocolFeeUnits: 500,
  minOrderDurationSec: 60,
  maxOrderDurationSec: 600,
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
  provisional_hedging: '2确认预对冲中',
  provisional_hedged: '预对冲待终局',
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '回归退出中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const POS_STATUS_TONES: Record<ApyxPositionStatus, 'info' | 'ok' | 'warn' | 'muted' | 'err'> = {
  provisional_hedging: 'info',
  provisional_hedged: 'warn',
  hedging: 'info',
  hedged: 'ok',
  unwinding: 'warn',
  closed: 'muted',
  attention: 'err',
};

export const COW_STATUS_LABELS: Record<string, string> = {
  prepared: '已入库待发',
  open: '挂单中',
  partial: '部分成交',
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
  cancel_kyber_orders: '链上硬撤 Kyber 挂单',
  advance_kyber_nonce: '递增 Kyber protocolNonce',
};

export interface ApyxTierDraft {
  clientKey?: string;
  discountPct: string;
  amountUsdc: string;
  enabled: boolean;
}

let nextTierKey = 1;
const makeTierKey = (): string => `apyx-tier-${nextTierKey++}`;

export function createTierDraft(discountPct: string, amountUsdc: string, enabled: boolean): ApyxTierDraft {
  return { clientKey: makeTierKey(), discountPct, amountUsdc, enabled };
}

function scaleDecimalHalfUp(raw: string | number, decimals: number): { neg: boolean; scaled: bigint } | null {
  if (!Number.isInteger(decimals) || decimals < 0) throw new RangeError(`decimals 无效: ${decimals}`);
  const text = (typeof raw === 'number' ? String(raw) : raw).trim();
  const m = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) return null;
  const exp = m[5] ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) return null;
  const neg = m[1] === '-';
  const intDigits = m[2] ?? '';
  const fracDigits = m[3] ?? m[4] ?? '';
  let digits = intDigits + fracDigits;
  let pointPos = intDigits.length + exp;
  if (pointPos <= 0) {
    digits = '0'.repeat(1 - pointPos) + digits;
    pointPos = 1;
  } else if (pointPos > digits.length) {
    digits = digits + '0'.repeat(pointPos - digits.length);
  }
  const cut = pointPos + decimals;
  const padded = cut + 1 > digits.length ? digits.padEnd(cut + 1, '0') : digits;
  const kept = padded.slice(0, cut) || '0';
  const nextDigit = padded.charCodeAt(cut) - 48;
  let scaled = BigInt(kept);
  if (nextDigit >= 5) scaled += 1n;
  return { neg, scaled };
}

/** 精确十进制 half-up 舍入，避免 `Math.round(v * 10^d) / 10^d` 在 1.005 等边界值下出现二进制浮点漂移。 */
export function roundDecimalHalfUp(raw: string | number, decimals: number): number {
  const parts = scaleDecimalHalfUp(raw, decimals);
  if (!parts) {
    const n = typeof raw === 'number' ? raw : Number(raw.trim());
    if (!Number.isFinite(n)) return NaN;
    const f = 10 ** decimals;
    return Math.round(n * f) / f;
  }
  if (parts.scaled === 0n) return 0;
  const s = parts.scaled.toString().padStart(decimals + 1, '0');
  const out = decimals === 0 ? s : `${s.slice(0, s.length - decimals)}.${s.slice(s.length - decimals)}`;
  return Number((parts.neg ? '-' : '') + out);
}

function decimalToScaledBigInt(raw: number, decimals: number): bigint {
  const parts = scaleDecimalHalfUp(raw, decimals);
  if (!parts) return BigInt(Math.round(raw * 10 ** decimals));
  return parts.neg && parts.scaled !== 0n ? -parts.scaled : parts.scaled;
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
  kyberEnabled: boolean;
  kyberSharePct: string;
  kyberProvisionalHedgeEnabled: boolean;
  maxUnhedgedDustUsd: string;
  apyUsdEnabled: boolean;
  apyUsdTiers: ApyxTierDraft[];
}

export function configToDraft(cfg: ApyxExecConfig): ApyxExecConfigDraft {
  return {
    tiers: cfg.tiers.map(t => createTierDraft(String(t.discountPct), String(t.amountUsdc), t.enabled)),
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
    kyberEnabled: cfg.kyberEnabled ?? false,
    kyberSharePct: String(cfg.kyberSharePct ?? 50),
    kyberProvisionalHedgeEnabled: cfg.kyberProvisionalHedgeEnabled ?? true,
    maxUnhedgedDustUsd: String(cfg.maxUnhedgedDustUsd ?? 20),
    apyUsdEnabled: cfg.apyUsdEnabled ?? false,
    apyUsdTiers: (cfg.apyUsdTiers ?? []).map(t => createTierDraft(String(t.discountPct), String(t.amountUsdc), t.enabled)),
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

export type ApyxConfigDraftError = { ok: false; error: string; field?: keyof ApyxExecConfigDraft };

/** 页面「高级参数」折叠区里的草稿字段；保存校验失败落在这些字段上时自动展开折叠区。 */
export const APYX_EXEC_ADVANCED_DRAFT_FIELDS: ReadonlySet<keyof ApyxExecConfigDraft> = new Set<keyof ApyxExecConfigDraft>([
  'orderTtlSec',
  'refreshLeadSec',
  'repriceThresholdBps',
  'hedgeSlip1Bps',
  'hedgeSlip2Bps',
  'hedgeMarketFallback',
  'hedgeMaxSpreadBps',
  'exitDiscountBps',
  'crDropStepPct',
  'minCappedCr',
  'maxRpcStaleSec',
  'maxStrcStaleSec',
  'minEthGas',
  'kyberSharePct',
  'kyberProvisionalHedgeEnabled',
  'maxUnhedgedDustUsd',
]);

export function validateConfigDraft(draft: ApyxExecConfigDraft): { ok: true; config: ApyxExecConfig } | ApyxConfigDraftError {
  const fail = (field: keyof ApyxExecConfigDraft, error: string): ApyxConfigDraftError => ({ ok: false, error, field });
  const num = (field: keyof ApyxExecConfigDraft, raw: string, min: number, max: number, label: string, integer = false) => {
    const r = parseFinite(raw, min, max, label, integer);
    return r.ok ? r : fail(field, r.error);
  };
  if (!Array.isArray(draft.tiers) || draft.tiers.length < 1 || draft.tiers.length > APYX_MAX_TIERS) {
    return fail('tiers', `挂单档位须为 1–${APYX_MAX_TIERS} 档`);
  }
  const tiers: ApyxExecConfig['tiers'] = [];
  const seen = new Set<string>();
  let enabledCount = 0;
  let minEnabledDiscount = Infinity;
  for (let i = 0; i < draft.tiers.length; i++) {
    const row = draft.tiers[i]!;
    const d = num('tiers', row.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `第 ${i + 1} 档脱锚折价(%)`);
    if (!d.ok) return d;
    const a = num('tiers', row.amountUsdc, 50, 500_000, `第 ${i + 1} 档金额(USDC)`);
    if (!a.ok) return a;
    const discountPct = roundDecimalHalfUp(row.discountPct, 2);
    const amountUsdc = roundDecimalHalfUp(row.amountUsdc, 2);
    const key = discountPct.toFixed(2);
    if (seen.has(key)) return fail('tiers', `档位折价 ${discountPct}% 重复`);
    seen.add(key);
    if (row.enabled) {
      enabledCount++;
      if (discountPct < minEnabledDiscount) minEnabledDiscount = discountPct;
    }
    tiers.push({ discountPct, amountUsdc, enabled: row.enabled });
  }
  if (enabledCount === 0) return fail('tiers', '至少须启用一个挂单档位');
  tiers.sort((a, b) => a.discountPct - b.discountPct);

  const maxTotalUsdc = num('maxTotalUsdc', draft.maxTotalUsdc, 100, 1_000_000, '总仓位上限(USDC)');
  if (!maxTotalUsdc.ok) return maxTotalUsdc;
  const maxTotalRounded = roundDecimalHalfUp(draft.maxTotalUsdc, 2);
  for (const tier of tiers) {
    if (tier.enabled && tier.amountUsdc > maxTotalRounded) {
      return fail('maxTotalUsdc', `启用档位（-${tier.discountPct}%）金额 ${tier.amountUsdc} 不能超过总上限 ${maxTotalRounded}`);
    }
  }
  const orderTtlSec = num('orderTtlSec', draft.orderTtlSec, 120, 300, '挂单有效期(秒)', true);
  if (!orderTtlSec.ok) return orderTtlSec;
  const refreshLeadSec = num('refreshLeadSec', draft.refreshLeadSec, 10, 120, '提前接力重挂秒数', true);
  if (!refreshLeadSec.ok) return refreshLeadSec;
  if (refreshLeadSec.value >= orderTtlSec.value - 30) {
    return fail('refreshLeadSec', '提前接力重挂秒数须至少比挂单有效期小 30 秒');
  }
  const repriceThresholdBps = num('repriceThresholdBps', draft.repriceThresholdBps, 10, 500, '改价重挂阈值(bps)', true);
  if (!repriceThresholdBps.ok) return repriceThresholdBps;
  const hedgeRatio = num('hedgeRatio', draft.hedgeRatio, 0.5, 1.0, 'STRC 对冲比率');
  if (!hedgeRatio.ok) return hedgeRatio;
  const hedgeSlip1Bps = num('hedgeSlip1Bps', draft.hedgeSlip1Bps, 5, 300, '首轮对冲滑点(bps)', true);
  if (!hedgeSlip1Bps.ok) return hedgeSlip1Bps;
  const hedgeSlip2Bps = num('hedgeSlip2Bps', draft.hedgeSlip2Bps, 10, 500, '二轮对冲滑点(bps)', true);
  if (!hedgeSlip2Bps.ok) return hedgeSlip2Bps;
  if (hedgeSlip2Bps.value < hedgeSlip1Bps.value) return fail('hedgeSlip2Bps', '二轮对冲滑点不能小于首轮滑点');
  const hedgeMaxSpreadBps = num('hedgeMaxSpreadBps', draft.hedgeMaxSpreadBps, 10, 500, '市价兜底点差上限(bps)', true);
  if (!hedgeMaxSpreadBps.ok) return hedgeMaxSpreadBps;
  const exitTargetRatio = num('exitTargetRatio', draft.exitTargetRatio, 0.85, 1.01, '回归退出目标比率');
  if (!exitTargetRatio.ok) return exitTargetRatio;
  const exitTargetRounded = roundDecimalHalfUp(draft.exitTargetRatio, 4);
  const shallowest = 1 - minEnabledDiscount / 100;
  if (exitTargetRounded <= shallowest + 0.01) {
    return fail('exitTargetRatio', `回归退出目标比率须高于最浅买单比率（${shallowest.toFixed(4)}）至少 0.01`);
  }
  const exitDiscountBps = num('exitDiscountBps', draft.exitDiscountBps, 0, 200, '退出卖单让利(bps)', true);
  if (!exitDiscountBps.ok) return exitDiscountBps;
  const maxHoldHours = num('maxHoldHours', draft.maxHoldHours, 1, 720, '最长持仓小时数', true);
  if (!maxHoldHours.ok) return maxHoldHours;
  // 急跌三项页面不再显示，草稿原样带回已保存值；后端仍按必填校验，这里保持同一规则
  const strcDrop1mPct = num('strcDrop1mPct', draft.strcDrop1mPct, 0.5, 20, 'STRC 1分钟急跌熔断(%)');
  if (!strcDrop1mPct.ok) return strcDrop1mPct;
  const strcDrop5mPct = num('strcDrop5mPct', draft.strcDrop5mPct, 1.0, 30, 'STRC 5分钟急跌熔断(%)');
  if (!strcDrop5mPct.ok) return strcDrop5mPct;
  if (strcDrop5mPct.value < strcDrop1mPct.value) return fail('strcDrop5mPct', 'STRC 5分钟急跌阈值不能小于 1分钟阈值');
  const strcCooldownSec = num('strcCooldownSec', draft.strcCooldownSec, 30, 3600, '急跌熔断冷却(秒)', true);
  if (!strcCooldownSec.ok) return strcCooldownSec;
  const crDropStepPct = num('crDropStepPct', draft.crDropStepPct, 0.2, 20, 'CR 单轮下移熔断(%)');
  if (!crDropStepPct.ok) return crDropStepPct;
  const minCappedCr = num('minCappedCr', draft.minCappedCr, 0.1, 0.99, 'CR 绝对下限');
  if (!minCappedCr.ok) return minCappedCr;
  const maxRpcStaleSec = num('maxRpcStaleSec', draft.maxRpcStaleSec, 15, 180, '主网 RPC 陈旧上限(秒)', true);
  if (!maxRpcStaleSec.ok) return maxRpcStaleSec;
  const maxStrcStaleSec = num('maxStrcStaleSec', draft.maxStrcStaleSec, 5, 120, 'STRC 报价陈旧上限(秒)', true);
  if (!maxStrcStaleSec.ok) return maxStrcStaleSec;
  const maxDailyLossUsd = num('maxDailyLossUsd', draft.maxDailyLossUsd, 20, 100_000, '单日亏损硬熔断(USD)');
  if (!maxDailyLossUsd.ok) return maxDailyLossUsd;
  // 允许配置 0（Vault 零 Gas 纯短有效期模式），对齐后端 validateApyxExecConfig
  const minEthGas = num('minEthGas', draft.minEthGas, 0, 1.0, 'ETH Gas 警戒下限');
  if (!minEthGas.ok) return minEthGas;

  const kyberSharePct = num('kyberSharePct', draft.kyberSharePct ?? '50', 0, 100, 'Kyber 通道配额比例(%)', true);
  if (!kyberSharePct.ok) return kyberSharePct;
  const maxUnhedgedDustUsd = num('maxUnhedgedDustUsd', draft.maxUnhedgedDustUsd ?? '20', 1, 200, '未对冲碎单熔断上限(USD)');
  if (!maxUnhedgedDustUsd.ok) return maxUnhedgedDustUsd;

  const rawApyTiers = Array.isArray(draft.apyUsdTiers) && draft.apyUsdTiers.length > 0
    ? draft.apyUsdTiers
    : [{ discountPct: '9', amountUsdc: '500', enabled: true }];
  if (rawApyTiers.length < 1 || rawApyTiers.length > APYX_MAX_TIERS) {
    return fail('apyUsdTiers', `apyUSD 挂单档位须为 1–${APYX_MAX_TIERS} 档`);
  }
  const apyUsdTiers: ApyxExecConfig['apyUsdTiers'] = [];
  const seenApy = new Set<string>();
  let apyEnabledCount = 0;
  let minApyDiscount = Infinity;
  for (let i = 0; i < rawApyTiers.length; i++) {
    const row = rawApyTiers[i]!;
    const d = num('apyUsdTiers', row.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `apyUSD 第 ${i + 1} 档脱锚折价(%)`);
    if (!d.ok) return d;
    const a = num('apyUsdTiers', row.amountUsdc, 50, 500_000, `apyUSD 第 ${i + 1} 档金额(USDC)`);
    if (!a.ok) return a;
    const discountPct = roundDecimalHalfUp(row.discountPct, 2);
    const amountUsdc = roundDecimalHalfUp(row.amountUsdc, 2);
    const key = discountPct.toFixed(2);
    if (seenApy.has(key)) return fail('apyUsdTiers', `apyUSD 档位折价 ${discountPct}% 重复`);
    seenApy.add(key);
    if (row.enabled) {
      apyEnabledCount++;
      if (discountPct < minApyDiscount) minApyDiscount = discountPct;
    }
    apyUsdTiers.push({ discountPct, amountUsdc, enabled: row.enabled });
  }
  apyUsdTiers.sort((a, b) => a.discountPct - b.discountPct);
  if (draft.apyUsdEnabled) {
    if (apyEnabledCount === 0) return fail('apyUsdTiers', '启用 apyUSD/USDC 时至少须启用一个 apyUSD 挂单档位');
    for (const tier of apyUsdTiers) {
      if (tier.enabled && tier.amountUsdc > maxTotalRounded) {
        return fail('maxTotalUsdc', `apyUSD 启用档位（-${tier.discountPct}%）金额 ${tier.amountUsdc} 不能超过总上限 ${maxTotalRounded}`);
      }
    }
    const apyShallowest = 1 - minApyDiscount / 100;
    if (exitTargetRounded <= apyShallowest + 0.01) {
      return fail('exitTargetRatio', `回归退出目标比率须高于 apyUSD 最浅买单比率（${apyShallowest.toFixed(4)}）至少 0.01`);
    }
  }

  return {
    ok: true,
    config: {
      tiers,
      maxTotalUsdc: maxTotalRounded,
      orderTtlSec: orderTtlSec.value,
      refreshLeadSec: refreshLeadSec.value,
      repriceThresholdBps: repriceThresholdBps.value,
      hedgeRatio: roundDecimalHalfUp(draft.hedgeRatio, 3),
      hedgeSlip1Bps: hedgeSlip1Bps.value,
      hedgeSlip2Bps: hedgeSlip2Bps.value,
      hedgeMarketFallback: draft.hedgeMarketFallback,
      hedgeMaxSpreadBps: hedgeMaxSpreadBps.value,
      exitTargetRatio: exitTargetRounded,
      exitDiscountBps: exitDiscountBps.value,
      maxHoldHours: maxHoldHours.value,
      strcDrop1mPct: roundDecimalHalfUp(draft.strcDrop1mPct, 2),
      strcDrop5mPct: roundDecimalHalfUp(draft.strcDrop5mPct, 2),
      strcCooldownSec: strcCooldownSec.value,
      crDropStepPct: roundDecimalHalfUp(draft.crDropStepPct, 2),
      minCappedCr: roundDecimalHalfUp(draft.minCappedCr, 4),
      maxRpcStaleSec: maxRpcStaleSec.value,
      maxStrcStaleSec: maxStrcStaleSec.value,
      maxDailyLossUsd: roundDecimalHalfUp(draft.maxDailyLossUsd, 2),
      minEthGas: roundDecimalHalfUp(draft.minEthGas, 4),
      kyberEnabled: Boolean(draft.kyberEnabled),
      kyberSharePct: kyberSharePct.value,
      kyberProvisionalHedgeEnabled: draft.kyberProvisionalHedgeEnabled !== false,
      maxUnhedgedDustUsd: roundDecimalHalfUp(draft.maxUnhedgedDustUsd ?? '20', 2),
      apyUsdEnabled: Boolean(draft.apyUsdEnabled),
      apyUsdTiers,
    },
  };
}

export function isValidVaultDomainNameInput(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function isValidVaultDomainVersionInput(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 32 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export interface ParsedCowVaultProfile {
  vaultAddress: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  owner?: string;
  operator?: string;
}

/** 解析私有合约仓导出的 CowSignerVault profile.json（零私钥，自动校验主网链号、币对与指纹格式）。 */
export function parseVaultProfileJson(
  raw: string,
): { ok: true; profile: ParsedCowVaultProfile } | { ok: false; error: string } {
  const env = parseVaultProfileEnvelope(raw, 'CowSignerVault');
  if (!env.ok) return env;
  const { obj, vaultAddress, expectedCodeHash } = env;

  const domainName = typeof obj.domainName === 'string' ? obj.domainName.trim() : '';
  if (!isValidVaultDomainNameInput(domainName)) {
    return { ok: false, error: 'profile.json 的 domainName 无效（须为 1–64 位可见字符）' };
  }
  const domainVersion = typeof obj.domainVersion === 'string' ? obj.domainVersion.trim() : '';
  if (!isValidVaultDomainVersionInput(domainVersion)) {
    return { ok: false, error: 'profile.json 的 domainVersion 无效（须为 1–32 位可见字符）' };
  }

  const roles = parseVaultProfileRoles(obj, vaultAddress);
  if (!roles.ok) return roles;

  if (obj.quoteToken !== undefined && obj.quoteToken !== null && obj.quoteToken !== '') {
    if (typeof obj.quoteToken !== 'string' || obj.quoteToken.trim().toLowerCase() !== APYX_CONTRACTS.usdc.toLowerCase()) {
      return { ok: false, error: `profile.json 的 quoteToken 与以太坊主网 USDC (${APYX_CONTRACTS.usdc}) 不一致` };
    }
  }
  if (obj.baseToken !== undefined && obj.baseToken !== null && obj.baseToken !== '') {
    if (typeof obj.baseToken !== 'string' || obj.baseToken.trim().toLowerCase() !== APYX_CONTRACTS.apxUsd.toLowerCase()) {
      return { ok: false, error: `profile.json 的 baseToken 与以太坊主网 apxUSD (${APYX_CONTRACTS.apxUsd}) 不一致` };
    }
  }

  return {
    ok: true,
    profile: {
      vaultAddress,
      expectedCodeHash,
      domainName,
      domainVersion,
      ...(roles.owner ? { owner: roles.owner } : {}),
      ...(roles.operator ? { operator: roles.operator } : {}),
    },
  };
}

export function format1e8(raw: string | null | undefined, digits = 4): string {
  return formatRawToken(raw, 8, digits);
}

export interface WalletSetupDraft {
  vaultAddress: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  operatorPrivateKey: string;
  expectedOwner: string;
  rpcUrl: string;
}

export interface WalletSetupPayload {
  mode: 'vault';
  vaultAddress: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  operatorPrivateKey: string;
  expectedOwner: string;
  rpcUrl?: string;
}

export function validateWalletSetupDraft(
  draft: WalletSetupDraft,
): { ok: true; payload: WalletSetupPayload } | { ok: false; error: string } {
  const rpc = draft.rpcUrl.trim();
  if (rpc && !validEthRpcUrl(rpc)) {
    return { ok: false, error: '以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash' };
  }
  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: 'Vault 合约地址须为有效的非零以太坊地址' };
  }
  const expectedCodeHash = draft.expectedCodeHash.trim().toLowerCase();
  if (!isValidExpectedCodeHashInput(expectedCodeHash)) {
    return { ok: false, error: 'expectedCodeHash 须为有效的 32 字节 keccak256 哈希（不能为零哈希或空字节码哈希）' };
  }
  const domainName = draft.domainName.trim();
  if (!isValidVaultDomainNameInput(domainName)) {
    return { ok: false, error: 'domainName 须为 1–64 位不含控制字符的字符串' };
  }
  const domainVersion = draft.domainVersion.trim();
  if (!isValidVaultDomainVersionInput(domainVersion)) {
    return { ok: false, error: 'domainVersion 须为 1–32 位不含控制字符的字符串' };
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
  return {
    ok: true,
    payload: {
      mode: 'vault',
      vaultAddress,
      expectedCodeHash,
      domainName,
      domainVersion,
      operatorPrivateKey: opPk.startsWith('0x') || opPk.startsWith('0X') ? `0x${opPk.slice(2)}` : `0x${opPk}`,
      expectedOwner,
      ...(rpc ? { rpcUrl: rpc } : {}),
    },
  };
}

export interface VaultGuardDraft {
  maxBuyPrice: string;
  minSellPrice: string;
  maxOrderDuration: string;
  allowSellOrders: boolean;
  vaultVersion?: 2 | 3;
  secondaryMaxBuyPrice?: string;
  secondaryMinSellPrice?: string;
  allowSecondarySellOrders?: boolean;
  maxProtocolFeeUnits?: string;
}

export const DEFAULT_VAULT_GUARD_DRAFT: VaultGuardDraft = {
  maxBuyPrice: '0.92',
  minSellPrice: '0.94',
  maxOrderDuration: '600',
  allowSellOrders: false,
};

export const DEFAULT_VAULT_V3_GUARD_DRAFT: VaultGuardDraft = {
  maxBuyPrice: '0.92',
  minSellPrice: '0.94',
  maxOrderDuration: '600',
  allowSellOrders: false,
  vaultVersion: 3,
  secondaryMaxBuyPrice: '1.26',
  secondaryMinSellPrice: '1.28',
  allowSecondarySellOrders: false,
  maxProtocolFeeUnits: '100',
};

/**
 * 按实时保守锚 CR 与 apyUSD vaultRate 推算 CoW / Kyber 金库静态护栏：
 * - apxUSD：买 ≤ 0.945×CR，卖 ≥ max(买+0.02, 0.965×CR)（如 CR=0.911 → 0.86/0.88；CR=1.00 → 0.95/0.97）；
 * - apyUSD (v3)：按 fullNav = CR × vaultRate 推算买 ≤ 0.94×fullNav，卖 ≥ max(买+0.02, 0.955×fullNav)；
 * - 始终严守 minSellPrice > maxBuyPrice，且不静默开启 allowSellOrders / allowSecondarySellOrders。
 */
export function recommendCowVaultGuardDraft(input: {
  vaultVersion?: 2 | 3;
  anchorCr?: number | null;
  apyVaultRate?: number | null;
  hasSecondaryBase?: boolean;
  base?: Partial<VaultGuardDraft>;
}): VaultGuardDraft {
  const isV3 = input.vaultVersion !== undefined ? input.vaultVersion === 3 : input.base?.vaultVersion === 3;
  const fallback = isV3 ? DEFAULT_VAULT_V3_GUARD_DRAFT : DEFAULT_VAULT_GUARD_DRAFT;
  const clamp2 = (v: number, lo: number, hi: number): number => roundDecimalHalfUp(Math.min(hi, Math.max(lo, v)), 2);
  const fmt2 = (n: number): string => roundDecimalHalfUp(n, 2).toFixed(2);

  let maxBuyPrice = fallback.maxBuyPrice;
  let minSellPrice = fallback.minSellPrice;
  const cr = input.anchorCr;
  const crValid = typeof cr === 'number' && Number.isFinite(cr) && cr >= 0.10 && cr <= 1.2;
  if (crValid) {
    const buy = clamp2(cr * 0.945, 0.10, 1.04);
    const sell = clamp2(Math.max(buy + 0.02, cr * 0.965), roundDecimalHalfUp(buy + 0.01, 2), 1.20);
    maxBuyPrice = fmt2(buy);
    minSellPrice = fmt2(sell);
  }

  const baseCommon: VaultGuardDraft = {
    maxBuyPrice,
    minSellPrice,
    maxOrderDuration: input.base?.maxOrderDuration ?? fallback.maxOrderDuration,
    allowSellOrders: input.base?.allowSellOrders ?? false,
  };
  if (!isV3) {
    return baseCommon;
  }

  const isZeroPrice = (raw: string | undefined): boolean => {
    if (raw === undefined) return false;
    const t = raw.trim();
    return t !== '' && /^0(?:\.0+)?$/.test(t);
  };
  const baseSecondaryDisabled = input.base !== undefined
    && isZeroPrice(input.base.secondaryMaxBuyPrice)
    && isZeroPrice(input.base.secondaryMinSellPrice)
    && !input.base.allowSecondarySellOrders;
  const secondaryEnabled = input.hasSecondaryBase !== undefined ? input.hasSecondaryBase : !baseSecondaryDisabled;

  if (!secondaryEnabled) {
    return {
      ...baseCommon,
      vaultVersion: 3,
      secondaryMaxBuyPrice: '0',
      secondaryMinSellPrice: '0',
      allowSecondarySellOrders: false,
      maxProtocolFeeUnits: input.base?.maxProtocolFeeUnits ?? DEFAULT_VAULT_V3_GUARD_DRAFT.maxProtocolFeeUnits,
    };
  }

  let secondaryMaxBuyPrice = DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMaxBuyPrice!;
  let secondaryMinSellPrice = DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMinSellPrice!;
  const vr = input.apyVaultRate;
  if (crValid && typeof vr === 'number' && Number.isFinite(vr) && vr >= 0.5 && vr <= 20) {
    const fullNav = cr * vr;
    if (Number.isFinite(fullNav) && fullNav >= 0.11) {
      const secBuy = clamp2(fullNav * 0.94, 0.10, 2.99);
      const secSell = clamp2(Math.max(secBuy + 0.02, fullNav * 0.955), roundDecimalHalfUp(secBuy + 0.01, 2), 3.50);
      secondaryMaxBuyPrice = fmt2(secBuy);
      secondaryMinSellPrice = fmt2(secSell);
    }
  }
  return {
    ...baseCommon,
    vaultVersion: 3,
    secondaryMaxBuyPrice,
    secondaryMinSellPrice,
    allowSecondarySellOrders: input.base?.allowSecondarySellOrders ?? false,
    maxProtocolFeeUnits: input.base?.maxProtocolFeeUnits ?? DEFAULT_VAULT_V3_GUARD_DRAFT.maxProtocolFeeUnits,
  };
}

export function guardDraftFromVaultState(vault: ApyxOnchainVaultState | SerializedVaultGuardConfig | null | undefined): VaultGuardDraft {
  if (!vault) return { ...DEFAULT_VAULT_GUARD_DRAFT };
  const buyRaw = 'maxBuyPriceRaw' in vault ? vault.maxBuyPriceRaw : vault.maxBuyPrice;
  const sellRaw = 'minSellPriceRaw' in vault ? vault.minSellPriceRaw : vault.minSellPrice;
  const isV3 = ('vaultVersion' in vault && vault.vaultVersion === 3)
    || ('secondaryMaxBuyPrice' in vault && vault.secondaryMaxBuyPrice !== undefined)
    || ('maxProtocolFeeUnits' in vault && vault.maxProtocolFeeUnits !== undefined);
  const base: VaultGuardDraft = {
    maxBuyPrice: buyRaw ? format1e8(buyRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.maxBuyPrice,
    minSellPrice: sellRaw ? format1e8(sellRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.minSellPrice,
    maxOrderDuration: vault.maxOrderDuration !== null ? String(vault.maxOrderDuration) : DEFAULT_VAULT_GUARD_DRAFT.maxOrderDuration,
    allowSellOrders: vault.allowSellOrders ?? DEFAULT_VAULT_GUARD_DRAFT.allowSellOrders,
  };
  if (!isV3) return base;
  const secBuyRaw = 'secondaryMaxBuyPriceRaw' in vault
    ? vault.secondaryMaxBuyPriceRaw
    : ('secondaryMaxBuyPrice' in vault ? vault.secondaryMaxBuyPrice : undefined);
  const secSellRaw = 'secondaryMinSellPriceRaw' in vault
    ? vault.secondaryMinSellPriceRaw
    : ('secondaryMinSellPrice' in vault ? vault.secondaryMinSellPrice : undefined);
  return {
    ...base,
    vaultVersion: 3,
    secondaryMaxBuyPrice: secBuyRaw ? format1e8(secBuyRaw, 8) : DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMaxBuyPrice,
    secondaryMinSellPrice: secSellRaw ? format1e8(secSellRaw, 8) : DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMinSellPrice,
    allowSecondarySellOrders: vault.allowSecondarySellOrders ?? false,
    maxProtocolFeeUnits: vault.maxProtocolFeeUnits !== null && vault.maxProtocolFeeUnits !== undefined ? String(vault.maxProtocolFeeUnits) : '100',
  };
}

export function validateVaultGuardDraft(draft: VaultGuardDraft): { ok: true; guardConfig: SerializedVaultGuardConfig } | { ok: false; error: string } {
  const maxBuyPrice = parseDecimalToScaledString(draft.maxBuyPrice, 8, '静态最高买价', {
    minRaw: 10_000_000n,
    maxRaw: 105_000_000n,
  });
  if (!maxBuyPrice.ok) return maxBuyPrice;
  const minSellPrice = parseDecimalToScaledString(draft.minSellPrice, 8, '静态最低卖价', {
    minRaw: 10_000_000n,
    maxRaw: 120_000_000n,
  });
  if (!minSellPrice.ok) return minSellPrice;
  const maxOrderDuration = parseFinite(draft.maxOrderDuration, VAULT_BOUNDS.minOrderDurationSec, VAULT_BOUNDS.maxOrderDurationSec, '订单最长有效期(秒)', true);
  if (!maxOrderDuration.ok) return maxOrderDuration;

  if (draft.allowSellOrders && BigInt(minSellPrice.value) <= BigInt(maxBuyPrice.value)) {
    return { ok: false, error: '开启卖单时静态最低卖价须严格高于静态最高买价（防高买低卖对敲洗空）' };
  }

  if (draft.vaultVersion === 3) {
    const secBuy = parseDecimalToScaledString(draft.secondaryMaxBuyPrice ?? '0', 8, 'apyUSD 静态最高买价', {
      minRaw: 0n,
      maxRaw: 300_000_000n,
    });
    if (!secBuy.ok) return secBuy;
    if (BigInt(secBuy.value) > 0n && BigInt(secBuy.value) < 10_000_000n) {
      return { ok: false, error: 'apyUSD 静态最高买价非零时须在 0.10–3.00 之间' };
    }
    const secSell = parseDecimalToScaledString(draft.secondaryMinSellPrice ?? '0', 8, 'apyUSD 静态最低卖价', {
      minRaw: 0n,
      maxRaw: 350_000_000n,
    });
    if (!secSell.ok) return secSell;
    if (BigInt(secSell.value) > 0n && BigInt(secSell.value) < 10_000_000n) {
      return { ok: false, error: 'apyUSD 静态最低卖价非零时须在 0.10–3.50 之间' };
    }
    const allowSecSell = Boolean(draft.allowSecondarySellOrders);
    const secBuyRaw = BigInt(secBuy.value);
    const secSellRaw = BigInt(secSell.value);
    const secActive = secBuyRaw > 0n || secSellRaw > 0n || allowSecSell;
    if (secActive && (secBuyRaw === 0n || secSellRaw === 0n)) {
      return {
        ok: false,
        error: '启用 apyUSD 护栏时，最高买价与最低卖价均须非零（0.10–3.00 / 3.50）；如需禁用请将两者均设为 0 并关闭 apyUSD 卖单开关',
      };
    }
    if (allowSecSell && secSellRaw <= secBuyRaw) {
      return { ok: false, error: '开启 apyUSD 卖单时静态最低卖价须严格高于最高买价' };
    }
    const feeUnits = parseFinite(draft.maxProtocolFeeUnits ?? '100', 0, VAULT_BOUNDS.maxProtocolFeeUnits, 'Kyber 最高协议费率(units/100k)', true);
    if (!feeUnits.ok) return feeUnits;
    return {
      ok: true,
      guardConfig: {
        maxBuyPrice: maxBuyPrice.value,
        minSellPrice: minSellPrice.value,
        maxOrderDuration: maxOrderDuration.value,
        allowSellOrders: draft.allowSellOrders,
        secondaryMaxBuyPrice: secBuy.value,
        secondaryMinSellPrice: secSell.value,
        allowSecondarySellOrders: allowSecSell,
        maxProtocolFeeUnits: feeUnits.value,
      },
    };
  }

  return {
    ok: true,
    guardConfig: {
      maxBuyPrice: maxBuyPrice.value,
      minSellPrice: minSellPrice.value,
      maxOrderDuration: maxOrderDuration.value,
      allowSellOrders: draft.allowSellOrders,
    },
  };
}

export type VaultOwnerActionId =
  | 'approveRelayer'
  | 'approveSpender'
  | 'revokeRelayerApprovals'
  | 'revokeAllSpenderApprovals'
  | 'advanceProtocolNonce'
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
  { id: 'approveRelayer', label: 'approveRelayer · 有界授权 GPv2VaultRelayer', hint: '授权 USDC、apxUSD 或 apyUSD 给官方 Relayer（0 = 撤销）' },
  { id: 'approveSpender', label: 'approveSpender · v3 有界授权指定协议（CoW / Kyber DSLO）', hint: 'v3 金库按指定 spender 授权 USDC / apxUSD / apyUSD（0 = 撤销）' },
  { id: 'revokeRelayerApprovals', label: 'revokeRelayerApprovals · 一键撤销全部 Relayer 授权', hint: '归零对 CoW Relayer 的全部代币授权' },
  { id: 'revokeAllSpenderApprovals', label: 'revokeAllSpenderApprovals · v3 一键撤销 CoW + Kyber 全部授权', hint: 'v3 金库同时归零对 CoW Relayer 与 KyberSwap DSLO 的全部代币授权' },
  { id: 'advanceProtocolNonce', label: 'advanceProtocolNonce · v3 递增 Kyber protocolNonce 硬撤单', hint: 'O(1) 即时作废当前金库全部在途 KyberSwap DSLO 限价单' },
  { id: 'setGuardConfig', label: 'setGuardConfig · 修改链上静态护栏参数', hint: '设置静态最高买价、最低卖价、最长有效期与卖单开关（v3 含 apyUSD 与费率上限）' },
  { id: 'setOperator', label: 'setOperator · 更换或吊销 Operator 热钱包', hint: '传入零地址可立即吊销服务器代理签单权（并自动递增 orderEpoch）' },
  { id: 'pause', label: 'pause · 暂停金库全部签单', hint: '链上暂停 ERC-1271 签名并递增 orderEpoch（v3 同步递增 Kyber nonce），需 unpause 恢复' },
  { id: 'unpause', label: 'unpause · 解除金库链上锁定', hint: '仅 Owner 可解除 emergencyPause 或 pause（同时递增 orderEpoch）' },
  { id: 'bumpOrderEpoch', label: 'bumpOrderEpoch · 递增 orderEpoch 全撤 CoW', hint: 'O(1) 立即作废当前代次所有 CoW 挂单' },
  { id: 'withdrawToken', label: 'withdrawToken · 提取指定数额代币', hint: '按最小单位从金库转出 USDC/apxUSD/apyUSD 或任意代币' },
  { id: 'rescueERC20', label: 'rescueERC20 · 提取代币全部余额', hint: '将金库内该 ERC-20 全部余额转至接收地址' },
  { id: 'transferOwnership', label: 'transferOwnership · 两步移交 Owner', hint: '发起所有权转移（需新 Owner 调 acceptOwnership）' },
  { id: 'acceptOwnership', label: 'acceptOwnership · 新 Owner 接受所有权', hint: '由待接收的新冷钱包 Owner 地址签名执行' },
  { id: 'cancelOwnershipTransfer', label: 'cancelOwnershipTransfer · 取消移交 Owner', hint: '取消尚未接受的所有权转移' },
  { id: 'withdrawETH', label: 'withdrawETH · 提取误转入金库的 ETH', hint: '从金库合约提取意外滞留的原生 ETH（wei）' },
];

export type VaultApproveTokenSymbol = 'USDC' | 'apxUSD' | 'apyUSD';

export interface VaultOwnerCalldataDraft {
  action: VaultOwnerActionId;
  vaultAddress: string;
  newOperator: string;
  newOwner: string;
  spender?: string;
  token: VaultApproveTokenSymbol;
  approveAmount: string;
  tokenAddress: string;
  to: string;
  amountRaw: string;
  amountWei: string;
  guard: VaultGuardDraft;
}

export type VaultIntent =
  | { action: 'setGuardConfig'; vaultAddress: string; guardConfig: SerializedVaultGuardConfig; vaultVersion?: 2 | 3 }
  | { action: 'approveRelayer'; vaultAddress: string; token: VaultApproveTokenSymbol; amount: string; expectedAllowanceRaw: string }
  | { action: 'approveSpender'; vaultAddress: string; spender: string; token: VaultApproveTokenSymbol; amount: string; expectedAllowanceRaw: string }
  | { action: 'depositUsdc'; vaultAddress: string; amount: string }
  | { action: 'setOperator'; vaultAddress: string; newOperator: string }
  | { action: 'transferOwnership'; vaultAddress: string; newOwner: string }
  | { action: 'withdrawToken'; vaultAddress: string; tokenAddress: string; to: string; amountRaw: string }
  | { action: 'withdrawETH'; vaultAddress: string; to: string; amountWei: string }
  | { action: 'rescueERC20'; vaultAddress: string; tokenAddress: string; to: string }
  | {
    action:
      | 'revokeRelayerApprovals'
      | 'revokeAllSpenderApprovals'
      | 'advanceProtocolNonce'
      | 'pause'
      | 'unpause'
      | 'bumpOrderEpoch'
      | 'acceptOwnership'
      | 'cancelOwnershipTransfer';
    vaultAddress: string;
  };

type VaultRequestResult = { ok: true; body: VaultIntent } | { ok: false; error: string };

export function buildOwnerCalldataRequest(
  draft: VaultOwnerCalldataDraft,
  expectedAllowanceRaw: string | null = null,
): VaultRequestResult {
  const action = draft.action;
  const vaultAddress = draft.vaultAddress.trim();
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: '请填写有效的 Vault 金库合约地址' };
  }

  switch (action) {
    case 'approveRelayer':
      return buildQuickApproveRequest(vaultAddress, draft.token, draft.approveAmount, expectedAllowanceRaw);
    case 'approveSpender':
      return buildQuickApproveSpenderRequest(
        vaultAddress,
        draft.spender ?? KYBER_DSLO_CONTRACTS.protocol,
        draft.token,
        draft.approveAmount,
        expectedAllowanceRaw,
      );
    case 'revokeRelayerApprovals':
    case 'revokeAllSpenderApprovals':
    case 'advanceProtocolNonce':
    case 'pause':
    case 'unpause':
    case 'bumpOrderEpoch':
    case 'acceptOwnership':
    case 'cancelOwnershipTransfer':
      return { ok: true, body: { action, vaultAddress } };
    case 'setGuardConfig': {
      const guard = validateVaultGuardDraft(draft.guard);
      if (!guard.ok) return guard;
      return {
        ok: true,
        body: {
          action,
          vaultAddress,
          guardConfig: guard.guardConfig,
          ...(draft.guard.vaultVersion === 3 ? { vaultVersion: 3 as const } : {}),
        },
      };
    }
    case 'setOperator':
    case 'transferOwnership':
    case 'withdrawToken':
    case 'rescueERC20':
    case 'withdrawETH':
      return buildCommonVaultOwnerActionRequest(action, vaultAddress, draft, {
        operatorHint: '传入 0x000…0 可吊销热钱包权限',
        vaultName: ' Vault 金库合约地址',
        amountRawError: 'amountRaw 须为正整数最小单位且不超过 uint256 上限（如 USDC 为 6 位、apxUSD 为 18 位）',
        amountWeiError: 'amountWei 须为正整数 Wei 且不超过 uint256 上限',
      });
  }
}

export function formatOwnerCalldataPayloadJson(reply: VaultOwnerCalldataReply): string {
  return formatVaultCalldataPayloadJson(reply);
}

export function vaultGuardSummaryText(vault: ApyxOnchainVaultState | null | undefined): string {
  if (!vault) return '尚未读取链上护栏参数';
  const buyCap = vault.maxBuyPriceRaw ? `$${format1e8(vault.maxBuyPriceRaw, 8)}` : '—';
  const ttlCap = vault.maxOrderDuration !== null ? `${vault.maxOrderDuration}s` : '—';
  const sellInfo = vault.allowSellOrders
    ? `允许卖单(底价 $${format1e8(vault.minSellPriceRaw, 8)})`
    : '禁止卖单';
  const base = `静态买价≤${buyCap} · TTL≤${ttlCap} · ${sellInfo} · Epoch ${vault.orderEpoch ?? '—'}`;
  if (vault.vaultVersion !== 3) return base;
  const secBuy = vault.secondaryMaxBuyPriceRaw && BigInt(vault.secondaryMaxBuyPriceRaw) > 0n
    ? ` · apy买价≤$${format1e8(vault.secondaryMaxBuyPriceRaw, 4)}`
    : '';
  const feeCap = vault.maxProtocolFeeUnits !== null && vault.maxProtocolFeeUnits !== undefined
    ? ` · Kyber费≤${(vault.maxProtocolFeeUnits / 1000).toFixed(2)}%`
    : '';
  const pNonce = vault.protocolNonce !== null && vault.protocolNonce !== undefined ? ` · KyberNonce ${vault.protocolNonce}` : '';
  return `[v3] ${base}${secBuy}${feeCap}${pNonce}`;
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

/** 入金、扩大授权与实盘共享同一组代码指纹、协议/域及角色核验。 */
export function vaultFundingBlocker(w: ApyxExecStateView['wallet']): string | null {
  const v = w.vault;
  if (!w.configured || w.mode !== 'vault' || !v || !w.onchain || w.error || w.onchainError) {
    return '尚未核实金库主网状态';
  }
  if (v.codeHashMismatch) return '金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致';
  if (v.codeMissing) return '金库地址未检测到已部署合约代码';
  if (v.stateReadUnauthorized) return '金库拒绝当前 Operator 读取 getState()（可能已被撤销权限）';
  if (v.codeVerified !== true || v.error) return v.error ?? '金库合约字节码指纹未通过核验';
  if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) {
    return '金库链上协议地址、USDC/apxUSD 币对或自定义 EIP-712 域分隔符与预期不一致';
  }
  const vaultAddress = w.vaultAddress?.toLowerCase();
  if (!vaultAddress || !isNonZeroEthAddress(vaultAddress) || v.vaultAddress.toLowerCase() !== vaultAddress
    || w.tradingAddress?.toLowerCase() !== vaultAddress || w.onchain.address.toLowerCase() !== vaultAddress || w.onchain.chainId !== 1) {
    return '资金地址与当前主网金库不一致';
  }
  if (!w.expectedCodeHash || v.expectedCodeHash.toLowerCase() !== w.expectedCodeHash.toLowerCase()) {
    return '金库预期代码指纹配置不一致';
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
  const minTierUsdcRaw = decimalToScaledBigInt(minTierUsdc, 6);

  if (w.mode === 'vault') {
    if (!w.vaultAddress) return '缺少 Vault 金库合约地址';
    if (!w.operatorAddress) return '缺少 Operator 代理热钱包地址';
    const v = w.vault;
    if (!v) return '尚未读到通用金库合约链上状态';
    const fundingError = vaultFundingBlocker(w);
    if (fundingError) return fundingError;
    if (v.paused !== false) return '金库当前处于链上锁定状态（paused=true），需冷钱包 Owner 执行 unpause';
    if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) return '金库 orderEpoch 无效（须 > 0）';
    if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) return '金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单';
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
      const minEthWei = decimalToScaledBigInt(state.config.minEthGas, 18);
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
      const minEthWei = decimalToScaledBigInt(state.config.minEthGas, 18);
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
  const apyTiers = state.config.apyUsdEnabled
    ? state.config.apyUsdTiers.filter(t => t.enabled).map(t => `-${t.discountPct}% / $${t.amountUsdc}`).join('，')
    : '';
  const channelLine = state.config.kyberEnabled
    ? `挂单通道：CoW Swap (${100 - state.config.kyberSharePct}%) + KyberSwap DSLO (${state.config.kyberSharePct}%) 并行`
    : '挂单通道：仅 CoW Swap';
  const apyLine = state.config.apyUsdEnabled && apyTiers
    ? `apyUSD/USDC 档位：${apyTiers}（按 ERC-4626 含息全价锚定）`
    : null;
  const w = state.wallet;
  if (w.mode === 'vault') {
    const v = w.vault;
    const pendingNote = v?.pendingOwner && !isZeroEthAddress(v.pendingOwner)
      ? `（待接收移交：${v.pendingOwner}）`
      : '';
    return [
      `确认启动以太坊主网${state.config.kyberEnabled ? ' CoW Swap + KyberSwap DSLO ' : ' CoW Swap '}实盘挂单（ERC-1271 代理金库）与 Binance STRCUSDT 自动对冲？`,
      `Vault 金库地址：${w.vaultAddress ?? w.address ?? '未配置'}`,
      `冷钱包 Owner：${v?.owner ?? '未知'}${pendingNote}`,
      `代理 Operator：${w.operatorAddress ?? '未配置'}（节点：${w.rpcHost}）`,
      `对冲账户：Binance #${state.binance.accountId ?? '未配置'}（${state.binance.accountMode ?? '-'}，对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`,
      channelLine,
      `链上护栏摘要：${vaultGuardSummaryText(v)}`,
      `apxUSD 档位：${tiers}；总仓位上限：$${state.config.maxTotalUsdc} USDC；挂单 TTL：${state.config.orderTtlSec}s`,
      apyLine,
      `熔断：CR 跌破 ${state.config.minCappedCr} 或日亏 $${state.config.maxDailyLossUsd} 停机`,
      state.haltReason ? `上次停机原因：${state.haltReason}` : null,
    ].filter(Boolean).join('\n');
  }
  return [
    '确认启动以太坊主网 CoW Swap 实盘挂单与 Binance STRCUSDT 自动对冲？',
    `热钱包：${w.address ?? '未配置'}（节点：${w.rpcHost}）`,
    `对冲账户：Binance #${state.binance.accountId ?? '未配置'}（${state.binance.accountMode ?? '-'}，对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`,
    `apxUSD 档位：${tiers}；总仓位上限：$${state.config.maxTotalUsdc} USDC；挂单 TTL：${state.config.orderTtlSec}s`,
    apyLine,
    `熔断：CR 跌破 ${state.config.minCappedCr} 或日亏 $${state.config.maxDailyLossUsd} 停机`,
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

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** 在浏览器本地使用加密安全随机源生成新的 secp256k1 私钥（供循环贷等需要零提币 Operator 热钱包的模块复用）。 */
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
  throw new Error('未能生成有效的以太坊私钥，请重试');
}

export function buildQuickDepositRequest(
  vaultAddress: string,
  amount: string,
): VaultRequestResult {
  return buildVaultQuickDepositRequest({
    vaultAddress,
    vaultMissingError: '缺少有效的金库地址',
    action: 'depositUsdc',
    amount,
    decimals: APYX_DECIMALS.usdc,
    label: '转入 USDC 数量',
    maxTokens: VAULT_BOUNDS.maxRelayerApproveTokens,
  });
}

export function buildQuickApproveRequest(
  vaultAddress: string,
  token: VaultApproveTokenSymbol,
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

export function buildQuickApproveSpenderRequest(
  vaultAddress: string,
  spender: string,
  token: VaultApproveTokenSymbol,
  amount: string,
  expectedAllowanceRaw: string | null,
): VaultRequestResult {
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: '缺少有效的金库地址' };
  const sp = spender.trim().toLowerCase();
  if (sp !== COW_CONTRACTS.vaultRelayer.toLowerCase() && sp !== KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
    return { ok: false, error: 'v3 金库仅允许向官方 GPv2VaultRelayer 或 KyberSwap DSLO 合约授权' };
  }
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
    body: { action: 'approveSpender', vaultAddress: vaultAddress.trim(), spender: spender.trim(), token, amount: amount.trim(), expectedAllowanceRaw: previous },
  };
}

export type QuickWithdrawAsset = 'USDC' | 'apxUSD' | 'apyUSD' | 'ETH';

export function buildQuickWithdrawRequest(input: {
  vaultAddress: string;
  asset: QuickWithdrawAsset;
  withdrawAll: boolean;
  amount: string;
  to: string;
  vaultEthWei?: string | null;
}): VaultRequestResult {
  return buildVaultQuickWithdrawRequest({
    ...input,
    vaultMissingError: '缺少有效的金库地址',
  });
}

/** 生成标准 Safe Transaction Builder v1.0 JSON（可直接导入 app.safe.global 批量签发，无需逐字段复制）。 */
export function buildSafeTxBuilderJson(
  reply: VaultOwnerCalldataReply,
  options: { createdAt?: number } = {},
): { ok: true; filename: string; json: string } | { ok: false; error: string } {
  return buildVaultSafeTxBuilderJson(reply, {
    createdAt: options.createdAt,
    missingToError: 'Safe Transaction Builder 不支持直接导入 to = null 的合约部署交易',
  });
}

export interface VaultChecklistStep {
  id: 'contract' | 'deposit' | 'approve' | 'kyber-approve';
  title: string;
  done: boolean;
  detail: string;
}

export interface VaultReadyChecklist {
  allDone: boolean;
  minTierUsdc: number;
  steps: readonly VaultChecklistStep[];
}

function splitTierUsdcForUi(amountUsdc: number, cfg: ApyxExecConfig): { cowUsdc: number; kyberUsdc: number } {
  if (!cfg.kyberEnabled || cfg.kyberSharePct <= 0) return { cowUsdc: amountUsdc, kyberUsdc: 0 };
  if (cfg.kyberSharePct >= 100) return { cowUsdc: 0, kyberUsdc: amountUsdc };
  const kyberUsdc = roundDecimalHalfUp(amountUsdc * (cfg.kyberSharePct / 100), 2);
  return { cowUsdc: Math.max(0, roundDecimalHalfUp(amountUsdc - kyberUsdc, 2)), kyberUsdc };
}

export function vaultReadyChecklist(state: ApyxExecStateView, localBlocker: string | null = null): VaultReadyChecklist {
  const enabledTiers = [
    ...state.config.tiers.filter(t => t.enabled),
    ...(state.config.apyUsdEnabled ? state.config.apyUsdTiers.filter(t => t.enabled) : []),
  ];
  const minTierUsdc = enabledTiers.length > 0 ? Math.min(...enabledTiers.map(t => t.amountUsdc)) : 500;
  const minCowUsdc = Math.min(
    ...enabledTiers.map(t => splitTierUsdcForUi(t.amountUsdc, state.config).cowUsdc).filter(x => x > 0),
    Infinity,
  );
  const minKyberUsdc = Math.min(
    ...enabledTiers.map(t => splitTierUsdcForUi(t.amountUsdc, state.config).kyberUsdc).filter(x => x > 0),
    Infinity,
  );
  const minTierRaw = decimalToScaledBigInt(minTierUsdc, 6);
  const minCowRaw = Number.isFinite(minCowUsdc) ? decimalToScaledBigInt(minCowUsdc, 6) : 0n;
  const minKyberRaw = Number.isFinite(minKyberUsdc) ? decimalToScaledBigInt(minKyberUsdc, 6) : 0n;
  const v = state.wallet.vault;
  const oc = state.wallet.onchain;

  const fundingError = localBlocker ?? vaultFundingBlocker(state.wallet);
  const v3Required = state.config.kyberEnabled || state.config.apyUsdEnabled;
  const v3Ready = !v3Required
    || (v?.vaultVersion === 3
      && (!state.config.kyberEnabled || Boolean(v.kyberProtocolMatches))
      && (!state.config.apyUsdEnabled || (Boolean(v.secondaryBaseMatches) && Boolean(v.secondaryMaxBuyPriceRaw && BigInt(v.secondaryMaxBuyPriceRaw) > 0n))));
  const contractOk = !fundingError && v?.paused === false && v?.orderEpoch !== null && BigInt(v.orderEpoch) > 0n && v3Ready;
  const contractDetail = fundingError ?? (
    !v3Ready
      ? '已启用 KyberSwap DSLO 或 apyUSD 接针，需绑定已配置对应协议与护栏的 v3 金库'
      : contractOk
        ? '代码指纹、协议/域分隔符与冷热角色均已核验'
        : '金库已锁定或尚未读到暂停/代次状态'
  );

  const usdcBalRaw = oc ? BigInt(oc.usdcBalanceRaw) : 0n;
  const depositOk = Boolean(oc && usdcBalRaw >= minTierRaw);
  const depositDetail = !oc
    ? '正在读取金库 USDC 余额…'
    : depositOk
      ? `当前余额 ${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC（满足最小单档 $${minTierUsdc}）`
      : fundingError ? '入金已关闭' : `当前余额 ${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC，请向金库转入至少 $${minTierUsdc} USDC`;

  const usdcAllowRaw = oc ? BigInt(oc.usdcAllowanceRaw) : 0n;
  const approveOk = !Number.isFinite(minCowUsdc) || Boolean(oc && usdcAllowRaw >= minCowRaw);
  const approveDetail = !Number.isFinite(minCowUsdc)
    ? '当前 CoW 份额为 0%，无需额外授权 CoW Relayer'
    : !oc
      ? '正在读取 CoW Relayer 授权额度…'
      : approveOk
        ? `当前已授权 ${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC 给 GPv2VaultRelayer`
        : fundingError ? '新增授权已关闭' : `当前已授权 ${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC，请由冷钱包授权至少 $${minCowUsdc.toFixed(2)} USDC`;

  const steps: VaultChecklistStep[] = [
    { id: 'contract', title: '1. 金库合约已部署并核验', done: contractOk, detail: contractDetail },
    { id: 'deposit', title: '2. 向金库转入交易 USDC', done: depositOk, detail: depositDetail },
    { id: 'approve', title: '3. Owner 授权 USDC 给 CoW', done: approveOk, detail: approveDetail },
  ];

  let kyberApproveOk = true;
  if (state.config.kyberEnabled && Number.isFinite(minKyberUsdc)) {
    const kyberAllowRaw = oc ? BigInt(oc.kyberUsdcAllowanceRaw ?? '0') : 0n;
    kyberApproveOk = Boolean(oc && kyberAllowRaw >= minKyberRaw);
    const kyberDetail = !oc
      ? '正在读取 KyberSwap DSLO 授权额度…'
      : kyberApproveOk
        ? `当前已授权 ${formatRawToken(oc.kyberUsdcAllowanceRaw ?? '0', APYX_DECIMALS.usdc, 2)} USDC 给 KyberSwap DSLO`
        : fundingError ? '新增授权已关闭' : `当前已授权 ${formatRawToken(oc.kyberUsdcAllowanceRaw ?? '0', APYX_DECIMALS.usdc, 2)} USDC，请由冷钱包通过 approveSpender 授权至少 $${minKyberUsdc.toFixed(2)} USDC`;
    steps.push({ id: 'kyber-approve', title: '4. Owner 授权 USDC 给 KyberSwap DSLO', done: kyberApproveOk, detail: kyberDetail });
  }

  return {
    allDone: contractOk && depositOk && approveOk && kyberApproveOk,
    minTierUsdc,
    steps,
  };
}

export const etherscanAddressUrl = (addr: string): string => `https://etherscan.io/address/${addr}`;
export const etherscanTxUrl = (hash: string): string => `https://etherscan.io/tx/${hash}`;
