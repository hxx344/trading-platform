// Apyx apyUSD 单块原子循环贷基础设施：共享类型、配置硬边界校验、防周末陈旧 CR 爆仓 LTV 与动态缩量数学（R3，L208）。
// 全程零外部运行时依赖；链上数量、LTV 护栏、闪电贷缩量与 Binance 对冲量均以 BigInt 精确整数计算，绝不过早浮点化。
import { ContractError } from '../contracts.ts';
import { decimal, floorToStep, fromUnits, units } from '../decimal.ts';

export type FlashLoopMode = 'observe' | 'live';
export type FlashLoopStatus = 'stopped' | 'running' | 'paused' | 'halted';
/** 路由类型：实盘执行白名单路由器（paraswap / pendle / curve_ng / adapter），direct 仅用于链上只读参考基准及历史库记录展示。 */
export type FlashLoopRouterMode = 'direct' | 'paraswap' | 'pendle' | 'curve_ng' | 'adapter';
export type FlashLoopExecutableRouterMode = 'paraswap' | 'pendle' | 'curve_ng' | 'adapter';
export type FlashLoopRouterPreference = 'auto' | 'paraswap' | 'pendle' | 'curve_ng' | 'adapter';
export type FlashLoopSubmitMode = 'bundle' | 'private_tx' | 'public_rpc';
/** 支持的 Morpho Blue 市场键：apyusd-usdc（需 STRC 对冲）与 apyusd-apxusd（零 STRC 风险纯汇率折价池）。 */
export type FlashLoopMarketKey = 'apyusd-usdc' | 'apyusd-apxusd';

/** 以太坊主网单块循环贷白名单核心地址与常量（已在主网实证）。 */
export const FLASH_LOOP_CONTRACTS = {
  paraswapV62: '0x6A000F20005980200259B80c5102003040001068',
  pendleV4: '0x888888888889758F76e7103c6CbF23ABbF58F946',
  curveRouterNg: '0x16C6521Dff6baB339122a0FE25a9116693265353',
  unlockReceipt: '0x9bf51f33955ec70f87c4b5c49441815589043237',
  morphoApyUsdcMarketId: '0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291',
  morphoApyUsdcOracle: '0xff1487BDa8049a536F912e41E27B82a8A3845862',
  morphoApyUsdcIrm: '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC',
  morphoApyApxMarketId: '0xe23380494e365453f72f736f2d941959ae945773eb67a06cf4f538c7c4201264',
  morphoApyApxOracle: '0x770661EE520Ff9F7D8FaCAdC4EFF885739Bd8872',
  morphoApyApxIrm: '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC',
} as const;

export const MORPHO_APY_USDC_LLTV_BPS = 8_600;
export const MORPHO_APY_USDC_LLTV_18 = 860_000_000_000_000_000n;
export const MORPHO_APY_APX_LLTV_BPS = 8_600;
export const MORPHO_APY_APX_LLTV_18 = 860_000_000_000_000_000n;
export const DEFAULT_FLASH_LOOP_MAX_LEVERAGE = 5;
export const DEFAULT_MAX_POST_UTILIZATION_BPS = 9_200;

export interface FlashLoopMarketDescriptor {
  key: FlashLoopMarketKey;
  label: string;
  marketId: string;
  loanSymbol: 'USDC' | 'apxUSD';
  loanToken: string;
  loanDecimals: number;
  collateralSymbol: 'apyUSD';
  collateralToken: string;
  collateralDecimals: number;
  lltvBps: number;
  lltv18: bigint;
  irm: string;
  oracle: string | null;
  requiresStrcHedge: boolean;
}

export const FLASH_LOOP_MARKETS: Readonly<Record<FlashLoopMarketKey, FlashLoopMarketDescriptor>> = {
  'apyusd-usdc': {
    key: 'apyusd-usdc',
    label: 'apyUSD / USDC',
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
    loanSymbol: 'USDC',
    loanToken: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    loanDecimals: 6,
    collateralSymbol: 'apyUSD',
    collateralToken: '0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a',
    collateralDecimals: 18,
    lltvBps: MORPHO_APY_USDC_LLTV_BPS,
    lltv18: MORPHO_APY_USDC_LLTV_18,
    irm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm.toLowerCase(),
    oracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle.toLowerCase(),
    requiresStrcHedge: true,
  },
  'apyusd-apxusd': {
    key: 'apyusd-apxusd',
    label: 'apyUSD / apxUSD',
    marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase(),
    loanSymbol: 'apxUSD',
    loanToken: '0x98a878b1cd98131b271883b390f68d2c90674665',
    loanDecimals: 18,
    collateralSymbol: 'apyUSD',
    collateralToken: '0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a',
    collateralDecimals: 18,
    lltvBps: MORPHO_APY_APX_LLTV_BPS,
    lltv18: MORPHO_APY_APX_LLTV_18,
    irm: FLASH_LOOP_CONTRACTS.morphoApyApxIrm.toLowerCase(),
    oracle: FLASH_LOOP_CONTRACTS.morphoApyApxOracle.toLowerCase(),
    requiresStrcHedge: false,
  },
};

export function getFlashLoopMarket(key: FlashLoopMarketKey): FlashLoopMarketDescriptor {
  return FLASH_LOOP_MARKETS[key];
}

export function findFlashLoopMarketById(marketId: string): FlashLoopMarketDescriptor | null {
  const norm = marketId.trim().toLowerCase();
  for (const spec of Object.values(FLASH_LOOP_MARKETS)) {
    if (spec.marketId === norm) return spec;
  }
  return null;
}

export const FLASH_LOOP_WALLET_FILE = 'apyx-flash-loop-wallet.json';
export const FLASH_LOOP_DB_FILE = 'apyx-flash-loop.sqlite';

/** 扩充至 >95% 以太坊主网出块覆盖的主流私有 Builder / Relay 纯净源站列表。 */
export const DEFAULT_FLASH_LOOP_BUILDERS = [
  'https://rpc.titanbuilder.xyz',
  'https://rpc.beaverbuild.org',
  'https://relay.flashbots.net',
  'https://rsync-builder.xyz',
  'https://rpc.buildernet.org',
] as const;

export const DEFAULT_MEV_SHARE_SSE_URL = 'https://mev-share.flashbots.net';
export const DEFAULT_MEV_SHARE_RPC_URL = 'https://relay.flashbots.net';

export interface FlashLoopDiscountLadderRung {
  /** 档位最低折价触发线（%，相对保守实时锚 min(cappedCr, liveEstimatedCr) 或 vaultRate）。 */
  minDiscountPct: number;
  /** 命中该档位时允许的累计负债占有效总债上限百分比（5–100%）。 */
  maxDebtSharePct: number;
  /** 该档位常态安全目标 LTV（%，10–78%）。 */
  targetSafeLtvPct: number;
  /** 该档位美股休市/周末预言机冻结期允许的最大安全 LTV（%，10–78%，须 <= 本档 targetSafeLtvPct）。 */
  offHoursMaxSafeLtvPct: number;
}

