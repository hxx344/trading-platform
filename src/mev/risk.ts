// 以太坊主网 PBS 风控参数、绝对利润动态贿赂出价与账户级闸门（docs/mev.md）。纯计算，不联网、不读库。
import { DEFAULT_ETH_BUILDERS, validBuilderUrl } from '../eth/endpoints.ts';
import type { EthSubmitMode } from '../eth/builder-client.ts';

/** 主网 12 秒出块，按区块自身时间允许滞后两个区块。 */
export const MAX_HEAD_LAG_SEC = 24;
export interface TradingHead { number: number; hash: string; timestamp: number; baseFee: bigint }

/** 异步模拟后还须核对原来的区块，不能借用新块或同高度另一分叉的时效。 */
export function freshHead(head: TradingHead | null, at: number, expected?: TradingHead): head is TradingHead {
  if (!head || !Number.isSafeInteger(head.number) || head.number <= 0 || !Number.isSafeInteger(head.timestamp) || head.timestamp <= 0) return false;
  const blockMs = head.timestamp * 1000;
  return Number.isSafeInteger(blockMs) && blockMs <= at && at - blockMs <= MAX_HEAD_LAG_SEC * 1000
    && (!expected || (head.number === expected.number && head.hash === expected.hash && head.timestamp === expected.timestamp));
}

export interface Settings {
  /** 扣掉主网基础 Gas 与 Builder 贿赂后的最低归 owner 净利（美元）。 */
  minNetUsd: number;
  /** 归 owner 净利至少是基础 Gas 费用的多少倍。 */
  gasMultiple: number;
  /** 单笔 gas 上限。 */
  maxGasLimit: number;
  /** 每个 UTC 日的 gas 支出上限（ETH，不含从套利利润支付的 coinbase 贿赂）。 */
  dailyGasBudgetEth: number;
  /** 连续多少笔上链回滚后停实盘。 */
  maxConsecutiveReverts: number;
  /** 热钱包余额低于它（ETH）即停实盘。 */
  minWalletEth: number;
  /** 单笔闪电兑换/闪电贷的名义上限（美元）。 */
  maxNotionalUsd: number;
  /** 现货价上毛收益超过多少基点才模拟。 */
  minEdgeBps: number;
  /** 池子两侧储备合计低于它（美元）不参与。 */
  minDepthUsd: number;
  /** 扣掉基础 Gas 后的可用利润中，付给 Builder（coinbase 贿赂或优先费）的比例（0–0.95）。 */
  bribeShare: number;
  /** 链上最低净利比例（对扣贿赂后的预期净利打折，且保证不亏基础 Gas）。 */
  minProfitRatio: number;
  /** 每个区块最多模拟多少条环路。 */
  maxSimulationsPerBlock: number;
  /** 提交通道：默认 bundle（多 Builder 私有发单，失败零 Gas 且绝不滑落公开内存池）。 */
  submitMode: EthSubmitMode;
  /** 私有 Bundle 连续扇出块数（1–3，默认 1 瞄准 N+1）。 */
  bundleBlockSpan: number;
  /** 私有 Builder / Relay 纯净源站 HTTPS 列表。 */
  builderEndpoints: string[];
  /** 是否开启 Flashbots MEV-Share SSE 同块 Backrun。 */
  mevShareEnabled: boolean;
  /** MEV-Share 向目标交易返佣比例（0–90%）。 */
  mevShareRefundPct: number;
  /** 是否开启本地节点 Mempool（newPendingTransactions）同块 Backrun。 */
  mempoolBackrunEnabled: boolean;
  /** 是否开启长尾池自动发现（发现后须经 eth_call 防蜜罐检验才入目录）。 */
  longTailDiscoveryEnabled: boolean;
  /** 远端 Worker 与主平台失联超过多少秒自动退回观察模式（0 = 关闭死手开关，自主按本地硬风控运行）。 */
  maxControlDisconnectSec: number;
}

