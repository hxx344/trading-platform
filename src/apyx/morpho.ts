// Morpho Blue 市场采集与链上 IRM 主供数归并（docs/apyx.md，P1-12）。
// 核心两池优先采信同块 Multicall3 直读的 Morpho.market + AdaptiveCurveIrm.borrowRateView + Oracle.price；
// Morpho 公开 GraphQL API 降级为可选增强（发现高 TVL 新市场与补充元数据），任何 GraphQL 失败/超时/退场均无缝供数、绝不阻断实盘。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { parseRawBigInt, scaleBigInt, type MorphoOnchainMarket } from './abi.ts';
import { APYX_CONTRACTS, MORPHO_CORE_MARKETS, MORPHO_GRAPHQL_URL, normalizeAddress } from './contracts.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import { computeMorphoOraclePrice, roundNum, type MorphoMarketMetrics } from './model.ts';
import type { FetchImpl, OnchainMorphoCoreState } from './rpc.ts';

const MAX_MORPHO_BYTES = 2 * 1024 * 1024;
const MORPHO_TIMEOUT_MS = 8_000;
const RATE_LIMIT_COOLDOWN_MS = 45_000;
const ERROR_COOLDOWN_MS = 30_000;

const MORPHO_QUERY = `
query ApyxMorphoMarkets($addrs: [String!]!) {
  byCollateral: markets(first: 50, where: { chainId_in: [1], collateralAssetAddress_in: $addrs }) {
    items {
      marketId
      listed
      lltv
      collateralAsset { address symbol decimals }
      loanAsset { address symbol decimals }
      state {
        supplyAssets
        borrowAssets
        liquidityAssets
        supplyAssetsUsd
        borrowAssetsUsd
        liquidityAssetsUsd
        utilization
        supplyApy
        borrowApy
        price
      }
    }
  }
  byLoan: markets(first: 50, where: { chainId_in: [1], loanAssetAddress_in: $addrs }) {
    items {
      marketId
      listed
      lltv
      collateralAsset { address symbol decimals }
      loanAsset { address symbol decimals }
      state {
        supplyAssets
        borrowAssets
        liquidityAssets
        supplyAssetsUsd
        borrowAssetsUsd
        liquidityAssetsUsd
        utilization
        supplyApy
        borrowApy
        price
      }
    }
  }
}`.trim();

export interface MorphoSpotPrices {
  apxSpotMid: number | null;
  apyInApxMid: number | null;
  apyImpliedUsd: number | null;
}

export interface MorphoFetchOutcome {
  ok: boolean;
  markets: MorphoMarketMetrics[];
  error: string | null;
  detail: string;
  /** 可选增强 GraphQL 本轮是否成功（失败时核心池仍由链上 IRM 无缝供数且 ok=true）。 */
  graphqlOk?: boolean;
  graphqlError?: string | null;
}

export interface ApyxMorphoClient {
  fetchMarkets(
    onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
    spots: MorphoSpotPrices,
    signal?: AbortSignal,
    onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
  ): Promise<MorphoFetchOutcome>;
}

export interface ApyxMorphoOptions {
  url?: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
  timeoutMs?: number;
  log?: (line: string) => void;
}

interface RawGraphqlMarket {
  marketId?: unknown;
  listed?: unknown;
  lltv?: unknown;
  collateralAsset?: { address?: unknown; symbol?: unknown; decimals?: unknown } | null;
  loanAsset?: { address?: unknown; symbol?: unknown; decimals?: unknown } | null;
  state?: {
    supplyAssets?: unknown;
    borrowAssets?: unknown;
    liquidityAssets?: unknown;
    supplyAssetsUsd?: unknown;
    borrowAssetsUsd?: unknown;
    liquidityAssetsUsd?: unknown;
    utilization?: unknown;
    supplyApy?: unknown;
    borrowApy?: unknown;
    price?: unknown;
  } | null;
}

function finiteNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseLltv(raw: unknown): number {
  const bi = parseRawBigInt(raw);
  if (bi !== null && bi > 1n) {
    return roundNum(scaleBigInt(bi, 18, 4), 4) ?? 0;
  }
  const n = finiteNum(raw);
  if (n !== null && n > 0 && n <= 1) return roundNum(n, 4) ?? 0;
  return 0;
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

function parseGraphqlMarket(item: RawGraphqlMarket, spots: MorphoSpotPrices): MorphoMarketMetrics | null {
  if (typeof item.marketId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(item.marketId)) return null;
  const marketId = item.marketId.toLowerCase();
  const col = item.collateralAsset;
  const loan = item.loanAsset;
  if (!col || !loan || typeof col.address !== 'string' || typeof loan.address !== 'string') return null;
  const colDec = col.decimals === undefined || col.decimals === null
    ? 18
    : (typeof col.decimals === 'number' && Number.isInteger(col.decimals) ? col.decimals : NaN);
  const loanDec = loan.decimals === undefined || loan.decimals === null
    ? 18
    : (typeof loan.decimals === 'number' && Number.isInteger(loan.decimals) ? loan.decimals : NaN);
  if (!Number.isInteger(colDec) || colDec < 0 || colDec > 48 || !Number.isInteger(loanDec) || loanDec < 0 || loanDec > 48) {
    return null;
  }
  const colSymbol = typeof col.symbol === 'string' && col.symbol.trim() ? col.symbol.trim() : 'UNKNOWN';
  const loanSymbol = typeof loan.symbol === 'string' && loan.symbol.trim() ? loan.symbol.trim() : 'UNKNOWN';

  const st = item.state;
  const rawSupply = parseRawBigInt(st?.supplyAssets);
  const rawBorrow = parseRawBigInt(st?.borrowAssets);
  const rawLiq = parseRawBigInt(st?.liquidityAssets);
  const supplyAssets = rawSupply !== null ? roundNum(scaleBigInt(rawSupply, loanDec, 4), 2) : null;
  const borrowAssets = rawBorrow !== null ? roundNum(scaleBigInt(rawBorrow, loanDec, 4), 2) : null;
  const liquidityAssets = rawLiq !== null
    ? roundNum(scaleBigInt(rawLiq, loanDec, 4), 2)
    : (supplyAssets !== null && borrowAssets !== null ? roundNum(Math.max(0, supplyAssets - borrowAssets), 2) : null);

  const supplyUsd = roundNum(finiteNum(st?.supplyAssetsUsd), 2);
  const borrowUsd = roundNum(finiteNum(st?.borrowAssetsUsd), 2);
  const liquidityUsd = roundNum(finiteNum(st?.liquidityAssetsUsd), 2);
  const utilRaw = finiteNum(st?.utilization);
  const utilization = utilRaw !== null
    ? roundNum(Math.max(0, Math.min(1, utilRaw)), 5)
    : (supplyAssets !== null && supplyAssets > 0 && borrowAssets !== null ? roundNum(Math.min(1, borrowAssets / supplyAssets), 5) : null);

  const oraclePrice = computeMorphoOraclePrice(parseRawBigInt(st?.price), loanDec, colDec);
  const listed = typeof item.listed === 'boolean' ? item.listed : null;
  const borrowApy = roundNum(finiteNum(st?.borrowApy), 5);

  return {
    marketId,
    label: `${colSymbol} / ${loanSymbol}`,
    source: 'graphql',
    listed,
    collateralSymbol: colSymbol,
    collateralAddress: col.address,
    loanSymbol,
    loanAddress: loan.address,
    lltv: parseLltv(item.lltv),
    oraclePrice,
    oracleVsSpotPct: oracleVsSpotPct(col.address, loan.address, oraclePrice, spots),
    supplyAssets,
    borrowAssets,
    liquidityAssets,
    supplyUsd,
    borrowUsd,
    liquidityUsd,
    utilization,
    borrowApy,
    borrowApySource: borrowApy !== null ? 'graphql' : null,
    supplyApy: roundNum(finiteNum(st?.supplyApy), 5),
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
  graphqlMarkets: readonly MorphoMarketMetrics[],
  onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
  spots: MorphoSpotPrices,
  onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
): MorphoMarketMetrics[] {
  const byId = new Map<string, MorphoMarketMetrics>();
  for (const m of graphqlMarkets) {
    const isCore = CORE_ORDER.has(m.marketId);
    const emptyUnlisted = !isCore && m.listed === false && (m.supplyUsd ?? 0) < 1 && (m.supplyAssets ?? 0) <= 0;
    if (!emptyUnlisted) byId.set(m.marketId, m);
  }
  for (const oc of buildOnchainMorphoFallback(onchainCore, spots, onchainDetails)) {
    const gql = byId.get(oc.marketId);
    if (!gql) {
      byId.set(oc.marketId, oc);
      continue;
    }
    if (oc.source === 'onchain_irm') {
      // 核心池以同块链上 Multicall3 + AdaptiveCurveIrm 为主口径，GraphQL 仅作元数据/缺值补充
      const mergedOracle = oc.oraclePrice ?? gql.oraclePrice;
      const mergedOracleDev = oc.oraclePrice !== null ? oc.oracleVsSpotPct : gql.oracleVsSpotPct;
      byId.set(oc.marketId, {
        ...oc,
        listed: gql.listed ?? oc.listed,
        oraclePrice: mergedOracle,
        oracleVsSpotPct: mergedOracleDev,
        supplyUsd: oc.supplyUsd ?? gql.supplyUsd,
        borrowUsd: oc.borrowUsd ?? gql.borrowUsd,
        liquidityUsd: oc.liquidityUsd ?? gql.liquidityUsd,
        supplyApy: oc.supplyApy ?? gql.supplyApy,
      });
    } else {
      // 无链上 IRM 明细（旧版调用/纯 market 兜底）时保留 GraphQL 利率并补齐链上元字段
      byId.set(oc.marketId, {
        ...gql,
        lastUpdate: oc.lastUpdate ?? gql.lastUpdate ?? null,
        feeRaw: oc.feeRaw ?? gql.feeRaw ?? null,
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    const ca = CORE_ORDER.get(a.marketId) ?? 999;
    const cb = CORE_ORDER.get(b.marketId) ?? 999;
    if (ca !== cb) return ca - cb;
    return (b.supplyUsd ?? 0) - (a.supplyUsd ?? 0);
  });
}

function formatMorphoError(error: unknown): string {
  if (error instanceof ExchangeResponseError) {
    if (error.code === 'response_limit') return 'Morpho GraphQL 响应超过限制';
    if (error.code === 'invalid_data') return 'Morpho GraphQL 响应格式无效';
    return 'Morpho GraphQL 读取超时';
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'Morpho GraphQL 请求超时';
    if (/[\u4e00-\u9fff]/.test(error.message)) return error.message;
  }
  return 'Morpho GraphQL 暂不可用';
}

export function createApyxMorphoClient(options: ApyxMorphoOptions = {}): ApyxMorphoClient {
  const url = options.url ?? MORPHO_GRAPHQL_URL;
  const fetchImpl = createKeepAliveFetch(options.fetchImpl);
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? MORPHO_TIMEOUT_MS;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  let cooldownUntil = 0;

  function onchainOnlyOutcome(
    fallback: MorphoMarketMetrics[],
    graphqlReason: string,
    detailPrefix: string,
  ): MorphoFetchOutcome {
    const hasOnchainIrm = fallback.some(m => m.source === 'onchain_irm');
    if (hasOnchainIrm) {
      // 链上 Multicall3 + AdaptiveCurveIrm 完整供数：GraphQL 仅作可选增强，故障/下线不标记异常也不阻断实盘
      return {
        ok: true,
        markets: fallback,
        error: null,
        detail: `链上 IRM 直读 ${fallback.length} 池（GraphQL ${detailPrefix}）`,
        graphqlOk: false,
        graphqlError: graphqlReason,
      };
    }
    return {
      ok: fallback.length > 0,
      markets: fallback,
      error: fallback.length > 0 ? `${graphqlReason}，已降级为链上核心市场` : graphqlReason,
      detail: fallback.length > 0 ? `链上核心池兜底（GraphQL ${detailPrefix}）` : graphqlReason,
      graphqlOk: false,
      graphqlError: graphqlReason,
    };
  }

  return {
    async fetchMarkets(
      onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
      spots: MorphoSpotPrices,
      signal?: AbortSignal,
      onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
    ): Promise<MorphoFetchOutcome> {
      const fallback = buildOnchainMorphoFallback(onchainCore, spots, onchainDetails);
      if (now() < cooldownUntil) {
        return onchainOnlyOutcome(fallback, 'Morpho GraphQL 冷却中', '冷却');
      }
      const reqSignal = anySignal([signal], timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            query: MORPHO_QUERY,
            variables: { addrs: [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd] },
          }),
          redirect: 'error',
          signal: reqSignal,
        });
        if (!response.ok) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          const retryRaw = Number(response.headers.get('retry-after') ?? '');
          const cd = response.status === 429
            ? (Number.isFinite(retryRaw) && retryRaw > 0 ? Math.min(120_000, Math.max(5_000, retryRaw * 1_000)) : RATE_LIMIT_COOLDOWN_MS)
            : ERROR_COOLDOWN_MS;
          cooldownUntil = now() + cd;
          const msg = response.status === 429 ? 'Morpho GraphQL 限流（HTTP 429）' : `Morpho GraphQL HTTP ${response.status}`;
          return onchainOnlyOutcome(fallback, msg, `HTTP ${response.status}`);
        }
        const payload = await readJsonResponse(response, { maxBytes: MAX_MORPHO_BYTES, signal: reqSignal }) as {
          data?: {
            byCollateral?: { items?: RawGraphqlMarket[] };
            byLoan?: { items?: RawGraphqlMarket[] };
          };
          errors?: { message?: string }[];
        };
        const rawItems = [
          ...(Array.isArray(payload?.data?.byCollateral?.items) ? payload.data.byCollateral.items : []),
          ...(Array.isArray(payload?.data?.byLoan?.items) ? payload.data.byLoan.items : []),
        ];
        if (rawItems.length === 0 && Array.isArray(payload?.errors) && payload.errors.length > 0) {
          cooldownUntil = now() + ERROR_COOLDOWN_MS;
          return onchainOnlyOutcome(fallback, 'Morpho GraphQL 查询异常', '异常');
        }
        const parsed: MorphoMarketMetrics[] = [];
        for (const item of rawItems) {
          try {
            const m = parseGraphqlMarket(item, spots);
            if (m) parsed.push(m);
          } catch (itemError) {
            const idLabel = typeof item?.marketId === 'string' ? item.marketId.slice(0, 18) : 'unknown';
            log(`apyx-morpho: 跳过单条异常 GraphQL 市场（${idLabel}）：${itemError instanceof Error ? itemError.message.slice(0, 120) : String(itemError)}`);
          }
        }
        const merged = mergeMorphoMarkets(parsed, onchainCore, spots, onchainDetails);
        const hasOnchainIrm = merged.some(m => m.source === 'onchain_irm');
        cooldownUntil = 0;
        return {
          ok: true,
          markets: merged,
          error: null,
          detail: hasOnchainIrm ? `链上 IRM + GraphQL ${merged.length} 池` : `GraphQL ${merged.length} 池`,
          graphqlOk: true,
          graphqlError: null,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        cooldownUntil = now() + ERROR_COOLDOWN_MS;
        const msg = formatMorphoError(error);
        return onchainOnlyOutcome(fallback, msg, '暂不可用');
      }
    },
  };
}
