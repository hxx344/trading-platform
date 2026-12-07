// Apyx apyUSD 单块原子循环贷白名单路由器并行竞速与零 API 本地 calldata 构造器（ParaSwap V6.2 + Pendle V4 + Curve Router NG + 无状态 PoolSwapAdapter）。
// 关键保障：
// 1) 零 API 兜底路由：内置 Curve Router NG v1.1 与无状态通用 PoolSwapAdapter 纯本地 calldata 编码，ParaSwap+Pendle 双挂时仍可 0ms 构造开/平仓交易（P1-11 + S2）；
// 2) 将不可执行 Direct 基准移出实盘 Promise.all（仅在显式 includeDirectBenchmark=true 时运行），彻底消除 4s 尾部拖慢；
// 3) 250–350ms Soft-Deadline 竞速 + 本地 0ms StableSwap-NG 数学预筛 + 全路由（含 Pendle 多路线）严格扣除 (baseFee + priorityFee) * gasLimit 净产出比价（S2 + S4）；
// 4) 全链路严守 L206（使用 anySignal，严禁 AbortSignal.any）与 L208（产出与滑点纯 BigInt 比较），支持 apyusd-usdc 与 apyusd-apxusd 双市场。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeUint256,
  encodeAggregate3,
  encodeCall,
  encodeInt128,
  encodeUint256,
} from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS } from './contracts.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import type { FetchImpl } from './rpc.ts';
import {
  encodeCurveRouterNgExchangeCall,
  encodePoolSwapAdapterSwapCall,
  type PoolSwapAdapterStep,
} from './flash-loop-codec.ts';
import {
  quoteLocalApyPath,
  type LocalCurveApyPoolBundle,
  type LocalCurveApySubpath,
} from './flash-loop-math.ts';
import {
  FLASH_LOOP_CONTRACTS,
  getFlashLoopMarket,
  sanitizeFlashLoopError,
  type FlashLoopMarketKey,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
} from './flash-loop-types.ts';

export const PARASWAP_API_BASE = 'https://api.paraswap.io';
export const PENDLE_API_BASE = 'https://api-v2.pendle.finance';
export const PARASWAP_V62_ROUTER = lower(FLASH_LOOP_CONTRACTS.paraswapV62);
export const PENDLE_V4_ROUTER = lower(FLASH_LOOP_CONTRACTS.pendleV4);
export const CURVE_ROUTER_NG_ROUTER = lower(FLASH_LOOP_CONTRACTS.curveRouterNg);
export const ROUTER_QUOTE_TIMEOUT_MS = 1_500;
export const DEFAULT_ROUTER_SOFT_DEADLINE_MS = 300;
const MAX_ROUTER_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ROUTER_ERROR_BYTES = 4 * 1024;

async function readRouterErrorDetail(res: Response, signal: AbortSignal): Promise<string> {
  try {
    const body = await readJsonResponse(res, { maxBytes: MAX_ROUTER_ERROR_BYTES, signal }) as Record<string, unknown>;
    const rawMsg = typeof body?.message === 'string'
      ? body.message
      : (typeof body?.error === 'string' ? body.error : '');
    const clean = sanitizeFlashLoopError(rawMsg).trim();
    return clean ? `：${clean.slice(0, 120)}` : '';
  } catch {
    await res.body?.cancel().catch(() => undefined);
    return '';
  }
}

const PREVIEW_DEPOSIT_SELECTOR = selector('previewDeposit(uint256)'); // 0xef8b30f7
const DEFAULT_DIRECT_GAS_ESTIMATE = 420_000n;
const DEFAULT_CURVE_NG_1HOP_GAS_ESTIMATE = 340_000n;
const DEFAULT_CURVE_NG_2HOP_GAS_ESTIMATE = 430_000n;
const DEFAULT_ADAPTER_1HOP_GAS_ESTIMATE = 300_000n;
const DEFAULT_ADAPTER_2HOP_GAS_ESTIMATE = 380_000n;
const DEFAULT_PARASWAP_GAS_ESTIMATE = 750_000n;
const DEFAULT_PENDLE_GAS_ESTIMATE = 820_000n;

export type FlashLoopTradeDirection = 'open' | 'close';
export type DirectSubpathKind = LocalCurveApySubpath;

export interface DirectQuoteResult {
  expectedOutRaw: bigint;
  directSubpath: DirectSubpathKind;
  estimatedGas?: bigint;
  routeSummary?: string;
}

export type DirectQuoteProvider = (
  direction: FlashLoopTradeDirection,
  amountInRaw: bigint,
  signal: AbortSignal,
) => Promise<DirectQuoteResult>;

export interface RouteQuoteRequest {
  direction: FlashLoopTradeDirection;
  /** 目标 Morpho 市场（默认 apyusd-usdc；支持 apyusd-apxusd 零 STRC 风险池）。 */
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  vaultAddress: string;
  operatorAddress: string;
  maxSlippageBps: number;
  routerPreference: FlashLoopRouterPreference;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(PARASWAP_V62_ROUTER)（默认 true）。 */
  allowParaswap?: boolean;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(PENDLE_V4_ROUTER)（默认 true）。 */
  allowPendle?: boolean;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(CURVE_ROUTER_NG_ROUTER)（默认 false，冷钱包 setRouter 启用后传 true）。 */
  allowCurveNg?: boolean;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(adapterAddress)（需同时传 adapterAddress）。 */
  allowAdapter?: boolean;
  /** 可选已部署并加入金库白名单的无状态 PoolSwapAdapter 合约地址。 */
  adapterAddress?: string | null;
  /** 是否附带 Direct（Curve/Vault）链上只读参考基准（S2：默认 false，绝不阻塞实盘 Promise.all；仅 UI 预览按需开启）。 */
  includeDirectBenchmark?: boolean;
  /** 同块 Multicall3 采集的 Curve 双池状态 + vaultRate18，用于 0ms 本地数学预筛与零 API 路由报价。 */
  localPools?: LocalCurveApyPoolBundle;
  /** 可选：0ms 本地预筛最低产出门槛；若 skipExternalOnLocalPreScreenFail=true 且本地数学产出低于此门槛，直接跳过外部 API 请求。 */
  preScreenMinOutRaw?: bigint;
  skipExternalOnLocalPreScreenFail?: boolean;
  /** 注入 Direct 只读链上报价器（优先于 rpcClient，便于测试或复用同块快照）。 */
  directQuote?: DirectQuoteProvider;
  /** 可选 RPC 客户端，用于 Direct / 零 API 路由在无 localPools 时的链上询价兜底。 */
  rpcClient?: RpcClient;
  /** 可选 Gas 价格与币价，启用后按扣 Gas 净产出排序；若同时传 priorityFeeWei，将自动相加避免漏算小费（S4）。 */
  gasPriceWei?: bigint;
  /** 可选显式区块 baseFeePerGas（wei），优先与 priorityFeeWei 求和。 */
  baseFeePerGasWei?: bigint;
  /** 可选显式优先费 priorityFeePerGas（wei），严格计入全路由 Gas 折算（S4）。 */
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  /** apyusd-apxusd 市场平仓/开仓时用于将 Gas USD 折算为 apxUSD 的参考价（默认 1.0）。 */
  loanTokenPriceUsd?: number;
  /** Soft-Deadline 毫秒窗口（默认 300ms）：首个可执行报价返回后最多再等此时间即收口并中止慢路；传 0 关闭。 */
  softDeadlineMs?: number;
  fetchImpl?: FetchImpl;
  paraswapBaseUrl?: string;
  pendleBaseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

export interface FlashLoopRouteCandidate {
  routerMode: FlashLoopRouterMode;
  routerAddress: string | null;
  /** 通用无特征金库仅执行白名单外部路由器（Curve Router NG / PoolSwapAdapter / ParaSwap V6.2 / Pendle V4）；Direct 为只读参考（executable=false）。 */
  executable: boolean;
  ok: boolean;
  amountInRaw: bigint;
  expectedOutRaw: bigint;
  minOutRaw: bigint;
  netOutRaw: bigint;
  estimatedGas: bigint | null;
  routerData: Hex;
  directSubpath: DirectSubpathKind | null;
  routeSummary: string | null;
  latencyMs: number;
  error: string | null;
}

export interface SelectedFlashLoopRoute {
  ok: boolean;
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  selected: FlashLoopRouteCandidate | null;
  candidates: FlashLoopRouteCandidate[];
  preScreenedOut?: boolean;
  reason: string | null;
}

function parsePositiveBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value > 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = BigInt(trimmed);
      return n > 0n ? n : null;
    }
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      const n = BigInt(trimmed);
      return n > 0n ? n : null;
    }
  }
  return null;
}

