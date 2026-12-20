// Morpho Blue 公开 REST Read API（https://api.morpho.org/v0）共享客户端（零外部运行时依赖）。
// 供 cap-yt 与 apyx 共用，替代将于 2027-01-31 退役的 blue-api.morpho.org/graphql：
// - GET /v0/blue/markets（游标分页 + listed=true 白名单流，遵循 L093 校验不前进与截断）；
// - GET /v0/blue/markets/{chainId}:{marketId}/state（复用 src/eth/morpho-irm.ts 离线复算 AdaptiveCurveIrm APY）；
// - GET /v0/tokens/{chainId}:{address} 与 /price（有界内存缓存 + 404/null 合法无价区分 + 单轮唯一去重）；
// - 单轮共享 anySignal 超时预算（L206）、有界并发、HTTP 429 队列短路与冷却。
import { anySignal } from '../any-signal.mjs';
import {
  borrowRatePerSecondToApy,
  computeAdaptiveCurveBorrowRatePerSecond,
  computeMorphoSupplyApy,
  parseRawBigInt,
  scaleBigInt,
  type MorphoOnchainMarket,
} from './morpho-irm.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { createKeepAliveFetch, type EthFetchImpl } from './http-pool.ts';

export const MORPHO_REST_API_BASE = 'https://api.morpho.org/v0';
export const MORPHO_ADAPTIVE_CURVE_IRM_MAINNET = '0x870ac11d48b15db9a138cf899d20f13f79ba00bc';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const WAD_18 = 1_000_000_000_000_000_000n;

const DEFAULT_CHAIN_ID = 1;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_ERROR_COOLDOWN_MS = 30_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 45_000;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 120_000;
const TOKEN_META_TTL_MS = 6 * 3_600_000;
const TOKEN_META_MAX_ENTRIES = 512;
const TOKEN_PRICE_TTL_MS = 60_000;
const TOKEN_NO_PRICE_TTL_MS = 300_000;
const TOKEN_PRICE_MAX_ENTRIES = 256;
const EMPTY_UNLISTED_TTL_MS = 300_000;
const EMPTY_UNLISTED_MAX_ENTRIES = 512;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_ITEM_BYTES = 256 * 1024;

const HEX_40_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_64_RE = /^0x[0-9a-fA-F]{64}$/;
const ETH_ADDR_SCRUB_RE = /0x[0-9a-fA-F]{40,}/g;
const URL_SCRUB_RE = /https?:\/\/[^\s"'<>]+/g;

export interface MorphoRestTokenSeed {
  address: string;
  symbol: string;
  decimals: number;
  name?: string;
}

export interface MorphoRestClientOptions {
  baseUrl?: string;
  chainId?: number;
  fetchImpl?: EthFetchImpl;
  now?: () => number;
  timeoutMs?: number;
  pageSize?: number;
  maxPages?: number;
  concurrency?: number;
  errorCooldownMs?: number;
  rateLimitCooldownMs?: number;
  knownTokens?: readonly MorphoRestTokenSeed[];
  /** 是否对非核心空未收录池缓存 5 分钟跳过 /state（apyx 开启，cap-yt 关闭）。 */
  skipEmptyUnlistedCache?: boolean;
  log?: (line: string) => void;
}

export interface MorphoRestMarketQuery {
  collateralAddresses?: readonly string[];
  loanAddresses?: readonly string[];
  /** 已有新鲜链上完整状态、可跳过 REST /state 与 /price 的 marketId（小写 0x64）。 */
  skipStateMarketIds?: ReadonlySet<string>;
  /** 核心池 ID 集合（小写 0x64；永不进入空未收录池跳过缓存）。 */
  coreMarketIds?: ReadonlySet<string>;
  /** 忽略空未收录池跳过缓存（如手动刷新）。 */
  bypassEmptyCache?: boolean;
  /** 代币在 REST /price 无报价或异常时的已知单价回退（地址小写 -> USD）。 */
  fallbackTokenUsdPrices?: ReadonlyMap<string, number>;
  signal?: AbortSignal;
}

export interface MorphoRestMarketItem {
  marketId: string;
  chainId: number;
  listed: boolean | null;
  collateralAddress: string;
  collateralSymbol: string;
  collateralDecimals: number | null;
  loanAddress: string;
  loanSymbol: string;
  loanDecimals: number | null;
  oracleAddress: string | null;
  irmAddress: string | null;
  lltv: number | null;
  stateLoaded: boolean;
  skippedForOnchainCore: boolean;
  skippedEmptyUnlisted: boolean;
  supplyAssetsRaw: bigint | null;
  borrowAssetsRaw: bigint | null;
  supplyAssets: number | null;
  borrowAssets: number | null;
  liquidityAssets: number | null;
  supplyUsd: number | null;
  borrowUsd: number | null;
  liquidityUsd: number | null;
  utilization: number | null;
  borrowApy: number | null;
  supplyApy: number | null;
  borrowRatePerSecondRaw: string | null;
  rateAtTargetRaw: string | null;
  lastUpdate: number | null;
  feeRaw: string | null;
}

export interface MorphoRestDiscoverResult {
  complete: boolean;
  error: string | null;
  inCooldown: boolean;
  markets: MorphoRestMarketItem[];
}

export interface MorphoRestClient {
  discoverMarkets(query: MorphoRestMarketQuery): Promise<MorphoRestDiscoverResult>;
  isInCooldown(at?: number): boolean;
}

interface RawMarketDescriptor {
  marketId: string;
  chainId: number;
  collateralAddress: string;
  loanAddress: string;
  oracleAddress: string | null;
  irmAddress: string | null;
  lltv: number;
}

interface ParsedMarketState {
  supplyAssetsRaw: bigint;
  borrowAssetsRaw: bigint;
  supplySharesRaw: bigint;
  borrowSharesRaw: bigint;
  feeRaw: bigint;
  lastAccrualTimestampSec: bigint;
  rateAtTargetRaw: bigint | null;
}

interface TokenMetaEntry {
  symbol: string;
  decimals: number;
  expiresAt: number;
  permanent?: boolean;
}

interface TokenPriceEntry {
  /** null 表示上游明确返回 404 或 price=null（合法无报价）。 */
  priceUsd: number | null;
  expiresAt: number;
}

class MorphoHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'MorphoHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function roundNum(value: number | null | undefined, digits: number): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundAssetAmount(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (value === 0) return 0;
  return roundNum(value, Math.abs(value) < 1 ? 6 : 2);
}

function finiteNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function sanitizeErrorText(text: string): string {
  return text
    .replace(ETH_ADDR_SCRUB_RE, '[address]')
    .replace(URL_SCRUB_RE, '[url]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 220);
}

export function formatMorphoRestError(error: unknown): string {
  if (error instanceof MorphoHttpError) {
    return sanitizeErrorText(error.message);
  }
  if (error instanceof ExchangeResponseError) {
    if (error.code === 'response_limit') return 'Morpho REST API 响应超过限制';
    if (error.code === 'invalid_data') return 'Morpho REST API 响应格式无效';
    return 'Morpho REST API 读取超时';
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'Morpho REST API 请求超时';
    if (/[\u4e00-\u9fff]/.test(error.message)) return sanitizeErrorText(error.message);
  }
  return 'Morpho REST API 暂不可用';
}

function parseRetryAfterMs(res: Response, nowMs: number): number | null {
  const raw = res.headers?.get('retry-after');
  if (!raw) return null;
  const trimmed = raw.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(sec * 1_000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(parsedDate - nowMs)));
  }
  return null;
}

function parseLltvWad(raw: unknown): number | null {
  const bi = parseRawBigInt(raw);
  if (bi !== null) {
    if (bi < 0n || bi > WAD_18) return null;
    if (bi === 0n) return 0;
    return roundNum(scaleBigInt(bi, 18, 4), 4);
  }
  const n = finiteNum(raw);
  if (n !== null && n >= 0 && n <= 1) return roundNum(n, 4);
  return null;
}