export const DEFAULT_SETTINGS: Settings = {
  minNetUsd: 5,
  gasMultiple: 1.5,
  maxGasLimit: 1_500_000,
  dailyGasBudgetEth: 0.05,
  maxConsecutiveReverts: 5,
  minWalletEth: 0.05,
  maxNotionalUsd: 100_000,
  minEdgeBps: 5,
  minDepthUsd: 50_000,
  bribeShare: 0.7,
  minProfitRatio: 0.5,
  maxSimulationsPerBlock: 5,
  submitMode: 'bundle',
  bundleBlockSpan: 1,
  builderEndpoints: [...DEFAULT_ETH_BUILDERS],
  mevShareEnabled: false,
  mevShareRefundPct: 50,
  mempoolBackrunEnabled: false,
  longTailDiscoveryEnabled: false,
  maxControlDisconnectSec: 0,
};

type NumKey =
  | 'minNetUsd' | 'gasMultiple' | 'maxGasLimit' | 'dailyGasBudgetEth' | 'maxConsecutiveReverts'
  | 'minWalletEth' | 'maxNotionalUsd' | 'minEdgeBps' | 'minDepthUsd' | 'bribeShare'
  | 'minProfitRatio' | 'maxSimulationsPerBlock' | 'bundleBlockSpan' | 'mevShareRefundPct' | 'maxControlDisconnectSec';

const NUM_RANGES: Record<NumKey, readonly [number, number, boolean]> = {
  minNetUsd: [0.01, 50_000, false],
  gasMultiple: [1, 100, false],
  maxGasLimit: [200_000, 5_000_000, true],
  dailyGasBudgetEth: [0.0005, 5, false],
  maxConsecutiveReverts: [1, 50, true],
  minWalletEth: [0.001, 5, false],
  maxNotionalUsd: [100, 5_000_000, false],
  minEdgeBps: [0, 500, false],
  minDepthUsd: [1_000, 500_000_000, false],
  bribeShare: [0, 0.95, false],
  minProfitRatio: [0.1, 1, false],
  maxSimulationsPerBlock: [1, 20, true],
  bundleBlockSpan: [1, 3, true],
  mevShareRefundPct: [0, 90, true],
  maxControlDisconnectSec: [0, 3_600, true],
};

const NUM_LABELS: Record<NumKey, string> = {
  minNetUsd: '最低净利',
  gasMultiple: '净利对基础费用倍数',
  maxGasLimit: '单笔 gas 上限',
  dailyGasBudgetEth: '每日 gas 预算',
  maxConsecutiveReverts: '连续回滚熔断笔数',
  minWalletEth: '钱包余额下限',
  maxNotionalUsd: '单笔名义上限',
  minEdgeBps: '粗筛毛收益门槛',
  minDepthUsd: '池子最小深度',
  bribeShare: 'Builder 贿赂占利润比例',
  minProfitRatio: '链上最低净利比例',
  maxSimulationsPerBlock: '每区块模拟条数',
  bundleBlockSpan: 'Bundle 跨块扇出数',
  mevShareRefundPct: 'MEV-Share 返佣比例',
  maxControlDisconnectSec: '控制面失联停机秒数',
};

const BOOL_KEYS = ['mevShareEnabled', 'mempoolBackrunEnabled', 'longTailDiscoveryEnabled'] as const;
const VALID_SUBMIT_MODES = new Set<EthSubmitMode>(['bundle', 'private_tx', 'public_rpc']);
const ALLOWED_KEYS = new Set<string>([...Object.keys(NUM_RANGES), ...BOOL_KEYS, 'submitMode', 'builderEndpoints']);

export class SettingsError extends Error {
  constructor(message: string) { super(message); this.name = 'SettingsError'; }
}