function isZeroTxValue(value: unknown, allowEmpty: boolean): boolean {
  if (value === undefined || value === null || value === '') return allowEmpty;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    return s === '0' || s === '0x0' || s === '0x00';
  }
  if (typeof value === 'number') return value === 0;
  return false;
}

function validCalldata(value: unknown): value is Hex {
  return typeof value === 'string' && isHex(value) && value.length >= 10;
}

function resolveEffectiveGasPriceWei(params: {
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
}): bigint | undefined {
  const tip = params.priorityFeeWei && params.priorityFeeWei > 0n ? params.priorityFeeWei : 0n;
  if (params.baseFeePerGasWei !== undefined && params.baseFeePerGasWei >= 0n) {
    const total = params.baseFeePerGasWei + tip;
    return total > 0n ? total : undefined;
  }
  if (params.gasPriceWei !== undefined && params.gasPriceWei > 0n) {
    return params.gasPriceWei + tip;
  }
  return tip > 0n ? tip : undefined;
}

function tokensForDirection(
  direction: FlashLoopTradeDirection,
  marketKey: FlashLoopMarketKey = 'apyusd-usdc',
): {
  tokenIn: string;
  tokenOut: string;
  decimalsIn: number;
  decimalsOut: number;
} {
  const spec = getFlashLoopMarket(marketKey);
  if (direction === 'open') {
    return {
      tokenIn: spec.loanToken,
      tokenOut: spec.collateralToken,
      decimalsIn: spec.loanDecimals,
      decimalsOut: spec.collateralDecimals,
    };
  }
  return {
    tokenIn: spec.collateralToken,
    tokenOut: spec.loanToken,
    decimalsIn: spec.collateralDecimals,
    decimalsOut: spec.loanDecimals,
  };
}

function computeMinOut(expectedOutRaw: bigint, maxSlippageBps: number): bigint {
  if (expectedOutRaw <= 0n || !Number.isSafeInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= 10_000) {
    return 0n;
  }
  return (expectedOutRaw * BigInt(10_000 - maxSlippageBps)) / 10_000n;
}

/**
 * 扣除 (estimatedGas * (baseFeePerGas + priorityFeeWei)) 折算后的目标产出代币净数量（纯 BigInt，L208 + S4）。
 */
export function computeNetOutRaw(
  direction: FlashLoopTradeDirection,
  expectedOutRaw: bigint,
  estimatedGas: bigint | null,
  gasPriceWei?: bigint,
  ethPriceUsd?: number,
  apyPriceUsd?: number,
  marketKey: FlashLoopMarketKey = 'apyusd-usdc',
  loanTokenPriceUsd = 1,
): bigint {
  if (
    expectedOutRaw <= 0n
    || !estimatedGas
    || estimatedGas <= 0n
    || !gasPriceWei
    || gasPriceWei <= 0n
    || !ethPriceUsd
    || !Number.isFinite(ethPriceUsd)
    || ethPriceUsd <= 0
  ) {
    return expectedOutRaw;
  }
  const ethPrice1e6 = BigInt(Math.round(ethPriceUsd * 1e6));
  if (ethPrice1e6 <= 0n) return expectedOutRaw;
  // gasCostUsdc6 = (estimatedGas * gasPriceWei * ethPrice1e6) / 1e18
  const gasCostUsdc6 = (estimatedGas * gasPriceWei * ethPrice1e6) / (10n ** 18n);
  if (direction === 'close') {
    if (marketKey === 'apyusd-usdc') {
      return expectedOutRaw > gasCostUsdc6 ? expectedOutRaw - gasCostUsdc6 : 0n;
    }
    // apyusd-apxusd 平仓产出为 apxUSD (18d)
    const loanPx = Number.isFinite(loanTokenPriceUsd) && loanTokenPriceUsd > 0 ? loanTokenPriceUsd : 1;
    const loanPx1e8 = BigInt(Math.round(loanPx * 1e8));
    if (loanPx1e8 <= 0n) return expectedOutRaw;
    const gasCostApx18 = (gasCostUsdc6 * (10n ** 20n)) / loanPx1e8;
    return expectedOutRaw > gasCostApx18 ? expectedOutRaw - gasCostApx18 : 0n;
  }
  if (!apyPriceUsd || !Number.isFinite(apyPriceUsd) || apyPriceUsd <= 0) {
    return expectedOutRaw;
  }
  const apyPrice1e8 = BigInt(Math.round(apyPriceUsd * 1e8));
  if (apyPrice1e8 <= 0n) return expectedOutRaw;
  const gasCostApy18 = (gasCostUsdc6 * (10n ** 20n)) / apyPrice1e8;
  return expectedOutRaw > gasCostApy18 ? expectedOutRaw - gasCostApy18 : 0n;
}

function failedCandidate(
  routerMode: FlashLoopRouterMode,
  routerAddress: string | null,
  amountInRaw: bigint,
  latencyMs: number,
  error: unknown,
): FlashLoopRouteCandidate {
  return {
    routerMode,
    routerAddress,
    executable: routerMode !== 'direct',
    ok: false,
    amountInRaw,
    expectedOutRaw: 0n,
    minOutRaw: 0n,
    netOutRaw: 0n,
    estimatedGas: null,
    routerData: '0x',
    directSubpath: null,
    routeSummary: null,
    latencyMs,
    error: sanitizeFlashLoopError(error),
  };
}

function summarizeParaswapRoute(priceRoute: Record<string, unknown>): string | null {
  const bestRoute = priceRoute.bestRoute;
  if (!Array.isArray(bestRoute)) return null;
  const exchanges = new Set<string>();
  for (const branch of bestRoute) {
    if (!branch || typeof branch !== 'object') continue;
    const swaps = (branch as { swaps?: unknown }).swaps;
    if (!Array.isArray(swaps)) continue;
    for (const hop of swaps) {
      if (!hop || typeof hop !== 'object') continue;
      const swapExchanges = (hop as { swapExchanges?: unknown }).swapExchanges;
      if (!Array.isArray(swapExchanges)) continue;
      for (const ex of swapExchanges) {
        if (ex && typeof ex === 'object' && typeof (ex as { exchange?: unknown }).exchange === 'string') {
          exchanges.add((ex as { exchange: string }).exchange);
        }
      }
    }
  }
  return exchanges.size > 0 ? [...exchanges].slice(0, 6).join('+') : null;
}

// ============================================================================
// 1. 零 API 本地路由：Curve Router NG v1.1 & 无状态通用 PoolSwapAdapter
// ============================================================================

