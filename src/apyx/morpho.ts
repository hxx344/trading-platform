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
const MORPHO_PAGE_SIZE = 50;
const MAX_MORPHO_PAGES = 4;
const RATE_LIMIT_COOLDOWN_MS = 45_000;
const ERROR_COOLDOWN_MS = 30_000;

const MORPHO_QUERY = `
query ApyxMorphoMarkets($addrs: [String!]!, $first: Int!, $skip: Int!) {
  byCollateral: markets(first: $first, skip: $skip, orderBy: UniqueKey, orderDirection: Asc, where: { chainId_in: [1], collateralAssetAddress_in: $addrs }) {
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
  byLoan: markets(first: $first, skip: $skip, orderBy: UniqueKey, orderDirection: Asc, where: { chainId_in: [1], loanAssetAddress_in: $addrs }) {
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
  /** GraphQL 本轮是否读完两个方向的有效市场。部分结果仍可与链上核心池合并。 */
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

interface RawGraphqlPage {
  data?: { byCollateral?: { items?: RawGraphqlMarket[] }; byLoan?: { items?: RawGraphqlMarket[] } };
  errors?: unknown;
}

function appendGraphqlPage(
  payload: RawGraphqlPage | null,
  lastMarketIds: Partial<Record<'byCollateral' | 'byLoan', string>>,
  parsed: MorphoMarketMetrics[],
  spots: MorphoSpotPrices,
  log: (line: string) => void,
): { hasMore: boolean; error: string | null } {
  let error: string | null = null;
  if (payload?.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length > 0)) {
    error = 'Morpho GraphQL 查询异常';
  }
  let hasMore = false;
  for (const direction of ['byCollateral', 'byLoan'] as const) {
    const items = payload?.data?.[direction]?.items;
    if (!Array.isArray(items)) {
      error ??= 'Morpho GraphQL 缺少市场列表';
      continue;
    }
    hasMore ||= items.length >= MORPHO_PAGE_SIZE;
    if (items.length > MORPHO_PAGE_SIZE) error ??= 'Morpho GraphQL 返回条数超过分页大小';
    for (const item of items.slice(0, MORPHO_PAGE_SIZE)) {
      try {
        const market = parseGraphqlMarket(item, spots);
        if (market) {
          const previous = lastMarketIds[direction];
          if (previous && market.marketId <= previous) {
            error ??= 'Morpho GraphQL 同方向市场分页重复或倒序';
          } else {
            lastMarketIds[direction] = market.marketId;
          }
          parsed.push(market);
          continue;
        }
      } catch (itemError) {
        const idLabel = typeof item?.marketId === 'string' ? item.marketId.slice(0, 18) : 'unknown';
        log(`apyx-morpho: 跳过单条异常 GraphQL 市场（${idLabel}）：${itemError instanceof Error ? itemError.message.slice(0, 120) : String(itemError)}`);
      }
      error ??= 'Morpho GraphQL 含无效市场记录';
    }
  }
  return { hasMore, error };
}

export function describeMorphoOnchainSources(markets: readonly MorphoMarketMetrics[]): string {
  if (markets.every(m => m.source === 'onchain_irm')) return '链上 IRM 直读';
  return markets.some(m => m.source === 'onchain_irm') ? '链上核心池' : '链上核心池兜底';
}

function morphoOutcome(markets: MorphoMarketMetrics[], graphqlError: string | null): MorphoFetchOutcome {
  const hasIrm = markets.some(m => m.source === 'onchain_irm');
  const onchainOnly = graphqlError !== null && markets.length > 0 && markets.every(m => m.source !== 'graphql');
  const source = onchainOnly ? describeMorphoOnchainSources(markets) : (hasIrm ? '链上 IRM + GraphQL' : 'GraphQL');
  let detail = `${source} ${markets.length} 池`;
  let error = hasIrm ? null : graphqlError;
  if (graphqlError !== null) {
    detail = `${markets.length ? detail + '，' : ''}市场发现不完整（${graphqlError}）`;
    if (error && onchainOnly) error += '，已降级为链上核心市场';
  }
  return { ok: graphqlError === null || markets.length > 0, markets, detail, error, graphqlOk: graphqlError === null, graphqlError };
}

export function createApyxMorphoClient(options: ApyxMorphoOptions = {}): ApyxMorphoClient {
  const url = options.url ?? MORPHO_GRAPHQL_URL;
  const fetchImpl = createKeepAliveFetch(options.fetchImpl);
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? MORPHO_TIMEOUT_MS;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  let cooldownUntil = 0;

  return {
    async fetchMarkets(
      onchainCore: ReadonlyMap<string, MorphoOnchainMarket>,
      spots: MorphoSpotPrices,
      signal?: AbortSignal,
      onchainDetails?: ReadonlyMap<string, OnchainMorphoCoreState>,
    ): Promise<MorphoFetchOutcome> {
      if (now() < cooldownUntil) {
        return morphoOutcome(buildOnchainMorphoFallback(onchainCore, spots, onchainDetails), 'Morpho GraphQL 冷却中');
      }
      const reqSignal = anySignal([signal], timeoutMs);
      const parsed: MorphoMarketMetrics[] = [];
      const lastMarketIds: Partial<Record<'byCollateral' | 'byLoan', string>> = {};
      let graphqlError: string | null = null;
      let errorCooldownMs = ERROR_COOLDOWN_MS;
      try {
        for (let page = 0; page < MAX_MORPHO_PAGES; page++) {
          const response = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              query: MORPHO_QUERY,
              variables: { addrs: [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd], first: MORPHO_PAGE_SIZE, skip: page * MORPHO_PAGE_SIZE },
            }),
            redirect: 'error',
            signal: reqSignal,
          });
          if (!response.ok) {
            try { await response.body?.cancel(); } catch { /* ignore */ }
            if (response.status === 429) {
              const retry = Number(response.headers.get('retry-after'));
              errorCooldownMs = Number.isFinite(retry) && retry > 0
                ? Math.min(120_000, Math.max(5_000, retry * 1_000)) : RATE_LIMIT_COOLDOWN_MS;
              throw new Error('Morpho GraphQL 限流（HTTP 429）');
            }
            throw new Error(`Morpho GraphQL 请求失败（HTTP ${response.status}）`);
          }
          const payload = await readJsonResponse(response, { maxBytes: MAX_MORPHO_BYTES, signal: reqSignal }) as RawGraphqlPage | null;
          const pageResult = appendGraphqlPage(payload, lastMarketIds, parsed, spots, log);
          graphqlError ??= pageResult.error;
          if (!pageResult.hasMore) break;
          if (page + 1 === MAX_MORPHO_PAGES) {
            const limit = `Morpho GraphQL 达到每个方向 ${MAX_MORPHO_PAGES * MORPHO_PAGE_SIZE} 条的分页上限`;
            graphqlError = graphqlError ? `${graphqlError}，${limit}` : limit;
          }
        }
        if (graphqlError && parsed.length === 0) cooldownUntil = now() + errorCooldownMs;
      } catch (error) {
        if (signal?.aborted) throw error;
        cooldownUntil = now() + errorCooldownMs;
        graphqlError = formatMorphoError(error);
      }
      return morphoOutcome(mergeMorphoMarkets(parsed, onchainCore, spots, onchainDetails), graphqlError);
    },
  };
}
