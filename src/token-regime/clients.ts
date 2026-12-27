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
import { discoverLinearContracts } from '../vendor/perpetual-contracts.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { isFreshPerpTime, normalizeFunding } from './perp.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import { logScanPlan } from './onchain.ts';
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
  TOKEN_REGIME_LOG_COLD_START_LOOKBACK_BLOCKS,
  TOKEN_REGIME_LOG_OVERLAP_BLOCKS,
  validBlockscoutUrl,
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
  fundingAt?: number | null;
  nextFundingAt?: number | null;
  fundingRateRaw?: number | null;
  fundingIntervalHours?: number | null;
  fundingSource?: string | null;
  oiContracts?: number | null;
  contractSize?: number | null;
  oiCoin: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  updatedAt: number;
}

export interface BulkPerpSnapshotResult {
  rows: BulkMarketVenueRow[];
  venueStatus: Record<string, { ok: boolean; at: number | null; cooldownUntil: number | null; error: string | null }>;
}

interface BinanceOpenInterest {
  symbol: string;
  oiCoin: number;
  observedAt: number;
}

/** 生产客户端返回带来源时间的单币 OI，数字值仅兼容既有离线替身。 */
export type BinanceOiBatch = ReadonlyMap<string, BinanceOpenInterest | number>;

export interface VenueHistoryRequest {
  /** 常规 K 线与 OI 根数。修补时仅将 OI 请求扩至 100 根。 */
  limit: number;
  gaps?: readonly PerpBarSample[];
  /** 未到 4h 采样时点的补拉只请求历史 OI。 */
  oiOnly?: boolean;
}

export interface VenuePerpHistoryResult {
  exchange: string;
  ok: boolean;
  /** 仅当交易所明确确认无此合约（如 code=0/retCode=0 空表或已知无合约业务码）时为 true；临时失败/限流/其他业务错误必须为 false。 */
  notListed?: boolean;
  bars: PerpBarSample[];
  latestOiCoin: number | null;
  latestFunding8h: number | null;
  error: string | null;
}

function parseOi(raw: unknown): number | null {
  const n = toNum(raw);
  return n !== null && n >= 0 ? n : null;
}

/** Bybit V5 合约持仓量默认返回双边口径（多+空=2×单边）；优先使用单边字段，否则折半对齐 Binance/OKX/Gate 单边口径（#77 §六 P1-17）。 */
function normalizeBybitSingleOi(singleRaw: unknown, doubleRaw: unknown): number | null {
  const single = parseOi(singleRaw);
  if (single !== null) return single;
  const dbl = parseOi(doubleRaw);
  return dbl !== null ? dbl / 2 : null;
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
  firstBlock?: number;
  firstBlockAt?: number;
  lastBlockAt?: number;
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

type DexBinding = { chainId: TokenRegimeChainId; tokenAddress: string };

export function dexBindingKey(binding: DexBinding): string {
  return `${binding.chainId}:${normalizeEvmAddress(binding.tokenAddress)}`;
}

// 这些字段共同决定同一组池的合计。缺数时沿用批量失败路径，不能用零补齐或剔除缺数池。
function requireDexMetric(value: unknown, field: string): number {
  const n = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim()) ? null : toNum(value);
  if (n === null || n < 0 || (field.startsWith('txns.') && !Number.isSafeInteger(n))) {
    throw new Error(`DexScreener 的 ${field} 缺失或无效`);
  }
  return n;
}

export interface DexTokenBatchResult {
  /** key = chainId:tokenAddress，小写合约地址。先保留各链池，跨绑定的 Top 5 在观察币范围内统一取。 */
  byAddress: Map<string, { pools: DexPoolEntry[] }>;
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
  fetchBinanceOpenInterestBatch(symbols: readonly string[], signal?: AbortSignal): Promise<BinanceOiBatch>;
  fetchTokenPerpHistory(
    tokenId: string,
    symbol: string,
    interval: PerpHistoryInterval,
    limit: number,
    signal?: AbortSignal,
    plan?: ReadonlyMap<string, VenueHistoryRequest>,
  ): Promise<VenuePerpHistoryResult[]>;
  scanErc20Transfers(params: {
    chainId: TokenRegimeChainId;
    tokenAddress: string;
    decimals: number;
    cursorBlock: number | null;
    cursorBlockHash: string | null;
    pendingStart?: number | null;
    retryBlocks?: number | null;
    onColdStart?: (block: number) => void;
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
  fetchDexScreenerBatch(bindings: readonly DexBinding[], signal?: AbortSignal): Promise<DexTokenBatchResult>;
  fetchLlamaValuation(slug: string | null, chainHint?: { chainId: TokenRegimeChainId; tokenAddress: string } | null, signal?: AbortSignal): Promise<LlamaValuationResult>;
  searchCandidates(query: string, signal?: AbortSignal): Promise<SearchCandidateResult>;
  getCooldownSnapshot(): Record<string, number>;
  restoreVenueCooldowns?(untilByVenue: Record<string, number>): void;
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

function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  const trimmed = header?.trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) return Math.min(900_000, Math.max(5_000, Math.round(sec * 1_000)));
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    if (diff > 0) return Math.min(900_000, Math.max(5_000, Math.round(diff)));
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
    const until = Math.max(cooldowns.get(key) ?? 0, now() + ms);
    cooldowns.set(key, until);
    return until;
  }

