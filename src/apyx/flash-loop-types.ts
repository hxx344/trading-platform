// Apyx apyUSD 单块原子循环贷基础设施：共享类型、配置硬边界校验、防周末陈旧 CR 爆仓 LTV 与动态缩量数学（R3，L208）。
// 全程零外部运行时依赖；链上数量、LTV 护栏、闪电贷缩量与 Binance 对冲量均以 BigInt 精确整数计算，绝不过早浮点化。
import { ContractError } from '../contracts.ts';
import { decimal, floorToStep, fromUnits, units } from '../decimal.ts';

export type FlashLoopMode = 'observe' | 'live';
export type FlashLoopStatus = 'stopped' | 'running' | 'paused' | 'halted';
/** 路由类型：实盘仅执行白名单路由器（paraswap / pendle），direct 仅用于链上只读参考基准及历史库记录展示。 */
export type FlashLoopRouterMode = 'direct' | 'paraswap' | 'pendle';
export type FlashLoopExecutableRouterMode = 'paraswap' | 'pendle';
export type FlashLoopRouterPreference = 'auto' | 'paraswap' | 'pendle';
export type FlashLoopSubmitMode = 'bundle' | 'private_tx' | 'public_rpc';

/** 以太坊主网单块循环贷白名单核心地址与常量（已在主网块 26572143 实证）。 */
export const FLASH_LOOP_CONTRACTS = {
  paraswapV62: '0x6A000F20005980200259B80c5102003040001068',
  pendleV4: '0x888888888889758F76e7103c6CbF23ABbF58F946',
  unlockReceipt: '0x9bf51f33955ec70f87c4b5c49441815589043237',
  morphoApyUsdcMarketId: '0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291',
  morphoApyUsdcOracle: '0xff1487BDa8049a536F912e41E27B82a8A3845862',
  morphoApyUsdcIrm: '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC',
} as const;

export const MORPHO_APY_USDC_LLTV_BPS = 8_600;
export const MORPHO_APY_USDC_LLTV_18 = 860_000_000_000_000_000n;

export const FLASH_LOOP_WALLET_FILE = 'apyx-flash-loop-wallet.json';
export const FLASH_LOOP_DB_FILE = 'apyx-flash-loop.sqlite';

export const DEFAULT_FLASH_LOOP_BUILDERS = [
  'https://rpc.titanbuilder.xyz',
  'https://rpc.beaverbuild.org',
  'https://relay.flashbots.net',
] as const;

export interface FlashLoopConfig {
  /** 仅控制策略配置；服务冷启动仍强制 stopped，须显式启动。 */
  enabled: boolean;
  /** 相对保守实时锚 min(cappedCr, liveEstimatedCr) 的最低折价触发线（%）。 */
  minDiscountPct: number;
  /** 回归触发自动 executeDeLoop 退出的目标 CR 比率（%）。 */
  targetExitCrRatioPct: number;
  /** 单笔投入自有本金（USDC）。 */
  equityPerTradeUsdc: number;
  /** 金库在 Morpho 的总负债硬上限（USDC）。 */
  maxTotalDebtUsdc: number;
  /** 真实锚下的安全目标 LTV（%）。 */
  targetSafeLtvPct: number;
  /** 紧急减仓触发 LTV（%，须至少高于 targetSafeLtvPct 3 个百分点）。 */
  emergencyDeLoopLtvPct: number;
  /** Morpho 池可用 USDC 最低准入门槛（低于此拒绝开新杠杆仓）。 */
  minMorphoAvailableUsdc: number;
  /** 单笔最多借走当前 Morpho 可用 USDC 的比例（%，留安全缓冲防竞态 revert）。 */
  morphoLiquidityBufferPct: number;
  /** Morpho 借款年化利率上限（%，超限暂停新开循环贷）。 */
  maxMorphoBorrowApyPct: number;
  /** 路由偏好：auto 并行比价 ParaSwap V6.2 + Pendle V4 + Direct Curve/Vault。 */
  routerPreference: FlashLoopRouterPreference;
  /** 兑换允许最大滑点（bps）。 */
  maxSlippageBps: number;
  /** 交易提交通道：默认 bundle 私有防夹且失败零 Gas。 */
  submitMode: FlashLoopSubmitMode;
  /** EIP-1559 maxFeePerGas 上限（gwei）。 */
  maxGasGwei: number;
  /** EIP-1559 maxPriorityFeePerGas 矿工小费（gwei）。 */
  priorityFeeGwei: number;
  /** 热钱包 ETH Gas 最低警戒线（ETH）。 */
  minEthGas: number;
  /** 链上交易 deadlineBlock 相对当前块高偏移（默认 2，瞄准 N+1..N+2）。 */
  blockDeadlineOffset: number;
  /** 私有 Builder / Relay 纯净源站 HTTPS 端点列表（严禁带路径或查询参数凭据）。 */
  builderEndpoints: string[];
  /** 是否联动 Binance STRCUSDT 自动做空对冲。 */
  enableBinanceHedge: boolean;
  /** Binance STRCUSDT 对冲比率（0.5–1.0）。 */
  hedgeRatio: number;
  /** Binance STRCUSDT 对冲允许最大盘口点差（bps）。 */
  hedgeMaxSpreadBps: number;
  /** STRC 急跌熔断阈值（%）。 */
  maxStrcDropPct: number;
  /** 单笔执行后冷却时间（秒）。 */
  cooldownSec: number;
  /** 连续上链/模拟失败熔断次数阈值。 */
  maxConsecutiveReverts: number;
}