export interface FlashLoopConfig {
  /** 引擎从不读取；旧版本必填，原样校验与持久化。服务冷启动仍强制 stopped，须显式启动。 */
  enabled: boolean;
  /** 兼容镜像：等于首档 minDiscountPct。引擎只读阶梯，保留此键供旧版本回滚直接读取。 */
  minDiscountPct: number;
  /** 兼容镜像：校验后恒为 true，供旧版本回滚按同一阶梯运行。 */
  discountLadderEnabled: boolean;
  /** 折价阶梯档位：唯一的入场配置（1–5 档，按 minDiscountPct 严格递增）。 */
  discountLadder: FlashLoopDiscountLadderRung[];
  /** 防接飞刀折价上限（%）：折价超过此阈值判定疑似协议异常/真实脱锚并冻结自动开仓。 */
  maxDiscountPct: number;
  /** 链上 Capped CR 单次骤降熔断步长（%）。 */
  crDropStepPct: number;
  /** 允许自动开仓的链上 Capped CR 最低下限（默认 0.20）。 */
  minCappedCr: number;
  /** 回归触发自动 executeDeLoop 退出的目标 CR 比率（%）。 */
  targetExitCrRatioPct: number;
  /** 单笔投入自有本金（USDC 或 loanToken 等值）。 */
  equityPerTradeUsdc: number;
  /** 金库在 Morpho 的总负债硬上限（USDC 或 loanToken 等值）。 */
  maxTotalDebtUsdc: number;
  /** 兼容镜像：等于首档 targetSafeLtvPct。 */
  targetSafeLtvPct: number;
  /** 兼容镜像：等于首档 offHoursMaxSafeLtvPct。 */
  offHoursMaxSafeLtvPct: number;
  /** 紧急减仓触发 LTV（%，须至少高于各档目标 LTV 最大值 3 个百分点）。 */
  emergencyDeLoopLtvPct: number;
  /** 引擎不再读取，仅为兼容保留：旧版本必填，继续校验与持久化。 */
  minMorphoAvailableUsdc: number;
  /** 单笔最多借走当前 Morpho 可用流动性的比例（%，留安全缓冲防竞态 revert）。 */
  morphoLiquidityBufferPct: number;
  /** 引擎不再读取，仅为兼容保留：旧版本必填，继续校验与持久化。开仓由求解器按交易后利率扣除持有期利息判断。 */
  maxMorphoBorrowApyPct: number;
  /** 目标 Morpho Blue 市场键：apyusd-usdc（需 STRC 对冲）或 apyusd-apxusd（零 STRC 风险池）。 */
  marketKey: FlashLoopMarketKey;
  /** 路由偏好：auto 并行竞速全部已启用白名单路由器（Curve Router NG / Adapter / ParaSwap / Pendle）。 */
  routerPreference: FlashLoopRouterPreference;
  /** 兑换允许最大滑点（bps）。 */
  maxSlippageBps: number;
  /** 交易提交通道：默认 bundle 私有防夹且失败零 Gas。 */
  submitMode: FlashLoopSubmitMode;
  /** EIP-1559 maxFeePerGas 上限（gwei）。 */
  maxGasGwei: number;
  /** EIP-1559 maxPriorityFeePerGas 矿工小费（gwei）。 */
  priorityFeeGwei: number;
  /** 是否启用盈利驱动动态优先小费（高竞争开仓按净利比例出价，常态平仓压低小费，紧急减仓提档）。 */
  dynamicPriorityFee: boolean;
  /** 单笔允许附带给 block.coinbase 的 Operator 自身 ETH 条件贿赂上限（ETH，默认 0 关闭，严禁动用金库本金）。 */
  maxBribeEth: number;
  /** 热钱包 ETH Gas 最低警戒线（ETH）。 */
  minEthGas: number;
  /** 链上交易 deadlineBlock 相对当前块高偏移（默认 2，瞄准 N+1..N+2）。 */
  blockDeadlineOffset: number;
  /** 私有 Builder / Relay 纯净源站 HTTPS 端点列表（严禁带路径或查询参数凭据）。 */
  builderEndpoints: string[];
  /** 是否订阅 Flashbots MEV-Share SSE 并尝试同块 N Backrun。 */
  mevShareEnabled: boolean;
  /** 执行端多 RPC 备选节点列表（自动故障转移并配 vaultHeadIsCurrent 防裂脑）。 */
  rpcUrls: string[];
  /** 是否联动 Binance STRCUSDT 自动做空对冲。 */
  enableBinanceHedge: boolean;
  /** Binance STRCUSDT 对冲比率（0.5–1.0）。 */
  hedgeRatio: number;
  /** Binance STRCUSDT 对冲允许最大盘口点差（bps）。 */
  hedgeMaxSpreadBps: number;
  /** STRC 5 分钟急跌阈值（%），超过后暂停开仓 cooldownSec 秒。 */
  maxStrcDropPct: number;
  /** STRC 急跌后暂停开仓的时长（秒）；两次开仓之间的冷却固定为 12 秒，不读此值。 */
  cooldownSec: number;
  /** 连续上链/模拟失败熔断次数阈值。 */
  maxConsecutiveReverts: number;
}

export const FLASH_LOOP_CONFIG_BOUNDS = {
  minDiscountPct: { min: 4, max: 40 },
  /** apyUSD/apxUSD 零 STRC 池仅含纯汇率折价（历史最大 6.92%），允许最低折价下探至 3%；apyUSD/USDC 仍严守 4%。 */
  minDiscountPctByMarket: {
    'apyusd-usdc': 4,
    'apyusd-apxusd': 3,
  } as Readonly<Record<FlashLoopMarketKey, number>>,
  maxDiscountPct: { min: 8, max: 60 },
  crDropStepPct: { min: 0.5, max: 20 },
  minCappedCr: { min: 0.1, max: 0.99 },
  targetExitCrRatioPct: { min: 85, max: 105 },
  equityPerTradeUsdc: { min: 100, max: 1_000_000 },
  maxTotalDebtUsdc: { min: 0, max: 10_000_000 },
  discountLadderMaxCount: 5,
  ladderMaxDebtSharePct: { min: 5, max: 100 },
  targetSafeLtvPct: { min: 10, max: 78 },
  offHoursMaxSafeLtvPct: { min: 10, max: 78 },
  emergencyDeLoopLtvPct: { min: 13, max: 83, minSpreadAboveTargetPct: 3 },
  minMorphoAvailableUsdc: { min: 1_000, max: 50_000_000 },
  morphoLiquidityBufferPct: { min: 50, max: 95 },
  maxMorphoBorrowApyPct: { min: 5, max: 100 },
  maxSlippageBps: { min: 10, max: 500 },
  maxGasGwei: { min: 5, max: 500 },
  priorityFeeGwei: { min: 0.1, max: 100 },
  maxBribeEth: { min: 0, max: 1 },
  minEthGas: { min: 0.002, max: 5 },
  blockDeadlineOffset: { min: 1, max: 10 },
  builderEndpointsMaxCount: 12,
  rpcUrlsMaxCount: 6,
  hedgeRatio: { min: 0.5, max: 1.0 },
  hedgeMaxSpreadBps: { min: 10, max: 500 },
  maxStrcDropPct: { min: 1, max: 30 },
  cooldownSec: { min: 12, max: 3_600 },
  maxConsecutiveReverts: { min: 1, max: 10 },
} as const;

/** 主网小额实盘试单自有本金边界（独立于常规自动策略 100 起步门槛，严禁改动自动策略下限）。 */
export const FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS = {
  min: 5,
  max: 1_000,
} as const;

/**
 * 纯 BigInt 计算开仓最坏买价（1e8 标度 loanToken / collateralToken，向上取整，与 MorphoLoopVault maxBuyPrice 交叉乘法语义等价）。
 * 当 col18 <= 0 或 loanRaw < 0 或小数位非法时返回 null。
 */
export function computeBuyPrice1e8(loanRaw: bigint, col18: bigint, loanDecimals: number): bigint | null {
  if (loanRaw < 0n || col18 <= 0n || !Number.isInteger(loanDecimals) || loanDecimals < 0 || loanDecimals > 26) {
    return null;
  }
  if (loanRaw === 0n) return 0n;
  const scale = 10n ** BigInt(26 - loanDecimals);
  return (loanRaw * scale + col18 - 1n) / col18;
}

/**
 * 纯 BigInt 计算平仓最坏卖价（1e8 标度 loanToken / collateralToken，向下取整，与 MorphoLoopVault minSellPrice 交叉乘法语义等价）。
 * 当 withdrawCol18 <= 0 或 loanOutRaw < 0 或小数位非法时返回 null。
 */
export function computeSellPrice1e8(loanOutRaw: bigint, withdrawCol18: bigint, loanDecimals: number): bigint | null {
  if (loanOutRaw < 0n || withdrawCol18 <= 0n || !Number.isInteger(loanDecimals) || loanDecimals < 0 || loanDecimals > 26) {
    return null;
  }
  const scale = 10n ** BigInt(26 - loanDecimals);
  return (loanOutRaw * scale) / withdrawCol18;
}

/** 按 Morpho 市场区分的推荐策略初值（依据 2026-07~12 主网实盘插针回测校准；不改变既有 SQLite 已保存配置）。 */
export const FLASH_LOOP_MARKET_DEFAULTS: Readonly<Record<
  FlashLoopMarketKey,
  Pick<FlashLoopConfig, 'minDiscountPct' | 'targetExitCrRatioPct' | 'enableBinanceHedge'>