function buildCurveRouterNgRouteData(params: {
  marketKey: FlashLoopMarketKey;
  direction: FlashLoopTradeDirection;
  subpath: DirectSubpathKind;
  amountInRaw: bigint;
  minOutRaw: bigint;
  vaultAddress: string;
}): { routerData: Hex; estimatedGas: bigint; routeSummary: string } {
  const usdc = lower(APYX_CONTRACTS.usdc);
  const apx = lower(APYX_CONTRACTS.apxUsd);
  const apy = lower(APYX_CONTRACTS.apyUsd);
  const poolApxUsdc = lower(APYX_CONTRACTS.curveApxUsdc);
  const poolApyApx = lower(APYX_CONTRACTS.curveApyApx);

  if (params.marketKey === 'apyusd-apxusd') {
    if (params.direction === 'open') {
      if (params.subpath === 'erc4626_deposit' || params.subpath === 'curve_plus_deposit') {
        return {
          routerData: encodeCurveRouterNgExchangeCall({
            route: [apx, apy, apy],
            swapParams: [[0, 0, 9, 0, 0]], // swap_type=9 (ERC-4626), i=0 (deposit)
            amountIn: params.amountInRaw,
            minDy: params.minOutRaw,
            receiver: params.vaultAddress,
          }),
          estimatedGas: DEFAULT_CURVE_NG_1HOP_GAS_ESTIMATE,
          routeSummary: 'curve-ng:erc4626-deposit',
        };
      }
      return {
        routerData: encodeCurveRouterNgExchangeCall({
          route: [apx, poolApyApx, apy],
          swapParams: [[1, 0, 1, 10, 2]],
          amountIn: params.amountInRaw,
          minDy: params.minOutRaw,
          receiver: params.vaultAddress,
        }),
        estimatedGas: DEFAULT_CURVE_NG_1HOP_GAS_ESTIMATE,
        routeSummary: 'curve-ng:curve-1hop',
      };
    }
    return {
      routerData: encodeCurveRouterNgExchangeCall({
        route: [apy, poolApyApx, apx],
        swapParams: [[0, 1, 1, 10, 2]],
        amountIn: params.amountInRaw,
        minDy: params.minOutRaw,
        receiver: params.vaultAddress,
      }),
      estimatedGas: DEFAULT_CURVE_NG_1HOP_GAS_ESTIMATE,
      routeSummary: 'curve-ng:curve-1hop',
    };
  }

  // apyusd-usdc 市场
  if (params.direction === 'open') {
    if (params.subpath === 'curve_plus_deposit' || params.subpath === 'erc4626_deposit') {
      return {
        routerData: encodeCurveRouterNgExchangeCall({
          route: [usdc, poolApxUsdc, apx, apy, apy],
          swapParams: [
            [1, 0, 1, 10, 2],
            [0, 0, 9, 0, 0], // swap_type=9 (ERC-4626), i=0 (deposit)
          ],
          amountIn: params.amountInRaw,
          minDy: params.minOutRaw,
          receiver: params.vaultAddress,
        }),
        estimatedGas: DEFAULT_CURVE_NG_2HOP_GAS_ESTIMATE,
        routeSummary: 'curve-ng:curve+erc4626-deposit',
      };
    }
    return {
      routerData: encodeCurveRouterNgExchangeCall({
        route: [usdc, poolApxUsdc, apx, poolApyApx, apy],
        swapParams: [
          [1, 0, 1, 10, 2],
          [1, 0, 1, 10, 2],
        ],
        amountIn: params.amountInRaw,
        minDy: params.minOutRaw,
        receiver: params.vaultAddress,
      }),
      estimatedGas: DEFAULT_CURVE_NG_2HOP_GAS_ESTIMATE,
      routeSummary: 'curve-ng:curve-2hop',
    };
  }

  return {
    routerData: encodeCurveRouterNgExchangeCall({
      route: [apy, poolApyApx, apx, poolApxUsdc, usdc],
      swapParams: [
        [0, 1, 1, 10, 2],
        [0, 1, 1, 10, 2],
      ],
      amountIn: params.amountInRaw,
      minDy: params.minOutRaw,
      receiver: params.vaultAddress,
    }),
    estimatedGas: DEFAULT_CURVE_NG_2HOP_GAS_ESTIMATE,
    routeSummary: 'curve-ng:curve-2hop',
  };
}

function buildPoolSwapAdapterRouteData(params: {
  marketKey: FlashLoopMarketKey;
  direction: FlashLoopTradeDirection;
  subpath: DirectSubpathKind;
  amountInRaw: bigint;
  minOutRaw: bigint;
}): { routerData: Hex; estimatedGas: bigint; routeSummary: string } {
  const usdc = lower(APYX_CONTRACTS.usdc);
  const apx = lower(APYX_CONTRACTS.apxUsd);
  const apy = lower(APYX_CONTRACTS.apyUsd);
  const poolApxUsdc = lower(APYX_CONTRACTS.curveApxUsdc);
  const poolApyApx = lower(APYX_CONTRACTS.curveApyApx);

  let tokenIn: string;
  let tokenOut: string;
  let steps: PoolSwapAdapterStep[];
  let estimatedGas: bigint;
  let routeSummary: string;

  if (params.marketKey === 'apyusd-apxusd') {
    estimatedGas = DEFAULT_ADAPTER_1HOP_GAS_ESTIMATE;
    if (params.direction === 'open') {
      tokenIn = apx;
      tokenOut = apy;
      if (params.subpath === 'erc4626_deposit' || params.subpath === 'curve_plus_deposit') {
        steps = [{ kind: 3, pool: apy, tokenIn: apx, tokenOut: apy, i: 0, j: 0, minOut: params.minOutRaw }];
        routeSummary = 'adapter:erc4626-deposit';
      } else {
        steps = [{ kind: 1, pool: poolApyApx, tokenIn: apx, tokenOut: apy, i: 1, j: 0, minOut: params.minOutRaw }];
        routeSummary = 'adapter:curve-1hop';
      }
    } else {
      tokenIn = apy;
      tokenOut = apx;
      steps = [{ kind: 1, pool: poolApyApx, tokenIn: apy, tokenOut: apx, i: 0, j: 1, minOut: params.minOutRaw }];
      routeSummary = 'adapter:curve-1hop';
    }
  } else if (params.direction === 'open') {
    tokenIn = usdc;
    tokenOut = apy;
    estimatedGas = DEFAULT_ADAPTER_2HOP_GAS_ESTIMATE;
    if (params.subpath === 'curve_plus_deposit' || params.subpath === 'erc4626_deposit') {
      steps = [
        { kind: 1, pool: poolApxUsdc, tokenIn: usdc, tokenOut: apx, i: 1, j: 0, minOut: 0n },
        { kind: 3, pool: apy, tokenIn: apx, tokenOut: apy, i: 0, j: 0, minOut: params.minOutRaw },
      ];
      routeSummary = 'adapter:curve+erc4626-deposit';
    } else {
      steps = [
        { kind: 1, pool: poolApxUsdc, tokenIn: usdc, tokenOut: apx, i: 1, j: 0, minOut: 0n },
        { kind: 1, pool: poolApyApx, tokenIn: apx, tokenOut: apy, i: 1, j: 0, minOut: params.minOutRaw },
      ];
      routeSummary = 'adapter:curve-2hop';
    }
  } else {
    tokenIn = apy;
    tokenOut = usdc;
    estimatedGas = DEFAULT_ADAPTER_2HOP_GAS_ESTIMATE;
    steps = [
      { kind: 1, pool: poolApyApx, tokenIn: apy, tokenOut: apx, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: poolApxUsdc, tokenIn: apx, tokenOut: usdc, i: 0, j: 1, minOut: params.minOutRaw },
    ];
    routeSummary = 'adapter:curve-2hop';
  }

  return {
    routerData: encodePoolSwapAdapterSwapCall({
      tokenIn,
      tokenOut,
      amountIn: params.amountInRaw,
      minAmountOut: params.minOutRaw,
      steps,
    }),
    estimatedGas,
    routeSummary,
  };
}