export const FLASH_LOOP_CONFIG_BOUNDS = {
  minDiscountPct: { min: 4, max: 40 },
  targetExitCrRatioPct: { min: 85, max: 105 },
  equityPerTradeUsdc: { min: 100, max: 1_000_000 },
  maxTotalDebtUsdc: { min: 0, max: 10_000_000 },
  targetSafeLtvPct: { min: 10, max: 78 },
  emergencyDeLoopLtvPct: { min: 13, max: 83, minSpreadAboveTargetPct: 3 },
  minMorphoAvailableUsdc: { min: 1_000, max: 50_000_000 },
  morphoLiquidityBufferPct: { min: 50, max: 95 },
  maxMorphoBorrowApyPct: { min: 5, max: 100 },
  maxSlippageBps: { min: 10, max: 500 },
  maxGasGwei: { min: 5, max: 500 },
  priorityFeeGwei: { min: 0.1, max: 100 },
  minEthGas: { min: 0.002, max: 5 },
  blockDeadlineOffset: { min: 1, max: 10 },
  builderEndpointsMaxCount: 8,
  hedgeRatio: { min: 0.5, max: 1.0 },
  hedgeMaxSpreadBps: { min: 10, max: 300 },
  maxStrcDropPct: { min: 1, max: 30 },
  cooldownSec: { min: 12, max: 3_600 },
  maxConsecutiveReverts: { min: 1, max: 10 },
} as const;

export const DEFAULT_FLASH_LOOP_CONFIG: FlashLoopConfig = {
  enabled: false,
  minDiscountPct: 8.0,
  targetExitCrRatioPct: 96.5,
  equityPerTradeUsdc: 2_000,
  maxTotalDebtUsdc: 50_000,
  targetSafeLtvPct: 65,
  emergencyDeLoopLtvPct: 78,
  minMorphoAvailableUsdc: 100_000,
  morphoLiquidityBufferPct: 85,
  maxMorphoBorrowApyPct: 30,
  routerPreference: 'auto',
  maxSlippageBps: 80,
  submitMode: 'bundle',
  maxGasGwei: 80,
  priorityFeeGwei: 3.0,
  minEthGas: 0.02,
  blockDeadlineOffset: 2,
  builderEndpoints: [...DEFAULT_FLASH_LOOP_BUILDERS],
  enableBinanceHedge: true,
  hedgeRatio: 0.8,
  hedgeMaxSpreadBps: 120,
  maxStrcDropPct: 5,
  cooldownSec: 60,
  maxConsecutiveReverts: 3,
};

const VALID_ROUTER_PREFERENCES = new Set<FlashLoopRouterPreference>(['auto', 'paraswap', 'pendle']);
const VALID_SUBMIT_MODES = new Set<FlashLoopSubmitMode>(['bundle', 'private_tx', 'public_rpc']);
const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/;

/** 校验 WebSocket RPC URL：允许 wss://，或本机/内网/Tailscale 自建节点的 ws://，严禁携带账密或 hash。 */
export function validWsRpcUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'wss:') return Boolean(parsed.hostname);
  return parsed.protocol === 'ws:' && PRIVATE_HOST_RE.test(parsed.hostname);
}

/** 校验私有 Builder / Relay 端点：仅允许无路径凭据、无查询参数、无账密、无 hash 的纯净源站 https://<host>[:port]。 */
export function validBuilderUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (value.includes('?') || value.includes('#')) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
  if (parsed.pathname !== '/' || parsed.search !== '') return false;
  const lowerValue = value.toLowerCase();
  return lowerValue === parsed.origin || lowerValue === `${parsed.origin}/`;
}

/** 将外部 RPC / Builder / WebSocket URL 脱敏为仅含协议与主机名，防止凭据路径或 API Key 泄露。 */
export function sanitizeEndpointLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || 'endpoint';
  } catch {
    return 'endpoint';
  }
}

