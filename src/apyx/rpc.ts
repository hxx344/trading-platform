// 以太坊主网公开只读 JSON-RPC 与 Multicall3 聚合读取（docs/apyx.md）。
// 单次 eth_call(Multicall3.aggregate3) 在同一区块原子读取区块头、协议金库、预言机、Curve 两池深度及 Morpho 核心市场，
// 配合多 RPC 故障切换与退避冷却，避免并发高扇出触发公共节点限流。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import {
  ABI_SELECTORS,
  borrowRatePerSecondToApy,
  computeAdaptiveCurveBorrowRatePerSecond,
  computeMorphoSupplyApy,
  decodeAdaptiveCurveBorrowRateView,
  decodeAdaptiveCurveRateAtTarget,
  decodeAddress,
  decodeAggregate3,
  decodeCurveTokenExchangeLog,
  decodeMorphoMarket,
  decodeRoundData,
  decodeUint256,
  encodeAdaptiveCurveBorrowRateView,
  encodeAdaptiveCurveRateAtTarget,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
  encodeCurveA,
  encodeCurveFee,
  encodeCurveOffpegFeeMultiplier,
  encodeInt128,
  encodeUint256,
  scaleBigInt,
  toTokenUnits,
  type MorphoOnchainMarket,
  type Multicall3Call,
  type Multicall3Result,
} from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  CURVE_DEPTH_TIERS,
  CURVE_LOG_CHUNK_BLOCKS,
  CURVE_LOG_MAX_CHUNKS_PER_POLL,
  CURVE_SPOT_PROBE_UNITS,
  CURVE_TOKEN_EXCHANGE_TOPIC,
  MORPHO_CORE_MARKETS,
  normalizeAddress,
  resolveEthRpcUrls,
  rpcEndpointLabel,
} from './contracts.ts';
import { createKeepAliveFetch, type ApyxFetchImpl } from './http-pool.ts';
import {
  computeCurveTier,
  roundNum,
  type ApyxOracleRoundPoint,
  type CurvePoolMathParams,
  type CurvePoolMetrics,
} from './model.ts';

const MAX_RPC_BYTES = 2 * 1024 * 1024;
const DEFAULT_PER_ENDPOINT_TIMEOUT_MS = 8_000;
const DEFAULT_ROUND_BUDGET_MS = 20_000;
const RATE_LIMIT_COOLDOWN_MS = 45_000;
const ERROR_COOLDOWN_MS = 30_000;
const MAX_RETRY_AFTER_MS = 120_000;
/** 主网区块时间新鲜度阈值（与 contracts.ts vaultHeadIsCurrent 对齐：滞后 >120s 或领先 >30s 即判陈旧并故障转移）。 */
export const DEFAULT_MAX_BLOCK_AGE_MS = 120_000;
export const DEFAULT_MAX_FUTURE_BLOCK_MS = 30_000;
/** 允许的最大区块高度回退容差（覆盖 1–10 块轻度重组/备节点微滞后，超过即判滞后裂脑并切换节点）。 */
export const DEFAULT_MAX_BLOCK_REGRESSION = 10;

export type FetchImpl = ApyxFetchImpl;

export interface CurveSwapScanGapInfo {
  requestedFromBlock: number;
  effectiveFromBlock: number;
  toBlock: number;
  droppedBlocks: number;
  maxSpan: number;
}

export interface ApyxRpcOptions {
  urls?: readonly string[];
  customUrl?: string | null;
  fetchImpl?: FetchImpl;
  now?: () => number;
  log?: (line: string) => void;
  /** 砸盘日志扫描跨度超过单轮 120 块上限被迫截断丢弃旧区块时触发的运维告警回调。 */
  onSwapScanGap?: (info: CurveSwapScanGapInfo) => void;
  perEndpointTimeoutMs?: number;
  roundBudgetMs?: number;
  /** 允许的区块时间最大滞后（毫秒，默认 120,000；超限拒绝该公共节点并自动故障转移）。 */
  maxBlockAgeMs?: number;
  /** 允许相对历史最高有效区块的最大回退块数（默认 10）。 */
  maxBlockRegression?: number;
}

export interface OnchainMorphoCoreState {
  market: MorphoOnchainMarket;
  oraclePriceRaw: bigint | null;
  rateAtTargetRaw: bigint | null;
  borrowRatePerSecondRaw: bigint | null;
  borrowApy: number | null;
  supplyApy: number | null;
  borrowRateSource: 'irm_view' | 'irm_formula' | null;
}

export interface OnchainSnapshotResult {
  endpointLabel: string;
  blockNumber: number;
  blockTimestamp: number;
  apxTotalSupply: number | null;
  apyTotalSupply: number | null;
  apyTotalAssetsInApx: number | null;
  apyVaultRate: number | null;
  stakedSharePct: number | null;
  cappedCr: number | null;
  cappedCrRoundId: string | null;
  cappedCrUpdatedAt: number | null;
  strcOracleUsd: number | null;
  strcOracleUpdatedAt: number | null;
  flashLoanCaps: {
    apyUsd: number | null;
    apxUsd: number | null;
    usdc: number | null;
  };
  curves: {
    apxUsdc: CurvePoolMetrics;
    apyApx: CurvePoolMetrics;
  };
  morphoCoreMarkets: ReadonlyMap<string, MorphoOnchainMarket>;
  /** 同块直读的 Morpho 核心两池完整状态（含 AdaptiveCurveIrm borrowApy / supplyApy / rateAtTarget / oraclePriceRaw）。 */
  morphoCoreDetails?: ReadonlyMap<string, OnchainMorphoCoreState>;
}

