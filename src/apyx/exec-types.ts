// Apyx CoW Swap 动态限价单 + Binance STRCUSDT 自动对冲共享类型、配置校验与精确 BigInt 定价数学（docs/apyx.md 第 6 节）。
// 严守 L208：所有链上原始数量、价格限价与 Binance 对冲量均以 BigInt/精确十进制计算，避免浮点舍入导致成交越界。
import { accountKey, ContractError, type AccountBinding } from '../contracts.ts';
import { decimal, floorToStep, fromUnits, units } from '../decimal.ts';
import { APYX_DECIMALS, APYX_REFERENCE } from './contracts.ts';
import type { StrcRefSource, StrcVenueQuote } from './model.ts';

export type ApyxExecMode = 'observe' | 'live';
export type ApyxExecStatus = 'stopped' | 'running' | 'paused' | 'halted';
export type ApyxOrderVenue = 'cow' | 'kyber';
export type ApyxBaseAsset = 'apxUSD' | 'apyUSD';

/** v0.210.0 新增配置键（回滚脚本用于无损回退至 v0.209.2）。 */
export const APYX_EXEC_V0210_ONLY_KEYS = [
  'kyberEnabled',
  'kyberSharePct',
  'kyberProvisionalHedgeEnabled',
  'maxUnhedgedDustUsd',
  'apyUsdEnabled',
  'apyUsdTiers',
] as const;

export interface ApyxTierConfig {
  /** 相对保守定价锚的折价百分比（硬约束 >= 8.0%，最高 50.0%）。 */
  discountPct: number;
  /** 单档挂单金额（USDC，如 500、1000、1500）。 */
  amountUsdc: number;
  enabled: boolean;
}

export interface ApyxExecConfig {
  tiers: ApyxTierConfig[];
  /** 总在途买单 + 持有 apxUSD 成本名义硬上限（USDC）。 */
  maxTotalUsdc: number;
  /** CoW 限价单有效期（秒，120–300）。 */
  orderTtlSec: number;
  /** 距到期提前接力重挂时间（秒，10–120，须 < orderTtlSec - 30；到期前先挂新单实现 0 空档）。 */
  refreshLeadSec: number;
  /** 保守锚变动超过该 bps 时主动撤单并重挂（10–500）。 */
  repriceThresholdBps: number;
  /** Binance STRCUSDT 对冲比率（0.50–1.00，默认 0.80 对应 Apyx ~20% 现金缓冲）。 */
  hedgeRatio: number;
  /** 第 1 轮 IOC 限价对冲允许滑点（bps）。 */
  hedgeSlip1Bps: number;
  /** 第 2 轮 IOC 限价对冲允许滑点（bps）。 */
  hedgeSlip2Bps: number;
  /** 前两轮 IOC 未全成时是否启用市价兜底。 */
  hedgeMarketFallback: boolean;
  /** 允许市价兜底的 Binance STRCUSDT 盘口点差上限（bps）。 */
  hedgeMaxSpreadBps: number;
  /** 回归卖出退出目标比率 apxUSD / 锚（如 0.975）。 */
  exitTargetRatio: number;
  /** 退出 CoW 卖单相对 Curve 卖价的让利（bps，促进 Solver 快速撮合）。 */
  exitDiscountBps: number;
  /** 最长持仓时长（小时，超期自动触发回归/退出流程）。 */
  maxHoldHours: number;
  /**
   * 原 STRC 1 分钟急跌撤单阈值（%）。引擎不再读取，STRC 下跌由定价锚与改价作废处理；
   * v0.233.0 及更早版本校验时必填，继续校验并持久化以便直接回滚。
   */
  strcDrop1mPct: number;
  /** 原 STRC 5 分钟急跌撤单阈值（%）。引擎不再读取，仅为回滚兼容保留（见 strcDrop1mPct）。 */
  strcDrop5mPct: number;
  /** 原 STRC 急跌熔断冷却秒数。引擎不再读取，仅为回滚兼容保留（见 strcDrop1mPct）。 */
  strcCooldownSec: number;
  /** Chainlink Capped CR 单轮下移停机熔断阈值（%）。 */
  crDropStepPct: number;
  /** Chainlink Capped CR 绝对下限（跌破立即停机全撤）。 */
  minCappedCr: number;
  /** 主网 RPC 快照最大允许陈旧秒数。 */
  maxRpcStaleSec: number;
  /** Binance STRCUSDT 报价最大允许陈旧秒数。 */
  maxStrcStaleSec: number;
  /** 单日已实现亏损硬熔断上限（USD）。 */
  maxDailyLossUsd: number;
  /** 热钱包 ETH 余额最低警戒线（ETH）。 */
  minEthGas: number;
  /** 是否启用 KyberSwap DSLO 并行限价单接针通道（需 v3 金库支持）。 */
  kyberEnabled: boolean;
  /** 启用 KyberSwap 通道时分配给 Kyber 的单档金额占比（%，0–100；0=纯 CoW，100=纯 Kyber）。 */
  kyberSharePct: number;
  /** 是否对 Kyber 部分/全成启用 2 确认快轨预对冲（重组时自动 reduceOnly 回滚）。 */
  kyberProvisionalHedgeEnabled: boolean;
  /** Kyber 未对冲碎单累计名义上限（USD，1–200；超限暂停新挂 Kyber 买单）。 */
  maxUnhedgedDustUsd: number;
  /** 是否同步启用 apyUSD/USDC 接针（按 ERC-4626 full NAV 定价与 vaultRate 缩放对冲，需 v3 金库配置 secondaryBaseToken）。 */
  apyUsdEnabled: boolean;
  /** apyUSD/USDC 挂单档位配置（相对 apyFullNavUsd = anchorCr * apyVaultRate 的折价）。 */
  apyUsdTiers: ApyxTierConfig[];
}

export const APYX_MIN_DISCOUNT_PCT = 8.0;
export const APYX_MAX_DISCOUNT_PCT = 50.0;
export const APYX_MAX_TIERS = 5;
/** P0-5：链上 Capped CR 绝对陈旧上限（7 天，即使 STRC 永续新鲜也不得无限外推）。 */
export const APYX_MAX_CAPPED_CR_STALE_MS = 7 * 24 * 3_600_000;
/** P0-5：Chainlink STRC/USD 晚于 Capped CR 更新超过 5 分钟视为异步错位，防 β 保护归零。 */
export const APYX_ORACLE_SKEW_THRESHOLD_MS = 5 * 60_000;
/** 红线 #1：Vault 模式分级改价急跌作废阈值（80–150 bps 走短 validTo=120s 0 Gas 自然接力，>=150 bps 才链上作废）。 */
export const APYX_VAULT_URGENT_REPRICE_BPS = 150;
export const APYX_SHORT_TTL_SEC = 120;
/** P2-3：runtime_intent 最大允许停机自恢复窗口（30 分钟）与滑动窗口崩溃自启次数上限。 */
export const APYX_RUNTIME_INTENT_MAX_DOWNTIME_MS = 30 * 60_000;
export const APYX_CRASH_RESUME_WINDOW_MS = 30 * 60_000;
export const APYX_CRASH_RESUME_MAX_COUNT = 5;
/** STRC 永续年化资金费率开仓门禁：取 Hyperliquid 与 Binance 绝对值较小值，<= 200% 即放行（单所缺失退化至余所，双所皆缺失 fail-closed）。 */
export const APYX_MAX_ABS_FUNDING_ANNUALIZED = 2.0;
export const APYX_FUNDING_STALE_MS = 300_000;
export const APYX_FUNDING_MAX_FUTURE_MS = 30_000;
/**
 * P0-5：协议基本面熔断默认阈值（apyVaultRate 回撤 > 1 bps 停机、apxTotalSupply 单窗增发 >= 25% 停机、apyToVault < 0.75 冻买）。
 * 汇率回撤与 apyToVault 两条只在开启 apyUSD 交易时生效，增发停机始终生效。
 */
export const APYX_MAX_VAULT_RATE_DRAWDOWN_BPS = 1.0;
export const APYX_MAX_SUPPLY_SPIKE_PCT = 25.0;
export const APYX_SUPPLY_BASELINE_TTL_MS = 24 * 3_600_000;
export const APYX_MIN_APY_TO_VAULT_RATIO = 0.75;

export const DEFAULT_APYX_EXEC_CONFIG: ApyxExecConfig = {
  tiers: [
    { discountPct: 8.0, amountUsdc: 500, enabled: true },
    { discountPct: 10.0, amountUsdc: 1000, enabled: true },
    { discountPct: 12.0, amountUsdc: 1500, enabled: true },
  ],
  maxTotalUsdc: 3000,
  orderTtlSec: 180,
  refreshLeadSec: 30,
  repriceThresholdBps: 80,
  hedgeRatio: 0.8,
  hedgeSlip1Bps: 50,
  hedgeSlip2Bps: 120,
  hedgeMarketFallback: true,
  hedgeMaxSpreadBps: 250,
  exitTargetRatio: 0.975,
  exitDiscountBps: 15,
  maxHoldHours: 168,
  strcDrop1mPct: 6.0,
  strcDrop5mPct: 12.0,
  strcCooldownSec: 60,
  crDropStepPct: 10.0,
  minCappedCr: 0.2,
  maxRpcStaleSec: 45,
  maxStrcStaleSec: 20,
  maxDailyLossUsd: 500,
  minEthGas: 0.008,
  kyberEnabled: false,
  kyberSharePct: 50,
  kyberProvisionalHedgeEnabled: true,
  maxUnhedgedDustUsd: 20,
  apyUsdEnabled: false,
  apyUsdTiers: [
    { discountPct: 8.0, amountUsdc: 500, enabled: true },
    { discountPct: 10.0, amountUsdc: 1000, enabled: true },
    { discountPct: 12.0, amountUsdc: 1500, enabled: true },
  ],
};

function finiteInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ContractError(400, 'invalid_config', `${label} 须介于 ${min} 与 ${max} 之间`);
  }
  return value;
}

function intInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ContractError(400, 'invalid_config', `${label} 须为介于 ${min} 与 ${max} 之间的整数`);
  }
  return value;
}