/** 清理循环贷报错文本：剥离私钥、64+位十六进制凭据、自定义 RPC/WS/Builder URL 路径与查询凭据。 */
export function sanitizeFlashLoopError(error: unknown, maxLen = 200): string {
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
    .replace(/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, '[hex-redacted]')
    .replace(/\b(Bearer)\s+[^\s"'<>]+/gi, '$1 [redacted]')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[=:]\s*[^\s&"'<>]+/gi, '$1=[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen) || '未知错误';
}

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

function roundTo(value: number, scale: number): number {
  return Math.round(value * scale) / scale;
}

export function validateFlashLoopConfig(raw: unknown): FlashLoopConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_config', '循环贷配置须为 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(Object.keys(DEFAULT_FLASH_LOOP_CONFIG));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new ContractError(400, 'invalid_config', `未知配置字段：${key}`);
  }

  if (typeof obj.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'enabled 须为布尔值');
  }

  const B = FLASH_LOOP_CONFIG_BOUNDS;
  const minDiscountPct = roundTo(finiteInRange(obj.minDiscountPct, B.minDiscountPct.min, B.minDiscountPct.max, '最低折价触发线(%)'), 100);
  const targetExitCrRatioPct = roundTo(finiteInRange(obj.targetExitCrRatioPct, B.targetExitCrRatioPct.min, B.targetExitCrRatioPct.max, '回归退出目标比率(%)'), 100);
  const entryMaxCrRatioPct = roundTo(100 - minDiscountPct, 100);
  if (targetExitCrRatioPct <= entryMaxCrRatioPct) {
    throw new ContractError(400, 'invalid_config', `回归退出比率（${targetExitCrRatioPct}%）须严格高于最高开仓比率（${entryMaxCrRatioPct}%）`);
  }

  const equityPerTradeUsdc = roundTo(finiteInRange(obj.equityPerTradeUsdc, B.equityPerTradeUsdc.min, B.equityPerTradeUsdc.max, '单笔自有本金(USDC)'), 100);
  const maxTotalDebtUsdc = roundTo(finiteInRange(obj.maxTotalDebtUsdc, B.maxTotalDebtUsdc.min, B.maxTotalDebtUsdc.max, '最大总负债上限(USDC)'), 100);
  const targetSafeLtvPct = roundTo(finiteInRange(obj.targetSafeLtvPct, B.targetSafeLtvPct.min, B.targetSafeLtvPct.max, '真实锚安全目标 LTV(%)'), 100);
  const minEmergencyLtv = roundTo(targetSafeLtvPct + B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct, 100);
  const emergencyDeLoopLtvPct = roundTo(finiteInRange(obj.emergencyDeLoopLtvPct, minEmergencyLtv, B.emergencyDeLoopLtvPct.max, '紧急减仓触发 LTV(%)'), 100);

  const minMorphoAvailableUsdc = roundTo(finiteInRange(obj.minMorphoAvailableUsdc, B.minMorphoAvailableUsdc.min, B.minMorphoAvailableUsdc.max, 'Morpho 最低可用流动性(USDC)'), 100);
  const morphoLiquidityBufferPct = roundTo(finiteInRange(obj.morphoLiquidityBufferPct, B.morphoLiquidityBufferPct.min, B.morphoLiquidityBufferPct.max, 'Morpho 流动性安全缓冲比例(%)'), 100);
  const maxMorphoBorrowApyPct = roundTo(finiteInRange(obj.maxMorphoBorrowApyPct, B.maxMorphoBorrowApyPct.min, B.maxMorphoBorrowApyPct.max, 'Morpho 最高借款 APY(%)'), 100);

  if (typeof obj.routerPreference !== 'string' || !VALID_ROUTER_PREFERENCES.has(obj.routerPreference as FlashLoopRouterPreference)) {
    throw new ContractError(400, 'invalid_config', 'routerPreference 须为 auto / paraswap / pendle（通用无特征金库仅执行白名单路由器，Direct 仅作链上只读参考）');
  }
  const routerPreference = obj.routerPreference as FlashLoopRouterPreference;
  const maxSlippageBps = intInRange(obj.maxSlippageBps, B.maxSlippageBps.min, B.maxSlippageBps.max, '最大滑点(bps)');

  if (typeof obj.submitMode !== 'string' || !VALID_SUBMIT_MODES.has(obj.submitMode as FlashLoopSubmitMode)) {
    throw new ContractError(400, 'invalid_config', 'submitMode 须为 bundle / private_tx / public_rpc');
  }
  const submitMode = obj.submitMode as FlashLoopSubmitMode;

  const maxGasGwei = roundTo(finiteInRange(obj.maxGasGwei, B.maxGasGwei.min, B.maxGasGwei.max, '最高 Gas 费(gwei)'), 100);
  const priorityFeeGwei = roundTo(finiteInRange(obj.priorityFeeGwei, B.priorityFeeGwei.min, B.priorityFeeGwei.max, '优先小费(gwei)'), 100);
  if (priorityFeeGwei > maxGasGwei) {
    throw new ContractError(400, 'invalid_config', '优先小费 priorityFeeGwei 不能高于最高 Gas 费 maxGasGwei');
  }
  const minEthGas = roundTo(finiteInRange(obj.minEthGas, B.minEthGas.min, B.minEthGas.max, 'ETH Gas 警戒下限(ETH)'), 10_000);
  const blockDeadlineOffset = intInRange(obj.blockDeadlineOffset, B.blockDeadlineOffset.min, B.blockDeadlineOffset.max, '目标块偏移量');

  if (!Array.isArray(obj.builderEndpoints)) {
    throw new ContractError(400, 'invalid_config', 'builderEndpoints 须为 URL 字符串数组');
  }
  if (obj.builderEndpoints.length > B.builderEndpointsMaxCount) {
    throw new ContractError(400, 'invalid_config', `builderEndpoints 最多配置 ${B.builderEndpointsMaxCount} 个端点`);
  }
  const builderEndpoints: string[] = [];
  const seenBuilders = new Set<string>();
  for (let i = 0; i < obj.builderEndpoints.length; i++) {
    const entry = obj.builderEndpoints[i];
    if (typeof entry !== 'string' || !validBuilderUrl(entry.trim())) {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 个 Builder 端点须为纯净源站 https://<host>（严禁带路径、查询参数、账密或 hash）`);
    }
    const normalized = new URL(entry.trim()).origin;
    if (!seenBuilders.has(normalized)) {
      seenBuilders.add(normalized);
      builderEndpoints.push(normalized);
    }
  }
  if (submitMode !== 'public_rpc' && builderEndpoints.length === 0) {
    throw new ContractError(400, 'invalid_config', `${submitMode} 提交模式至少须配置 1 个 Builder 端点`);
  }

  if (typeof obj.enableBinanceHedge !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'enableBinanceHedge 须为布尔值');
  }
  const hedgeRatio = roundTo(finiteInRange(obj.hedgeRatio, B.hedgeRatio.min, B.hedgeRatio.max, 'STRC 对冲比率'), 1_000);
  const hedgeMaxSpreadBps = intInRange(obj.hedgeMaxSpreadBps, B.hedgeMaxSpreadBps.min, B.hedgeMaxSpreadBps.max, '对冲盘口点差上限(bps)');
  const maxStrcDropPct = roundTo(finiteInRange(obj.maxStrcDropPct, B.maxStrcDropPct.min, B.maxStrcDropPct.max, 'STRC 急跌熔断阈值(%)'), 100);
  const cooldownSec = intInRange(obj.cooldownSec, B.cooldownSec.min, B.cooldownSec.max, '执行冷却秒数');
  const maxConsecutiveReverts = intInRange(obj.maxConsecutiveReverts, B.maxConsecutiveReverts.min, B.maxConsecutiveReverts.max, '连续失败熔断次数');

  return {
    enabled: obj.enabled,
    minDiscountPct,
    targetExitCrRatioPct,
    equityPerTradeUsdc,
    maxTotalDebtUsdc,
    targetSafeLtvPct,
    emergencyDeLoopLtvPct,
    minMorphoAvailableUsdc,
    morphoLiquidityBufferPct,
    maxMorphoBorrowApyPct,
    routerPreference,
    maxSlippageBps,
    submitMode,
    maxGasGwei,
    priorityFeeGwei,
    minEthGas,
    blockDeadlineOffset,
    builderEndpoints,
    enableBinanceHedge: obj.enableBinanceHedge,
    hedgeRatio,
    hedgeMaxSpreadBps,
    maxStrcDropPct,
    cooldownSec,
    maxConsecutiveReverts,
  };
}