export interface CurveApxUsdcSwapEvent {
  blockNumber: number;
  logIndex: number;
  txHash: string;
  buyer: string;
  /** 卖出 apxUSD 数量（Curve apxUSD/USDC 池 sold_id=0 -> bought_id=1）。 */
  soldApxUsd: number;
  /** 换得 USDC 数量。 */
  boughtUsdc: number;
  /** 成交均价（USDC / apxUSD）。 */
  avgPrice: number;
}

export interface CurveSwapScanResult {
  events: CurveApxUsdcSwapEvent[];
  scannedFromBlock: number;
  scannedToBlock: number;
  truncated: boolean;
  /** 本轮请求起始块号（截断时早于 scannedFromBlock）。 */
  requestedFromBlock?: number;
  /** 因跨度超 120 块上限而被迫跳过的旧区块数量（未截断时为 0）。 */
  droppedBlocks?: number;
  endpointLabel: string;
}

export interface ApyxRpcClient {
  fetchOnchainSnapshot(signal?: AbortSignal): Promise<OnchainSnapshotResult>;
  fetchOracleRoundsBatch(roundIds: readonly bigint[], signal?: AbortSignal): Promise<ApyxOracleRoundPoint[]>;
  fetchCurveApxUsdcSwaps?(fromBlock: number, toBlock: number, signal?: AbortSignal): Promise<CurveSwapScanResult>;
}

class RpcHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null, message: string) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw || !raw.trim()) return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(5_000, Math.round(seconds * 1_000)));
  }
  return null;
}

function formatRpcError(label: string, error: unknown): string {
  if (error instanceof RpcHttpError) {
    if (error.status === 429) return `${label} 限流（HTTP 429）`;
    return `${label} 返回 HTTP ${error.status}`;
  }
  if (error instanceof ExchangeResponseError) {
    if (error.code === 'response_limit') return `${label} 响应超过大小限制`;
    if (error.code === 'invalid_data') return `${label} 响应不是有效的 JSON`;
    return `${label} 读取超时或被中止`;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return `${label} 请求超时`;
    if (/[\u4e00-\u9fff]/.test(error.message)) return `${label}：${error.message}`;
  }
  return `${label} 节点暂不可用`;
}

function safeDecodeUint(res: Multicall3Result | undefined): bigint | null {
  if (!res || !res.success || res.returnData.length < 66) return null;
  try { return decodeUint256(res.returnData, 0); } catch { return null; }
}

function safeDecodeAddress(res: Multicall3Result | undefined): string | null {
  if (!res || !res.success || res.returnData.length < 66) return null;
  try { return decodeAddress(res.returnData, 0); } catch { return null; }
}

function decodePoolMetrics(params: {
  id: 'apx_usdc' | 'apy_apx';
  name: string;
  address: string;
  baseSymbol: string;
  quoteSymbol: string;
  expectedCoin0: string;
  expectedCoin1: string;
  baseDecimals: number;
  quoteDecimals: number;
  slice: readonly Multicall3Result[];
  quoteUsdMultiplier: number | null;
}): CurvePoolMetrics {
  const {
    id, name, address, baseSymbol, quoteSymbol,
    expectedCoin0, expectedCoin1, baseDecimals, quoteDecimals,
    slice, quoteUsdMultiplier,
  } = params;
  // slice layout: [0]=coins(0), [1]=coins(1), [2]=balances(0), [3]=balances(1),
  // [4]=spotBuy(1->0), [5]=spotSell(0->1), [6..11]=tiers(buy,sell)*3,
  // [12]=A(), [13]=fee(), [14]=offpeg_fee_multiplier()
  const coin0 = safeDecodeAddress(slice[0]);
  const coin1 = safeDecodeAddress(slice[1]);
  const coinsVerified = coin0 !== null && coin1 !== null
    && normalizeAddress(coin0) === normalizeAddress(expectedCoin0)
    && normalizeAddress(coin1) === normalizeAddress(expectedCoin1);

  if (!coinsVerified) {
    return {
      id, name, address, baseSymbol, quoteSymbol,
      coinsVerified: false,
      baseBalance: null, quoteBalance: null, quoteSharePct: null, tvlUsd: null,
      spotBuyPrice: null, spotSellPrice: null, spotMidPrice: null, spotSpreadBps: null,
      tiers: CURVE_DEPTH_TIERS.map(amount => ({
        amount,
        buyEffPrice: null, buySlippageBps: null, buyAvailable: false, buyReason: '池子币种校验未通过',
        sellEffPrice: null, sellSlippageBps: null, sellAvailable: false, sellReason: '池子币种校验未通过',
      })),
      math: null,
    };
  }

  const rawBal0 = safeDecodeUint(slice[2]);
  const rawBal1 = safeDecodeUint(slice[3]);
  const rawAmp = safeDecodeUint(slice[12]);
  const rawFee = safeDecodeUint(slice[13]);
  const rawOffpeg = safeDecodeUint(slice[14]);
  const math: CurvePoolMathParams = {
    amp: rawAmp !== null ? rawAmp.toString() : null,
    feeRaw: rawFee !== null ? rawFee.toString() : null,
    offpegFeeMultiplierRaw: rawOffpeg !== null ? rawOffpeg.toString() : null,
    baseBalanceRaw: rawBal0 !== null ? rawBal0.toString() : null,
    quoteBalanceRaw: rawBal1 !== null ? rawBal1.toString() : null,
    baseDecimals,
    quoteDecimals,
  };
  const baseBalance = rawBal0 !== null ? roundNum(scaleBigInt(rawBal0, baseDecimals, 4), 2) : null;
  const quoteBalance = rawBal1 !== null ? roundNum(scaleBigInt(rawBal1, quoteDecimals, 4), 2) : null;

  const rawSpotBuyOut = safeDecodeUint(slice[4]);
  const rawSpotSellOut = safeDecodeUint(slice[5]);
  const spotBuyOut = rawSpotBuyOut !== null && rawSpotBuyOut > 0n ? scaleBigInt(rawSpotBuyOut, baseDecimals, 8) : null;
  const spotSellOut = rawSpotSellOut !== null && rawSpotSellOut > 0n ? scaleBigInt(rawSpotSellOut, quoteDecimals, 8) : null;

  const spotBuyPrice = spotBuyOut !== null && spotBuyOut > 0 ? roundNum(CURVE_SPOT_PROBE_UNITS / spotBuyOut, 5) : null;
  const spotSellPrice = spotSellOut !== null && spotSellOut > 0 ? roundNum(spotSellOut / CURVE_SPOT_PROBE_UNITS, 5) : null;
  const spotMidPrice = spotBuyPrice !== null && spotSellPrice !== null
    ? roundNum((spotBuyPrice + spotSellPrice) / 2, 5)
    : (spotSellPrice ?? spotBuyPrice);
  const spotSpreadBps = spotBuyPrice !== null && spotSellPrice !== null && spotMidPrice !== null && spotMidPrice > 0
    ? roundNum(((spotBuyPrice - spotSellPrice) / spotMidPrice) * 10_000, 1)
    : null;

  let quoteSharePct: number | null = null;
  let tvlUsd: number | null = null;
  if (baseBalance !== null && quoteBalance !== null && spotMidPrice !== null && spotMidPrice > 0) {
    const totalQuoteVal = baseBalance * spotMidPrice + quoteBalance;
    if (totalQuoteVal > 0) {
      quoteSharePct = roundNum((quoteBalance / totalQuoteVal) * 100, 2);
      if (quoteUsdMultiplier !== null && quoteUsdMultiplier > 0) {
        tvlUsd = roundNum(totalQuoteVal * quoteUsdMultiplier, 2);
      }
    }
  }

  const tiers = CURVE_DEPTH_TIERS.map((amount, idx) => {
    const buyRes = slice[6 + idx * 2];
    const sellRes = slice[7 + idx * 2];
    const rawBuy = safeDecodeUint(buyRes);
    const rawSell = safeDecodeUint(sellRes);
    const buyOutBase = rawBuy !== null && rawBuy > 0n ? scaleBigInt(rawBuy, baseDecimals, 8) : null;
    const sellOutQuote = rawSell !== null && rawSell > 0n ? scaleBigInt(rawSell, quoteDecimals, 8) : null;
    return computeCurveTier({
      amount,
      spotBuy: spotBuyPrice,
      spotSell: spotSellPrice,
      buyOutBase,
      buyOk: Boolean(buyRes?.success && buyOutBase !== null),
      sellOutQuote,
      sellOk: Boolean(sellRes?.success && sellOutQuote !== null),
    });
  });

  return {
    id, name, address, baseSymbol, quoteSymbol,
    coinsVerified,
    baseBalance, quoteBalance, quoteSharePct, tvlUsd,
    spotBuyPrice, spotSellPrice, spotMidPrice, spotSpreadBps,
    tiers,
    math,
  };
}