>> = {
  'apyusd-usdc': {
    minDiscountPct: 8.0,
    targetExitCrRatioPct: 97.5,
    enableBinanceHedge: true,
  },
  'apyusd-apxusd': {
    minDiscountPct: 3.5,
    targetExitCrRatioPct: 98.5,
    enableBinanceHedge: false,
  },
};

/** 动态折价阶梯一键推荐预设（仅用户主动点击填入，绝不自动覆盖已有配置）。 */
export const FLASH_LOOP_DISCOUNT_LADDER_PRESETS: Readonly<Record<FlashLoopMarketKey, readonly FlashLoopDiscountLadderRung[]>> = {
  'apyusd-usdc': [
    { minDiscountPct: 8.0, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 },
    { minDiscountPct: 10.0, maxDebtSharePct: 80, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 63 },
    { minDiscountPct: 12.0, maxDebtSharePct: 100, targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 68 },
  ],
  'apyusd-apxusd': [
    { minDiscountPct: 3.5, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 65 },
    { minDiscountPct: 5.0, maxDebtSharePct: 80, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 70 },
    { minDiscountPct: 6.5, maxDebtSharePct: 100, targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75 },
  ],
};

export function getFlashLoopMinDiscountMin(marketKey: FlashLoopMarketKey): number {
  return FLASH_LOOP_CONFIG_BOUNDS.minDiscountPctByMarket[marketKey] ?? FLASH_LOOP_CONFIG_BOUNDS.minDiscountPct.min;
}

export function getDefaultFlashLoopConfigForMarket(marketKey: FlashLoopMarketKey): FlashLoopConfig {
  const preset = FLASH_LOOP_MARKET_DEFAULTS[marketKey] ?? FLASH_LOOP_MARKET_DEFAULTS['apyusd-usdc'];
  const D = DEFAULT_FLASH_LOOP_CONFIG;
  return {
    ...D,
    discountLadder: [legacyFlashLoopDiscountRung(preset.minDiscountPct, D.targetSafeLtvPct, D.offHoursMaxSafeLtvPct)],
    builderEndpoints: [...D.builderEndpoints],
    rpcUrls: [...D.rpcUrls],
    marketKey,
    minDiscountPct: preset.minDiscountPct,
    targetExitCrRatioPct: preset.targetExitCrRatioPct,
    enableBinanceHedge: preset.enableBinanceHedge,
  };
}

export const DEFAULT_FLASH_LOOP_CONFIG: FlashLoopConfig = {
  enabled: false,
  minDiscountPct: 8.0,
  discountLadderEnabled: true,
  discountLadder: [{ minDiscountPct: 8.0, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
  maxDiscountPct: 22.0,
  crDropStepPct: 10.0,
  minCappedCr: 0.2,
  targetExitCrRatioPct: 97.5,
  equityPerTradeUsdc: 2_000,
  maxTotalDebtUsdc: 50_000,
  targetSafeLtvPct: 65,
  offHoursMaxSafeLtvPct: 58,
  emergencyDeLoopLtvPct: 78,
  minMorphoAvailableUsdc: 100_000,
  morphoLiquidityBufferPct: 85,
  maxMorphoBorrowApyPct: 30,
  marketKey: 'apyusd-usdc',
  routerPreference: 'auto',
  maxSlippageBps: 80,
  submitMode: 'bundle',
  maxGasGwei: 80,
  priorityFeeGwei: 3.0,
  dynamicPriorityFee: true,
  maxBribeEth: 0,
  minEthGas: 0.02,
  blockDeadlineOffset: 2,
  builderEndpoints: [...DEFAULT_FLASH_LOOP_BUILDERS],
  mevShareEnabled: false,
  rpcUrls: [],
  enableBinanceHedge: true,
  hedgeRatio: 0.8,
  hedgeMaxSpreadBps: 250,
  maxStrcDropPct: 12,
  cooldownSec: 60,
  maxConsecutiveReverts: 3,
};

const VALID_ROUTER_PREFERENCES = new Set<FlashLoopRouterPreference>(['auto', 'paraswap', 'pendle', 'curve_ng', 'adapter']);
const VALID_SUBMIT_MODES = new Set<FlashLoopSubmitMode>(['bundle', 'private_tx', 'public_rpc']);
const VALID_MARKET_KEYS = new Set<FlashLoopMarketKey>(['apyusd-usdc', 'apyusd-apxusd']);
const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/;

/** 校验主网 HTTP(S) RPC URL：允许 https://，或本机/内网/Tailscale 自建节点的 http://，严禁携带账密或 hash。 */
export function validFlashLoopHttpRpcUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  return parsed.protocol === 'http:' && PRIVATE_HOST_RE.test(parsed.hostname);
}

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

export const FLASH_LOOP_V0206_ONLY_KEYS = [
  'maxDiscountPct',
  'crDropStepPct',
  'minCappedCr',
  'offHoursMaxSafeLtvPct',
  'exitMaxBorrowApyPct',
  'marketKey',
  'dynamicPriorityFee',
  'maxBribeEth',
  'mevShareEnabled',
  'rpcUrls',
] as const;

export const FLASH_LOOP_V0205_MAX_BUILDERS = 8;
export const FLASH_LOOP_V0205_ROUTERS: readonly FlashLoopRouterPreference[] = ['auto', 'paraswap', 'pendle'];

export interface ValidateFlashLoopConfigOptions {
  /** 为 true 时忽略未知配置字段（仅用于读取持久化 SQLite，保障版本回滚兼容）；默认 false（HTTP 写入严拒未知字段）。 */
  allowUnknown?: boolean;
  /** 仅在 allowUnknown 为 true 且发现未知字段时回调，供调用方记录告警日志。 */
  onUnknownKeys?: (keys: string[]) => void;
}

/** 旧配置缺 offHoursMaxSafeLtvPct 时的休市持仓线缺省值（与默认档位一致）。 */
const LEGACY_DEFAULT_OFF_HOURS_MAX_SAFE_LTV_PCT = 58;
const LADDER_RUNG_KEYS = new Set(['minDiscountPct', 'maxDebtSharePct', 'targetSafeLtvPct', 'offHoursMaxSafeLtvPct']);

/** 按基础三项合成的单档：单一触发线等同于一档、累计负债上限 100% 的阶梯。 */
export function legacyFlashLoopDiscountRung(
  minDiscountPct: number,
  targetSafeLtvPct: number,
  offHoursMaxSafeLtvPct: number,
): FlashLoopDiscountLadderRung {
  return { minDiscountPct, maxDebtSharePct: 100, targetSafeLtvPct, offHoursMaxSafeLtvPct };
}

/**
 * 折价阶梯是唯一的入场配置。discountLadderEnabled 不为 true 或阶梯为空的旧形态按基础三项合成一档，
 * 已配置但未开启的阶梯被这一档取代；阶梯开启且非空时基础三项不参与校验。
 */
function resolveConfiguredDiscountLadder(
  obj: Record<string, unknown>,
  minDiscountMin: number,
  options?: ValidateFlashLoopConfigOptions,
): FlashLoopDiscountLadderRung[] {
  const B = FLASH_LOOP_CONFIG_BOUNDS;
  if (obj.discountLadderEnabled !== undefined && typeof obj.discountLadderEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'discountLadderEnabled 须为布尔值');
  }
  const rawLadder = obj.discountLadder === undefined ? [] : obj.discountLadder;
  if (!Array.isArray(rawLadder)) {
    throw new ContractError(400, 'invalid_config', 'discountLadder 须为档位对象数组');
  }

  if (obj.discountLadderEnabled !== true || rawLadder.length === 0) {
    const minDiscountPct = roundTo(finiteInRange(obj.minDiscountPct, minDiscountMin, B.minDiscountPct.max, '最低折价触发线(%)'), 100);
    const targetSafeLtvPct = roundTo(finiteInRange(obj.targetSafeLtvPct, B.targetSafeLtvPct.min, B.targetSafeLtvPct.max, '真实锚安全目标 LTV(%)'), 100);
    const rawOffHoursLtv = obj.offHoursMaxSafeLtvPct === undefined
      ? Math.min(LEGACY_DEFAULT_OFF_HOURS_MAX_SAFE_LTV_PCT, targetSafeLtvPct)
      : obj.offHoursMaxSafeLtvPct;
    const offHoursMaxSafeLtvPct = roundTo(
      finiteInRange(rawOffHoursLtv, B.offHoursMaxSafeLtvPct.min, B.offHoursMaxSafeLtvPct.max, '休市期最大安全 LTV(%)'),
      100,
    );
    if (offHoursMaxSafeLtvPct > targetSafeLtvPct) {
      throw new ContractError(400, 'invalid_config', `休市期最大安全 LTV（${offHoursMaxSafeLtvPct}%）不能高于常态目标安全 LTV（${targetSafeLtvPct}%）`);
    }
    return [legacyFlashLoopDiscountRung(minDiscountPct, targetSafeLtvPct, offHoursMaxSafeLtvPct)];
  }

  if (rawLadder.length > B.discountLadderMaxCount) {
    throw new ContractError(400, 'invalid_config', `动态折价阶梯最多配置 ${B.discountLadderMaxCount} 个档位`);
  }
  const discountLadder: FlashLoopDiscountLadderRung[] = [];
  for (let i = 0; i < rawLadder.length; i++) {
    const item = rawLadder[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档阶梯配置须为 JSON 对象`);
    }
    const rObj = item as Record<string, unknown>;
    if (!options?.allowUnknown) {
      for (const rk of Object.keys(rObj)) {
        if (!LADDER_RUNG_KEYS.has(rk)) {
          throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档包含未知字段：${rk}`);
        }
      }
    }
    const rMinDiscount = roundTo(
      finiteInRange(rObj.minDiscountPct, minDiscountMin, B.minDiscountPct.max, `第 ${i + 1} 档最低折价触发线(%)`),
      100,
    );
    const rMaxDebtShare = roundTo(
      finiteInRange(rObj.maxDebtSharePct, B.ladderMaxDebtSharePct.min, B.ladderMaxDebtSharePct.max, `第 ${i + 1} 档累计负债比例(%)`),
      100,
    );
    const rTargetLtv = roundTo(
      finiteInRange(rObj.targetSafeLtvPct, B.targetSafeLtvPct.min, B.targetSafeLtvPct.max, `第 ${i + 1} 档目标安全 LTV(%)`),
      100,
    );
    const rOffHoursLtv = roundTo(
      finiteInRange(rObj.offHoursMaxSafeLtvPct, B.offHoursMaxSafeLtvPct.min, B.offHoursMaxSafeLtvPct.max, `第 ${i + 1} 档休市期最大安全 LTV(%)`),
      100,
    );
    if (rOffHoursLtv > rTargetLtv) {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档休市期最大安全 LTV（${rOffHoursLtv}%）不能高于本档目标安全 LTV（${rTargetLtv}%）`);
    }
    const prev = discountLadder[i - 1];
    if (prev) {
      if (rMinDiscount <= prev.minDiscountPct) {
        throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档最低折价（${rMinDiscount}%）须严格高于上一档（${prev.minDiscountPct}%）`);
      }
      if (rMaxDebtShare <= prev.maxDebtSharePct) {
        throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档累计负债比例（${rMaxDebtShare}%）须严格高于上一档（${prev.maxDebtSharePct}%）`);
      }
      if (rTargetLtv < prev.targetSafeLtvPct) {
        throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档目标安全 LTV（${rTargetLtv}%）不能低于上一档（${prev.targetSafeLtvPct}%）`);
      }
      if (rOffHoursLtv < prev.offHoursMaxSafeLtvPct) {
        throw new ContractError(400, 'invalid_config', `第 ${i + 1} 档休市期最大安全 LTV（${rOffHoursLtv}%）不能低于上一档（${prev.offHoursMaxSafeLtvPct}%）`);
      }
    }
    discountLadder.push({
      minDiscountPct: rMinDiscount,
      maxDebtSharePct: rMaxDebtShare,
      targetSafeLtvPct: rTargetLtv,
      offHoursMaxSafeLtvPct: rOffHoursLtv,
    });
  }
  return discountLadder;
}