export function validateApyxExecConfig(raw: unknown): ApyxExecConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_config', '配置须为 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(Object.keys(DEFAULT_APYX_EXEC_CONFIG));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new ContractError(400, 'invalid_config', `未知配置字段：${key}`);
  }
  if (!Array.isArray(obj.tiers) || obj.tiers.length < 1 || obj.tiers.length > APYX_MAX_TIERS) {
    throw new ContractError(400, 'invalid_config', `挂单档位须包含 1–${APYX_MAX_TIERS} 档`);
  }
  const tiers: ApyxTierConfig[] = [];
  const seenDiscounts = new Set<string>();
  let enabledCount = 0;
  let minEnabledDiscount = Infinity;
  for (let i = 0; i < obj.tiers.length; i++) {
    const row = obj.tiers[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档格式无效`);
    }
    const rec = row as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (k !== 'discountPct' && k !== 'amountUsdc' && k !== 'enabled') {
        throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档包含未知字段：${k}`);
      }
    }
    const discountPct = Math.round(finiteInRange(rec.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `第 ${i + 1} 档脱锚折价(%)`) * 100) / 100;
    const amountUsdc = Math.round(finiteInRange(rec.amountUsdc, 50, 500_000, `第 ${i + 1} 档金额(USDC)`) * 100) / 100;
    if (typeof rec.enabled !== 'boolean') {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档 enabled 须为布尔值`);
    }
    const dk = discountPct.toFixed(2);
    if (seenDiscounts.has(dk)) {
      throw new ContractError(400, 'invalid_config', `档位折价 ${discountPct}% 重复`);
    }
    seenDiscounts.add(dk);
    if (rec.enabled) {
      enabledCount++;
      if (discountPct < minEnabledDiscount) minEnabledDiscount = discountPct;
    }
    tiers.push({ discountPct, amountUsdc, enabled: rec.enabled });
  }
  if (enabledCount === 0) {
    throw new ContractError(400, 'invalid_config', '至少须启用一个挂单档位');
  }
  tiers.sort((a, b) => a.discountPct - b.discountPct);

  const maxTotalUsdc = Math.round(finiteInRange(obj.maxTotalUsdc, 100, 1_000_000, '总仓位上限(USDC)') * 100) / 100;
  for (const tier of tiers) {
    if (tier.enabled && tier.amountUsdc > maxTotalUsdc) {
      throw new ContractError(400, 'invalid_config', `启用档位（-${tier.discountPct}%）单档金额 ${tier.amountUsdc} USDC 不能超过总上限 ${maxTotalUsdc} USDC`);
    }
  }
  const orderTtlSec = intInRange(obj.orderTtlSec, 120, 300, '挂单有效期(秒)');
  const refreshLeadSec = intInRange(obj.refreshLeadSec, 10, 120, '提前接力重挂秒数');
  if (refreshLeadSec >= orderTtlSec - 30) {
    throw new ContractError(400, 'invalid_config', '提前接力重挂秒数须至少比挂单有效期小 30 秒');
  }
  const repriceThresholdBps = intInRange(obj.repriceThresholdBps, 10, 500, '改价重挂阈值(bps)');
  const hedgeRatio = Math.round(finiteInRange(obj.hedgeRatio, 0.5, 1.0, 'STRC 对冲比率') * 1000) / 1000;
  const hedgeSlip1Bps = intInRange(obj.hedgeSlip1Bps, 5, 300, '首轮对冲滑点(bps)');
  const hedgeSlip2Bps = intInRange(obj.hedgeSlip2Bps, 10, 500, '二轮对冲滑点(bps)');
  if (hedgeSlip2Bps < hedgeSlip1Bps) {
    throw new ContractError(400, 'invalid_config', '二轮对冲滑点不能小于首轮滑点');
  }
  if (typeof obj.hedgeMarketFallback !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'hedgeMarketFallback 须为布尔值');
  }
  const hedgeMaxSpreadBps = intInRange(obj.hedgeMaxSpreadBps, 10, 500, '市价兜底点差上限(bps)');
  const exitTargetRatio = Math.round(finiteInRange(obj.exitTargetRatio, 0.85, 1.01, '回归退出目标比率') * 10000) / 10000;
  const shallowestBuyRatio = 1 - minEnabledDiscount / 100;
  if (exitTargetRatio <= shallowestBuyRatio + 0.01) {
    throw new ContractError(400, 'invalid_config', `回归退出目标比率（${exitTargetRatio}）须高于最浅买单比率（${shallowestBuyRatio.toFixed(4)}）至少 0.01`);
  }
  const exitDiscountBps = intInRange(obj.exitDiscountBps, 0, 200, '退出卖单让利(bps)');
  const maxHoldHours = intInRange(obj.maxHoldHours, 1, 720, '最长持仓小时数');
  const strcDrop1mPct = Math.round(finiteInRange(obj.strcDrop1mPct, 0.5, 20, 'STRC 1分钟急跌熔断(%)') * 100) / 100;
  const strcDrop5mPct = Math.round(finiteInRange(obj.strcDrop5mPct, 1.0, 30, 'STRC 5分钟急跌熔断(%)') * 100) / 100;
  if (strcDrop5mPct < strcDrop1mPct) {
    throw new ContractError(400, 'invalid_config', 'STRC 5分钟急跌阈值不能小于 1分钟阈值');
  }
  const strcCooldownSec = intInRange(obj.strcCooldownSec, 30, 3600, '急跌熔断冷却(秒)');
  const crDropStepPct = Math.round(finiteInRange(obj.crDropStepPct, 0.2, 20, 'CR 单轮下移熔断(%)') * 100) / 100;
  const minCappedCr = Math.round(finiteInRange(obj.minCappedCr, 0.1, 0.99, 'CR 绝对下限') * 10000) / 10000;
  const maxRpcStaleSec = intInRange(obj.maxRpcStaleSec, 15, 180, '主网 RPC 陈旧上限(秒)');
  const maxStrcStaleSec = intInRange(obj.maxStrcStaleSec, 5, 120, 'STRC 报价陈旧上限(秒)');
  const maxDailyLossUsd = Math.round(finiteInRange(obj.maxDailyLossUsd, 20, 100_000, '单日亏损硬熔断(USD)') * 100) / 100;
  // 允许配置 0（Vault 纯短有效期无 Gas 模式），默认仍为 0.008 ETH
  const minEthGas = Math.round(finiteInRange(obj.minEthGas, 0, 1.0, 'ETH Gas 警戒下限') * 10000) / 10000;

  // v0.210.0 并行通道与 apyUSD/USDC 双标的配置（向后兼容旧版持久化 JSON，缺省回退默认值）
  const kyberEnabled = obj.kyberEnabled === undefined ? DEFAULT_APYX_EXEC_CONFIG.kyberEnabled : obj.kyberEnabled;
  if (typeof kyberEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'kyberEnabled 须为布尔值');
  }
  const kyberSharePct = obj.kyberSharePct === undefined
    ? DEFAULT_APYX_EXEC_CONFIG.kyberSharePct
    : intInRange(obj.kyberSharePct, 0, 100, 'Kyber 通道配额比例(%)');
  const kyberProvisionalHedgeEnabled = obj.kyberProvisionalHedgeEnabled === undefined
    ? DEFAULT_APYX_EXEC_CONFIG.kyberProvisionalHedgeEnabled
    : obj.kyberProvisionalHedgeEnabled;
  if (typeof kyberProvisionalHedgeEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'kyberProvisionalHedgeEnabled 须为布尔值');
  }
  const maxUnhedgedDustUsd = obj.maxUnhedgedDustUsd === undefined
    ? DEFAULT_APYX_EXEC_CONFIG.maxUnhedgedDustUsd
    : Math.round(finiteInRange(obj.maxUnhedgedDustUsd, 1, 200, '未对冲碎单熔断上限(USD)') * 100) / 100;
  const apyUsdEnabled = obj.apyUsdEnabled === undefined ? DEFAULT_APYX_EXEC_CONFIG.apyUsdEnabled : obj.apyUsdEnabled;
  if (typeof apyUsdEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'apyUsdEnabled 须为布尔值');
  }
  const rawApyTiers = obj.apyUsdTiers === undefined ? DEFAULT_APYX_EXEC_CONFIG.apyUsdTiers : obj.apyUsdTiers;
  if (!Array.isArray(rawApyTiers) || rawApyTiers.length < 1 || rawApyTiers.length > APYX_MAX_TIERS) {
    throw new ContractError(400, 'invalid_config', `apyUSD 挂单档位须包含 1–${APYX_MAX_TIERS} 档`);
  }
  const apyUsdTiers: ApyxTierConfig[] = [];
  const seenApyDiscounts = new Set<string>();
  let apyEnabledCount = 0;
  let minApyEnabledDiscount = Infinity;
  for (let i = 0; i < rawApyTiers.length; i++) {
    const row = rawApyTiers[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new ContractError(400, 'invalid_config', `apyUSD 第 ${i + 1} 档格式无效`);
    }
    const rec = row as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (k !== 'discountPct' && k !== 'amountUsdc' && k !== 'enabled') {
        throw new ContractError(400, 'invalid_config', `apyUSD 第 ${i + 1} 档包含未知字段：${k}`);
      }
    }
    const discountPct = Math.round(finiteInRange(rec.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `apyUSD 第 ${i + 1} 档脱锚折价(%)`) * 100) / 100;
    const amountUsdc = Math.round(finiteInRange(rec.amountUsdc, 50, 500_000, `apyUSD 第 ${i + 1} 档金额(USDC)`) * 100) / 100;
    if (typeof rec.enabled !== 'boolean') {
      throw new ContractError(400, 'invalid_config', `apyUSD 第 ${i + 1} 档 enabled 须为布尔值`);
    }
    const dk = discountPct.toFixed(2);
    if (seenApyDiscounts.has(dk)) {
      throw new ContractError(400, 'invalid_config', `apyUSD 档位折价 ${discountPct}% 重复`);
    }
    seenApyDiscounts.add(dk);
    if (rec.enabled) {
      apyEnabledCount++;
      if (discountPct < minApyEnabledDiscount) minApyEnabledDiscount = discountPct;
    }
    apyUsdTiers.push({ discountPct, amountUsdc, enabled: rec.enabled });
  }
  apyUsdTiers.sort((a, b) => a.discountPct - b.discountPct);
  if (apyUsdEnabled) {
    if (apyEnabledCount === 0) {
      throw new ContractError(400, 'invalid_config', '启用 apyUSD/USDC 时至少须启用一个 apyUSD 挂单档位');
    }
    for (const tier of apyUsdTiers) {
      if (tier.enabled && tier.amountUsdc > maxTotalUsdc) {
        throw new ContractError(400, 'invalid_config', `apyUSD 启用档位（-${tier.discountPct}%）单档金额 ${tier.amountUsdc} USDC 不能超过总上限 ${maxTotalUsdc} USDC`);
      }
    }
    const shallowestApyBuyRatio = 1 - minApyEnabledDiscount / 100;
    if (exitTargetRatio <= shallowestApyBuyRatio + 0.01) {
      throw new ContractError(400, 'invalid_config', `回归退出目标比率（${exitTargetRatio}）须高于 apyUSD 最浅买单比率（${shallowestApyBuyRatio.toFixed(4)}）至少 0.01`);
    }
  }

  return {
    tiers,
    maxTotalUsdc,
    orderTtlSec,
    refreshLeadSec,
    repriceThresholdBps,
    hedgeRatio,
    hedgeSlip1Bps,
    hedgeSlip2Bps,
    hedgeMarketFallback: obj.hedgeMarketFallback,
    hedgeMaxSpreadBps,
    exitTargetRatio,
    exitDiscountBps,
    maxHoldHours,
    strcDrop1mPct,
    strcDrop5mPct,
    strcCooldownSec,
    crDropStepPct,
    minCappedCr,
    maxRpcStaleSec,
    maxStrcStaleSec,
    maxDailyLossUsd,
    minEthGas,
    kyberEnabled,
    kyberSharePct,
    kyberProvisionalHedgeEnabled,
    maxUnhedgedDustUsd,
    apyUsdEnabled,
    apyUsdTiers,
  };
}

/**
 * 定价锚可用的 STRC 基准价。现价取自 Binance 执行连接器盘口时，Hyperliquid K 线基准会把两个场所之间的价差
 * 乘以 β 带进锚；现价取自监控聚合快照时，K 线基准来源亦须与当前主场所一致，跨场所组合按缺基准处理（非休市退回 cappedCr，休市拒挂）。
 */
export function anchorStrcRef(
  protocol: { strcRefUsd: number | null; strcRefSource: StrcRefSource | null },
  liveFromBinanceConnector: boolean,
  livePrimaryVenue?: 'binance' | 'hyperliquid' | string | null,
): number | null {
  if (liveFromBinanceConnector) {
    if (protocol.strcRefSource === 'hyperliquid_kline') return null;
    return protocol.strcRefUsd;
  }
  if (livePrimaryVenue !== undefined) {
    if (protocol.strcRefSource === 'binance_kline' && livePrimaryVenue !== 'binance') return null;
    if (protocol.strcRefSource === 'hyperliquid_kline' && livePrimaryVenue !== 'hyperliquid') return null;
  }
  return protocol.strcRefUsd;
}

export interface ConservativeAnchorResult {
  ok: boolean;
  anchorCr: number | null;
  cappedCr: number | null;
  liveEstimatedCr: number | null;
  strcAdjusted: boolean;
  oracleSkewDetected?: boolean;
  reason: string | null;
}

/**
 * 保守实时定价锚（含 v0.203.1 CR 更新时刻 STRC 基准价 + P0-5 7 天绝对陈旧上限与预言机异步错位防护）：
 * 1) 以 Chainlink 官方 Capped CR 为硬上限，绝不追 Curve 现价；
 * 2) 即使 STRC 永续新鲜，若 cappedCrUpdatedAt 超过 7 天（maxCappedCrStaleMs）亦按 fail-closed 拒挂；
 * 3) 当存在新鲜 STRC 永续现价与 CR 轮次更新时刻的 STRC 基准价（strcRefUsd）时，按 β=0.80 折算实时估值，
 *    取 min(cappedCr, liveEstimatedCr) — STRC 盘中或休市下跌立即同步压低买价，STRC 上涨时不高于官方 CR；
 *    若 strcOracleUpdatedAt 晚于 cappedCrUpdatedAt 超过 5 分钟（盘中 STRC 预言机先于 CR 更新）：
 *    当 strcRefUsd 来自 K 线（binance_kline / hyperliquid_kline）时已精确对齐 CR 更新时刻，直接采用 strcRefUsd；
 *    否则优先使用 CR 更新时刻基价 max(strcRefUsd, strcPriceAtCrUpdate) 恢复 β 保护，缺失基价时 fail-closed 拒挂；
 * 4) 美股休市（cappedCrOffHours）且缺少新鲜 STRC 现价或 CR 更新时刻基准价时 fail-closed 拒绝挂单，防周末盲挂。
 */
export function computeConservativeAnchor(input: {
  cappedCr: number | null;
  cappedCrOffHours: boolean;
  /** 当前 CR 轮次更新时刻的 STRC 价格（快照的 protocol.strcRefUsd），不是 Chainlink STRC/USD 最新值。 */
  strcRefUsd: number | null;
  /** strcRefUsd 的来源（binance_kline / hyperliquid_kline 已精确对齐到 CR 更新时刻，不受 Chainlink STRC 晚更新偏斜影响）。 */
  strcRefSource?: StrcRefSource | null;
  strcLiveUsd: number | null;
  minCappedCr: number;
  beta?: number;
  cappedCrUpdatedAt?: number | null;
  strcOracleUpdatedAt?: number | null;
  nowMs?: number;
  maxCappedCrStaleMs?: number;
  maxOracleSkewMs?: number;
  strcPriceAtCrUpdate?: number | null;
}): ConservativeAnchorResult {
  const {
    cappedCr,
    cappedCrOffHours,
    strcRefUsd,
    strcRefSource,
    strcLiveUsd,
    minCappedCr,
    beta = APYX_REFERENCE.offHoursBeta,
    cappedCrUpdatedAt,
    strcOracleUpdatedAt,
    nowMs = Date.now(),
    maxCappedCrStaleMs = APYX_MAX_CAPPED_CR_STALE_MS,
    maxOracleSkewMs = APYX_ORACLE_SKEW_THRESHOLD_MS,
    strcPriceAtCrUpdate,
  } = input;
  if (cappedCr === null || !Number.isFinite(cappedCr) || cappedCr <= 0) {
    return { ok: false, anchorCr: null, cappedCr: null, liveEstimatedCr: null, strcAdjusted: false, reason: '缺少有效的链上 Capped CR 喂价' };
  }
  if (cappedCr > 1.05) {
    return {
      ok: false,
      anchorCr: null,
      cappedCr,
      liveEstimatedCr: null,
      strcAdjusted: false,
      reason: `链上 Capped CR（${cappedCr.toFixed(4)}）超出合理上限 1.05，按 fail-closed 拒绝定价`,
    };
  }
  if (cappedCrUpdatedAt !== undefined && cappedCrUpdatedAt !== null) {
    if (!Number.isFinite(cappedCrUpdatedAt) || cappedCrUpdatedAt <= 0) {
      return { ok: false, anchorCr: null, cappedCr, liveEstimatedCr: null, strcAdjusted: false, reason: '链上 Capped CR 更新时间无效' };
    }
    const crAgeMs = nowMs - cappedCrUpdatedAt;
    if (crAgeMs < -5 * 60_000) {
      return {
        ok: false,
        anchorCr: null,
        cappedCr,
        liveEstimatedCr: null,
        strcAdjusted: false,
        reason: '链上 Capped CR 更新时间超前本机时钟超过 5 分钟，按 fail-closed 暂停挂单',
      };
    }
    if (crAgeMs > maxCappedCrStaleMs) {
      const days = (crAgeMs / 86_400_000).toFixed(1);
      const maxDays = Math.round(maxCappedCrStaleMs / 86_400_000);
      return {
        ok: false,
        anchorCr: null,
        cappedCr,
        liveEstimatedCr: null,
        strcAdjusted: false,
        reason: `链上 Capped CR 预言机已停更 ${days} 天（超过 ${maxDays} 天绝对上限），按 fail-closed 暂停挂单`,
      };
    }
  }
  if (cappedCr < minCappedCr) {
    return { ok: false, anchorCr: null, cappedCr, liveEstimatedCr: null, strcAdjusted: false, reason: `链上 Capped CR（${cappedCr.toFixed(4)}）跌破下限 ${minCappedCr.toFixed(4)}` };
  }

  const hasRefUsd = strcRefUsd !== null && Number.isFinite(strcRefUsd) && strcRefUsd > 0;
  const hasLiveUsd = strcLiveUsd !== null && Number.isFinite(strcLiveUsd) && strcLiveUsd > 0;
  const hasCrUpdatePrice = strcPriceAtCrUpdate !== undefined && strcPriceAtCrUpdate !== null
    && Number.isFinite(strcPriceAtCrUpdate) && strcPriceAtCrUpdate > 0;
  const isKlineAlignedRef = hasRefUsd && (strcRefSource === 'binance_kline' || strcRefSource === 'hyperliquid_kline');

  let effectiveStrcRefBase: number | null = hasRefUsd ? strcRefUsd : null;
  let oracleSkewDetected = false;
  if (
    cappedCrUpdatedAt !== undefined && cappedCrUpdatedAt !== null
    && strcOracleUpdatedAt !== undefined && strcOracleUpdatedAt !== null
    && Number.isFinite(cappedCrUpdatedAt) && Number.isFinite(strcOracleUpdatedAt)
    && strcOracleUpdatedAt > cappedCrUpdatedAt + maxOracleSkewMs
  ) {
    if (isKlineAlignedRef) {
      effectiveStrcRefBase = strcRefUsd!;
    } else {
      oracleSkewDetected = true;
      if (hasCrUpdatePrice) {
        effectiveStrcRefBase = hasRefUsd ? Math.max(strcRefUsd!, strcPriceAtCrUpdate!) : strcPriceAtCrUpdate!;
      } else {
        const skewMin = Math.round((strcOracleUpdatedAt - cappedCrUpdatedAt) / 60_000);
        return {
          ok: false,
          anchorCr: null,
          cappedCr,
          liveEstimatedCr: null,
          strcAdjusted: false,
          oracleSkewDetected: true,
          reason: `Chainlink STRC/USD 晚于 Capped CR 更新 ${skewMin} 分钟且缺少 CR 时刻基价，按 fail-closed 暂停挂单以防 β 保护归零`,
        };
      }
    }
  }

  const hasStrcPair = effectiveStrcRefBase !== null && effectiveStrcRefBase > 0 && hasLiveUsd;

  if (cappedCrOffHours && !hasStrcPair) {
    return {
      ok: false,
      anchorCr: null,
      cappedCr,
      liveEstimatedCr: null,
      strcAdjusted: false,
      oracleSkewDetected,
      reason: '美股休市期间缺少新鲜 STRC 永续现价或 CR 更新时刻基准价，按 fail-closed 暂停挂新单',
    };
  }
  if (oracleSkewDetected && !hasStrcPair) {
    return {
      ok: false,
      anchorCr: null,
      cappedCr,
      liveEstimatedCr: null,
      strcAdjusted: false,
      oracleSkewDetected: true,
      reason: 'STRC/CR 预言机存在异步偏斜且缺少新鲜 STRC 永续现价，按 fail-closed 暂停挂单以防 β 保护失效',
    };
  }

  let liveEstimatedCr: number | null = null;
  if (hasStrcPair) {
    const delta = (strcLiveUsd! - effectiveStrcRefBase!) / effectiveStrcRefBase!;
    const rawEst = cappedCr * (1 + beta * delta);
    if (!Number.isFinite(rawEst) || rawEst <= 0) {
      return { ok: false, anchorCr: null, cappedCr, liveEstimatedCr: null, strcAdjusted: false, oracleSkewDetected, reason: 'STRC 折算实时锚无效' };
    }
    liveEstimatedCr = Math.round(Math.min(APYX_REFERENCE.peg, rawEst) * 1e6) / 1e6;
  }

  const cappedPegCr = Math.min(APYX_REFERENCE.peg, cappedCr);
  const anchorCr = liveEstimatedCr !== null ? Math.min(cappedPegCr, liveEstimatedCr) : cappedPegCr;
  if (anchorCr < minCappedCr) {
    return {
      ok: false,
      anchorCr: null,
      cappedCr,
      liveEstimatedCr,
      strcAdjusted: liveEstimatedCr !== null && liveEstimatedCr < cappedCr,
      oracleSkewDetected,
      reason: `保守实时锚（${anchorCr.toFixed(4)}）低于安全下限 ${minCappedCr.toFixed(4)}`,
    };
  }
  return {
    ok: true,
    anchorCr: Math.round(anchorCr * 1e6) / 1e6,
    cappedCr,
    liveEstimatedCr,
    strcAdjusted: liveEstimatedCr !== null && liveEstimatedCr < cappedCr,
    oracleSkewDetected,
    reason: null,
  };
}

export interface ProtocolFundamentalCheck {
  ok: boolean;
  haltReason: string | null;
  blockReason: string | null;
  vaultRateDrawdownBps: number | null;
  supplySpikePct: number | null;
}

export interface StrcFundingGateResult {
  ok: boolean;
  fundingAnnualized: number | null;
  absFundingAnnualized: number | null;
  selectedVenue: 'binance' | 'hyperliquid' | null;
  usedVenues: ('binance' | 'hyperliquid')[];
  reason: string | null;
}

function isFreshFundingTs(
  ts: number | null | undefined,
  nowMs: number | undefined,
  maxStaleMs: number,
  requireTs = false,
): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs)) return true;
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return !requireTs;
  return nowMs - ts <= maxStaleMs && ts <= nowMs + APYX_FUNDING_MAX_FUTURE_MS;
}

/**
 * STRC 开仓资金费率门禁（CoW/Kyber 与 Flash-Loop 共用）：
 * - 取 Hyperliquid 与 Binance STRC 年化资金费率绝对值的较小值，<= 200%（2.0）即放行；
 * - 单所缺失、无效或陈旧时自动退化为仅检验剩余有效所；双所皆缺失/无效/陈旧时严格 fail-closed。
 */
export function evaluateStrcFundingGate(input: {
  venues?: readonly Pick<StrcVenueQuote, 'venue' | 'fundingAnnualized' | 'fundingUpdatedAt' | 'updatedAt'>[] | null;
  fundingAnnualized?: number | null;
  primaryVenue?: string | null;
  fundingAtMs?: number | null;
  nowMs?: number;
  maxFundingStaleMs?: number;
  maxAbsFundingAnnualized?: number;
}): StrcFundingGateResult {
  const maxAbs = input.maxAbsFundingAnnualized ?? APYX_MAX_ABS_FUNDING_ANNUALIZED;
  const maxStaleMs = input.maxFundingStaleMs ?? APYX_FUNDING_STALE_MS;
  const maxPctLabel = (maxAbs * 100).toFixed(0);
  const venues = input.venues;

  if (Array.isArray(venues) && venues.length > 0) {
    const picked = new Map<'binance' | 'hyperliquid', { funding: number; ts: number }>();
    const staleSeen: string[] = [];
    for (const v of venues) {
      const name = String(v.venue || '').toLowerCase();
      if (name !== 'binance' && name !== 'hyperliquid') continue;
      const funding = v.fundingAnnualized;
      if (funding === null || !Number.isFinite(funding)) continue;
      const ts = v.fundingUpdatedAt ?? v.updatedAt ?? input.fundingAtMs ?? null;
      if (!isFreshFundingTs(ts, input.nowMs, maxStaleMs, true)) {
        staleSeen.push(name === 'binance' ? 'Binance' : 'Hyperliquid');
        continue;
      }
      const rankTs = typeof ts === 'number' && Number.isFinite(ts) ? ts : 0;
      const prev = picked.get(name);
      if (!prev || rankTs >= prev.ts) {
        picked.set(name, { funding, ts: rankTs });
      }
    }

    const candidates: Array<{ venue: 'binance' | 'hyperliquid'; funding: number }> = [];
    const binance = picked.get('binance');
    if (binance) candidates.push({ venue: 'binance', funding: binance.funding });
    const hl = picked.get('hyperliquid');
    if (hl) candidates.push({ venue: 'hyperliquid', funding: hl.funding });

    if (candidates.length === 0) {
      const staleNote = staleSeen.length > 0 ? `（${[...new Set(staleSeen)].join(' / ')} 资金费率已陈旧）` : '';
      return {
        ok: false,
        fundingAnnualized: null,
        absFundingAnnualized: null,
        selectedVenue: null,
        usedVenues: [],
        reason: `缺少有效的 Binance / Hyperliquid STRC 实时年化资金费率数据${staleNote}（fail-closed），暂停新开仓`,
      };
    }

    const best = candidates.reduce((a, b) => (Math.abs(b.funding) < Math.abs(a.funding) ? b : a));
    const minAbs = Math.abs(best.funding);
    const usedVenues = candidates.map(c => c.venue);
    if (minAbs > maxAbs) {
      const summary = candidates
        .map(c => `${c.venue === 'binance' ? 'Binance' : 'Hyperliquid'} ${(c.funding * 100).toFixed(1)}%`)
        .join('、');
      return {
        ok: false,
        fundingAnnualized: best.funding,
        absFundingAnnualized: minAbs,
        selectedVenue: best.venue,
        usedVenues,
        reason: `STRC 年化资金费率绝对值过大（${summary}，较小绝对值 ${(minAbs * 100).toFixed(1)}% > ${maxPctLabel}%），暂停新开仓`,
      };
    }

    return {
      ok: true,
      fundingAnnualized: best.funding,
      absFundingAnnualized: minAbs,
      selectedVenue: best.venue,
      usedVenues,
      reason: null,
    };
  }

  const primaryNorm = input.primaryVenue ? input.primaryVenue.toLowerCase() : null;
  if (primaryNorm !== null && primaryNorm !== 'binance' && primaryNorm !== 'hyperliquid') {
    return {
      ok: false,
      fundingAnnualized: null,
      absFundingAnnualized: null,
      selectedVenue: null,
      usedVenues: [],
      reason: `缺少 Binance / Hyperliquid STRC 年化资金费率数据（仅 ${input.primaryVenue}，fail-closed），暂停新开仓`,
    };
  }
  const scalar = input.fundingAnnualized ?? null;
  if (scalar === null || !Number.isFinite(scalar)) {
    return {
      ok: false,
      fundingAnnualized: null,
      absFundingAnnualized: null,
      selectedVenue: null,
      usedVenues: [],
      reason: '缺少有效的 Binance / Hyperliquid STRC 年化资金费率数据（fail-closed），暂停新开仓',
    };
  }
  if (!isFreshFundingTs(input.fundingAtMs, input.nowMs, maxStaleMs)) {
    return {
      ok: false,
      fundingAnnualized: null,
      absFundingAnnualized: null,
      selectedVenue: null,
      usedVenues: [],
      reason: 'Binance / Hyperliquid STRC 年化资金费率数据已陈旧（fail-closed），暂停新开仓',
    };
  }

  const absScalar = Math.abs(scalar);
  const resolvedVenue: 'binance' | 'hyperliquid' = primaryNorm === 'hyperliquid' ? 'hyperliquid' : 'binance';
  if (absScalar > maxAbs) {
    const label = resolvedVenue === 'hyperliquid' ? 'Hyperliquid xyz:STRC' : 'Binance STRCUSDT';
    return {
      ok: false,
      fundingAnnualized: scalar,
      absFundingAnnualized: absScalar,
      selectedVenue: resolvedVenue,
      usedVenues: [resolvedVenue],
      reason: `${label} 年化资金费率绝对值过大（${(scalar * 100).toFixed(1)}%，绝对值 ${(absScalar * 100).toFixed(1)}% > ${maxPctLabel}%），暂停新开仓`,
    };
  }

  return {
    ok: true,
    fundingAnnualized: scalar,
    absFundingAnnualized: absScalar,
    selectedVenue: resolvedVenue,
    usedVenues: [resolvedVenue],
    reason: null,
  };
}

/**
 * P0-5：协议基本面防接飞刀检查（apyVaultRate 回撤、apxTotalSupply 异常增发、apyToVault 深度折价）。
 * `apyUsdGuards = false`（未开启 apyUSD 交易）时汇率回撤与 apyToVault 不拦截，回撤幅度仍照常算出；增发停机不受影响。
 */
export function evaluateProtocolFundamentals(input: {
  apyVaultRate: number | null;
  peakApyVaultRate: number | null;
  apxTotalSupply: number | null;
  baselineApxTotalSupply: number | null;
  apyToVault?: number | null;
  apyUsdGuards?: boolean;
  maxVaultRateDrawdownBps?: number;
  maxSupplySpikePct?: number;
  minApyToVaultRatio?: number;
}): ProtocolFundamentalCheck {
  const maxDrawdownBps = input.maxVaultRateDrawdownBps ?? APYX_MAX_VAULT_RATE_DRAWDOWN_BPS;
  const maxSpikePct = input.maxSupplySpikePct ?? APYX_MAX_SUPPLY_SPIKE_PCT;
  const minApyToVault = input.minApyToVaultRatio ?? APYX_MIN_APY_TO_VAULT_RATIO;
  const apyUsdGuards = input.apyUsdGuards !== false;

  let vaultRateDrawdownBps: number | null = null;
  if (
    input.apyVaultRate !== null && Number.isFinite(input.apyVaultRate) && input.apyVaultRate > 0
    && input.peakApyVaultRate !== null && Number.isFinite(input.peakApyVaultRate) && input.peakApyVaultRate > 0
    && input.apyVaultRate < input.peakApyVaultRate
  ) {
    vaultRateDrawdownBps = Math.round(((input.peakApyVaultRate - input.apyVaultRate) / input.peakApyVaultRate) * 10_000 * 100) / 100;
    if (apyUsdGuards && vaultRateDrawdownBps > maxDrawdownBps) {
      return {
        ok: false,
        haltReason: `apyUSD 金库净值汇率回撤 ${vaultRateDrawdownBps.toFixed(2)} bps（${input.peakApyVaultRate.toFixed(6)} -> ${input.apyVaultRate.toFixed(6)}，超限 ${maxDrawdownBps} bps），触发协议异常熔断`,
        blockReason: null,
        vaultRateDrawdownBps,
        supplySpikePct: null,
      };
    }
  }

  let supplySpikePct: number | null = null;
  if (
    input.apxTotalSupply !== null && Number.isFinite(input.apxTotalSupply) && input.apxTotalSupply > 0
    && input.baselineApxTotalSupply !== null && Number.isFinite(input.baselineApxTotalSupply) && input.baselineApxTotalSupply > 0
    && input.apxTotalSupply > input.baselineApxTotalSupply
  ) {
    supplySpikePct = Math.round(((input.apxTotalSupply - input.baselineApxTotalSupply) / input.baselineApxTotalSupply) * 10_000) / 100;
    if (supplySpikePct >= maxSpikePct) {
      return {
        ok: false,
        haltReason: `apxUSD 总供应量异常增发 +${supplySpikePct.toFixed(2)}%（${input.baselineApxTotalSupply.toFixed(0)} -> ${input.apxTotalSupply.toFixed(0)}，超限 ${maxSpikePct}%），触发协议异常熔断`,
        blockReason: null,
        vaultRateDrawdownBps,
        supplySpikePct,
      };
    }
  }

  if (
    apyUsdGuards
    && input.apyToVault !== undefined && input.apyToVault !== null
    && Number.isFinite(input.apyToVault) && input.apyToVault > 0
    && input.apyToVault < minApyToVault
  ) {
    const discPct = ((1 - input.apyToVault) * 100).toFixed(2);
    return {
      ok: false,
      haltReason: null,
      blockReason: `apyUSD 相对金库净值深度折价 ${discPct}%（apyToVault=${input.apyToVault.toFixed(4)} < ${minApyToVault}），暂停挂新买单`,
      vaultRateDrawdownBps,
      supplySpikePct,
    };
  }

  return { ok: true, haltReason: null, blockReason: null, vaultRateDrawdownBps, supplySpikePct };
}

/**
 * S5：在官方 Capped CR 封顶区（cappedCrAtCap=true）且 STRC 未明显下跌时，动态下调对冲比率（仍守 [0.50, baseHedgeRatio] 安全界）
 * 以减少 STRC 单边上涨时的负 Gamma 磨损；STRC 下跌超 1% 时立刻恢复满额 baseHedgeRatio。
 */
export function computeEffectiveHedgeRatio(params: {
  baseHedgeRatio: number;
  cappedCrAtCap: boolean;
  cappedCr?: number | null;
  liveEstimatedCr?: number | null;
}): number {
  const base = Math.max(0.5, Math.min(1.0, params.baseHedgeRatio));
  if (!params.cappedCrAtCap) return base;
  const cr = params.cappedCr ?? 1.0;
  const est = params.liveEstimatedCr;
  if (est !== null && est !== undefined && Number.isFinite(est) && est < cr * 0.99) {
    return base;
  }
  return Math.max(0.5, Math.round((base - 0.15) * 1000) / 1000);
}

/**
 * S5：计算持仓日化净持有成本（bps/天，正值表示每日净损耗，负值表示净正 Carry）：
 * netCarryDailyBps = (borrowApy + max(0, -strcFundingAnnualized) * hedgeRatio - apxYieldAnnualized) / 365 * 10_000
 */
export function computeNetCarryDailyBps(params: {
  strcFundingAnnualized: number | null;
  hedgeRatio?: number;
  borrowApyAnnualized?: number;
  apxYieldAnnualized?: number;
}): number | null {
  if (params.strcFundingAnnualized === null || !Number.isFinite(params.strcFundingAnnualized)) {
    return null;
  }
  const ratio = params.hedgeRatio ?? 0.8;
  const fundingCost = Math.max(0, -params.strcFundingAnnualized) * ratio;
  const fundingGain = Math.max(0, params.strcFundingAnnualized) * ratio;
  const borrow = Math.max(0, params.borrowApyAnnualized ?? 0);
  const yieldRate = Math.max(0, params.apxYieldAnnualized ?? 0);
  const netAnnualCost = borrow + fundingCost - fundingGain - yieldRate;
  return Math.round((netAnnualCost / 365) * 10_000 * 100) / 100;
}

export interface ExitSellPricingInput {
  curveSellPrice: number | null;
  urgent: boolean;
  exitTargetRatio: number;
  exitDiscountBps: number;
  anchor: ConservativeAnchorResult;
  fallbackAnchorCr: number;
  baseAsset?: ApyxBaseAsset;
  apyVaultRate?: number | null;
}

export type ExitSellPricingResult =
  | {
    ok: true;
    sellLimitPrice: number;
    floorTarget: number | null;
    anchorCrAtCreate: number;
  }
  | {
    ok: false;
    code: 'spot_unavailable' | 'anchor_unavailable';
    reason: string;
  };

function positiveFinite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * 退出卖单定价与底线保护（与 evaluateExitPositions 触发口径 100% 同源）：
 * - 非紧急退场（urgent=false）：必须存在有效保守锚 anchor.ok && anchor.anchorCr > 0，否则按 fail-closed 拒挂
 *   （避免休市缺 STRC、预言机缺值或跌破 minCappedCr 时既不无底线贱卖，也不按过高链上 cappedCr 陷入 180s 死循环）；
 *   底线 floorTarget = anchor.anchorCr * exitTargetRatio * (1 - exitDiscountBps / 10_000)，
 *   anchorCrAtCreate 严格记录实际生效的 anchor.anchorCr。
 * - 紧急退场（urgent=true，含超时强平与手动平仓）：跳过目标底线，保持 Math.max(exitDiscountBps, 60) 让利语义不变；
 *   anchorCrAtCreate 优先记录当前保守锚或实时保守估值，缺值时回退链上 cappedCr / 建仓锚。
 */
export function computeExitSellPricing(input: ExitSellPricingInput): ExitSellPricingResult {
  const { curveSellPrice, urgent, exitTargetRatio, exitDiscountBps, anchor, fallbackAnchorCr, baseAsset = 'apxUSD', apyVaultRate } = input;
  const isApy = baseAsset === 'apyUSD';
  const maxSellClamp = isApy ? 3.5 : 1.05;
  if (!positiveFinite(curveSellPrice)) {
    return {
      ok: false,
      code: 'spot_unavailable',
      reason: isApy
        ? '缺少新鲜 Curve apyUSD/USDC 卖出现价，拒绝回退低价挂单'
        : '缺少新鲜 Curve apxUSD/USDC 卖出现价，拒绝回退低价挂单',
    };
  }
  if (!Number.isFinite(exitDiscountBps) || exitDiscountBps < 0 || exitDiscountBps >= 10_000) {
    return {
      ok: false,
      code: 'anchor_unavailable',
      reason: '退出卖单让利参数无效',
    };
  }

  if (urgent) {
    const discountBps = Math.max(exitDiscountBps, 60);
    const rawLimit = curveSellPrice * (1 - discountBps / 10_000);
    const sellLimitPrice = Math.round(Math.max(0.1, Math.min(maxSellClamp, rawLimit)) * 1e6) / 1e6;
    let anchorCrAtCreate: number;
    if (anchor.ok && positiveFinite(anchor.anchorCr)) {
      anchorCrAtCreate = anchor.anchorCr;
    } else if (positiveFinite(anchor.cappedCr) && positiveFinite(anchor.liveEstimatedCr)) {
      anchorCrAtCreate = Math.round(Math.min(anchor.cappedCr, anchor.liveEstimatedCr) * 1e6) / 1e6;
    } else if (positiveFinite(anchor.cappedCr)) {
      anchorCrAtCreate = anchor.cappedCr;
    } else if (positiveFinite(fallbackAnchorCr)) {
      anchorCrAtCreate = fallbackAnchorCr;
    } else {
      anchorCrAtCreate = 0;
    }
    return {
      ok: true,
      sellLimitPrice,
      floorTarget: null,
      anchorCrAtCreate,
    };
  }

  if (!Number.isFinite(exitTargetRatio) || exitTargetRatio <= 0) {
    return {
      ok: false,
      code: 'anchor_unavailable',
      reason: '回归退出目标比率参数无效',
    };
  }
  if (!anchor.ok || !positiveFinite(anchor.anchorCr)) {
    return {
      ok: false,
      code: 'anchor_unavailable',
      reason: anchor.reason
        ? `保守定价锚不可用（${anchor.reason}），按 fail-closed 暂停挂出非紧急退出卖单`
        : '保守定价锚不可用，按 fail-closed 暂停挂出非紧急退出卖单',
    };
  }
  if (isApy && !positiveFinite(apyVaultRate)) {
    return {
      ok: false,
      code: 'anchor_unavailable',
      reason: '缺少有效 apyUSD ERC-4626 金库汇率（apyVaultRate），按 fail-closed 暂停挂出非紧急退出卖单',
    };
  }

  const effectiveAnchorUsd = isApy ? anchor.anchorCr * (apyVaultRate as number) : anchor.anchorCr;
  const floorTarget = effectiveAnchorUsd * exitTargetRatio * (1 - exitDiscountBps / 10_000);
  const rawLimit = Math.max(curveSellPrice * (1 - exitDiscountBps / 10_000), floorTarget);
  const sellLimitPrice = Math.round(Math.max(0.1, Math.min(maxSellClamp, rawLimit)) * 1e6) / 1e6;
  return {
    ok: true,
    sellLimitPrice,
    floorTarget,
    anchorCrAtCreate: anchor.anchorCr,
  };
}

const PRICE_SCALE = 100_000_000n; // 1e8 精确价格标度
const DEC_DIFF_SCALE = 10n ** BigInt(APYX_DECIMALS.apxUsd - APYX_DECIMALS.usdc); // 1e12

function ceilDiv(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new RangeError('除数须为正整数');
  if (num <= 0n) return 0n;
  return (num + den - 1n) / den;
}

/**
 * 买单精确 BigInt 换算（卖 USDC[6] 买 apxUSD[18]）：
 * - sellAmountRaw = round(amountUsdc * 1e6)
 * - buyAmountRaw = ceil(sellAmountRaw * 1e12 * 1e8 / priceScaled)
 * 保证实际成交均价 sellUsdc / buyApx <= limitPriceUsd（严格不买贵）。
 */
export function computeBuyOrderAmounts(amountUsdc: number, limitPriceUsd: number): {
  sellAmountRaw: bigint;
  buyAmountRaw: bigint;
  effectiveLimitPrice: number;
} {
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) throw new RangeError('买单 USDC 金额无效');
  if (!Number.isFinite(limitPriceUsd) || limitPriceUsd <= 0 || limitPriceUsd > 3.5) throw new RangeError('买单限价无效');
  const sellAmountRaw = BigInt(Math.round(amountUsdc * 1e6));
  const priceScaled = BigInt(Math.round(limitPriceUsd * 1e8));
  if (sellAmountRaw <= 0n || priceScaled <= 0n) throw new RangeError('换算数量为零');
  const buyAmountRaw = ceilDiv(sellAmountRaw * DEC_DIFF_SCALE * PRICE_SCALE, priceScaled);
  if (buyAmountRaw <= 0n) throw new RangeError('买单目标 apxUSD 为零');
  const effectiveLimitPrice = Number((sellAmountRaw * DEC_DIFF_SCALE * PRICE_SCALE) / buyAmountRaw) / 1e8;
  return { sellAmountRaw, buyAmountRaw, effectiveLimitPrice };
}

/**
 * 卖单精确 BigInt 换算（卖 apxUSD[18] 买 USDC[6]）：
 * - buyAmountRaw = ceil(sellApxRaw * priceScaled / (1e12 * 1e8))
 * 保证实际成交均价 buyUsdc / sellApx >= minPriceUsd（严格不卖亏）。
 */
export function computeSellOrderAmounts(sellApxRaw: bigint, minPriceUsd: number): {
  sellAmountRaw: bigint;
  buyAmountRaw: bigint;
  effectiveLimitPrice: number;
} {
  if (sellApxRaw <= 0n) throw new RangeError('卖单 apxUSD 数量无效');
  if (!Number.isFinite(minPriceUsd) || minPriceUsd <= 0 || minPriceUsd > 3.5) throw new RangeError('卖单最低价无效');
  const priceScaled = BigInt(Math.round(minPriceUsd * 1e8));
  if (priceScaled <= 0n) throw new RangeError('卖单限价标度为零');
  const buyAmountRaw = ceilDiv(sellApxRaw * priceScaled, DEC_DIFF_SCALE * PRICE_SCALE);
  if (buyAmountRaw <= 0n) throw new RangeError('卖单目标 USDC 为零');
  const effectiveLimitPrice = Number((buyAmountRaw * DEC_DIFF_SCALE * PRICE_SCALE) / sellApxRaw) / 1e8;
  return { sellAmountRaw: sellApxRaw, buyAmountRaw, effectiveLimitPrice };
}

/**
 * 精确换算 Binance STRCUSDT 目标空单数量（L208）：
 * targetNotionalUsd = (filledApxRaw / 1e18) * anchorCr * hedgeRatio
 * targetQty = floorToStep(targetNotionalUsd / strcRefPrice, qtyStep)
 */
export function computeStrcHedgeQty(params: {
  filledApxRaw: bigint;
  anchorCr: number;
  hedgeRatio: number;
  strcRefPrice: string;
  qtyStep: string;
}): { targetNotionalUsd: number; qty: string } {
  const { filledApxRaw, anchorCr, hedgeRatio, strcRefPrice, qtyStep } = params;
  if (filledApxRaw <= 0n) return { targetNotionalUsd: 0, qty: '0' };
  if (!Number.isFinite(anchorCr) || anchorCr <= 0 || !Number.isFinite(hedgeRatio) || hedgeRatio <= 0) {
    return { targetNotionalUsd: 0, qty: '0' };
  }
  let refUnits: bigint;
  try {
    refUnits = units(decimal(strcRefPrice, 'positive'));
  } catch {
    return { targetNotionalUsd: 0, qty: '0' };
  }
  // 全程定点 BigInt：notional(1e8) = filledApxRaw * anchorScaled * ratioScaled / 1e24
  // qty(1e18 units) = notional1e8 * 1e28 / refUnits，绝不经 Number 截断价格或数量
  const anchorScaled = BigInt(Math.round(anchorCr * 1e8));
  const ratioScaled = BigInt(Math.round(hedgeRatio * 1e6));
  if (anchorScaled <= 0n || ratioScaled <= 0n || refUnits <= 0n) return { targetNotionalUsd: 0, qty: '0' };

  const notional1e8 = (filledApxRaw * anchorScaled * ratioScaled) / (10n ** 24n);
  const qtyUnits = (notional1e8 * (10n ** 28n)) / refUnits;
  const floored = floorToStep(fromUnits(qtyUnits), qtyStep);
  const targetNotionalUsd = Number(notional1e8) / 1e8;
  return { targetNotionalUsd, qty: floored };
}

/** 计算 apyUSD 完整理论净值美元价（ERC-4626 full NAV = anchorCr * apyVaultRate）。 */
export function computeApyFullNavUsd(anchorCr: number, apyVaultRate: number): number {
  if (!Number.isFinite(anchorCr) || anchorCr <= 0 || !Number.isFinite(apyVaultRate) || apyVaultRate <= 0) {
    throw new RangeError('计算 apyUSD full NAV 缺少有效的 anchorCr 或 apyVaultRate');
  }
  return Math.round(anchorCr * apyVaultRate * 1e6) / 1e6;
}

/**
 * 统一计算 apxUSD 或 apyUSD 仓位的 Binance STRCUSDT 目标空单数量（全程定点 BigInt，严守 L208）：
 * - apxUSD: notional = (filledQtyRaw / 1e18) * anchorCr * hedgeRatio
 * - apyUSD: notional = (filledQtyRaw / 1e18) * apyVaultRate * anchorCr * hedgeRatio
 */
export function computeStrcHedgeQtyForAsset(params: {
  baseAsset?: ApyxBaseAsset;
  filledQtyRaw: bigint;
  anchorCr: number;
  apyVaultRate?: number | null;
  hedgeRatio: number;
  strcRefPrice: string;
  qtyStep: string;
}): { targetNotionalUsd: number; qty: string } {
  const { baseAsset = 'apxUSD', filledQtyRaw, anchorCr, apyVaultRate, hedgeRatio, strcRefPrice, qtyStep } = params;
  if (baseAsset !== 'apyUSD') {
    return computeStrcHedgeQty({ filledApxRaw: filledQtyRaw, anchorCr, hedgeRatio, strcRefPrice, qtyStep });
  }
  if (filledQtyRaw <= 0n) return { targetNotionalUsd: 0, qty: '0' };
  if (
    !Number.isFinite(anchorCr) || anchorCr <= 0
    || !Number.isFinite(hedgeRatio) || hedgeRatio <= 0
    || typeof apyVaultRate !== 'number' || !Number.isFinite(apyVaultRate) || apyVaultRate <= 0
  ) {
    return { targetNotionalUsd: 0, qty: '0' };
  }
  let refUnits: bigint;
  try {
    refUnits = units(decimal(strcRefPrice, 'positive'));
  } catch {
    return { targetNotionalUsd: 0, qty: '0' };
  }
  const anchorScaled = BigInt(Math.round(anchorCr * 1e8));
  const vaultRateScaled = BigInt(Math.round(apyVaultRate * 1e8));
  const ratioScaled = BigInt(Math.round(hedgeRatio * 1e6));
  if (anchorScaled <= 0n || vaultRateScaled <= 0n || ratioScaled <= 0n || refUnits <= 0n) {
    return { targetNotionalUsd: 0, qty: '0' };
  }
  const notional1e8 = (filledQtyRaw * anchorScaled * vaultRateScaled * ratioScaled) / (10n ** 32n);
  const qtyUnits = (notional1e8 * (10n ** 28n)) / refUnits;
  const floored = floorToStep(fromUnits(qtyUnits), qtyStep);
  const targetNotionalUsd = Number(notional1e8) / 1e8;
  return { targetNotionalUsd, qty: floored };
}

/** 计算给定基准价偏移 bps 后的合法挂单价（全程精确 BigInt 向上或向下取整到 tickSize，零浮点漂移）。 */
export function priceAtOffsetBps(
  basePrice: string,
  offsetBps: number,
  tickSize: string,
  mode: 'ceil' | 'floor',
): string {
  if (!Number.isFinite(offsetBps) || offsetBps <= -10_000 || offsetBps >= 10_000) {
    throw new RangeError('offsetBps 超出有效范围');
  }
  const baseUnits = units(decimal(basePrice, 'positive'));
  const tickUnits = units(decimal(tickSize, 'positive'));
  const factorNum = BigInt(10_000 + Math.round(offsetBps));
  const num = baseUnits * factorNum;
  const denom = tickUnits * 10_000n;
  const steps = mode === 'floor' ? num / denom : (num + denom - 1n) / denom;
  return fromUnits(steps * tickUnits);
}

/** 清理报错字符串：剥离 64+ 位十六进制私钥/签名、HTTP(S)/WS(S) URL 路径查询凭据、Bearer 与键值令牌。 */
export function sanitizeExecError(error: unknown, maxLen = 200): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const cleaned = raw
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, match => {
      try {
        const parsed = new URL(match);
        return `${parsed.protocol}//${parsed.hostname}/***`;
      } catch {
        return '[url-redacted]';
      }
    })
    .replace(/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, '[hex64-redacted]')
    .replace(/\b(Bearer)\s+[^\s"'<>]+/gi, '$1 [redacted]')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[=:]\s*[^\s&"'<>]+/gi, '$1=[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen) || '未知错误';
}

/** 通用金库链上静态价格硬护栏纯 BigInt 交叉相乘校对（严守 L208，与 CowSignerVault 逐比特同口径）。 */
export function vaultBuyOrderSatisfiesGuard(
  sellUsdcRaw: bigint,
  buyApxRaw: bigint,
  maxBuyPrice1e8: bigint,
): boolean {
  return maxBuyPrice1e8 > 0n && sellUsdcRaw > 0n && buyApxRaw > 0n && sellUsdcRaw * 10n ** 20n <= buyApxRaw * maxBuyPrice1e8;
}

export function vaultSellOrderSatisfiesGuard(
  sellApxRaw: bigint,
  buyUsdcRaw: bigint,
  minSellPrice1e8: bigint,
): boolean {
  return minSellPrice1e8 > 0n && sellApxRaw > 0n && buyUsdcRaw > 0n && buyUsdcRaw * 10n ** 20n >= sellApxRaw * minSellPrice1e8;
}

export type ApyxWalletMode = 'eoa' | 'vault';
export type CowOrderSide = 'buy_apx' | 'sell_apx';
export type CowOrderStatus = 'prepared' | 'open' | 'canceling' | 'filled' | 'canceled' | 'expired' | 'rejected' | 'unknown' | 'attention';
export type CowRolloverState = 'natural_expired' | 'eoa_rollover_canceled';
/** 红线 #2：CoW 2 确认快轨预对冲状态（严守 L212/L213：槽位释放与账本终结仍待 finalized）。 */
export type CowProvisionalState = 'provisional_hedging' | 'provisional_hedged' | 'finalized' | 'reorg_reverted';

export function isTrackingCowStatus(status: CowOrderStatus): boolean {
  return status === 'prepared' || status === 'open' || status === 'canceling' || status === 'unknown';
}

export interface ApyxCowOrderRecord {
  orderUid: string;
  binanceAccountKey?: string | null;
  mode: ApyxExecMode;
  walletMode: ApyxWalletMode;
  vaultAddress: string | null;
  signingScheme: 'eip712' | 'eip1271';
  operatorAddress: string | null;
  vaultEpoch: string | null;
  side: CowOrderSide;
  baseAsset?: ApyxBaseAsset;
  entryVaultRate?: number | null;
  tierIndex: number | null;
  positionId: string | null;
  owner: string;
  sellToken: string;
  buyToken: string;
  sellAmountRaw: string;
  buyAmountRaw: string;
  executedSellRaw: string;
  executedBuyRaw: string;
  /** 已原子计入仓位与触发对冲/平仓的 apxUSD 原始数量（防重复记账）。 */
  accountedApxRaw: string;
  limitPriceUsd: number;
  anchorCrAtCreate: number;
  discountPct: number | null;
  validTo: number;
  status: CowOrderStatus;
  createdAt: number;
  updatedAt: number;
  cancelRequestedAt: number | null;
  rolloverState?: CowRolloverState | null;
  /** 红线 #2：2 确认快轨预对冲落盘状态（未 finalized 前槽位继续占用）。 */
  provisionalState?: CowProvisionalState | null;
  provisionalBlockNumber?: number | null;
  provisionalBlockHash?: string | null;
  provisionalSellRaw?: string | null;
  provisionalBuyRaw?: string | null;
  /** 已落盘的以太坊主网最终性证明版本（1 表示最终规范块 + 锚哈希已核验；未留存为 null）。 */
  finalizedProofVersion?: number | null;
  /** 最终性核验对应的状态/成交规范区块哈希。 */
  finalizedBlockHash?: string | null;
  /** 最终性祖先证明锚定的主网 finalized 区块哈希。 */
  finalizedAnchorHash?: string | null;
  error: string | null;
}

export type CowOrderEvidenceTone = 'ok' | 'warn' | 'err' | 'info' | 'muted';

export interface ApyxCowOrderEvidenceView {
  stageLabel: string;
  stageTone: CowOrderEvidenceTone;
  hasCompleteFinalizedProof: boolean;
  baseAsset: ApyxBaseAsset;
  validToMs: number | null;
  rolloverStateLabel: string;
  provisionalStateLabel: string;
  provisionalBlockNumber: number | null;
  provisionalBlockHash: string | null;
  provisionalSellRaw: string | null;
  provisionalBuyRaw: string | null;
  finalizedProofVersion: number | null;
  finalizedBlockHash: string | null;
  finalizedAnchorHash: string | null;
  accountedBaseRaw: string;
  pendingClaimBaseRaw: string;
  pendingClaimSource: 'none' | 'executed' | 'provisional';
  overAccountedBaseRaw: string;
  positionId: string | null;
}

const RAW_UINT_RE = /^\d+$/;

function parseNonNegRaw(raw: string | null | undefined): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!RAW_UINT_RE.test(trimmed)) return null;
  return BigInt(trimmed);
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const COW_ROLLOVER_STATE_LABELS: Record<CowRolloverState, string> = {
  natural_expired: '临期自然到期接力',
  eoa_rollover_canceled: 'EOA 接力已撤旧单',
};