const CR_SCALE = 100_000_000n; // 1e8 精确标度
const ORACLE_PRICE_SCALE = 10n ** 36n;

function toPositiveScaled1e8(value: number): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0n;
  const scaled = BigInt(Math.round(value * 1e8));
  return scaled > 0n ? scaled : 0n;
}

/**
 * 防周末陈旧 CR 爆仓 LTV 上限公式（纯 BigInt 精确向下取整，L208）：
 *   min(vaultMaxLtvBps, floor(targetSafeLtvBps * min(cappedCr, effectiveAnchorCr) / cappedCr))
 *
 * 当美股休市期间 STRC 下跌使 effectiveAnchorCr < cappedCr 时，按比例压低当下在陈旧链上预言机口径下允许的借款 LTV，
 * 避免周一开盘 Chainlink CR 补跌瞬间击穿 86% 清算线；STRC 上涨时不突破 targetSafeLtvBps 与 vaultMaxLtvBps。
 */
export function computeRealAnchorLtvCapBps(
  targetSafeLtvBps: number,
  cappedCr: number,
  effectiveAnchorCr: number,
  vaultMaxLtvBps: number,
): number {
  if (
    !Number.isFinite(targetSafeLtvBps) || targetSafeLtvBps <= 0
    || !Number.isFinite(vaultMaxLtvBps) || vaultMaxLtvBps <= 0
  ) {
    return 0;
  }
  const capped1e8 = toPositiveScaled1e8(cappedCr);
  const effective1e8 = toPositiveScaled1e8(effectiveAnchorCr);
  if (capped1e8 <= 0n || effective1e8 <= 0n) return 0;

  const conservativeCr1e8 = effective1e8 < capped1e8 ? effective1e8 : capped1e8;
  const targetBps = BigInt(Math.floor(targetSafeLtvBps));
  const vaultMaxBps = BigInt(Math.floor(vaultMaxLtvBps));
  if (targetBps <= 0n || vaultMaxBps <= 0n) return 0;

  const adjusted = (targetBps * conservativeCr1e8) / capped1e8;
  const capped = adjusted < vaultMaxBps ? adjusted : vaultMaxBps;
  return capped > 0n ? Number(capped) : 0;
}