export function validateFlashLoopConfig(raw: unknown, options?: ValidateFlashLoopConfigOptions): FlashLoopConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_config', '循环贷配置须为 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(Object.keys(DEFAULT_FLASH_LOOP_CONFIG));
  const unknownKeys: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      if (key === 'exitMaxBorrowApyPct' && options?.allowUnknown) continue;
      if (options?.allowUnknown) unknownKeys.push(key);
      else throw new ContractError(400, 'invalid_config', `未知配置字段：${key}`);
    }
  }
  if (unknownKeys.length > 0) {
    options?.onUnknownKeys?.(unknownKeys);
  }

  if (typeof obj.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'enabled 须为布尔值');
  }

  const B = FLASH_LOOP_CONFIG_BOUNDS;
  const D = DEFAULT_FLASH_LOOP_CONFIG;
  const rawMarketKey = obj.marketKey === undefined ? D.marketKey : obj.marketKey;
  if (typeof rawMarketKey !== 'string' || !VALID_MARKET_KEYS.has(rawMarketKey as FlashLoopMarketKey)) {
    throw new ContractError(400, 'invalid_config', 'marketKey 须为 apyusd-usdc 或 apyusd-apxusd');
  }
  const marketKey = rawMarketKey as FlashLoopMarketKey;

  const minDiscountMin = getFlashLoopMinDiscountMin(marketKey);
  const discountLadder = resolveConfiguredDiscountLadder(obj, minDiscountMin, options);
  const firstRung = discountLadder[0]!;
  const highestRung = discountLadder[discountLadder.length - 1]!;
  const rawMaxDiscount = obj.maxDiscountPct === undefined
    ? Math.min(B.maxDiscountPct.max, Math.max(D.maxDiscountPct, roundTo(highestRung.minDiscountPct + 5, 100)))
    : obj.maxDiscountPct;
  const maxDiscountPct = roundTo(finiteInRange(rawMaxDiscount, B.maxDiscountPct.min, B.maxDiscountPct.max, '防接飞刀最高折价上限(%)'), 100);
  if (highestRung.minDiscountPct >= maxDiscountPct) {
    throw new ContractError(400, 'invalid_config', `最高阶梯折价（${highestRung.minDiscountPct}%）须严格低于防接飞刀上限 maxDiscountPct（${maxDiscountPct}%）`);
  }
  const crDropStepPct = roundTo(
    finiteInRange(obj.crDropStepPct === undefined ? D.crDropStepPct : obj.crDropStepPct, B.crDropStepPct.min, B.crDropStepPct.max, 'CR 单次骤降熔断步长(%)'),
    100,
  );
  const minCappedCr = roundTo(
    finiteInRange(obj.minCappedCr === undefined ? D.minCappedCr : obj.minCappedCr, B.minCappedCr.min, B.minCappedCr.max, '最低允许链上 Capped CR'),
    10_000,
  );
  const targetExitCrRatioPct = roundTo(finiteInRange(obj.targetExitCrRatioPct, B.targetExitCrRatioPct.min, B.targetExitCrRatioPct.max, '回归退出目标比率(%)'), 100);
  const firstRungEntryMaxCr = roundTo(100 - firstRung.minDiscountPct, 100);
  if (targetExitCrRatioPct <= firstRungEntryMaxCr) {
    throw new ContractError(400, 'invalid_config', `回归退出比率（${targetExitCrRatioPct}%）须严格高于首档最高开仓比率（${firstRungEntryMaxCr}%）`);
  }

  const equityPerTradeUsdc = roundTo(finiteInRange(obj.equityPerTradeUsdc, B.equityPerTradeUsdc.min, B.equityPerTradeUsdc.max, '单笔自有本金(USDC)'), 100);
  const maxTotalDebtUsdc = roundTo(finiteInRange(obj.maxTotalDebtUsdc, B.maxTotalDebtUsdc.min, B.maxTotalDebtUsdc.max, '最大总负债上限(USDC)'), 100);
  const maxTargetLtvForEmergency = Math.max(...discountLadder.map(r => r.targetSafeLtvPct));
  const minEmergencyLtv = roundTo(maxTargetLtvForEmergency + B.emergencyDeLoopLtvPct.minSpreadAboveTargetPct, 100);
  const emergencyDeLoopLtvPct = roundTo(finiteInRange(obj.emergencyDeLoopLtvPct, minEmergencyLtv, B.emergencyDeLoopLtvPct.max, '紧急减仓触发 LTV(%)'), 100);

  const minMorphoAvailableUsdc = roundTo(finiteInRange(obj.minMorphoAvailableUsdc, B.minMorphoAvailableUsdc.min, B.minMorphoAvailableUsdc.max, 'Morpho 最低可用流动性(USDC)'), 100);
  const morphoLiquidityBufferPct = roundTo(finiteInRange(obj.morphoLiquidityBufferPct, B.morphoLiquidityBufferPct.min, B.morphoLiquidityBufferPct.max, 'Morpho 流动性安全缓冲比例(%)'), 100);
  const maxMorphoBorrowApyPct = roundTo(finiteInRange(obj.maxMorphoBorrowApyPct, B.maxMorphoBorrowApyPct.min, B.maxMorphoBorrowApyPct.max, 'Morpho 最高借款 APY(%)'), 100);

  if (typeof obj.routerPreference !== 'string' || !VALID_ROUTER_PREFERENCES.has(obj.routerPreference as FlashLoopRouterPreference)) {
    throw new ContractError(400, 'invalid_config', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（通用无特征金库仅执行白名单路由器，Direct 仅作链上只读参考）');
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
  const rawDynamicPriorityFee = obj.dynamicPriorityFee === undefined ? D.dynamicPriorityFee : obj.dynamicPriorityFee;
  if (typeof rawDynamicPriorityFee !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'dynamicPriorityFee 须为布尔值');
  }
  const dynamicPriorityFee = rawDynamicPriorityFee;
  const maxBribeEth = roundTo(
    finiteInRange(obj.maxBribeEth === undefined ? D.maxBribeEth : obj.maxBribeEth, B.maxBribeEth.min, B.maxBribeEth.max, '单笔最大条件贿赂(ETH)'),
    1_000_000,
  );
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

  const rawMevShareEnabled = obj.mevShareEnabled === undefined ? D.mevShareEnabled : obj.mevShareEnabled;
  if (typeof rawMevShareEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'mevShareEnabled 须为布尔值');
  }
  const mevShareEnabled = rawMevShareEnabled;

  const rawRpcUrls = obj.rpcUrls === undefined ? D.rpcUrls : obj.rpcUrls;
  if (!Array.isArray(rawRpcUrls)) {
    throw new ContractError(400, 'invalid_config', 'rpcUrls 须为 URL 字符串数组');
  }
  if (rawRpcUrls.length > B.rpcUrlsMaxCount) {
    throw new ContractError(400, 'invalid_config', `rpcUrls 最多配置 ${B.rpcUrlsMaxCount} 个备选节点`);
  }
  const rpcUrls: string[] = [];
  const seenRpcs = new Set<string>();
  for (let i = 0; i < rawRpcUrls.length; i++) {
    const entry = rawRpcUrls[i];
    if (typeof entry !== 'string' || !validFlashLoopHttpRpcUrl(entry.trim())) {
      throw new ContractError(400, 'invalid_config', `第 ${i + 1} 个备选 RPC 端点无效（仅允许 https:// 或内网自建节点 http://，且不可含账密或 hash）`);
    }
    const clean = entry.trim();
    if (!seenRpcs.has(clean)) {
      seenRpcs.add(clean);
      rpcUrls.push(clean);
    }
  }

  if (typeof obj.enableBinanceHedge !== 'boolean') {
    throw new ContractError(400, 'invalid_config', 'enableBinanceHedge 须为布尔值');
  }
  const hedgeRatio = roundTo(finiteInRange(obj.hedgeRatio, B.hedgeRatio.min, B.hedgeRatio.max, 'STRC 对冲比率'), 1_000);
  const hedgeMaxSpreadBps = intInRange(obj.hedgeMaxSpreadBps, B.hedgeMaxSpreadBps.min, B.hedgeMaxSpreadBps.max, '对冲盘口点差上限(bps)');
  const maxStrcDropPct = roundTo(finiteInRange(obj.maxStrcDropPct, B.maxStrcDropPct.min, B.maxStrcDropPct.max, 'STRC 急跌熔断阈值(%)'), 100);
  const cooldownSec = intInRange(obj.cooldownSec, B.cooldownSec.min, B.cooldownSec.max, 'STRC 急跌后暂停开仓(秒)');
  const maxConsecutiveReverts = intInRange(obj.maxConsecutiveReverts, B.maxConsecutiveReverts.min, B.maxConsecutiveReverts.max, '连续失败熔断次数');

  return {
    enabled: obj.enabled,
    minDiscountPct: firstRung.minDiscountPct,
    discountLadderEnabled: true,
    discountLadder,
    maxDiscountPct,
    crDropStepPct,
    minCappedCr,
    targetExitCrRatioPct,
    equityPerTradeUsdc,
    maxTotalDebtUsdc,
    targetSafeLtvPct: firstRung.targetSafeLtvPct,
    offHoursMaxSafeLtvPct: firstRung.offHoursMaxSafeLtvPct,
    emergencyDeLoopLtvPct,
    minMorphoAvailableUsdc,
    morphoLiquidityBufferPct,
    maxMorphoBorrowApyPct,
    marketKey,
    routerPreference,
    maxSlippageBps,
    submitMode,
    maxGasGwei,
    priorityFeeGwei,
    dynamicPriorityFee,
    maxBribeEth,
    minEthGas,
    blockDeadlineOffset,
    builderEndpoints,
    mevShareEnabled,
    rpcUrls,
    enableBinanceHedge: obj.enableBinanceHedge,
    hedgeRatio,
    hedgeMaxSpreadBps,
    maxStrcDropPct,
    cooldownSec,
    maxConsecutiveReverts,
  };
}

