// Morpho Blue 市场采集与链上 IRM 主供数归并（docs/apyx.md，P1-12）。
// 核心两池优先采信同块 Multicall3 直读的 Morpho.market + AdaptiveCurveIrm.borrowRateView + Oracle.price；
// Morpho 官方 REST Read API（https://api.morpho.org/v0）降级为可选增强（发现高 TVL 新市场与补充元数据），任何 REST 失败/超时均无缝供数、绝不阻断实盘。
import {
  createMorphoRestClient,
  formatMorphoRestError,
  MORPHO_REST_API_BASE,
  type MorphoRestMarketItem,
} from '../eth/morpho-rest.ts';
import { scaleBigInt, type MorphoOnchainMarket } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, MORPHO_CORE_MARKETS, normalizeAddress } from './contracts.ts';
import { computeMorphoOraclePrice, roundNum, type MorphoMarketMetrics } from './model.ts';
import type { FetchImpl, OnchainMorphoCoreState } from './rpc.ts';

const MORPHO_TIMEOUT_MS = 12_000;

export interface MorphoSpotPrices {
  rpcPriceAt?: number;
  apxSpotMid: number | null;
  apyInApxMid: number | null;
  apyImpliedUsd: number | null;
}

export interface MorphoFetchOutcome {
  ok: boolean;
  markets: MorphoMarketMetrics[];
  error: string | null;
  detail: string;
  /** Morpho REST API 本轮是否读完两个方向的有效市场与状态。部分结果仍可与链上核心池合并。 */
  discoveryComplete?: boolean;
  discoveryError?: string | null;
}

export interface ApyxMorphoClient {
  fetchMarkets(
    onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
    spots: MorphoSpotPrices,
    signal?: AbortSignal,
    onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
    options?: { bypassEmptyCache?: boolean },
  ): Promise<MorphoFetchOutcome>;
}

export interface ApyxMorphoOptions {
  baseUrl?: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
  timeoutMs?: number;
  pageSize?: number;
  maxPages?: number;
  concurrency?: number;
  log?: (line: string) => void;
}

function oracleVsSpotPct(collateralAddr: string, loanAddr: string, oraclePrice: number | null, spots: MorphoSpotPrices): number | null {
  if (oraclePrice === null || oraclePrice <= 0) return null;
  const col = normalizeAddress(collateralAddr);
  const loan = normalizeAddress(loanAddr);
  const apy = normalizeAddress(APYX_CONTRACTS.apyUsd);
  const apx = normalizeAddress(APYX_CONTRACTS.apxUsd);
  const usdc = normalizeAddress(APYX_CONTRACTS.usdc);
  let spot: number | null = null;
  if (col === apy && loan === usdc) spot = spots.apyImpliedUsd;
  else if (col === apy && loan === apx) spot = spots.apyInApxMid;
  else if (col === apx && loan === usdc) spot = spots.apxSpotMid;
  if (spot === null || spot <= 0) return null;
  return roundNum(((oraclePrice - spot) / spot) * 100, 2);
}

const CORE_ORDER = new Map<string, number>(MORPHO_CORE_MARKETS.map((m, i) => [m.marketId.toLowerCase(), i]));

// REST 独立价格优先。缺价时从原始数量折算，避免使用已为页面展示舍入的资产数量。
function rpcValuation(item: MorphoRestMarketItem, spots: MorphoSpotPrices) {
  const { supplyAssetsRaw: supply, borrowAssetsRaw: borrow, loanDecimals } = item;
  if (item.supplyUsd !== null || supply === null || borrow === null || loanDecimals === null) return;
  const loan = normalizeAddress(item.loanAddress);
  const price = loan === normalizeAddress(APYX_CONTRACTS.apxUsd) ? spots.apxSpotMid
    : loan === normalizeAddress(APYX_CONTRACTS.apyUsd) ? spots.apyImpliedUsd : null;
  if (price === null || !Number.isFinite(price) || price <= 0) return;
  const usd = (raw: bigint) => roundNum(scaleBigInt(raw, loanDecimals, 8) * price, 2);
  return {
    rpcPriceAt: spots.rpcPriceAt,
    supplyUsd: usd(supply),
    borrowUsd: usd(borrow),
    liquidityUsd: usd(supply > borrow ? supply - borrow : 0n),
  };
}

