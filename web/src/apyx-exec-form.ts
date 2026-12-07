// Apyx CoW Swap 执行与对冲前端无 DOM 表单校验、确认文案、Vault Calldata 校验与格式化（供页面与单元测试共用）。
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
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
export const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
export const EMPTY_BYTECODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
export const VAULT_MAX_INVALIDATE_BATCH = 50;

// 与 src/apyx/vault-codec.ts 护栏硬边界保持一致（纯常数，零字节码）
export const VAULT_BOUNDS = {
  minPrice: 0.1,
  maxBuyPrice: 1.05,
  maxSellPrice: 1.2,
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

export function isValidExpectedCodeHashInput(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(lower) && lower !== ZERO_BYTES32 && lower !== EMPTY_BYTECODE_HASH;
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

const UINT256_MAX = (1n << 256n) - 1n;

const SENSITIVE_KEY_TOKENS = [
  'privatekey',
  'private_key',
  'private-key',
  'privkey',
  'priv_key',
  'priv-key',
  'secretkey',
  'secret_key',
  'secret-key',
  'mnemonic',
  'seedphrase',
  'seed_phrase',
  'seed-phrase',
  'ciphertext',
] as const;

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function containsSensitiveKey(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 16) return true;
  if (Array.isArray(value)) return value.some(item => containsSensitiveKey(item, depth + 1));
  const record = value as Record<string, unknown>;
  for (const k of Object.getOwnPropertyNames(record)) {
    const lk = k.toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(lk) || SENSITIVE_KEY_TOKENS.some(token => lk.includes(token))) {
      return true;
    }
    if (containsSensitiveKey(record[k], depth + 1)) return true;
  }
  return false;
}

/** 解析私有合约仓导出的 CowSignerVault profile.json（零私钥，自动校验主网链号、币对与指纹格式）。 */
export function parseVaultProfileJson(
  raw: string,
): { ok: true; profile: ParsedCowVaultProfile } | { ok: false; error: string } {
  if (raw.length > 64 * 1024) {
    return { ok: false, error: 'profile.json 内容过大（上限 64 KB）' };
  }
  const text = raw.trim();
  if (!text) return { ok: false, error: '请先粘贴或选择 profile.json 内容' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'profile.json 不是合法的 JSON 格式' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'profile.json 根节点须为 JSON 对象' };
  }
  if (containsSensitiveKey(parsed)) {
    return { ok: false, error: '安全拦截：profile.json 不得包含私钥、助记词、Keystore 密文或超深嵌套结构' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, error: '不支持的 profile.json schemaVersion（当前仅支持 1）' };
  }
  if (obj.contractType !== 'CowSignerVault') {
    return { ok: false, error: 'profile.json 的 contractType 须为 CowSignerVault' };
  }
  if (obj.chainId !== 1) {
    return { ok: false, error: 'profile.json 的 chainId 须为 1（以太坊主网）' };
  }
  const vaultAddress = typeof obj.vaultAddress === 'string' ? obj.vaultAddress.trim() : '';
  if (!isNonZeroEthAddress(vaultAddress)) {
    return { ok: false, error: 'profile.json 缺少有效的非零 vaultAddress' };
  }
  const expectedCodeHash = typeof obj.expectedCodeHash === 'string' ? obj.expectedCodeHash.trim().toLowerCase() : '';
  if (!isValidExpectedCodeHashInput(expectedCodeHash)) {
    return { ok: false, error: 'profile.json 缺少有效的 expectedCodeHash（不能为零哈希或空字节码哈希）' };
  }
  const domainName = typeof obj.domainName === 'string' ? obj.domainName.trim() : '';
  if (!isValidVaultDomainNameInput(domainName)) {
    return { ok: false, error: 'profile.json 的 domainName 无效（须为 1–64 位可见字符）' };
  }
  const domainVersion = typeof obj.domainVersion === 'string' ? obj.domainVersion.trim() : '';
  if (!isValidVaultDomainVersionInput(domainVersion)) {
    return { ok: false, error: 'profile.json 的 domainVersion 无效（须为 1–32 位可见字符）' };
  }

  let owner: string | undefined;
  if (obj.owner !== undefined && obj.owner !== null && obj.owner !== '') {
    if (typeof obj.owner !== 'string' || !isNonZeroEthAddress(obj.owner)) {
      return { ok: false, error: 'profile.json 中的 owner 地址格式无效或为零地址' };
    }
    if (obj.owner.trim().toLowerCase() === vaultAddress.toLowerCase()) {
      return { ok: false, error: 'profile.json 中的 owner 不能等于 vaultAddress' };
    }
    owner = obj.owner.trim();
  }

  let operator: string | undefined;
  if (obj.operator !== undefined && obj.operator !== null && obj.operator !== '') {
    if (typeof obj.operator !== 'string' || !isEthAddress(obj.operator)) {
      return { ok: false, error: 'profile.json 中的 operator 地址格式无效' };
    }
    const cleanOp = obj.operator.trim();
    if (cleanOp.toLowerCase() === vaultAddress.toLowerCase()) {
      return { ok: false, error: 'profile.json 中的 operator 不能等于 vaultAddress' };
    }
    if (owner && !isZeroEthAddress(cleanOp) && cleanOp.toLowerCase() === owner.toLowerCase()) {
      return { ok: false, error: 'profile.json 中的 operator 与 owner 不能相同（违反冷热分权）' };
    }
    operator = cleanOp;
  }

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
      ...(owner ? { owner } : {}),
      ...(operator ? { operator } : {}),
    },
  };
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
  const effectiveMax = bounds?.maxRaw !== undefined && bounds.maxRaw < UINT256_MAX ? bounds.maxRaw : UINT256_MAX;
  if (scaled > effectiveMax) {
    return { ok: false, error: `${label} 超过允许上限` };
  }
  return { ok: true, value: scaled.toString() };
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
  if (rpc) {
    if (!/^https?:\/\/[^\s@]+$/i.test(rpc)) {
      return { ok: false, error: '以太坊主网 RPC 须为 http(s):// 地址，且不能含内联账号密码' };
    }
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
}

