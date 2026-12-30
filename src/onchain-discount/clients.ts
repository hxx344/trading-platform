// Top 100 链上折价与「砸盘 vs 超发」归因监控公开数据源客户端（docs/onchain-discount.md）。
// - 全部接口只读且可注入 fetchImpl / clock / rpcUrls，确保离线单测与替身后端零外网；
// - 复用 anySignal 防 Node 24 长期信号泄漏、复用 Multicall3 编解码与 Keep-Alive HTTP 池；
// - 遵守 L208（BigInt 安全缩放）、L228（块时间戳新鲜度守卫）与 L235（分批失败隔离）。
import { anySignal } from '../any-signal.mjs';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeCall,
  encodeUint256,
  parseRawBigInt,
  scaleBigInt,
  type Multicall3Call,
} from '../apyx/abi.ts';
import { createKeepAlivePool, type EthFetchImpl, type KeepAliveHttpPool } from '../eth/http-pool.ts';
import {
  CHAIN_CONFIGS,
  DEFAULT_CHAIN_RPC_URLS,
  ERC20_TRANSFER_TOPIC,
  MULTICALL3_ADDRESS,
  ONCHAIN_DISCOUNT_DIRECTORY_TTL_MS,
  ONCHAIN_DISCOUNT_MAX_FUTURE_SKEW_MS,
  ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD,
  ONCHAIN_DISCOUNT_MIN_SPOT_VOLUME_24H_USD,
  ONCHAIN_DISCOUNT_SELECTORS,
  ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS,
  ONCHAIN_DISCOUNT_TOP100_TTL_MS,
  ZERO_TOPIC_ADDRESS,
  isValidTokenAddress,
  normalizeSymbol,
  normalizeTokenAddress,
  rpcEndpointLabel,
  sanitizeOnchainDiscountError,
} from './contracts.ts';
import { BUILTIN_TOP100_PLATFORMS } from './registry.ts';
import type {
  DexMarketSnapshot,
  DexPoolQuote,
  MintEventRecord,
  MintForensicsSummary,
  OnchainDiscountChainId,
  OnchainDiscountEvmChainId,
  OnchainDiscountTarget,
  SourceHealthItem,
  SpotReferenceSnapshot,
  SpotVenuePrice,
  SupplyChainSnapshot,
} from './types.ts';

export interface TopMarketCoin {
  readonly coinId: string;
  readonly symbol: string;
  readonly name: string;
  readonly marketCapRank: number | null;
  readonly marketCapUsd: number | null;
  readonly circulatingSupply: number | null;
  readonly currentPriceUsd: number | null;
  readonly platforms: Readonly<Partial<Record<OnchainDiscountChainId, string>>>;
}

export interface OnchainDiscountClientsOptions {
  readonly fetchImpl?: EthFetchImpl;
  readonly clock?: () => number;
  readonly rpcUrls?: Partial<Record<OnchainDiscountChainId, readonly string[]>>;
  readonly coingeckoApiKey?: string;
  readonly requestTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const COINGECKO_COOLDOWN_MS = 5 * 60_000;
const COINGECKO_DIRECTORY_RETRY_MS = 3 * 60_000;
const DEXSCREENER_COOLDOWN_MS = 2 * 60_000;
const GECKOTERMINAL_COOLDOWN_MS = 2 * 60_000;
const DEXSCREENER_BATCH_SIZE = 15;
const GECKOTERMINAL_BATCH_SIZE = 30;
const SOLANA_MULTI_ACCOUNTS_BATCH = 40;
const MAX_LOG_CHUNKS_PER_SCAN = 5;
const MIN_LOG_CHUNK_BLOCKS = 10;
const SPOT_OUTLIER_RATIO = 0.05;
const SPL_TOKEN_PROGRAM_OWNERS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
]);

class HttpStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(raw: string | null): number | null {
  if (!raw) return null;
  const sec = Number(raw.trim());
  if (Number.isFinite(sec) && sec > 0) return Math.min(15 * 60_000, Math.trunc(sec * 1_000));
  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    const delta = at - Date.now();
    if (delta > 0) return Math.min(15 * 60_000, delta);
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function positiveFinite(value: unknown): number | null {
  const n = finiteNumber(value);
  return n !== null && n > 0 ? n : null;
}

function nonNegInt(value: unknown): number {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? Math.trunc(n) : 0;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * 解析 Solana 标准 SPL Token / Token-2022 Mint 账户二进制布局（82 字节标准头）：
 * - byte 36..44: supply (u64 LE)
 * - byte 44: decimals (u8)
 * - byte 45: is_initialized (u8 === 1)
 */
export function decodeSplMintAccount(
  base64Data: string,
  owner?: string | null,
): { supplyRaw: bigint; decimals: number } | null {
  if (typeof base64Data !== 'string' || !base64Data) return null;
  if (owner && !SPL_TOKEN_PROGRAM_OWNERS.has(owner)) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Data, 'base64');
  } catch {
    return null;
  }
  if (buf.length < 82) return null;
  if (buf[45] !== 1) return null;
  const decimals = buf[44]!;
  if (decimals > 36) return null;
  const supplyRaw = buf.readBigUInt64LE(36);
  return { supplyRaw, decimals };
}

/**
 * 解析 Solana 标准 SPL Stake Pool（SPoo1Ku8...）账户二进制布局获取兑换汇率：
 * - byte 0: account_type === 1 (StakePool)
 * - byte 258..266: total_lamports (u64 LE)
 * - byte 266..274: pool_token_supply (u64 LE)
 */
export function decodeSplStakePoolRate(base64Data: string): number | null {
  if (typeof base64Data !== 'string' || !base64Data) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Data, 'base64');
  } catch {
    return null;
  }
  if (buf.length < 274) return null;
  if (buf[0] !== 1) return null;
  const totalLamports = buf.readBigUInt64LE(258);
  const poolSupply = buf.readBigUInt64LE(266);
  if (totalLamports <= 0n || poolSupply <= 0n) return null;
  const scaled = (totalLamports * 1_000_000_000n) / poolSupply;
  const rate = Number(scaled) / 1_000_000_000;
  if (!Number.isFinite(rate) || rate < 0.8 || rate > 5.0) return null;
  return Math.round(rate * 1_000_000) / 1_000_000;
}

/**
 * 多所现货中位数聚合与单所插针剔除（>5% 偏离中位数记为 outlier）。
 */
export function aggregateSpotVenues(
  anchorSymbol: string,
  candidates: readonly Omit<SpotVenuePrice, 'outlier'>[],
  coingeckoFallbackUsd: number | null,
  nowMs: number,
  coingeckoUpdatedAt: number | null = nowMs,
): SpotReferenceSnapshot {
  const valid = candidates.filter(c => Number.isFinite(c.priceUsd) && c.priceUsd > 0 && c.volume24hUsd >= ONCHAIN_DISCOUNT_MIN_SPOT_VOLUME_24H_USD);
  if (valid.length === 0) {
    const cgFresh = coingeckoUpdatedAt !== null
      && Number.isFinite(coingeckoUpdatedAt)
      && nowMs - coingeckoUpdatedAt <= ONCHAIN_DISCOUNT_TOP100_TTL_MS
      && coingeckoUpdatedAt - nowMs <= ONCHAIN_DISCOUNT_MAX_FUTURE_SKEW_MS;
    if (coingeckoFallbackUsd !== null && Number.isFinite(coingeckoFallbackUsd) && coingeckoFallbackUsd > 0 && cgFresh) {
      return {
        anchorSymbol,
        priceUsd: coingeckoFallbackUsd,
        quorum: 'coingecko_fallback',
        venueCount: 0,
        dispersionPct: null,
        venues: [],
        updatedAt: coingeckoUpdatedAt,
      };
    }
    return {
      anchorSymbol,
      priceUsd: null,
      quorum: 'unavailable',
      venueCount: 0,
      dispersionPct: null,
      venues: [],
      updatedAt: null,
    };
  }
  if (valid.length === 1) {
    const only = valid[0]!;
    return {
      anchorSymbol,
      priceUsd: only.priceUsd,
      quorum: 'single_venue',
      venueCount: 1,
      dispersionPct: 0,
      venues: [{ ...only, outlier: false }],
      updatedAt: nowMs,
    };
  }

  const rawMed = median(valid.map(v => v.priceUsd));
  const marked: SpotVenuePrice[] = valid.map(v => ({
    ...v,
    outlier: Math.abs(v.priceUsd - rawMed) / rawMed > SPOT_OUTLIER_RATIO,
  }));
  const kept = marked.filter(v => !v.outlier);
  const effective = kept.length >= 1 ? kept : marked;
  const priceUsd = median(effective.map(v => v.priceUsd));
  const prices = effective.map(v => v.priceUsd);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const dispersionPct = priceUsd > 0 ? Math.round(((maxP - minP) / priceUsd) * 10_000) / 100 : 0;

  return {
    anchorSymbol,
    priceUsd,
    quorum: effective.length >= 2 ? 'multi_venue' : 'single_venue',
    venueCount: effective.length,
    dispersionPct,
    venues: marked,
    updatedAt: nowMs,
  };
}