const COW_PROVISIONAL_STATE_LABELS: Record<CowProvisionalState, string> = {
  provisional_hedging: '2 确认预对冲中',
  provisional_hedged: '2 确认已预对冲',
  finalized: '已晋升最终确认',
  reorg_reverted: '重组否定已回退',
};

/**
 * 纯只读组装近期 CoW 订单的最终性与记账证据视图（无 RPC、无写库、不凭现状伪造未落盘证据）。
 * 缺失字段返回 null 或「未留存」，严格区分预对冲、证明缺失、最终零成交、证据冲突与最终已认领。
 */
export function buildCowOrderEvidenceView(order: ApyxCowOrderRecord): ApyxCowOrderEvidenceView {
  const baseAsset: ApyxBaseAsset = order.baseAsset === 'apyUSD' ? 'apyUSD' : 'apxUSD';
  const validToMs = typeof order.validTo === 'number' && Number.isFinite(order.validTo) && order.validTo > 0
    ? order.validTo * 1000
    : null;
  const rolloverStateLabel = order.rolloverState && order.rolloverState in COW_ROLLOVER_STATE_LABELS
    ? COW_ROLLOVER_STATE_LABELS[order.rolloverState]
    : '未留存';
  const provisionalStateLabel = order.provisionalState && order.provisionalState in COW_PROVISIONAL_STATE_LABELS
    ? COW_PROVISIONAL_STATE_LABELS[order.provisionalState]
    : '未留存';
  const provisionalBlockNumber = typeof order.provisionalBlockNumber === 'number'
    && Number.isSafeInteger(order.provisionalBlockNumber)
    && order.provisionalBlockNumber >= 0
    ? order.provisionalBlockNumber
    : null;
  const provisionalBlockHash = nonEmptyTrimmed(order.provisionalBlockHash);
  const provisionalSellRaw = parseNonNegRaw(order.provisionalSellRaw)?.toString() ?? null;
  const provisionalBuyRaw = parseNonNegRaw(order.provisionalBuyRaw)?.toString() ?? null;
  const finalizedProofVersion = typeof order.finalizedProofVersion === 'number'
    && Number.isSafeInteger(order.finalizedProofVersion)
    && order.finalizedProofVersion > 0
    ? order.finalizedProofVersion
    : null;
  const finalizedBlockHash = nonEmptyTrimmed(order.finalizedBlockHash);
  const finalizedAnchorHash = nonEmptyTrimmed(order.finalizedAnchorHash);
  const hasCompleteFinalizedProof = finalizedProofVersion === 1
    && finalizedBlockHash !== null
    && finalizedAnchorHash !== null;

  const accounted = parseNonNegRaw(order.accountedApxRaw) ?? 0n;
  const executedBase = parseNonNegRaw(order.side === 'buy_apx' ? order.executedBuyRaw : order.executedSellRaw) ?? 0n;
  const provisionalBase = parseNonNegRaw(order.side === 'buy_apx' ? order.provisionalBuyRaw : order.provisionalSellRaw);

  let pendingClaim = 0n;
  let overAccounted = 0n;
  let pendingClaimSource: 'none' | 'executed' | 'provisional' = 'none';
  if (executedBase > 0n) {
    if (executedBase > accounted) {
      pendingClaim = executedBase - accounted;
      pendingClaimSource = 'executed';
    } else if (accounted > executedBase) {
      overAccounted = accounted - executedBase;
    }
  } else if (provisionalBase !== null && provisionalBase > 0n && order.provisionalState !== 'reorg_reverted') {
    if (provisionalBase > accounted) {
      pendingClaim = provisionalBase - accounted;
      pendingClaimSource = 'provisional';
    } else if (accounted > provisionalBase) {
      overAccounted = accounted - provisionalBase;
    }
  } else if (accounted > 0n) {
    overAccounted = accounted;
  }

  let stageLabel: string;
  let stageTone: CowOrderEvidenceTone;
  if (order.status === 'attention' || overAccounted > 0n) {
    stageLabel = '证据冲突或待人工核对';
    stageTone = 'err';
  } else if (order.provisionalState === 'reorg_reverted') {
    stageLabel = hasCompleteFinalizedProof ? '重组否定：最终链证无成交' : '重组否定（最终证明未留存）';
    stageTone = 'err';
  } else if (order.provisionalState === 'provisional_hedging' || order.provisionalState === 'provisional_hedged') {
    stageLabel = order.provisionalState === 'provisional_hedged'
      ? '2 确认已预对冲（待最终确认）'
      : '2 确认预对冲中（待最终确认）';
    stageTone = 'warn';
  } else if (hasCompleteFinalizedProof) {
    if (order.status === 'filled') {
      if (pendingClaim > 0n) {
        stageLabel = '最终证明已留存（仍有待认领差额）';
        stageTone = 'warn';
      } else {
        stageLabel = '最终成交已认领';
        stageTone = 'ok';
      }
    } else if (order.status === 'expired' || order.status === 'canceled') {
      stageLabel = '最终链证实无成交归档';
      stageTone = 'muted';
    } else {
      stageLabel = '最终证明已留存（状态待核对）';
      stageTone = 'warn';
    }
  } else if (isTrackingCowStatus(order.status)) {
    stageLabel = '在途待核验（尚无最终证明）';
    stageTone = 'info';
  } else if (order.status === 'filled' && order.mode === 'observe') {
    stageLabel = '观察模式成交（无链上最终证明）';
    stageTone = 'muted';
  } else if (order.status === 'filled') {
    stageLabel = pendingClaim > 0n ? '已成交待认领（最终证明未留存）' : '旧记录已认领（最终证明未留存）';
    stageTone = 'warn';
  } else {
    stageLabel = '终态归档（最终证明未留存）';
    stageTone = 'warn';
  }

  return {
    stageLabel,
    stageTone,
    hasCompleteFinalizedProof,
    baseAsset,
    validToMs,
    rolloverStateLabel,
    provisionalStateLabel,
    provisionalBlockNumber,
    provisionalBlockHash,
    provisionalSellRaw,
    provisionalBuyRaw,
    finalizedProofVersion,
    finalizedBlockHash,
    finalizedAnchorHash,
    accountedBaseRaw: accounted.toString(),
    pendingClaimBaseRaw: pendingClaim.toString(),
    pendingClaimSource,
    overAccountedBaseRaw: overAccounted.toString(),
    positionId: nonEmptyTrimmed(order.positionId),
  };
}