export interface FlashLoopSizingInput {
  /** 本笔投入自有本金（USDC 6d）。 */
  equityUsdc6: bigint;
  /** 实时保守锚 min(cappedCr, liveEstimatedCr)。 */
  effectiveAnchorCr: number;
  /** 链上 Chainlink Capped CR。 */
  cappedCr: number;
  /** apyUSD.convertToAssets(1e18)（18d）。 */
  vaultRate18: bigint;
  /** Morpho apyUSD/USDC oracle.price()（24d：1e36 + 6 - 18 = 1e24）。 */
  morphoOraclePrice24: bigint;
  /** 当前 apyUSD 买边现货估价（USDC / apyUSD）。 */
  spotApyPriceUsdc: number;
  /** 策略安全目标 LTV（bps，如 6500）。 */
  targetSafeLtvBps: number;
  /** 金库合约链上硬上限 LTV（bps，如 6800）。 */
  vaultMaxLtvBps: number;
  /** 金库当前已有 Morpho 借款（USDC 6d）。 */
  vaultCurrentDebtUsdc6: bigint;
  /** 金库配置/合约总债务上限（USDC 6d）。 */
  vaultMaxTotalDebtUsdc6: bigint;
  /** Morpho apyUSD/USDC 市场当前可用 USDC（6d）。 */
  morphoAvailableUsdc6: bigint;
  /** 单笔最多借走当前 Morpho 可用流动性的百分比（50–95）。 */
  morphoLiquidityBufferPct: number;
  /** 开新杠杆仓要求的 Morpho 最低可用 USDC 门槛（6d）。 */
  minMorphoAvailableUsdc6: bigint;
  /** 可选：金库当前已有 Morpho 抵押品（apyUSD 18d），用于计算合并后全仓健康因子。 */
  vaultCurrentCollateralApy18?: bigint;
  /** 可选：Morpho 清算阈值（bps，默认 8600）。 */
  lltvBps?: number;
}

export type FlashLoopSizingCapReason =
  | 'none'
  | 'invalid_inputs'
  | 'ltv_cap_zero'
  | 'morpho_liquidity_below_min'
  | 'debt_cap_reached'
  | 'morpho_liquidity_buffer'
  | 'max_total_debt'
  | 'vault_max_ltv';

export interface FlashLoopSizingPlan {
  ok: boolean;
  equityUsdc6: bigint;
  flashAmountUsdc6: bigint;
  totalUsdc6: bigint;
  estimatedApyOut18: bigint;
  /** 本笔按链上预言机口径的实际边际 LTV（bps，严格 <= targetOracleLtvCapBps）。 */
  effectiveOracleLtvBps: number;
  /** 防周末陈旧 CR 爆仓后的目标预言机 LTV 硬顶（bps）。 */
  targetOracleLtvCapBps: number;
  projectedDebtUsdc6: bigint;
  /** 合并后健康因子（LLTV / 预言机口径总 LTV），无负债时为 null。 */
  projectedHf: number | null;
  cappedBy: FlashLoopSizingCapReason;
  reason: string | null;
}

function emptySizingPlan(
  vaultCurrentDebtUsdc6: bigint,
  targetOracleLtvCapBps: number,
  cappedBy: FlashLoopSizingCapReason,
  reason: string,
): FlashLoopSizingPlan {
  return {
    ok: false,
    equityUsdc6: 0n,
    flashAmountUsdc6: 0n,
    totalUsdc6: 0n,
    estimatedApyOut18: 0n,
    effectiveOracleLtvBps: 0,
    targetOracleLtvCapBps,
    projectedDebtUsdc6: vaultCurrentDebtUsdc6 > 0n ? vaultCurrentDebtUsdc6 : 0n,
    projectedHf: null,
    cappedBy,
    reason,
  };
}

function maxBorrowForCollateral(collateralApy18: bigint, morphoOraclePrice24: bigint, ltvCapBps: number): bigint {
  if (collateralApy18 <= 0n || morphoOraclePrice24 <= 0n || ltvCapBps <= 0) return 0n;
  return (collateralApy18 * morphoOraclePrice24 * BigInt(ltvCapBps)) / (ORACLE_PRICE_SCALE * 10_000n);
}

/**
 * 单块原子循环贷动态规模与缩量规划（全 BigInt 精确计算，L208）：
 * 1) 先用防周末陈旧 CR 爆仓公式计算安全预言机 LTV 硬顶；
 * 2) 当 Morpho 池可用 USDC 低于 minMorphoAvailableUsdc6 时拒绝开新杠杆仓；
 * 3) 当目标闪电贷额超过 Morpho 可用缓冲（morphoAvailable * bufferPct）或剩余总债空间时，
 *    自动缩量 flashAmountUsdc6（而不是 FOK 流单），并严格满足链上边际 LTV 整数不等式。
 */
