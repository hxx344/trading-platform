// Apyx apyUSD 单块原子循环贷白名单路由器并行竞速与零 API 本地 calldata 构造器（ParaSwap V6.2 + Pendle V4 + Curve Router NG + 无状态 PoolSwapAdapter）。
// 关键保障：
// 1) 零 API 兜底路由：内置 Curve Router NG v1.1 与无状态通用 PoolSwapAdapter 纯本地 calldata 编码，ParaSwap+Pendle 双挂时仍可 0ms 构造开/平仓交易（P1-11 + S2）；
// 2) 将不可执行 Direct 基准移出实盘 Promise.all（仅在显式 includeDirectBenchmark=true 时运行），彻底消除 4s 尾部拖慢；
// 3) 250–350ms Soft-Deadline 竞速 + 本地 0ms StableSwap-NG 数学预筛 + 全路由（含 Pendle 多路线）严格扣除 (baseFee + priorityFee) * gasLimit 净产出比价（S2 + S4）；
// 4) 全链路严守 L206（使用 anySignal，严禁 AbortSignal.any）与 L208（产出与滑点纯 BigInt 比较），支持 apyusd-usdc 与 apyusd-apxusd 双市场。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { AbiReader, bytesOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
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
  CURVE_ROUTER_NG_EXCHANGE_SELECTOR,
  POOL_SWAP_ADAPTER_SPLIT_SELECTOR,
  POOL_SWAP_ADAPTER_SWAP_SELECTOR,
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
export const PENDLE_OFFICIAL_SWAP_ADDRESSES: ReadonlySet<string> = new Set([
  '0x633120f8a18e074b66280e92373e8c6b03953e06', // PendleSwap V3/V4 (Ethereum Mainnet)
  '0xd1101d3b549a0c8922c62939c722457054a97d72', // PendleSwap V2 (Ethereum Mainnet)
]);
export const PENDLE_ALLOWED_SY_ADDRESSES: ReadonlySet<string> = new Set([
  lower(APYX_CONTRACTS.apyUsd),
]);
const PENDLE_ALLOWED_TOKENS: ReadonlySet<string> = new Set([
  lower(APYX_CONTRACTS.usdc),
  lower(APYX_CONTRACTS.apxUsd),
  lower(APYX_CONTRACTS.apyUsd),
]);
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