  async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS, parentSignal?: AbortSignal): Promise<T> {
    parentSignal?.throwIfAborted();
    const signal = anySignal([parentSignal], timeoutMs);
    const response = await rawFetch(url, {
      ...init,
      redirect: 'error',
      signal,
      headers: {
        accept: 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      const retryMs = parseRetryAfterMs(response.headers.get('retry-after'), now());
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
        parentSignal?.throwIfAborted();
        lastErr = error;
        setCooldown(cdKey, RPC_NODE_COOLDOWN_MS);
      }
    }
    throw new Error(sanitizeTokenRegimeError(lastErr, `链 ${chainId} 公共 RPC 全部失败`));
  }

  // 每轮现查，绝不在规格失败时沿用上一轮乘数或周期。目录适配器已检查合约类型、状态及分页。
  async function contractSpecs(venue: 'gate' | 'bybit', signal?: AbortSignal) {
    const markets = await discoverLinearContracts(venue, {
      fetchImpl: (url, init) => {
        init.signal?.throwIfAborted();
        return rawFetch(url, init);
      },
      signal: anySignal([signal], DEFAULT_TIMEOUT_MS),
      now: now(),
    }).catch(() => []);
    return new Map(markets.filter(m => !m.delisting && m.comparable !== false).map(m => [m.symbol, m]));
  }

  // runPoll 给全市场、各币及两种历史粒度传同一信号，在本轮内共享快照，不跨轮复用。
  type BinanceFunding = Map<string, ReturnType<typeof normalizeFunding>>;
  const fundingByPoll = new WeakMap<AbortSignal, BinanceFunding>();
  async function fetchBinanceFunding(signal?: AbortSignal, symbol?: string): Promise<BinanceFunding> {
    type Premium = { symbol?: string; lastFundingRate?: string; time?: number; nextFundingTime?: number };
    const [prem, info] = await Promise.all([
      fetchJson<Premium | Premium[]>(
        'https://fapi.binance.com/fapi/v1/premiumIndex' + (symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''),
        {}, DEFAULT_TIMEOUT_MS, signal,
      ).catch(() => null),
      fetchJson<Array<{ symbol?: string; fundingIntervalHours?: number }>>(
        'https://fapi.binance.com/fapi/v1/fundingInfo', {}, DEFAULT_TIMEOUT_MS, signal,
      ).catch(() => null),
    ]);
    const hours = new Map<string, number | null>();
    for (const row of Array.isArray(info) ? info : []) {
      if (row?.symbol) hours.set(row.symbol, hours.has(row.symbol) ? null : toNum(row.fundingIntervalHours));
    }
    const rates: BinanceFunding = new Map();
    for (const row of Array.isArray(prem) ? prem : symbol && prem ? [prem] : []) {
      const contract = row?.symbol ?? symbol;
      if (!contract || (symbol && symbol !== contract)) continue;
      rates.set(contract, normalizeFunding(
        toNum(row.lastFundingRate), hours.get(contract), 'binance_funding_info', toNum(row.time), now(), toNum(row.nextFundingTime),
      ));
    }
    return rates;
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
        const missingSize = list.filter(r => r.oiContracts != null && r.contractSize == null).length;
        const missingHours = list.filter(r => r.fundingRateRaw != null && r.fundingIntervalHours == null).length;
        const warnings = [
          missingSize ? `${missingSize} 个合约缺有效乘数，OI 未知` : '',
          missingHours ? `${missingHours} 个合约缺结算周期，费率未折算` : '',
        ].filter(Boolean);
        venueStatus[venue] = { ok: !warnings.length, at: now(), cooldownUntil: null, error: warnings.join('，') || null };
      } catch (error) {
        if (signal?.aborted) return;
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
        if ((oiResp?.code !== undefined && oiResp.code !== '0') || (tkResp?.code !== undefined && tkResp.code !== '0')) {
          throw new Error(`OKX 批量接口返回业务错误（oi=${oiResp?.code ?? '0'}, tickers=${tkResp?.code ?? '0'}）`);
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
          const oiCoin = parseOi(item.oiCcy);
          const oiUsd = parseOi(item.oiUsd) ?? (oiCoin !== null && price !== null && price >= 0 ? oiCoin * price : null);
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
          time?: number;
          retCode?: number;
          retMsg?: string;
          result?: {
            list?: Array<{
              symbol?: string;
              lastPrice?: string;
              markPrice?: string;
              price24hPcnt?: string;
              fundingRate?: string;
              fundingIntervalHour?: string;
              nextFundingTime?: string;
              singleOpenInterest?: string;
              singleOpenInterestValue?: string;
              openInterest?: string;
              openInterestValue?: string;
              turnover24h?: string;
            }>;
          };
        }>('https://api.bybit.com/v5/market/tickers?category=linear', {}, DEFAULT_TIMEOUT_MS, signal);
        if (resp.retCode === 10006) throw new HttpStatusError(429, 'Bybit 10006 限流');
        if (resp.retCode !== undefined && resp.retCode !== 0) throw new Error('Bybit tickers 不可用');
        const observedAt = resp.time === undefined ? at : toNum(resp.time);
        if (!isFreshPerpTime(observedAt, now())) throw new Error('Bybit tickers 来源时间无效或过期');
        const needsSpecs = resp.result?.list?.some(t => t.fundingIntervalHour == null && toNum(t.fundingRate) !== null);
        const specs = needsSpecs && !signal?.aborted ? await contractSpecs('bybit', signal) : null;
        const out: BulkMarketVenueRow[] = [];
        for (const item of resp.result?.list ?? []) {
          if (!item.symbol || !item.symbol.endsWith('USDT')) continue;
          const base = extractBaseFromSymbol(item.symbol);
          if (!base) continue;
          const price = toNum(item.markPrice) ?? toNum(item.lastPrice);
          const pcnt = toNum(item.price24hPcnt);
          const fr = toNum(item.fundingRate);
          const hasTickerHours = item.fundingIntervalHour != null;
          const hours = hasTickerHours ? toNum(item.fundingIntervalHour) : specs?.get(item.symbol)?.fundingIntervalHours;
          const oiCoin = normalizeBybitSingleOi(item.singleOpenInterest, item.openInterest);
          const oiUsd = normalizeBybitSingleOi(item.singleOpenInterestValue, item.openInterestValue)
            ?? (oiCoin !== null && price !== null ? oiCoin * price : null);
          out.push({
            exchange: 'bybit',
            symbol: item.symbol,
            base,
            price,
            change24hPct: pcnt !== null ? pcnt * 100 : null,
            ...normalizeFunding(fr, hours, hasTickerHours ? 'bybit_ticker' : 'bybit_instruments', observedAt, now(), toNum(item.nextFundingTime)),
            oiCoin,
            oiUsd,
            volume24hUsd: toNum(item.turnover24h),
            updatedAt: observedAt,
          });
        }
        return out;
      }),

      // Gate: total_size 是张数，contracts.quanto_multiplier 是每张基础币数。
      runVenue('gate', async () => {
        const [specs, list] = await Promise.all([contractSpecs('gate', signal), fetchJson<Array<{
          contract?: string;
          last?: string;
          mark_price?: string;
          change_percentage?: string;
          funding_rate?: string;
          total_size?: string;
          volume_24h_quote?: string;
          volume_24h_settle?: string;
        }>>('https://api.gateio.ws/api/v4/futures/usdt/tickers', {}, DEFAULT_TIMEOUT_MS, signal)]);
        const out: BulkMarketVenueRow[] = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (!item.contract || !item.contract.endsWith('_USDT')) continue;
          const base = extractBaseFromSymbol(item.contract);
          if (!base) continue;
          const price = toNum(item.mark_price) ?? toNum(item.last);
          const totalSize = toNum(item.total_size);
          const spec = specs.get(item.contract);
          const contractSize = toNum(spec?.contractSize);
          const oiContracts = totalSize !== null && totalSize >= 0 ? totalSize : null;
          const coins = oiContracts !== null && contractSize !== null && contractSize > 0 ? oiContracts * contractSize : null;
          const oiCoin = coins !== null && Number.isFinite(coins) ? coins : null;
          const fr = toNum(item.funding_rate);
          out.push({
            exchange: 'gate',
            symbol: item.contract,
            base,
            price,
            change24hPct: toNum(item.change_percentage),
            ...normalizeFunding(fr, spec?.fundingIntervalHours, 'gate_contracts', at, now()),
            oiContracts,
            contractSize,
            oiCoin,
            oiUsd: oiCoin !== null && price !== null && price > 0 && Number.isFinite(oiCoin * price) ? oiCoin * price : null,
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
          const oiCoin = parseOi(ctx.openInterest);
          out.push({
            exchange: 'hyperliquid',
            symbol: `${name}-PERP`,
            base: name,
            price,
            change24hPct: price !== null && prevDay !== null && prevDay > 0 ? ((price - prevDay) / prevDay) * 100 : null,
            ...normalizeFunding(fr1h, 1, 'hyperliquid', at, now()),
            oiCoin,
            oiUsd: oiCoin !== null && price !== null && price >= 0 ? oiCoin * price : null,
            volume24hUsd: toNum(ctx.dayNtlVlm),
            updatedAt: at,
          });
        }
        return out;
      }),

      // Binance: ticker/24hr（全市场 24h 涨跌与成交额）
      runVenue('binance', async () => {
        const [funding, list] = await Promise.all([fetchBinanceFunding(signal), fetchJson<Array<{
          symbol?: string;
          lastPrice?: string;
          priceChangePercent?: string;
          quoteVolume?: string;
        }>>('https://fapi.binance.com/fapi/v1/ticker/24hr', {}, DEFAULT_TIMEOUT_MS, signal)]);
        if (signal) fundingByPoll.set(signal, funding);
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
            ...(funding.get(item.symbol) ?? { fundingRate8h: null, fundingAnnualizedPct: null }),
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

  async function fetchBinanceOpenInterest(symbol: string, signal?: AbortSignal): Promise<BinanceOpenInterest | null> {
    const data = await fetchJson<{ symbol?: string; openInterest?: string; time?: number }>(
      `https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(symbol)}`,
      {},
      6_000,
      signal,
    );
    const observedAt = toNum(data?.time);
    const oiCoin = parseOi(data?.openInterest);
    if (data?.symbol !== symbol || !isFreshPerpTime(observedAt, now()) || oiCoin === null) return null;
    return { symbol, oiCoin, observedAt };
  }

  async function fetchBinanceOpenInterestBatch(symbols: readonly string[], signal?: AbortSignal): Promise<BinanceOiBatch> {
    const out = new Map<string, BinanceOpenInterest>();
    if (isCooling('venue:binance')) return out;
    const capped = symbols.slice(0, 20);
    for (const sym of capped) {
      if (signal?.aborted) break;
      try {
        const oi = await fetchBinanceOpenInterest(`${sym}USDT`, signal);
        if (oi) out.set(sym, oi);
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
    plan?: ReadonlyMap<string, VenueHistoryRequest>,
  ): Promise<VenuePerpHistoryResult[]> {
    const cleanSym = symbol.trim().toUpperCase();
    const step = intervalMs(interval);
    const results: VenuePerpHistoryResult[] = [];
    const candleLimit = (ex: string) => Math.max(10, Math.min(200, plan?.get(ex)?.limit ?? limit));
    const oiParams = (ex: string) => {
      const gaps = plan?.get(ex)?.gaps;
      const count = gaps?.length ? 100 : Math.min(ex === 'okx' ? 100 : 200, candleLimit(ex));
      const end = gaps?.length ? gaps[0]!.bucketTs + count * step - 1 : null;
      // 只用原有的一次 OI 请求。跨桶后把末端锚回旧缺口，防止最早的样本滚出最近 100 根。
      return `limit=${count}` + (end !== null && end < now() ? `&${ex === 'okx' ? 'end' : 'endTime'}=${end}` : '');
    };
    const mergeGaps = (ex: string, bars: PerpBarSample[], read: (ts: number) =>
      { oiCoin: number | null; oiUsd: number | null } | undefined) => {
      const gaps = plan?.get(ex)?.gaps;
      if (!gaps?.length) return;
      const returned = new Set(bars.map(b => b.bucketTs));
      for (const gap of gaps) {
        if (returned.has(gap.bucketTs)) continue;
        const oi = read(gap.bucketTs);
        if (oi?.oiCoin == null || oi.oiCoin < 0) continue;
        const oiUsd = oi.oiUsd ?? (gap.closePrice !== null ? gap.closePrice * oi.oiCoin : null);
        bars.push({ ...gap, oiCoin: oi.oiCoin, oiUsd });
      }
      bars.sort((a, b) => a.bucketTs - b.bucketTs);
    };

    // 1. Binance
    const bnOnlyOi = plan?.get('binance')?.oiOnly;
    if (plan && !plan.has('binance')) {
      // 本轮没有该所的采样或回补任务。
    } else if (isCooling('venue:binance')) {
      results.push({ exchange: 'binance', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'Binance 冷却中' });
    } else {
      try {
        const bnSym = `${cleanSym}USDT`;
        const [klines, oiHistRes, liveOiRes, funding] = await Promise.all([
          bnOnlyOi ? [] : fetchJson<unknown[]>(
            `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(bnSym)}&interval=${binanceInterval(interval)}&limit=${candleLimit('binance')}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<Array<{ timestamp?: number; sumOpenInterest?: string; sumOpenInterestValue?: string }>>(
            `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(bnSym)}&period=${binanceInterval(interval)}&${oiParams('binance')}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).then(
            data => ({ ok: true as const, data }),
            err => ({ ok: false as const, err }),
          ),
          bnOnlyOi ? { ok: true as const, data: null } : fetchBinanceOpenInterest(bnSym, signal).then(
            data => ({ ok: true as const, data }),
            err => ({ ok: false as const, err }),
          ),
          bnOnlyOi ? null : (signal && fundingByPoll.get(signal)) ?? fetchBinanceFunding(signal, bnSym),
        ]);
        for (const sub of [oiHistRes, liveOiRes]) {
          if (!sub.ok && sub.err instanceof HttpStatusError && (sub.err.status === 429 || sub.err.status === 418 || sub.err.status === 451)) {
            setCooldown('venue:binance', sub.err.retryAfterMs ?? (sub.err.status === 451 ? 15 * 60_000 : VENUE_COOLDOWN_MS));
          }
        }
        const oiHist = oiHistRes.ok ? oiHistRes.data : [];
        const liveOi = liveOiRes.ok ? liveOiRes.data : null;
        const oiByBucket = new Map<number, { oiCoin: number | null; oiUsd: number | null }>();
        for (const item of Array.isArray(oiHist) ? oiHist : []) {
          const ts = toNum(item.timestamp);
          if (ts === null) continue;
          const bucket = Math.floor(ts / step) * step;
          oiByBucket.set(bucket, { oiCoin: parseOi(item.sumOpenInterest), oiUsd: parseOi(item.sumOpenInterestValue) });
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
        mergeGaps('binance', bars, ts => oiByBucket.get(ts));
        const asOf = now();
        const activeBucket = Math.floor(asOf / step) * step;
        const currentOi = liveOi && isFreshPerpTime(liveOi.observedAt, asOf)
          && Math.floor(liveOi.observedAt / step) * step === activeBucket ? liveOi.oiCoin : null;
        const latestOiCoin = currentOi ?? (bars.at(-1)?.bucketTs === activeBucket ? bars.at(-1)?.oiCoin ?? null : null);
        const current = funding?.get(bnSym);
        const when = now();
        const latestFunding8h = current && isFreshPerpTime(current.fundingAt, when)
          && when < fundingRateExpiresAt(current.fundingAt, current.fundingIntervalHours, current.nextFundingAt) ? current.fundingRate8h : null;
        if (bars.length > 0) {
          const lastBar = bars[bars.length - 1]!;
          if (lastBar.bucketTs === activeBucket && lastBar.oiCoin === null) lastBar.oiCoin = currentOi;
          if (current?.fundingAt && latestFunding8h !== null && lastBar.bucketTs === Math.floor(now() / step) * step
            && lastBar.bucketTs === Math.floor(current.fundingAt / step) * step) {
            lastBar.fundingRate8h = latestFunding8h;
            lastBar.fundingAt = current.fundingAt;
          }
        }
        const bnOiErr = bnOnlyOi && !oiHistRes.ok ? sanitizeTokenRegimeError(oiHistRes.err) : null;
        results.push({
          exchange: 'binance',
          ok: bars.length > 0,
          notListed: !bnOnlyOi && bars.length === 0,
          bars,
          latestOiCoin,
          latestFunding8h,
          error: bars.length ? null : (bnOiErr ?? (bnOnlyOi ? 'Binance 未返回待补历史 OI' : '无 Binance 合约数据')),
        });
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 418 || error.status === 451)) {
          setCooldown('venue:binance', error.retryAfterMs ?? (error.status === 451 ? 15 * 60_000 : VENUE_COOLDOWN_MS));
        }
        results.push({ exchange: 'binance', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    // 2. OKX（单页上限 100 条，oiCcy 为按币计）
    const okxOnlyOi = plan?.get('okx')?.oiOnly;
    if (plan && !plan.has('okx')) {
      // 本轮没有该所的采样或回补任务。
    } else if (isCooling('venue:okx')) {
      results.push({ exchange: 'okx', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'OKX 冷却中' });
    } else {
      try {
        const instId = `${cleanSym}-USDT-SWAP`;
        const okxLim = Math.min(100, candleLimit('okx'));
        const [candlesResp, oiRespRes] = await Promise.all([
          okxOnlyOi ? null : fetchJson<{ code?: string; msg?: string; data?: string[][] }>(
            `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${okxBar(interval)}&limit=${okxLim}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<{ code?: string; msg?: string; data?: string[][] }>(
            `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(instId)}&period=${okxBar(interval)}&${oiParams('okx')}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).then(
            data => ({ ok: true as const, data }),
            err => ({ ok: false as const, err }),
          ),
        ]);
        if (!oiRespRes.ok) {
          if (oiRespRes.err instanceof HttpStatusError && (oiRespRes.err.status === 429 || oiRespRes.err.status === 451)) {
            setCooldown('venue:okx', oiRespRes.err.retryAfterMs ?? VENUE_COOLDOWN_MS);
          }
        } else if (oiRespRes.data?.code === '50011') {
          setCooldown('venue:okx', VENUE_COOLDOWN_MS);
        }
        if (candlesResp?.code === '50011') {
          throw new HttpStatusError(429, 'OKX 50011 限流');
        }
        if (candlesResp?.code === '51001') {
          results.push({ exchange: 'okx', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 OKX 合约数据' });
        } else if (candlesResp?.code !== undefined && candlesResp.code !== '0') {
          throw new Error(`OKX K线返回业务错误 code=${candlesResp.code}`);
        } else {
          const oiRows = oiRespRes.ok && (oiRespRes.data?.code === undefined || oiRespRes.data.code === '0')
            ? (oiRespRes.data?.data ?? [])
            : [];
          const oiByBucket = new Map<number, { oiCoin: number | null; oiUsd: number | null }>();
          for (const item of oiRows) {
            const ts = toNum(item[0]);
            if (ts === null) continue;
            const bucket = Math.floor(ts / step) * step;
            oiByBucket.set(bucket, { oiCoin: parseOi(item[2]), oiUsd: parseOi(item[3]) });
          }
          const bars: PerpBarSample[] = [];
          for (const row of candlesResp?.data ?? []) {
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
          mergeGaps('okx', bars, ts => oiByBucket.get(ts));
          bars.sort((a, b) => a.bucketTs - b.bucketTs);
          const okxOiErr = okxOnlyOi
            ? (!oiRespRes.ok
              ? sanitizeTokenRegimeError(oiRespRes.err)
              : oiRespRes.data?.code !== undefined && oiRespRes.data.code !== '0'
                ? `OKX 历史 OI 返回业务错误 code=${oiRespRes.data.code}`
                : null)
            : null;
          results.push({
            exchange: 'okx',
            ok: bars.length > 0,
            notListed: !okxOnlyOi && bars.length === 0,
            bars,
            latestOiCoin: bars.at(-1)?.oiCoin ?? null,
            latestFunding8h: null,
            error: bars.length ? null : (okxOiErr ?? (okxOnlyOi ? 'OKX 未返回待补历史 OI' : '无 OKX 合约数据')),
          });
        }
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 451)) {
          setCooldown('venue:okx', error.retryAfterMs ?? VENUE_COOLDOWN_MS);
        }
        results.push({ exchange: 'okx', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    // 3. Bybit（双边 OI 折半为单边口径）
    const bbOnlyOi = plan?.get('bybit')?.oiOnly;
    if (plan && !plan.has('bybit')) {
      // 本轮没有该所的采样或回补任务。
    } else if (isCooling('venue:bybit')) {
      results.push({ exchange: 'bybit', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'Bybit 冷却中' });
    } else {
      try {
        const bbSym = `${cleanSym}USDT`;
        const [klineResp, oiRespRes] = await Promise.all([
          bbOnlyOi ? null : fetchJson<{ retCode?: number; retMsg?: string; result?: { list?: string[][] } }>(
            `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(bbSym)}&interval=${bybitInterval(interval)}&limit=${candleLimit('bybit')}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ),
          fetchJson<{ retCode?: number; retMsg?: string; result?: { list?: Array<{ singleOpenInterest?: string; openInterest?: string; timestamp?: string }> } }>(
            `https://api.bybit.com/v5/market/open-interest?category=linear&symbol=${encodeURIComponent(bbSym)}&intervalTime=${bybitOiInterval(interval)}&${oiParams('bybit')}`,
            {},
            DEFAULT_TIMEOUT_MS,
            signal,
          ).then(
            data => ({ ok: true as const, data }),
            err => ({ ok: false as const, err }),
          ),
        ]);
        if (!oiRespRes.ok) {
          if (oiRespRes.err instanceof HttpStatusError && (oiRespRes.err.status === 429 || oiRespRes.err.status === 451)) {
            setCooldown('venue:bybit', oiRespRes.err.retryAfterMs ?? VENUE_COOLDOWN_MS);
          }
        } else if (oiRespRes.data?.retCode === 10006) {
          setCooldown('venue:bybit', VENUE_COOLDOWN_MS);
        }
        if (klineResp?.retCode === 10006) {
          throw new HttpStatusError(429, 'Bybit 10006 限流');
        }
        if (klineResp?.retCode === 10001) {
          results.push({ exchange: 'bybit', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 Bybit 合约数据' });
        } else if (klineResp?.retCode !== undefined && klineResp.retCode !== 0) {
          throw new Error(`Bybit K线返回业务错误 retCode=${klineResp.retCode}`);
        } else {
          const oiRows = oiRespRes.ok && (oiRespRes.data?.retCode === undefined || oiRespRes.data.retCode === 0)
            ? (oiRespRes.data?.result?.list ?? [])
            : [];
          const oiByBucket = new Map<number, number | null>();
          for (const item of oiRows) {
            const ts = toNum(item.timestamp);
            if (ts === null) continue;
            const bucket = Math.floor(ts / step) * step;
            oiByBucket.set(bucket, normalizeBybitSingleOi(item.singleOpenInterest, item.openInterest));
          }
          const bars: PerpBarSample[] = [];
          for (const row of klineResp?.result?.list ?? []) {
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
          mergeGaps('bybit', bars, ts => ({ oiCoin: oiByBucket.get(ts) ?? null, oiUsd: null }));
          bars.sort((a, b) => a.bucketTs - b.bucketTs);
          const bbOiErr = bbOnlyOi
            ? (!oiRespRes.ok
              ? sanitizeTokenRegimeError(oiRespRes.err)
              : oiRespRes.data?.retCode !== undefined && oiRespRes.data.retCode !== 0
                ? `Bybit 历史 OI 返回业务错误 retCode=${oiRespRes.data.retCode}`
                : null)
            : null;
          results.push({
            exchange: 'bybit',
            ok: bars.length > 0,
            notListed: !bbOnlyOi && bars.length === 0,
            bars,
            latestOiCoin: bars.at(-1)?.oiCoin ?? null,
            latestFunding8h: null,
            error: bars.length ? null : (bbOiErr ?? (bbOnlyOi ? 'Bybit 未返回待补历史 OI' : '无 Bybit 合约数据')),
          });
        }
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 429 || error.status === 451)) {
          setCooldown('venue:bybit', error.retryAfterMs ?? VENUE_COOLDOWN_MS);
        }
        results.push({ exchange: 'bybit', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: sanitizeTokenRegimeError(error) });
      }
    }

    return results;
  }

  async function scanErc20Transfers(
    params: Parameters<TokenRegimeClients['scanErc20Transfers']>[0],
  ): Promise<OnchainTransferScanOutput> {
    const addr = normalizeEvmAddress(params.tokenAddress);
    const signal = anySignal([params.signal], RPC_TOTAL_BUDGET_MS);
    const hashRe = /^0x[0-9a-f]{64}$/i;
    async function readBlock(height: number) {
      const { result } = await rpcCall<{ hash?: string; number?: string; timestamp?: string } | null>(
        params.chainId, 'eth_getBlockByNumber', [`0x${height.toString(16)}`, false], 'rpc', signal,
      );
      const timestamp = Number(result?.timestamp) * 1_000;
      if (!result?.hash || !hashRe.test(result.hash) || (result.number !== undefined && Number(result.number) !== height)
        || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > now() + 60_000) {
        throw new Error(`区块 ${height} 头或时间无效`);
      }
      return { hash: result.hash.toLowerCase(), timestamp };
    }
    try {
      const latestHex = await rpcCall<string>(params.chainId, 'eth_blockNumber', [], 'rpc', signal);
      const latestBlock = Number(BigInt(latestHex.result));
      if (!Number.isSafeInteger(latestBlock) || latestBlock <= 0 || latestBlock < (params.cursorBlock ?? 0)) {
        throw new Error('RPC 链头无效或落后于扫描游标');
      }

      let reorgDetected = false;
      let observedCursorHash: string | null = null;
      let firstBlock: number;
      if (params.cursorBlock !== null && params.cursorBlock > 0) {
        if (params.cursorBlockHash) {
          const prev = await readBlock(params.cursorBlock);
          observedCursorHash = prev.hash;
          reorgDetected = prev.hash !== params.cursorBlockHash.toLowerCase();
        }
        firstBlock = Math.max(1, params.cursorBlock + 1 - (reorgDetected ? 12 : TOKEN_REGIME_LOG_OVERLAP_BLOCKS));
      } else {
        firstBlock = params.pendingStart ?? Math.max(1, latestBlock - TOKEN_REGIME_LOG_COLD_START_LOOKBACK_BLOCKS + 1);
        if (firstBlock > latestBlock) throw new Error('RPC 链头落后于待扫描起点');
      }
      // 日志密集时读取块头可能耗尽预算，缩小终点，至少能越过普通重叠区间。
      const { budget, chunkBlocks } = logScanPlan(params.retryBlocks);
      const lastBlock = Math.min(latestBlock, firstBlock + budget - 1);
      const tip = await readBlock(lastBlock);
      const first = firstBlock === lastBlock ? tip : await readBlock(firstBlock);
      if (first.timestamp > tip.timestamp) throw new Error('扫描区间的区块时间倒退');
      // 首尾区块有效且尚未取日志时固定冷启动起点，失败或重启不能随链头向后漂移。
      if (params.cursorBlock === null && params.pendingStart == null) params.onColdStart?.(firstBlock);
      const headers = new Map([[firstBlock, first], [lastBlock, tip]]);
      const events: RawTransferLog[] = [];
      let endpointLabel = latestHex.endpointLabel;
      for (let fromBlock = firstBlock; fromBlock <= lastBlock; fromBlock += chunkBlocks) {
        const toBlock = Math.min(lastBlock, fromBlock + chunkBlocks - 1);
        const logRes = await rpcCall<Array<{
          address: string;
          topics: string[];
          data: string;
          blockNumber: string;
          blockHash?: string;
          transactionHash: string;
          logIndex: string;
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
          signal,
        );
        endpointLabel = logRes.endpointLabel;
        if (!Array.isArray(logRes.result)) throw new Error('RPC 日志响应无效');
        const logs = logRes.result.filter(log => !log.removed);
        const missing = new Set<number>();
        for (const log of logs) {
          const block = Number(log.blockNumber);
          if (!Number.isSafeInteger(block) || block < fromBlock || block > toBlock
            || log.address?.toLowerCase() !== addr || log.topics?.[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC
            || !hashRe.test(log.topics[1]!) || !hashRe.test(log.topics[2]!) || !hashRe.test(log.transactionHash)
            || !/^0x[0-9a-f]+$/i.test(log.logIndex) || !Number.isSafeInteger(Number(log.logIndex))
            || !/^0x[0-9a-f]{1,64}$/i.test(log.data)) {
            throw new Error('Transfer 日志身份、位置或数量无效');
          }
          if (!headers.has(block)) missing.add(block);
        }
        // 同块多个事件只读一次块头。不能用当前时间和平均出块速度反推历史转账时刻。
        const heights = [...missing];
        for (let i = 0; i < heights.length; i += 4) {
          await Promise.all(heights.slice(i, i + 4).map(async height => headers.set(height, await readBlock(height))));
        }
        for (const log of logs) {
          const blockNumber = Number(log.blockNumber);
          const header = headers.get(blockNumber)!;
          if ((log.blockHash && header.hash !== log.blockHash.toLowerCase())
            || header.timestamp < first.timestamp || header.timestamp > tip.timestamp) {
            throw new Error('Transfer 与规范区块不一致');
          }
          const amountTokens = scaleBigInt(BigInt(log.data), params.decimals, params.decimals);
          if (amountTokens === 0) continue;
          events.push({
            chainId: params.chainId,
            tokenAddress: addr,
            txHash: log.transactionHash.toLowerCase(),
            logIndex: Number(log.logIndex),
            blockNumber,
            timestamp: header.timestamp,
            fromAddress: `0x${log.topics[1]!.slice(-40).toLowerCase()}`,
            toAddress: `0x${log.topics[2]!.slice(-40).toLowerCase()}`,
            amountTokens,
          });
        }
      }
      const [confirmed, previous] = await Promise.all([
        readBlock(lastBlock),
        observedCursorHash && params.cursorBlock !== null && params.cursorBlock !== lastBlock
          ? readBlock(params.cursorBlock) : null,
      ]);
      if (confirmed.hash !== tip.hash || confirmed.timestamp !== tip.timestamp
        || (observedCursorHash && (previous ?? confirmed).hash !== observedCursorHash)) {
        throw new Error('日志扫描期间发生重组，保留原游标');
      }
      return {
        ok: true,
        events,
        firstBlock,
        firstBlockAt: first.timestamp,
        lastBlockAt: tip.timestamp,
        lastBlock,
        lastBlockHash: tip.hash,
        reorgDetected,
        truncated: lastBlock < latestBlock,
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
    const rawCustom = params.customBlockscoutUrl?.trim() || null;
    const customBase = rawCustom && validBlockscoutUrl(rawCustom) ? rawCustom.replace(/\/+$/, '') : null;
    const defaultBase = meta.defaultBlockscoutUrl?.replace(/\/+$/, '') || null;
    const bsBase = rawCustom ? customBase : defaultBase;
    const isCustomUrl = Boolean(customBase && customBase !== defaultBase);
    // 自定义 Blockscout 独立冷却键且绝不携带平台内置 TOKEN_REGIME_BLOCKSCOUT_API_KEY（#77 §六 P1-21）
    const bsCooldownKey = isCustomUrl ? `blockscout:${params.chainId}:${bsBase}` : `blockscout:${params.chainId}`;

    // 1. 尝试 Blockscout v2（BSC 无官方免费托管时跳过；遇 401/403/429 冷却 20 分钟并无条件降级 RPC Multicall3）
    if (bsBase && !isCooling(bsCooldownKey)) {
      try {
        const headers: Record<string, string> = {};
        const keyQuery = !isCustomUrl && blockscoutKey ? `?apikey=${encodeURIComponent(blockscoutKey)}` : '';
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
        params.signal?.throwIfAborted();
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

  async function fetchDexScreenerBatch(bindings: readonly DexBinding[], signal?: AbortSignal): Promise<DexTokenBatchResult> {
    const byAddress: DexTokenBatchResult['byAddress'] = new Map();
    const valid = bindings.filter(b => isValidEvmAddress(b.tokenAddress));
    const wanted = new Set(valid.map(dexBindingKey));
    // 公开接口只接受地址串，同址多链复用同一次请求。应答仍须逐池核对绑定。
    const clean = [...new Set(valid.map(b => normalizeEvmAddress(b.tokenAddress)))];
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

        if (!Array.isArray(resp?.pairs)) throw new Error('DexScreener 缺少池列表');
        const seen = new Set<string>();
        for (const p of resp.pairs) {
          if (typeof p.baseToken?.address !== 'string' || typeof p.chainId !== 'string' || typeof p.pairAddress !== 'string') continue;
          const baseAddr = normalizeEvmAddress(p.baseToken.address);
          if (!batch.includes(baseAddr)) continue;
          const cid = chainIdFromDexScreener(p.chainId);
          if (!cid) continue;
          const key = dexBindingKey({ chainId: cid, tokenAddress: baseAddr });
          if (!wanted.has(key)) continue;
          const pairAddress = normalizeEvmAddress(p.pairAddress);
          if (!pairAddress) continue;
          const liq = requireDexMetric(p.liquidity?.usd, 'liquidity.usd');
          if (liq < 1_000) continue;
          const identity = `${key}:${pairAddress}`;
          if (seen.has(identity)) continue;
          seen.add(identity);
          const entry: DexPoolEntry = {
            dexId: p.dexId || 'dex',
            pairAddress,
            chainId: cid,
            tokenAddress: baseAddr,
            quoteSymbol: p.quoteToken?.symbol || 'USD',
            priceUsd: toNum(p.priceUsd),
            liquidityUsd: liq,
            volumeM5: requireDexMetric(p.volume?.m5, 'volume.m5'),
            volumeH1: requireDexMetric(p.volume?.h1, 'volume.h1'),
            volumeH6: requireDexMetric(p.volume?.h6, 'volume.h6'),
            volumeH24: requireDexMetric(p.volume?.h24, 'volume.h24'),
            buysM5: requireDexMetric(p.txns?.m5?.buys, 'txns.m5.buys'),
            sellsM5: requireDexMetric(p.txns?.m5?.sells, 'txns.m5.sells'),
            buysH1: requireDexMetric(p.txns?.h1?.buys, 'txns.h1.buys'),
            sellsH1: requireDexMetric(p.txns?.h1?.sells, 'txns.h1.sells'),
            buysH24: requireDexMetric(p.txns?.h24?.buys, 'txns.h24.buys'),
            sellsH24: requireDexMetric(p.txns?.h24?.sells, 'txns.h24.sells'),
            fdvUsd: toNum(p.fdv),
          };
          const group = byAddress.get(key);
          if (group) group.pools.push(entry);
          else byAddress.set(key, { pools: [entry] });
        }
      }
      return { byAddress, error: null };
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 429) {
        setCooldown('dexscreener', error.retryAfterMs ?? DEX_COOLDOWN_MS);
      }
      return { byAddress: new Map(), error: sanitizeTokenRegimeError(error, 'DexScreener 批量读取失败') };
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
    restoreVenueCooldowns(untilByVenue) {
      for (const ex of ['binance', 'okx', 'bybit']) {
        const until = untilByVenue[ex];
        if (until > now()) cooldowns.set(`venue:${ex}`, Math.max(until, cooldowns.get(`venue:${ex}`) ?? 0));
      }
    },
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