export function planFlashLoopSizing(input: FlashLoopSizingInput): FlashLoopSizingPlan {
  const currentDebt = input.vaultCurrentDebtUsdc6;
  const currentCol = input.vaultCurrentCollateralApy18 ?? 0n;
  const lltvBps = input.lltvBps ?? MORPHO_APY_USDC_LLTV_BPS;

  if (
    input.equityUsdc6 <= 0n
    || input.vaultRate18 <= 0n
    || input.morphoOraclePrice24 <= 0n
    || currentDebt < 0n
    || currentCol < 0n
    || input.vaultMaxTotalDebtUsdc6 < 0n
    || input.morphoAvailableUsdc6 < 0n
    || input.minMorphoAvailableUsdc6 < 0n
    || !Number.isFinite(input.morphoLiquidityBufferPct)
    || input.morphoLiquidityBufferPct <= 0
    || input.morphoLiquidityBufferPct > 100
    || !Number.isSafeInteger(lltvBps)
    || lltvBps <= 0
    || lltvBps > 10_000
  ) {
    return emptySizingPlan(currentDebt, 0, 'invalid_inputs', '循环贷规模计算参数无效');
  }

  const spotPrice1e8 = toPositiveScaled1e8(input.spotApyPriceUsdc);
  if (spotPrice1e8 <= 0n) {
    return emptySizingPlan(currentDebt, 0, 'invalid_inputs', 'apyUSD 现货参考价无效');
  }

  const targetOracleLtvCapBps = computeRealAnchorLtvCapBps(
    input.targetSafeLtvBps,
    input.cappedCr,
    input.effectiveAnchorCr,
    input.vaultMaxLtvBps,
  );
  if (targetOracleLtvCapBps <= 0) {
    return emptySizingPlan(currentDebt, 0, 'ltv_cap_zero', '防陈旧 CR 折算后的安全 LTV 上限为零');
  }

  if (input.morphoAvailableUsdc6 < input.minMorphoAvailableUsdc6) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'morpho_liquidity_below_min', 'Morpho 池可用 USDC 低于最低准入门槛');
  }

  if (currentDebt >= input.vaultMaxTotalDebtUsdc6) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'debt_cap_reached', '金库当前负债已达总债务上限');
  }
  const remainingDebtHeadroom = input.vaultMaxTotalDebtUsdc6 - currentDebt;

  const bufferBps = BigInt(Math.round(input.morphoLiquidityBufferPct * 100));
  const morphoSafeBorrowCap = (input.morphoAvailableUsdc6 * bufferBps) / 10_000n;
  if (morphoSafeBorrowCap <= 0n) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'morpho_liquidity_below_min', 'Morpho 缓冲后可用借款额为零');
  }

  // 求解 F <= (E + F) * (morphoOraclePrice24 * targetOracleLtvCapBps) / (spotPrice1e8 * 1e20)
  // k = num / den（分子分母同为 1e28 标度）
  const num = input.morphoOraclePrice24 * BigInt(targetOracleLtvCapBps);
  const den = spotPrice1e8 * (10n ** 20n);

  const equityUsdc6 = input.equityUsdc6;
  const vaultCappedLtv = input.vaultMaxLtvBps < Math.floor(input.targetSafeLtvBps)
    && targetOracleLtvCapBps === Math.floor(input.vaultMaxLtvBps);

  let flashAmountUsdc6: bigint;
  let cappedBy: FlashLoopSizingCapReason = vaultCappedLtv ? 'vault_max_ltv' : 'none';

  if (num >= den) {
    // 极端深度折价使 λ * P_oracle / P_spot >= 1，按可用流动性与总债空间封顶
    if (morphoSafeBorrowCap <= remainingDebtHeadroom) {
      flashAmountUsdc6 = morphoSafeBorrowCap;
      cappedBy = 'morpho_liquidity_buffer';
    } else {
      flashAmountUsdc6 = remainingDebtHeadroom;
      cappedBy = 'max_total_debt';
    }
  } else {
    const idealFlash = (equityUsdc6 * num) / (den - num);
    flashAmountUsdc6 = idealFlash;
    const hardCap = morphoSafeBorrowCap <= remainingDebtHeadroom ? morphoSafeBorrowCap : remainingDebtHeadroom;
    if (flashAmountUsdc6 > hardCap) {
      flashAmountUsdc6 = hardCap;
      cappedBy = morphoSafeBorrowCap <= remainingDebtHeadroom ? 'morpho_liquidity_buffer' : 'max_total_debt';
    }
  }

  // 逐 wei 校对链上整数不等式，避免 floor(apyOut) 舍入导致 flashAmount 越界 1 wei（L208）
  let totalUsdc6 = equityUsdc6 + flashAmountUsdc6;
  let estimatedApyOut18 = (totalUsdc6 * (10n ** 20n)) / spotPrice1e8;
  for (let iter = 0; iter < 4; iter++) {
    const maxAllowed = maxBorrowForCollateral(estimatedApyOut18, input.morphoOraclePrice24, targetOracleLtvCapBps);
    if (flashAmountUsdc6 <= maxAllowed) break;
    flashAmountUsdc6 = maxAllowed;
    totalUsdc6 = equityUsdc6 + flashAmountUsdc6;
    estimatedApyOut18 = (totalUsdc6 * (10n ** 20n)) / spotPrice1e8;
  }

  if (flashAmountUsdc6 <= 0n || estimatedApyOut18 <= 0n) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'ltv_cap_zero', '规划后的闪电贷借款额或产出 apyUSD 为零');
  }

  const projectedDebtUsdc6 = currentDebt + flashAmountUsdc6;

  // 本笔边际预言机 LTV（bps）
  const marginalColDen = estimatedApyOut18 * input.morphoOraclePrice24;
  const effectiveOracleLtvBps = marginalColDen > 0n
    ? Number((flashAmountUsdc6 * ORACLE_PRICE_SCALE * 10_000n) / marginalColDen)
    : 0;

  // 健康因子 HF = (col * oraclePrice * lltvBps) / (debt * 1e36 * 1e4)
  // 若传入当前已有抵押品，则按合并后全仓计算；否则按本笔增量仓位口径计算，避免误把旧债计成零抵押。
  let projectedHf: number | null = null;
  const hfColApy18 = input.vaultCurrentCollateralApy18 !== undefined
    ? currentCol + estimatedApyOut18
    : estimatedApyOut18;
  const hfDebtUsdc6 = input.vaultCurrentCollateralApy18 !== undefined
    ? projectedDebtUsdc6
    : flashAmountUsdc6;
  if (hfDebtUsdc6 > 0n) {
    const hfScaled1e6 = (hfColApy18 * input.morphoOraclePrice24 * BigInt(lltvBps) * 100n)
      / (hfDebtUsdc6 * ORACLE_PRICE_SCALE);
    projectedHf = Number(hfScaled1e6) / 1e6;
  }

  return {
    ok: true,
    equityUsdc6,
    flashAmountUsdc6,
    totalUsdc6,
    estimatedApyOut18,
    effectiveOracleLtvBps,
    targetOracleLtvCapBps,
    projectedDebtUsdc6,
    projectedHf,
    cappedBy,
    reason: null,
  };
}