/** 读取持久化 fl_config 专用解析器：忽略未知字段并回调告警日志，不破坏已知字段与版本回滚兼容。 */
export function parsePersistedFlashLoopConfig(
  raw: unknown,
  onUnknownKeys?: (keys: string[]) => void,
): FlashLoopConfig {
  return validateFlashLoopConfig(raw, { allowUnknown: true, onUnknownKeys });
}

export interface ResolveFlashLoopEntryPolicyOptions {
  requiresStrcHedge?: boolean;
  offHours?: boolean;
  baseMaxDebtRaw?: bigint;
  vaultMaxLtvBps?: number;
  hasOnchainVaultState?: boolean;
  /** 可选：限制最高可命中档位下标（用于高档因大单滑点无解时自动顺延降档试算）。 */
  maxRungIndex?: number;
  /** 可选：强制按指定档位下标解析（用于逐档顺延降档试算）。 */
  forceRungIndex?: number | null;
}

export interface FlashLoopEntryPolicy {
  entryMinDiscountPct: number;
  /** 当前折价命中的最高档位；折价未到首档时为 null。 */
  matchedRungIndex: number | null;
  matchedRung: FlashLoopDiscountLadderRung | null;
  /** 实际执行档位：命中档位，未到首档时取首档（手动开仓按首档执行）。 */
  activeRungIndex: number;
  activeRung: FlashLoopDiscountLadderRung;
  activeMinDiscountPct: number;
  activeMaxDebtSharePct: number;
  rungMaxTotalDebtRaw: bigint | null;
  activeTargetSafeLtvPct: number;
  offHoursOpenMaxSafeLtvPct: number;
  offHoursHoldMaxSafeLtvPct: number;
  effectiveTargetSafeLtvPct: number;
  effectiveTargetSafeLtvBps: number;
  clampedTargetSafeLtvBps: number;
  maxConfiguredTargetSafeLtvPct: number;
  vaultMaxLtvClamped: boolean;
}

export function computeLadderRungMaxDebtRaw(baseMaxDebtRaw: bigint, maxDebtSharePct: number): bigint {
  if (baseMaxDebtRaw <= 0n || !Number.isFinite(maxDebtSharePct) || maxDebtSharePct <= 0) return 0n;
  const clampedBps = Math.max(0, Math.min(10_000, Math.round(maxDebtSharePct * 100)));
  return (baseMaxDebtRaw * BigInt(clampedBps)) / 10_000n;
}