/** 校验整份风控与策略参数；未知键、缺键或越界值一律拒绝。 */
export function parseSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SettingsError('参数须为对象');
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).filter(k => !ALLOWED_KEYS.has(k));
  if (unknown.length) throw new SettingsError(`不认识的参数：${unknown.join('、').slice(0, 100)}`);

  const result: Settings = { ...DEFAULT_SETTINGS, builderEndpoints: [] };
  for (const key of Object.keys(NUM_RANGES) as NumKey[]) {
    const value = obj[key];
    const [low, high, integer] = NUM_RANGES[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high || (integer && !Number.isInteger(value))) {
      throw new SettingsError(`${NUM_LABELS[key]}须为 ${low} 到 ${high} 之间的${integer ? '整数' : '数'}`);
    }
    if (key === 'maxControlDisconnectSec' && value > 0 && value < 60) {
      throw new SettingsError('控制面失联停机秒数须为 0（关闭）或 60 到 3600 之间的整数');
    }
    result[key] = value;
  }
  for (const key of BOOL_KEYS) {
    const value = obj[key];
    if (typeof value !== 'boolean') throw new SettingsError(`${key} 须为布尔值`);
    result[key] = value;
  }
  const submitMode = obj.submitMode;
  if (submitMode !== 'bundle' && submitMode !== 'private_tx' && submitMode !== 'public_rpc') {
    throw new SettingsError('提交通道须为 bundle、private_tx 或 public_rpc');
  }
  result.submitMode = submitMode;

  if (!Array.isArray(obj.builderEndpoints) || obj.builderEndpoints.length > 12) {
    throw new SettingsError('Builder 端点列表须为最多 12 个纯净 HTTPS 地址的数组');
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of obj.builderEndpoints) {
    if (typeof item !== 'string') throw new SettingsError('Builder 端点须为字符串');
    const trimmed = item.trim().replace(/\/+$/, '');
    if (!validBuilderUrl(trimmed)) throw new SettingsError('Builder 端点不合法（须为纯净 https://<host>，不含凭据与查询参数）');
    if (!seen.has(trimmed.toLowerCase())) { seen.add(trimmed.toLowerCase()); deduped.push(trimmed); }
  }
  if ((result.submitMode === 'bundle' || result.submitMode === 'private_tx') && deduped.length === 0) {
    throw new SettingsError('私有发单模式下至少保留 1 个 Builder 端点');
  }
  result.builderEndpoints = deduped;
  return result;
}

/** 读库里存的参数：缺的新键补默认值（兼容旧版字段 tipShare -> bribeShare），整份不合规时退回默认。 */
export function storedSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SETTINGS, builderEndpoints: [...DEFAULT_ETH_BUILDERS] };
  const obj = raw as Record<string, unknown>;
  const migrated: Record<string, unknown> = { ...DEFAULT_SETTINGS, builderEndpoints: [...DEFAULT_ETH_BUILDERS] };
  for (const [key, val] of Object.entries(obj)) {
    if (ALLOWED_KEYS.has(key)) migrated[key] = val;
    else if (key === 'tipShare' && obj.bribeShare === undefined && typeof val === 'number') migrated.bribeShare = val;
  }
  try { return parseSettings(migrated); } catch { return { ...DEFAULT_SETTINGS, builderEndpoints: [...DEFAULT_ETH_BUILDERS] }; }
}

const WEI = 1e18;
export const weiToEth = (wei: bigint): number => Number(wei) / WEI;
/** 公开内存池或非 WETH 优先费竞价下限：0.1 gwei。 */
export const MIN_TIP_WEI = 100_000_000n;
/** 单笔优先费（按 gasLimit 计）最多占每日 gas 预算的比例，防异常估值掏空预算。 */
export const MAX_TIP_BUDGET_SHARE = 0.25;
/** gas 上限取估算值的 1.3 倍。 */
const gasLimitOf = (estimate: bigint): bigint => estimate * 13n / 10n;

export interface PlanInput {
  /** 模拟得到的毛利润（起始代币最小单位，尚未扣 coinbase 贿赂）。 */
  profit: bigint;
  startDecimals: number;
  startUsd: number;
  /** 起始代币是否为 WETH（仅 WETH 起点可走合约内 block.coinbase ETH 贿赂）。 */
  startIsWeth: boolean;
  ethUsd: number;
  gasEstimate: bigint;
  baseFee: bigint;
  settings: Settings;
  /** 公共池同 nonce 替换时的费用下限；私有 Bundle 无需替换加价。 */
  feeFloor?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
}

export type Plan =
  | {
      ok: true;
      gasLimit: bigint;
      maxPriorityFeePerGas: bigint;
      maxFeePerGas: bigint;
      minProfit: bigint;
      bribeWei: bigint;
      bribeBps: number;
      profitUsd: number;
      bribeUsd: number;
      costUsd: number;
      netUsd: number;
      worstCostWei: bigint;
    }
  | { ok: false; reason: string; profitUsd: number; bribeUsd: number; costUsd: number; netUsd: number };