export type ApyxPositionStatus = 'provisional_hedging' | 'provisional_hedged' | 'hedging' | 'hedged' | 'unwinding' | 'closed' | 'attention';

export interface ApyxPositionRecord {
  id: string;
  binanceAccountKey?: string | null;
  mode: ApyxExecMode;
  walletMode: ApyxWalletMode;
  vaultAddress: string | null;
  tradingAddress: string | null;
  venue?: ApyxOrderVenue;
  baseAsset?: ApyxBaseAsset;
  entryVaultRate?: number | null;
  kyberOrderHash?: string | null;
  sourceFillTxHash?: string | null;
  sourceFillLogIndex?: number | null;
  status: ApyxPositionStatus;
  apxQtyRaw: string;
  apxSoldRaw: string;
  entryUsdcRaw: string;
  exitUsdcRaw: string;
  entryAvgPriceUsd: number;
  exitAvgPriceUsd: number | null;
  anchorCrAtEntry: number;
  hedgeRatio: number;
  targetStrcQty: string;
  hedgedStrcQty: string;
  unwoundStrcQty: string;
  hedgeAvgPrice: string | null;
  unwindAvgPrice: string | null;
  hedgeFeeUsd: number;
  realizedPnlUsd: number | null;
  openedAt: number;
  closedAt: number | null;
  updatedAt: number;
  attentionReason: string | null;
}