/** 统一解析当前折价、开仓/持仓休市 LTV 双口径、档位累计负债上限与金库 maxLtvBps 钳制状态。 */
export function resolveFlashLoopEntryPolicy(
  cfg: FlashLoopConfig,
  discountPct: number | null | undefined,
  options?: ResolveFlashLoopEntryPolicyOptions,
): FlashLoopEntryPolicy {
  const rungs = cfg.discountLadder;
  if (!Array.isArray(rungs) || rungs.length === 0) {
    throw new ContractError(400, 'invalid_config', '循环贷配置缺少折价阶梯档位');
  }
  const requiresStrcHedge = options?.requiresStrcHedge ?? cfg.marketKey !== 'apyusd-apxusd';
  const offHours = options?.offHours === true;

  const entryMinDiscountPct = rungs[0]!.minDiscountPct;
  const maxConfiguredTargetSafeLtvPct = Math.max(...rungs.map(r => r.targetSafeLtvPct));
  // 持仓休市降杠杆线取各档最大值，保证任意档位开仓后不会被下一块的休市降杠杆误砍
  const offHoursHoldMaxSafeLtvPct = Math.max(...rungs.map(r => r.offHoursMaxSafeLtvPct));

  let matchedRungIndex: number | null = null;
  if (options?.forceRungIndex !== undefined && options.forceRungIndex !== null) {
    matchedRungIndex = Math.max(0, Math.min(rungs.length - 1, Math.trunc(options.forceRungIndex)));
  } else if (typeof discountPct === 'number' && Number.isFinite(discountPct)) {
    const maxIdx = options?.maxRungIndex !== undefined
      ? Math.min(rungs.length - 1, Math.trunc(options.maxRungIndex))
      : rungs.length - 1;
    for (let i = maxIdx; i >= 0; i--) {
      if (discountPct >= rungs[i]!.minDiscountPct) {
        matchedRungIndex = i;
        break;
      }
    }
  }

  const matchedRung = matchedRungIndex !== null ? (rungs[matchedRungIndex] ?? null) : null;
  const activeRungIndex = matchedRung ? matchedRungIndex! : 0;
  const activeRung = matchedRung ?? rungs[0]!;
  const activeMinDiscountPct = activeRung.minDiscountPct;
  const activeMaxDebtSharePct = activeRung.maxDebtSharePct;
  const rungMaxTotalDebtRaw = options?.baseMaxDebtRaw !== undefined
    ? computeLadderRungMaxDebtRaw(options.baseMaxDebtRaw, activeRung.maxDebtSharePct)
    : null;
  const activeTargetSafeLtvPct = activeRung.targetSafeLtvPct;
  const offHoursOpenMaxSafeLtvPct = activeRung.offHoursMaxSafeLtvPct;

  const effectiveTargetSafeLtvPct = requiresStrcHedge && offHours
    ? Math.min(activeTargetSafeLtvPct, offHoursOpenMaxSafeLtvPct)
    : activeTargetSafeLtvPct;
  const effectiveTargetSafeLtvBps = Math.round(effectiveTargetSafeLtvPct * 100);
  const vaultMaxBps = options?.vaultMaxLtvBps !== undefined && Number.isFinite(options.vaultMaxLtvBps)
    ? Math.floor(options.vaultMaxLtvBps)
    : undefined;
  const clampedTargetSafeLtvBps = vaultMaxBps !== undefined
    ? Math.min(effectiveTargetSafeLtvBps, vaultMaxBps)
    : effectiveTargetSafeLtvBps;
  const vaultMaxLtvClamped = Boolean(
    (options?.hasOnchainVaultState ?? true)
    && vaultMaxBps !== undefined
    && vaultMaxBps < Math.round(maxConfiguredTargetSafeLtvPct * 100),
  );

  return {
    entryMinDiscountPct,
    matchedRungIndex,
    matchedRung,
    activeRungIndex,
    activeRung,
    activeMinDiscountPct,
    activeMaxDebtSharePct,
    rungMaxTotalDebtRaw,
    activeTargetSafeLtvPct,
    offHoursOpenMaxSafeLtvPct,
    offHoursHoldMaxSafeLtvPct,
    effectiveTargetSafeLtvPct,
    effectiveTargetSafeLtvBps,
    clampedTargetSafeLtvBps,
    maxConfiguredTargetSafeLtvPct,
    vaultMaxLtvClamped,
  };
}

const CR_SCALE = 100_000_000n; // 1e8 精确标度
export const MORPHO_ORACLE_PRICE_SCALE = 10n ** 36n;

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
  /** 本笔投入自有本金（loanToken 最小单位；apyusd-usdc 为 USDC 6d，apyusd-apxusd 为 apxUSD 18d）。 */
  equityUsdc6: bigint;
  /** 实时保守锚 min(cappedCr, liveEstimatedCr)（apyusd-apxusd 池可传 1）。 */
  effectiveAnchorCr: number;
  /** 链上 Chainlink Capped CR（apyusd-apxusd 池可传 1）。 */
  cappedCr: number;
  /** apyUSD.convertToAssets(1e18)（18d）。 */
  vaultRate18: bigint;
  /** Morpho oracle.price()（标度 1e(36 + loanDecimals - 18)：USDC 池 1e24，apxUSD 池 1e36）。 */
  morphoOraclePrice24: bigint;
  /** 当前 apyUSD 买边现货估价（loanToken / apyUSD）。 */
  spotApyPriceUsdc: number;
  /** 策略安全目标 LTV（bps，如 6500）。 */
  targetSafeLtvBps: number;
  /** 金库合约链上硬上限 LTV（bps，如 6800）。 */
  vaultMaxLtvBps: number;
  /** 金库当前已有 Morpho 借款（loanToken 最小单位）。 */
  vaultCurrentDebtUsdc6: bigint;
  /** 金库配置/合约总债务上限（loanToken 最小单位）。 */
  vaultMaxTotalDebtUsdc6: bigint;
  /** Morpho 市场当前可用 loanToken（最小单位）。 */
  morphoAvailableUsdc6: bigint;
  /** 单笔最多借走当前 Morpho 可用流动性的百分比（50–95）。 */
  morphoLiquidityBufferPct: number;
  /** 可选：金库当前已有 Morpho 抵押品（apyUSD 18d），用于计算合并后全仓健康因子。 */
  vaultCurrentCollateralApy18?: bigint;
  /** 实盘预留借款份额向上取整的最小单位数。 */
  debtRoundingReserveRaw?: bigint;
  /** 可选：Morpho 清算阈值（bps，默认 8600）。 */
  lltvBps?: number;
  /** 可选：最大总杠杆倍数硬上限（(E + F) / E <= maxLeverage，默认 5x，严禁 num >= den 满债梭哈，P0-5）。 */
  maxLeverage?: number;
  /** 可选：防接飞刀最高折价上限（%），超过此折价直接拒绝开仓（P0-5）。 */
  maxDiscountPct?: number;
  /** 可选：目标市场 loanToken 小数位（默认 6；apyusd-apxusd 传 18）。 */
  loanDecimals?: number;
  /** 可选：Morpho 池当前总供给与总借款，用于强约束交易后利用率 u_post <= maxPostUtilizationBps（默认 92%）。 */
  morphoTotalSupplyUsdc6?: bigint;
  morphoTotalBorrowUsdc6?: bigint;
  maxPostUtilizationBps?: number;
  /** 可选：v2 合约单笔新增债务硬顶（loanToken 最小单位）。 */
  maxDebtIncreasePerTxUsdc6?: bigint;
  /** 可选：Morpho Blue 单例合约当前持有的 loanToken 余额（最小单位）；单笔闪电贷受 floor(balance / 2) 硬封顶（P1-C1）。 */
  morphoSingletonLoanBalanceRaw?: bigint;
  /** 可选：预留最大滑点裕度（bps，0–2000）；在完成 CR 折算与 vaultMaxLtvBps 硬钳制后扣减，确保 minOut 满足边际 LTV 不等式。 */
  slippageMarginBps?: number;
}

