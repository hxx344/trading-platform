// 以太坊主网 Apyx 2.0 监控常量与公开只读数据源配置（docs/apyx.md）。
// 全程只读公开链上状态与行情，不包含任何私钥或账户凭据。

import { MORPHO_REST_API_BASE } from '../eth/morpho-rest.ts';

/** 以太坊主网通用公共路由器与 Morpho Blue AdaptiveCurveIRM（主网已实证）。 */
export const CURVE_ROUTER_NG = '0x16C6521Dff6baB339122a0FE25a9116693265353' as const;
export const ADAPTIVE_CURVE_IRM = '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC' as const;

export const MORPHO_APY_USDC_MARKET_ID = '0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291' as const;
export const MORPHO_APY_USDC_ORACLE = '0xff1487BDa8049a536F912e41E27B82a8A3845862' as const;
/** Morpho Blue apyUSD / apxUSD 零 STRC 风险池（主网 idToMarketParams 实证）。 */
export const MORPHO_APY_APX_MARKET_ID = '0xe23380494e365453f72f736f2d941959ae945773eb67a06cf4f538c7c4201264' as const;
export const MORPHO_APY_APX_ORACLE = '0x770661EE520Ff9F7D8FaCAdC4EFF885739Bd8872' as const;
export const MORPHO_APY_APX_LLTV_BPS = 8_600;
export const MORPHO_APY_APX_LLTV_18 = 860_000_000_000_000_000n;

export const APYX_CONTRACTS = {
  apxUsd: '0x98A878b1Cd98131B271883B390f68D2c90674665',
  apyUsd: '0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  crOracle: '0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4',
  strcOracle: '0xf4d2076277fff631EFC4385Ab36b1f7734218d23',
  curveApxUsdc: '0x6F63deEDc9870D6c16FC644C6654748352cdc87c',
  curveApyApx: '0xe41be7B340f7c2EDA4DA1e99b42Ee1b228b526b7',
  curveRouterNg: CURVE_ROUTER_NG,
  morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  adaptiveCurveIrm: ADAPTIVE_CURVE_IRM,
  morphoApyUsdcOracle: MORPHO_APY_USDC_ORACLE,
  morphoApyApxOracle: MORPHO_APY_APX_ORACLE,
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
} as const;

/** 以太坊主网 CoW Protocol (Gnosis Protocol v2) 官方核心合约与 API（硬编码白名单，docs/apyx.md 第 6 节）。 */
export const ETH_MAINNET_CHAIN_ID = 1n;
export const COW_CONTRACTS = {
  settlement: '0x9008D19f58AAbD9eD0D60971565AA8510560ab41',
  vaultRelayer: '0xC92E8bdf79f0507f65a392b0ab4667716BFE0110',
} as const;
export const COW_API_BASE = 'https://api.cow.fi/mainnet';
export const COW_MAINNET_DOMAIN_SEPARATOR_HEX = '0xc078f884a2676e1345748b1feace7b0abee5d00ecadb6e574dcdd109a63e8943';

/** 以太坊主网 KyberSwap DSLO Limit Order Protocol 核心合约与 API（已在主网实证，docs/apyx.md §13）。 */
export const KYBER_DSLO_CONTRACTS = {
  protocol: '0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c',
  feeRecipient: '0x1111115af63bfbcc151e5753e2ea1a29c79d2f01',
  router: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5',
} as const;
export const KYBER_DSLO_DOMAIN_SEPARATOR_HEX = '0x6be3ed8321cd445839be95cf41496dbcf9e0521c8d780de0e2f49307215eca61';
export const KYBER_LIMIT_ORDER_API_BASE = 'https://limit-order.kyberswap.com';
export const KYBER_DSLO_FEE_UNITS = 100_000n;
export const KYBER_DSLO_DEFAULT_FEE_UNITS = 100n; // 0.10%实测 Maker 费率
export const APYX_WALLET_FILE = 'apyx-wallet.json';

/** 单次观测相对已核实高度（按 12s/块外推）允许的最大块号跳变，用于拦截异常虚高块号毒化高水位。 */
export const MAX_RPC_HEAD_JUMP_BLOCKS = 64;

/** 金库身份读取须覆盖已确认的历史高度，区块时间允许滞后 120 秒或领先本机 30 秒，并可选校验块号上界。 */
export function vaultHeadIsCurrent(
  blockNumber: number,
  blockTimestampMs: number,
  nowMs: number,
  minHeight = 0,
  maxHeight?: number,
): boolean {
  const ageMs = nowMs - blockTimestampMs;
  const withinMax = maxHeight === undefined
    || (Number.isSafeInteger(maxHeight) && maxHeight >= 0 && blockNumber <= maxHeight);
  return Number.isSafeInteger(minHeight) && minHeight >= 0
    && Number.isSafeInteger(blockNumber) && blockNumber >= minHeight
    && withinMax
    && Number.isSafeInteger(blockTimestampMs) && blockTimestampMs > 0
    && Number.isSafeInteger(nowMs) && nowMs > 0
    && ageMs >= -30_000 && ageMs <= 120_000;
}
export const APYX_EXEC_DB_FILE = 'apyx-exec.sqlite';
export const APYX_HEDGE_SYMBOL = 'STRCUSDT';