function buildCurveCalls(pool: string, baseDecimals: number, quoteDecimals: number): Multicall3Call[] {
  const calls: Multicall3Call[] = [
    { target: pool, allowFailure: true, callData: encodeCall(ABI_SELECTORS.coins, [encodeUint256(0n)]) },
    { target: pool, allowFailure: true, callData: encodeCall(ABI_SELECTORS.coins, [encodeUint256(1n)]) },
    { target: pool, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balances, [encodeUint256(0n)]) },
    { target: pool, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balances, [encodeUint256(1n)]) },
    {
      target: pool,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.getDyInt128, [
        encodeInt128(1n), encodeInt128(0n), encodeUint256(toTokenUnits(CURVE_SPOT_PROBE_UNITS, quoteDecimals)),
      ]),
    },
    {
      target: pool,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.getDyInt128, [
        encodeInt128(0n), encodeInt128(1n), encodeUint256(toTokenUnits(CURVE_SPOT_PROBE_UNITS, baseDecimals)),
      ]),
    },
  ];
  for (const amount of CURVE_DEPTH_TIERS) {
    calls.push({
      target: pool,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.getDyInt128, [
        encodeInt128(1n), encodeInt128(0n), encodeUint256(toTokenUnits(amount, quoteDecimals)),
      ]),
    });
    calls.push({
      target: pool,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.getDyInt128, [
        encodeInt128(0n), encodeInt128(1n), encodeUint256(toTokenUnits(amount, baseDecimals)),
      ]),
    });
  }
  // 附加 StableSwap-NG 数学参数：A() / fee() / offpeg_fee_multiplier()，供下游本地 0ms 预筛
  calls.push(
    { target: pool, allowFailure: true, callData: encodeCurveA() },
    { target: pool, allowFailure: true, callData: encodeCurveFee() },
    { target: pool, allowFailure: true, callData: encodeCurveOffpegFeeMultiplier() },
  );
  return calls;
}