function normalizeAddresses(list: readonly string[] | undefined): string[] {
  if (!list || list.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!HEX_40_RE.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
}

function parseMarketDescriptor(raw: unknown, expectedChainId: number): RawMarketDescriptor | null {
  if (!isRecord(raw)) return null;
  if (raw.chain_id !== undefined && raw.chain_id !== expectedChainId) return null;
  if (typeof raw.market_id !== 'string' || !HEX_64_RE.test(raw.market_id)) return null;
  if (typeof raw.collateral_token !== 'string' || !HEX_40_RE.test(raw.collateral_token)) return null;
  if (typeof raw.loan_token !== 'string' || !HEX_40_RE.test(raw.loan_token)) return null;
  const lltv = parseLltvWad(raw.lltv_wad);
  if (lltv === null) return null;

  let oracleAddress: string | null = null;
  if (raw.oracle_address !== undefined && raw.oracle_address !== null) {
    if (typeof raw.oracle_address !== 'string' || !HEX_40_RE.test(raw.oracle_address)) return null;
    oracleAddress = raw.oracle_address.toLowerCase();
  }
  let irmAddress: string | null = null;
  if (raw.irm_address !== undefined && raw.irm_address !== null) {
    if (typeof raw.irm_address !== 'string' || !HEX_40_RE.test(raw.irm_address)) return null;
    irmAddress = raw.irm_address.toLowerCase();
  }

  return {
    marketId: raw.market_id.toLowerCase(),
    chainId: expectedChainId,
    collateralAddress: raw.collateral_token.toLowerCase(),
    loanAddress: raw.loan_token.toLowerCase(),
    oracleAddress,
    irmAddress,
    lltv,
  };
}

function parseMarketStatePayload(
  payload: unknown,
  expectedChainId: number,
  expectedMarketId: string,
): ParsedMarketState | null {
  if (!isRecord(payload) || !isRecord(payload.data)) return null;
  const d = payload.data;
  if (d.chain_id !== undefined && d.chain_id !== expectedChainId) return null;
  if (typeof d.market_id === 'string' && d.market_id.toLowerCase() !== expectedMarketId) return null;

  const supplyAssetsRaw = parseRawBigInt(d.total_supply_assets);
  const borrowAssetsRaw = parseRawBigInt(d.total_borrow_assets);
  const lastAccrualTimestampSec = parseRawBigInt(d.last_accrual_timestamp);
  if (supplyAssetsRaw === null || supplyAssetsRaw < 0n) return null;
  if (borrowAssetsRaw === null || borrowAssetsRaw < 0n) return null;
  if (lastAccrualTimestampSec === null || lastAccrualTimestampSec < 0n) return null;

  const supplySharesRaw = d.total_supply_shares === undefined || d.total_supply_shares === null
    ? 0n
    : parseRawBigInt(d.total_supply_shares);
  const borrowSharesRaw = d.total_borrow_shares === undefined || d.total_borrow_shares === null
    ? 0n
    : parseRawBigInt(d.total_borrow_shares);
  if (supplySharesRaw === null || supplySharesRaw < 0n) return null;
  if (borrowSharesRaw === null || borrowSharesRaw < 0n) return null;

  const feeRaw = d.fee_wad === undefined || d.fee_wad === null ? 0n : parseRawBigInt(d.fee_wad);
  if (feeRaw === null || feeRaw < 0n || feeRaw > WAD_18) return null;

  let rateAtTargetRaw: bigint | null = null;
  if (d.rate_at_target_per_second_wad !== undefined && d.rate_at_target_per_second_wad !== null) {
    const parsedRate = parseRawBigInt(d.rate_at_target_per_second_wad);
    if (parsedRate === null || parsedRate < 0n) return null;
    rateAtTargetRaw = parsedRate;
  }

  return {
    supplyAssetsRaw,
    borrowAssetsRaw,
    supplySharesRaw,
    borrowSharesRaw,
    feeRaw,
    lastAccrualTimestampSec,
    rateAtTargetRaw,
  };
}

function setBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  canEvict?: (value: V) => boolean,
): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= maxEntries) return;
  for (const [candidateKey, candidateVal] of map) {
    if (map.size <= maxEntries) break;
    if (candidateKey === key) continue;
    if (canEvict && !canEvict(candidateVal)) continue;
    map.delete(candidateKey);
  }
}