/** 仅在 action 及其金额/目标都经过编码器校验后用于选择恢复通道。 */
export function isVaultRecoveryAction(intent: { action: string; amount?: unknown; newOperator?: unknown }): boolean {
  switch (intent.action) {
    case 'withdrawToken':
    case 'withdrawETH':
    case 'rescueERC20':
    case 'revokeRelayerApprovals':
    case 'revokeAllSpenderApprovals':
    case 'pause':
    case 'emergencyPause':
    case 'bumpOrderEpoch':
    case 'invalidateOrders':
    case 'cancelProtocolOrders':
    case 'advanceProtocolNonce':
    case 'cancelOwnershipTransfer':
    case 'acceptOwnership':
      return true;
    case 'approveRelayer':
    case 'approveSpender':
      return typeof intent.amount === 'string' && /^0+(?:\.0+)?$/.test(intent.amount.trim());
    case 'setOperator':
      return typeof intent.newOperator === 'string' && /^0x0{40}$/i.test(intent.newOperator.trim());
    default:
      return false;
  }
}

function isCanonicalZeroAmount(value: unknown): boolean {
  if (typeof value === 'bigint') return value === 0n;
  if (typeof value === 'number') return Number.isFinite(value) && value === 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^0+(?:\.0+)?$/.test(trimmed) || /^0x0+$/i.test(trimmed);
  }
  return false;
}

function isProvidedBudgetField(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== 'string' || value.trim().length > 0;
}

/** 仅在 action 及其参数经编码器校验后用于判定 MorphoLoopVault 应急恢复通道（Operator 被撤权时仍可离线生成冷钱包自救 calldata）。 */
export function isFlashLoopRecoveryAction(intent: {
  action: string;
  newOperator?: unknown;
  allowed?: unknown;
  newBudget?: unknown;
  newBudgetRaw?: unknown;
}): boolean {
  switch (intent.action) {
    case 'withdrawToken':
    case 'withdrawETH':
    case 'rescueERC20':
    case 'ownerWithdrawCollateral':
    case 'ownerRepay':
    case 'ownerDeLoop':
    case 'pause':
    case 'emergencyPause':
    case 'cancelOwnershipTransfer':
    case 'acceptOwnership':
      return true;
    case 'setOperator':
      return typeof intent.newOperator === 'string' && /^0x0{40}$/i.test(intent.newOperator.trim());
    case 'setRouter':
      return intent.allowed === false;
    case 'setRemainingEquityBudget': {
      const hasBudget = isProvidedBudgetField(intent.newBudget);
      const hasRaw = isProvidedBudgetField(intent.newBudgetRaw);
      if (!hasBudget && !hasRaw) return false;
      if (hasBudget && !isCanonicalZeroAmount(intent.newBudget)) return false;
      if (hasRaw && !isCanonicalZeroAmount(intent.newBudgetRaw)) return false;
      return true;
    }
    default:
      return false;
  }
}

export {
  DEFAULT_FLASH_LOOP_BUILDERS,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_WALLET_FILE,
  MORPHO_APY_USDC_LLTV_18,
  MORPHO_APY_USDC_LLTV_BPS,
} from './flash-loop-types.ts';

export const APYX_DECIMALS = {
  apxUsd: 18,
  apyUsd: 18,
  usdc: 6,
  oracle: 8,
} as const;

export type ApyxMorphoMarketKey = 'apyusd-usdc' | 'apyusd-apxusd';

export interface MorphoMarketParamsSpec {
  readonly loanToken: string;
  readonly collateralToken: string;
  readonly oracle: string;
  readonly irm: string;
  readonly lltv: bigint;
}

/** Morpho Blue apyUSD / USDC 核心市场标准参数（86% LLTV，含 STRC 敞口）。 */
export const MORPHO_APY_USDC_MARKET_PARAMS: MorphoMarketParamsSpec = {
  loanToken: APYX_CONTRACTS.usdc,
  collateralToken: APYX_CONTRACTS.apyUsd,
  oracle: MORPHO_APY_USDC_ORACLE,
  irm: ADAPTIVE_CURVE_IRM,
  lltv: 860_000_000_000_000_000n,
} as const;

/** Morpho Blue apyUSD / apxUSD 零 STRC 风险池标准参数（86% LLTV，纯汇率套利池）。 */
export const MORPHO_APY_APX_MARKET_PARAMS: MorphoMarketParamsSpec = {
  loanToken: APYX_CONTRACTS.apxUsd,
  collateralToken: APYX_CONTRACTS.apyUsd,
  oracle: MORPHO_APY_APX_ORACLE,
  irm: ADAPTIVE_CURVE_IRM,
  lltv: MORPHO_APY_APX_LLTV_18,
} as const;

