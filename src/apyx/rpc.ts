// 以太坊主网公开只读 JSON-RPC 与 Multicall3 聚合读取（docs/apyx.md）。
// 单次 eth_call(Multicall3.aggregate3) 在同一区块原子读取区块头、协议金库、预言机、Curve 两池深度及 Morpho 核心市场，
// 配合多 RPC 故障切换与退避冷却，避免并发高扇出触发公共节点限流。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import {
  ABI_SELECTORS,
  decodeAddress,
  decodeAggregate3,
  decodeMorphoMarket,
  decodeRoundData,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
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
  CURVE_SPOT_PROBE_UNITS,
  MORPHO_CORE_MARKETS,
  normalizeAddress,
  resolveEthRpcUrls,
  rpcEndpointLabel,
} from './contracts.ts';
import {
  computeCurveTier,
  roundNum,
  type ApyxOracleRoundPoint,
  type CurvePoolMetrics,
} from './model.ts';

const MAX_RPC_BYTES = 2 * 1024 * 1024;
const DEFAULT_PER_ENDPOINT_TIMEOUT_MS = 8_000;
const DEFAULT_ROUND_BUDGET_MS = 20_000;
const RATE_LIMIT_COOLDOWN_MS = 45_000;
const ERROR_COOLDOWN_MS = 30_000;
const MAX_RETRY_AFTER_MS = 120_000;

export type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export interface ApyxRpcOptions {
  urls?: readonly string[];
  customUrl?: string | null;
  fetchImpl?: FetchImpl;
  now?: () => number;
  perEndpointTimeoutMs?: number;
  roundBudgetMs?: number;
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
}

export interface ApyxRpcClient {
  fetchOnchainSnapshot(signal?: AbortSignal): Promise<OnchainSnapshotResult>;
  fetchOracleRoundsBatch(roundIds: readonly bigint[], signal?: AbortSignal): Promise<ApyxOracleRoundPoint[]>;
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
  // [4]=spotBuy(1->0), [5]=spotSell(0->1), [6..11]=tiers(buy,sell)*3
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
    };
  }

  const rawBal0 = safeDecodeUint(slice[2]);
  const rawBal1 = safeDecodeUint(slice[3]);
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
  return calls;
}

export function createApyxRpcClient(options: ApyxRpcOptions = {}): ApyxRpcClient {
  const resolved = options.urls ? { urls: [...options.urls], customUrl: options.customUrl ?? null } : resolveEthRpcUrls();
  const urls = resolved.urls;
  const customUrl = resolved.customUrl;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const perEndpointTimeoutMs = options.perEndpointTimeoutMs ?? DEFAULT_PER_ENDPOINT_TIMEOUT_MS;
  const roundBudgetMs = options.roundBudgetMs ?? DEFAULT_ROUND_BUDGET_MS;

  const cooldownUntil = new Map<string, number>();
  let nextRpcId = 1;

  function orderedEndpoints(): string[] {
    const t = now();
    const ready: string[] = [];
    const cooling: { url: string; until: number }[] = [];
    for (const url of urls) {
      const until = cooldownUntil.get(url) ?? 0;
      if (until <= t) ready.push(url);
      else cooling.push({ url, until });
    }
    cooling.sort((a, b) => a.until - b.until);
    return [...ready, ...cooling.map(c => c.url)];
  }

  async function ethCallMulticall(calls: readonly Multicall3Call[], signal?: AbortSignal): Promise<{ label: string; results: Multicall3Result[] }> {
    if (urls.length === 0) throw new Error('未配置可用的以太坊 RPC 地址');
    const callData = encodeAggregate3(calls);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: nextRpcId++,
      method: 'eth_call',
      params: [{ to: APYX_CONTRACTS.multicall3, data: callData }, 'latest'],
    });
    const roundDeadline = now() + roundBudgetMs;
    const errors: string[] = [];

    for (const url of orderedEndpoints()) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('已中止', 'AbortError');
      const remaining = roundDeadline - now();
      if (remaining <= 200) break;
      const label = rpcEndpointLabel(url, customUrl !== null && url === customUrl);
      const timeoutMs = Math.min(perEndpointTimeoutMs, remaining);
      const reqSignal = anySignal([signal], timeoutMs);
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
          cooldownUntil.set(url, now() + cd);
          errors.push(formatRpcError(label, err));
          continue;
        }
        const payload = await readJsonResponse(response, { maxBytes: MAX_RPC_BYTES, signal: reqSignal }) as {
          result?: unknown;
          error?: { message?: unknown };
        };
        if (payload && typeof payload === 'object' && payload.error) {
          cooldownUntil.set(url, now() + ERROR_COOLDOWN_MS);
          errors.push(`${label} JSON-RPC 错误`);
          continue;
        }
        if (typeof payload?.result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(payload.result)) {
          cooldownUntil.set(url, now() + ERROR_COOLDOWN_MS);
          errors.push(`${label} 返回结果格式无效`);
          continue;
        }
        const results = decodeAggregate3(payload.result);
        if (results.length !== calls.length) {
          cooldownUntil.set(url, now() + ERROR_COOLDOWN_MS);
          errors.push(`${label} Multicall 返回条数不匹配`);
          continue;
        }
        cooldownUntil.delete(url);
        return { label, results };
      } catch (error) {
        if (signal?.aborted) throw error;
        cooldownUntil.set(url, now() + ERROR_COOLDOWN_MS);
        errors.push(formatRpcError(label, error));
      }
    }
    throw new Error(errors.length > 0 ? `所有以太坊 RPC 均失败：${errors.slice(0, 3).join('；')}` : '以太坊 RPC 请求超时');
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
      const morphoCalls: Multicall3Call[] = MORPHO_CORE_MARKETS.map(m => ({
        target: APYX_CONTRACTS.morphoBlue,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(m.marketId)]),
      }));

      const { label, results } = await ethCallMulticall([...baseCalls, ...curve1Calls, ...curve2Calls, ...morphoCalls], signal);

      const rawBlock = safeDecodeUint(results[0]);
      const rawTs = safeDecodeUint(results[1]);
      if (rawBlock === null || rawTs === null) throw new Error('区块头 Multicall 解码失败');
      const blockNumber = Number(rawBlock);
      const blockTimestamp = Number(rawTs) * 1_000;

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
          if (rd.answer > 0n && rd.updatedAt > 0n) {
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
          if (rd.answer > 0n && rd.updatedAt > 0n) {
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
      MORPHO_CORE_MARKETS.forEach((m, idx) => {
        const res = results[morphoStart + idx];
        if (res?.success && res.returnData.length >= 386) {
          try {
            morphoCoreMarkets.set(m.marketId.toLowerCase(), decodeMorphoMarket(res.returnData));
          } catch { /* ignore */ }
        }
      });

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
          if (rd.roundId > 0n && rd.answer > 0n && rd.updatedAt > 0n) {
            const cr = roundNum(scaleBigInt(rd.answer, APYX_DECIMALS.oracle, 8), 6);
            if (cr !== null) {
              out.push({ roundId: rd.roundId.toString(), at: Number(rd.updatedAt) * 1_000, cr });
            }
          }
        } catch { /* skip bad round */ }
      }
      return out;
    },
  };
}