export type ApyxHedgeRole = 'hedge' | 'unwind';

export function estimatedStrcFeeUsd(notional: string): number {
  return Number((Number(notional) * 0.00045).toFixed(4));
}

/** 账户身份、环境和交易模式决定对冲归属。同一主体可轮换凭据。 */
export function hedgeAccountKey(binding?: Pick<AccountBinding, 'venue' | 'environment' | 'accountId' | 'accountMode'>): string | null {
  return binding?.venue === 'binance' ? `${accountKey(binding)}:${binding.accountMode}` : null;
}

export function isPositionApxCleared(pos: ApyxPositionRecord): boolean {
  const total = BigInt(pos.apxQtyRaw);
  const sold = BigInt(pos.apxSoldRaw);
  return sold >= total || (total > 0n && sold * 1000n >= total * 995n);
}

export type ApyxHedgeStatus = 'inflight' | 'unknown' | 'filled' | 'partial' | 'rejected' | 'canceled';

export interface ApyxHedgeRecord {
  clientOrderId: string;
  binanceAccountKey?: string | null;
  positionId: string;
  mode: ApyxExecMode;
  role: ApyxHedgeRole;
  attempt: number;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'short';
  reduceOnly: boolean;
  orderType: 'LIMIT_IOC' | 'LIMIT_GTX' | 'MARKET';
  limitPrice: string | null;
  qty: string;
  filledQty: string;
  avgPrice: string | null;
  feeUsd: number | null;
  status: ApyxHedgeStatus;
  remoteId: string | null;
  sentAt: number;
  ackAt: number | null;
  error: string | null;
}