async function resolveOnchainOrLocalCurveQuote(params: {
  marketKey: FlashLoopMarketKey;
  direction: FlashLoopTradeDirection;
  amountInRaw: bigint;
  localPools?: LocalCurveApyPoolBundle;
  directQuote?: DirectQuoteProvider;
  rpcClient?: RpcClient;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<DirectQuoteResult> {
  if (params.localPools) {
    const local = quoteLocalApyPath({
      marketKey: params.marketKey,
      direction: params.direction,
      amountInRaw: params.amountInRaw,
      pools: params.localPools,
    });
    if (!local.ok || local.expectedOutRaw <= 0n || !local.subpath) {
      throw new Error(local.reason ?? '本地 0ms StableSwap-NG 数学报价失败');
    }
    return {
      expectedOutRaw: local.expectedOutRaw,
      directSubpath: local.subpath,
    };
  }
  if (params.directQuote) {
    return params.directQuote(params.direction, params.amountInRaw, params.signal);
  }
  if (params.rpcClient) {
    if (params.signal.aborted) throw new Error('链上 Curve 报价已取消');
    return estimateDirectViaRpc(params.rpcClient, params.direction, params.amountInRaw, params.timeoutMs, params.marketKey);
  }
  throw new Error('缺少 localPools、directQuote 或 rpcClient，无法计算零 API 路由报价');
}

/**
 * 主网 Curve Router NG v1.1（0x16C6521Dff6baB339122a0FE25a9116693265353）零 API 本地报价与 calldata 构造器：
 * 传入 localPools 时 0ms 纯 BigInt 零网络调用即可生成可执行 calldata，彻底消除聚合器 API 宕机/限流导致的平仓瘫痪（P1-11 + S2）。
 */
export async function quoteCurveRouterNgRoute(params: {
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  vaultAddress: string;
  maxSlippageBps: number;
  localPools?: LocalCurveApyPoolBundle;
  directQuote?: DirectQuoteProvider;
  rpcClient?: RpcClient;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  loanTokenPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!isAddress(params.vaultAddress)) throw new TypeError('vaultAddress 格式无效');
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const quote = await resolveOnchainOrLocalCurveQuote({
      marketKey,
      direction: params.direction,
      amountInRaw: params.amountInRaw,
      localPools: params.localPools,
      directQuote: params.directQuote,
      rpcClient: params.rpcClient,
      timeoutMs,
      signal,
    });
    if (quote.expectedOutRaw <= 0n) throw new Error('Curve Router NG 报价产出为零');
    const minOutRaw = computeMinOut(quote.expectedOutRaw, params.maxSlippageBps);
    const built = buildCurveRouterNgRouteData({
      marketKey,
      direction: params.direction,
      subpath: quote.directSubpath,
      amountInRaw: params.amountInRaw,
      minOutRaw,
      vaultAddress: lower(params.vaultAddress),
    });
    const estimatedGas = quote.estimatedGas ?? built.estimatedGas;
    const effGasPrice = resolveEffectiveGasPriceWei(params);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      quote.expectedOutRaw,
      estimatedGas,
      effGasPrice,
      params.ethPriceUsd,
      params.apyPriceUsd,
      marketKey,
      params.loanTokenPriceUsd,
    );

    return {
      routerMode: 'curve_ng',
      routerAddress: CURVE_ROUTER_NG_ROUTER,
      executable: true,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw: quote.expectedOutRaw,
      minOutRaw,
      netOutRaw,
      estimatedGas,
      routerData: built.routerData,
      directSubpath: quote.directSubpath,
      routeSummary: built.routeSummary,
      latencyMs: Math.max(0, now() - startedAt),
      error: null,
    };
  } catch (error) {
    return failedCandidate('curve_ng', CURVE_ROUTER_NG_ROUTER, params.amountInRaw, Math.max(0, now() - startedAt), error);
  }
}

/**
 * 无状态通用 PoolSwapAdapter（链上硬锁输出与找零 100% 归 msg.sender）零 API 本地报价与 calldata 构造器（S2 + v2 对齐）。
 */
export async function quotePoolSwapAdapterRoute(params: {
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  adapterAddress: string;
  maxSlippageBps: number;
  localPools?: LocalCurveApyPoolBundle;
  directQuote?: DirectQuoteProvider;
  rpcClient?: RpcClient;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  loanTokenPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const cleanAdapter = isAddress(params.adapterAddress) ? lower(params.adapterAddress) : null;
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!cleanAdapter || /^0x0{40}$/.test(cleanAdapter)) throw new TypeError('adapterAddress 格式无效');
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const quote = await resolveOnchainOrLocalCurveQuote({
      marketKey,
      direction: params.direction,
      amountInRaw: params.amountInRaw,
      localPools: params.localPools,
      directQuote: params.directQuote,
      rpcClient: params.rpcClient,
      timeoutMs,
      signal,
    });
    if (quote.expectedOutRaw <= 0n) throw new Error('PoolSwapAdapter 报价产出为零');
    const minOutRaw = computeMinOut(quote.expectedOutRaw, params.maxSlippageBps);
    const built = buildPoolSwapAdapterRouteData({
      marketKey,
      direction: params.direction,
      subpath: quote.directSubpath,
      amountInRaw: params.amountInRaw,
      minOutRaw,
    });
    const estimatedGas = quote.estimatedGas ?? built.estimatedGas;
    const effGasPrice = resolveEffectiveGasPriceWei(params);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      quote.expectedOutRaw,
      estimatedGas,
      effGasPrice,
      params.ethPriceUsd,
      params.apyPriceUsd,
      marketKey,
      params.loanTokenPriceUsd,
    );

    return {
      routerMode: 'adapter',
      routerAddress: cleanAdapter,
      executable: true,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw: quote.expectedOutRaw,
      minOutRaw,
      netOutRaw,
      estimatedGas,
      routerData: built.routerData,
      directSubpath: quote.directSubpath,
      routeSummary: built.routeSummary,
      latencyMs: Math.max(0, now() - startedAt),
      error: null,
    };
  } catch (error) {
    return failedCandidate('adapter', cleanAdapter, params.amountInRaw, Math.max(0, now() - startedAt), error);
  }
}

// ============================================================================
// 2. ParaSwap V6.2 & Pendle Router V4 外部聚合器报价
// ============================================================================

/**
 * ParaSwap V6.2（Velora）报价与交易 calldata 构造：
 * 1) GET /prices?...&version=6.2
 * 2) POST /transactions/1?ignoreChecks=true&ignoreGasEstimate=true
 * 严格核验 tx.to === PARASWAP_V62_ROUTER、tx.value === '0'、有效 hex calldata 与 spender 一致性。
 */
