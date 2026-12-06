// Apyx apyUSD 单块原子循环贷白名单聚合器并行比价与 calldata 构造器（ParaSwap V6.2 + Pendle Router V4 + Direct 只读参考基准）。
// 严守 L206（全链路采用 anySignal，绝不调用 AbortSignal.any）与 L208（产出与滑点纯 BigInt 比较），零外部运行时依赖。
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
import type { FetchImpl } from './rpc.ts';
import {
  FLASH_LOOP_CONTRACTS,
  sanitizeFlashLoopError,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
} from './flash-loop-types.ts';

export const PARASWAP_API_BASE = 'https://api.paraswap.io';
export const PENDLE_API_BASE = 'https://api-v2.pendle.finance';
export const PARASWAP_V62_ROUTER = lower(FLASH_LOOP_CONTRACTS.paraswapV62);
export const PENDLE_V4_ROUTER = lower(FLASH_LOOP_CONTRACTS.pendleV4);
export const ROUTER_QUOTE_TIMEOUT_MS = 4_000;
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
const DEFAULT_DIRECT_GAS_ESTIMATE = 520_000n;
const DEFAULT_PARASWAP_GAS_ESTIMATE = 750_000n;
const DEFAULT_PENDLE_GAS_ESTIMATE = 820_000n;

export type FlashLoopTradeDirection = 'open' | 'close';
export type DirectSubpathKind = 'curve_2hop' | 'curve_plus_deposit';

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
  amountInRaw: bigint;
  vaultAddress: string;
  operatorAddress: string;
  maxSlippageBps: number;
  routerPreference: FlashLoopRouterPreference;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(PARASWAP_V62_ROUTER)（默认 true）。 */
  allowParaswap?: boolean;
  /** 对应链上 MorphoLoopVault.isRouterAllowed(PENDLE_V4_ROUTER)（默认 true）。 */
  allowPendle?: boolean;
  /** 是否附带 Direct（Curve/Vault）链上只读参考基准（默认 routerPreference === 'auto' 时附带，永不参与实盘选中）。 */
  includeDirectBenchmark?: boolean;
  /** 注入 Direct 只读链上报价器（优先于 rpcClient，便于测试或复用同块快照）。 */
  directQuote?: DirectQuoteProvider;
  /** 可选 RPC 客户端，用于 Direct Auto 实时 Multicall3 链上询价。 */
  rpcClient?: RpcClient;
  /** 可选 Gas 价格与币价，启用后按扣 Gas 净产出排序；省略时按纯产出比较。 */
  gasPriceWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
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
  /** 通用无特征金库仅执行白名单外部路由器（ParaSwap V6.2 / Pendle V4）；Direct 为只读参考基准（executable=false）。 */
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
  amountInRaw: bigint;
  selected: FlashLoopRouteCandidate | null;
  candidates: FlashLoopRouteCandidate[];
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

function tokensForDirection(direction: FlashLoopTradeDirection): {
  tokenIn: string;
  tokenOut: string;
  decimalsIn: number;
  decimalsOut: number;
} {
  if (direction === 'open') {
    return {
      tokenIn: APYX_CONTRACTS.usdc,
      tokenOut: APYX_CONTRACTS.apyUsd,
      decimalsIn: APYX_DECIMALS.usdc,
      decimalsOut: APYX_DECIMALS.apyUsd,
    };
  }
  return {
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    decimalsIn: APYX_DECIMALS.apyUsd,
    decimalsOut: APYX_DECIMALS.usdc,
  };
}

function computeMinOut(expectedOutRaw: bigint, maxSlippageBps: number): bigint {
  if (expectedOutRaw <= 0n || !Number.isSafeInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= 10_000) {
    return 0n;
  }
  return (expectedOutRaw * BigInt(10_000 - maxSlippageBps)) / 10_000n;
}