function mapRestMarket(item: MorphoRestMarketItem, spots: MorphoSpotPrices): MorphoMarketMetrics {
  return {
    marketId: item.marketId,
    label: `${item.collateralSymbol} / ${item.loanSymbol}`,
    source: 'rest',
    listed: item.listed,
    collateralSymbol: item.collateralSymbol,
    collateralAddress: item.collateralAddress,
    loanSymbol: item.loanSymbol,
    loanAddress: item.loanAddress,
    lltv: item.lltv ?? 0,
    // Morpho REST /state 不提供预言机喂价；核心两池预言机价由链上 Multicall3 Oracle.price() 直接读取。
    oraclePrice: null,
    oracleVsSpotPct: null,
    supplyAssets: item.supplyAssets,
    borrowAssets: item.borrowAssets,
    liquidityAssets: item.liquidityAssets,
    supplyUsd: item.supplyUsd,
    borrowUsd: item.borrowUsd,
    liquidityUsd: item.liquidityUsd,
    ...rpcValuation(item, spots),
    utilization: item.utilization,
    borrowApy: item.borrowApy,
    borrowApySource: item.borrowApy !== null ? 'rest' : null,
    supplyApy: item.supplyApy,
    borrowRatePerSecondRaw: item.borrowRatePerSecondRaw,
    rateAtTargetRaw: item.rateAtTargetRaw,
    lastUpdate: item.lastUpdate,
    feeRaw: item.feeRaw,
  };
}

export function buildOnchainMorphoFallback(
  onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
  spots: MorphoSpotPrices,
  onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
): MorphoMarketMetrics[] {
  const out: MorphoMarketMetrics[] = [];
  for (const meta of MORPHO_CORE_MARKETS) {
    const idLower = meta.marketId.toLowerCase();
    const detail = onchainDetails?.get(idLower);
    const raw = detail?.market ?? onchainCore.get(idLower);
    if (!raw) continue;
    const supplyAssets = roundNum(scaleBigInt(raw.totalSupplyAssets, meta.loanDecimals, 4), 2);
    const borrowAssets = roundNum(scaleBigInt(raw.totalBorrowAssets, meta.loanDecimals, 4), 2);
    const liqRaw = raw.totalSupplyAssets > raw.totalBorrowAssets ? raw.totalSupplyAssets - raw.totalBorrowAssets : 0n;
    const liquidityAssets = roundNum(scaleBigInt(liqRaw, meta.loanDecimals, 4), 2);
    const utilization = raw.totalSupplyAssets > 0n
      ? roundNum(Math.min(1, Number((raw.totalBorrowAssets * 100_000n) / raw.totalSupplyAssets) / 100_000), 5)
      : 0;
    const loanUsdRate = normalizeAddress(meta.loanAddress) === normalizeAddress(APYX_CONTRACTS.usdc)
      ? 1
      : (normalizeAddress(meta.loanAddress) === normalizeAddress(APYX_CONTRACTS.apxUsd) ? spots.apxSpotMid : null);
    const oraclePriceRaw = detail?.oraclePriceRaw ?? null;
    const oraclePrice = computeMorphoOraclePrice(oraclePriceRaw, meta.loanDecimals, meta.collateralDecimals);
    const borrowApy = detail?.borrowApy !== null && detail?.borrowApy !== undefined ? roundNum(detail.borrowApy, 5) : null;
    const supplyApy = detail?.supplyApy !== null && detail?.supplyApy !== undefined ? roundNum(detail.supplyApy, 5) : null;
    const hasOnchainIrm = borrowApy !== null;
    out.push({
      marketId: idLower,
      label: meta.label,
      source: hasOnchainIrm ? 'onchain_irm' : 'onchain_fallback',
      listed: true,
      collateralSymbol: meta.collateralSymbol,
      collateralAddress: meta.collateralAddress,
      loanSymbol: meta.loanSymbol,
      loanAddress: meta.loanAddress,
      lltv: meta.lltv,
      oraclePrice,
      oracleVsSpotPct: oracleVsSpotPct(meta.collateralAddress, meta.loanAddress, oraclePrice, spots),
      supplyAssets,
      borrowAssets,
      liquidityAssets,
      supplyUsd: supplyAssets !== null && loanUsdRate !== null ? roundNum(supplyAssets * loanUsdRate, 2) : null,
      borrowUsd: borrowAssets !== null && loanUsdRate !== null ? roundNum(borrowAssets * loanUsdRate, 2) : null,
      liquidityUsd: liquidityAssets !== null && loanUsdRate !== null ? roundNum(liquidityAssets * loanUsdRate, 2) : null,
      rpcPriceAt: loanUsdRate !== null && normalizeAddress(meta.loanAddress) === normalizeAddress(APYX_CONTRACTS.apxUsd)
        ? spots.rpcPriceAt : undefined,
      utilization,
      borrowApy,
      borrowApySource: hasOnchainIrm ? 'onchain_irm' : null,
      supplyApy,
      borrowRatePerSecondRaw: detail?.borrowRatePerSecondRaw !== null && detail?.borrowRatePerSecondRaw !== undefined
        ? detail.borrowRatePerSecondRaw.toString()
        : null,
      rateAtTargetRaw: detail?.rateAtTargetRaw !== null && detail?.rateAtTargetRaw !== undefined
        ? detail.rateAtTargetRaw.toString()
        : null,
      oraclePriceRaw: oraclePriceRaw !== null ? oraclePriceRaw.toString() : null,
      lastUpdate: raw.lastUpdate > 0n ? Number(raw.lastUpdate) * 1_000 : null,
      feeRaw: raw.fee.toString(),
    });
  }
  return out;
}