export interface ApyUsdHedgeQtyInput {
  apyQty18: bigint;
  vaultRate18: bigint;
  effectiveAnchorCr: number;
  hedgeRatio: number;
  strcRefPrice: string;
  qtyStep: string;
}

export interface ApyUsdHedgeQtyResult {
  apxEquivalent18: bigint;
  targetNotionalUsd: number;
  qty: string;
}

/**
 * 精确换算 apyUSD 抵押仓对应的 Binance STRCUSDT 目标空单数量（全 BigInt 单次除法，严守 L208）：
 *   apxEquivalent18 = floor(apyQty18 * vaultRate18 / 1e18)
 *   targetNotionalUsd = (apyQty18 / 1e18) * (vaultRate18 / 1e18) * effectiveAnchorCr * hedgeRatio
 *   qty = floorToStep(targetNotionalUsd / strcRefPrice, qtyStep)
 */
export function computeApyUsdHedgeQty(params: ApyUsdHedgeQtyInput): ApyUsdHedgeQtyResult {
  const { apyQty18, vaultRate18, effectiveAnchorCr, hedgeRatio, strcRefPrice, qtyStep } = params;
  if (apyQty18 <= 0n || vaultRate18 <= 0n) {
    return { apxEquivalent18: 0n, targetNotionalUsd: 0, qty: '0' };
  }
  const anchorScaled = toPositiveScaled1e8(effectiveAnchorCr);
  if (anchorScaled <= 0n || !Number.isFinite(hedgeRatio) || hedgeRatio <= 0) {
    return { apxEquivalent18: 0n, targetNotionalUsd: 0, qty: '0' };
  }
  const ratioScaled = BigInt(Math.round(hedgeRatio * 1e6));
  if (ratioScaled <= 0n) {
    return { apxEquivalent18: 0n, targetNotionalUsd: 0, qty: '0' };
  }
  let refUnits: bigint;
  try {
    refUnits = units(decimal(strcRefPrice, 'positive'));
  } catch {
    return { apxEquivalent18: 0n, targetNotionalUsd: 0, qty: '0' };
  }
  if (refUnits <= 0n) {
    return { apxEquivalent18: 0n, targetNotionalUsd: 0, qty: '0' };
  }

  const apxEquivalent18 = (apyQty18 * vaultRate18) / (10n ** 18n);
  // 分子标度 = 1e18 * 1e18 * 1e8 * 1e6 = 1e50
  const numerator50 = apyQty18 * vaultRate18 * anchorScaled * ratioScaled;
  const notional1e8 = numerator50 / (10n ** 42n);
  // qtyUnits(1e18) = numerator50 / (refUnits[1e18] * 1e14)，消除中间 1e8 截断误差
  const qtyUnits = numerator50 / (refUnits * (10n ** 14n));
  const qty = floorToStep(fromUnits(qtyUnits), qtyStep);
  return {
    apxEquivalent18,
    targetNotionalUsd: Number(notional1e8) / Number(CR_SCALE),
    qty,
  };
}

