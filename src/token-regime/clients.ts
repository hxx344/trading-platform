// 币种阶段与见顶见底研判（tokenRegime）公开外部数据源客户端（docs/token-regime.md 第 3/5 节）。
// - 全部 HTTP/RPC 请求统一使用 anySignal（严守 L206，绝不使用 AbortSignal.any）、createKeepAlivePool 与 readJsonResponse；
// - 单所 429/451/50011/10006、Blockscout 401/403/429、RPC 节点异常各自独立冷却并局部降级；
// - 公共 EVM RPC 覆盖 ETH(1)/BSC(56)/Base(8453)，eth_getLogs 严格 40 块/片、2 块重叠、单轮最多 3 片 + Multicall3。
import { anySignal } from '../any-signal.mjs';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeCall,
  parseRawBigInt,
  scaleBigInt,
  type Multicall3Call,
} from '../apyx/abi.ts';
import { createKeepAlivePool, type EthFetchImpl, type KeepAliveHttpPool } from '../eth/http-pool.ts';
import { readJsonResponse } from '../vendor/response.mjs';
import {
  CHAIN_RPC_URLS,
  chainIdFromDexScreener,
  ERC20_TRANSFER_TOPIC,
  isValidEvmAddress,
  MULTICALL3_ADDRESS,
  normalizeEvmAddress,
  rpcEndpointLabel,
  sanitizeTokenRegimeError,
  shortHex,
  TOKEN_REGIME_CHAIN_META,
  TOKEN_REGIME_LOG_CHUNK_BLOCKS,
  TOKEN_REGIME_LOG_COLD_START_LOOKBACK_BLOCKS,
  TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL,
  TOKEN_REGIME_LOG_OVERLAP_BLOCKS,
  type TokenRegimeChainId,
} from './contracts.ts';
import type {
  DexPoolEntry,
  HolderSourceMode,
  PerpBarSample,
  PerpHistoryInterval,
  SearchCandidateResult,
} from './types.ts';

export interface BulkMarketVenueRow {
  exchange: string;
  symbol: string;
  base: string;
  price: number | null;
  change24hPct: number | null;
  fundingRate8h: number | null;
  fundingAnnualizedPct: number | null;
  oiCoin: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  updatedAt: number;
}

export interface BulkPerpSnapshotResult {
  rows: BulkMarketVenueRow[];
  venueStatus: Record<string, { ok: boolean; at: number | null; cooldownUntil: number | null; error: string | null }>;
}

export interface VenuePerpHistoryResult {
  exchange: string;
  ok: boolean;
  bars: PerpBarSample[];
  latestOiCoin: number | null;
  latestFunding8h: number | null;
  error: string | null;
}

export interface RawTransferLog {
  chainId: TokenRegimeChainId;
  tokenAddress: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  timestamp: number;
  fromAddress: string;
  toAddress: string;
  amountTokens: number;
}

export interface OnchainTransferScanOutput {
  ok: boolean;
  events: RawTransferLog[];
  lastBlock: number | null;
  lastBlockHash: string | null;
  reorgDetected: boolean;
  truncated: boolean;
  endpointLabel: string | null;
  error: string | null;
}

export interface OnchainHolderFetchOutput {
  ok: boolean;
  sourceMode: HolderSourceMode;
  totalSupply: number | null;
  holders: Array<{ address: string; balanceTokens: number; sharePct: number | null }>;
  error: string | null;
  blockscoutCooldownUntil: number | null;
}

export interface DexTokenBatchResult {
  byAddress: Map<string, {
    liquidityUsd: number;
    volumeM5: number;
    volumeH1: number;
    volumeH6: number;
    volumeH24: number;
    buysM5: number;
    sellsM5: number;
    buysH1: number;
    sellsH1: number;
    buysH24: number;
    sellsH24: number;
    fdvUsd: number | null;
    pools: DexPoolEntry[];
  }>;
  error: string | null;
}

export interface LlamaValuationResult {
  ok: boolean;
  tvlUsd: number | null;
  fdvUsd: number | null;
  mcapUsd: number | null;
  priceUsd?: number | null;
  source: string;
  error: string | null;
}

export interface TokenRegimeClients {
  fetchBulkPerpMarkets(signal?: AbortSignal): Promise<BulkPerpSnapshotResult>;
  fetchBinanceOpenInterestBatch(symbols: readonly string[], signal?: AbortSignal): Promise<Map<string, number>>;
  fetchTokenPerpHistory(
    tokenId: string,
    symbol: string,
    interval: PerpHistoryInterval,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VenuePerpHistoryResult[]>;
  scanErc20Transfers(params: {
    chainId: TokenRegimeChainId;
    tokenAddress: string;
    decimals: number;
    cursorBlock: number | null;
    cursorBlockHash: string | null;
    signal?: AbortSignal;
  }): Promise<OnchainTransferScanOutput>;
  fetchHolders(params: {
    chainId: TokenRegimeChainId;
    tokenAddress: string;
    decimals: number;
    customBlockscoutUrl?: string | null;
    fallbackAddresses: readonly string[];
    signal?: AbortSignal;
  }): Promise<OnchainHolderFetchOutput>;
  fetchDexScreenerBatch(addresses: readonly string[], signal?: AbortSignal): Promise<DexTokenBatchResult>;
  fetchLlamaValuation(slug: string | null, chainHint?: { chainId: TokenRegimeChainId; tokenAddress: string } | null, signal?: AbortSignal): Promise<LlamaValuationResult>;
  searchCandidates(query: string, signal?: AbortSignal): Promise<SearchCandidateResult>;
  getCooldownSnapshot(): Record<string, number>;
  close(): Promise<void>;
}

export interface TokenRegimeClientOptions {
  fetchImpl?: EthFetchImpl;
  now?: () => number;
  blockscoutApiKey?: string | null;
  rpcUrls?: Partial<Record<TokenRegimeChainId, readonly string[]>>;
}

const DEFAULT_TIMEOUT_MS = 9_000;
const RPC_NODE_TIMEOUT_MS = 7_000;
const RPC_TOTAL_BUDGET_MS = 16_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const LLAMA_PROTOCOLS_TTL_MS = 6 * 3_600_000;
const BLOCKSCOUT_COOLDOWN_MS = 20 * 60_000;
const RPC_NODE_COOLDOWN_MS = 45_000;
const VENUE_COOLDOWN_MS = 60_000;
const DEX_COOLDOWN_MS = 60_000;
const LLAMA_COOLDOWN_MS = 5 * 60_000;

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractBaseFromSymbol(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  for (const suffix of ['-USDT-SWAP', '-USDC-SWAP', '-USD-SWAP', '_USDT', '_USDC', 'USDT', 'USDC', '-PERP']) {
    if (s.endsWith(suffix) && s.length > suffix.length) {
      const base = s.slice(0, -suffix.length);
      if (/^[A-Z0-9]{1,20}$/.test(base)) return base;
    }
  }
  return null;
}

function binanceInterval(interval: PerpHistoryInterval): string {
  return interval;
}

function okxBar(interval: PerpHistoryInterval): string {
  if (interval === '1h') return '1H';
  if (interval === '4h') return '4H';
  return interval;
}

function bybitInterval(interval: PerpHistoryInterval): string {
  if (interval === '5m') return '5';
  if (interval === '15m') return '15';
  if (interval === '1h') return '60';
  return '240';
}

function bybitOiInterval(interval: PerpHistoryInterval): string {
  if (interval === '5m') return '5min';
  if (interval === '15m') return '15min';
  if (interval === '1h') return '1h';
  return '4h';
}

function intervalMs(interval: PerpHistoryInterval): number {
  if (interval === '5m') return 5 * 60_000;
  if (interval === '15m') return 15 * 60_000;
  if (interval === '1h') return 3_600_000;
  return 4 * 3_600_000;
}

class HttpStatusError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const sec = Number(header.trim());
  if (Number.isFinite(sec) && sec > 0) return Math.min(900_000, Math.max(5_000, Math.round(sec * 1_000)));
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(900_000, diff);
  }
  return null;
}