export function mergeMorphoMarkets(
  restMarkets: readonly MorphoMarketMetrics[],
  onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
  spots: MorphoSpotPrices,
  onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
): MorphoMarketMetrics[] {
  const byId = new Map<string, MorphoMarketMetrics>();
  for (const m of restMarkets) {
    const isCore = CORE_ORDER.has(m.marketId);
    const emptyUnlisted = !isCore
      && m.listed === false
      && (m.supplyUsd ?? 0) < 1
      && m.supplyAssets !== null
      && m.supplyAssets <= 0
      && (m.borrowAssets ?? 0) <= 0;
    if (!emptyUnlisted) byId.set(m.marketId, m);
  }
  for (const oc of buildOnchainMorphoFallback(onchainCore, spots, onchainDetails)) {
    const restItem = byId.get(oc.marketId);
    if (!restItem) {
      byId.set(oc.marketId, oc);
      continue;
    }
    if (oc.source === 'onchain_irm') {
      // 核心池以同块链上 Multicall3 + AdaptiveCurveIrm 为主口径，REST 仅作元数据/缺值补充
      const mergedOracle = oc.oraclePrice ?? restItem.oraclePrice;
      const mergedOracleDev = oc.oraclePrice !== null ? oc.oracleVsSpotPct : restItem.oracleVsSpotPct;
      byId.set(oc.marketId, {
        ...oc,
        listed: restItem.listed ?? oc.listed,
        oraclePrice: mergedOracle,
        oracleVsSpotPct: mergedOracleDev,
        supplyUsd: oc.supplyUsd ?? restItem.supplyUsd,
        borrowUsd: oc.borrowUsd ?? restItem.borrowUsd,
        liquidityUsd: oc.liquidityUsd ?? restItem.liquidityUsd,
        rpcPriceAt: oc.supplyUsd !== null ? oc.rpcPriceAt : restItem.rpcPriceAt,
        supplyApy: oc.supplyApy ?? restItem.supplyApy,
      });
    } else {
      // 无链上 IRM 明细（纯 market 兜底）时：若 REST /state 未加载出余额与利率，保留链上兜底数值，不以 null 覆写
      if (restItem.supplyAssets === null && restItem.borrowApy === null) {
        byId.set(oc.marketId, {
          ...oc,
          listed: restItem.listed ?? oc.listed,
        });
      } else {
        // REST 读到有效状态时保留 REST 利率，同时在 REST 缺值时用链上余额/预言机/元字段补齐
        const mergedOracle = oc.oraclePrice ?? restItem.oraclePrice;
        const mergedOracleDev = oc.oraclePrice !== null ? oc.oracleVsSpotPct : restItem.oracleVsSpotPct;
        byId.set(oc.marketId, {
          ...restItem,
          listed: restItem.listed ?? oc.listed,
          oraclePrice: mergedOracle,
          oracleVsSpotPct: mergedOracleDev,
          supplyAssets: restItem.supplyAssets ?? oc.supplyAssets,
          borrowAssets: restItem.borrowAssets ?? oc.borrowAssets,
          liquidityAssets: restItem.liquidityAssets ?? oc.liquidityAssets,
          supplyUsd: restItem.supplyUsd ?? oc.supplyUsd,
          borrowUsd: restItem.borrowUsd ?? oc.borrowUsd,
          liquidityUsd: restItem.liquidityUsd ?? oc.liquidityUsd,
          rpcPriceAt: restItem.supplyUsd !== null ? restItem.rpcPriceAt : oc.rpcPriceAt,
          utilization: restItem.utilization ?? oc.utilization,
          oraclePriceRaw: oc.oraclePriceRaw ?? restItem.oraclePriceRaw ?? null,
          lastUpdate: oc.lastUpdate ?? restItem.lastUpdate ?? null,
          feeRaw: oc.feeRaw ?? restItem.feeRaw ?? null,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => {
    const ca = CORE_ORDER.get(a.marketId) ?? 999;
    const cb = CORE_ORDER.get(b.marketId) ?? 999;
    if (ca !== cb) return ca - cb;
    return (b.supplyUsd ?? 0) - (a.supplyUsd ?? 0);
  });
}

export function describeMorphoOnchainSources(markets: readonly MorphoMarketMetrics[]): string {
  if (markets.every(m => m.source === 'onchain_irm')) return '链上 IRM 直读';
  return markets.some(m => m.source === 'onchain_irm') ? '链上核心池' : '链上核心池兜底';
}

function morphoOutcome(markets: MorphoMarketMetrics[], discoveryError: string | null): MorphoFetchOutcome {
  const hasIrm = markets.some(m => m.source === 'onchain_irm');
  const onchainOnly = discoveryError !== null && markets.length > 0 && markets.every(m => m.source !== 'rest');
  const source = onchainOnly ? describeMorphoOnchainSources(markets) : (hasIrm ? '链上 IRM + Morpho API' : 'Morpho API');
  let detail = `${source} ${markets.length} 池`;
  let error = hasIrm ? null : discoveryError;
  if (discoveryError !== null) {
    detail = `${markets.length ? detail + '，' : ''}市场发现不完整（${discoveryError}）`;
    if (error && onchainOnly) error += '，已降级为链上核心市场';
  }
  return {
    ok: discoveryError === null || markets.length > 0,
    markets,
    detail,
    error,
    discoveryComplete: discoveryError === null,
    discoveryError,
  };
}

export function createApyxMorphoClient(options: ApyxMorphoOptions = {}): ApyxMorphoClient {
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const restClient = createMorphoRestClient({
    baseUrl: options.baseUrl ?? MORPHO_REST_API_BASE,
    chainId: 1,
    fetchImpl: options.fetchImpl,
    now,
    timeoutMs: options.timeoutMs ?? MORPHO_TIMEOUT_MS,
    pageSize: options.pageSize,
    maxPages: options.maxPages,
    concurrency: options.concurrency,
    skipEmptyUnlistedCache: true,
    knownTokens: [
      { address: APYX_CONTRACTS.apxUsd, symbol: 'apxUSD', decimals: APYX_DECIMALS.apxUsd },
      { address: APYX_CONTRACTS.apyUsd, symbol: 'apyUSD', decimals: APYX_DECIMALS.apyUsd },
      { address: APYX_CONTRACTS.usdc, symbol: 'USDC', decimals: APYX_DECIMALS.usdc },
    ],
    log,
  });

  const coreMarketIds = new Set<string>(MORPHO_CORE_MARKETS.map(m => m.marketId.toLowerCase()));
  const apyxAddrs = [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd] as const;

  return {
    async fetchMarkets(
      onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
      spots: MorphoSpotPrices,
      signal?: AbortSignal,
      onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
      fetchOptions?: { bypassEmptyCache?: boolean },
    ): Promise<MorphoFetchOutcome> {
      const skipStateMarketIds = new Set<string>();
      for (const meta of MORPHO_CORE_MARKETS) {
        const idLower = meta.marketId.toLowerCase();
        const detail = onchainDetails?.get(idLower);
        if (detail && detail.borrowApy !== null && detail.borrowApy !== undefined) {
          skipStateMarketIds.add(idLower);
        }
      }

      const fallbackTokenUsdPrices = new Map<string, number>([
        [normalizeAddress(APYX_CONTRACTS.usdc), 1],
      ]);

      try {
        const restRes = await restClient.discoverMarkets({
          collateralAddresses: apyxAddrs,
          loanAddresses: apyxAddrs,
          skipStateMarketIds,
          coreMarketIds,
          bypassEmptyCache: fetchOptions?.bypassEmptyCache,
          fallbackTokenUsdPrices,
          signal,
        });
        if (restRes.inCooldown) {
          return morphoOutcome(buildOnchainMorphoFallback(onchainCore, spots, onchainDetails), 'Morpho REST API 冷却中');
        }
        const parsed: MorphoMarketMetrics[] = [];
        for (const item of restRes.markets) {
          if (item.skippedEmptyUnlisted) continue;
          parsed.push(mapRestMarket(item, spots));
        }
        const merged = mergeMorphoMarkets(parsed, onchainCore, spots, onchainDetails);
        return morphoOutcome(merged, restRes.complete ? null : (restRes.error ?? 'Morpho REST API 暂不可用'));
      } catch (error) {
        if (signal?.aborted) throw error;
        return morphoOutcome(buildOnchainMorphoFallback(onchainCore, spots, onchainDetails), formatMorphoRestError(error));
      }
    },
  };
}