function computeNetOutRaw(
  direction: FlashLoopTradeDirection,
  expectedOutRaw: bigint,
  estimatedGas: bigint | null,
  gasPriceWei?: bigint,
  ethPriceUsd?: number,
  apyPriceUsd?: number,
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
    return expectedOutRaw > gasCostUsdc6 ? expectedOutRaw - gasCostUsdc6 : 0n;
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

/**
 * ParaSwap V6.2（Velora）报价与交易 calldata 构造：
 * 1) GET /prices?...&version=6.2
 * 2) POST /transactions/1?ignoreChecks=true&ignoreGasEstimate=true
 * 严格核验 tx.to === PARASWAP_V62_ROUTER、tx.value === '0'、有效 hex calldata 与 spender 一致性。
 */
export async function quoteParaswapV62Route(params: {
  direction: FlashLoopTradeDirection;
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
  ethPriceUsd?: number;
  apyPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const fetchImpl: FetchImpl = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const baseUrl = (params.baseUrl ?? PARASWAP_API_BASE).replace(/\/+$/, '');
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!isAddress(params.vaultAddress) || !isAddress(params.operatorAddress)) {
      throw new TypeError('vaultAddress 或 operatorAddress 格式无效');
    }
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const { tokenIn, tokenOut, decimalsIn, decimalsOut } = tokensForDirection(params.direction);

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
    const netOutRaw = computeNetOutRaw(
      params.direction,
      expectedOutRaw,
      estimatedGas,
      params.gasPriceWei,
      params.ethPriceUsd,
      params.apyPriceUsd,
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

function parsePendleSingleRoute(entry: unknown, tokenOutLower: string, actionLabel: string | null): ParsedPendleRoute {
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

  // 若携带 requiredApprovals 且显式指定 spender，严核 spender 必须为 Router V4 本身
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
  const contractParamInfo = rec.contractParamInfo as Record<string, unknown> | undefined;
  const method = typeof contractParamInfo?.method === 'string' ? contractParamInfo.method : null;
  const summaryParts = [actionLabel, method].filter((x): x is string => Boolean(x));

  return {
    txTo: lower(txObj.to),
    txData: txObj.data.toLowerCase(),
    expectedOutRaw,
    estimatedGas,
    routeSummary: summaryParts.length > 0 ? summaryParts.join(':') : 'pendle-v4',
  };
}

/**
 * Pendle Router V4 报价与交易 calldata 构造：
 * POST https://api-v2.pendle.finance/core/v3/sdk/1/convert
 * 严格核验 tx.to === PENDLE_V4_ROUTER、tx.value 为 '0'/空、有效 hex calldata。
 */
export async function quotePendleV4Route(params: {
  direction: FlashLoopTradeDirection;
  amountInRaw: bigint;
  vaultAddress: string;
  maxSlippageBps: number;
  fetchImpl?: FetchImpl;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const fetchImpl: FetchImpl = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const baseUrl = (params.baseUrl ?? PENDLE_API_BASE).replace(/\/+$/, '');
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (!isAddress(params.vaultAddress)) throw new TypeError('vaultAddress 格式无效');
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    const { tokenIn, tokenOut } = tokensForDirection(params.direction);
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

    let bestParsed: ParsedPendleRoute | null = null;
    if (Array.isArray(body?.routes) && body.routes.length > 0) {
      let lastErr: unknown = null;
      for (const routeEntry of body.routes) {
        try {
          const merged = routeEntry && typeof routeEntry === 'object' && !Array.isArray(routeEntry)
            ? { requiredApprovals: body.requiredApprovals, ...(routeEntry as Record<string, unknown>) }
            : routeEntry;
          const parsed = parsePendleSingleRoute(merged, tokenOutLower, actionLabel);
          if (!bestParsed || parsed.expectedOutRaw > bestParsed.expectedOutRaw) {
            bestParsed = parsed;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (!bestParsed) throw lastErr ?? new Error('Pendle routes 全部校验失败');
    } else {
      bestParsed = parsePendleSingleRoute(body, tokenOutLower, actionLabel);
    }

    const minOutRaw = computeMinOut(bestParsed.expectedOutRaw, params.maxSlippageBps);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      bestParsed.expectedOutRaw,
      bestParsed.estimatedGas,
      params.gasPriceWei,
      params.ethPriceUsd,
      params.apyPriceUsd,
    );

    return {
      routerMode: 'pendle',
      routerAddress: PENDLE_V4_ROUTER,
      executable: true,
      ok: true,
      amountInRaw: params.amountInRaw,
      expectedOutRaw: bestParsed.expectedOutRaw,
      minOutRaw,
      netOutRaw,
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
): Promise<DirectQuoteResult> {
  if (direction === 'open') {
    // 第 1 跳：Curve apxUSD/USDC (coins(0)=apxUSD, coins(1)=USDC) 买 apxUSD：i=1, j=0
    const hop1Call = encodeCall(ABI_SELECTORS.getDyInt128, [
      encodeInt128(1),
      encodeInt128(0),
      encodeUint256(amountInRaw),
    ]);
    const hop1Hex = await ethCallHex(rpc, APYX_CONTRACTS.curveApxUsdc, hop1Call, timeoutMs);
    const apxOutRaw = decodeUint256(hop1Hex, 0);
    if (apxOutRaw <= 0n) throw new Error('Curve apxUSD/USDC 开仓报价为零');

    // 第 2 跳：单次 Multicall3 并行比较 apyUSD.previewDeposit(apxOut) vs Curve apyUSD/apxUSD get_dy(1, 0, apxOut)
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

  // 平仓：Curve apyUSD/apxUSD (i=0, j=1) -> Curve apxUSD/USDC (i=0, j=1)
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

/**
 * Direct（Curve / ERC-4626 Vault）链上只读参考基准报价：
 * 通用无特征 MorphoLoopVault 不内置硬编码 Curve/Vault 兑换逻辑，因此此候选始终标记 executable=false、routerAddress=null，
 * 仅供实时比价面板对照聚合器滑点优劣，绝不作为链上执行路由选中。
 */
export async function quoteDirectCurveVaultRoute(params: {
  direction: FlashLoopTradeDirection;
  amountInRaw: bigint;
  maxSlippageBps: number;
  directQuote?: DirectQuoteProvider;
  rpcClient?: RpcClient;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  gasPriceWei?: bigint;
  ethPriceUsd?: number;
  apyPriceUsd?: number;
}): Promise<FlashLoopRouteCandidate> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const timeoutMs = params.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    if (params.amountInRaw <= 0n) throw new RangeError('amountInRaw 须大于零');
    let quote: DirectQuoteResult;
    if (params.directQuote) {
      quote = await params.directQuote(params.direction, params.amountInRaw, signal);
    } else if (params.rpcClient) {
      if (signal.aborted) throw new Error('Direct 链上报价已取消');
      quote = await estimateDirectViaRpc(params.rpcClient, params.direction, params.amountInRaw, timeoutMs);
    } else {
      throw new Error('缺少 directQuote 或 rpcClient，无法估算 Direct 链上参考价');
    }

    if (quote.expectedOutRaw <= 0n) throw new Error('Direct 链上估算产出为零');
    const estimatedGas = quote.estimatedGas ?? DEFAULT_DIRECT_GAS_ESTIMATE;
    const minOutRaw = computeMinOut(quote.expectedOutRaw, params.maxSlippageBps);
    const netOutRaw = computeNetOutRaw(
      params.direction,
      quote.expectedOutRaw,
      estimatedGas,
      params.gasPriceWei,
      params.ethPriceUsd,
      params.apyPriceUsd,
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
 * 并行向启用的白名单路由器（ParaSwap V6.2 + Pendle V4）发起独立超时询价，并可选附带 Direct 只读链上参考基准：
 * 单路失败或超时绝不拖垮其他路，严格仅从 executable=true 且具白名单 routerAddress 的候选中按净产出最高择优。
 */
export async function quoteBestFlashLoopRoute(request: RouteQuoteRequest): Promise<SelectedFlashLoopRoute> {
  const allowParaswap = request.allowParaswap !== false;
  const allowPendle = request.allowPendle !== false;
  const timeoutMs = request.timeoutMs ?? ROUTER_QUOTE_TIMEOUT_MS;

  if (request.amountInRaw <= 0n) {
    return {
      ok: false,
      direction: request.direction,
      amountInRaw: request.amountInRaw,
      selected: null,
      candidates: [],
      reason: '兑换输入数量须大于零',
    };
  }

  const tasks: Array<Promise<FlashLoopRouteCandidate>> = [];

  const wantParaswap = request.routerPreference === 'auto' || request.routerPreference === 'paraswap';
  const wantPendle = request.routerPreference === 'auto' || request.routerPreference === 'pendle';
  const wantDirectBenchmark = request.includeDirectBenchmark ?? (request.routerPreference === 'auto' && Boolean(request.directQuote || request.rpcClient));

  if (wantParaswap) {
    if (allowParaswap) {
      tasks.push(quoteParaswapV62Route({
        direction: request.direction,
        amountInRaw: request.amountInRaw,
        vaultAddress: request.vaultAddress,
        operatorAddress: request.operatorAddress,
        maxSlippageBps: request.maxSlippageBps,
        fetchImpl: request.fetchImpl,
        baseUrl: request.paraswapBaseUrl,
        timeoutMs,
        signal: request.signal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('paraswap', PARASWAP_V62_ROUTER, request.amountInRaw, 0, '金库链上未启用 ParaSwap V6.2 白名单')));
    }
  }

  if (wantPendle) {
    if (allowPendle) {
      tasks.push(quotePendleV4Route({
        direction: request.direction,
        amountInRaw: request.amountInRaw,
        vaultAddress: request.vaultAddress,
        maxSlippageBps: request.maxSlippageBps,
        fetchImpl: request.fetchImpl,
        baseUrl: request.pendleBaseUrl,
        timeoutMs,
        signal: request.signal,
        now: request.now,
        gasPriceWei: request.gasPriceWei,
        ethPriceUsd: request.ethPriceUsd,
        apyPriceUsd: request.apyPriceUsd,
      }));
    } else {
      tasks.push(Promise.resolve(failedCandidate('pendle', PENDLE_V4_ROUTER, request.amountInRaw, 0, '金库链上未启用 Pendle V4 白名单')));
    }
  }

  if (wantDirectBenchmark) {
    tasks.push(quoteDirectCurveVaultRoute({
      direction: request.direction,
      amountInRaw: request.amountInRaw,
      maxSlippageBps: request.maxSlippageBps,
      directQuote: request.directQuote,
      rpcClient: request.rpcClient,
      timeoutMs,
      signal: request.signal,
      now: request.now,
      gasPriceWei: request.gasPriceWei,
      ethPriceUsd: request.ethPriceUsd,
      apyPriceUsd: request.apyPriceUsd,
    }));
  }

  const candidates = await Promise.all(tasks);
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
      amountInRaw: request.amountInRaw,
      selected: null,
      candidates,
      reason: errors || '所有白名单可执行路由器（ParaSwap V6.2 / Pendle V4）均未返回有效报价',
    };
  }

  return {
    ok: true,
    direction: request.direction,
    amountInRaw: request.amountInRaw,
    selected,
    candidates,
    reason: null,
  };
}