export function createTokenRegimeClients(options: TokenRegimeClientOptions = {}): TokenRegimeClients {
  const now = options.now ?? (() => Date.now());
  const ownedPool: KeepAliveHttpPool | null = options.fetchImpl ? null : createKeepAlivePool();
  const rawFetch: EthFetchImpl = options.fetchImpl ?? ownedPool!.fetch;
  const blockscoutKey = options.blockscoutApiKey !== undefined
    ? options.blockscoutApiKey
    : (process.env.TOKEN_REGIME_BLOCKSCOUT_API_KEY?.trim() || null);

  const rpcPools: Record<TokenRegimeChainId, readonly string[]> = {
    1: options.rpcUrls?.[1] ?? CHAIN_RPC_URLS[1],
    56: options.rpcUrls?.[56] ?? CHAIN_RPC_URLS[56],
    8453: options.rpcUrls?.[8453] ?? CHAIN_RPC_URLS[8453],
  };

  const cooldowns = new Map<string, number>();
  const rpcCursor = new Map<TokenRegimeChainId, number>();
  let llamaProtocolsCache: { fetchedAt: number; items: Array<{ slug: string; name: string; symbol: string; tvlUsd: number | null; category: string | null }> } | null = null;

  function isCooling(key: string): boolean {
    const until = cooldowns.get(key) ?? 0;
    return until > now();
  }

  function setCooldown(key: string, ms: number): number {
    const until = now() + ms;
    cooldowns.set(key, until);
    return until;
  }

  async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS, parentSignal?: AbortSignal): Promise<T> {
    const signal = anySignal([parentSignal], timeoutMs);
    const response = await rawFetch(url, {
      ...init,
      signal,
      headers: {
        accept: 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      const retryMs = parseRetryAfterMs(response.headers.get('retry-after'));
      try { void response.body?.cancel?.()?.catch?.(() => {}); } catch { /* ignore */ }
      throw new HttpStatusError(response.status, `HTTP ${response.status}`, retryMs);
    }
    return await readJsonResponse(response, { maxBytes: MAX_JSON_BYTES, signal }) as T;
  }

  async function rpcCall<T>(
    chainId: TokenRegimeChainId,
    method: string,
    params: unknown[],
    kind: 'rpc' | 'logs',
    parentSignal?: AbortSignal,
  ): Promise<{ result: T; endpointLabel: string }> {
    const urls = rpcPools[chainId];
    if (!urls || urls.length === 0) throw new Error(`链 ${chainId} 无可用 RPC 节点`);
    const budgetEnd = now() + RPC_TOTAL_BUDGET_MS;
    const startIdx = rpcCursor.get(chainId) ?? 0;
    let lastErr: unknown = null;

    for (let offset = 0; offset < urls.length; offset++) {
      if (parentSignal?.aborted) throw new Error('请求已取消');
      const remaining = budgetEnd - now();
      if (remaining <= 500) break;
      const idx = (startIdx + offset) % urls.length;
      const url = urls[idx]!;
      const cdKey = `${kind}:${chainId}:${url}`;
      if (isCooling(cdKey)) continue;

      const label = rpcEndpointLabel(url);
      try {
        const payload = await fetchJson<{ result?: T; error?: { code?: number; message?: string } }>(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          },
          Math.min(RPC_NODE_TIMEOUT_MS, remaining),
          parentSignal,
        );
        if (payload?.error) {
          throw new Error(payload.error.message || `RPC error ${payload.error.code ?? ''}`);
        }
        if (payload?.result === undefined) {
          throw new Error('RPC 返回缺少 result');
        }
        rpcCursor.set(chainId, idx);
        return { result: payload.result, endpointLabel: label };
      } catch (error) {
        lastErr = error;
        setCooldown(cdKey, RPC_NODE_COOLDOWN_MS);
      }
    }
    throw new Error(sanitizeTokenRegimeError(lastErr, `链 ${chainId} 公共 RPC 全部失败`));
  }

  async function fetchBulkPerpMarkets(signal?: AbortSignal): Promise<BulkPerpSnapshotResult> {
    const at = now();
    const rows: BulkMarketVenueRow[] = [];
    const venueStatus: BulkPerpSnapshotResult['venueStatus'] = {};

    const runVenue = async (venue: string, fn: () => Promise<BulkMarketVenueRow[]>) => {
      const cdKey = `venue:${venue}`;
      if (isCooling(cdKey)) {
        venueStatus[venue] = { ok: false, at: null, cooldownUntil: cooldowns.get(cdKey) ?? null, error: '冷却中' };
        return;
      }
      try {
        const list = await fn();
        rows.push(...list);
        venueStatus[venue] = { ok: true, at: now(), cooldownUntil: null, error: null };
      } catch (error) {
        let cdUntil: number | null = null;
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 418 || error.status === 451)) {
          cdUntil = setCooldown(cdKey, error.retryAfterMs ?? (error.status === 451 ? 15 * 60_000 : VENUE_COOLDOWN_MS));
        } else {
          cdUntil = setCooldown(cdKey, 30_000);
        }
        venueStatus[venue] = { ok: false, at: null, cooldownUntil: cdUntil, error: sanitizeTokenRegimeError(error) };
      }
    };

    await Promise.all([
      // OKX: 全市场按币 OI + tickers
      runVenue('okx', async () => {
        const [oiResp, tkResp] = await Promise.all([
          fetchJson<{ code?: string; data?: Array<{ instId?: string; oiCcy?: string; oiUsd?: string }> }>(
            'https://www.okx.com/api/v5/public/open-interest?instType=SWAP',
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<{ code?: string; data?: Array<{ instId?: string; last?: string; open24h?: string; volCcy24h?: string }> }>(
            'https://www.okx.com/api/v5/market/tickers?instType=SWAP',
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
        ]);
        if (oiResp?.code === '50011' || tkResp?.code === '50011') {
          throw new HttpStatusError(429, 'OKX 50011 限流');
        }
        const tkMap = new Map<string, { last: number | null; open24h: number | null; volUsd: number | null }>();
        for (const t of tkResp?.data ?? []) {
          if (!t.instId) continue;
          const last = toNum(t.last);
          const open24h = toNum(t.open24h);
          const volCcy = toNum(t.volCcy24h);
          tkMap.set(t.instId, { last, open24h, volUsd: last !== null && volCcy !== null ? last * volCcy : null });
        }
        const out: BulkMarketVenueRow[] = [];
        for (const item of oiResp.data ?? []) {
          if (!item.instId || !item.instId.endsWith('-USDT-SWAP')) continue;
          const base = extractBaseFromSymbol(item.instId);
          if (!base) continue;
          const tk = tkMap.get(item.instId);
          const price = tk?.last ?? null;
          const change24hPct = tk?.last && tk.open24h && tk.open24h > 0 ? ((tk.last - tk.open24h) / tk.open24h) * 100 : null;
          const oiCoin = toNum(item.oiCcy);
          const oiUsd = toNum(item.oiUsd) ?? (oiCoin !== null && price !== null ? oiCoin * price : null);
          out.push({
            exchange: 'okx',
            symbol: item.instId,
            base,
            price,
            change24hPct,
            fundingRate8h: null,
            fundingAnnualizedPct: null,
            oiCoin,
            oiUsd,
            volume24hUsd: tk?.volUsd ?? null,
            updatedAt: at,
          });
        }
        return out;
      }),

      // Bybit: category=linear 单次返回按币 OI、成交额与 24h 涨跌
      runVenue('bybit', async () => {
        const resp = await fetchJson<{
          retCode?: number;
          retMsg?: string;
          result?: {
            list?: Array<{
              symbol?: string;
              lastPrice?: string;
              markPrice?: string;
              price24hPcnt?: string;
              fundingRate?: string;
              openInterest?: string;
              openInterestValue?: string;
              turnover24h?: string;
            }>;
          };
        }>('https://api.bybit.com/v5/market/tickers?category=linear', {}, DEFAULT_TIMEOUT_MS, signal);
        if (resp.retCode === 10006) throw new HttpStatusError(429, 'Bybit 10006 限流');
        const out: BulkMarketVenueRow[] = [];
        for (const item of resp.result?.list ?? []) {
          if (!item.symbol || !item.symbol.endsWith('USDT')) continue;
          const base = extractBaseFromSymbol(item.symbol);
          if (!base) continue;
          const price = toNum(item.markPrice) ?? toNum(item.lastPrice);
          const pcnt = toNum(item.price24hPcnt);
          const fr = toNum(item.fundingRate);
          const oiCoin = toNum(item.openInterest);
          const oiUsd = toNum(item.openInterestValue);
          out.push({
            exchange: 'bybit',
            symbol: item.symbol,
            base,
            price,
            change24hPct: pcnt !== null ? pcnt * 100 : null,
            fundingRate8h: fr,
            fundingAnnualizedPct: fr !== null ? fr * (8760 / 8) * 100 : null,
            oiCoin,
            oiUsd,
            volume24hUsd: toNum(item.turnover24h),
            updatedAt: at,
          });
        }
        return out;
      }),

      // Gate: futures/usdt/tickers
      runVenue('gate', async () => {
        const list = await fetchJson<Array<{
          contract?: string;
          last?: string;
          mark_price?: string;
          change_percentage?: string;
          funding_rate?: string;
          total_size?: string;
          quanto_multiplier?: string;
          volume_24h_quote?: string;
          volume_24h_settle?: string;
        }>>('https://api.gateio.ws/api/v4/futures/usdt/tickers', {}, DEFAULT_TIMEOUT_MS, signal);
        const out: BulkMarketVenueRow[] = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (!item.contract || !item.contract.endsWith('_USDT')) continue;
          const base = extractBaseFromSymbol(item.contract);
          if (!base) continue;
          const price = toNum(item.mark_price) ?? toNum(item.last);
          const totalSize = toNum(item.total_size);
          const mult = toNum(item.quanto_multiplier) ?? 1;
          const oiCoin = totalSize !== null && mult > 0 ? totalSize * mult : null;
          const fr = toNum(item.funding_rate);
          out.push({
            exchange: 'gate',
            symbol: item.contract,
            base,
            price,
            change24hPct: toNum(item.change_percentage),
            fundingRate8h: fr,
            fundingAnnualizedPct: fr !== null ? fr * (8760 / 8) * 100 : null,
            oiCoin,
            oiUsd: oiCoin !== null && price !== null ? oiCoin * price : null,
            volume24hUsd: toNum(item.volume_24h_quote) ?? toNum(item.volume_24h_settle),
            updatedAt: at,
          });
        }
        return out;
      }),

      // Hyperliquid: metaAndAssetCtxs（funding 为 1h 费率，折算 8h）
      runVenue('hyperliquid', async () => {
        const data = await fetchJson<[
          { universe?: Array<{ name?: string }> },
          Array<{ markPx?: string; prevDayPx?: string; funding?: string; openInterest?: string; dayNtlVlm?: string }>,
        ]>(
          'https://api.hyperliquid.xyz/info',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
          },
          DEFAULT_TIMEOUT_MS,
          signal,
        );
        const universe = data?.[0]?.universe ?? [];
        const ctxs = data?.[1] ?? [];
        const out: BulkMarketVenueRow[] = [];
        for (let i = 0; i < Math.min(universe.length, ctxs.length); i++) {
          const name = universe[i]?.name?.toUpperCase();
          const ctx = ctxs[i];
          if (!name || !ctx || name.includes(':')) continue;
          const price = toNum(ctx.markPx);
          const prevDay = toNum(ctx.prevDayPx);
          const fr1h = toNum(ctx.funding);
          const oiCoin = toNum(ctx.openInterest);
          out.push({
            exchange: 'hyperliquid',
            symbol: `${name}-PERP`,
            base: name,
            price,
            change24hPct: price !== null && prevDay !== null && prevDay > 0 ? ((price - prevDay) / prevDay) * 100 : null,
            fundingRate8h: fr1h !== null ? fr1h * 8 : null,
            fundingAnnualizedPct: fr1h !== null ? fr1h * 8760 * 100 : null,
            oiCoin,
            oiUsd: oiCoin !== null && price !== null ? oiCoin * price : null,
            volume24hUsd: toNum(ctx.dayNtlVlm),
            updatedAt: at,
          });
        }
        return out;
      }),

      // Binance: ticker/24hr（全市场 24h 涨跌与成交额）
      runVenue('binance', async () => {
        const list = await fetchJson<Array<{
          symbol?: string;
          lastPrice?: string;
          priceChangePercent?: string;
          quoteVolume?: string;
        }>>('https://fapi.binance.com/fapi/v1/ticker/24hr', {}, DEFAULT_TIMEOUT_MS, signal);
        const out: BulkMarketVenueRow[] = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (!item.symbol || !item.symbol.endsWith('USDT')) continue;
          const base = extractBaseFromSymbol(item.symbol);
          if (!base) continue;
          out.push({
            exchange: 'binance',
            symbol: item.symbol,
            base,
            price: toNum(item.lastPrice),
            change24hPct: toNum(item.priceChangePercent),
            fundingRate8h: null,
            fundingAnnualizedPct: null,
            oiCoin: null,
            oiUsd: null,
            volume24hUsd: toNum(item.quoteVolume),
            updatedAt: at,
          });
        }
        return out;
      }),
    ]);

    return { rows, venueStatus };
  }

  async function fetchBinanceOpenInterestBatch(symbols: readonly string[], signal?: AbortSignal): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (isCooling('venue:binance')) return out;
    const capped = symbols.slice(0, 20);
    for (const sym of capped) {
      if (signal?.aborted) break;
      try {
        const data = await fetchJson<{ openInterest?: string }>(
          `https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(`${sym}USDT`)}`,
          {},
          6_000,
          signal,
        );
        const oi = toNum(data.openInterest);
        if (oi !== null && oi >= 0) out.set(sym, oi);
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 418 || error.status === 451)) {
          setCooldown('venue:binance', error.retryAfterMs ?? VENUE_COOLDOWN_MS);
          break;
        }
      }
    }
    return out;
  }

  async function fetchTokenPerpHistory(
    tokenId: string,
    symbol: string,
    interval: PerpHistoryInterval,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VenuePerpHistoryResult[]> {
    const cleanSym = symbol.trim().toUpperCase();
    const safeLimit = Math.max(10, Math.min(200, limit));
    const step = intervalMs(interval);
    const results: VenuePerpHistoryResult[] = [];

    // 1. Binance
    if (isCooling('venue:binance')) {
      results.push({ exchange: 'binance', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'Binance 冷却中' });
    } else {
      try {
        const bnSym = `${cleanSym}USDT`;
        const [klines, oiHist, liveOi, prem] = await Promise.all([
          fetchJson<unknown[]>(
            `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(bnSym)}&interval=${binanceInterval(interval)}&limit=${safeLimit}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<Array<{ timestamp?: number; sumOpenInterest?: string; sumOpenInterestValue?: string }>>(
            `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(bnSym)}&period=${binanceInterval(interval)}&limit=${safeLimit}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).catch(() => []),
          fetchJson<{ openInterest?: string }>(
            `https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(bnSym)}`,
            {},
            6_000,
            signal,
          ).catch(() => null),
          fetchJson<{ lastFundingRate?: string }>(
            `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(bnSym)}`,
            {},
            6_000,
            signal,
          ).catch(() => null),
        ]);
        const oiByBucket = new Map<number, { oiCoin: number | null; oiUsd: number | null }>();
        for (const item of Array.isArray(oiHist) ? oiHist : []) {
          const ts = toNum(item.timestamp);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          oiByBucket.set(bucket, { oiCoin: toNum(item.sumOpenInterest), oiUsd: toNum(item.sumOpenInterestValue) });
        }
        const bars: PerpBarSample[] = [];
        for (const row of Array.isArray(klines) ? klines : []) {
          if (!Array.isArray(row)) continue;
          const ts = toNum(row[0]);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          const closePrice = toNum(row[4]);
          const volUsd = toNum(row[7]);
          const oi = oiByBucket.get(bucket);
          bars.push({
            tokenId,
            exchange: 'binance',
            interval,
            bucketTs: bucket,
            closePrice,
            oiCoin: oi?.oiCoin ?? null,
            oiUsd: oi?.oiUsd ?? null,
            fundingRate8h: null,
            volumeUsd: volUsd,
          });
        }
        const latestOiCoin = toNum(liveOi?.openInterest) ?? bars.at(-1)?.oiCoin ?? null;
        const latestFunding8h = toNum(prem?.lastFundingRate);
        if (bars.length > 0) {
          const lastBar = bars[bars.length - 1]!;
          if (lastBar.oiCoin === null && latestOiCoin !== null) lastBar.oiCoin = latestOiCoin;
          if (lastBar.fundingRate8h === null && latestFunding8h !== null) lastBar.fundingRate8h = latestFunding8h;
        }
        results.push({ exchange: 'binance', ok: bars.length > 0, bars, latestOiCoin, latestFunding8h, error: bars.length ? null : '无 Binance 合约数据' });
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 418 || error.status === 451)) {
          setCooldown('venue:binance', error.retryAfterMs ?? (error.status === 451 ? 15 * 60_000 : VENUE_COOLDOWN_MS));
        }
        results.push({ exchange: 'binance', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    // 2. OKX（单页上限 100 条，oiCcy 为按币计）
    if (isCooling('venue:okx')) {
      results.push({ exchange: 'okx', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'OKX 冷却中' });
    } else {
      try {
        const instId = `${cleanSym}-USDT-SWAP`;
        const okxLim = Math.min(100, safeLimit);
        const [candlesResp, oiResp] = await Promise.all([
          fetchJson<{ code?: string; data?: string[][] }>(
            `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${okxBar(interval)}&limit=${okxLim}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<{ code?: string; data?: string[][] }>(
            `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(instId)}&period=${okxBar(interval)}&limit=${okxLim}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).catch(() => ({ code: '0', data: [] })),
        ]);
        if (candlesResp.code === '50011' || oiResp.code === '50011') {
          throw new HttpStatusError(429, 'OKX 50011 限流');
        }
        const oiByBucket = new Map<number, { oiCoin: number | null; oiUsd: number | null }>();
        for (const item of oiResp.data ?? []) {
          const ts = toNum(item[0]);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          oiByBucket.set(bucket, { oiCoin: toNum(item[2]), oiUsd: toNum(item[3]) });
        }
        const bars: PerpBarSample[] = [];
        for (const row of candlesResp.data ?? []) {
          const ts = toNum(row[0]);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          const oi = oiByBucket.get(bucket);
          bars.push({
            tokenId,
            exchange: 'okx',
            interval,
            bucketTs: bucket,
            closePrice: toNum(row[4]),
            oiCoin: oi?.oiCoin ?? null,
            oiUsd: oi?.oiUsd ?? null,
            fundingRate8h: null,
            volumeUsd: toNum(row[7]),
          });
        }
        bars.sort((a, b) => a.bucketTs - b.bucketTs);
        results.push({
          exchange: 'okx',
          ok: bars.length > 0,
          bars,
          latestOiCoin: bars.at(-1)?.oiCoin ?? null,
          latestFunding8h: null,
          error: bars.length ? null : '无 OKX 合约数据',
        });
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 451)) {
          setCooldown('venue:okx', error.retryAfterMs ?? VENUE_COOLDOWN_MS);
        }
        results.push({ exchange: 'okx', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    // 3. Bybit
    if (isCooling('venue:bybit')) {
      results.push({ exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'Bybit 冷却中' });
    } else {
      try {
        const bbSym = `${cleanSym}USDT`;
        const [klineResp, oiResp] = await Promise.all([
          fetchJson<{ retCode?: number; result?: { list?: string[][] } }>(
            `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(bbSym)}&interval=${bybitInterval(interval)}&limit=${safeLimit}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<{ retCode?: number; result?: { list?: Array<{ openInterest?: string; timestamp?: string }> } }>(
            `https://api.bybit.com/v5/market/open-interest?category=linear&symbol=${encodeURIComponent(bbSym)}&intervalTime=${bybitOiInterval(interval)}&limit=${safeLimit}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).catch(() => ({ retCode: 0, result: { list: [] } })),
        ]);
        if (klineResp?.retCode === 10006 || oiResp?.retCode === 10006) {
          throw new HttpStatusError(429, 'Bybit 10006 限流');
        }
        const oiByBucket = new Map<number, number | null>();
        for (const item of oiResp?.result?.list ?? []) {
          const ts = toNum(item.timestamp);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          oiByBucket.set(bucket, toNum(item.openInterest));
        }
        const bars: PerpBarSample[] = [];
        for (const row of klineResp.result?.list ?? []) {
          const ts = toNum(row[0]);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          const closePrice = toNum(row[4]);
          const oiCoin = oiByBucket.get(bucket) ?? null;
          bars.push({
            tokenId,
            exchange: 'bybit',
            interval,
            bucketTs: bucket,
            closePrice,
            oiCoin,
            oiUsd: oiCoin !== null && closePrice !== null ? oiCoin * closePrice : null,
            fundingRate8h: null,
            volumeUsd: toNum(row[6]),
          });
        }
        bars.sort((a, b) => a.bucketTs - b.bucketTs);
        results.push({
          exchange: 'bybit',
          ok: bars.length > 0,
          bars,
          latestOiCoin: bars.at(-1)?.oiCoin ?? null,
          latestFunding8h: null,
          error: bars.length ? null : '无 Bybit 合约数据',
        });
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 451)) {
          setCooldown('venue:bybit', error.retryAfterMs ?? VENUE_COOLDOWN_MS);
        }
        results.push({ exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    return results;
  }

  async function scanErc20Transfers(params: {
    chainId: TokenRegimeChainId;
    tokenAddress: string;
    decimals: number;
    cursorBlock: number | null;
    cursorBlockHash: string | null;
    signal?: AbortSignal;
  }): Promise<OnchainTransferScanOutput> {
    const addr = normalizeEvmAddress(params.tokenAddress);
    const meta = TOKEN_REGIME_CHAIN_META[params.chainId];
    try {
      const latestHex = await rpcCall<string>(params.chainId, 'eth_blockNumber', [], 'rpc', params.signal);
      const latestBlock = Number(BigInt(latestHex.result));
      if (!Number.isSafeInteger(latestBlock) || latestBlock <= 0) {
        throw new Error('eth_blockNumber 返回无效区块高度');
      }

      // L213 轻量重组检出：检查上次游标区块哈希是否发生变化
      let reorgDetected = false;
      let startBlock: number;
      if (params.cursorBlock !== null && params.cursorBlock > 0) {
        if (params.cursorBlockHash) {
          try {
            const blk = await rpcCall<{ hash?: string } | null>(
              params.chainId,
              'eth_getBlockByNumber',
              [`0x${params.cursorBlock.toString(16)}`, false],
              'rpc',
              params.signal,
            );
            if (blk.result?.hash && blk.result.hash.toLowerCase() !== params.cursorBlockHash.toLowerCase()) {
              reorgDetected = true;
            }
          } catch { /* best effort */ }
        }
        const backtrack = reorgDetected ? 12 : TOKEN_REGIME_LOG_OVERLAP_BLOCKS;
        startBlock = Math.max(1, params.cursorBlock - backtrack);
      } else {
        startBlock = Math.max(1, latestBlock - TOKEN_REGIME_LOG_COLD_START_LOOKBACK_BLOCKS);
      }

      const maxSpan = TOKEN_REGIME_LOG_CHUNK_BLOCKS * TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL;
      let truncated = false;
      if (latestBlock - startBlock + 1 > maxSpan) {
        startBlock = latestBlock - maxSpan + 1;
        truncated = true;
      }

      const events: RawTransferLog[] = [];
      let scannedTo = startBlock - 1;
      let endpointLabel = latestHex.endpointLabel;
      const nowMs = now();

      for (let chunk = 0; chunk < TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL; chunk++) {
        const fromBlock = startBlock + chunk * TOKEN_REGIME_LOG_CHUNK_BLOCKS;
        if (fromBlock > latestBlock) break;
        const toBlock = Math.min(latestBlock, fromBlock + TOKEN_REGIME_LOG_CHUNK_BLOCKS - 1);
        const logRes = await rpcCall<Array<{
          address?: string;
          topics?: string[];
          data?: string;
          blockNumber?: string;
          transactionHash?: string;
          logIndex?: string;
          removed?: boolean;
        }>>(
          params.chainId,
          'eth_getLogs',
          [{
            address: addr,
            topics: [ERC20_TRANSFER_TOPIC],
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
          }],
          'logs',
          params.signal,
        );
        endpointLabel = logRes.endpointLabel;
        scannedTo = toBlock;

        for (const log of logRes.result ?? []) {
          if (log.removed === true) continue;
          if (!log.topics || log.topics.length < 3 || !log.transactionHash || !log.blockNumber) continue;
          const fromHex = log.topics[1]!;
          const toHex = log.topics[2]!;
          if (fromHex.length < 42 || toHex.length < 42) continue;
          const fromAddress = `0x${fromHex.slice(-40).toLowerCase()}`;
          const toAddress = `0x${toHex.slice(-40).toLowerCase()}`;
          const rawData = typeof log.data === 'string' ? log.data.trim() : '';
          let rawVal: bigint | null = null;
          if (/^0x[0-9a-fA-F]{64,}$/.test(rawData)) {
            rawVal = decodeUint256(rawData, 0);
          } else if (/^0x[0-9a-fA-F]+$/.test(rawData)) {
            try { rawVal = BigInt(rawData); } catch { rawVal = null; }
          } else if (rawData) {
            rawVal = parseRawBigInt(rawData);
          }
          if (rawVal === null || rawVal <= 0n) continue;
          const amountTokens = scaleBigInt(rawVal, params.decimals, 6);
          if (!Number.isFinite(amountTokens) || amountTokens <= 0) continue;
          const blockNum = Number(BigInt(log.blockNumber));
          const logIndex = log.logIndex ? Number(BigInt(log.logIndex)) : 0;
          const approxTs = nowMs - Math.max(0, latestBlock - blockNum) * meta.blockTimeSec * 1_000;
          events.push({
            chainId: params.chainId,
            tokenAddress: addr,
            txHash: log.transactionHash.toLowerCase(),
            logIndex,
            blockNumber: blockNum,
            timestamp: approxTs,
            fromAddress,
            toAddress,
            amountTokens,
          });
        }
      }

      let lastBlockHash: string | null = null;
      if (scannedTo > 0) {
        try {
          const tip = await rpcCall<{ hash?: string } | null>(
            params.chainId,
            'eth_getBlockByNumber',
            [`0x${scannedTo.toString(16)}`, false],
            'rpc',
            params.signal,
          );
          lastBlockHash = tip.result?.hash?.toLowerCase() ?? null;
        } catch { /* ignore */ }
      }

      return {
        ok: true,
        events,
        lastBlock: scannedTo > 0 ? scannedTo : latestBlock,
        lastBlockHash,
        reorgDetected,
        truncated,
        endpointLabel,
        error: null,
      };
    } catch (error) {
      return {
        ok: false,
        events: [],
        lastBlock: params.cursorBlock,
        lastBlockHash: params.cursorBlockHash,
        reorgDetected: false,
        truncated: false,
        endpointLabel: null,
        error: sanitizeTokenRegimeError(error, `链 ${params.chainId} 转账扫描失败`),
      };
    }
  }

  async function fetchHolders(params: {
    chainId: TokenRegimeChainId;
    tokenAddress: string;
    decimals: number;
    customBlockscoutUrl?: string | null;
    fallbackAddresses: readonly string[];
    signal?: AbortSignal;
  }): Promise<OnchainHolderFetchOutput> {
    const addr = normalizeEvmAddress(params.tokenAddress);
    const meta = TOKEN_REGIME_CHAIN_META[params.chainId];
    const bsBase = (params.customBlockscoutUrl?.trim() || meta.defaultBlockscoutUrl)?.replace(/\/+$/, '') || null;
    const bsCooldownKey = `blockscout:${params.chainId}`;

    // 1. 尝试 Blockscout v2（BSC 无官方免费托管时跳过；遇 401/403/429 冷却 20 分钟并无条件降级 RPC Multicall3）
    if (bsBase && !isCooling(bsCooldownKey)) {
      try {
        const headers: Record<string, string> = {};
        const keyQuery = blockscoutKey ? `?apikey=${encodeURIComponent(blockscoutKey)}` : '';
        const [tokenInfo, holdersResp] = await Promise.all([
          fetchJson<{ total_supply?: string; decimals?: string }>(
            `${bsBase}/api/v2/tokens/${addr}${keyQuery}`,
            { headers },
            DEFAULT_TIMEOUT_MS,
            params.signal,
          ).catch(() => null),
          fetchJson<{ items?: Array<{ address?: { hash?: string }; value?: string }> }>(
            `${bsBase}/api/v2/tokens/${addr}/holders${keyQuery}`,
            { headers },
            DEFAULT_TIMEOUT_MS,
            params.signal,
          ),
        ]);
        const rawSupply = tokenInfo?.total_supply ? parseRawBigInt(tokenInfo.total_supply) : null;
        const totalSupply = rawSupply !== null && rawSupply > 0n ? scaleBigInt(rawSupply, params.decimals, 4) : null;
        const holders: Array<{ address: string; balanceTokens: number; sharePct: number | null }> = [];
        for (const item of (holdersResp?.items ?? []).slice(0, 50)) {
          const hash = item.address?.hash;
          if (!hash || !isValidEvmAddress(hash)) continue;
          const rawVal = parseRawBigInt(item.value ?? '0');
          if (rawVal === null || rawVal <= 0n) continue;
          const bal = scaleBigInt(rawVal, params.decimals, 4);
          holders.push({
            address: normalizeEvmAddress(hash),
            balanceTokens: bal,
            sharePct: totalSupply && totalSupply > 0 ? (bal / totalSupply) * 100 : null,
          });
        }
        if (holders.length > 0) {
          return {
            ok: true,
            sourceMode: 'blockscout_v2',
            totalSupply,
            holders,
            error: null,
            blockscoutCooldownUntil: null,
          };
        }
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 401 || error.status === 403 || error.status === 429)) {
          setCooldown(bsCooldownKey, BLOCKSCOUT_COOLDOWN_MS);
        } else {
          setCooldown(bsCooldownKey, 15 * 60_000);
        }
      }
    }

    // 2. 公共 EVM RPC + Multicall3 降级兜底：读取 totalSupply() + 已知标签与近期活跃大户 balanceOf()
    try {
      const uniqueAddrs = [...new Set(
        params.fallbackAddresses
          .filter(a => isValidEvmAddress(a))
          .map(a => normalizeEvmAddress(a)),
      )].slice(0, 100);

      const calls: Multicall3Call[] = [
        { target: addr, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
        ...uniqueAddrs.map(holder => ({
          target: addr,
          allowFailure: true,
          callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(holder)]),
        })),
      ];
      const callData = encodeAggregate3(calls);
      const res = await rpcCall<string>(
        params.chainId,
        'eth_call',
        [{ to: MULTICALL3_ADDRESS, data: callData }, 'latest'],
        'rpc',
        params.signal,
      );
      const decoded = decodeAggregate3(res.result, calls.length);
      let totalSupply: number | null = null;
      if (decoded[0]?.success && decoded[0].returnData.length >= 66) {
        const rawSupply = decodeUint256(decoded[0].returnData);
        if (rawSupply > 0n) totalSupply = scaleBigInt(rawSupply, params.decimals, 4);
      }
      const holders: Array<{ address: string; balanceTokens: number; sharePct: number | null }> = [];
      for (let i = 0; i < uniqueAddrs.length; i++) {
        const entry = decoded[i + 1];
        if (!entry?.success || entry.returnData.length < 66) continue;
        const rawBal = decodeUint256(entry.returnData);
        if (rawBal <= 0n) continue;
        const bal = scaleBigInt(rawBal, params.decimals, 4);
        holders.push({
          address: uniqueAddrs[i]!,
          balanceTokens: bal,
          sharePct: totalSupply && totalSupply > 0 ? (bal / totalSupply) * 100 : null,
        });
      }
      holders.sort((a, b) => b.balanceTokens - a.balanceTokens);
      return {
        ok: true,
        sourceMode: 'rpc_multicall3',
        totalSupply,
        holders: holders.slice(0, 50),
        error: null,
        blockscoutCooldownUntil: cooldowns.get(bsCooldownKey) ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        sourceMode: 'rpc_multicall3',
        totalSupply: null,
        holders: [],
        error: sanitizeTokenRegimeError(error, `链 ${params.chainId} Multicall3 持仓读取失败`),
        blockscoutCooldownUntil: cooldowns.get(bsCooldownKey) ?? null,
      };
    }
  }

  async function fetchDexScreenerBatch(addresses: readonly string[], signal?: AbortSignal): Promise<DexTokenBatchResult> {
    const byAddress: DexTokenBatchResult['byAddress'] = new Map();
    const clean = [...new Set(addresses.filter(isValidEvmAddress).map(normalizeEvmAddress))];
    if (clean.length === 0) return { byAddress, error: null };
    if (isCooling('dexscreener')) {
      return { byAddress, error: 'DexScreener 冷却中' };
    }
    try {
      for (let i = 0; i < clean.length; i += 30) {
        const batch = clean.slice(i, i + 30);
        const resp = await fetchJson<{
          pairs?: Array<{
            chainId?: string;
            dexId?: string;
            pairAddress?: string;
            baseToken?: { address?: string };
            quoteToken?: { symbol?: string };
            priceUsd?: string;
            fdv?: number;
            liquidity?: { usd?: number };
            volume?: { m5?: number; h1?: number; h6?: number; h24?: number };
            txns?: {
              m5?: { buys?: number; sells?: number };
              h1?: { buys?: number; sells?: number };
              h24?: { buys?: number; sells?: number };
            };
          }>;
        }>(`https://api.dexscreener.com/latest/dex/tokens/${batch.join(',')}`, {}, DEFAULT_TIMEOUT_MS, signal);

        const grouped = new Map<string, DexPoolEntry[]>();
        for (const p of resp?.pairs ?? []) {
          const baseAddr = p.baseToken?.address ? normalizeEvmAddress(p.baseToken.address) : '';
          if (!baseAddr || !batch.includes(baseAddr)) continue;
          const cid = chainIdFromDexScreener(p.chainId);
          if (!cid) continue;
          const liq = toNum(p.liquidity?.usd) ?? 0;
          if (liq < 1_000) continue;
          const entry: DexPoolEntry = {
            dexId: p.dexId || 'dex',
            pairAddress: p.pairAddress || '',
            chainId: cid,
            quoteSymbol: p.quoteToken?.symbol || 'USD',
            priceUsd: toNum(p.priceUsd),
            liquidityUsd: liq,
            volumeM5: toNum(p.volume?.m5) ?? 0,
            volumeH1: toNum(p.volume?.h1) ?? 0,
            volumeH6: toNum(p.volume?.h6) ?? 0,
            volumeH24: toNum(p.volume?.h24) ?? 0,
            buysM5: Math.max(0, Math.round(toNum(p.txns?.m5?.buys) ?? 0)),
            sellsM5: Math.max(0, Math.round(toNum(p.txns?.m5?.sells) ?? 0)),
            buysH1: Math.max(0, Math.round(toNum(p.txns?.h1?.buys) ?? 0)),
            sellsH1: Math.max(0, Math.round(toNum(p.txns?.h1?.sells) ?? 0)),
            buysH24: Math.max(0, Math.round(toNum(p.txns?.h24?.buys) ?? 0)),
            sellsH24: Math.max(0, Math.round(toNum(p.txns?.h24?.sells) ?? 0)),
            fdvUsd: toNum(p.fdv),
          };
          const arr = grouped.get(baseAddr) ?? [];
          arr.push(entry);
          grouped.set(baseAddr, arr);
        }

        for (const [addr, pools] of grouped) {
          pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
          const top5 = pools.slice(0, 5);
          const sum = {
            liquidityUsd: 0,
            volumeM5: 0,
            volumeH1: 0,
            volumeH6: 0,
            volumeH24: 0,
            buysM5: 0,
            sellsM5: 0,
            buysH1: 0,
            sellsH1: 0,
            buysH24: 0,
            sellsH24: 0,
            fdvUsd: top5.find(x => x.fdvUsd !== null)?.fdvUsd ?? null,
            pools: top5,
          };
          for (const pool of top5) {
            sum.liquidityUsd += pool.liquidityUsd;
            sum.volumeM5 += pool.volumeM5;
            sum.volumeH1 += pool.volumeH1;
            sum.volumeH6 += pool.volumeH6;
            sum.volumeH24 += pool.volumeH24;
            sum.buysM5 += pool.buysM5;
            sum.sellsM5 += pool.sellsM5;
            sum.buysH1 += pool.buysH1;
            sum.sellsH1 += pool.sellsH1;
            sum.buysH24 += pool.buysH24;
            sum.sellsH24 += pool.sellsH24;
          }
          byAddress.set(addr, sum);
        }
      }
      return { byAddress, error: null };
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 429) {
        setCooldown('dexscreener', error.retryAfterMs ?? DEX_COOLDOWN_MS);
      }
      return { byAddress, error: sanitizeTokenRegimeError(error, 'DexScreener 批量读取失败') };
    }
  }

  async function loadLlamaProtocols(signal?: AbortSignal) {
    if (llamaProtocolsCache && now() - llamaProtocolsCache.fetchedAt < LLAMA_PROTOCOLS_TTL_MS) {
      return llamaProtocolsCache.items;
    }
    if (isCooling('defillama')) return llamaProtocolsCache?.items ?? [];
    try {
      const list = await fetchJson<Array<{ slug?: string; name?: string; symbol?: string; tvl?: number; category?: string }>>(
        'https://api.llama.fi/protocols',
        {},
        12_000,
        signal,
      );
      const items = (Array.isArray(list) ? list : [])
        .filter(p => typeof p.slug === 'string' && p.slug)
        .map(p => ({
          slug: p.slug!,
          name: p.name || p.slug!,
          symbol: (p.symbol || '').toUpperCase(),
          tvlUsd: toNum(p.tvl),
          category: p.category || null,
        }));
      llamaProtocolsCache = { fetchedAt: now(), items };
      return items;
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 429) {
        setCooldown('defillama', error.retryAfterMs ?? LLAMA_COOLDOWN_MS);
      }
      return llamaProtocolsCache?.items ?? [];
    }
  }

  async function fetchLlamaValuation(
    slug: string | null,
    chainHint?: { chainId: TokenRegimeChainId; tokenAddress: string } | null,
    signal?: AbortSignal,
  ): Promise<LlamaValuationResult> {
    if (!slug) {
      return { ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: '不适用 TVL', error: null };
    }
    if (isCooling('defillama')) {
      return { ok: false, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'DefiLlama 冷却中', error: 'DefiLlama 限流冷却中' };
    }
    try {
      const data = await fetchJson<{
        currentChainTvls?: Record<string, number>;
        tvl?: Array<{ totalLiquidityUSD?: number }>;
        mcap?: number;
        fdv?: number;
      }>(`https://api.llama.fi/protocol/${encodeURIComponent(slug)}`, {}, DEFAULT_TIMEOUT_MS, signal);

      let tvlUsd: number | null = null;
      if (data?.currentChainTvls && typeof data.currentChainTvls === 'object') {
        let sum = 0;
        let hasValid = false;
        for (const [k, v] of Object.entries(data.currentChainTvls)) {
          if (k.includes('-') || k === 'borrowed' || k === 'staking' || k === 'pool2') continue;
          const n = toNum(v);
          if (n !== null && n >= 0) {
            sum += n;
            hasValid = true;
          }
        }
        if (hasValid) tvlUsd = sum;
      }
      if (tvlUsd === null && Array.isArray(data?.tvl) && data.tvl.length > 0) {
        tvlUsd = toNum(data.tvl[data.tvl.length - 1]?.totalLiquidityUSD);
      }

      const fdvUsd = toNum(data?.fdv);
      const mcapUsd = toNum(data?.mcap);

      // 可选补充 coins.llama.fi 价格校核（供 FDV 缺省时以 totalSupply * priceUsd 推算）
      let priceUsd: number | null = null;
      if (chainHint && fdvUsd === null) {
        const chainName = TOKEN_REGIME_CHAIN_META[chainHint.chainId].llamaChain;
        const coinKey = `${chainName}:${normalizeEvmAddress(chainHint.tokenAddress)}`;
        const coinResp = await fetchJson<{ coins?: Record<string, { price?: number }> }>(
          `https://coins.llama.fi/prices/current/${encodeURIComponent(coinKey)}`,
          {},
          5_000,
          signal,
        ).catch(() => null);
        priceUsd = toNum(coinResp?.coins?.[coinKey]?.price);
      }

      return {
        ok: true,
        tvlUsd,
        fdvUsd,
        mcapUsd,
        priceUsd,
        source: 'DefiLlama',
        error: null,
      };
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 429) {
        setCooldown('defillama', error.retryAfterMs ?? LLAMA_COOLDOWN_MS);
      }
      return {
        ok: false,
        tvlUsd: null,
        fdvUsd: null,
        mcapUsd: null,
        source: 'DefiLlama 失败',
        error: sanitizeTokenRegimeError(error, 'DefiLlama 协议估值读取失败'),
      };
    }
  }

  async function searchCandidates(query: string, signal?: AbortSignal): Promise<SearchCandidateResult> {
    const q = query.trim();
    const qUpper = q.toUpperCase();
    const errors: string[] = [];
    const contracts: SearchCandidateResult['contracts'] = [];
    const protocols: SearchCandidateResult['protocols'] = [];

    if (!q) return { query: q, contracts, protocols, errors };

    const [dexRes, llamaRes] = await Promise.allSettled([
      isCooling('dexscreener')
        ? Promise.reject(new Error('DexScreener 冷却中'))
        : fetchJson<{
            pairs?: Array<{
              chainId?: string;
              dexId?: string;
              pairAddress?: string;
              baseToken?: { address?: string; symbol?: string; name?: string };
              priceUsd?: string;
              fdv?: number;
              liquidity?: { usd?: number };
            }>;
          }>(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`, {}, DEFAULT_TIMEOUT_MS, signal),
      loadLlamaProtocols(signal),
    ]);

    if (dexRes.status === 'fulfilled') {
      const bestByChainAddr = new Map<string, SearchCandidateResult['contracts'][number]>();
      for (const pair of dexRes.value?.pairs ?? []) {
        const cid = chainIdFromDexScreener(pair.chainId);
        const addr = pair.baseToken?.address;
        if (!cid || !addr || !isValidEvmAddress(addr)) continue;
        const normAddr = normalizeEvmAddress(addr);
        const liq = toNum(pair.liquidity?.usd) ?? 0;
        const key = `${cid}:${normAddr}`;
        const prev = bestByChainAddr.get(key);
        if (!prev || liq > prev.liquidityUsd) {
          bestByChainAddr.set(key, {
            chainId: cid,
            chainName: TOKEN_REGIME_CHAIN_META[cid].short,
            tokenAddress: normAddr,
            symbol: (pair.baseToken?.symbol || '').toUpperCase(),
            name: pair.baseToken?.name || shortHex(normAddr),
            liquidityUsd: liq,
            priceUsd: toNum(pair.priceUsd),
            dexId: pair.dexId || 'dex',
            pairAddress: pair.pairAddress || '',
            fdvUsd: toNum(pair.fdv),
          });
        }
      }
      contracts.push(
        ...[...bestByChainAddr.values()]
          .sort((a, b) => b.liquidityUsd - a.liquidityUsd)
          .slice(0, 12),
      );
    } else {
      if (dexRes.reason instanceof HttpStatusError && dexRes.reason.status === 429) {
        setCooldown('dexscreener', dexRes.reason.retryAfterMs ?? DEX_COOLDOWN_MS);
      }
      errors.push(`DexScreener 搜索失败：${sanitizeTokenRegimeError(dexRes.reason)}`);
    }

    if (llamaRes.status === 'fulfilled') {
      const matched = llamaRes.value
        .filter(p => p.symbol === qUpper || p.slug.toUpperCase().includes(qUpper) || p.name.toUpperCase().includes(qUpper))
        .sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0))
        .slice(0, 8);
      protocols.push(...matched);
    } else {
      errors.push(`DefiLlama 协议搜索失败：${sanitizeTokenRegimeError(llamaRes.reason)}`);
    }

    return { query: q, contracts, protocols, errors };
  }

  return {
    fetchBulkPerpMarkets,
    fetchBinanceOpenInterestBatch,
    fetchTokenPerpHistory,
    scanErc20Transfers,
    fetchHolders,
    fetchDexScreenerBatch,
    fetchLlamaValuation,
    searchCandidates,
    getCooldownSnapshot() {
      const t = now();
      const out: Record<string, number> = {};
      for (const [k, until] of cooldowns) {
        if (until > t) out[k] = until;
      }
      return out;
    },
    async close() {
      if (ownedPool) await ownedPool.close();
    },
  };
}