export function createApyxRpcClient(options: ApyxRpcOptions = {}): ApyxRpcClient {
  const resolved = options.urls ? { urls: [...options.urls], customUrl: options.customUrl ?? null } : resolveEthRpcUrls();
  const urls = resolved.urls;
  const customUrl = resolved.customUrl;
  const fetchImpl = createKeepAliveFetch(options.fetchImpl);
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const onSwapScanGap = options.onSwapScanGap;
  const perEndpointTimeoutMs = options.perEndpointTimeoutMs ?? DEFAULT_PER_ENDPOINT_TIMEOUT_MS;
  const roundBudgetMs = options.roundBudgetMs ?? DEFAULT_ROUND_BUDGET_MS;
  const maxBlockAgeMs = options.maxBlockAgeMs ?? DEFAULT_MAX_BLOCK_AGE_MS;
  const maxBlockRegression = options.maxBlockRegression ?? DEFAULT_MAX_BLOCK_REGRESSION;

  const cooldownUntil = new Map<string, number>();
  // eth_getLogs 独立冷却表，防止某些公开节点拒绝 getLogs 时连累主 eth_call 快照采集
  const logCooldownUntil = new Map<string, number>();
  let highestValidBlockNumber = 0;
  let jumpAnchorBlockNumber = 0;
  let jumpAnchorObservedAtMs = 0;
  let nextRpcId = 1;

  function orderedEndpoints(table: ReadonlyMap<string, number> = cooldownUntil): string[] {
    const t = now();
    const ready: string[] = [];
    const cooling: { url: string; until: number }[] = [];
    for (const url of urls) {
      const until = table.get(url) ?? 0;
      if (until <= t) ready.push(url);
      else cooling.push({ url, until });
    }
    cooling.sort((a, b) => a.until - b.until);
    return [...ready, ...cooling.map(c => c.url)];
  }

  async function requestRpc<T>(params: {
    method: string;
    rpcParams: unknown[];
    table: Map<string, number>;
    parse: (result: unknown, label: string, url: string) => { ok: true; value: T } | { ok: false; error: string };
    signal?: AbortSignal;
    budgetMs?: number;
    endpoints?: readonly string[];
    skipCooldown?: boolean;
  }): Promise<{ label: string; url: string; value: T }> {
    const candidates = params.endpoints ?? orderedEndpoints(params.table);
    if (candidates.length === 0) throw new Error('未配置可用的以太坊 RPC 地址');
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: nextRpcId++,
      method: params.method,
      params: params.rpcParams,
    });
    const roundDeadline = now() + (params.budgetMs ?? roundBudgetMs);
    const errors: string[] = [];

    for (const url of candidates) {
      if (params.signal?.aborted) throw params.signal.reason ?? new DOMException('已中止', 'AbortError');
      const remaining = roundDeadline - now();
      if (remaining <= 200) break;
      const label = rpcEndpointLabel(url, customUrl !== null && url === customUrl);
      const timeoutMs = Math.min(perEndpointTimeoutMs, remaining);
      const reqSignal = anySignal([params.signal], timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          redirect: 'error',
          signal: reqSignal,
        });
        if (!response.ok) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          const retryAfter = parseRetryAfterMs(response);
          const err = new RpcHttpError(response.status, retryAfter, `HTTP ${response.status}`);
          const cd = response.status === 429 ? (retryAfter ?? RATE_LIMIT_COOLDOWN_MS) : ERROR_COOLDOWN_MS;
          if (!params.skipCooldown) params.table.set(url, now() + cd);
          errors.push(formatRpcError(label, err));
          continue;
        }
        const payload = await readJsonResponse(response, { maxBytes: MAX_RPC_BYTES, signal: reqSignal }) as {
          result?: unknown;
          error?: { message?: unknown };
        };
        if (payload && typeof payload === 'object' && payload.error) {
          if (!params.skipCooldown) params.table.set(url, now() + ERROR_COOLDOWN_MS);
          errors.push(`${label} JSON-RPC 错误`);
          continue;
        }
        const parsed = params.parse(payload?.result, label, url);
        if (!parsed.ok) {
          if (!params.skipCooldown) params.table.set(url, now() + ERROR_COOLDOWN_MS);
          errors.push(parsed.error);
          continue;
        }
        if (!params.skipCooldown) params.table.delete(url);
        return { label, url, value: parsed.value };
      } catch (error) {
        if (params.signal?.aborted) throw error;
        if (!params.skipCooldown) params.table.set(url, now() + ERROR_COOLDOWN_MS);
        errors.push(formatRpcError(label, error));
      }
    }
    throw new Error(errors.length > 0 ? `所有以太坊 RPC 均失败：${errors.slice(0, 3).join('；')}` : '以太坊 RPC 请求超时');
  }

  async function ethCallMulticall(
    calls: readonly Multicall3Call[],
    signal?: AbortSignal,
    opts?: {
      blockTag?: string;
      validate?: (results: Multicall3Result[], label: string, url: string) => { ok: true } | { ok: false; error: string };
      endpoints?: readonly string[];
      skipCooldown?: boolean;
      budgetMs?: number;
    },
  ): Promise<{ label: string; url: string; results: Multicall3Result[] }> {
    const callData = encodeAggregate3(calls);
    const { label, url, value } = await requestRpc<Multicall3Result[]>({
      method: 'eth_call',
      rpcParams: [{ to: APYX_CONTRACTS.multicall3, data: callData }, opts?.blockTag ?? 'latest'],
      table: cooldownUntil,
      signal,
      endpoints: opts?.endpoints,
      skipCooldown: opts?.skipCooldown,
      budgetMs: opts?.budgetMs,
      parse(result, epLabel, epUrl) {
        if (typeof result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(result)) {
          return { ok: false, error: `${epLabel} 返回结果格式无效` };
        }
        const results = decodeAggregate3(result, calls.length);
        if (results.length !== calls.length) {
          return { ok: false, error: `${epLabel} Multicall 返回条数不匹配` };
        }
        if (opts?.validate) {
          const check = opts.validate(results, epLabel, epUrl);
          if (!check.ok) return check;
        }
        return { ok: true, value: results };
      },
    });
    return { label, url, results: value };
  }

  function parseHexUint(value: unknown): number | null {
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
    const n = Number(BigInt(value));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  return {
    async fetchOnchainSnapshot(signal?: AbortSignal): Promise<OnchainSnapshotResult> {
      const morphoAddrWord = encodeAddress(APYX_CONTRACTS.morphoBlue);
      const baseCalls: Multicall3Call[] = [
        { target: APYX_CONTRACTS.multicall3, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
        { target: APYX_CONTRACTS.multicall3, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
        { target: APYX_CONTRACTS.apxUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
        { target: APYX_CONTRACTS.apyUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
        { target: APYX_CONTRACTS.apyUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalAssets) },
        { target: APYX_CONTRACTS.apyUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.convertToAssets, [encodeUint256(10n ** 18n)]) },
        { target: APYX_CONTRACTS.crOracle, allowFailure: true, callData: encodeCall(ABI_SELECTORS.latestRoundData) },
        { target: APYX_CONTRACTS.strcOracle, allowFailure: true, callData: encodeCall(ABI_SELECTORS.latestRoundData) },
        { target: APYX_CONTRACTS.apyUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balanceOf, [morphoAddrWord]) },
        { target: APYX_CONTRACTS.apxUsd, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balanceOf, [morphoAddrWord]) },
        { target: APYX_CONTRACTS.usdc, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balanceOf, [morphoAddrWord]) },
      ];
      const curve1Start = baseCalls.length;
      const curve1Calls = buildCurveCalls(APYX_CONTRACTS.curveApxUsdc, APYX_DECIMALS.apxUsd, APYX_DECIMALS.usdc);
      const curve2Start = curve1Start + curve1Calls.length;
      const curve2Calls = buildCurveCalls(APYX_CONTRACTS.curveApyApx, APYX_DECIMALS.apyUsd, APYX_DECIMALS.apxUsd);
      const morphoStart = curve2Start + curve2Calls.length;
      // 每个核心池同块读取 3 项：[0]=Morpho.market(id), [1]=AdaptiveCurveIrm.rateAtTarget(id), [2]=Oracle.price()
      const morphoCalls: Multicall3Call[] = [];
      for (const m of MORPHO_CORE_MARKETS) {
        morphoCalls.push(
          {
            target: APYX_CONTRACTS.morphoBlue,
            allowFailure: true,
            callData: encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(m.marketId)]),
          },
          {
            target: m.irmAddress,
            allowFailure: true,
            callData: encodeAdaptiveCurveRateAtTarget(m.marketId),
          },
          {
            target: m.oracleAddress,
            allowFailure: true,
            callData: encodeCall(ABI_SELECTORS.morphoOraclePrice),
          },
        );
      }

      // F07 / L223：单轮内记录已通过主网核心合约与时间戳新鲜度核验的节点高度，支持 >=2 独立节点共识回落自愈
      const validPeerHeights = new Map<string, number>();
      const hasValidMainnetCoreContracts = (res: readonly Multicall3Result[]): boolean => {
        const s2 = safeDecodeUint(res[2]);
        const s3 = safeDecodeUint(res[3]);
        const s4 = safeDecodeUint(res[4]);
        const s5 = safeDecodeUint(res[5]);
        if (s2 === null || s2 <= 0n || s3 === null || s3 <= 0n || s4 === null || s4 <= 0n || s5 === null || s5 <= 0n) {
          return false;
        }
        for (const oracleIdx of [6, 7] as const) {
          const cell = res[oracleIdx];
          if (!cell?.success || cell.returnData.length < 322) return false;
          try {
            const rd = decodeRoundData(cell.returnData);
            if (rd.answer <= 0n || rd.updatedAt <= 0n) return false;
          } catch {
            return false;
          }
        }
        let hasMorphoCore = false;
        for (let idx = 0; idx < MORPHO_CORE_MARKETS.length; idx++) {
          const marketRes = res[morphoStart + idx * 3];
          if (!marketRes?.success || marketRes.returnData.length < 386) continue;
          try {
            const market = decodeMorphoMarket(marketRes.returnData);
            if (market.lastUpdate > 0n) {
              hasMorphoCore = true;
              break;
            }
          } catch { /* ignore */ }
        }
        return hasMorphoCore;
      };

      const { label, url: winningUrl, results } = await ethCallMulticall(
        [...baseCalls, ...curve1Calls, ...curve2Calls, ...morphoCalls],
        signal,
        {
          validate(res, epLabel, epUrl) {
            const b = safeDecodeUint(res[0]);
            const ts = safeDecodeUint(res[1]);
            if (b === null || ts === null) {
              return { ok: false, error: `${epLabel} 区块头 Multicall 解码失败` };
            }
            const bn = Number(b);
            const bts = Number(ts) * 1_000;
            if (!Number.isSafeInteger(bn) || bn <= 0 || !Number.isSafeInteger(bts) || bts <= 0) {
              return { ok: false, error: `${epLabel} 区块头数值无效` };
            }
            const tNow = now();
            const ageMs = tNow - bts;
            if (Number.isFinite(maxBlockAgeMs) && ageMs > maxBlockAgeMs) {
              return { ok: false, error: `${epLabel} 区块时间滞后（${Math.round(ageMs / 1_000)} 秒）` };
            }
            if (ageMs < -DEFAULT_MAX_FUTURE_BLOCK_MS) {
              return { ok: false, error: `${epLabel} 区块时间超前（${Math.round(-ageMs / 1_000)} 秒）` };
            }
            if (!hasValidMainnetCoreContracts(res)) {
              return { ok: false, error: `${epLabel} 核心主网合约读取无效（疑似错链或非以太坊主网节点）` };
            }
            validPeerHeights.set(epUrl, bn);
            const hasPeerConsensus = (): boolean => {
              let consensusPeers = 0;
              for (const [peerUrl, peerBn] of validPeerHeights) {
                if (peerUrl !== epUrl && Math.abs(peerBn - bn) <= maxBlockRegression) {
                  consensusPeers += 1;
                }
              }
              return consensusPeers >= 1;
            };
            if (highestValidBlockNumber > 0) {
              if (bn + maxBlockRegression < highestValidBlockNumber) {
                if (hasPeerConsensus()) {
                  highestValidBlockNumber = bn;
                  jumpAnchorBlockNumber = bn;
                  jumpAnchorObservedAtMs = tNow;
                  cooldownUntil.clear();
                  return { ok: true };
                }
                return { ok: false, error: `${epLabel} 区块高度回退（#${bn} < #${highestValidBlockNumber}）` };
              }
              const anchorBlock = jumpAnchorBlockNumber > 0 ? jumpAnchorBlockNumber : highestValidBlockNumber;
              const elapsedMs = Math.max(0, tNow - jumpAnchorObservedAtMs);
              const maxJumpBlocks = Math.ceil(elapsedMs / 12_000) + 64;
              if (bn > anchorBlock + maxJumpBlocks) {
                if (hasPeerConsensus()) {
                  highestValidBlockNumber = bn;
                  jumpAnchorBlockNumber = bn;
                  jumpAnchorObservedAtMs = tNow;
                  cooldownUntil.clear();
                  return { ok: true };
                }
                return { ok: false, error: `${epLabel} 区块高度异常跳变（#${bn} > #${anchorBlock} + ${maxJumpBlocks}）` };
              }
            }
            return { ok: true };
          },
        },
      );

      const rawBlock = safeDecodeUint(results[0]);
      const rawTs = safeDecodeUint(results[1]);
      if (rawBlock === null || rawTs === null) throw new Error('区块头 Multicall 解码失败');
      const blockNumber = Number(rawBlock);
      const blockTimestamp = Number(rawTs) * 1_000;
      if (jumpAnchorBlockNumber === 0) {
        jumpAnchorBlockNumber = blockNumber;
        jumpAnchorObservedAtMs = now();
      }
      if (blockNumber >= highestValidBlockNumber) {
        highestValidBlockNumber = blockNumber;
      }

      const rawApxSupply = safeDecodeUint(results[2]);
      const rawApySupply = safeDecodeUint(results[3]);
      const rawApyAssets = safeDecodeUint(results[4]);
      const rawVaultRate = safeDecodeUint(results[5]);

      const apxTotalSupply = rawApxSupply !== null ? roundNum(scaleBigInt(rawApxSupply, APYX_DECIMALS.apxUsd, 4), 2) : null;
      const apyTotalSupply = rawApySupply !== null ? roundNum(scaleBigInt(rawApySupply, APYX_DECIMALS.apyUsd, 4), 2) : null;
      const apyTotalAssetsInApx = rawApyAssets !== null ? roundNum(scaleBigInt(rawApyAssets, APYX_DECIMALS.apxUsd, 4), 2) : null;
      const apyVaultRate = rawVaultRate !== null && rawVaultRate > 0n ? roundNum(scaleBigInt(rawVaultRate, APYX_DECIMALS.apxUsd, 8), 6) : null;
      const stakedSharePct = apxTotalSupply !== null && apxTotalSupply > 0 && apyTotalAssetsInApx !== null
        ? roundNum((apyTotalAssetsInApx / apxTotalSupply) * 100, 2)
        : null;

      let cappedCr: number | null = null;
      let cappedCrRoundId: string | null = null;
      let cappedCrUpdatedAt: number | null = null;
      if (results[6]?.success && results[6].returnData.length >= 322) {
        try {
          const rd = decodeRoundData(results[6].returnData);
          if (rd.answer > 0n && rd.updatedAt > 0n && rd.updatedAt <= rawTs + 60n) {
            cappedCr = roundNum(scaleBigInt(rd.answer, APYX_DECIMALS.oracle, 8), 6);
            cappedCrRoundId = rd.roundId.toString();
            cappedCrUpdatedAt = Number(rd.updatedAt) * 1_000;
          }
        } catch { /* ignore malformed oracle payload */ }
      }

      let strcOracleUsd: number | null = null;
      let strcOracleUpdatedAt: number | null = null;
      if (results[7]?.success && results[7].returnData.length >= 322) {
        try {
          const rd = decodeRoundData(results[7].returnData);
          if (rd.answer > 0n && rd.updatedAt > 0n && rd.updatedAt <= rawTs + 60n) {
            strcOracleUsd = roundNum(scaleBigInt(rd.answer, APYX_DECIMALS.oracle, 8), 4);
            strcOracleUpdatedAt = Number(rd.updatedAt) * 1_000;
          }
        } catch { /* ignore */ }
      }

      const rawMorphoApy = safeDecodeUint(results[8]);
      const rawMorphoApx = safeDecodeUint(results[9]);
      const rawMorphoUsdc = safeDecodeUint(results[10]);

      const apxUsdc = decodePoolMetrics({
        id: 'apx_usdc',
        name: 'Curve apxUSD / USDC',
        address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD',
        quoteSymbol: 'USDC',
        expectedCoin0: APYX_CONTRACTS.apxUsd,
        expectedCoin1: APYX_CONTRACTS.usdc,
        baseDecimals: APYX_DECIMALS.apxUsd,
        quoteDecimals: APYX_DECIMALS.usdc,
        slice: results.slice(curve1Start, curve2Start),
        quoteUsdMultiplier: 1,
      });

      const apyApx = decodePoolMetrics({
        id: 'apy_apx',
        name: 'Curve apyUSD / apxUSD',
        address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD',
        quoteSymbol: 'apxUSD',
        expectedCoin0: APYX_CONTRACTS.apyUsd,
        expectedCoin1: APYX_CONTRACTS.apxUsd,
        baseDecimals: APYX_DECIMALS.apyUsd,
        quoteDecimals: APYX_DECIMALS.apxUsd,
        slice: results.slice(curve2Start, morphoStart),
        quoteUsdMultiplier: apxUsdc.spotMidPrice,
      });

      const morphoCoreMarkets = new Map<string, MorphoOnchainMarket>();
      const rawCoreRateAtTarget = new Map<string, bigint | null>();
      const rawCoreOraclePrice = new Map<string, bigint | null>();
      const irmViewTargets: { marketIdLower: string; call: Multicall3Call }[] = [];

      MORPHO_CORE_MARKETS.forEach((m, idx) => {
        const baseIdx = morphoStart + idx * 3;
        const marketRes = results[baseIdx];
        const rateAtTargetRes = results[baseIdx + 1];
        const oraclePriceRes = results[baseIdx + 2];
        const idLower = m.marketId.toLowerCase();

        if (marketRes?.success && marketRes.returnData.length >= 386) {
          try {
            const market = decodeMorphoMarket(marketRes.returnData);
            morphoCoreMarkets.set(idLower, market);
            let rateAtTargetRaw: bigint | null = null;
            if (rateAtTargetRes?.success && rateAtTargetRes.returnData.length >= 66) {
              try { rateAtTargetRaw = decodeAdaptiveCurveRateAtTarget(rateAtTargetRes.returnData); } catch { /* ignore */ }
            }
            const oraclePriceRaw = safeDecodeUint(oraclePriceRes);
            rawCoreRateAtTarget.set(idLower, rateAtTargetRaw);
            rawCoreOraclePrice.set(idLower, oraclePriceRaw !== null && oraclePriceRaw > 0n ? oraclePriceRaw : null);
            irmViewTargets.push({
              marketIdLower: idLower,
              call: {
                target: m.irmAddress,
                allowFailure: true,
                callData: encodeAdaptiveCurveBorrowRateView(m.marketParams, market),
              },
            });
          } catch { /* ignore */ }
        }
      });

      // 同块直读 AdaptiveCurveIrm.borrowRateView(MarketParams, Market)；若节点拒绝历史 blockTag 或失败，则无缝回落同块 rateAtTarget 精确公式
      const irmViewRates = new Map<string, bigint>();
      if (irmViewTargets.length > 0 && !signal?.aborted) {
        try {
          const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
          const { results: irmResults } = await ethCallMulticall(
            irmViewTargets.map(t => t.call),
            signal,
            {
              blockTag,
              endpoints: [winningUrl],
              skipCooldown: true,
              budgetMs: Math.min(perEndpointTimeoutMs, 4_000),
            },
          );
          irmViewTargets.forEach((item, idx) => {
            const r = irmResults[idx];
            if (r?.success && r.returnData.length >= 66) {
              try {
                irmViewRates.set(item.marketIdLower, decodeAdaptiveCurveBorrowRateView(r.returnData));
              } catch { /* ignore */ }
            }
          });
        } catch {
          // 备选回落同块已采集的 rateAtTarget 精确公式，不因 borrowRateView 次批次影响主快照可用性
        }
      }

      const morphoCoreDetails = new Map<string, OnchainMorphoCoreState>();
      for (const [idLower, market] of morphoCoreMarkets.entries()) {
        const rateAtTargetRaw = rawCoreRateAtTarget.get(idLower) ?? null;
        const oraclePriceRaw = rawCoreOraclePrice.get(idLower) ?? null;
        const directViewRate = irmViewRates.get(idLower) ?? null;
        let borrowRatePerSecondRaw: bigint | null = directViewRate;
        let borrowRateSource: OnchainMorphoCoreState['borrowRateSource'] = directViewRate !== null ? 'irm_view' : null;
        if (borrowRatePerSecondRaw === null && rateAtTargetRaw !== null) {
          borrowRatePerSecondRaw = computeAdaptiveCurveBorrowRatePerSecond(market, rateAtTargetRaw, rawTs);
          if (borrowRatePerSecondRaw !== null) borrowRateSource = 'irm_formula';
        }
        const util = market.totalSupplyAssets > 0n
          ? Math.min(1, Number((market.totalBorrowAssets * 100_000n) / market.totalSupplyAssets) / 100_000)
          : 0;
        const borrowApy = borrowRatePerSecondRaw !== null ? borrowRatePerSecondToApy(borrowRatePerSecondRaw) : null;
        const supplyApy = computeMorphoSupplyApy(borrowApy, util, market.fee);
        morphoCoreDetails.set(idLower, {
          market,
          oraclePriceRaw,
          rateAtTargetRaw,
          borrowRatePerSecondRaw,
          borrowApy,
          supplyApy,
          borrowRateSource,
        });
      }

      return {
        endpointLabel: label,
        blockNumber,
        blockTimestamp,
        apxTotalSupply,
        apyTotalSupply,
        apyTotalAssetsInApx,
        apyVaultRate,
        stakedSharePct,
        cappedCr,
        cappedCrRoundId,
        cappedCrUpdatedAt,
        strcOracleUsd,
        strcOracleUpdatedAt,
        flashLoanCaps: {
          apyUsd: rawMorphoApy !== null ? roundNum(scaleBigInt(rawMorphoApy, APYX_DECIMALS.apyUsd, 4), 2) : null,
          apxUsd: rawMorphoApx !== null ? roundNum(scaleBigInt(rawMorphoApx, APYX_DECIMALS.apxUsd, 4), 2) : null,
          usdc: rawMorphoUsdc !== null ? roundNum(scaleBigInt(rawMorphoUsdc, APYX_DECIMALS.usdc, 4), 2) : null,
        },
        curves: { apxUsdc, apyApx },
        morphoCoreMarkets,
        morphoCoreDetails,
      };
    },

    async fetchOracleRoundsBatch(roundIds: readonly bigint[], signal?: AbortSignal): Promise<ApyxOracleRoundPoint[]> {
      if (roundIds.length === 0) return [];
      const calls: Multicall3Call[] = roundIds.map(id => ({
        target: APYX_CONTRACTS.crOracle,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.getRoundData, [encodeUint256(id)]),
      }));
      const { results } = await ethCallMulticall(calls, signal);
      const out: ApyxOracleRoundPoint[] = [];
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        if (!res?.success || res.returnData.length < 322) continue;
        try {
          const rd = decodeRoundData(res.returnData);
          if (rd.roundId === roundIds[i] && rd.answer > 0n && rd.updatedAt > 0n) {
            const cr = roundNum(scaleBigInt(rd.answer, APYX_DECIMALS.oracle, 8), 6);
            if (cr !== null) {
              out.push({ roundId: rd.roundId.toString(), at: Number(rd.updatedAt) * 1_000, cr });
            }
          }
        } catch { /* skip bad round */ }
      }
      return out;
    },

    async fetchCurveApxUsdcSwaps(fromBlock: number, toBlock: number, signal?: AbortSignal): Promise<CurveSwapScanResult> {
      if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock <= 0 || toBlock < fromBlock) {
        throw new Error('无效的区块扫描范围');
      }
      const maxSpan = CURVE_LOG_CHUNK_BLOCKS * CURVE_LOG_MAX_CHUNKS_PER_POLL;
      const truncated = toBlock - fromBlock + 1 > maxSpan;
      const effectiveFrom = truncated ? toBlock - maxSpan + 1 : fromBlock;
      const droppedBlocks = truncated ? effectiveFrom - fromBlock : 0;
      if (truncated && droppedBlocks > 0) {
        log(
          `apyx-rpc: Curve 砸盘日志扫描跨度超限（请求 #${fromBlock}..#${toBlock}，共 ${toBlock - fromBlock + 1} 块 > 上限 ${maxSpan} 块），`
          + `已截断并跳过 ${droppedBlocks} 个旧区块（#${fromBlock}..#${effectiveFrom - 1}），期间可能遗漏链上大额砸盘事件`,
        );
        try {
          onSwapScanGap?.({
            requestedFromBlock: fromBlock,
            effectiveFromBlock: effectiveFrom,
            toBlock,
            droppedBlocks,
            maxSpan,
          });
        } catch (cbErr) {
          log(`apyx-rpc: onSwapScanGap 回调异常：${cbErr instanceof Error ? cbErr.message.slice(0, 160) : String(cbErr)}`);
        }
      }
      const poolAddress = normalizeAddress(APYX_CONTRACTS.curveApxUsdc);

      const events: CurveApxUsdcSwapEvent[] = [];
      let lastLabel = 'rpc';
      const totalDeadline = now() + roundBudgetMs;

      for (let cursor = effectiveFrom; cursor <= toBlock; cursor += CURVE_LOG_CHUNK_BLOCKS) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('已中止', 'AbortError');
        const chunkEnd = Math.min(toBlock, cursor + CURVE_LOG_CHUNK_BLOCKS - 1);
        const remainingBudget = totalDeadline - now();
        if (remainingBudget <= 200) throw new Error('Curve 砸盘日志扫描超出单轮时限');

        const { label, value: rawLogs } = await requestRpc<unknown[]>({
          method: 'eth_getLogs',
          rpcParams: [{
            address: APYX_CONTRACTS.curveApxUsdc,
            fromBlock: `0x${cursor.toString(16)}`,
            toBlock: `0x${chunkEnd.toString(16)}`,
            topics: [CURVE_TOKEN_EXCHANGE_TOPIC],
          }],
          table: logCooldownUntil,
          signal,
          budgetMs: remainingBudget,
          parse(result, epLabel) {
            if (!Array.isArray(result)) {
              return { ok: false, error: `${epLabel} eth_getLogs 返回格式无效` };
            }
            if (result.length > 2_000) {
              return { ok: false, error: `${epLabel} eth_getLogs 返回条数异常` };
            }
            return { ok: true, value: result };
          },
        });
        lastLabel = label;

        for (const item of rawLogs) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          if (rec.removed === true) continue;
          if (typeof rec.address !== 'string' || normalizeAddress(rec.address) !== poolAddress) continue;
          const txHash = typeof rec.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(rec.transactionHash)
            ? rec.transactionHash.toLowerCase()
            : null;
          const blockNum = parseHexUint(rec.blockNumber);
          const logIndex = parseHexUint(rec.logIndex);
          if (!txHash || blockNum === null || logIndex === null || blockNum < cursor || blockNum > chunkEnd) continue;
          if (!Array.isArray(rec.topics) || typeof rec.data !== 'string') continue;
          const decoded = decodeCurveTokenExchangeLog(rec.topics as string[], rec.data, CURVE_TOKEN_EXCHANGE_TOPIC);
          if (!decoded) continue;
          // 仅筛选卖出 apxUSD (coin0) 换入 USDC (coin1) 的砸盘方向
          if (decoded.soldId !== 0 || decoded.boughtId !== 1) continue;
          const soldApxUsd = roundNum(scaleBigInt(decoded.tokensSoldRaw, APYX_DECIMALS.apxUsd, 4), 2);
          const boughtUsdc = roundNum(scaleBigInt(decoded.tokensBoughtRaw, APYX_DECIMALS.usdc, 4), 2);
          if (soldApxUsd === null || boughtUsdc === null || soldApxUsd <= 0 || boughtUsdc <= 0) continue;
          const avgPrice = roundNum(boughtUsdc / soldApxUsd, 5) ?? 0;
          events.push({
            blockNumber: blockNum,
            logIndex,
            txHash,
            buyer: decoded.buyer,
            soldApxUsd,
            boughtUsdc,
            avgPrice,
          });
        }
      }

      events.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      return {
        events,
        scannedFromBlock: effectiveFrom,
        scannedToBlock: toBlock,
        truncated,
        requestedFromBlock: fromBlock,
        droppedBlocks,
        endpointLabel: lastLabel,
      };
    },
  };
}