export type FlashLoopSizingCapReason =
  | 'none'
  | 'invalid_inputs'
  | 'ltv_cap_zero'
  | 'max_discount_exceeded'
  | 'morpho_liquidity_below_min'
  | 'morpho_utilization_cap'
  | 'morpho_singleton_balance'
  | 'debt_cap_reached'
  | 'max_leverage'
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
  /** 交易后 Morpho 市场利用率（bps），未传池总额时为 null。 */
  postUtilizationBps?: number | null;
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
    postUtilizationBps: null,
    cappedBy,
    reason,
  };
}

/** 与金库一致，先向下取整到借出币最小单位，再计算 LTV 与清算额度。 */
function collateralValueRaw(collateral18: bigint, oraclePrice: bigint): bigint {
  if (collateral18 <= 0n || oraclePrice <= 0n) return 0n;
  return collateral18 * oraclePrice / MORPHO_ORACLE_PRICE_SCALE;
}

export function maxBorrowForCollateral(collateral18: bigint, oraclePrice: bigint, ltvCapBps: number): bigint {
  if (!Number.isSafeInteger(ltvCapBps) || ltvCapBps <= 0) return 0n;
  return collateralValueRaw(collateral18, oraclePrice) * BigInt(ltvCapBps) / 10_000n;
}

export interface FlashLoopExistingPosition {
  collateral18: bigint;
  debtRaw: bigint;
}

/** 金库分别限制新增债务和交易后总债务，原仓超线时新增抵押可以补足缺口。 */
export function maxFlashForCollateral(
  addedCol18: bigint,
  oraclePrice: bigint,
  marginalCapBps: number,
  vaultCapBps: number,
  existing?: FlashLoopExistingPosition,
  roundingReserveRaw = 0n,
): bigint {
  let limit = maxBorrowForCollateral(addedCol18, oraclePrice, Math.min(marginalCapBps, vaultCapBps));
  if (existing && existing.debtRaw > 0n) {
    const total = maxBorrowForCollateral(existing.collateral18 + addedCol18, oraclePrice, vaultCapBps);
    const remaining = total - existing.debtRaw;
    if (remaining < limit) limit = remaining;
  }
  return limit > roundingReserveRaw && roundingReserveRaw >= 0n ? limit - roundingReserveRaw : 0n;
}

export function morphoLtvBps(debtRaw: bigint, collateral18: bigint, oraclePrice: bigint): number {
  if (debtRaw <= 0n) return 0;
  const value = collateralValueRaw(collateral18, oraclePrice);
  if (value === 0n) return Number.MAX_SAFE_INTEGER;
  return Number((debtRaw * 10_000n + value - 1n) / value);
}

/**
 * 单块原子循环贷动态规模与缩量规划（全 BigInt 精确计算，P0-5 / L208）：
 * 1) 先用防周末陈旧 CR 爆仓公式计算安全预言机 LTV 硬顶，并校验防接飞刀 maxDiscountPct；
 * 2) 按 Morpho 可用流动性缓冲与 92% 交易后利用率拐点缩量，缓冲后可借额为零时拒绝；
 * 3) 彻底废除 num >= den 满债梭哈分支，严格以 equity * maxLeverage、Morpho 可用缓冲、
 *    交易后利用率上限与剩余总债空间联合封顶，并逐 wei 校对链上边际 LTV 整数不等式。
 */