export const DEFAULT_VAULT_GUARD_DRAFT: VaultGuardDraft = {
  maxBuyPrice: '0.92',
  minSellPrice: '0.94',
  maxOrderDuration: '600',
  allowSellOrders: false,
};

export function guardDraftFromVaultState(vault: ApyxOnchainVaultState | SerializedVaultGuardConfig | null | undefined): VaultGuardDraft {
  if (!vault) return { ...DEFAULT_VAULT_GUARD_DRAFT };
  const buyRaw = 'maxBuyPriceRaw' in vault ? vault.maxBuyPriceRaw : vault.maxBuyPrice;
  const sellRaw = 'minSellPriceRaw' in vault ? vault.minSellPriceRaw : vault.minSellPrice;
  return {
    maxBuyPrice: buyRaw ? format1e8(buyRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.maxBuyPrice,
    minSellPrice: sellRaw ? format1e8(sellRaw, 8) : DEFAULT_VAULT_GUARD_DRAFT.minSellPrice,
    maxOrderDuration: vault.maxOrderDuration !== null ? String(vault.maxOrderDuration) : DEFAULT_VAULT_GUARD_DRAFT.maxOrderDuration,
    allowSellOrders: vault.allowSellOrders ?? DEFAULT_VAULT_GUARD_DRAFT.allowSellOrders,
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
  { id: 'approveRelayer', label: 'approveRelayer · 有界授权 GPv2VaultRelayer', hint: '授权 USDC 或 apxUSD 给官方 Relayer（0 = 撤销）' },
  { id: 'revokeRelayerApprovals', label: 'revokeRelayerApprovals · 一键撤销全部 Relayer 授权', hint: '同时归零 USDC 与 apxUSD 授权' },
  { id: 'setGuardConfig', label: 'setGuardConfig · 修改链上静态护栏参数', hint: '设置静态最高买价、最低卖价、最长有效期与卖单开关' },
  { id: 'setOperator', label: 'setOperator · 更换或吊销 Operator 热钱包', hint: '传入零地址可立即吊销服务器代理签单权（并自动递增 orderEpoch）' },
  { id: 'pause', label: 'pause · 暂停金库全部 CoW 签单', hint: '链上暂停 ERC-1271 签名并递增 orderEpoch，需 unpause 恢复' },
  { id: 'unpause', label: 'unpause · 解除金库链上锁定', hint: '仅 Owner 可解除 emergencyPause 或 pause（同时递增 orderEpoch）' },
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
      if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n || BigInt(raw) > UINT256_MAX) {
        return { ok: false, error: 'amountRaw 须为正整数最小单位且不超过 uint256 上限（如 USDC 为 6 位、apxUSD 为 18 位）' };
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
      if (!/^\d+$/.test(wei) || BigInt(wei) <= 0n || BigInt(wei) > UINT256_MAX) {
        return { ok: false, error: 'amountWei 须为正整数 Wei 且不超过 uint256 上限' };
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
  const buyCap = vault.maxBuyPriceRaw ? `$${format1e8(vault.maxBuyPriceRaw, 8)}` : '—';
  const ttlCap = vault.maxOrderDuration !== null ? `${vault.maxOrderDuration}s` : '—';
  const sellInfo = vault.allowSellOrders
    ? `允许卖单(底价 $${format1e8(vault.minSellPriceRaw, 8)})`
    : '禁止卖单';
  return `静态买价≤${buyCap} · TTL≤${ttlCap} · ${sellInfo} · Epoch ${vault.orderEpoch ?? '—'}`;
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
  const minTierUsdcRaw = BigInt(Math.round(minTierUsdc * 1e6));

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
      if (wei > UINT256_MAX) return { ok: false, error: '金库 ETH 余额超过 uint256 上限' };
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
      error: 'Safe Transaction Builder 不支持直接导入 to = null 的合约部署交易',
    };
  }
  const neutralMethod = reply.method.replace(/^[a-zA-Z0-9_]+\.transfer\(/, 'ERC20.transfer(');
  const safeSlug = reply.action.replace(/[^a-zA-Z0-9_-]/g, '-');
  const payload = {
    version: '1.0',
    chainId: '1',
    createdAt: options.createdAt ?? Date.now(),
    meta: {
      name: `Vault · ${reply.action}`,
      description: `Contract call ${reply.action} (${neutralMethod}) to ${reply.to}`,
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
    filename: `vault-${safeSlug}-safe.json`,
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
  const contractOk = !fundingError && v?.paused === false && v?.orderEpoch !== null && BigInt(v.orderEpoch) > 0n;
  const contractDetail = fundingError ?? (contractOk ? '代码指纹、协议/域分隔符与冷热角色均已核验' : '金库已锁定或尚未读到暂停/代次状态');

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