export function createOnchainDiscountClients(options: OnchainDiscountClientsOptions = {}) {
  const clock = options.clock ?? Date.now;
  const timeoutMs = Math.max(2_000, options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const ownPool: KeepAliveHttpPool | null = options.fetchImpl ? null : createKeepAlivePool();
  const fetcher: EthFetchImpl = options.fetchImpl ?? ((url, init) => ownPool!.fetch(url, init));

  const rpcUrls: Record<OnchainDiscountChainId, readonly string[]> = {
    1: options.rpcUrls?.[1] ?? DEFAULT_CHAIN_RPC_URLS[1],
    42161: options.rpcUrls?.[42161] ?? DEFAULT_CHAIN_RPC_URLS[42161],
    8453: options.rpcUrls?.[8453] ?? DEFAULT_CHAIN_RPC_URLS[8453],
    56: options.rpcUrls?.[56] ?? DEFAULT_CHAIN_RPC_URLS[56],
    43114: options.rpcUrls?.[43114] ?? DEFAULT_CHAIN_RPC_URLS[43114],
    solana: options.rpcUrls?.solana ?? DEFAULT_CHAIN_RPC_URLS.solana,
  };

  const cooldowns = new Map<string, number>();
  const health = new Map<SourceHealthItem['key'], SourceHealthItem>([
    ['coingecko', { key: 'coingecko', label: 'CoinGecko Top100', ok: true, at: null, cooldownUntil: null, error: null }],
    ['cex_spot', { key: 'cex_spot', label: '多所 CEX 现货', ok: true, at: null, cooldownUntil: null, error: null }],
    ['dexscreener', { key: 'dexscreener', label: 'DexScreener 链上价', ok: true, at: null, cooldownUntil: null, error: null }],
    ['evm_rpc', { key: 'evm_rpc', label: 'EVM RPC 供给/日志', ok: true, at: null, cooldownUntil: null, error: null }],
    ['solana_rpc', { key: 'solana_rpc', label: 'Solana RPC 供给/LST', ok: true, at: null, cooldownUntil: null, error: null }],
  ]);

  let topCoinsCache: { marketsAt: number; directoryAt: number | null; items: TopMarketCoin[] } | null = null;
  let platformDirectoryCache: { at: number; byId: Map<string, Partial<Record<OnchainDiscountChainId, string>>> } | null = null;
  let lastDirectoryAttemptAt = 0;

  function setHealth(key: SourceHealthItem['key'], ok: boolean, error: string | null = null): void {
    const prev = health.get(key)!;
    const cd = cooldowns.get(key) ?? null;
    health.set(key, {
      ...prev,
      ok,
      at: clock(),
      cooldownUntil: cd !== null && cd > clock() ? cd : null,
      error: ok ? null : error,
    });
  }

  function isCooling(key: string): boolean {
    const until = cooldowns.get(key);
    return until !== undefined && until > clock();
  }

  function setCooldown(key: string, durationMs: number): void {
    cooldowns.set(key, clock() + Math.max(5_000, durationMs));
  }

  async function requestJson<T>(
    url: string,
    init: RequestInit = {},
    signal?: AbortSignal,
    reqTimeoutMs = timeoutMs,
  ): Promise<T> {
    const combined = anySignal(signal ? [signal] : [], reqTimeoutMs);
    try {
      combined.throwIfAborted();
      const res = await fetcher(url, { ...init, signal: combined });
      if (!res.ok) {
        const retryAfter = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null);
        throw new HttpStatusError(res.status, `HTTP ${res.status}`, retryAfter);
      }
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
        throw new Error('响应正文超过安全上限');
      }
      return JSON.parse(text) as T;
    } finally {
      // anySignal handles internal timeout timer cleanup
    }
  }

  async function evmRpcCall<T>(
    chainId: OnchainDiscountEvmChainId,
    method: string,
    params: unknown[],
    signal?: AbortSignal,
  ): Promise<{ result: T; rpcLabel: string }> {
    const urls = rpcUrls[chainId];
    let lastErr: unknown = null;
    for (const url of urls) {
      try {
        const payload = await requestJson<{ result?: T; error?: { code?: number; message?: string } }>(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          },
          signal,
          12_000,
        );
        if (payload?.error) {
          throw new Error(payload.error.message || `RPC error ${String(payload.error.code ?? '')}`);
        }
        if (payload?.result === undefined) {
          throw new Error('RPC 返回空结果');
        }
        return { result: payload.result, rpcLabel: rpcEndpointLabel(url) };
      } catch (error) {
        if (signal?.aborted) throw error;
        lastErr = error;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EVM RPC 全部节点不可用');
  }

  async function solanaGetMultipleAccounts(
    pubkeys: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ slot: number | null; values: Array<{ data?: [string, string]; owner?: string } | null>; rpcLabel: string }> {
    const urls = rpcUrls.solana;
    let lastErr: unknown = null;
    for (const url of urls) {
      try {
        const payload = await requestJson<{
          result?: { context?: { slot?: number }; value?: Array<{ data?: [string, string]; owner?: string } | null> };
          error?: { code?: number; message?: string };
        }>(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'getMultipleAccounts',
              params: [pubkeys, { encoding: 'base64' }],
            }),
          },
          signal,
          12_000,
        );
        if (payload?.error) {
          throw new Error(payload.error.message || `Solana RPC error ${String(payload.error.code ?? '')}`);
        }
        const values = payload?.result?.value;
        if (!Array.isArray(values) || values.length !== pubkeys.length) {
          throw new Error('Solana getMultipleAccounts 响应长度不匹配');
        }
        const slot = typeof payload?.result?.context?.slot === 'number' ? payload.result.context.slot : null;
        return { slot, values, rpcLabel: rpcEndpointLabel(url) };
      } catch (error) {
        if (signal?.aborted) throw error;
        lastErr = error;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Solana RPC 全部节点不可用');
  }

  /** 拉取 CoinGecko Top 150 市值榜与各链合约目录（30m / 24h 缓存，内置高市值合约容错目录避免目录限流锁死）。 */
  async function fetchTopMarkets(
    signal?: AbortSignal,
  ): Promise<{ coins: TopMarketCoin[]; updatedAt: number | null; directoryUpdatedAt?: number | null; fresh: boolean }> {
    const now = clock();
    const marketsFresh = topCoinsCache !== null && (now - topCoinsCache.marketsAt < ONCHAIN_DISCOUNT_TOP100_TTL_MS);
    const needDirectoryRetry = !platformDirectoryCache && (now - lastDirectoryAttemptAt >= COINGECKO_DIRECTORY_RETRY_MS);
    if (marketsFresh && !needDirectoryRetry) {
      return {
        coins: topCoinsCache!.items,
        updatedAt: topCoinsCache!.marketsAt,
        directoryUpdatedAt: topCoinsCache!.directoryAt,
        fresh: true,
      };
    }
    if (isCooling('coingecko')) {
      return {
        coins: topCoinsCache?.items ?? [],
        updatedAt: topCoinsCache?.marketsAt ?? null,
        directoryUpdatedAt: topCoinsCache?.directoryAt ?? null,
        fresh: false,
      };
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.coingeckoApiKey) headers['x-cg-demo-api-key'] = options.coingeckoApiKey;

    try {
      // 1. 先拉取轻量的 Top 150 市值榜（~60KB），避免被 3.8MB 平台目录挤占或触发连发 429
      // 仅在实际拉取 /coins/markets 成功时推进 marketsAt，目录重试绝不伪造市值与兜底价时效（L049/L228）
      let rawMarkets: Array<Record<string, unknown>> | null = null;
      let marketsAt = topCoinsCache?.marketsAt ?? null;
      if (!marketsFresh) {
        const markets = await requestJson<Array<Record<string, unknown>>>(
          'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=150&page=1&sparkline=false',
          { headers },
          signal,
          20_000,
        );
        if (!Array.isArray(markets)) throw new Error('CoinGecko 市值数据格式无效');
        rawMarkets = markets;
        marketsAt = clock();
      }

      // 2. 确保完整平台合约目录（24h 缓存；首次失败 3 分钟后自动重试，期间由 BUILTIN_TOP100_PLATFORMS 兜底）
      if (
        (!platformDirectoryCache || now - platformDirectoryCache.at >= ONCHAIN_DISCOUNT_DIRECTORY_TTL_MS)
        && now - lastDirectoryAttemptAt >= COINGECKO_DIRECTORY_RETRY_MS
      ) {
        lastDirectoryAttemptAt = clock();
        try {
          const list = await requestJson<Array<{ id?: string; platforms?: Record<string, string> }>>(
            'https://api.coingecko.com/api/v3/coins/list?include_platform=true',
            { headers },
            signal,
            35_000,
          );
          if (Array.isArray(list) && list.length > 0) {
            const byId = new Map<string, Partial<Record<OnchainDiscountChainId, string>>>();
            for (const row of list) {
              if (!row || typeof row.id !== 'string' || !row.platforms || typeof row.platforms !== 'object') continue;
              const plats: Partial<Record<OnchainDiscountChainId, string>> = {};
              for (const chainCfg of Object.values(CHAIN_CONFIGS)) {
                const rawAddr = row.platforms[chainCfg.coingeckoPlatform];
                if (typeof rawAddr === 'string' && isValidTokenAddress(chainCfg.chainId, rawAddr)) {
                  plats[chainCfg.chainId] = normalizeTokenAddress(chainCfg.chainId, rawAddr);
                }
              }
              if (Object.keys(plats).length > 0) byId.set(row.id, plats);
            }
            platformDirectoryCache = { at: clock(), byId };
          }
        } catch {
          // 平台目录非致命：使用 BUILTIN_TOP100_PLATFORMS 兜底，3 分钟后自动重试
        }
      }

      const resolvePlatforms = (coinId: string): Partial<Record<OnchainDiscountChainId, string>> => {
        const builtin = BUILTIN_TOP100_PLATFORMS[coinId];
        const live = platformDirectoryCache?.byId.get(coinId);
        if (!builtin && !live) return {};
        return { ...(builtin ?? {}), ...(live ?? {}) };
      };

      const items: TopMarketCoin[] = rawMarkets
        ? (() => {
          const built: TopMarketCoin[] = [];
          for (const row of rawMarkets) {
            if (!row || typeof row.id !== 'string' || typeof row.symbol !== 'string') continue;
            const symbol = normalizeSymbol(row.symbol);
            if (!symbol) continue;
            const rank = finiteNumber(row.market_cap_rank);
            built.push({
              coinId: row.id,
              symbol,
              name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : symbol,
              marketCapRank: rank !== null && rank > 0 ? Math.trunc(rank) : null,
              marketCapUsd: finiteNumber(row.market_cap),
              circulatingSupply: finiteNumber(row.circulating_supply),
              currentPriceUsd: positiveFinite(row.current_price),
              platforms: resolvePlatforms(row.id),
            });
          }
          return built;
        })()
        : (topCoinsCache?.items ?? []).map(item => ({
          ...item,
          platforms: resolvePlatforms(item.coinId),
        }));

      const directoryAt = platformDirectoryCache?.at ?? null;
      if (marketsAt !== null) {
        topCoinsCache = { marketsAt, directoryAt, items };
      }
      const fresh = marketsAt !== null && (clock() - marketsAt < ONCHAIN_DISCOUNT_TOP100_TTL_MS);
      setHealth('coingecko', true);
      return { coins: items, updatedAt: marketsAt, directoryUpdatedAt: directoryAt, fresh };
    } catch (error) {
      if (error instanceof HttpStatusError && (error.status === 429 || error.status === 403)) {
        setCooldown('coingecko', error.retryAfterMs ?? COINGECKO_COOLDOWN_MS);
      }
      setHealth('coingecko', false, sanitizeOnchainDiscountError(error, 'CoinGecko 拉取失败'));
      return {
        coins: topCoinsCache?.items ?? [],
        updatedAt: topCoinsCache?.marketsAt ?? null,
        directoryUpdatedAt: topCoinsCache?.directoryAt ?? null,
        fresh: false,
      };
    }
  }

  /**
   * 批量拉取 Binance / OKX / Gate / Bybit 四所公开现货行情，按锚定币聚合为抗插针中位数基准价。
   */
  async function fetchSpotReferences(
    anchorSymbols: readonly string[],
    coingeckoPrices: ReadonlyMap<string, number>,
    signal?: AbortSignal,
    coingeckoUpdatedAt?: number | null,
  ): Promise<Map<string, SpotReferenceSnapshot>> {
    const wanted = new Set(anchorSymbols.map(s => normalizeSymbol(s)).filter(Boolean));
    const perSymbol = new Map<string, Omit<SpotVenuePrice, 'outlier'>[]>();
    const pushQuote = (base: string, entry: Omit<SpotVenuePrice, 'outlier'>): void => {
      if (!wanted.has(base)) return;
      let list = perSymbol.get(base);
      if (!list) {
        list = [];
        perSymbol.set(base, list);
      }
      list.push(entry);
    };

    const tasks: Promise<{ venue: string; ok: boolean; err?: string }>[] = [
      // Binance Spot
      requestJson<Array<{ symbol?: string; lastPrice?: string; quoteVolume?: string }>>(
        'https://api.binance.com/api/v3/ticker/24hr',
        { headers: { Accept: 'application/json' } },
        signal,
        12_000,
      ).then(rows => {
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r?.symbol || !r.symbol.endsWith('USDT')) continue;
            const base = normalizeSymbol(r.symbol.slice(0, -4));
            const priceUsd = positiveFinite(r.lastPrice);
            const volume24hUsd = finiteNumber(r.quoteVolume) ?? 0;
            if (base && priceUsd !== null) pushQuote(base, { venue: 'binance', symbol: r.symbol, priceUsd, volume24hUsd });
          }
        }
        return { venue: 'binance', ok: true };
      }).catch(err => ({ venue: 'binance', ok: false, err: sanitizeOnchainDiscountError(err) })),

      // OKX Spot
      requestJson<{ data?: Array<{ instId?: string; last?: string; volCcy24h?: string }> }>(
        'https://www.okx.com/api/v5/market/tickers?instType=SPOT',
        { headers: { Accept: 'application/json' } },
        signal,
        12_000,
      ).then(res => {
        const rows = Array.isArray(res?.data) ? res.data : [];
        for (const r of rows) {
          if (!r?.instId || !r.instId.endsWith('-USDT')) continue;
          const base = normalizeSymbol(r.instId.slice(0, -5));
          const priceUsd = positiveFinite(r.last);
          const volume24hUsd = finiteNumber(r.volCcy24h) ?? 0;
          if (base && priceUsd !== null) pushQuote(base, { venue: 'okx', symbol: r.instId, priceUsd, volume24hUsd });
        }
        return { venue: 'okx', ok: true };
      }).catch(err => ({ venue: 'okx', ok: false, err: sanitizeOnchainDiscountError(err) })),

      // Gate Spot
      requestJson<Array<{ currency_pair?: string; last?: string; quote_volume?: string }>>(
        'https://api.gateio.ws/api/v4/spot/tickers',
        { headers: { Accept: 'application/json' } },
        signal,
        12_000,
      ).then(rows => {
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r?.currency_pair || !r.currency_pair.endsWith('_USDT')) continue;
            const base = normalizeSymbol(r.currency_pair.slice(0, -5));
            const priceUsd = positiveFinite(r.last);
            const volume24hUsd = finiteNumber(r.quote_volume) ?? 0;
            if (base && priceUsd !== null) pushQuote(base, { venue: 'gate', symbol: r.currency_pair, priceUsd, volume24hUsd });
          }
        }
        return { venue: 'gate', ok: true };
      }).catch(err => ({ venue: 'gate', ok: false, err: sanitizeOnchainDiscountError(err) })),

      // Bybit Spot
      requestJson<{ result?: { list?: Array<{ symbol?: string; lastPrice?: string; turnover24h?: string }> } }>(
        'https://api.bybit.com/v5/market/tickers?category=spot',
        { headers: { Accept: 'application/json' } },
        signal,
        12_000,
      ).then(res => {
        const rows = Array.isArray(res?.result?.list) ? res.result!.list! : [];
        for (const r of rows) {
          if (!r?.symbol || !r.symbol.endsWith('USDT')) continue;
          const base = normalizeSymbol(r.symbol.slice(0, -4));
          const priceUsd = positiveFinite(r.lastPrice);
          const volume24hUsd = finiteNumber(r.turnover24h) ?? 0;
          if (base && priceUsd !== null) pushQuote(base, { venue: 'bybit', symbol: r.symbol, priceUsd, volume24hUsd });
        }
        return { venue: 'bybit', ok: true };
      }).catch(err => ({ venue: 'bybit', ok: false, err: sanitizeOnchainDiscountError(err) })),
    ];

    const outcomes = await Promise.all(tasks);
    const okCount = outcomes.filter(o => o.ok).length;
    if (okCount === 0) {
      setHealth('cex_spot', false, outcomes.map(o => `${o.venue}:${o.err ?? '失败'}`).join('; '));
    } else {
      const failed = outcomes.filter(o => !o.ok).map(o => o.venue);
      setHealth('cex_spot', true, failed.length ? `部分所不可用: ${failed.join(',')}` : null);
    }

    const now = clock();
    const effectiveCgUpdatedAt = coingeckoUpdatedAt !== undefined ? coingeckoUpdatedAt : now;
    const out = new Map<string, SpotReferenceSnapshot>();
    for (const sym of wanted) {
      const venues = perSymbol.get(sym) ?? [];
      const cgPrice = coingeckoPrices.get(sym) ?? null;
      out.set(sym, aggregateSpotVenues(sym, venues, cgPrice, now, effectiveCgUpdatedAt));
    }
    return out;
  }

  /**
   * 按链批量读取 DexScreener `tokens/v1/{chain}` 链上价格、深度与买卖抛压（避免旧全局接口 30 对上限跨链截断，遵守 L235 折半隔离），
   * 对未命中或流动性不足 `$10k` 的标的（如稳定币作为 quoteToken 或长尾池）自动补跑 GeckoTerminal `tokens/multi?include=top_pools` 回退。
   */
  async function fetchDexSnapshots(
    targets: readonly OnchainDiscountTarget[],
    signal?: AbortSignal,
  ): Promise<Map<string, DexMarketSnapshot>> {
    const out = new Map<string, DexMarketSnapshot>();
    if (targets.length === 0) return out;
    const dexCooling = isCooling('dexscreener');

    // 按 DexScreener 链分组分批（避免不同链同地址如 cbBTC(ETH/Base) 互挤及 30 对全局上限截断）
    const addrsByChain = new Map<string, string[]>();
    const seenByChain = new Map<string, Set<string>>();
    for (const t of targets) {
      const dsChain = CHAIN_CONFIGS[t.chainId].dexScreenerChain;
      let seen = seenByChain.get(dsChain);
      if (!seen) {
        seen = new Set();
        seenByChain.set(dsChain, seen);
        addrsByChain.set(dsChain, []);
      }
      if (!seen.has(t.tokenAddress)) {
        seen.add(t.tokenAddress);
        addrsByChain.get(dsChain)!.push(t.tokenAddress);
      }
    }

    const byChainAndAddr = new Map<string, DexPoolQuote[]>();
    let batchSuccess = 0;
    let failedBatches = 0;
    let rateLimited = dexCooling;
    let lastError: string | null = dexCooling ? 'DexScreener 处于 429 冷却期' : null;

    function ingestDexPairs(pairs: readonly Record<string, unknown>[], fallbackChainKey: string): void {
      for (const p of pairs) {
        if (!p || typeof p !== 'object') continue;
        const chainKey = typeof p.chainId === 'string' && p.chainId.trim()
          ? p.chainId.trim().toLowerCase()
          : fallbackChainKey;
        const baseToken = p.baseToken as { address?: unknown } | undefined;
        const quoteToken = p.quoteToken as { symbol?: unknown } | undefined;
        if (!baseToken || typeof baseToken.address !== 'string') continue;
        const rawAddr = baseToken.address.trim();
        const normAddr = chainKey === 'solana' ? rawAddr : rawAddr.toLowerCase();
        const priceUsd = positiveFinite(p.priceUsd);
        const liquidityObj = p.liquidity as { usd?: unknown } | undefined;
        const liquidityUsd = finiteNumber(liquidityObj?.usd) ?? 0;
        if (priceUsd === null || liquidityUsd < ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD) continue;

        const volObj = p.volume as { m5?: unknown; h1?: unknown; h24?: unknown } | undefined;
        const txnsObj = p.txns as {
          m5?: { buys?: unknown; sells?: unknown };
          h1?: { buys?: unknown; sells?: unknown };
        } | undefined;
        const changeObj = p.priceChange as { m5?: unknown; h1?: unknown } | undefined;

        const pool: DexPoolQuote = {
          dexId: typeof p.dexId === 'string' ? p.dexId : 'dex',
          pairAddress: typeof p.pairAddress === 'string' ? p.pairAddress : '',
          quoteSymbol: typeof quoteToken?.symbol === 'string' ? quoteToken.symbol : '',
          priceUsd,
          liquidityUsd,
          volumeM5Usd: finiteNumber(volObj?.m5) ?? 0,
          volumeH1Usd: finiteNumber(volObj?.h1) ?? 0,
          volumeH24Usd: finiteNumber(volObj?.h24) ?? 0,
          buysM5: nonNegInt(txnsObj?.m5?.buys),
          sellsM5: nonNegInt(txnsObj?.m5?.sells),
          buysH1: nonNegInt(txnsObj?.h1?.buys),
          sellsH1: nonNegInt(txnsObj?.h1?.sells),
          priceChangeM5Pct: finiteNumber(changeObj?.m5),
          priceChangeH1Pct: finiteNumber(changeObj?.h1),
        };
        const mapKey = `${chainKey}:${normAddr}`;
        let list = byChainAndAddr.get(mapKey);
        if (!list) {
          list = [];
          byChainAndAddr.set(mapKey, list);
        }
        list.push(pool);
      }
    }

    async function fetchDexBatch(dsChain: string, addrs: readonly string[], depth: number): Promise<void> {
      if (addrs.length === 0 || signal?.aborted || rateLimited) return;
      try {
        const res = await requestJson<Array<Record<string, unknown>> | { pairs?: Array<Record<string, unknown>> }>(
          `https://api.dexscreener.com/tokens/v1/${dsChain}/${addrs.join(',')}`,
          { headers: { Accept: 'application/json' } },
          signal,
          12_000,
        );
        batchSuccess++;
        const pairs = Array.isArray(res) ? res : (Array.isArray(res?.pairs) ? res.pairs : []);
        ingestDexPairs(pairs, dsChain);
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof HttpStatusError && error.status === 429) {
          rateLimited = true;
          failedBatches++;
          setCooldown('dexscreener', error.retryAfterMs ?? DEXSCREENER_COOLDOWN_MS);
          lastError = 'DexScreener 触发 429 限流';
          return;
        }
        // L235：单批 4xx/5xx 在有界深度内折半隔离坏地址，避免单条脏地址拖垮整批标的
        if (error instanceof HttpStatusError && error.status >= 400 && addrs.length > 1 && depth < 3) {
          const mid = Math.ceil(addrs.length / 2);
          await fetchDexBatch(dsChain, addrs.slice(0, mid), depth + 1);
          await fetchDexBatch(dsChain, addrs.slice(mid), depth + 1);
          return;
        }
        failedBatches++;
        lastError = sanitizeOnchainDiscountError(error, 'DexScreener 请求失败');
      }
    }

    for (const [dsChain, addrs] of addrsByChain) {
      for (let i = 0; i < addrs.length; i += DEXSCREENER_BATCH_SIZE) {
        if (signal?.aborted || rateLimited) break;
        await fetchDexBatch(dsChain, addrs.slice(i, i + DEXSCREENER_BATCH_SIZE), 0);
      }
      if (signal?.aborted || rateLimited) break;
    }

    const now = clock();

    for (const target of targets) {
      const chainCfg = CHAIN_CONFIGS[target.chainId];
      const pools = byChainAndAddr.get(`${chainCfg.dexScreenerChain}:${target.tokenAddress}`) ?? [];
      if (pools.length === 0) continue;
      // 按池子流动性降序，取 Top 6 有效池计算流动性加权价格，防长尾噪音池干扰
      const sorted = [...pools].sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 6);
      const primaryPool = sorted[0]!;
      let totalLiq = 0;
      let weightedPriceSum = 0;
      let volM5 = 0;
      let volH1 = 0;
      let volH24 = 0;
      let buysM5 = 0;
      let sellsM5 = 0;
      let buysH1 = 0;
      let sellsH1 = 0;
      for (const pool of sorted) {
        totalLiq += pool.liquidityUsd;
        weightedPriceSum += pool.priceUsd * pool.liquidityUsd;
        volM5 += pool.volumeM5Usd;
        volH1 += pool.volumeH1Usd;
        volH24 += pool.volumeH24Usd;
        buysM5 += pool.buysM5;
        sellsM5 += pool.sellsM5;
        buysH1 += pool.buysH1;
        sellsH1 += pool.sellsH1;
      }
      const onchainPriceUsd = totalLiq > 0 ? weightedPriceSum / totalLiq : null;
      const totalTxM5 = buysM5 + sellsM5;
      const totalTxH1 = buysH1 + sellsH1;
      const sellPressureM5 = totalTxM5 >= 3 ? Math.round((sellsM5 / totalTxM5) * 10_000) / 10_000 : null;
      const sellPressureH1 = totalTxH1 >= 5 ? Math.round((sellsH1 / totalTxH1) * 10_000) / 10_000 : null;
      const volumeSpikeRatio = volH24 > 0 ? Math.round(((volH1 * 24) / volH24) * 100) / 100 : null;
      const volumeToLiquidity1h = totalLiq > 0 ? Math.round((volH1 / totalLiq) * 1000) / 1000 : null;

      out.set(target.id, {
        onchainPriceUsd,
        totalLiquidityUsd: Math.round(totalLiq * 100) / 100,
        poolCount: sorted.length,
        primaryPool,
        volumeM5Usd: Math.round(volM5 * 100) / 100,
        volumeH1Usd: Math.round(volH1 * 100) / 100,
        volumeH24Usd: Math.round(volH24 * 100) / 100,
        buysM5,
        sellsM5,
        buysH1,
        sellsH1,
        sellPressureM5,
        sellPressureH1,
        volumeSpikeRatio,
        volumeToLiquidity1h,
        priceChangeM5Pct: primaryPool.priceChangeM5Pct,
        priceChangeH1Pct: primaryPool.priceChangeH1Pct,
        fetchedAt: now,
      });
    }

    // GeckoTerminal 补漏回退：针对 DexScreener 未命中或池深低于 $10k 的标的（如稳定币作为 quoteToken 或特殊 LST 池）
    const missingForGt = targets.filter(t => !out.has(t.id));
    if (missingForGt.length > 0 && !signal?.aborted && !isCooling('geckoterminal')) {
      const missingByChain = new Map<OnchainDiscountChainId, OnchainDiscountTarget[]>();
      for (const t of missingForGt) {
        let list = missingByChain.get(t.chainId);
        if (!list) {
          list = [];
          missingByChain.set(t.chainId, list);
        }
        list.push(t);
      }
      for (const [chainId, group] of missingByChain) {
        if (signal?.aborted || isCooling('geckoterminal')) break;
        const gtNet = CHAIN_CONFIGS[chainId].geckoTerminalNetwork;
        for (let i = 0; i < group.length; i += GECKOTERMINAL_BATCH_SIZE) {
          if (signal?.aborted || isCooling('geckoterminal')) break;
          const chunk = group.slice(i, i + GECKOTERMINAL_BATCH_SIZE);
          const uniqueAddrs = [...new Set(chunk.map(t => t.tokenAddress))];
          try {
            const gtRes = await requestJson<{
              data?: Array<{
                attributes?: {
                  address?: string;
                  price_usd?: string | number | null;
                  total_reserve_in_usd?: string | number | null;
                  volume_usd?: { h24?: string | number | null };
                };
                relationships?: { top_pools?: { data?: Array<{ id?: string }> } };
              }>;
              included?: Array<{
                id?: string;
                attributes?: {
                  address?: string;
                  name?: string;
                  reserve_in_usd?: string | number | null;
                  volume_usd?: { m5?: string | number | null; h1?: string | number | null; h24?: string | number | null };
                  price_change_percentage?: { m5?: string | number | null; h1?: string | number | null };
                  transactions?: {
                    m5?: { buys?: number; sells?: number };
                    h1?: { buys?: number; sells?: number };
                  };
                };
              }>;
            }>(
              `https://api.geckoterminal.com/api/v2/networks/${gtNet}/tokens/multi/${uniqueAddrs.join(',')}?include=top_pools`,
              { headers: { Accept: 'application/json' } },
              signal,
              12_000,
            );
            const poolById = new Map<string, NonNullable<typeof gtRes.included>[number]>();
            for (const inc of Array.isArray(gtRes?.included) ? gtRes.included : []) {
              if (inc?.id) poolById.set(inc.id, inc);
            }
            const dataByAddr = new Map<string, NonNullable<typeof gtRes.data>[number]>();
            for (const item of Array.isArray(gtRes?.data) ? gtRes.data : []) {
              const rawAddr = item?.attributes?.address;
              if (typeof rawAddr !== 'string') continue;
              const norm = chainId === 'solana' ? rawAddr.trim() : rawAddr.trim().toLowerCase();
              dataByAddr.set(norm, item);
            }
            for (const t of chunk) {
              const entry = dataByAddr.get(t.tokenAddress);
              if (!entry?.attributes) continue;
              const priceUsd = positiveFinite(entry.attributes.price_usd);
              const totalLiq = finiteNumber(entry.attributes.total_reserve_in_usd) ?? 0;
              if (priceUsd === null || totalLiq < ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD) continue;
              const topPoolIds = entry.relationships?.top_pools?.data?.map(d => d.id).filter((x): x is string => Boolean(x)) ?? [];
              const topPoolObj = topPoolIds.length > 0 ? poolById.get(topPoolIds[0]!) : undefined;
              const pAttr = topPoolObj?.attributes;
              const volM5 = finiteNumber(pAttr?.volume_usd?.m5) ?? 0;
              const volH1 = finiteNumber(pAttr?.volume_usd?.h1) ?? 0;
              const volH24 = finiteNumber(entry.attributes.volume_usd?.h24) ?? finiteNumber(pAttr?.volume_usd?.h24) ?? 0;
              const buysM5 = nonNegInt(pAttr?.transactions?.m5?.buys);
              const sellsM5 = nonNegInt(pAttr?.transactions?.m5?.sells);
              const buysH1 = nonNegInt(pAttr?.transactions?.h1?.buys);
              const sellsH1 = nonNegInt(pAttr?.transactions?.h1?.sells);
              const totalTxM5 = buysM5 + sellsM5;
              const totalTxH1 = buysH1 + sellsH1;
              const sellPressureM5 = totalTxM5 >= 3 ? Math.round((sellsM5 / totalTxM5) * 10_000) / 10_000 : null;
              const sellPressureH1 = totalTxH1 >= 5 ? Math.round((sellsH1 / totalTxH1) * 10_000) / 10_000 : null;
              const volumeSpikeRatio = volH24 > 0 && volH1 > 0 ? Math.round(((volH1 * 24) / volH24) * 100) / 100 : null;
              const volumeToLiquidity1h = totalLiq > 0 && volH1 > 0 ? Math.round((volH1 / totalLiq) * 1000) / 1000 : null;
              const primaryPool: DexPoolQuote = {
                dexId: 'geckoterminal',
                pairAddress: typeof pAttr?.address === 'string' ? pAttr.address : '',
                quoteSymbol: typeof pAttr?.name === 'string' ? pAttr.name : 'USD',
                priceUsd,
                liquidityUsd: Math.round((finiteNumber(pAttr?.reserve_in_usd) ?? totalLiq) * 100) / 100,
                volumeM5Usd: Math.round(volM5 * 100) / 100,
                volumeH1Usd: Math.round(volH1 * 100) / 100,
                volumeH24Usd: Math.round(volH24 * 100) / 100,
                buysM5,
                sellsM5,
                buysH1,
                sellsH1,
                priceChangeM5Pct: finiteNumber(pAttr?.price_change_percentage?.m5),
                priceChangeH1Pct: finiteNumber(pAttr?.price_change_percentage?.h1),
              };
              out.set(t.id, {
                onchainPriceUsd: priceUsd,
                totalLiquidityUsd: Math.round(totalLiq * 100) / 100,
                poolCount: Math.max(1, topPoolIds.length),
                primaryPool,
                volumeM5Usd: Math.round(volM5 * 100) / 100,
                volumeH1Usd: Math.round(volH1 * 100) / 100,
                volumeH24Usd: Math.round(volH24 * 100) / 100,
                buysM5,
                sellsM5,
                buysH1,
                sellsH1,
                sellPressureM5,
                sellPressureH1,
                volumeSpikeRatio,
                volumeToLiquidity1h,
                priceChangeM5Pct: primaryPool.priceChangeM5Pct,
                priceChangeH1Pct: primaryPool.priceChangeH1Pct,
                fetchedAt: now,
              });
            }
          } catch (error) {
            if (error instanceof HttpStatusError && error.status === 429) {
              setCooldown('geckoterminal', error.retryAfterMs ?? GECKOTERMINAL_COOLDOWN_MS);
            }
            // GeckoTerminal 为补漏回退，不影响主 DexScreener 数据与健康态
          }
        }
      }
    }

    const dexOk = !rateLimited && failedBatches === 0 && batchSuccess > 0;
    setHealth('dexscreener', dexOk, dexOk ? null : (lastError ?? 'DexScreener 部分批次失败'));
    return out;
  }

  /**
   * 按链通过 EVM Multicall3 批量读取区块号、区块时间、totalSupply、非精选币种 decimals()、LST 汇率及可选 paused() 状态。
   * 当主 RPC 返回过期/超前区块头时自动尝试备用 RPC；全部过期时严格 fail-closed 清空汇率/暂停态/块号。
   */
  async function fetchEvmSupplyBatch(
    chainId: OnchainDiscountEvmChainId,
    targets: readonly OnchainDiscountTarget[],
    signal?: AbortSignal,
  ): Promise<{ snapshots: Map<string, SupplyChainSnapshot>; ok: boolean; error: string | null }> {
    const out = new Map<string, SupplyChainSnapshot>();
    if (targets.length === 0) return { snapshots: out, ok: true, error: null };

    const calls: Multicall3Call[] = [
      { target: MULTICALL3_ADDRESS, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
      { target: MULTICALL3_ADDRESS, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
    ];
    const indexMap = new Map<string, {
      supplyIdx: number;
      decimalsIdx: number | null;
      rateIdx: number | null;
      pausedIdx: number | null;
      rateDecimals: number;
    }>();

    for (const t of targets) {
      const supplyIdx = calls.length;
      calls.push({ target: t.tokenAddress, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) });

      let decimalsIdx: number | null = null;
      if (t.origin !== 'curated') {
        decimalsIdx = calls.length;
        calls.push({ target: t.tokenAddress, allowFailure: true, callData: encodeCall(ONCHAIN_DISCOUNT_SELECTORS.decimals) });
      }

      let rateIdx: number | null = null;
      let rateDecimals = 18;
      if (t.rateSpec && t.rateSpec.kind === 'evm_call') {
        rateIdx = calls.length;
        rateDecimals = t.rateSpec.returnDecimals ?? 18;
        const rateTarget = t.rateSpec.contractAddress ?? t.tokenAddress;
        const callData = t.rateSpec.argDecimals !== undefined
          ? encodeCall(t.rateSpec.selector, [encodeUint256(10n ** BigInt(t.rateSpec.argDecimals))])
          : encodeCall(t.rateSpec.selector);
        calls.push({ target: rateTarget, allowFailure: true, callData });
      }

      let pausedIdx: number | null = null;
      if (t.checkPaused) {
        pausedIdx = calls.length;
        calls.push({ target: t.tokenAddress, allowFailure: true, callData: encodeCall(ONCHAIN_DISCOUNT_SELECTORS.paused) });
      }

      indexMap.set(t.id, { supplyIdx, decimalsIdx, rateIdx, pausedIdx, rateDecimals });
    }

    const callDataHex = encodeAggregate3(calls);
    const urls = rpcUrls[chainId];
    let chosen: {
      decoded: ReturnType<typeof decodeAggregate3>;
      blockNumber: number | null;
      blockTimestampMs: number | null;
      headFresh: boolean;
      rpcLabel: string;
    } | null = null;
    let lastErr: unknown = null;

    for (const url of urls) {
      try {
        const payload = await requestJson<{ result?: string; error?: { code?: number; message?: string } }>(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'eth_call',
              params: [{ to: MULTICALL3_ADDRESS, data: callDataHex }, 'latest'],
            }),
          },
          signal,
          12_000,
        );
        if (payload?.error) {
          throw new Error(payload.error.message || `RPC error ${String(payload.error.code ?? '')}`);
        }
        if (typeof payload?.result !== 'string') {
          throw new Error('RPC 返回空结果');
        }
        const decoded = decodeAggregate3(payload.result, calls.length);
        const blockNumber = decoded[0]?.success ? Number(decodeUint256(decoded[0].returnData, 0)) : null;
        const blockTsSec = decoded[1]?.success ? Number(decodeUint256(decoded[1].returnData, 0)) : null;
        const blockTimestampMs = blockTsSec !== null && Number.isFinite(blockTsSec) && blockTsSec > 0 ? blockTsSec * 1_000 : null;
        const now = clock();
        const headFresh = blockTimestampMs !== null
          && now - blockTimestampMs <= ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS
          && blockTimestampMs - now <= ONCHAIN_DISCOUNT_MAX_FUTURE_SKEW_MS;
        const candidate = { decoded, blockNumber, blockTimestampMs, headFresh, rpcLabel: rpcEndpointLabel(url) };
        chosen = candidate;
        if (headFresh) break;
        lastErr = new Error('链上区块时间已过期或超前');
      } catch (error) {
        if (signal?.aborted) throw error;
        lastErr = error;
      }
    }

    if (!chosen) {
      const msg = sanitizeOnchainDiscountError(lastErr, `${CHAIN_CONFIGS[chainId].short} RPC 读取失败`);
      for (const t of targets) {
        out.set(t.id, {
          totalSupplyRaw: null,
          totalSupplyFormatted: null,
          resolvedDecimals: null,
          blockNumber: null,
          blockTimestampMs: null,
          fresh: false,
          onchainExchangeRate: null,
          paused: null,
          rpcLabel: null,
          error: msg,
        });
      }
      return { snapshots: out, ok: false, error: msg };
    }

    const { decoded, blockNumber, blockTimestampMs, headFresh, rpcLabel } = chosen;
    if (!headFresh) {
      const msg = `${CHAIN_CONFIGS[chainId].short} 链上区块时间已过期或超前`;
      for (const t of targets) {
        out.set(t.id, {
          totalSupplyRaw: null,
          totalSupplyFormatted: null,
          resolvedDecimals: null,
          blockNumber: null,
          blockTimestampMs,
          fresh: false,
          onchainExchangeRate: null,
          paused: null,
          rpcLabel,
          error: msg,
        });
      }
      return { snapshots: out, ok: false, error: msg };
    }

    for (const t of targets) {
      const idx = indexMap.get(t.id)!;
      const supItem = decoded[idx.supplyIdx];
      let resolvedDecimals: number | null = t.origin === 'curated' ? t.decimals : null;
      if (idx.decimalsIdx !== null) {
        const decItem = decoded[idx.decimalsIdx];
        if (decItem?.success && decItem.returnData.length >= 66) {
          try {
            const rawDec = Number(decodeUint256(decItem.returnData, 0));
            if (Number.isInteger(rawDec) && rawDec >= 0 && rawDec <= 36) {
              resolvedDecimals = rawDec;
            }
          } catch {
            resolvedDecimals = null;
          }
        }
      }

      const effectiveDecimals = resolvedDecimals !== null
        ? resolvedDecimals
        : (t.origin === 'auto_top100' ? null : t.decimals);

      let totalSupplyRaw: string | null = null;
      let totalSupplyFormatted: number | null = null;
      let itemError: string | null = null;

      if (effectiveDecimals === null) {
        itemError = 'ERC-20 decimals() 不可读';
      } else if (supItem?.success && supItem.returnData.length >= 66) {
        try {
          const rawBig = decodeUint256(supItem.returnData, 0);
          totalSupplyRaw = rawBig.toString();
          totalSupplyFormatted = scaleBigInt(rawBig, effectiveDecimals);
        } catch {
          itemError = 'totalSupply 解码失败';
        }
      } else {
        itemError = 'totalSupply 调用失败';
      }

      let onchainExchangeRate: number | null = null;
      if (idx.rateIdx !== null) {
        const rateItem = decoded[idx.rateIdx];
        if (rateItem?.success && rateItem.returnData.length >= 66) {
          try {
            const rawRate = decodeUint256(rateItem.returnData, 0);
            const scaledRate = scaleBigInt(rawRate, idx.rateDecimals);
            if (Number.isFinite(scaledRate) && scaledRate >= 0.5 && scaledRate <= 5.0) {
              onchainExchangeRate = Math.round(scaledRate * 1_000_000) / 1_000_000;
            }
          } catch {
            onchainExchangeRate = null;
          }
        }
      }

      let paused: boolean | null = null;
      if (idx.pausedIdx !== null) {
        const pausedItem = decoded[idx.pausedIdx];
        if (pausedItem?.success && pausedItem.returnData.length >= 66) {
          try {
            paused = decodeUint256(pausedItem.returnData, 0) !== 0n;
          } catch {
            paused = null;
          }
        }
      }

      out.set(t.id, {
        totalSupplyRaw,
        totalSupplyFormatted,
        resolvedDecimals: effectiveDecimals,
        blockNumber,
        blockTimestampMs,
        fresh: totalSupplyRaw !== null && effectiveDecimals !== null,
        onchainExchangeRate,
        paused,
        rpcLabel,
        error: itemError,
      });
    }
    return { snapshots: out, ok: true, error: null };
  }

  /**
   * 批量读取 Solana SPL `getTokenSupply` 及 LST 链上汇率（SPL Stake Pool 直接解码 + Sanctum 只读接口）。
   */
  async function fetchSolanaSupplyBatch(
    targets: readonly OnchainDiscountTarget[],
    signal?: AbortSignal,
  ): Promise<Map<string, SupplyChainSnapshot>> {
    const out = new Map<string, SupplyChainSnapshot>();
    if (targets.length === 0) return out;

    // 1. 若存在 Sanctum 汇率目标，并行拉取其最新 SOL 兑换率
    const sanctumMints = targets
      .filter(t => t.rateSpec?.kind === 'solana_sanctum')
      .map(t => t.tokenAddress);
    const sanctumRates = new Map<string, number>();
    if (sanctumMints.length > 0) {
      try {
        const qs = sanctumMints.map(m => `lst=${encodeURIComponent(m)}`).join('&');
        const res = await requestJson<{ solValues?: Record<string, string> }>(
          `https://extra-api.sanctum.so/v1/sol-value/current?${qs}`,
          { headers: { Accept: 'application/json' } },
          signal,
          10_000,
        );
        if (res?.solValues && typeof res.solValues === 'object') {
          for (const [mint, lamportsStr] of Object.entries(res.solValues)) {
            const raw = parseRawBigInt(lamportsStr);
            if (raw !== null && raw > 0n) {
              const rate = scaleBigInt(raw, 9);
              if (Number.isFinite(rate) && rate >= 0.8 && rate <= 5.0) {
                sanctumRates.set(mint, Math.round(rate * 1_000_000) / 1_000_000);
              }
            }
          }
        }
      } catch {
        // 保持 fail-closed：sanctumRates 缺失项将导致 LST 归因落入 inconclusive
      }
    }

    // 2. 通过单次非批量的 getMultipleAccounts 批量解码 SPL Mint（供给 + 精度）与 SPL Stake Pool（避免免费 RPC 拒绝批量 getTokenSupply）
    const now = clock();
    let anySuccess = false;
    let failedBatches = 0;
    let lastError: string | null = null;

    const allPubkeys: string[] = [];
    const pubkeyIndex = new Map<string, number>();
    const addPubkey = (addr: string): number => {
      const existing = pubkeyIndex.get(addr);
      if (existing !== undefined) return existing;
      const idx = allPubkeys.length;
      allPubkeys.push(addr);
      pubkeyIndex.set(addr, idx);
      return idx;
    };
    const targetIndices = targets.map(t => ({
      target: t,
      mintIdx: addPubkey(t.tokenAddress),
      poolIdx: t.rateSpec?.kind === 'solana_spl_stake_pool' && t.rateSpec.stakePoolAddress
        ? addPubkey(t.rateSpec.stakePoolAddress)
        : null,
    }));

    const fetchedAccounts: Array<{ data?: [string, string]; owner?: string } | null> = new Array(allPubkeys.length).fill(null);
    const batchOkFlags: boolean[] = new Array(allPubkeys.length).fill(false);
    let lastSlot: number | null = null;
    let lastRpcLabel: string | null = null;

    for (let offset = 0; offset < allPubkeys.length; offset += SOLANA_MULTI_ACCOUNTS_BATCH) {
      const chunkKeys = allPubkeys.slice(offset, offset + SOLANA_MULTI_ACCOUNTS_BATCH);
      try {
        const { slot, values, rpcLabel } = await solanaGetMultipleAccounts(chunkKeys, signal);
        anySuccess = true;
        if (slot !== null) lastSlot = slot;
        lastRpcLabel = rpcLabel;
        for (let i = 0; i < values.length; i++) {
          fetchedAccounts[offset + i] = values[i] ?? null;
          batchOkFlags[offset + i] = true;
        }
      } catch (error) {
        failedBatches++;
        lastError = sanitizeOnchainDiscountError(error, 'Solana RPC 失败');
      }
    }

    for (const { target: t, mintIdx, poolIdx } of targetIndices) {
      if (!batchOkFlags[mintIdx]) {
        out.set(t.id, {
          totalSupplyRaw: null,
          totalSupplyFormatted: null,
          resolvedDecimals: null,
          blockNumber: null,
          blockTimestampMs: null,
          fresh: false,
          onchainExchangeRate: null,
          paused: null,
          rpcLabel: null,
          error: lastError ?? 'Solana RPC 失败',
        });
        continue;
      }
      const mintAcc = fetchedAccounts[mintIdx];
      const mintB64 = Array.isArray(mintAcc?.data) ? mintAcc!.data![0] : undefined;
      const decodedMint = typeof mintB64 === 'string' ? decodeSplMintAccount(mintB64, mintAcc?.owner ?? null) : null;
      const rawBig = decodedMint?.supplyRaw ?? null;
      const chainDec = decodedMint?.decimals ?? null;
      const effectiveDec = chainDec !== null ? chainDec : (t.origin === 'auto_top100' ? null : t.decimals);

      let onchainExchangeRate: number | null = null;
      if (t.rateSpec?.kind === 'solana_spl_stake_pool' && poolIdx !== null) {
        const poolAcc = fetchedAccounts[poolIdx];
        const b64 = Array.isArray(poolAcc?.data) ? poolAcc!.data![0] : undefined;
        if (typeof b64 === 'string') {
          onchainExchangeRate = decodeSplStakePoolRate(b64);
        }
      } else if (t.rateSpec?.kind === 'solana_sanctum') {
        onchainExchangeRate = sanctumRates.get(t.tokenAddress) ?? null;
      }

      const validSupply = rawBig !== null && effectiveDec !== null;
      out.set(t.id, {
        totalSupplyRaw: validSupply ? rawBig.toString() : null,
        totalSupplyFormatted: validSupply ? scaleBigInt(rawBig, effectiveDec) : null,
        resolvedDecimals: effectiveDec,
        blockNumber: lastSlot,
        blockTimestampMs: validSupply ? now : null,
        fresh: validSupply,
        onchainExchangeRate,
        paused: null,
        rpcLabel: lastRpcLabel,
        error: validSupply ? null : (effectiveDec === null ? 'SPL decimals 不可读' : 'SPL Mint 账户解码无效'),
      });
    }

    const solOk = failedBatches === 0 && anySuccess;
    setHealth('solana_rpc', solOk, solOk ? null : (lastError ?? 'Solana RPC 部分批次失败'));
    return out;
  }

  /**
   * 统一拉取所有监控目标的链上总供给与 LST 汇率（按链并发，统一聚合健康状态）。
   */
  async function fetchSupplySnapshots(
    targets: readonly OnchainDiscountTarget[],
    signal?: AbortSignal,
  ): Promise<Map<string, SupplyChainSnapshot>> {
    const byChain = new Map<OnchainDiscountChainId, OnchainDiscountTarget[]>();
    for (const t of targets) {
      let list = byChain.get(t.chainId);
      if (!list) {
        list = [];
        byChain.set(t.chainId, list);
      }
      list.push(t);
    }
    const evmJobs: Promise<{ chainId: OnchainDiscountEvmChainId; res: { snapshots: Map<string, SupplyChainSnapshot>; ok: boolean; error: string | null } }>[] = [];
    let solJob: Promise<Map<string, SupplyChainSnapshot>> | null = null;
    for (const [chainId, group] of byChain) {
      if (chainId === 'solana') {
        solJob = fetchSolanaSupplyBatch(group, signal);
      } else {
        evmJobs.push(fetchEvmSupplyBatch(chainId, group, signal).then(res => ({ chainId, res })));
      }
    }
    const [evmResults, solMap] = await Promise.all([
      Promise.all(evmJobs),
      solJob ?? Promise.resolve(null),
    ]);
    const merged = new Map<string, SupplyChainSnapshot>();
    const evmErrors: string[] = [];
    for (const { chainId, res } of evmResults) {
      for (const [k, v] of res.snapshots) merged.set(k, v);
      if (!res.ok) evmErrors.push(res.error ?? `${CHAIN_CONFIGS[chainId].short} 失败`);
    }
    if (evmResults.length > 0) {
      setHealth('evm_rpc', evmErrors.length === 0, evmErrors.length ? evmErrors.join('; ') : null);
    }
    if (solMap) {
      for (const [k, v] of solMap) merged.set(k, v);
    }
    return merged;
  }

  /**
   * 按需扫描 EVM ERC-20 最近约 1h 的 Mint 日志（Transfer(0x0 -> to, value)）、Burn 日志与 Top-3 接收地址二跳转出比例。
   * 从最新块倒序分片并动态折半退避，截断时优先覆盖最近突发增发区块并如实标记 truncated（fail-closed）。
   */
  async function scanEvmMintForensics(params: {
    target: OnchainDiscountTarget;
    currentBlock: number;
    currentSupplyRaw: string | null;
    fairPriceUsd: number | null;
    totalLiquidityUsd: number;
    resolvedDecimals?: number | null;
    signal?: AbortSignal;
  }): Promise<{ summary: MintForensicsSummary; events: MintEventRecord[] }> {
    const { target, currentBlock, currentSupplyRaw, fairPriceUsd, totalLiquidityUsd, resolvedDecimals, signal } = params;
    const now = clock();
    if (target.chainId === 'solana') {
      return {
        summary: {
          status: 'unsupported',
          scannedFromBlock: null,
          scannedToBlock: null,
          mintEventCount1h: 0,
          mintAmount1h: 0,
          mintUsd1h: null,
          burnAmount1h: 0,
          netMintAmount1h: 0,
          mintPctOfSupply1h: null,
          mintToLiquidityRatio: null,
          maxRecipientSoldRatio: null,
          topRecipients: [],
          scannedAt: now,
          error: null,
        },
        events: [],
      };
    }

    const decimalsVerified = resolvedDecimals !== null;
    const effectiveDecimals = resolvedDecimals !== undefined && resolvedDecimals !== null ? resolvedDecimals : target.decimals;
    const chainId = target.chainId;
    const cfg = CHAIN_CONFIGS[chainId];
    const fromBlock = Math.max(1, currentBlock - cfg.lookback1hBlocks + 1);
    const toBlock = currentBlock;

    interface RawLog {
      transactionHash?: string;
      logIndex?: string;
      blockNumber?: string;
      topics?: string[];
      data?: string;
    }

    const mintLogs: RawLog[] = [];
    const burnLogs: RawLog[] = [];
    let chunkSize = cfg.logChunkBlocks;
    let cursor = toBlock; // 从最新区块倒序回扫，截断时优先覆盖最近几十分钟突发增发
    let chunksUsed = 0;
    let truncated = false;
    let scanError: string | null = null;

    while (cursor >= fromBlock) {
      if (chunksUsed >= MAX_LOG_CHUNKS_PER_SCAN) {
        truncated = true;
        break;
      }
      const start = Math.max(fromBlock, cursor - chunkSize + 1);
      const fromHex = `0x${start.toString(16)}`;
      const toHex = `0x${cursor.toString(16)}`;
      try {
        const [mRes, bRes] = await Promise.all([
          evmRpcCall<RawLog[]>(
            chainId,
            'eth_getLogs',
            [{ address: target.tokenAddress, fromBlock: fromHex, toBlock: toHex, topics: [ERC20_TRANSFER_TOPIC, ZERO_TOPIC_ADDRESS] }],
            signal,
          ),
          evmRpcCall<RawLog[]>(
            chainId,
            'eth_getLogs',
            [{ address: target.tokenAddress, fromBlock: fromHex, toBlock: toHex, topics: [ERC20_TRANSFER_TOPIC, null, ZERO_TOPIC_ADDRESS] }],
            signal,
          ).catch(() => ({ result: [] as RawLog[], rpcLabel: '' })),
        ]);
        if (Array.isArray(mRes.result)) mintLogs.push(...mRes.result);
        if (Array.isArray(bRes.result)) burnLogs.push(...bRes.result);
        cursor = start - 1;
        chunksUsed++;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (chunkSize > MIN_LOG_CHUNK_BLOCKS) {
          chunkSize = Math.max(MIN_LOG_CHUNK_BLOCKS, Math.floor(chunkSize / 2));
          continue;
        }
        scanError = sanitizeOnchainDiscountError(error, 'eth_getLogs 失败');
        break;
      }
    }

    const scannedFromBlock = cursor < toBlock ? cursor + 1 : null;
    if (scanError) {
      return {
        summary: {
          status: 'error',
          scannedFromBlock,
          scannedToBlock: scannedFromBlock !== null ? toBlock : null,
          mintEventCount1h: 0,
          mintAmount1h: 0,
          mintUsd1h: null,
          burnAmount1h: 0,
          netMintAmount1h: 0,
          mintPctOfSupply1h: null,
          mintToLiquidityRatio: null,
          maxRecipientSoldRatio: null,
          topRecipients: [],
          scannedAt: now,
          error: scanError,
        },
        events: [],
      };
    }

    let totalMintRaw = 0n;
    let totalBurnRaw = 0n;
    const recipientTotals = new Map<string, bigint>();
    const recipientFirstMintBlock = new Map<string, number>();
    const parsedEvents: Omit<MintEventRecord, 'transferredOutRatio'>[] = [];

    for (const log of mintLogs) {
      if (!log || typeof log.data !== 'string' || !Array.isArray(log.topics) || log.topics.length < 3) continue;
      const toTopic = log.topics[2];
      if (typeof toTopic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(toTopic)) continue;
      const recipient = `0x${toTopic.slice(26).toLowerCase()}`;
      let amountRaw: bigint;
      try {
        amountRaw = decodeUint256(log.data, 0);
      } catch {
        continue;
      }
      if (amountRaw <= 0n) continue;
      totalMintRaw += amountRaw;
      recipientTotals.set(recipient, (recipientTotals.get(recipient) ?? 0n) + amountRaw);
      const amountFormatted = decimalsVerified ? scaleBigInt(amountRaw, effectiveDecimals) : 0;
      const blockNumRaw = typeof log.blockNumber === 'string' ? Number.parseInt(log.blockNumber, 16) : currentBlock;
      const blockNum = Number.isFinite(blockNumRaw) ? blockNumRaw : currentBlock;
      const prevFirst = recipientFirstMintBlock.get(recipient);
      if (prevFirst === undefined || blockNum < prevFirst) recipientFirstMintBlock.set(recipient, blockNum);
      const logIdx = typeof log.logIndex === 'string' ? Number.parseInt(log.logIndex, 16) : 0;
      const txHash = typeof log.transactionHash === 'string' ? log.transactionHash.toLowerCase() : `0x${blockNum.toString(16)}`;
      parsedEvents.push({
        targetId: target.id,
        chainId,
        txHash,
        logIndex: Number.isFinite(logIdx) ? logIdx : 0,
        blockNumber: blockNum,
        blockTimestampMs: null,
        recipient,
        amountRaw: amountRaw.toString(),
        amountFormatted,
        amountUsd: decimalsVerified && fairPriceUsd !== null ? Math.round(amountFormatted * fairPriceUsd * 100) / 100 : null,
        observedAt: now,
      });
    }

    for (const log of burnLogs) {
      if (!log || typeof log.data !== 'string') continue;
      try {
        const amountRaw = decodeUint256(log.data, 0);
        if (amountRaw > 0n) totalBurnRaw += amountRaw;
      } catch {
        /* ignore malformed burn log */
      }
    }

    // 二跳砸盘取证：对 Top 3 铸造接收地址，从其首次 Mint 块号至最新块按有界分片查询转出量（排除向 0x0 销毁）
    const topRecipientEntries = [...recipientTotals.entries()]
      .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
      .slice(0, 3);
    const soldRatioByRecipient = new Map<string, number>();

    if (topRecipientEntries.length > 0 && scannedFromBlock !== null) {
      await Promise.all(topRecipientEntries.map(async ([recipient, mintedRaw]) => {
        const fromTopic = `0x${encodeAddress(recipient)}`;
        const firstMintBlock = recipientFirstMintBlock.get(recipient) ?? scannedFromBlock;
        const scanStart = Math.max(scannedFromBlock, firstMintBlock);
        let hopCursor = toBlock;
        let hopChunkSize = chunkSize;
        let hopChunks = 0;
        let outRaw = 0n;
        let hopComplete = true;

        while (hopCursor >= scanStart) {
          if (hopChunks >= MAX_LOG_CHUNKS_PER_SCAN) {
            hopComplete = false;
            break;
          }
          const start = Math.max(scanStart, hopCursor - hopChunkSize + 1);
          try {
            const outRes = await evmRpcCall<RawLog[]>(
              chainId,
              'eth_getLogs',
              [{
                address: target.tokenAddress,
                fromBlock: `0x${start.toString(16)}`,
                toBlock: `0x${hopCursor.toString(16)}`,
                topics: [ERC20_TRANSFER_TOPIC, fromTopic],
              }],
              signal,
            );
            for (const outLog of Array.isArray(outRes.result) ? outRes.result : []) {
              if (!outLog?.data) continue;
              const destTopic = Array.isArray(outLog.topics) ? outLog.topics[2] : undefined;
              // 排除销毁转账（to === 0x0），不把销毁错算为砸盘转出
              if (typeof destTopic === 'string' && destTopic.toLowerCase() === ZERO_TOPIC_ADDRESS) continue;
              try {
                const v = decodeUint256(outLog.data, 0);
                if (v > 0n) outRaw += v;
              } catch { /* ignore */ }
            }
            hopCursor = start - 1;
            hopChunks++;
          } catch (error) {
            if (signal?.aborted) {
              hopComplete = false;
              break;
            }
            if (hopChunkSize > MIN_LOG_CHUNK_BLOCKS) {
              hopChunkSize = Math.max(MIN_LOG_CHUNK_BLOCKS, Math.floor(hopChunkSize / 2));
              continue;
            }
            hopComplete = false;
            break;
          }
        }

        if (hopComplete && mintedRaw > 0n) {
          const ratioScaled = (outRaw * 10_000n) / mintedRaw;
          const clamped = Math.min(1, Number(ratioScaled) / 10_000);
          soldRatioByRecipient.set(recipient, Math.round(clamped * 10_000) / 10_000);
        }
      }));
    }

    const events: MintEventRecord[] = parsedEvents.map(ev => ({
      ...ev,
      transferredOutRatio: soldRatioByRecipient.get(ev.recipient) ?? null,
    }));

    const mintAmount1h = decimalsVerified ? scaleBigInt(totalMintRaw, effectiveDecimals) : 0;
    const burnAmount1h = decimalsVerified ? scaleBigInt(totalBurnRaw, effectiveDecimals) : 0;
    const netMintAmount1h = mintAmount1h - burnAmount1h;
    const mintUsd1h = decimalsVerified && fairPriceUsd !== null ? Math.round(mintAmount1h * fairPriceUsd * 100) / 100 : null;
    const mintToLiquidityRatio = mintUsd1h !== null && totalLiquidityUsd > 0
      ? Math.round((mintUsd1h / totalLiquidityUsd) * 1000) / 1000
      : null;

    let mintPctOfSupply1h: number | null = null;
    if (currentSupplyRaw && /^\d+$/.test(currentSupplyRaw)) {
      const supplyBig = BigInt(currentSupplyRaw);
      const baseBig = supplyBig > totalMintRaw ? supplyBig - totalMintRaw : supplyBig;
      if (baseBig > 0n) {
        const scaled = (totalMintRaw * 1_000_000n) / baseBig;
        const pct = Number(scaled) / 10_000;
        if (Number.isFinite(pct)) mintPctOfSupply1h = Math.round(pct * 10_000) / 10_000;
      }
    }

    const topRecipients = topRecipientEntries.map(([address, raw]) => {
      const formatted = decimalsVerified ? scaleBigInt(raw, effectiveDecimals) : 0;
      return {
        address,
        amountFormatted: formatted,
        amountUsd: decimalsVerified && fairPriceUsd !== null ? Math.round(formatted * fairPriceUsd * 100) / 100 : null,
        transferredOutRatio: soldRatioByRecipient.get(address) ?? null,
      };
    });
    const maxRecipientSoldRatio = topRecipients.reduce<number | null>((acc, item) => {
      if (item.transferredOutRatio === null) return acc;
      return acc === null ? item.transferredOutRatio : Math.max(acc, item.transferredOutRatio);
    }, null);

    return {
      summary: {
        status: truncated ? 'truncated' : 'ok',
        scannedFromBlock: scannedFromBlock ?? fromBlock,
        scannedToBlock: toBlock,
        mintEventCount1h: events.length,
        mintAmount1h,
        mintUsd1h,
        burnAmount1h,
        netMintAmount1h,
        mintPctOfSupply1h,
        mintToLiquidityRatio,
        maxRecipientSoldRatio,
        topRecipients,
        scannedAt: now,
        error: null,
      },
      events,
    };
  }

  function getSourceHealth(): SourceHealthItem[] {
    const now = clock();
    return [...health.values()].map(item => {
      const cd = cooldowns.get(item.key) ?? null;
      return {
        ...item,
        cooldownUntil: cd !== null && cd > now ? cd : null,
      };
    });
  }

  async function close(): Promise<void> {
    if (ownPool) await ownPool.close();
  }

  return {
    fetchTopMarkets,
    fetchSpotReferences,
    fetchDexSnapshots,
    fetchSupplySnapshots,
    scanEvmMintForensics,
    getSourceHealth,
    close,
  };
}

export type OnchainDiscountClients = ReturnType<typeof createOnchainDiscountClients>;