export type ApproveTxStatus = 'prepared' | 'sent' | 'confirmed' | 'reverted' | 'replaced' | 'rejected' | 'unverified';

export interface ApyxApproveTxRecord {
  txHash: string;
  owner: string;
  token: 'USDC' | 'apxUSD';
  spender: string;
  amountRaw: string;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  status: ApproveTxStatus;
  blockNumber: number | null;
  blockHash: string | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
}

export type KyberOrderSide = 'buy' | 'sell';
export type KyberOrderStatus =
  | 'prepared'
  | 'open'
  | 'partial'
  | 'canceling'
  | 'filled'
  | 'canceled'
  | 'expired'
  | 'rejected'
  | 'unknown'
  | 'attention';

export function isTrackingKyberStatus(status: KyberOrderStatus): boolean {
  return status === 'prepared' || status === 'open' || status === 'partial' || status === 'canceling' || status === 'unknown';
}

export interface ApyxKyberOrderRecord {
  orderHash: string;
  binanceAccountKey?: string | null;
  mode: ApyxExecMode;
  walletMode: ApyxWalletMode;
  vaultAddress: string | null;
  operatorAddress: string | null;
  baseAsset: ApyxBaseAsset;
  side: KyberOrderSide;
  tierIndex: number | null;
  positionId: string | null;
  owner: string;
  makerAsset: string;
  takerAsset: string;
  makingAmountRaw: string;
  takingAmountRaw: string;
  filledMakingRaw: string;
  filledTakingRaw: string;
  accountedTakingRaw: string;
  feeBps: number;
  feeConfig: string;
  salt: string;
  predicateHex: string;
  orderJson: string;
  limitPriceUsd: number;
  anchorCrAtCreate: number;
  entryVaultRate: number | null;
  discountPct: number | null;
  expiredAt: number;
  protocolNonce: string;
  status: KyberOrderStatus;
  createdAt: number;
  updatedAt: number;
  cancelRequestedAt: number | null;
  error: string | null;
}