/** Morpho Blue 核心市场 bytes32 ID 与链上 IRM/预言机参数，供主网直读 market + borrowRateView 彻底消除外部 API 单点。 */
export const MORPHO_CORE_MARKETS = [
  {
    key: 'apyusd-usdc' as const,
    marketId: MORPHO_APY_USDC_MARKET_ID,
    label: 'apyUSD / USDC',
    collateralSymbol: 'apyUSD',
    collateralAddress: APYX_CONTRACTS.apyUsd,
    collateralDecimals: APYX_DECIMALS.apyUsd,
    loanSymbol: 'USDC',
    loanAddress: APYX_CONTRACTS.usdc,
    loanDecimals: APYX_DECIMALS.usdc,
    oracleAddress: MORPHO_APY_USDC_ORACLE,
    irmAddress: ADAPTIVE_CURVE_IRM,
    lltv: 0.86,
    lltv18: 860_000_000_000_000_000n,
    marketParams: MORPHO_APY_USDC_MARKET_PARAMS,
    strcExposed: true,
  },
  {
    key: 'apyusd-apxusd' as const,
    marketId: MORPHO_APY_APX_MARKET_ID,
    label: 'apyUSD / apxUSD',
    collateralSymbol: 'apyUSD',
    collateralAddress: APYX_CONTRACTS.apyUsd,
    collateralDecimals: APYX_DECIMALS.apyUsd,
    loanSymbol: 'apxUSD',
    loanAddress: APYX_CONTRACTS.apxUsd,
    loanDecimals: APYX_DECIMALS.apxUsd,
    oracleAddress: MORPHO_APY_APX_ORACLE,
    irmAddress: ADAPTIVE_CURVE_IRM,
    lltv: 0.86,
    lltv18: MORPHO_APY_APX_LLTV_18,
    marketParams: MORPHO_APY_APX_MARKET_PARAMS,
    strcExposed: false,
  },
] as const;

export const DEFAULT_ETH_RPC_URLS = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.llamarpc.com',
  'https://1rpc.io/eth',
  'https://eth.drpc.org',
] as const;

export { MORPHO_REST_API_BASE };
export const BINANCE_FAPI_BASE = 'https://fapi.binance.com';

/** Curve 深度与滑点探测档位（美元/等值名义金额）；现货探针 1,000 以避开 0 舍入与过小尘埃。 */
export const CURVE_SPOT_PROBE_UNITS = 1_000;
export const CURVE_DEPTH_TIERS = [10_000, 100_000, 500_000] as const;

/**
 * Curve StableSwap-NG TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)
 * 用于监听 Curve apxUSD/USDC 主池的大额 apxUSD 砸盘（sold_id=0 -> bought_id=1）。
 * 公开 RPC（如 1rpc 限 50 块、drpc 限 100 块）对 eth_getLogs 块跨度有硬限制，按 40 块分片、单轮最多 3 片（120 块）。
 */
export const CURVE_TOKEN_EXCHANGE_TOPIC = '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140';
export const CURVE_LOG_CHUNK_BLOCKS = 40;
export const CURVE_LOG_MAX_CHUNKS_PER_POLL = 3;

/** 基于 2026-07-30 至 12-05 共 128 天主网历史统计的比率参考带与休市估算参数。 */
export const APYX_REFERENCE = {
  peg: 1.0,
  calmMedian: 0.9896,
  median128d: 0.9865,
  stressMedian: 0.9775,
  p5Dip: 0.9432,
  dipTrigger: 0.94,
  extremeDip: 0.92,
  offHoursBeta: 0.8,
  oracleOffHoursMs: 2 * 3_600_000,
} as const;

export function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function rpcEndpointLabel(url: string, isCustom = false): string {
  if (isCustom) return 'custom-rpc';
  try {
    return new URL(url).hostname;
  } catch {
    return 'rpc';
  }
}

/** 校验用户录入的主网 RPC URL：允许 https，或本机/内网/Tailscale 自建节点的 http，严禁携带账号密码或 hash。 */
export function validEthRpcUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  return parsed.protocol === 'http:'
    && /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/.test(parsed.hostname);
}

/**
 * 解析公开以太坊 RPC 列表：可选环境覆盖仅接受 https:// URL，
 * 避免向非加密地址或本地服务发起请求，且对外日志只输出脱敏标签。
 */
export function resolveEthRpcUrls(envUrl = process.env.APYX_ETH_RPC_URL): { urls: string[]; customUrl: string | null } {
  let customUrl: string | null = null;
  if (typeof envUrl === 'string' && envUrl.trim()) {
    try {
      const parsed = new URL(envUrl.trim());
      if (parsed.protocol === 'https:' && parsed.hostname) {
        customUrl = parsed.toString();
      }
    } catch {
      customUrl = null;
    }
  }
  const urls: string[] = [];
  if (customUrl) urls.push(customUrl);
  for (const url of DEFAULT_ETH_RPC_URLS) {
    if (!urls.includes(url)) urls.push(url);
  }
  return { urls, customUrl };
}