function safeScaledUnits(ratio: number, decimals: number, roundUp: boolean): bigint | null {
  if (!Number.isFinite(ratio) || ratio < 0 || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  if (ratio === 0) return 0n;
  const direct = ratio * 10 ** decimals;
  if (Number.isFinite(direct) && direct <= Number.MAX_SAFE_INTEGER) {
    return BigInt(roundUp ? Math.ceil(direct) : Math.floor(direct));
  }
  const [mantStr, expStr] = ratio.toExponential(14).split('e');
  const digits = BigInt(mantStr!.replace('.', ''));
  const shift = Number(expStr!) - 14 + decimals;
  if (shift >= 0) return digits * (10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return roundUp ? (digits + divisor - 1n) / divisor : digits / divisor;
}

/** 按主网 PBS 绝对利润模型测算：优先从 WETH 利润付 block.coinbase 贿赂，剩余净利须满足最低美元门槛与基础费用倍数。 */
export function planTransaction({
  profit, startDecimals, startUsd, startIsWeth, ethUsd, gasEstimate, baseFee, settings, feeFloor,
}: PlanInput): Plan {
  const validInputs = Number.isFinite(ethUsd)
    && Number.isFinite(startUsd)
    && ethUsd > 0
    && startUsd > 0
    && Number.isInteger(startDecimals)
    && startDecimals >= 0
    && startDecimals <= 36
    && profit > 0n
    && gasEstimate > 0n
    && baseFee >= 0n;
  const rawProfitUsd = validInputs ? (Number(profit) / 10 ** startDecimals) * startUsd : 0;
  const profitUsd = Number.isFinite(rawProfitUsd) ? rawProfitUsd : 0;
  const fail = (reason: string, costUsd = 0, bribeUsd = 0): Plan => ({
    ok: false, reason, profitUsd, bribeUsd, costUsd, netUsd: profitUsd - costUsd - bribeUsd,
  });
  if (!validInputs || !(profitUsd > 0)) return fail('测算依据无效');

  const gasLimit = gasLimitOf(gasEstimate);
  if (gasLimit > BigInt(settings.maxGasLimit)) return fail(`预估 gas ${gasLimit} 超过单笔上限 ${settings.maxGasLimit}`);

  const usdOf = (wei: bigint): number => weiToEth(wei) * ethUsd;
  const baseGasWei = gasEstimate * baseFee;
  const baseCostUsd = usdOf(baseGasWei);
  if (!Number.isFinite(baseCostUsd)) return fail('测算依据无效');
  const scaledProfitWei = startIsWeth ? profit : safeScaledUnits(profitUsd / ethUsd, 18, false);
  if (scaledProfitWei === null) return fail('测算依据无效');
  const profitWei = scaledProfitWei;
  if (profitWei <= baseGasWei) return fail('毛利润不足以覆盖主网基础 Gas', baseCostUsd);

  const netAvailableWei = profitWei - baseGasWei;
  const useCoinbaseBribe = startIsWeth && settings.submitMode !== 'public_rpc' && settings.bribeShare > 0;

  let bribeWei = 0n;
  let bribeBps = 0;
  let tip = 0n;

  if (useCoinbaseBribe) {
    // PBS 范式：优先费设为 0（不额外动用热钱包 ETH），按可用利润绝对值向 block.coinbase 支付条件贿赂
    bribeWei = netAvailableWei * BigInt(Math.round(settings.bribeShare * 10_000)) / 10_000n;
    // 同步给合约传入保守 bribeBps（BigInt 向下取整且不超过 9500），避免向上取整导致合约内 pctBribe > bribeWei 触发自回滚
    const floorBps = profitWei > 0n ? Number((bribeWei * 10_000n) / profitWei) : 0;
    bribeBps = Math.min(9_500, Math.max(0, floorBps));
    tip = 0n;
  } else {
    // 非 WETH 起点或公开内存池模式：走 EIP-1559 priorityFee 竞价并受日预算 25% 硬顶约束
    tip = netAvailableWei * BigInt(Math.round(settings.bribeShare * 10_000)) / 10_000n / gasEstimate;
    const tipCap = BigInt(Math.floor(settings.dailyGasBudgetEth * MAX_TIP_BUDGET_SHARE * WEI)) / gasLimit;
    if (tip > tipCap) tip = tipCap;
    if (tip < MIN_TIP_WEI) tip = MIN_TIP_WEI;
  }

  let maxFee = baseFee * 3n + tip;
  if (feeFloor && settings.submitMode === 'public_rpc') {
    const bump = (value: bigint) => value * 5n / 4n + 1n;
    if (tip < bump(feeFloor.maxPriorityFeePerGas)) tip = bump(feeFloor.maxPriorityFeePerGas);
    if (maxFee < bump(feeFloor.maxFeePerGas)) maxFee = bump(feeFloor.maxFeePerGas);
    if (maxFee < baseFee + tip) maxFee = baseFee + tip;
  }

  const gasCostWei = gasEstimate * (baseFee + tip);
  const costUsd = usdOf(gasCostWei);
  const bribeUsd = usdOf(bribeWei);
  if (!Number.isFinite(costUsd) || !Number.isFinite(bribeUsd)) return fail('测算依据无效');
  const netUsd = profitUsd - costUsd - bribeUsd;

  if (netUsd < settings.minNetUsd) return fail(`净利 ${netUsd.toFixed(2)} 美元低于门槛 ${settings.minNetUsd}`, costUsd, bribeUsd);
  if (baseCostUsd > 0 && netUsd < settings.gasMultiple * baseCostUsd) return fail(`净利不到基础 Gas 的 ${settings.gasMultiple} 倍`, costUsd, bribeUsd);

  // 链上 minProfit（扣贿赂后归 owner 的下限）：既不低于模拟净利打折，也不低于这笔的 Gas 成本
  const expectedOwnerProfit = profit - (startIsWeth ? bribeWei : 0n);
  if (expectedOwnerProfit <= 0n) return fail('贿赂后无剩余利润', costUsd, bribeUsd);
  const ratio = expectedOwnerProfit * BigInt(Math.round(settings.minProfitRatio * 10_000)) / 10_000n;
  const gasInStart = safeScaledUnits(costUsd / startUsd, startDecimals, true);
  if (gasInStart === null) return fail('测算依据无效', costUsd, bribeUsd);
  const minProfit = ratio > gasInStart ? ratio : gasInStart;
  if (minProfit > expectedOwnerProfit) return fail('Gas 费用超过扣贿赂后的预期净利', costUsd, bribeUsd);

  return {
    ok: true,
    gasLimit,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: maxFee,
    minProfit,
    bribeWei,
    bribeBps,
    profitUsd,
    bribeUsd,
    costUsd,
    netUsd,
    worstCostWei: gasLimit * maxFee,
  };
}

export interface GateInput {
  settings: Settings;
  spentTodayWei: bigint;
  requiredWei: bigint;
  walletWei: bigint;
  consecutiveReverts: number;
}

export function gate({ settings, spentTodayWei, requiredWei, walletWei, consecutiveReverts }: GateInput): { reason: string; halt: boolean } | null {
  if (consecutiveReverts >= settings.maxConsecutiveReverts) return { reason: `连续 ${consecutiveReverts} 笔上链回滚`, halt: true };
  if (weiToEth(walletWei) < settings.minWalletEth) return { reason: `热钱包余额 ${weiToEth(walletWei).toFixed(6)} ETH 低于下限 ${settings.minWalletEth}`, halt: true };
  if (weiToEth(spentTodayWei + requiredWei) > settings.dailyGasBudgetEth) {
    return { reason: `今日 gas 预算 ${settings.dailyGasBudgetEth} ETH 不够这一笔`, halt: weiToEth(spentTodayWei) >= settings.dailyGasBudgetEth };
  }
  if (walletWei < requiredWei) return { reason: '热钱包余额不够支付这一笔的最坏费用', halt: false };
  return null;
}

export const utcDayStart = (at: number): number => Math.floor(at / 86_400_000) * 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
export const beijingDayStart = (at: number): number => utcDayStart(at + BEIJING_OFFSET_MS) - BEIJING_OFFSET_MS;