export function createMorphoRestClient(options: MorphoRestClientOptions = {}): MorphoRestClient {
  const baseUrl = (options.baseUrl ?? MORPHO_REST_API_BASE).replace(/\/+$/, '');
  const chainId = options.chainId ?? DEFAULT_CHAIN_ID;
  const fetchImpl = createKeepAliveFetch(options.fetchImpl);
  const now = options.now ?? Date.now;
  const timeoutMs = Math.max(500, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const pageSize = Math.max(1, Math.min(1000, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE)));
  const maxPages = Math.max(1, Math.min(20, Math.trunc(options.maxPages ?? DEFAULT_MAX_PAGES)));
  const concurrency = Math.max(1, Math.min(16, Math.trunc(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const errorCooldownMs = Math.max(1_000, Math.trunc(options.errorCooldownMs ?? DEFAULT_ERROR_COOLDOWN_MS));
  const rateLimitCooldownMs = Math.max(1_000, Math.trunc(options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS));
  const skipEmptyUnlistedCache = options.skipEmptyUnlistedCache ?? false;
  const log = options.log;

  const tokenMetaCache = new Map<string, TokenMetaEntry>();
  if (options.knownTokens) {
    for (const seed of options.knownTokens) {
      const addr = seed.address.trim().toLowerCase();
      if (!HEX_40_RE.test(addr)) continue;
      if (!Number.isInteger(seed.decimals) || seed.decimals < 0 || seed.decimals > 48) continue;
      const sym = seed.symbol.trim();
      if (!sym) continue;
      tokenMetaCache.set(addr, { symbol: sym, decimals: seed.decimals, expiresAt: Number.POSITIVE_INFINITY, permanent: true });
    }
  }
  const tokenPriceCache = new Map<string, TokenPriceEntry>();
  const emptyUnlistedUntil = new Map<string, number>();
  let cooldownUntil = 0;

  function getCachedTokenMeta(addr: string, tNow: number): TokenMetaEntry | null {
    const entry = tokenMetaCache.get(addr);
    if (!entry) return null;
    if (!entry.permanent && tNow >= entry.expiresAt) {
      tokenMetaCache.delete(addr);
      return null;
    }
    return entry;
  }

  function getCachedTokenPrice(addr: string, tNow: number): { hit: true; priceUsd: number | null } | { hit: false } {
    const entry = tokenPriceCache.get(addr);
    if (!entry) return { hit: false };
    if (tNow >= entry.expiresAt) {
      tokenPriceCache.delete(addr);
      return { hit: false };
    }
    return { hit: true, priceUsd: entry.priceUsd };
  }

  function buildMarketsUrl(
    direction: 'collateral' | 'loan',
    addresses: readonly string[],
    listedOnly: boolean,
    cursor: string | null,
  ): string {
    const params = new URLSearchParams();
    params.append('chain_id', String(chainId));
    if (direction === 'collateral') {
      if (addresses.length === 1) {
        params.append('collateral_token', addresses[0]!);
      } else {
        for (const addr of addresses) params.append('collateral_tokens', addr);
      }
    } else {
      for (const addr of addresses) params.append('loan_token', `${chainId}:${addr}`);
    }
    if (listedOnly) params.append('listed', 'true');
    params.append('limit', String(pageSize));
    if (cursor !== null) params.append('cursor', cursor);
    return `${baseUrl}/blue/markets?${params.toString()}`;
  }

  const roundRunner = {
    async execute(
      query: MorphoRestMarketQuery,
      collateralAddresses: readonly string[],
      loanAddresses: readonly string[],
      parentSignal: AbortSignal | undefined,
      rateLimitAbort: AbortController,
      roundSignal: AbortSignal,
    ): Promise<MorphoRestDiscoverResult> {
      const rateLimitState: { err: MorphoHttpError | null } = { err: null };
      let firstError: string | null = null;
      const recordError = (msg: string): void => {
        if (!firstError) firstError = msg;
      };

      const requestJson = async (url: string, maxBytes: number): Promise<unknown> => {
        if (parentSignal?.aborted) {
          throw parentSignal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        if (rateLimitState.err) throw rateLimitState.err;
        if (roundSignal.aborted) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: roundSignal,
        });
        if (!response.ok) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          if (response.status === 429) {
            const retryAfterMs = parseRetryAfterMs(response, now()) ?? rateLimitCooldownMs;
            const err = new MorphoHttpError(429, 'Morpho REST API 限流（HTTP 429）', retryAfterMs);
            cooldownUntil = Math.max(cooldownUntil, now() + retryAfterMs);
            firstError = err.message;
            if (!rateLimitState.err) {
              rateLimitState.err = err;
              rateLimitAbort.abort(err);
            }
            throw err;
          }
          throw new MorphoHttpError(response.status, `Morpho REST API 请求失败（HTTP ${response.status}）`);
        }
        return await readJsonResponse(response, { maxBytes, signal: roundSignal });
      };

      const runBounded = async <T>(items: readonly T[], worker: (item: T) => Promise<void>): Promise<void> => {
        if (items.length === 0) return;
        let idx = 0;
        const nWorkers = Math.min(concurrency, items.length);
        const runOne = async (): Promise<void> => {
          while (idx < items.length) {
            if (parentSignal?.aborted) {
              throw parentSignal.reason ?? new DOMException('Aborted', 'AbortError');
            }
            if (rateLimitState.err) return;
            if (roundSignal.aborted) {
              recordError('Morpho REST API 请求超时');
              return;
            }
            const current = items[idx++]!;
            await worker(current);
          }
        };
        await Promise.all(Array.from({ length: nWorkers }, () => runOne()));
      };

      const discoverStream = async (
        direction: 'collateral' | 'loan',
        addresses: readonly string[],
        listedOnly: boolean,
      ): Promise<{ items: RawMarketDescriptor[]; complete: boolean; error: string | null }> => {
        const items: RawMarketDescriptor[] = [];
        const seenIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | null = null;
        let streamError: string | null = null;
        const setStreamErr = (msg: string): void => {
          if (!streamError) streamError = msg;
        };

        try {
          for (let page = 0; page < maxPages; page++) {
            const url = buildMarketsUrl(direction, addresses, listedOnly, cursor);
            const payload = await requestJson(url, MAX_LIST_BYTES);
            if (!isRecord(payload) || !Array.isArray(payload.data)) {
              setStreamErr('Morpho REST API 缺少市场列表');
              break;
            }
            const rawList = payload.data;
            if (rawList.length > pageSize) {
              setStreamErr('Morpho REST API 返回条数超过分页大小');
            }
            const slice = rawList.slice(0, pageSize);
            let addedThisPage = 0;
            for (const row of slice) {
              const parsed = parseMarketDescriptor(row, chainId);
              if (!parsed) {
                setStreamErr('Morpho REST API 含无效市场记录');
                continue;
              }
              if (seenIds.has(parsed.marketId)) continue;
              seenIds.add(parsed.marketId);
              items.push(parsed);
              addedThisPage++;
            }
            if (slice.length > 0 && addedThisPage === 0) {
              setStreamErr('Morpho REST API 市场分页未前进');
              break;
            }
            const nextCursorRaw = payload.cursor;
            if (nextCursorRaw === null || nextCursorRaw === undefined) {
              break;
            }
            if (slice.length === 0) {
              setStreamErr('Morpho REST API 空分页携带后续游标');
              break;
            }
            if (typeof nextCursorRaw !== 'string' || !nextCursorRaw.trim()) {
              setStreamErr('Morpho REST API 分页游标格式无效');
              break;
            }
            if (seenCursors.has(nextCursorRaw)) {
              setStreamErr('Morpho REST API 分页游标重复未前进');
              break;
            }
            if (page + 1 === maxPages) {
              setStreamErr(`Morpho REST API 达到 ${maxPages * pageSize} 条分页上限`);
              break;
            }
            seenCursors.add(nextCursorRaw);
            cursor = nextCursorRaw;
          }
        } catch (error) {
          if (parentSignal?.aborted) throw error;
          setStreamErr(formatMorphoRestError(error));
        }

        return { items, complete: streamError === null, error: streamError };
      };

      // 1. 并发发现各方向的“全量”与“listed=true”白名单流
      const streamSpecs: Array<{ direction: 'collateral' | 'loan'; addresses: readonly string[]; listedOnly: boolean }> = [];
      if (collateralAddresses.length > 0) {
        streamSpecs.push(
          { direction: 'collateral', addresses: collateralAddresses, listedOnly: false },
          { direction: 'collateral', addresses: collateralAddresses, listedOnly: true },
        );
      }
      if (loanAddresses.length > 0) {
        streamSpecs.push(
          { direction: 'loan', addresses: loanAddresses, listedOnly: false },
          { direction: 'loan', addresses: loanAddresses, listedOnly: true },
        );
      }

      const streamResults = await Promise.all(
        streamSpecs.map(spec => discoverStream(spec.direction, spec.addresses, spec.listedOnly)),
      );
      if (parentSignal?.aborted) {
        throw parentSignal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      const discoveredById = new Map<string, RawMarketDescriptor>();
      const listedIds = new Set<string>();
      let listedStreamsComplete = true;

      for (let i = 0; i < streamSpecs.length; i++) {
        const spec = streamSpecs[i]!;
        const res = streamResults[i]!;
        if (res.error) recordError(res.error);
        if (spec.listedOnly && !res.complete) listedStreamsComplete = false;
        for (const item of res.items) {
          if (!discoveredById.has(item.marketId)) discoveredById.set(item.marketId, item);
          if (spec.listedOnly) listedIds.add(item.marketId);
        }
      }

      if (discoveredById.size === 0) {
        if (firstError && !rateLimitState.err) {
          cooldownUntil = Math.max(cooldownUntil, now() + errorCooldownMs);
        }
        const emptyError = rateLimitState.err ? rateLimitState.err.message : firstError;
        return {
          complete: emptyError === null,
          error: emptyError,
          inCooldown: false,
          markets: [],
        };
      }

      const skipStateIds = query.skipStateMarketIds;
      const coreIds = query.coreMarketIds;
      const bypassEmptyCache = query.bypassEmptyCache ?? false;
      const descriptors = [...discoveredById.values()];
      const listedOf = (marketId: string): boolean | null =>
        listedIds.has(marketId) ? true : (listedStreamsComplete ? false : null);

      const tCheck = now();
      const toFetchState: RawMarketDescriptor[] = [];
      const skippedOnchainIds = new Set<string>();
      const skippedEmptyIds = new Set<string>();

      for (const desc of descriptors) {
        const listed = listedOf(desc.marketId);
        const isCore = Boolean(coreIds?.has(desc.marketId));
        if (skipStateIds?.has(desc.marketId)) {
          skippedOnchainIds.add(desc.marketId);
          emptyUnlistedUntil.delete(desc.marketId);
          continue;
        }
        if (
          skipEmptyUnlistedCache
          && !bypassEmptyCache
          && !isCore
          && listed === false
          && (emptyUnlistedUntil.get(desc.marketId) ?? 0) > tCheck
        ) {
          skippedEmptyIds.add(desc.marketId);
          continue;
        }
        if (listed !== false) {
          emptyUnlistedUntil.delete(desc.marketId);
        }
        toFetchState.push(desc);
      }

      // 2. 有界并发拉取需更新池子的 /state
      const stateById = new Map<string, ParsedMarketState>();
      await runBounded(toFetchState, async desc => {
        try {
          const payload = await requestJson(`${baseUrl}/blue/markets/${chainId}:${desc.marketId}/state`, MAX_ITEM_BYTES);
          const parsed = parseMarketStatePayload(payload, chainId, desc.marketId);
          if (!parsed) {
            recordError('Morpho REST API 市场状态格式无效');
            return;
          }
          stateById.set(desc.marketId, parsed);
          if (skipEmptyUnlistedCache) {
            const isCore = Boolean(coreIds?.has(desc.marketId));
            const listed = listedOf(desc.marketId);
            if (!isCore && listed === false && parsed.supplyAssetsRaw === 0n && parsed.borrowAssetsRaw === 0n) {
              setBounded(emptyUnlistedUntil, desc.marketId, now() + EMPTY_UNLISTED_TTL_MS, EMPTY_UNLISTED_MAX_ENTRIES);
            } else {
              emptyUnlistedUntil.delete(desc.marketId);
            }
          }
        } catch (error) {
          if (parentSignal?.aborted) throw error;
          const msg = formatMorphoRestError(error);
          recordError(msg);
          log?.(`morpho-rest: 读取市场状态失败 (${desc.marketId.slice(0, 12)}): ${msg}`);
        }
      });

      // 3. 收集缺失的唯一代币元数据并有界并发拉取 /tokens/{selector}
      const tMeta = now();
      const missingMetaAddrs = new Set<string>();
      for (const desc of descriptors) {
        if (skippedOnchainIds.has(desc.marketId) || skippedEmptyIds.has(desc.marketId)) continue;
        if (!getCachedTokenMeta(desc.collateralAddress, tMeta)) missingMetaAddrs.add(desc.collateralAddress);
        if (!getCachedTokenMeta(desc.loanAddress, tMeta)) missingMetaAddrs.add(desc.loanAddress);
      }

      await runBounded([...missingMetaAddrs], async addr => {
        try {
          const payload = await requestJson(`${baseUrl}/tokens/${chainId}:${addr}`, MAX_ITEM_BYTES);
          const d = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
          const sym = typeof d?.symbol === 'string' && d.symbol.trim() ? d.symbol.trim() : null;
          const dec = typeof d?.decimals === 'number' && Number.isInteger(d.decimals) && d.decimals >= 0 && d.decimals <= 48
            ? d.decimals
            : null;
          if (!sym || dec === null) {
            recordError('Morpho REST API 代币元数据格式无效');
            return;
          }
          setBounded(
            tokenMetaCache,
            addr,
            { symbol: sym, decimals: dec, expiresAt: now() + TOKEN_META_TTL_MS },
            TOKEN_META_MAX_ENTRIES,
            entry => !entry.permanent,
          );
        } catch (error) {
          if (parentSignal?.aborted) throw error;
          recordError(formatMorphoRestError(error));
        }
      });

      // 4. 仅为存在非零存款/借款且未缓存价格的唯一借贷代币拉取 /tokens/{selector}/price
      const tPrice = now();
      const missingPriceAddrs = new Set<string>();
      for (const desc of descriptors) {
        if (skippedOnchainIds.has(desc.marketId) || skippedEmptyIds.has(desc.marketId)) continue;
        const st = stateById.get(desc.marketId);
        if (!st || (st.supplyAssetsRaw === 0n && st.borrowAssetsRaw === 0n)) continue;
        const loanMeta = getCachedTokenMeta(desc.loanAddress, tPrice);
        if (!loanMeta) continue;
        const cached = getCachedTokenPrice(desc.loanAddress, tPrice);
        if (!cached.hit) missingPriceAddrs.add(desc.loanAddress);
      }

      await runBounded([...missingPriceAddrs], async addr => {
        try {
          const payload = await requestJson(`${baseUrl}/tokens/${chainId}:${addr}/price`, MAX_ITEM_BYTES);
          const d = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
          if (!d) {
            recordError('Morpho REST API 代币价格格式无效');
            return;
          }
          if (d.price === null || d.price === undefined) {
            setBounded(tokenPriceCache, addr, { priceUsd: null, expiresAt: now() + TOKEN_NO_PRICE_TTL_MS }, TOKEN_PRICE_MAX_ENTRIES);
            return;
          }
          const price = finiteNum(d.price);
          if (price === null || price <= 0) {
            recordError('Morpho REST API 代币价格无效');
            return;
          }
          setBounded(tokenPriceCache, addr, { priceUsd: price, expiresAt: now() + TOKEN_PRICE_TTL_MS }, TOKEN_PRICE_MAX_ENTRIES);
        } catch (error) {
          if (parentSignal?.aborted) throw error;
          if (error instanceof MorphoHttpError && error.status === 404) {
            // 404 表示 Morpho 官方对该代币暂无现货报价，负缓存 5 分钟且不将整轮发现误标为不完整
            setBounded(tokenPriceCache, addr, { priceUsd: null, expiresAt: now() + TOKEN_NO_PRICE_TTL_MS }, TOKEN_PRICE_MAX_ENTRIES);
            return;
          }
          recordError(formatMorphoRestError(error));
        }
      });

      if (parentSignal?.aborted) {
        throw parentSignal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      // 5. 组装最终市场列表与离线 AdaptiveCurveIrm APY
      const assembleNow = now();
      const nowSec = BigInt(Math.max(0, Math.floor(assembleNow / 1_000)));
      const markets: MorphoRestMarketItem[] = [];

      for (const desc of descriptors) {
        const listed = listedOf(desc.marketId);
        const colMeta = getCachedTokenMeta(desc.collateralAddress, assembleNow);
        const loanMeta = getCachedTokenMeta(desc.loanAddress, assembleNow);
        const colSymbol = colMeta?.symbol ?? 'UNKNOWN';
        const loanSymbol = loanMeta?.symbol ?? 'UNKNOWN';

        if (skippedOnchainIds.has(desc.marketId)) {
          markets.push({
            marketId: desc.marketId,
            chainId: desc.chainId,
            listed,
            collateralAddress: desc.collateralAddress,
            collateralSymbol: colSymbol,
            collateralDecimals: colMeta?.decimals ?? null,
            loanAddress: desc.loanAddress,
            loanSymbol,
            loanDecimals: loanMeta?.decimals ?? null,
            oracleAddress: desc.oracleAddress,
            irmAddress: desc.irmAddress,
            lltv: desc.lltv,
            stateLoaded: true,
            skippedForOnchainCore: true,
            skippedEmptyUnlisted: false,
            supplyAssetsRaw: null,
            borrowAssetsRaw: null,
            supplyAssets: null,
            borrowAssets: null,
            liquidityAssets: null,
            supplyUsd: null,
            borrowUsd: null,
            liquidityUsd: null,
            utilization: null,
            borrowApy: null,
            supplyApy: null,
            borrowRatePerSecondRaw: null,
            rateAtTargetRaw: null,
            lastUpdate: null,
            feeRaw: null,
          });
          continue;
        }

        if (skippedEmptyIds.has(desc.marketId)) {
          markets.push({
            marketId: desc.marketId,
            chainId: desc.chainId,
            listed,
            collateralAddress: desc.collateralAddress,
            collateralSymbol: colSymbol,
            collateralDecimals: colMeta?.decimals ?? null,
            loanAddress: desc.loanAddress,
            loanSymbol,
            loanDecimals: loanMeta?.decimals ?? null,
            oracleAddress: desc.oracleAddress,
            irmAddress: desc.irmAddress,
            lltv: desc.lltv,
            stateLoaded: true,
            skippedForOnchainCore: false,
            skippedEmptyUnlisted: true,
            supplyAssetsRaw: 0n,
            borrowAssetsRaw: 0n,
            supplyAssets: 0,
            borrowAssets: 0,
            liquidityAssets: 0,
            supplyUsd: 0,
            borrowUsd: 0,
            liquidityUsd: 0,
            utilization: 0,
            borrowApy: null,
            supplyApy: null,
            borrowRatePerSecondRaw: null,
            rateAtTargetRaw: null,
            lastUpdate: null,
            feeRaw: null,
          });
          continue;
        }

        const st = stateById.get(desc.marketId);
        if (!st) {
          markets.push({
            marketId: desc.marketId,
            chainId: desc.chainId,
            listed,
            collateralAddress: desc.collateralAddress,
            collateralSymbol: colSymbol,
            collateralDecimals: colMeta?.decimals ?? null,
            loanAddress: desc.loanAddress,
            loanSymbol,
            loanDecimals: loanMeta?.decimals ?? null,
            oracleAddress: desc.oracleAddress,
            irmAddress: desc.irmAddress,
            lltv: desc.lltv,
            stateLoaded: false,
            skippedForOnchainCore: false,
            skippedEmptyUnlisted: false,
            supplyAssetsRaw: null,
            borrowAssetsRaw: null,
            supplyAssets: null,
            borrowAssets: null,
            liquidityAssets: null,
            supplyUsd: null,
            borrowUsd: null,
            liquidityUsd: null,
            utilization: null,
            borrowApy: null,
            supplyApy: null,
            borrowRatePerSecondRaw: null,
            rateAtTargetRaw: null,
            lastUpdate: null,
            feeRaw: null,
          });
          continue;
        }

        const loanDec = loanMeta?.decimals ?? null;
        const liqRaw = st.supplyAssetsRaw > st.borrowAssetsRaw ? st.supplyAssetsRaw - st.borrowAssetsRaw : 0n;
        const supplyExact = loanDec !== null ? scaleBigInt(st.supplyAssetsRaw, loanDec, 8) : null;
        const borrowExact = loanDec !== null ? scaleBigInt(st.borrowAssetsRaw, loanDec, 8) : null;
        const liqExact = loanDec !== null ? scaleBigInt(liqRaw, loanDec, 8) : null;
        const supplyAssets = roundAssetAmount(supplyExact);
        const borrowAssets = roundAssetAmount(borrowExact);
        const liquidityAssets = roundAssetAmount(liqExact);
        const utilization = st.supplyAssetsRaw > 0n
          ? roundNum(Math.min(1, Number((st.borrowAssetsRaw * 100_000n) / st.supplyAssetsRaw) / 100_000), 5)
          : 0;

        let supplyUsd: number | null = null;
        let borrowUsd: number | null = null;
        let liquidityUsd: number | null = null;
        if (loanDec !== null) {
          if (st.supplyAssetsRaw === 0n && st.borrowAssetsRaw === 0n) {
            supplyUsd = 0;
            borrowUsd = 0;
            liquidityUsd = 0;
          } else {
            const cachedPrice = getCachedTokenPrice(desc.loanAddress, assembleNow);
            const restPrice = cachedPrice.hit ? cachedPrice.priceUsd : null;
            const fbRaw = query.fallbackTokenUsdPrices?.get(desc.loanAddress);
            const fallbackPrice = typeof fbRaw === 'number' && Number.isFinite(fbRaw) && fbRaw > 0 ? fbRaw : null;
            const unitUsd = restPrice ?? fallbackPrice;
            if (unitUsd !== null && supplyExact !== null && borrowExact !== null && liqExact !== null) {
              supplyUsd = roundNum(supplyExact * unitUsd, 2);
              borrowUsd = roundNum(borrowExact * unitUsd, 2);
              liquidityUsd = roundNum(liqExact * unitUsd, 2);
            }
          }
        }

        let borrowRatePerSecondRaw: bigint | null = null;
        let borrowApy: number | null = null;
        let supplyApy: number | null = null;
        if (desc.irmAddress === ZERO_ADDRESS) {
          borrowRatePerSecondRaw = 0n;
          borrowApy = 0;
          supplyApy = 0;
        } else if (desc.irmAddress === MORPHO_ADAPTIVE_CURVE_IRM_MAINNET && st.rateAtTargetRaw !== null) {
          const evalSec = nowSec > st.lastAccrualTimestampSec ? nowSec : st.lastAccrualTimestampSec;
          const onchainLike: MorphoOnchainMarket = {
            totalSupplyAssets: st.supplyAssetsRaw,
            totalSupplyShares: st.supplySharesRaw,
            totalBorrowAssets: st.borrowAssetsRaw,
            totalBorrowShares: st.borrowSharesRaw,
            lastUpdate: st.lastAccrualTimestampSec,
            fee: st.feeRaw,
          };
          borrowRatePerSecondRaw = computeAdaptiveCurveBorrowRatePerSecond(onchainLike, st.rateAtTargetRaw, evalSec);
          if (borrowRatePerSecondRaw !== null) {
            const rawBorrowApy = borrowRatePerSecondToApy(borrowRatePerSecondRaw);
            borrowApy = roundNum(rawBorrowApy, 5);
            supplyApy = roundNum(computeMorphoSupplyApy(rawBorrowApy, utilization, st.feeRaw), 5);
          }
        }

        markets.push({
          marketId: desc.marketId,
          chainId: desc.chainId,
          listed,
          collateralAddress: desc.collateralAddress,
          collateralSymbol: colSymbol,
          collateralDecimals: colMeta?.decimals ?? null,
          loanAddress: desc.loanAddress,
          loanSymbol,
          loanDecimals: loanDec,
          oracleAddress: desc.oracleAddress,
          irmAddress: desc.irmAddress,
          lltv: desc.lltv,
          stateLoaded: true,
          skippedForOnchainCore: false,
          skippedEmptyUnlisted: false,
          supplyAssetsRaw: st.supplyAssetsRaw,
          borrowAssetsRaw: st.borrowAssetsRaw,
          supplyAssets,
          borrowAssets,
          liquidityAssets,
          supplyUsd,
          borrowUsd,
          liquidityUsd,
          utilization,
          borrowApy,
          supplyApy,
          borrowRatePerSecondRaw: borrowRatePerSecondRaw !== null ? borrowRatePerSecondRaw.toString() : null,
          rateAtTargetRaw: st.rateAtTargetRaw !== null ? st.rateAtTargetRaw.toString() : null,
          lastUpdate: st.lastAccrualTimestampSec > 0n ? Number(st.lastAccrualTimestampSec) * 1_000 : null,
          feeRaw: st.feeRaw.toString(),
        });
      }

      const finalError = rateLimitState.err ? rateLimitState.err.message : firstError;

      return {
        complete: finalError === null,
        error: finalError,
        inCooldown: false,
        markets,
      };
    },
  };

  return {
    isInCooldown(at = now()): boolean {
      return at < cooldownUntil;
    },

    async discoverMarkets(query: MorphoRestMarketQuery): Promise<MorphoRestDiscoverResult> {
      const parentSignal = query.signal;
      if (parentSignal?.aborted) {
        throw parentSignal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      const collateralAddresses = normalizeAddresses(query.collateralAddresses);
      const loanAddresses = normalizeAddresses(query.loanAddresses);
      if (collateralAddresses.length === 0 && loanAddresses.length === 0) {
        return { complete: true, error: null, inCooldown: false, markets: [] };
      }

      const startNow = now();
      if (startNow < cooldownUntil) {
        return {
          complete: false,
          error: 'Morpho REST API 冷却中',
          inCooldown: true,
          markets: [],
        };
      }

      const rateLimitAbort = new AbortController();
      const roundSignal = anySignal([parentSignal, rateLimitAbort.signal], timeoutMs);
      try {
        return await roundRunner.execute(
          query,
          collateralAddresses,
          loanAddresses,
          parentSignal,
          rateLimitAbort,
          roundSignal,
        );
      } finally {
        rateLimitAbort.abort();
      }
    },
  };
}