export async function quoteParaswapV62Route(params: {
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  vaultAddress: string;
  operatorAddress: string;
  maxSlippageBps: number;
  fetchImpl?: FetchImpl;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  loanTokenPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const fetchImpl: FetchImpl = createKeepAliveFetch(params.fetchImpl);
  const baseUrl = (params.baseUrl ?? PARASWAP_API_BASE).replace(/\/+$/, '');
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!isAddress(params.vaultAddress) || !isAddress(params.operatorAddress)) {
      throw new TypeError('vaultAddress 或 operatorAddress 格式无效');
    }
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const { tokenIn, tokenOut, decimalsIn, decimalsOut } = tokensForDirection(params.direction, marketKey);

    const query = new URLSearchParams({
      srcToken: tokenIn,
      destToken: tokenOut,
      amount: params.amountInRaw.toString(),
      srcDecimals: String(decimalsIn),
      destDecimals: String(decimalsOut),
      side: 'SELL',
      network: '1',
      version: '6.2',
    });

    const priceRes = await fetchImpl(`${baseUrl}/prices?${query.toString()}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal,
      redirect: 'error',
    });
    if (!priceRes.ok) {
      const detail = await readRouterErrorDetail(priceRes, signal);
      throw new Error(`ParaSwap /prices 返回 HTTP ${priceRes.status}${detail}`);
    }
    const priceBody = await readJsonResponse(priceRes, { maxBytes: MAX_ROUTER_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    const priceRoute = priceBody?.priceRoute;
    if (!priceRoute || typeof priceRoute !== 'object' || Array.isArray(priceRoute)) {
      throw new Error('ParaSwap /prices 缺少有效 priceRoute');
    }
    const pr = priceRoute as Record<string, unknown>;
    const expectedOutRaw = parsePositiveBigInt(pr.destAmount);
    if (!expectedOutRaw) throw new Error('ParaSwap destAmount 无效');

    if (typeof pr.contractAddress !== 'string' || lower(pr.contractAddress) !== PARASWAP_V62_ROUTER) {
      throw new Error('ParaSwap priceRoute.contractAddress 缺失或不在 Augustus V6.2 白名单');
    }
    if (typeof pr.tokenTransferProxy === 'string' && lower(pr.tokenTransferProxy) !== PARASWAP_V62_ROUTER) {
      throw new Error('ParaSwap tokenTransferProxy 与 V6.2 路由器不一致');
    }

    const txRes = await fetchImpl(`${baseUrl}/transactions/1?ignoreChecks=true&ignoreGasEstimate=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        srcToken: tokenIn,
        destToken: tokenOut,
        srcAmount: params.amountInRaw.toString(),
        srcDecimals: decimalsIn,
        destDecimals: decimalsOut,
        priceRoute: pr,
        userAddress: lower(params.vaultAddress),
        txOrigin: lower(params.operatorAddress),
        receiver: lower(params.vaultAddress),
        slippage: params.maxSlippageBps,
      }),
      signal,
      redirect: 'error',
    });
    if (!txRes.ok) {
      const detail = await readRouterErrorDetail(txRes, signal);
      throw new Error(`ParaSwap /transactions/1 返回 HTTP ${txRes.status}${detail}`);
    }
    const txBody = await readJsonResponse(txRes, { maxBytes: MAX_ROUTER_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    if (typeof txBody?.to !== 'string' || lower(txBody.to) !== PARASWAP_V62_ROUTER) {
      throw new Error('ParaSwap 返回的 tx.to 非 Augustus V6.2 白名单合约');
    }
    if (!isZeroTxValue(txBody.value, false)) {
      throw new Error('ParaSwap 返回了非零 tx.value，已拒绝');
    }
    if (!validCalldata(txBody.data)) {
      throw new Error('ParaSwap 返回了无效 tx.data');
    }

    const estimatedGas = parsePositiveBigInt(pr.gasCost) ?? parsePositiveBigInt(txBody.gas) ?? DEFAULT_PARASWAP_GAS_ESTIMATE;
    const minOutRaw = computeMinOut(expectedOutRaw, params.maxSlippageBps);
    const effGasPrice = resolveEffectiveGasPriceWei(params);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      expectedOutRaw,
      estimatedGas,
      effGasPrice,
      params.ethPriceUsd,
      params.apyPriceUsd,
      marketKey,
      params.loanTokenPriceUsd,
    );

    return {
      routerMode: 'paraswap',
      routerAddress: PARASWAP_V62_ROUTER,
      executable: true,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw,
      minOutRaw,
      netOutRaw,
      estimatedGas,
      routerData: txBody.data.toLowerCase(),
      directSubpath: null,
      routeSummary: summarizeParaswapRoute(pr),
      latencyMs: Math.max(0, now() - startedAt),
      error: null,
    };
  } catch (error) {
    return failedCandidate('paraswap', PARASWAP_V62_ROUTER, params.amountInRaw, Math.max(0, now() - startedAt), error);
  }
}

interface ParsedPendleRoute {
  txTo: string;
  txData: Hex;
  expectedOutRaw: bigint;
  netOutRaw: bigint;
  estimatedGas: bigint;
  routeSummary: string | null;
}

function extractPendleOutputAmount(entry: Record<string, unknown>, tokenOutLower: string): bigint | null {
  const outputs = entry.outputs;
  if (Array.isArray(outputs) && outputs.length > 0) {
    for (const item of outputs) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.token === 'string' && lower(rec.token) === tokenOutLower) {
        const amt = parsePositiveBigInt(rec.amount);
        if (amt) return amt;
      }
    }
    if (outputs.length === 1 && outputs[0] && typeof outputs[0] === 'object') {
      const rec = outputs[0] as Record<string, unknown>;
      if (rec.token === undefined) {
        const amt = parsePositiveBigInt(rec.amount);
        if (amt) return amt;
      }
    }
  }
  const data = entry.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const amt = parsePositiveBigInt((data as Record<string, unknown>).amountOut);
    if (amt) return amt;
  }
  return null;
}

function parsePendleSingleRoute(
  entry: unknown,
  tokenOutLower: string,
  actionLabel: string | null,
  gasContext: {
    direction: FlashLoopTradeDirection;
    marketKey: FlashLoopMarketKey;
    effGasPrice?: bigint;
    ethPriceUsd?: number;
    apyPriceUsd?: number;
    loanTokenPriceUsd?: number;
  },
): ParsedPendleRoute {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Pendle 路由条目无效');
  }
  const rec = entry as Record<string, unknown>;
  const tx = rec.tx;
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
    throw new Error('Pendle 响应缺少 tx 对象');
  }
  const txObj = tx as Record<string, unknown>;
  if (typeof txObj.to !== 'string' || lower(txObj.to) !== PENDLE_V4_ROUTER) {
    throw new Error('Pendle 返回的 tx.to 非 Router V4 白名单合约');
  }
  if (!isZeroTxValue(txObj.value, true)) {
    throw new Error('Pendle 返回了非零 tx.value，已拒绝');
  }
  if (!validCalldata(txObj.data)) {
    throw new Error('Pendle 返回了无效 tx.data');
  }

  if (Array.isArray(rec.requiredApprovals)) {
    for (const app of rec.requiredApprovals) {
      if (app && typeof app === 'object' && typeof (app as { spender?: unknown }).spender === 'string') {
        if (lower((app as { spender: string }).spender) !== PENDLE_V4_ROUTER) {
          throw new Error('Pendle requiredApprovals.spender 不在白名单');
        }
      }
    }
  }

  const expectedOutRaw = extractPendleOutputAmount(rec, tokenOutLower);
  if (!expectedOutRaw) {
    throw new Error('Pendle 响应缺少有效的目标代币产出数量');
  }
  const estimatedGas = parsePositiveBigInt(txObj.gas) ?? parsePositiveBigInt(rec.gas) ?? DEFAULT_PENDLE_GAS_ESTIMATE;
  const netOutRaw = computeNetOutRaw(
    gasContext.direction,
    expectedOutRaw,
    estimatedGas,
    gasContext.effGasPrice,
    gasContext.ethPriceUsd,
    gasContext.apyPriceUsd,
    gasContext.marketKey,
    gasContext.loanTokenPriceUsd,
  );
  const contractParamInfo = rec.contractParamInfo as Record<string, unknown> | undefined;
  const method = typeof contractParamInfo?.method === 'string' ? contractParamInfo.method : null;
  const summaryParts = [actionLabel, method].filter((x): x is string => Boolean(x));

  return {
    txTo: lower(txObj.to),
    txData: txObj.data.toLowerCase(),
    expectedOutRaw,
    netOutRaw,
    estimatedGas,
    routeSummary: summaryParts.length > 0 ? summaryParts.join(':') : 'pendle-v4',
  };
}