export interface VerifiedRouterCalldata {
  routerMode: Exclude<FlashLoopRouterMode, 'direct'>;
  selector: Hex;
  method: string;
  tokenIn: string;
  tokenOut: string;
  amountInRaw: bigint;
  routerMinOutRaw: bigint;
  beneficiary: string;
  partnerFeeZero: boolean;
  /** 是否已完成逐跳池地址、币种与方向参数核验（Curve Router NG / PoolSwapAdapter 为 true；ParaSwap generic / Pendle 外部聚合器嵌套为 false）。 */
  hopVerified: boolean;
  /** 是否包含未逐跳解码的不透明外部聚合器载荷（如 ParaSwap executorData 或 Pendle swapType > 0 的 extCalldata）。 */
  hasOpaqueAggregatorPayload: boolean;
  verifiedPools: string[];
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
  /** 路由 calldata 解码与白名单不变量核验结果（仅 ok && executable 候选具备）。 */
  calldataVerified?: VerifiedRouterCalldata;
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

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const PARASWAP_SEL_SWAP_EXACT_IN = selector(
  'swapExactAmountIn(address,(address,address,uint256,uint256,uint256,bytes32,address),uint256,bytes,bytes)',
).toLowerCase(); // 0xe3ead59e
const PARASWAP_SEL_CURVE_V1 = selector(
  'swapExactAmountInOnCurveV1((uint256,uint256,address,address,uint256,uint256,uint256,bytes32,address),uint256,bytes)',
).toLowerCase(); // 0x1a01c532
const PARASWAP_SEL_CURVE_V2 = selector(
  'swapExactAmountInOnCurveV2((uint256,uint256,uint256,address,address,address,uint256,uint256,uint256,bytes32,address),uint256,bytes)',
).toLowerCase(); // 0xe37ed256
const PARASWAP_SEL_UNI_V3 = selector(
  'swapExactAmountInOnUniswapV3((address,address,uint256,uint256,uint256,bytes32,address,bytes),uint256,bytes)',
).toLowerCase(); // 0x876a02f6

// Pendle V4 自动执行白名单仅保留严格暴露并核验 tokenIn 与 amountIn 的 3 个选择器
// （自动路径仅兑换 USDC / apxUSD / apyUSD，从不赎回 Pendle SY，明确排除 redeemSyToToken 0x339a5572 防任意 SY 报价劫持 DoS）。
const PENDLE_SEL_SWAP_TOKEN = selector(
  'swapTokenToToken(address,uint256,(address,uint256,address,address,(uint8,address,bytes,bool)),(address,uint256,address,address,(uint8,address,bytes,bool)))',
).toLowerCase(); // 0xafb99d95
const PENDLE_SEL_SWAP_TOKEN_SY = selector(
  'swapTokenToTokenViaSy(address,address,(address,uint256,address,address,(uint8,address,bytes,bool)),(address,uint256,address,address,(uint8,address,bytes,bool)))',
).toLowerCase(); // 0xcc0355d2
const PENDLE_SEL_SWAP_TOKENS = selector(
  'swapTokensToTokens(address,(address,address,uint256,(uint8,address,bytes,bool))[],uint256[])',
).toLowerCase(); // 0xa373cf1a

function readCanonicalDynamicBytes(rawBodyBytes: Uint8Array, reader: AbiReader, offset: number): { hex: Hex; end: number } {
  const len = reader.index(offset);
  const padded = Math.ceil(len / 32) * 32;
  const end = offset + 32 + padded;
  if (end > reader.length) throw new Error('ABI bytes 字段越界');
  for (let i = offset + 32 + len; i < end; i++) {
    if (rawBodyBytes[i] !== 0) throw new Error('ABI bytes 尾部填充存在非零脏字节');
  }
  return { hex: reader.bytesAt(offset).toLowerCase(), end };
}

function assertWhitelistedCurveNgHop(
  hopIdx: number,
  pool: string,
  hopIn: string,
  hopOut: string,
  sp: readonly [bigint, bigint, bigint, bigint, bigint],
  basePool: string,
): void {
  const usdc = lower(APYX_CONTRACTS.usdc);
  const apx = lower(APYX_CONTRACTS.apxUsd);
  const apy = lower(APYX_CONTRACTS.apyUsd);
  const poolApxUsdc = lower(APYX_CONTRACTS.curveApxUsdc);
  const poolApyApx = lower(APYX_CONTRACTS.curveApyApx);
  const [i, j, swapType, poolType, nCoins] = sp;
  if (basePool !== ZERO_ADDR) {
    throw new Error(`Curve Router NG 第 ${hopIdx + 1} 跳包含未白名单化的 base pool ${basePool}`);
  }
  if (pool === poolApxUsdc) {
    const validDir = (hopIn === usdc && hopOut === apx && i === 1n && j === 0n)
      || (hopIn === apx && hopOut === usdc && i === 0n && j === 1n);
    if (!validDir || swapType !== 1n || poolType !== 10n || nCoins !== 2n) {
      throw new Error(`Curve Router NG 第 ${hopIdx + 1} 跳 apxUSD/USDC 池方向或 swap_params 无效`);
    }
    return;
  }
  if (pool === poolApyApx) {
    const validDir = (hopIn === apx && hopOut === apy && i === 1n && j === 0n)
      || (hopIn === apy && hopOut === apx && i === 0n && j === 1n);
    if (!validDir || swapType !== 1n || poolType !== 10n || nCoins !== 2n) {
      throw new Error(`Curve Router NG 第 ${hopIdx + 1} 跳 apyUSD/apxUSD 池方向或 swap_params 无效`);
    }
    return;
  }
  if (pool === apy) {
    const validDir = (hopIn === apx && hopOut === apy && i === 0n && j === 0n)
      || (hopIn === apy && hopOut === apx && i === 1n && j === 0n);
    if (!validDir || swapType !== 9n || poolType !== 0n || nCoins !== 0n) {
      throw new Error(`Curve Router NG 第 ${hopIdx + 1} 跳 apyUSD ERC-4626 参数无效`);
    }
    return;
  }
  throw new Error(`Curve Router NG 第 ${hopIdx + 1} 跳池地址 ${pool} 不在 Apyx 白名单内`);
}

function assertWhitelistedAdapterStep(
  stepIdx: number,
  step: { kind: bigint; pool: string; tokenIn: string; tokenOut: string; i: bigint; j: bigint },
): void {
  const usdc = lower(APYX_CONTRACTS.usdc);
  const apx = lower(APYX_CONTRACTS.apxUsd);
  const apy = lower(APYX_CONTRACTS.apyUsd);
  const poolApxUsdc = lower(APYX_CONTRACTS.curveApxUsdc);
  const poolApyApx = lower(APYX_CONTRACTS.curveApyApx);
  if (step.pool === poolApxUsdc) {
    const validDir = (step.tokenIn === usdc && step.tokenOut === apx && step.i === 1n && step.j === 0n)
      || (step.tokenIn === apx && step.tokenOut === usdc && step.i === 0n && step.j === 1n);
    if (!validDir || step.kind !== 1n) {
      throw new Error(`PoolSwapAdapter 第 ${stepIdx + 1} 跳 apxUSD/USDC 池参数无效`);
    }
    return;
  }
  if (step.pool === poolApyApx) {
    const validDir = (step.tokenIn === apx && step.tokenOut === apy && step.i === 1n && step.j === 0n)
      || (step.tokenIn === apy && step.tokenOut === apx && step.i === 0n && step.j === 1n);
    if (!validDir || step.kind !== 1n) {
      throw new Error(`PoolSwapAdapter 第 ${stepIdx + 1} 跳 apyUSD/apxUSD 池参数无效`);
    }
    return;
  }
  if (step.pool === apy) {
    const validDeposit = step.kind === 3n && step.tokenIn === apx && step.tokenOut === apy && step.i === 0n && step.j === 0n;
    const validRedeem = step.kind === 4n && step.tokenIn === apy && step.tokenOut === apx && step.i === 0n && step.j === 0n;
    if (!validDeposit && !validRedeem) {
      throw new Error(`PoolSwapAdapter 第 ${stepIdx + 1} 跳 apyUSD ERC-4626 参数无效`);
    }
    return;
  }
  throw new Error(`PoolSwapAdapter 第 ${stepIdx + 1} 跳池地址 ${step.pool} 不在 Apyx 白名单内`);
}

function decodePendleSwapData(
  rawBodyBytes: Uint8Array,
  reader: AbiReader,
  offset: number,
  label: string,
): { swapType: number; extRouter: string; hasOpaque: boolean; end: number } {
  const swapTypeBig = reader.uint(offset);
  if (swapTypeBig > 5n) throw new Error(`Pendle ${label}.swapData.swapType=${swapTypeBig.toString()} 超出有效范围`);
  const swapType = Number(swapTypeBig);
  const extRouter = reader.address(offset + 32);
  const extCalldataRelOff = reader.index(offset + 64);
  if (extCalldataRelOff !== 128) throw new Error(`Pendle ${label}.swapData extCalldata 偏移非规范`);
  const needScaleRaw = reader.uint(offset + 96);
  if (needScaleRaw !== 0n && needScaleRaw !== 1n) throw new Error(`Pendle ${label}.swapData.needScale 非布尔值`);
  const extCalldata = readCanonicalDynamicBytes(rawBodyBytes, reader, offset + extCalldataRelOff);
  if (swapType === 0) {
    if (extRouter !== ZERO_ADDR || extCalldata.hex !== '0x') {
      throw new Error(`Pendle ${label}.swapData 在 swapType=0 下携带非空 extRouter/extCalldata`);
    }
  } else if (extRouter === ZERO_ADDR || extCalldata.hex === '0x') {
    throw new Error(`Pendle ${label}.swapData 在 swapType=${swapType} 下缺少 extRouter/extCalldata`);
  }
  return { swapType, extRouter, hasOpaque: swapType > 0, end: extCalldata.end };
}

/**
 * 后端自动执行路径路由器 calldata 本地解码与安全不变量核验（P2 #4 / 零外部依赖纯 AbiReader）：
 * - Curve Router NG（0xc872a3c5）与 PoolSwapAdapter（0xca644cbb/0x096deee6）：逐跳核验池白名单、币种连贯、方向索引、ERC-4626 参数、amountIn、minOut 与收款人；
 * - ParaSwap V6.2：仅放行 4 个白名单选择器，强验 srcToken/destToken/fromAmount/toAmount>=minOut/beneficiary===vault/partnerAndFee===0/permit==='0x' 与规范 ABI 结尾；
 * - Pendle V4：仅放行 3 个白名单选择器（swapTokensToTokens 0xa373cf1a / swapTokenToToken 0xafb99d95 / swapTokenToTokenViaSy 0xcc0355d2；明确排除 redeemSyToToken 0x339a5572），全部强验官方 pendleSwap 白名单、receiver===vault、tokenIn/tokenOut/amountIn/minOut>=minOutRaw 与规范 ABI 结尾；
 *   注：ParaSwap generic executorData 与 Pendle swapType>0 嵌套 extCalldata 属不透明外部聚合器载荷（标注 hopVerified=false, hasOpaqueAggregatorPayload=true），中间跳仍由金库链上滑点与静态价格护栏兜底。
 */
export function verifyFlashLoopRouterCalldata(params: {
  routerMode: Exclude<FlashLoopRouterMode, 'direct'>;
  routerData: Hex;
  vaultAddress: string;
  tokenIn: string;
  tokenOut: string;
  amountInRaw: bigint;
  minOutRaw: bigint;
}): VerifiedRouterCalldata {
  if (!validCalldata(params.routerData)) {
    throw new Error(`${params.routerMode} calldata 不是有效的十六进制载荷`);
  }
  const dataLower = params.routerData.toLowerCase();
  const sel = dataLower.slice(0, 10) as Hex;
  const bodyHex = ('0x' + dataLower.slice(10)) as Hex;
  const bodyBytes = bytesOf(bodyHex);
  const reader = new AbiReader(bodyHex);
  const vaultLower = lower(params.vaultAddress);
  const expectedIn = lower(params.tokenIn);
  const expectedOut = lower(params.tokenOut);

  if (params.routerMode === 'curve_ng') {
    if (sel !== CURVE_ROUTER_NG_EXCHANGE_SELECTOR) {
      throw new Error(`Curve Router NG 非白名单选择器 ${sel}（仅允许 exchange ${CURVE_ROUTER_NG_EXCHANGE_SELECTOR}）`);
    }
    if (reader.length !== 44 * 32) {
      throw new Error(`Curve Router NG calldata 长度异常（期望 ${4 + 44 * 32}B，实际 ${4 + reader.length}B）`);
    }
    const route: string[] = [];
    for (let idx = 0; idx < 11; idx++) route.push(reader.address(idx * 32));
    const swapParams: Array<[bigint, bigint, bigint, bigint, bigint]> = [];
    for (let r = 0; r < 5; r++) {
      const base = (11 + r * 5) * 32;
      swapParams.push([
        reader.uint(base),
        reader.uint(base + 32),
        reader.uint(base + 64),
        reader.uint(base + 96),
        reader.uint(base + 128),
      ]);
    }
    const amountIn = reader.uint(36 * 32);
    const minDy = reader.uint(37 * 32);
    const pools: string[] = [];
    for (let idx = 0; idx < 5; idx++) pools.push(reader.address((38 + idx) * 32));
    const receiver = reader.address(43 * 32);

    if (receiver !== vaultLower) {
      throw new Error(`Curve Router NG _receiver(${receiver}) 与金库地址(${vaultLower})不一致`);
    }
    if (amountIn !== params.amountInRaw) {
      throw new Error(`Curve Router NG _amount(${amountIn.toString()}) 与输入量(${params.amountInRaw.toString()})不一致`);
    }
    if (minDy <= 0n || minDy < params.minOutRaw) {
      throw new Error(`Curve Router NG _expected(${minDy.toString()}) 低于滑点底线(${params.minOutRaw.toString()})`);
    }
    if (route[0] !== expectedIn) {
      throw new Error(`Curve Router NG 入口代币(${route[0]}) 与预期(${expectedIn})不一致`);
    }

    let ended = false;
    let lastToken = route[0]!;
    const verifiedPools: string[] = [];
    for (let k = 0; k < 5; k++) {
      const pool = route[2 * k + 1]!;
      const nextToken = route[2 * k + 2]!;
      const sp = swapParams[k]!;
      const basePool = pools[k]!;
      if (pool === ZERO_ADDR && nextToken === ZERO_ADDR) {
        if (sp.some(v => v !== 0n) || basePool !== ZERO_ADDR) {
          throw new Error(`Curve Router NG 第 ${k + 1} 空跳残留非零 swap_params 或 base pool`);
        }
        ended = true;
        continue;
      }
      if (ended || pool === ZERO_ADDR || nextToken === ZERO_ADDR) {
        throw new Error(`Curve Router NG 第 ${k + 1} 跳路径不连续`);
      }
      assertWhitelistedCurveNgHop(k, pool, lastToken, nextToken, sp, basePool);
      verifiedPools.push(pool);
      lastToken = nextToken;
    }
    if (verifiedPools.length === 0) throw new Error('Curve Router NG 路径缺少有效兑换跳');
    if (lastToken !== expectedOut) {
      throw new Error(`Curve Router NG 出口代币(${lastToken}) 与预期(${expectedOut})不一致`);
    }
    return {
      routerMode: 'curve_ng',
      selector: sel,
      method: 'exchange',
      tokenIn: expectedIn,
      tokenOut: expectedOut,
      amountInRaw: amountIn,
      routerMinOutRaw: minDy,
      beneficiary: receiver,
      partnerFeeZero: true,
      hopVerified: true,
      hasOpaqueAggregatorPayload: false,
      verifiedPools,
    };
  }

  if (params.routerMode === 'adapter') {
    if (sel !== POOL_SWAP_ADAPTER_SWAP_SELECTOR && sel !== POOL_SWAP_ADAPTER_SPLIT_SELECTOR) {
      throw new Error(`PoolSwapAdapter 非白名单选择器 ${sel}`);
    }
    const tokenIn = reader.address(0);
    const tokenOut = reader.address(32);
    const amountIn = reader.uint(64);
    const minAmountOut = reader.uint(96);
    const dynOff = reader.index(128);
    if (dynOff !== 160) throw new Error('PoolSwapAdapter 动态数组偏移非规范');
    if (tokenIn !== expectedIn || tokenOut !== expectedOut) {
      throw new Error('PoolSwapAdapter tokenIn/tokenOut 与预期方向不一致');
    }
    if (amountIn !== params.amountInRaw) {
      throw new Error('PoolSwapAdapter amountIn 与输入量不一致');
    }
    if (minAmountOut <= 0n || minAmountOut < params.minOutRaw) {
      throw new Error('PoolSwapAdapter minAmountOut 低于滑点底线');
    }

    const decodeSteps = (stepsStart: number): { pools: string[]; end: number } => {
      const count = reader.index(stepsStart);
      if (count < 1 || count > 4) throw new Error(`PoolSwapAdapter steps 跳数(${count})超出 1..4`);
      const pools: string[] = [];
      let prevOut = expectedIn;
      let cursor = stepsStart + 32;
      for (let i = 0; i < count; i++) {
        const kind = reader.uint(cursor);
        const pool = reader.address(cursor + 32);
        const sIn = reader.address(cursor + 64);
        const sOut = reader.address(cursor + 96);
        const idxI = reader.int(cursor + 128);
        const idxJ = reader.int(cursor + 160);
        reader.uint(cursor + 192); // minOut
        if (sIn !== prevOut) throw new Error(`PoolSwapAdapter 第 ${i + 1} 跳输入代币与上一跳断链`);
        assertWhitelistedAdapterStep(i, { kind, pool, tokenIn: sIn, tokenOut: sOut, i: idxI, j: idxJ });
        pools.push(pool);
        prevOut = sOut;
        cursor += 224;
      }
      if (prevOut !== expectedOut) throw new Error('PoolSwapAdapter 末跳输出代币与目标不一致');
      return { pools, end: cursor };
    };

    const verifiedPools: string[] = [];
    if (sel === POOL_SWAP_ADAPTER_SWAP_SELECTOR) {
      const res = decodeSteps(dynOff);
      if (res.end !== reader.length) throw new Error('PoolSwapAdapter swap calldata 存在尾部脏字节');
      verifiedPools.push(...res.pools);
    } else {
      const branchCount = reader.index(dynOff);
      if (branchCount < 1 || branchCount > 4) throw new Error(`PoolSwapAdapter swapSplit 分支数(${branchCount})超出 1..4`);
      const elemsBase = dynOff + 32;
      let sumIn = 0n;
      let expectedElemCursor = branchCount * 32;
      for (let b = 0; b < branchCount; b++) {
        const rel = reader.index(elemsBase + b * 32);
        if (rel !== expectedElemCursor) throw new Error('PoolSwapAdapter swapSplit 分支偏移非规范');
        const brStart = elemsBase + rel;
        const brIn = reader.uint(brStart);
        if (brIn <= 0n) throw new Error(`PoolSwapAdapter 第 ${b + 1} 分支 amountIn 须大于 0`);
        sumIn += brIn;
        const stepsRel = reader.index(brStart + 32);
        if (stepsRel !== 64) throw new Error('PoolSwapAdapter swapSplit steps 偏移非规范');
        const stepRes = decodeSteps(brStart + stepsRel);
        verifiedPools.push(...stepRes.pools);
        expectedElemCursor = stepRes.end - elemsBase;
      }
      if (elemsBase + expectedElemCursor !== reader.length) {
        throw new Error('PoolSwapAdapter swapSplit calldata 存在尾部脏字节');
      }
      if (sumIn !== amountIn) throw new Error('PoolSwapAdapter swapSplit 分支输入之和与顶层 amountIn 不一致');
    }

    return {
      routerMode: 'adapter',
      selector: sel,
      method: sel === POOL_SWAP_ADAPTER_SWAP_SELECTOR ? 'swap' : 'swapSplit',
      tokenIn,
      tokenOut,
      amountInRaw: amountIn,
      routerMinOutRaw: minAmountOut,
      beneficiary: vaultLower,
      partnerFeeZero: true,
      hopVerified: true,
      hasOpaqueAggregatorPayload: false,
      verifiedPools,
    };
  }

  if (params.routerMode === 'paraswap') {
    let method: string;
    let srcToken: string;
    let destToken: string;
    let fromAmount: bigint;
    let toAmount: bigint;
    let beneficiary: string;
    let partnerAndFee: bigint;
    let hasOpaqueAggregatorPayload = true;
    let hopVerified = false;
    const verifiedPools: string[] = [];

    if (sel === PARASWAP_SEL_SWAP_EXACT_IN) {
      method = 'swapExactAmountIn';
      const executor = reader.address(0);
      if (executor === ZERO_ADDR) throw new Error('ParaSwap V6.2 executor 不能为零地址');
      srcToken = reader.address(32);
      destToken = reader.address(64);
      fromAmount = reader.uint(96);
      toAmount = reader.uint(128);
      reader.uint(160); // quotedAmount
      reader.uint(192); // metadata
      beneficiary = reader.address(224);
      partnerAndFee = reader.uint(256);
      const permitOff = reader.index(288);
      const execDataOff = reader.index(320);
      if (permitOff !== 352) throw new Error('ParaSwap swapExactAmountIn permit 偏移非规范');
      const permit = readCanonicalDynamicBytes(bodyBytes, reader, permitOff);
      if (permit.hex !== '0x') throw new Error('ParaSwap calldata 携带非空 permit 载荷，已拒绝');
      if (execDataOff !== permit.end) throw new Error('ParaSwap swapExactAmountIn executorData 偏移非规范');
      const execData = readCanonicalDynamicBytes(bodyBytes, reader, execDataOff);
      if (execData.end !== reader.length) throw new Error('ParaSwap swapExactAmountIn 存在尾部脏字节');
    } else if (sel === PARASWAP_SEL_CURVE_V1) {
      method = 'swapExactAmountInOnCurveV1';
      srcToken = reader.address(64);
      destToken = reader.address(96);
      fromAmount = reader.uint(128);
      toAmount = reader.uint(160);
      beneficiary = reader.address(256);
      partnerAndFee = reader.uint(288);
      const permitOff = reader.index(320);
      if (permitOff !== 352) throw new Error('ParaSwap CurveV1 permit 偏移非规范');
      const permit = readCanonicalDynamicBytes(bodyBytes, reader, permitOff);
      if (permit.hex !== '0x') throw new Error('ParaSwap calldata 携带非空 permit 载荷，已拒绝');
      if (permit.end !== reader.length) throw new Error('ParaSwap CurveV1 存在尾部脏字节');
    } else if (sel === PARASWAP_SEL_CURVE_V2) {
      method = 'swapExactAmountInOnCurveV2';
      const curveData = reader.uint(0);
      const coinI = reader.uint(32);
      const coinJ = reader.uint(64);
      const poolAddress = reader.address(96);
      if (poolAddress === ZERO_ADDR) throw new Error('ParaSwap CurveV2 poolAddress 不能为零地址');
      srcToken = reader.address(128);
      destToken = reader.address(160);
      fromAmount = reader.uint(192);
      toAmount = reader.uint(224);
      beneficiary = reader.address(320);
      partnerAndFee = reader.uint(352);
      const permitOff = reader.index(384);
      if (permitOff !== 416) throw new Error('ParaSwap CurveV2 permit 偏移非规范');
      const permit = readCanonicalDynamicBytes(bodyBytes, reader, permitOff);
      if (permit.hex !== '0x') throw new Error('ParaSwap calldata 携带非空 permit 载荷，已拒绝');
      if (permit.end !== reader.length) throw new Error('ParaSwap CurveV2 存在尾部脏字节');
      // P2-6：严格校核 CurveV2 池白名单、币种方向索引与 curveData 标志位合法性
      const poolApxUsdc = lower(APYX_CONTRACTS.curveApxUsdc);
      const poolApyApx = lower(APYX_CONTRACTS.curveApyApx);
      const usdcAddr = lower(APYX_CONTRACTS.usdc);
      const apxAddr = lower(APYX_CONTRACTS.apxUsd);
      const apyAddr = lower(APYX_CONTRACTS.apyUsd);
      if (poolAddress !== poolApxUsdc && poolAddress !== poolApyApx) {
        throw new Error(`ParaSwap CurveV2 poolAddress(${poolAddress}) 不在 Apyx 白名单池清单，已拒绝`);
      }
      if (curveData !== 0n && curveData !== 1n) {
        throw new Error(`ParaSwap CurveV2 curveData(0x${curveData.toString(16)}) 携带非法交换标志，已拒绝`);
      }
      const validDir = poolAddress === poolApxUsdc
        ? ((srcToken === usdcAddr && destToken === apxAddr && coinI === 1n && coinJ === 0n)
          || (srcToken === apxAddr && destToken === usdcAddr && coinI === 0n && coinJ === 1n))
        : ((srcToken === apxAddr && destToken === apyAddr && coinI === 1n && coinJ === 0n)
          || (srcToken === apyAddr && destToken === apxAddr && coinI === 0n && coinJ === 1n));
      if (!validDir) {
        throw new Error(`ParaSwap CurveV2 池(${poolAddress})币种索引(i=${coinI.toString()}, j=${coinJ.toString()})与方向不匹配，已拒绝`);
      }
      verifiedPools.push(poolAddress);
      hasOpaqueAggregatorPayload = false;
      hopVerified = true;
    } else if (sel === PARASWAP_SEL_UNI_V3) {
      method = 'swapExactAmountInOnUniswapV3';
      const uniOff = reader.index(0);
      partnerAndFee = reader.uint(32);
      const permitOff = reader.index(64);
      if (uniOff !== 96) throw new Error('ParaSwap UniV3 uniData 偏移非规范');
      srcToken = reader.address(uniOff);
      destToken = reader.address(uniOff + 32);
      fromAmount = reader.uint(uniOff + 64);
      toAmount = reader.uint(uniOff + 96);
      beneficiary = reader.address(uniOff + 192);
      const poolsRelOff = reader.index(uniOff + 224);
      if (poolsRelOff !== 256) throw new Error('ParaSwap UniV3 pools 偏移非规范');
      const pools = readCanonicalDynamicBytes(bodyBytes, reader, uniOff + poolsRelOff);
      if (permitOff !== pools.end) throw new Error('ParaSwap UniV3 permit 偏移非规范');
      const permit = readCanonicalDynamicBytes(bodyBytes, reader, permitOff);
      if (permit.hex !== '0x') throw new Error('ParaSwap calldata 携带非空 permit 载荷，已拒绝');
      if (permit.end !== reader.length) throw new Error('ParaSwap UniV3 存在尾部脏字节');
    } else {
      throw new Error(`ParaSwap V6.2 未知或非白名单选择器 ${sel}，已拒绝`);
    }

    if (partnerAndFee !== 0n) {
      throw new Error(`ParaSwap calldata 携带非零 partnerAndFee（0x${partnerAndFee.toString(16)}），已拒绝`);
    }
    if (beneficiary !== vaultLower) {
      throw new Error(`ParaSwap 收款人 beneficiary(${beneficiary}) 不等于金库地址(${vaultLower})，已拒绝`);
    }
    if (srcToken !== expectedIn) {
      throw new Error(`ParaSwap srcToken(${srcToken}) 与输入代币(${expectedIn})不一致`);
    }
    if (destToken !== expectedOut) {
      throw new Error(`ParaSwap destToken(${destToken}) 与输出代币(${expectedOut})不一致`);
    }
    if (fromAmount !== params.amountInRaw) {
      throw new Error(`ParaSwap fromAmount(${fromAmount.toString()}) 与输入量(${params.amountInRaw.toString()})不一致`);
    }
    if (toAmount <= 0n || toAmount < params.minOutRaw) {
      throw new Error(`ParaSwap toAmount(${toAmount.toString()}) 低于滑点底线(${params.minOutRaw.toString()})`);
    }
    return {
      routerMode: 'paraswap',
      selector: sel,
      method,
      tokenIn: srcToken,
      tokenOut: destToken,
      amountInRaw: fromAmount,
      routerMinOutRaw: toAmount,
      beneficiary,
      partnerFeeZero: true,
      hopVerified,
      hasOpaqueAggregatorPayload,
      verifiedPools,
    };
  }

  // Pendle Router V4 白名单解码校验（严格仅允许 3 个强验 tokenIn 与 amountIn 的选择器）
  let method: string;
  let tokenIn: string;
  let tokenOut: string;
  let amountInRaw: bigint;
  let routerMinOutRaw: bigint;
  let beneficiary = vaultLower;
  let hasOpaque = false;
  let syVerified = true;
  const pendleVerifiedPools: string[] = [];

  if (sel === PENDLE_SEL_SWAP_TOKENS) {
    method = 'swapTokensToTokens';
    const pendleSwap = reader.address(0);
    if (!PENDLE_OFFICIAL_SWAP_ADDRESSES.has(pendleSwap)) {
      throw new Error(`Pendle swapTokensToTokens pendleSwap(${pendleSwap}) 不在官方白名单`);
    }
    const swapsOff = reader.index(32);
    const netSwapsOff = reader.index(64);
    if (swapsOff !== 96) throw new Error('Pendle swapTokensToTokens swaps 偏移非规范');
    const swapsLen = reader.index(swapsOff);
    if (swapsLen !== 1) throw new Error(`Pendle swapTokensToTokens 仅允许单条兑换（实际 ${swapsLen} 条）`);
    const elemRel = reader.index(swapsOff + 32);
    if (elemRel !== 32) throw new Error('Pendle swapTokensToTokens swaps[0] 偏移非规范');
    const elemBase = swapsOff + 64;
    tokenIn = reader.address(elemBase);
    tokenOut = reader.address(elemBase + 32);
    routerMinOutRaw = reader.uint(elemBase + 64);
    const sdRel = reader.index(elemBase + 96);
    if (sdRel !== 128) throw new Error('Pendle swapTokensToTokens swapData 偏移非规范');
    const sd = decodePendleSwapData(bodyBytes, reader, elemBase + sdRel, 'swaps[0]');
    hasOpaque = sd.hasOpaque;
    if (netSwapsOff !== sd.end) throw new Error('Pendle swapTokensToTokens netSwaps 偏移非规范');
    const netLen = reader.index(netSwapsOff);
    if (netLen !== 1) throw new Error(`Pendle swapTokensToTokens netSwaps 长度须为 1（实际 ${netLen}）`);
    amountInRaw = reader.uint(netSwapsOff + 32);
    if (netSwapsOff + 64 !== reader.length) throw new Error('Pendle swapTokensToTokens 存在尾部脏字节');
  } else if (sel === PENDLE_SEL_SWAP_TOKEN || sel === PENDLE_SEL_SWAP_TOKEN_SY) {
    method = sel === PENDLE_SEL_SWAP_TOKEN ? 'swapTokenToToken' : 'swapTokenToTokenViaSy';
    beneficiary = reader.address(0);
    let topMinOut: bigint | null = null;
    if (sel === PENDLE_SEL_SWAP_TOKEN) {
      topMinOut = reader.uint(32);
    } else {
      const sy = reader.address(32);
      if (sy === ZERO_ADDR) throw new Error('Pendle swapTokenToTokenViaSy SY 不能为零地址');
      syVerified = PENDLE_ALLOWED_SY_ADDRESSES.has(sy);
      if (syVerified) pendleVerifiedPools.push(sy);
    }
    const inOff = reader.index(64);
    const outOff = reader.index(96);
    if (inOff !== 128) throw new Error(`Pendle ${method} input 偏移非规范`);
    tokenIn = reader.address(inOff);
    amountInRaw = reader.uint(inOff + 32);
    // P2-6：严格解码并校验 tokenMintSy（AbiReader.address 强验高 12 字节清零，且须属预期白名单代币）
    const tokenMintSy = reader.address(inOff + 64);
    if (tokenMintSy === ZERO_ADDR || !PENDLE_ALLOWED_TOKENS.has(tokenMintSy)) {
      throw new Error(`Pendle ${method} input.tokenMintSy(${tokenMintSy}) 不在预期代币白名单，已拒绝`);
    }
    const inPSwap = reader.address(inOff + 96);
    if (inPSwap !== ZERO_ADDR && !PENDLE_OFFICIAL_SWAP_ADDRESSES.has(inPSwap)) {
      throw new Error(`Pendle ${method} input.pendleSwap(${inPSwap}) 不在官方白名单`);
    }
    const inSdRel = reader.index(inOff + 128);
    if (inSdRel !== 160) throw new Error(`Pendle ${method} input.swapData 偏移非规范`);
    const inSd = decodePendleSwapData(bodyBytes, reader, inOff + inSdRel, 'input');
    if (inSd.swapType === 0 && tokenMintSy !== tokenIn) {
      throw new Error(`Pendle ${method} 无前置兑换时 input.tokenMintSy(${tokenMintSy}) 须等于 tokenIn(${tokenIn})，已拒绝`);
    }
    if (outOff !== inSd.end) throw new Error(`Pendle ${method} output 偏移非规范`);
    tokenOut = reader.address(outOff);
    const outMinOut = reader.uint(outOff + 32);
    // P2-6：严格解码并校验 tokenRedeemSy（高 12 字节清零，且须属预期白名单代币）
    const tokenRedeemSy = reader.address(outOff + 64);
    if (tokenRedeemSy === ZERO_ADDR || !PENDLE_ALLOWED_TOKENS.has(tokenRedeemSy)) {
      throw new Error(`Pendle ${method} output.tokenRedeemSy(${tokenRedeemSy}) 不在预期代币白名单，已拒绝`);
    }
    const outPSwap = reader.address(outOff + 96);
    if (outPSwap !== ZERO_ADDR && !PENDLE_OFFICIAL_SWAP_ADDRESSES.has(outPSwap)) {
      throw new Error(`Pendle ${method} output.pendleSwap(${outPSwap}) 不在官方白名单`);
    }
    const outSdRel = reader.index(outOff + 128);
    if (outSdRel !== 160) throw new Error(`Pendle ${method} output.swapData 偏移非规范`);
    const outSd = decodePendleSwapData(bodyBytes, reader, outOff + outSdRel, 'output');
    if (outSd.swapType === 0 && tokenRedeemSy !== tokenOut) {
      throw new Error(`Pendle ${method} 无后置兑换时 output.tokenRedeemSy(${tokenRedeemSy}) 须等于 tokenOut(${tokenOut})，已拒绝`);
    }
    if (outSd.end !== reader.length) throw new Error(`Pendle ${method} 存在尾部脏字节`);
    hasOpaque = inSd.hasOpaque || outSd.hasOpaque;
    routerMinOutRaw = topMinOut !== null && topMinOut < outMinOut ? topMinOut : outMinOut;
  } else {
    throw new Error(`Pendle V4 未知或非白名单选择器 ${sel}，已拒绝`);
  }

  if (beneficiary !== vaultLower) {
    throw new Error(`Pendle V4 收款人 receiver(${beneficiary}) 不等于金库地址(${vaultLower})，已拒绝`);
  }
  if (tokenIn !== expectedIn) {
    throw new Error(`Pendle V4 tokenIn(${tokenIn}) 与输入代币(${expectedIn})不一致`);
  }
  if (tokenOut !== expectedOut) {
    throw new Error(`Pendle V4 tokenOut(${tokenOut}) 与输出代币(${expectedOut})不一致`);
  }
  if (amountInRaw !== params.amountInRaw) {
    throw new Error(`Pendle V4 输入量(${amountInRaw.toString()}) 与预期(${params.amountInRaw.toString()})不一致`);
  }
  if (routerMinOutRaw <= 0n || routerMinOutRaw < params.minOutRaw) {
    throw new Error(`Pendle V4 minOut(${routerMinOutRaw.toString()}) 低于滑点底线(${params.minOutRaw.toString()})`);
  }
  const hopVerified = !hasOpaque && syVerified;
  return {
    routerMode: 'pendle',
    selector: sel,
    method,
    tokenIn,
    tokenOut,
    amountInRaw,
    routerMinOutRaw,
    beneficiary,
    partnerFeeZero: hopVerified,
    hopVerified,
    hasOpaqueAggregatorPayload: hasOpaque || !syVerified,
    verifiedPools: pendleVerifiedPools,
  };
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
    const { tokenIn, tokenOut } = tokensForDirection(params.direction, marketKey);
    const calldataVerified = verifyFlashLoopRouterCalldata({
      routerMode: 'curve_ng',
      routerData: built.routerData,
      vaultAddress: lower(params.vaultAddress),
      tokenIn,
      tokenOut,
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
      calldataVerified,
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
  vaultAddress?: string;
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
    const { tokenIn, tokenOut } = tokensForDirection(params.direction, marketKey);
    const calldataVerified = verifyFlashLoopRouterCalldata({
      routerMode: 'adapter',
      routerData: built.routerData,
      vaultAddress: params.vaultAddress && isAddress(params.vaultAddress) ? lower(params.vaultAddress) : cleanAdapter,
      tokenIn,
      tokenOut,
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
      calldataVerified,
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
    const calldataVerified = verifyFlashLoopRouterCalldata({
      routerMode: 'paraswap',
      routerData: txBody.data.toLowerCase(),
      vaultAddress: lower(params.vaultAddress),
      tokenIn,
      tokenOut,
      amountInRaw: params.amountInRaw,
      minOutRaw,
    });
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
      calldataVerified,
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
  minOutRaw: bigint;
  netOutRaw: bigint;
  estimatedGas: bigint;
  routeSummary: string | null;
  calldataVerified: VerifiedRouterCalldata;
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
  tokenInLower: string,
  tokenOutLower: string,
  amountInRaw: bigint,
  vaultAddressLower: string,
  maxSlippageBps: number,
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
  const minOutRaw = computeMinOut(expectedOutRaw, maxSlippageBps);
  const txData = txObj.data.toLowerCase();
  const calldataVerified = verifyFlashLoopRouterCalldata({
    routerMode: 'pendle',
    routerData: txData,
    vaultAddress: vaultAddressLower,
    tokenIn: tokenInLower,
    tokenOut: tokenOutLower,
    amountInRaw,
    minOutRaw,
  });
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
    txData,
    expectedOutRaw,
    minOutRaw,
    netOutRaw,
    estimatedGas,
    routeSummary: summaryParts.length > 0 ? summaryParts.join(':') : 'pendle-v4',
    calldataVerified,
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
    const tokenInLower = lower(tokenIn);
    const tokenOutLower = lower(tokenOut);
    const vaultLower = lower(params.vaultAddress);

    const res = await fetchImpl(`${baseUrl}/core/v3/sdk/1/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        receiver: vaultLower,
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
          const parsed = parsePendleSingleRoute(
            merged,
            tokenInLower,
            tokenOutLower,
            params.amountInRaw,
            vaultLower,
            params.maxSlippageBps,
            actionLabel,
            gasContext,
          );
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
      bestParsed = parsePendleSingleRoute(
        body,
        tokenInLower,
        tokenOutLower,
        params.amountInRaw,
        vaultLower,
        params.maxSlippageBps,
        actionLabel,
        gasContext,
      );
    }

    const minOutRaw = bestParsed.minOutRaw;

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
      calldataVerified: bestParsed.calldataVerified,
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