export function planFlashLoopSizing(input: FlashLoopSizingInput): FlashLoopSizingPlan {
  const currentDebt = input.vaultCurrentDebtUsdc6;
  const currentCol = input.vaultCurrentCollateralApy18 ?? 0n;
  const reserve = input.debtRoundingReserveRaw ?? 0n;
  const lltvBps = input.lltvBps ?? MORPHO_APY_USDC_LLTV_BPS;
  const loanDecimals = input.loanDecimals ?? 6;
  const maxLeverage = input.maxLeverage ?? DEFAULT_FLASH_LOOP_MAX_LEVERAGE;
  const maxPostUtilBps = input.maxPostUtilizationBps ?? DEFAULT_MAX_POST_UTILIZATION_BPS;

  const slippageMarginBps = input.slippageMarginBps ?? 0;
  if (
    input.equityUsdc6 <= 0n
    || input.vaultRate18 <= 0n
    || input.morphoOraclePrice24 <= 0n
    || currentDebt < 0n
    || currentCol < 0n
    || reserve < 0n
    || input.vaultMaxTotalDebtUsdc6 < 0n
    || input.morphoAvailableUsdc6 < 0n
    || !Number.isFinite(input.morphoLiquidityBufferPct)
    || input.morphoLiquidityBufferPct <= 0
    || input.morphoLiquidityBufferPct > 100
    || !Number.isSafeInteger(lltvBps)
    || lltvBps <= 0
    || lltvBps > 10_000
    || !Number.isSafeInteger(loanDecimals)
    || loanDecimals < 0
    || loanDecimals > 18
    || !Number.isFinite(maxLeverage)
    || maxLeverage <= 1
    || maxLeverage > 10
    || !Number.isSafeInteger(maxPostUtilBps)
    || maxPostUtilBps <= 0
    || maxPostUtilBps > 10_000
    || !Number.isFinite(slippageMarginBps)
    || slippageMarginBps < 0
    || slippageMarginBps > 2_000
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
  // 须在完成 CR 折算与 vaultMaxLtvBps 钳制后再扣减滑点裕度，避免 vaultMaxLtvBps < targetSafeLtvBps 时滑点裕度被吞没导致 minOut 越界
  const safeSlipBps = Math.floor(slippageMarginBps);
  const planningLtvCapBps = safeSlipBps > 0
    ? Math.max(0, Math.floor((targetOracleLtvCapBps * (10_000 - safeSlipBps)) / 10_000) - 1)
    : targetOracleLtvCapBps;

  // P0-5：防接飞刀最大折价上限拦截（真实脱锚/预言机滞后熔断）
  if (input.maxDiscountPct !== undefined) {
    if (!Number.isFinite(input.maxDiscountPct) || input.maxDiscountPct <= 0 || input.maxDiscountPct >= 95) {
      return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'invalid_inputs', 'maxDiscountPct 参数无效');
    }
    const anchorCr1e8 = toPositiveScaled1e8(input.effectiveAnchorCr);
    // 保留 18 位汇率，按 1e26 标度比较，避免把上限外的报价截回区间。
    const anchorNav = anchorCr1e8 * input.vaultRate18;
    const spot = spotPrice1e8 * 10n ** 18n;
    if (anchorNav > 0n && spot < anchorNav) {
      const discountScaled = (anchorNav - spot) * 10_000n;
      const maxDiscountBps = BigInt(Math.round(input.maxDiscountPct * 100));
      if (discountScaled > maxDiscountBps * anchorNav) {
        return emptySizingPlan(
          currentDebt,
          targetOracleLtvCapBps,
          'max_discount_exceeded',
          `当前折价超过防接飞刀上限 ${input.maxDiscountPct}%，已拦截开仓`,
        );
      }
    }
  }

  if (currentDebt + reserve >= input.vaultMaxTotalDebtUsdc6) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'debt_cap_reached', '金库当前负债已达总债务上限');
  }
  const remainingDebtHeadroom = input.vaultMaxTotalDebtUsdc6 - currentDebt - reserve;

  const bufferBps = BigInt(Math.round(input.morphoLiquidityBufferPct * 100));
  const morphoSafeBorrowCap = (input.morphoAvailableUsdc6 * bufferBps) / 10_000n;
  if (morphoSafeBorrowCap <= 0n) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'morpho_liquidity_below_min', 'Morpho 缓冲后可用借款额为零');
  }

  // 交易后利用率拐点护栏 u_post <= maxPostUtilBps（默认 92%）
  let utilBorrowCap: bigint | null = null;
  if (input.morphoTotalSupplyUsdc6 !== undefined && input.morphoTotalBorrowUsdc6 !== undefined) {
    if (input.morphoTotalSupplyUsdc6 <= 0n || input.morphoTotalBorrowUsdc6 < 0n) {
      return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'invalid_inputs', 'Morpho 池供给/借款总额无效');
    }
    const maxTotalBorrow = (input.morphoTotalSupplyUsdc6 * BigInt(maxPostUtilBps)) / 10_000n;
    if (input.morphoTotalBorrowUsdc6 >= maxTotalBorrow) {
      return emptySizingPlan(
        currentDebt,
        targetOracleLtvCapBps,
        'morpho_utilization_cap',
        `Morpho 池利用率已达或超过 ${(maxPostUtilBps / 100).toFixed(2)}% 拐点护栏`,
      );
    }
    utilBorrowCap = maxTotalBorrow - input.morphoTotalBorrowUsdc6;
  }

  // 通用小数位精确推导（collateral=18d, loan=loanDecimals）：
  // collateralScale = 10^(26 - loanDecimals)，denScale = 10^(14 + loanDecimals)
  const collateralScale = 10n ** BigInt(26 - loanDecimals);
  const denScale = 10n ** BigInt(14 + loanDecimals);
  const num = input.morphoOraclePrice24 * BigInt(planningLtvCapBps);
  const den = spotPrice1e8 * denScale;

  const equityUsdc6 = input.equityUsdc6;
  // P0-5 硬杠杆封顶：(E + F) <= E * maxLeverage => F <= floor(E * (maxLeverage - 1))
  const maxBorrowMultBps = BigInt(Math.floor((maxLeverage - 1) * 10_000));
  const maxFlashByLeverage = (equityUsdc6 * maxBorrowMultBps) / 10_000n;
  if (maxFlashByLeverage <= 0n) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'max_leverage', '最大杠杆倍数对应的可借额度为零');
  }

  const vaultCappedLtv = input.vaultMaxLtvBps < Math.floor(input.targetSafeLtvBps)
    && targetOracleLtvCapBps === Math.floor(input.vaultMaxLtvBps);

  let flashAmountUsdc6: bigint;
  let cappedBy: FlashLoopSizingCapReason = vaultCappedLtv ? 'vault_max_ltv' : 'none';

  // P0-5：彻底废除 num >= den 满债梭哈分支，改为统一受 maxFlashByLeverage（equity * maxLeverage）硬封顶
  if (num >= den) {
    flashAmountUsdc6 = maxFlashByLeverage;
    cappedBy = 'max_leverage';
  } else {
    const idealFlash = (equityUsdc6 * num) / (den - num);
    if (idealFlash > maxFlashByLeverage) {
      flashAmountUsdc6 = maxFlashByLeverage;
      cappedBy = 'max_leverage';
    } else {
      flashAmountUsdc6 = idealFlash;
    }
  }

  // 依次施加池缓冲、总债空间、v2 单笔增量债顶、92% 利用率拐点护栏（取最紧约束）
  const applyCap = (cap: bigint | null, reason: FlashLoopSizingCapReason): void => {
    if (cap !== null && cap >= 0n && flashAmountUsdc6 > cap) {
      flashAmountUsdc6 = cap;
      cappedBy = reason;
    }
  };
  applyCap(morphoSafeBorrowCap, 'morpho_liquidity_buffer');
  applyCap(remainingDebtHeadroom, 'max_total_debt');
  if (input.maxDebtIncreasePerTxUsdc6 !== undefined) {
    if (input.maxDebtIncreasePerTxUsdc6 <= 0n) {
      return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'debt_cap_reached', '金库单笔新增债务上限为零');
    }
    applyCap(input.maxDebtIncreasePerTxUsdc6, 'max_total_debt');
  }
  applyCap(utilBorrowCap, 'morpho_utilization_cap');
  if (input.morphoSingletonLoanBalanceRaw !== undefined) {
    if (input.morphoSingletonLoanBalanceRaw < 0n) {
      return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'invalid_inputs', 'Morpho 单例合约代币余额参数无效');
    }
    const singletonHalfCap = input.morphoSingletonLoanBalanceRaw / 2n;
    if (singletonHalfCap <= 0n) {
      return emptySizingPlan(
        currentDebt,
        targetOracleLtvCapBps,
        'morpho_singleton_balance',
        'Morpho 单例合约可用代币余额不足（单笔闪电贷上限须 <= 单例余额 / 2）',
      );
    }
    applyCap(singletonHalfCap, 'morpho_singleton_balance');
  }

  // 滑点只作用于新增抵押。已有仓位超线时，以最坏到账量核算还能借出的总额度。
  const existing = input.vaultCurrentCollateralApy18 === undefined
    ? undefined : { collateral18: currentCol, debtRaw: currentDebt };
  const allowedForOutput = (out: bigint): bigint => {
    const planningLimit = maxBorrowForCollateral(out, input.morphoOraclePrice24, planningLtvCapBps);
    const minOut = out * BigInt(10_000 - safeSlipBps) / 10_000n;
    const limit = maxFlashForCollateral(
      minOut, input.morphoOraclePrice24, targetOracleLtvCapBps, input.vaultMaxLtvBps, existing, reserve,
    );
    return limit < planningLimit ? limit : planningLimit;
  };
  // 缩量会同时减少产出，须用新产出再核算额度。先试直接缩量，再对大额缺口二分。
  let totalUsdc6 = equityUsdc6 + flashAmountUsdc6;
  let estimatedApyOut18 = (totalUsdc6 * collateralScale) / spotPrice1e8;
  let maxAllowed = allowedForOutput(estimatedApyOut18);
  for (let iter = 0; flashAmountUsdc6 > maxAllowed && iter < 8; iter++) {
    flashAmountUsdc6 = maxAllowed;
    totalUsdc6 = equityUsdc6 + flashAmountUsdc6;
    estimatedApyOut18 = (totalUsdc6 * collateralScale) / spotPrice1e8;
    maxAllowed = allowedForOutput(estimatedApyOut18);
  }
  if (flashAmountUsdc6 > maxAllowed) {
    let lo = 0n;
    let hi = maxAllowed;
    for (let iter = 0; lo < hi && iter < 128; iter++) {
      const mid = (lo + hi + 1n) / 2n;
      const out = (equityUsdc6 + mid) * collateralScale / spotPrice1e8;
      if (mid <= allowedForOutput(out)) lo = mid;
      else hi = mid - 1n;
    }
    flashAmountUsdc6 = lo;
    totalUsdc6 = equityUsdc6 + lo;
    estimatedApyOut18 = totalUsdc6 * collateralScale / spotPrice1e8;
    maxAllowed = allowedForOutput(estimatedApyOut18);
  }
  if (flashAmountUsdc6 > maxAllowed) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'ltv_cap_zero', '整数缩量后仍超出金库可借额度');
  }

  if (flashAmountUsdc6 <= 0n || estimatedApyOut18 <= 0n) {
    return emptySizingPlan(currentDebt, targetOracleLtvCapBps, 'ltv_cap_zero', '规划后的闪电贷借款额或产出 apyUSD 为零');
  }

  const projectedDebtUsdc6 = currentDebt + flashAmountUsdc6;

  // 本笔边际预言机 LTV（bps）
  const effectiveOracleLtvBps = morphoLtvBps(flashAmountUsdc6, estimatedApyOut18, input.morphoOraclePrice24);

  // 与 getPositionState 的 healthFactor1e4 对齐，按清算额度向下取整。
  let projectedHf: number | null = null;
  const hfColApy18 = input.vaultCurrentCollateralApy18 !== undefined
    ? currentCol + estimatedApyOut18
    : estimatedApyOut18;
  const hfDebtUsdc6 = input.vaultCurrentCollateralApy18 !== undefined
    ? projectedDebtUsdc6
    : flashAmountUsdc6;
  if (hfDebtUsdc6 > 0n) {
    const maxAtLltv = maxBorrowForCollateral(hfColApy18, input.morphoOraclePrice24, lltvBps);
    projectedHf = Number(maxAtLltv * 10_000n / hfDebtUsdc6) / 10_000;
  }

  let postUtilizationBps: number | null = null;
  if (input.morphoTotalSupplyUsdc6 !== undefined && input.morphoTotalBorrowUsdc6 !== undefined && input.morphoTotalSupplyUsdc6 > 0n) {
    postUtilizationBps = Number(((input.morphoTotalBorrowUsdc6 + flashAmountUsdc6) * 10_000n) / input.morphoTotalSupplyUsdc6);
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
    postUtilizationBps,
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