export type KyberFillEventState =
  | 'provisional_hedging'
  | 'provisional_hedged'
  | 'dust_accumulated'
  | 'finalized'
  | 'reorg_reverted';

export interface ApyxKyberFillEventRecord {
  txHash: string;
  logIndex: number;
  orderHash: string;
  baseAsset: ApyxBaseAsset;
  makingAmountRaw: string;
  takingAmountRaw: string;
  feeAmountRaw: string;
  blockNumber: number;
  blockHash: string;
  confirmations: number;
  state: KyberFillEventState;
  positionId: string | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
}

export interface ApyxKyberDustRecord {
  baseAsset: ApyxBaseAsset;
  walletAddress: string;
  accumulatedQtyRaw: string;
  accumulatedUsdcRaw: string;
  accumulatedFeeRaw: string;
  updatedAt: number;
}

export type ApyxVaultTxKind =
  | 'invalidate_orders'
  | 'bump_epoch'
  | 'emergency_pause'
  | 'cancel_kyber_orders'
  | 'advance_kyber_nonce';

export interface ApyxVaultTxRecord {
  txHash: string;
  vaultAddress: string;
  operatorAddress: string;
  kind: ApyxVaultTxKind;
  orderUids: string[];
  kyberOrdersJson?: string | null;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  status: ApproveTxStatus;
  blockNumber: number | null;
  blockHash: string | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
}