/**
 * Pendle Router V4 报价与交易 calldata 构造：
 * POST https://api-v2.pendle.finance/core/v3/sdk/1/convert
 * S4 修复：多路线择优严格按扣 (baseFee + priorityFee) * gas 后的 netOutRaw 排序！
 */
export async function quotePendleV4Route(params: {
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  vaultAddress: string;
  maxSlippageBps: number;
  fetchImpl?: FetchImpl;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  loanTokenPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const fetchImpl: FetchImpl = createKeepAliveFetch(params.fetchImpl);
  const baseUrl = (params.baseUrl ?? PENDLE_API_BASE).replace(/\/+$/, '');
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!isAddress(params.vaultAddress)) throw new TypeError('vaultAddress 格式无效');
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const { tokenIn, tokenOut } = tokensForDirection(params.direction, marketKey);
    const tokenOutLower = lower(tokenOut);

    const res = await fetchImpl(`${baseUrl}/core/v3/sdk/1/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        receiver: lower(params.vaultAddress),
        slippage: params.maxSlippageBps / 10_000,
        enableAggregator: true,
        inputs: [{ token: tokenIn, amount: params.amountInRaw.toString() }],
        outputs: [tokenOut],
      }),
      signal,
      redirect: 'error',
    });
    if (!res.ok) {
      const detail = await readRouterErrorDetail(res, signal);
      throw new Error(`Pendle /convert 返回 HTTP ${res.status}${detail}`);
    }
    const body = await readJsonResponse(res, { maxBytes: MAX_ROUTER_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    const actionLabel = typeof body?.action === 'string' ? body.action : null;
    const gasContext = {
      direction: params.direction,
      marketKey,
      effGasPrice: resolveEffectiveGasPriceWei(params),
      ethPriceUsd: params.ethPriceUsd,
      apyPriceUsd: params.apyPriceUsd,
      loanTokenPriceUsd: params.loanTokenPriceUsd,
    };

    let bestParsed: ParsedPendleRoute | null = null;
    if (Array.isArray(body?.routes) && body.routes.length > 0) {
      let lastErr: unknown = null;
      for (const routeEntry of body.routes) {
        try {
          const merged = routeEntry && typeof routeEntry === 'object' && !Array.isArray(routeEntry)
            ? { requiredApprovals: body.requiredApprovals, ...(routeEntry as Record<string, unknown>) }
            : routeEntry;
          const parsed = parsePendleSingleRoute(merged, tokenOutLower, actionLabel, gasContext);
          if (
            !bestParsed
            || parsed.netOutRaw > bestParsed.netOutRaw
            || (parsed.netOutRaw === bestParsed.netOutRaw && parsed.expectedOutRaw > bestParsed.expectedOutRaw)
          ) {
            bestParsed = parsed;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (!bestParsed) throw lastErr ?? new Error('Pendle routes 全部校验失败');
    } else {
      bestParsed = parsePendleSingleRoute(body, tokenOutLower, actionLabel, gasContext);
    }

    const minOutRaw = computeMinOut(bestParsed.expectedOutRaw, params.maxSlippageBps);

    return {
      routerMode: 'pendle',
      routerAddress: PENDLE_V4_ROUTER,
      executable: true,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw: bestParsed.expectedOutRaw,
      minOutRaw,
      netOutRaw: bestParsed.netOutRaw,
      estimatedGas: bestParsed.estimatedGas,
      routerData: bestParsed.txData,
      directSubpath: null,
      routeSummary: bestParsed.routeSummary,
      latencyMs: Math.max(0, now() - startedAt),
      error: null,
    };
  } catch (error) {
    return failedCandidate('pendle', PENDLE_V4_ROUTER, params.amountInRaw, Math.max(0, now() - startedAt), error);
  }
}

// ============================================================================
// 3. Direct 链上只读参考基准（仅 UI 预览显式请求时执行，绝不阻塞实盘 Promise.all）
// ============================================================================

async function ethCallHex(rpc: RpcClient, to: string, data: string, timeoutMs: number): Promise<string> {
  const result = await rpc.request('eth_call', [{ to, data }, 'latest'], timeoutMs);
  if (typeof result !== 'string' || !isHex(result) || result.length < 66) {
    throw new Error('链上 eth_call 返回无效十六进制数据');
  }
  return result;
}

async function estimateDirectViaRpc(
  rpc: RpcClient,
  direction: FlashLoopTradeDirection,
  amountInRaw: bigint,
  timeoutMs: number,
  marketKey: FlashLoopMarketKey = 'apyusd-usdc',
): Promise<DirectQuoteResult> {
  if (marketKey === 'apyusd-apxusd') {
    if (direction === 'open') {
      const aggCall = encodeAggregate3([
        {
          target: APYX_CONTRACTS.apyUsd,
          allowFailure: true,
          callData: encodeCall(PREVIEW_DEPOSIT_SELECTOR, [encodeUint256(amountInRaw)]),
        },
        {
          target: APYX_CONTRACTS.curveApyApx,
          allowFailure: true,
          callData: encodeCall(ABI_SELECTORS.getDyInt128, [
            encodeInt128(1),
            encodeInt128(0),
            encodeUint256(amountInRaw),
          ]),
        },
      ]);
      const aggHex = await ethCallHex(rpc, APYX_CONTRACTS.multicall3, aggCall, timeoutMs);
      const decoded = decodeAggregate3(aggHex);
      if (decoded.length !== 2) throw new Error('Multicall3 Direct 报价返回项数异常');
      const depositOut = decoded[0]!.success && decoded[0]!.returnData.length >= 66
        ? decodeUint256(decoded[0]!.returnData, 0)
        : 0n;
      const curveOut = decoded[1]!.success && decoded[1]!.returnData.length >= 66
        ? decodeUint256(decoded[1]!.returnData, 0)
        : 0n;
      if (depositOut <= 0n && curveOut <= 0n) throw new Error('apyUSD/apxUSD 链上 Direct 报价为零');
      return curveOut >= depositOut
        ? { expectedOutRaw: curveOut, directSubpath: 'curve_1hop', estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE, routeSummary: 'direct:curve-1hop' }
        : { expectedOutRaw: depositOut, directSubpath: 'erc4626_deposit', estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE, routeSummary: 'direct:erc4626-deposit' };
    }
    const closeCall = encodeCall(ABI_SELECTORS.getDyInt128, [
      encodeInt128(0),
      encodeInt128(1),
      encodeUint256(amountInRaw),
    ]);
    const closeHex = await ethCallHex(rpc, APYX_CONTRACTS.curveApyApx, closeCall, timeoutMs);
    const apxOut = decodeUint256(closeHex, 0);
    if (apxOut <= 0n) throw new Error('Curve apyUSD/apxUSD 平仓报价为零');
    return { expectedOutRaw: apxOut, directSubpath: 'curve_1hop', estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE, routeSummary: 'direct:curve-1hop' };
  }

  if (direction === 'open') {
    const hop1Call = encodeCall(ABI_SELECTORS.getDyInt128, [
      encodeInt128(1),
      encodeInt128(0),
      encodeUint256(amountInRaw),
    ]);
    const hop1Hex = await ethCallHex(rpc, APYX_CONTRACTS.curveApxUsdc, hop1Call, timeoutMs);
    const apxOutRaw = decodeUint256(hop1Hex, 0);
    if (apxOutRaw <= 0n) throw new Error('Curve apxUSD/USDC 开仓报价为零');

    const aggCall = encodeAggregate3([
      {
        target: APYX_CONTRACTS.apyUsd,
        allowFailure: true,
        callData: encodeCall(PREVIEW_DEPOSIT_SELECTOR, [encodeUint256(apxOutRaw)]),
      },
      {
        target: APYX_CONTRACTS.curveApyApx,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.getDyInt128, [
          encodeInt128(1),
          encodeInt128(0),
          encodeUint256(apxOutRaw),
        ]),
      },
    ]);
    const aggHex = await ethCallHex(rpc, APYX_CONTRACTS.multicall3, aggCall, timeoutMs);
    const decoded = decodeAggregate3(aggHex);
    if (decoded.length !== 2) throw new Error('Multicall3 Direct 报价返回项数异常');

    const depositOut = decoded[0]!.success && decoded[0]!.returnData.length >= 66
      ? decodeUint256(decoded[0]!.returnData, 0)
      : 0n;
    const curveOut = decoded[1]!.success && decoded[1]!.returnData.length >= 66
      ? decodeUint256(decoded[1]!.returnData, 0)
      : 0n;

    if (depositOut <= 0n && curveOut <= 0n) {
      throw new Error('apyUSD.previewDeposit 与 Curve apyUSD/apxUSD 均无有效报价');
    }
    if (curveOut >= depositOut) {
      return {
        expectedOutRaw: curveOut,
        directSubpath: 'curve_2hop',
        estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE,
        routeSummary: 'direct:curve-2hop',
      };
    }
    return {
      expectedOutRaw: depositOut,
      directSubpath: 'curve_plus_deposit',
      estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE,
      routeSummary: 'direct:curve+erc4626-deposit',
    };
  }

  const hop1Call = encodeCall(ABI_SELECTORS.getDyInt128, [
    encodeInt128(0),
    encodeInt128(1),
    encodeUint256(amountInRaw),
  ]);
  const hop1Hex = await ethCallHex(rpc, APYX_CONTRACTS.curveApyApx, hop1Call, timeoutMs);
  const apxOutRaw = decodeUint256(hop1Hex, 0);
  if (apxOutRaw <= 0n) throw new Error('Curve apyUSD/apxUSD 平仓报价为零');

  const hop2Call = encodeCall(ABI_SELECTORS.getDyInt128, [
    encodeInt128(0),
    encodeInt128(1),
    encodeUint256(apxOutRaw),
  ]);
  const hop2Hex = await ethCallHex(rpc, APYX_CONTRACTS.curveApxUsdc, hop2Call, timeoutMs);
  const usdcOutRaw = decodeUint256(hop2Hex, 0);
  if (usdcOutRaw <= 0n) throw new Error('Curve apxUSD/USDC 平仓报价为零');

  return {
    expectedOutRaw: usdcOutRaw,
    directSubpath: 'curve_2hop',
    estimatedGas: DEFAULT_DIRECT_GAS_ESTIMATE,
    routeSummary: 'direct:curve-2hop',
  };
}

/** Direct（Curve / ERC-4626 Vault）链上只读参考基准报价（executable=false，绝不作为链上执行路由选中）。 */
export async function quoteDirectCurveVaultRoute(params: {
  direction: FlashLoopTradeDirection;
  marketKey?: FlashLoopMarketKey;
  amountInRaw: bigint;
  maxSlippageBps: number;
  localPools?: LocalCurveApyPoolBundle;
  directQuote?: DirectQuoteProvider;
  rpcClient?: RpcClient;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  baseFeePerGasWei?: bigint;
  priorityFeeWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
  loanTokenPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const quote = await resolveOnchainOrLocalCurveQuote({
      marketKey,
      direction: params.direction,
      amountInRaw: params.amountInRaw,
      localPools: params.localPools,
      directQuote: params.directQuote,
      rpcClient: params.rpcClient,
      timeoutMs,
      signal,
    });
    if (quote.expectedOutRaw <= 0n) throw new Error('Direct 链上估算产出为零');
    const estimatedGas = quote.estimatedGas ?? DEFAULT_DIRECT_GAS_ESTIMATE;
    const minOutRaw = computeMinOut(quote.expectedOutRaw, params.maxSlippageBps);
    const effGasPrice = resolveEffectiveGasPriceWei(params);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      quote.expectedOutRaw,
      estimatedGas,
      effGasPrice,
      params.ethPriceUsd,
      params.apyPriceUsd,
      marketKey,
      params.loanTokenPriceUsd,
    );

    return {
      routerMode: 'direct',
      routerAddress: null,
      executable: false,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw: quote.expectedOutRaw,
      minOutRaw,
      netOutRaw,
      estimatedGas,
      routerData: '0x',
      directSubpath: quote.directSubpath,
      routeSummary: quote.routeSummary ?? `direct:${quote.directSubpath}`,
      latencyMs: Math.max(0, now() - startedAt),
      error: null,
    };
  } catch (error) {
    return failedCandidate('direct', null, params.amountInRaw, Math.max(0, now() - startedAt), error);
  }
}

const MODE_TIE_PRIORITY: Record<FlashLoopRouterMode, number> = {
  adapter: 4,
  curve_ng: 3,
  paraswap: 2,
  pendle: 1,
  direct: 0,
};

function isBetterCandidate(a: FlashLoopRouteCandidate, b: FlashLoopRouteCandidate): boolean {
  if (a.netOutRaw !== b.netOutRaw) return a.netOutRaw > b.netOutRaw;
  if (a.expectedOutRaw !== b.expectedOutRaw) return a.expectedOutRaw > b.expectedOutRaw;
  return MODE_TIE_PRIORITY[a.routerMode] > MODE_TIE_PRIORITY[b.routerMode];
}

/**
 * 并行向启用的白名单可执行路由器发起竞速询价（支持 0ms 本地数学预筛、250–350ms Soft-Deadline 收口、零 API Curve NG / PoolSwapAdapter 兜底与完整 Gas 扣费排序）：
 * - Direct 只读基准默认移出实盘 Promise.all（includeDirectBenchmark 默认 false），绝不拖慢热路径；
 * - 任一可执行路由成功后启动 softDeadlineMs 计时器，到期立即中止慢路并收口返回当前最优可执行候选。
 */
export async function quoteBestFlashLoopRoute(request: RouteQuoteRequest): Promise<SelectedFlashLoopRoute> {
  const marketKey = request.marketKey ?? 'apyusd-usdc';
  const allowParaswap = request.allowParaswap !== false;
  const allowPendle = request.allowPendle !== false;
  const allowCurveNg = request.allowCurveNg === true;
  const allowAdapter = request.allowAdapter === true && Boolean(request.adapterAddress && isAddress(request.adapterAddress));
  const timeoutMs = request.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const softDeadlineMs = request.softDeadlineMs !== undefined
    ? Math.max(0, Math.floor(request.softDeadlineMs))
    : DEFAULT_ROUTER_SOFT_DEADLINE_MS;

  if (request.amountInRaw <= 0n) {
    return {
      ok: false,
      direction: request.direction,
      marketKey,
      amountInRaw: request.amountInRaw,
      selected: null,
      candidates: [],
      reason: '兑换输入数量须大于零',
    };
  }

  // S2：0ms 本地数学预筛（当调用方提供 localPools 且显式开启 skipExternalOnLocalPreScreenFail 时，未过门槛直接零外网请求返回）
  if (request.localPools && request.skipExternalOnLocalPreScreenFail && request.preScreenMinOutRaw !== undefined) {
    const pre = quoteLocalApyPath({
      marketKey,
      direction: request.direction,
      amountInRaw: request.amountInRaw,
      pools: request.localPools,
    });
    if (!pre.ok || pre.expectedOutRaw < request.preScreenMinOutRaw) {
      return {
        ok: false,
        direction: request.direction,
        marketKey,
        amountInRaw: request.amountInRaw,
        selected: null,
        candidates: [],
        preScreenedOut: true,
        reason: pre.ok
          ? `0ms 本地数学预筛产出 ${pre.expectedOutRaw.toString()} 低于门槛 ${request.preScreenMinOutRaw.toString()}，已跳过外部聚合器调用`
          : (pre.reason ?? '0ms 本地数学预筛失败'),
      };
    }
  }

  const raceController = new AbortController();
  const raceSignal = anySignal([request.signal, raceController.signal], timeoutMs);
  let softTimer: ReturnType<typeof setTimeout> | null = null;

  const armSoftDeadline = (): void => {
    if (softDeadlineMs <= 0 || softTimer !== null || raceController.signal.aborted) return;
    softTimer = setTimeout(() => {
      softTimer = null;
      raceController.abort(new DOMException(`Router soft-deadline ${softDeadlineMs}ms reached`, 'AbortError'));
    }, softDeadlineMs);
    softTimer.unref?.();
  };

  const wantParaswap = request.routerPreference === 'auto' || request.routerPreference === 'paraswap';
  const wantPendle = request.routerPreference === 'auto' || request.routerPreference === 'pendle';
  const wantCurveNg = request.routerPreference === 'curve_ng' || (request.routerPreference === 'auto' && allowCurveNg);
  const wantAdapter = request.routerPreference === 'adapter' || (request.routerPreference === 'auto' && allowAdapter);
  // S2：不可执行 Direct 默认移出实盘 Promise.all，仅在 UI/预览显式传 includeDirectBenchmark=true 时执行
  const wantDirectBenchmark = request.includeDirectBenchmark === true;

  const tasks: Array<Promise<FlashLoopRouteCandidate>> = [];
  const pushTracked = (promise: Promise<FlashLoopRouteCandidate>): void => {
    tasks.push(
      promise.then(cand => {
        if (cand.ok && cand.executable && cand.expectedOutRaw > 0n) {
          armSoftDeadline();
        }
        return cand;
      }),
    );
  };

  if (wantAdapter) {
    if (allowAdapter && request.adapterAddress) {
      pushTracked(quotePoolSwapAdapterRoute({
        direction: request.direction,
        marketKey,
        amountInRaw: request.amountInRaw,
        adapterAddress: request.adapterAddress,
        maxSlippageBps: request.maxSlippageBps,
        localPools: request.localPools,
        directQuote: request.directQuote,
        rpcClient: request.rpcClient,
        timeoutMs,
        signal: raceSignal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        baseFeePerGasWei: request.baseFeePerGasWei,
        priorityFeeWei: request.priorityFeeWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
        loanTokenPriceUsd: request.loanTokenPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('adapter', request.adapterAddress ?? null, request.amountInRaw, 0, '金库链上未启用无状态 PoolSwapAdapter 白名单或缺少地址')));
    }
  }

  if (wantCurveNg) {
    if (allowCurveNg) {
      pushTracked(quoteCurveRouterNgRoute({
        direction: request.direction,
        marketKey,
        amountInRaw: request.amountInRaw,
        vaultAddress: request.vaultAddress,
        maxSlippageBps: request.maxSlippageBps,
        localPools: request.localPools,
        directQuote: request.directQuote,
        rpcClient: request.rpcClient,
        timeoutMs,
        signal: raceSignal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        baseFeePerGasWei: request.baseFeePerGasWei,
        priorityFeeWei: request.priorityFeeWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
        loanTokenPriceUsd: request.loanTokenPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('curve_ng', CURVE_ROUTER_NG_ROUTER, request.amountInRaw, 0, '金库链上未启用 Curve Router NG 白名单')));
    }
  }

  if (wantParaswap) {
    if (allowParaswap) {
      pushTracked(quoteParaswapV62Route({
        direction: request.direction,
        marketKey,
        amountInRaw: request.amountInRaw,
        vaultAddress: request.vaultAddress,
        operatorAddress: request.operatorAddress,
        maxSlippageBps: request.maxSlippageBps,
        fetchImpl: request.fetchImpl,
        baseUrl: request.paraswapBaseUrl,
        timeoutMs,
        signal: raceSignal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        baseFeePerGasWei: request.baseFeePerGasWei,
        priorityFeeWei: request.priorityFeeWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
        loanTokenPriceUsd: request.loanTokenPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('paraswap', PARASWAP_V62_ROUTER, request.amountInRaw, 0, '金库链上未启用 ParaSwap V6.2 白名单')));
    }
  }

  if (wantPendle) {
    if (allowPendle) {
      pushTracked(quotePendleV4Route({
        direction: request.direction,
        marketKey,
        amountInRaw: request.amountInRaw,
        vaultAddress: request.vaultAddress,
        maxSlippageBps: request.maxSlippageBps,
        fetchImpl: request.fetchImpl,
        baseUrl: request.pendleBaseUrl,
        timeoutMs,
        signal: raceSignal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        baseFeePerGasWei: request.baseFeePerGasWei,
        priorityFeeWei: request.priorityFeeWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
        loanTokenPriceUsd: request.loanTokenPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('pendle', PENDLE_V4_ROUTER, request.amountInRaw, 0, '金库链上未启用 Pendle V4 白名单')));
    }
  }

  if (wantDirectBenchmark) {
    tasks.push(quoteDirectCurveVaultRoute({
      direction: request.direction,
      marketKey,
      amountInRaw: request.amountInRaw,
      maxSlippageBps: request.maxSlippageBps,
      localPools: request.localPools,
      directQuote: request.directQuote,
      rpcClient: request.rpcClient,
      timeoutMs,
      signal: raceSignal,
      now: request.now,
      gasPriceWei: request.gasPriceWei,
      baseFeePerGasWei: request.baseFeePerGasWei,
      priorityFeeWei: request.priorityFeeWei,
      ethPriceUsd: request.ethPriceUsd,
      apyPriceUsd: request.apyPriceUsd,
      loanTokenPriceUsd: request.loanTokenPriceUsd,
    }));
  }

  let candidates: FlashLoopRouteCandidate[];
  try {
    candidates = await Promise.all(tasks);
  } finally {
    if (softTimer !== null) {
      clearTimeout(softTimer);
      softTimer = null;
    }
  }

  let selected: FlashLoopRouteCandidate | null = null;
  for (const cand of candidates) {
    if (!cand.ok || !cand.executable || !isAddress(cand.routerAddress ?? '') || cand.expectedOutRaw <= 0n) continue;
    if (!selected || isBetterCandidate(cand, selected)) {
      selected = cand;
    }
  }

  if (!selected) {
    const errors = candidates
      .filter(c => c.executable && c.error)
      .map(c => `${c.routerMode}:${c.error}`)
      .join('; ');
    return {
      ok: false,
      direction: request.direction,
      marketKey,
      amountInRaw: request.amountInRaw,
      selected: null,
      candidates,
      reason: errors || '所有白名单可执行路由器均未返回有效报价',
    };
  }

  return {
    ok: true,
    direction: request.direction,
    marketKey,
    amountInRaw: request.amountInRaw,
    selected,
    candidates,
    reason: null,
  };
}