export type {
  ApyxAutoResumeState,
  ApyxAutoResumeView,
} from './exec-types.ts';

export interface FlashLoopWalletFingerprint {
  vaultAddress: string;
  operatorAddress: string;
  expectedOwner: string;
  expectedCodeHash: string;
  marketId: string;
}

export interface FlashLoopRuntimeIntent {
  version: 1;
  desiredStatus: 'running' | 'paused';
  mode: FlashLoopMode;
  configRevision: number;
  walletFingerprint: FlashLoopWalletFingerprint | null;
  enableBinanceHedge: boolean;
  binanceAccountKey: string | null;
  updatedAt: number;
}

const FL_ADDR_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const FL_ZERO_ADDR_RE = /^0x0{40}$/i;
const FL_BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const FL_ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
const FL_EMPTY_CODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const FL_FP_ALLOWED_KEYS = new Set(['vaultAddress', 'operatorAddress', 'expectedOwner', 'expectedCodeHash', 'marketId']);

function isNonZeroFlAddr(value: unknown): value is string {
  return typeof value === 'string' && FL_ADDR_HEX_RE.test(value) && !FL_ZERO_ADDR_RE.test(value);
}

function isValidFlCodeHash(value: unknown): value is string {
  if (typeof value !== 'string' || !FL_BYTES32_HEX_RE.test(value)) return false;
  const low = value.toLowerCase();
  return low !== FL_ZERO_BYTES32 && low !== FL_EMPTY_CODE_HASH;
}

function isValidFlMarketId(value: unknown): value is string {
  return typeof value === 'string' && FL_BYTES32_HEX_RE.test(value) && value.toLowerCase() !== FL_ZERO_BYTES32;
}

export function parseFlashLoopRuntimeIntent(
  raw: string,
): { ok: true; intent: FlashLoopRuntimeIntent } | { ok: false; error: string } {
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
  if (typeof obj.enableBinanceHedge !== 'boolean') {
    return { ok: false, error: 'runtime_intent.enableBinanceHedge 无效' };
  }
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt) || obj.updatedAt <= 0) {
    return { ok: false, error: 'runtime_intent.updatedAt 无效' };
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
        enableBinanceHedge: obj.enableBinanceHedge,
        binanceAccountKey: null,
        updatedAt: obj.updatedAt,
      },
    };
  }

  const fp = obj.walletFingerprint;
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) {
    return { ok: false, error: 'live 模式缺少有效的 walletFingerprint' };
  }
  const fpObj = fp as Record<string, unknown>;
  for (const key of Object.keys(fpObj)) {
    if (!FL_FP_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `walletFingerprint 包含不兼容的旧版或未知字段：${key}` };
    }
  }
  if (!isNonZeroFlAddr(fpObj.vaultAddress)) {
    return { ok: false, error: 'walletFingerprint.vaultAddress 无效' };
  }
  if (!isNonZeroFlAddr(fpObj.operatorAddress)) {
    return { ok: false, error: 'walletFingerprint.operatorAddress 无效' };
  }
  if (!isNonZeroFlAddr(fpObj.expectedOwner)) {
    return { ok: false, error: 'walletFingerprint.expectedOwner 缺失或无效' };
  }
  if (!isValidFlCodeHash(fpObj.expectedCodeHash)) {
    return { ok: false, error: 'walletFingerprint.expectedCodeHash 缺失或无效' };
  }
  if (!isValidFlMarketId(fpObj.marketId)) {
    return { ok: false, error: 'walletFingerprint.marketId 缺失或无效' };
  }

  let binanceAccountKey: string | null = null;
  if (obj.enableBinanceHedge) {
    if (typeof obj.binanceAccountKey !== 'string' || !obj.binanceAccountKey.trim()) {
      return { ok: false, error: '启用 Binance 对冲的 live 模式缺少 binanceAccountKey' };
    }
    binanceAccountKey = obj.binanceAccountKey.trim();
  } else if (obj.binanceAccountKey !== null && obj.binanceAccountKey !== undefined) {
    return { ok: false, error: '未启用 Binance 对冲时 binanceAccountKey 必须为 null' };
  }

  return {
    ok: true,
    intent: {
      version: 1,
      desiredStatus: obj.desiredStatus,
      mode: 'live',
      configRevision: obj.configRevision,
      walletFingerprint: {
        vaultAddress: fpObj.vaultAddress.toLowerCase(),
        operatorAddress: fpObj.operatorAddress.toLowerCase(),
        expectedOwner: fpObj.expectedOwner.toLowerCase(),
        expectedCodeHash: fpObj.expectedCodeHash.toLowerCase(),
        marketId: fpObj.marketId.toLowerCase(),
      },
      enableBinanceHedge: obj.enableBinanceHedge,
      binanceAccountKey,
      updatedAt: obj.updatedAt,
    },
  };
}