export interface ApyxCommandRecord {
  requestId: string;
  subject: string;
  operation: string;
  state: 'accepted' | 'rejected';
  rejectionCode: 'invalid_request' | 'precondition_failed' | 'not_permitted' | null;
  referenceKind: string;
  referenceId: string;
  payloadHash: string;
  responseJson: string;
  acceptedAt: number;
}

export type ApyxAutoResumeState = 'idle' | 'pending' | 'resumed' | 'blocked';

export interface ApyxAutoResumeView {
  state: ApyxAutoResumeState;
  targetStatus: 'running' | 'paused' | null;
  targetMode: 'observe' | 'live' | null;
  message: string | null;
  at: number | null;
  attempts: number;
  lastError: string | null;
}

export function idleAutoResumeView(): ApyxAutoResumeView {
  return {
    state: 'idle',
    targetStatus: null,
    targetMode: null,
    message: null,
    at: null,
    attempts: 0,
    lastError: null,
  };
}

export interface ApyxExecWalletFingerprint {
  mode: ApyxWalletMode;
  tradingAddress: string;
  operatorAddress: string;
  vaultAddress: string | null;
  expectedOwner: string | null;
  expectedCodeHash: string | null;
  domainName: string | null;
  domainVersion: string | null;
}

export interface ApyxExecRuntimeIntent {
  version: 1;
  desiredStatus: 'running' | 'paused';
  mode: ApyxExecMode;
  configRevision: number;
  walletFingerprint: ApyxExecWalletFingerprint | null;
  binanceAccountKey: string | null;
  updatedAt: number;
  /** P2-3：优雅停机 drain() 落盘时间戳，用于启动时检查停机时长 TTL（超期拒绝无人工确认自启）。 */
  drainedAt?: number | null;
}

const ETH_ADDR_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const ETH_ZERO_ADDR_RE = /^0x0{40}$/i;
const ETH_HASH_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_CODE_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';
const EMPTY_CODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const EXEC_FP_ALLOWED_KEYS = new Set([
  'mode',
  'tradingAddress',
  'operatorAddress',
  'vaultAddress',
  'expectedOwner',
  'expectedCodeHash',
  'domainName',
  'domainVersion',
]);

function isNonZeroAddrHex(value: unknown): value is string {
  return typeof value === 'string' && ETH_ADDR_HEX_RE.test(value) && !ETH_ZERO_ADDR_RE.test(value);
}

function isValidCodeHashHex(value: unknown): value is string {
  if (typeof value !== 'string' || !ETH_HASH_HEX_RE.test(value)) return false;
  const low = value.toLowerCase();
  return low !== ZERO_CODE_HASH && low !== EMPTY_CODE_HASH;
}

function isValidDomainText(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= maxLen && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function parseApyxExecRuntimeIntent(
  raw: string,
): { ok: true; intent: ApyxExecRuntimeIntent } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'runtime_intent JSON 损坏' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'runtime_intent 格式无效' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return { ok: false, error: `不支持的 runtime_intent 版本：${String(obj.version)}` };
  if (obj.desiredStatus !== 'running' && obj.desiredStatus !== 'paused') {
    return { ok: false, error: 'runtime_intent.desiredStatus 无效' };
  }
  if (obj.mode !== 'observe' && obj.mode !== 'live') {
    return { ok: false, error: 'runtime_intent.mode 无效' };
  }
  if (typeof obj.configRevision !== 'number' || !Number.isSafeInteger(obj.configRevision) || obj.configRevision < 1) {
    return { ok: false, error: 'runtime_intent.configRevision 无效' };
  }
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt) || obj.updatedAt <= 0) {
    return { ok: false, error: 'runtime_intent.updatedAt 无效' };
  }
  let drainedAt: number | null = null;
  if (obj.drainedAt !== undefined && obj.drainedAt !== null) {
    if (typeof obj.drainedAt !== 'number' || !Number.isFinite(obj.drainedAt) || obj.drainedAt <= 0) {
      return { ok: false, error: 'runtime_intent.drainedAt 无效' };
    }
    drainedAt = obj.drainedAt;
  }

  if (obj.mode === 'observe') {
    if (obj.walletFingerprint !== null && obj.walletFingerprint !== undefined) {
      return { ok: false, error: 'observe 模式的 walletFingerprint 必须为 null' };
    }
    if (obj.binanceAccountKey !== null && obj.binanceAccountKey !== undefined) {
      return { ok: false, error: 'observe 模式的 binanceAccountKey 必须为 null' };
    }
    return {
      ok: true,
      intent: {
        version: 1,
        desiredStatus: obj.desiredStatus,
        mode: 'observe',
        configRevision: obj.configRevision,
        walletFingerprint: null,
        binanceAccountKey: null,
        updatedAt: obj.updatedAt,
        ...(drainedAt !== null ? { drainedAt } : {}),
      },
    };
  }

  const fp = obj.walletFingerprint;
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) {
    return { ok: false, error: 'live 模式缺少有效的 walletFingerprint' };
  }
  const fpObj = fp as Record<string, unknown>;
  for (const key of Object.keys(fpObj)) {
    if (!EXEC_FP_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `walletFingerprint 包含不兼容的旧版或未知字段：${key}` };
    }
  }
  if (fpObj.mode !== 'eoa' && fpObj.mode !== 'vault') {
    return { ok: false, error: 'walletFingerprint.mode 无效' };
  }
  if (!isNonZeroAddrHex(fpObj.tradingAddress)) {
    return { ok: false, error: 'walletFingerprint.tradingAddress 无效' };
  }
  if (!isNonZeroAddrHex(fpObj.operatorAddress)) {
    return { ok: false, error: 'walletFingerprint.operatorAddress 无效' };
  }
  let vaultAddress: string | null = null;
  let expectedOwner: string | null = null;
  let expectedCodeHash: string | null = null;
  let domainName: string | null = null;
  let domainVersion: string | null = null;
  if (fpObj.mode === 'vault') {
    if (!isNonZeroAddrHex(fpObj.vaultAddress)) {
      return { ok: false, error: 'vault 模式 walletFingerprint.vaultAddress 无效' };
    }
    if (!isNonZeroAddrHex(fpObj.expectedOwner)) {
      return { ok: false, error: 'vault 模式 walletFingerprint.expectedOwner 缺失或无效' };
    }
    if (!isValidCodeHashHex(fpObj.expectedCodeHash)) {
      return { ok: false, error: 'vault 模式 walletFingerprint.expectedCodeHash 缺失或无效' };
    }
    if (!isValidDomainText(fpObj.domainName, 64)) {
      return { ok: false, error: 'vault 模式 walletFingerprint.domainName 缺失或无效' };
    }
    if (!isValidDomainText(fpObj.domainVersion, 32)) {
      return { ok: false, error: 'vault 模式 walletFingerprint.domainVersion 缺失或无效' };
    }
    vaultAddress = fpObj.vaultAddress.toLowerCase();
    expectedOwner = fpObj.expectedOwner.toLowerCase();
    expectedCodeHash = fpObj.expectedCodeHash.toLowerCase();
    domainName = fpObj.domainName.trim();
    domainVersion = fpObj.domainVersion.trim();
  } else {
    if (
      (fpObj.vaultAddress !== null && fpObj.vaultAddress !== undefined)
      || (fpObj.expectedOwner !== null && fpObj.expectedOwner !== undefined)
      || (fpObj.expectedCodeHash !== null && fpObj.expectedCodeHash !== undefined)
      || (fpObj.domainName !== null && fpObj.domainName !== undefined)
      || (fpObj.domainVersion !== null && fpObj.domainVersion !== undefined)
    ) {
      return { ok: false, error: 'eoa 模式 walletFingerprint 的金库专属字段必须为 null' };
    }
  }
  if (typeof obj.binanceAccountKey !== 'string' || !obj.binanceAccountKey.trim()) {
    return { ok: false, error: 'live 模式缺少有效的 binanceAccountKey' };
  }

  return {
    ok: true,
    intent: {
      version: 1,
      desiredStatus: obj.desiredStatus,
      mode: 'live',
      configRevision: obj.configRevision,
      walletFingerprint: {
        mode: fpObj.mode,
        tradingAddress: fpObj.tradingAddress.toLowerCase(),
        operatorAddress: fpObj.operatorAddress.toLowerCase(),
        vaultAddress,
        expectedOwner,
        expectedCodeHash,
        domainName,
        domainVersion,
      },
      binanceAccountKey: obj.binanceAccountKey.trim(),
      updatedAt: obj.updatedAt,
      ...(drainedAt !== null ? { drainedAt } : {}),
    },
  };
}
