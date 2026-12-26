// Cap Pendle YT-stcUSD 外部公开数据采集客户端（docs/cap-yt.md）。
// - 以太坊主网 Multicall3 一次同块聚合读取 YT.totalSupply() 与所有资产 EVM 钱包的 YT.balanceOf()；
// - Cap 官方公开 API 读取全网活动、单钱包合格 YT/已累计 CAP 与历史序列；
// - Pendle V2 API 读取市场 Implied/Underlying APY、YT 价格与流动性；
// - $CAP 实时价格与多所资金费率优先复用平台 monitor.perpetual.liveQuotes()，缺失时并发回退公开接口；
// - 遵循 L206（统一 anySignal）与 L208（BigInt 精度缩放）；全部错误文本剥离 42 位以太坊地址。
import { anySignal } from '../any-signal.mjs';
import { createInterestScanner, interestBlock, InterestUnavailable, type InterestIssue, type InterestScan } from './interest.ts';
import {
  ABI_SELECTORS,
  borrowRatePerSecondToApy,
  computeAdaptiveCurveBorrowRatePerSecond,
  computeMorphoSupplyApy,
  decodeAdaptiveCurveRateAtTarget,
  decodeAddress,
  decodeAggregate3,
  decodeMorphoMarket,
  decodeUint256,
  encodeAdaptiveCurveRateAtTarget,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
  parseRawBigInt,
  scaleBigInt,
  type Multicall3Call,
} from '../apyx/abi.ts';
import { resolveEthRpcUrls, rpcEndpointLabel } from '../apyx/contracts.ts';
import { createKeepAliveFetch, type EthFetchImpl } from '../eth/http-pool.ts';
import { createMorphoRestClient } from '../eth/morpho-rest.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import type {
  MorphoCreateMarketLogEvent,
  MorphoCreateScanResult,
  PtTransferLogEvent,
  PtTransferScanResult,
} from './alerts.ts';
import type {
  CapDumpUpbitMarketInput,
  OnchainDumpWalletRead,
} from './dump-model.ts';
import {
  CAP_DUMP_TRACKED_WALLETS,
  isCapDumpRelevantPair,
  type CapTransferScanResult,
  type RawCapTransferLogEvent,
} from './dump-registry.ts';
import {
  CAP_YT_CAMPAIGN,
  CAP_YT_CONTRACTS,
  CAP_YT_DECIMALS,
  CAP_YT_LOG_CHUNK_BLOCKS,
  CAP_YT_LOG_MAX_CHUNKS_PER_POLL,
  CAP_YT_LOG_MAX_ROWS,
  CAP_YT_MORPHO_CORE_MARKET,
  CAP_YT_URLS,
  ERC20_TRANSFER_TOPIC,
  isCapPerpSymbol,
  MORPHO_CREATE_MARKET_TOPIC,
  sanitizeCapYtError,
} from './contracts.ts';
import {
  CAP_YT_FUNDING_MAX_AGE_MS,
  CAP_YT_OI_MAX_AGE_MS,
  CAP_YT_PRICE_MAX_AGE_MS,
  capYtFreshAt,
  capYtVenueAt,
  roundNum,
  type CapYtCampaignInput,
  type CapYtFundingVenueView,
  type CapYtHistoryPoint,
  type CapYtHistoryRange,
  type CapYtMarketInput,
  type CapYtMorphoMarketInput,
} from './model.ts';

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_RPC_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MORPHO_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_PER_URL_TIMEOUT_MS = 7_000;
const DEFAULT_RPC_BUDGET_MS = 16_000;
const INTEREST_HISTORY_RPC = 'https://eth.drpc.org';
const RPC_COOLDOWN_MS = 45_000;
const LOG_ERROR_COOLDOWN_MS = 30_000;
const LOG_RATE_LIMIT_COOLDOWN_MS = 45_000;
const MAX_FUTURE_MS = 60_000;
const OI_HTTP_TIMEOUT_MS = 6_000;
const OI_ERROR_COOLDOWN_MS = 30_000;
const OI_RATE_LIMIT_COOLDOWN_MS = 60_000;
const OI_GEO_BLOCK_COOLDOWN_MS = 15 * 60_000;
const UPBIT_HTTP_TIMEOUT_MS = 6_000;
const UPBIT_ERROR_COOLDOWN_MS = 30_000;
const UPBIT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const UPBIT_GEO_BLOCK_COOLDOWN_MS = 15 * 60_000;
const GATE_CONTRACT_CACHE_TTL_MS = 3_600_000;
const LOG_RATE_LIMIT_RE = /rate[\s-]*limit|too many requests|quota|compute unit|cu\/s|requests? per|throttl|\b429\b/i;
const LOG_RANGE_LIMIT_RE = /超过上限|more than \d+|query returned more than|too many results|log response size|response size|response_limit|payload too large|block range|max block range|range is too (?:wide|large)|exceed(?:s|ed)? (?:max |maximum )?(?:block|log|result|response|query|range)|too large|max results/i;

class LogChunkLimitError extends Error {}

function isLogChunkLimitMessage(msg: string): boolean {
  return !LOG_RATE_LIMIT_RE.test(msg) && LOG_RANGE_LIMIT_RE.test(msg);
}

export interface CapPerpetualQuoteInput {
  exchange: string;
  symbol: string;
  base: string;
  displayBase?: string | null;
  rawBase?: string | null;
  assetClass?: string | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  last: number | null;
  markAt?: number | null;
  bidAskAt?: number | null;
  lastAt?: number | null;
  fundingAt?: number | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  receivedAt: number;
  delisting?: boolean | null;
}

export interface OnchainYtReadResult {
  endpointLabel: string;
  totalSupply: number | null;
  balances: ReadonlyMap<string, number | null>;
  blockNumber?: number | null;
  blockTimestamp?: number | null;
  blockHash?: string | null;
  morphoCore?: CapYtMorphoMarketInput | null;
  dumpWallets?: readonly OnchainDumpWalletRead[];
}

export interface CapYtMorphoFetchOutcome {
  ok: boolean;
  discoveryComplete: boolean;
  markets: CapYtMorphoMarketInput[];
  detail: string;
  error: string | null;
}

export interface CapAccountApiResult {
  asOf: string | null;
  ytBalance: number;
  ytTotal: number | null;
  allocatedShare: number | null;
  cumulativeCapAllocated: number;
}

export interface CapPriceFundingResult {
  capPriceUsd: number | null;
  capPriceSource: string | null;
  capPriceAt?: number | null;
  funding: CapYtFundingVenueView[];
  errors: string[];
}

export interface CapYtClients {
  fetchInterest?(addresses: readonly string[], head: number, headAt: number, headHash: string, signal?: AbortSignal): Promise<InterestScan>;
  fetchOnchainYt(addresses: readonly string[], signal?: AbortSignal, eligibility?: Promise<number>): Promise<OnchainYtReadResult>;
  fetchCapCampaign(signal?: AbortSignal): Promise<CapYtCampaignInput>;
  fetchCapAccount(address: string, signal?: AbortSignal, snapshotMs?: number): Promise<CapAccountApiResult>;
  fetchCapTimeseries(range: CapYtHistoryRange, signal?: AbortSignal): Promise<CapYtHistoryPoint[]>;
  fetchPendleTvl?(signal?: AbortSignal): Promise<number | null>;
  fetchPendleMarket(signal?: AbortSignal): Promise<Omit<CapYtMarketInput, 'capPriceUsd' | 'capPriceSource'>>;
  fetchCapPriceAndFunding(platformQuotes: readonly CapPerpetualQuoteInput[], signal?: AbortSignal): Promise<CapPriceFundingResult>;
  fetchMorphoMarkets?(onchainCore: CapYtMorphoMarketInput | null, signal?: AbortSignal): Promise<CapYtMorphoFetchOutcome>;
  fetchPtTransfers?(fromBlock: number, toBlock: number, signal?: AbortSignal): Promise<PtTransferScanResult>;
  fetchMorphoCreateMarkets?(fromBlock: number, toBlock: number, signal?: AbortSignal): Promise<MorphoCreateScanResult>;
  fetchCapTransfers?(fromBlock: number, toBlock: number, signal?: AbortSignal): Promise<CapTransferScanResult>;
  fetchUpbitCapMarket?(signal?: AbortSignal): Promise<CapDumpUpbitMarketInput>;
}

export interface CapYtClientsOptions {
  interestCache?: import('./interest-cache.ts').InterestCache;
  fetchImpl?: EthFetchImpl;
  rpcUrls?: readonly string[];
  now?: () => number;
  httpTimeoutMs?: number;
  rpcPerUrlTimeoutMs?: number;
  rpcBudgetMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const toFinite = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const toPos = (v: unknown): number | null => {
  const n = toFinite(v);
  return n !== null && n > 0 ? n : null;
};
const toNonNeg = (v: unknown): number | null => {
  const n = toFinite(v);
  return n !== null && n >= 0 ? n : null;
};

class HttpStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(res: Response): number | null {
  const raw = res.headers?.get('retry-after');
  if (!raw) return null;
  const sec = Number(raw.trim());
  if (Number.isFinite(sec) && sec > 0) {
    return Math.max(5_000, Math.min(600_000, Math.round(sec * 1_000)));
  }
  return null;
}

async function fetchOiJson(
  fetcher: EthFetchImpl,
  url: string,
  opts: { signal?: AbortSignal; timeoutMs: number; label: string },
): Promise<unknown> {
  const sig = anySignal(opts.signal ? [opts.signal] : [], opts.timeoutMs);
  const res = await fetcher(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: sig,
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new HttpStatusError(res.status, `${opts.label} HTTP ${res.status}`, parseRetryAfterMs(res));
  }
  return readJsonResponse(res, { maxBytes: MAX_JSON_BYTES, signal: sig });
}

type CapQuoteAsset = 'USDT' | 'USDC';

/** 仅识别 USDT/USDC 线性永续合约计价币，避免向错误合约类型查询 OI。 */
function resolveCapQuoteAsset(rawSymbol: string | null | undefined): CapQuoteAsset | null {
  if (typeof rawSymbol !== 'string') return 'USDT';
  const norm = rawSymbol.trim().toUpperCase().replace(/:USDT$|:USDC$|:USD$/, '');
  if (!norm || norm === 'CAP' || norm === 'CAP-PERP' || norm === 'CAP_PERP' || norm === 'CAPPERP') return 'USDT';
  if (/^CAP[-_/]?USDT(?:[-_/]?(?:SWAP|PERP))?$/.test(norm)) return 'USDT';
  if (/^CAP[-_/]?USDC(?:[-_/]?(?:SWAP|PERP))?$/.test(norm)) return 'USDC';
  return null;
}

function findLighterCapBook(booksRaw: unknown): Record<string, unknown> | null {
  const books = isRecord(booksRaw) && Array.isArray(booksRaw.order_book_details)
    ? booksRaw.order_book_details
    : [];
  let fallback: Record<string, unknown> | null = null;
  for (const b of books) {
    if (!isRecord(b) || String(b.symbol ?? '').toUpperCase() !== 'CAP') continue;
    const marketType = typeof b.market_type === 'string' ? b.market_type.trim().toLowerCase() : '';
    if (marketType === 'perp') return b;
    if (marketType !== 'spot' && !fallback) fallback = b;
  }
  return fallback;
}

// Defer quantity conversion until the row's final quote is known. A ticker
// returned by the OI endpoint can back its own amount, never the platform price.
type SingleOi =
  | { usd: number | null; at: number }
  | { qty: number | null; at: number; ticker?: number | null; fallbackUsd?: number | null };

function resolveSingleOi(
  oi: SingleOi,
  selectedMark: number | null,
  selectedMarkAt: number | null,
  tickerFresh: boolean,
): { usd: number | null; at: number | null } {
  if ('usd' in oi) {
    const usd = roundNum(oi.usd, 2);
    return { usd, at: usd !== null ? oi.at : null };
  }
  if (oi.qty !== null) {
    if (selectedMark !== null && selectedMark > 0) {
      if (selectedMarkAt === null) return { usd: null, at: null };
      const usd = roundNum(oi.qty * selectedMark, 2);
      return { usd, at: usd !== null ? Math.min(oi.at, selectedMarkAt) : null };
    }
    if (tickerFresh && oi.ticker != null && oi.ticker > 0) {
      const usd = roundNum(oi.qty * oi.ticker, 2);
      return { usd, at: usd !== null ? oi.at : null };
    }
  }
  const fallback = roundNum(oi.fallbackUsd ?? null, 2);
  return { usd: fallback, at: fallback !== null ? oi.at : null };
}

function parseBybitSingleOi(item: Record<string, unknown>, at: number): SingleOi {
  const singleUsd = toNonNeg(item.singleOpenInterestValue);
  if (singleUsd !== null) return { usd: singleUsd, at };
  const ticker = toPos(item.markPrice) ?? toPos(item.lastPrice);
  const singleQty = toNonNeg(item.singleOpenInterest);
  const bothUsd = toNonNeg(item.openInterestValue);
  if (singleQty !== null) return { qty: singleQty, at, ticker, fallbackUsd: bothUsd === null ? null : bothUsd / 2 };
  if (bothUsd !== null) return { usd: bothUsd / 2, at };
  const bothQty = toNonNeg(item.openInterest);
  return { qty: bothQty === null ? null : bothQty / 2, at, ticker };
}

function parseVariationalOiUsd(capRow: Record<string, unknown>): number | null {
  const oiRec = isRecord(capRow.open_interest) ? capRow.open_interest : null;
  if (!oiRec) return null;
  const longOi = toNonNeg(oiRec.long_open_interest);
  const shortOi = toNonNeg(oiRec.short_open_interest);
  if (longOi === null && shortOi === null) return null;
  return roundNum((longOi ?? 0) + (shortOi ?? 0), 2);
}

const OI_ENRICH_VENUES = new Set(['binance', 'bybit', 'okx', 'bitget', 'gate', 'lighter', 'variational', 'aster']);

async function fetchJson(
  fetcher: EthFetchImpl,
  url: string,
  opts: {
    method?: 'GET' | 'POST';
    body?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    maxBytes?: number;
    logRangeErrors?: boolean;
    redirect?: 'error';
    label: string;
  },
): Promise<unknown> {
  const sig = anySignal(opts.signal ? [opts.signal] : [], opts.timeoutMs);
  const res = await fetcher(url, {
    method: opts.method ?? 'GET',
    ...(opts.redirect ? { redirect: opts.redirect } : {}),
    headers: {
      accept: 'application/json',
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    ...(opts.body ? { body: opts.body } : {}),
    signal: sig,
  });
  if (!res.ok) {
    // 一些节点用 HTTP 400 返回 JSON-RPC 区间上限。仅用于缩段，错误体绝不能当作成功数据。
    if (opts.logRangeErrors && res.status === 400) {
      const raw = await readJsonResponse(res, { maxBytes: 16_384, signal: sig });
      if (isRecord(raw) && isRecord(raw.error) && isInterestRangeLimit(String(raw.error.message ?? ''))) {
        throw new Error('block range');
      }
    }
    throw new Error(`${opts.label} HTTP ${res.status}`);
  }
  return readJsonResponse(res, { maxBytes: opts.maxBytes ?? MAX_JSON_BYTES, signal: sig });
}

function isInterestRangeLimit(msg: string): boolean {
  return isLogChunkLimitMessage(msg) || (!LOG_RATE_LIMIT_RE.test(msg)
    && /ranges? over \d+ blocks|limited to .*blocks? range|requested blocks|up to (?:a )?\d+ blocks?/i.test(msg));
}

function isPlatformCapQuote(q: CapPerpetualQuoteInput): boolean {
  if (q.delisting === true) return false;
  if (typeof q.assetClass === 'string' && q.assetClass.trim().toLowerCase() === 'equity') return false;
  const bases = [q.base, q.displayBase, q.rawBase]
    .map(v => (typeof v === 'string' ? v.trim().toUpperCase() : ''));
  if (bases.some(b => b === 'CAP')) return true;
  return isCapPerpSymbol(q.symbol);
}

const VENUE_ORDER: readonly string[] = ['binance', 'bybit', 'okx', 'gate', 'lighter', 'variational', 'hyperliquid', 'bitget', 'aster'];
const VENUE_LABELS: Readonly<Record<string, string>> = {
  binance: 'Binance',
  bybit: 'Bybit',
  okx: 'OKX',
  gate: 'Gate',
  lighter: 'Lighter',
  variational: 'Variational',
  hyperliquid: 'Hyperliquid',
  bitget: 'Bitget',
  aster: 'Aster',
};

function venueSortKey(venue: string): number {
  const idx = VENUE_ORDER.indexOf(venue.toLowerCase());
  return idx >= 0 ? idx : 99;
}

export function createCapYtClients(options: CapYtClientsOptions = {}): CapYtClients {
  const fetcher = options.fetchImpl ?? createKeepAliveFetch();
  const now = options.now ?? Date.now;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const rpcPerUrlTimeoutMs = options.rpcPerUrlTimeoutMs ?? DEFAULT_RPC_PER_URL_TIMEOUT_MS;
  const rpcBudgetMs = options.rpcBudgetMs ?? DEFAULT_RPC_BUDGET_MS;
  const resolvedRpc = options.rpcUrls && options.rpcUrls.length > 0
    ? { urls: [...options.rpcUrls], customUrl: null }
    : resolveEthRpcUrls(process.env.CAP_YT_ETH_RPC_URL ?? process.env.APYX_ETH_RPC_URL);
  const rpcCooldownUntil = new Map<string, number>();
  const logCooldownUntil = new Map<string, number>();
  const oiCooldownUntil = new Map<string, number>();
  const scanInterest = createInterestScanner(options.interestCache);
  // 仅调整底息的初始读取顺序。公开节点里优先使用可查历史状态的节点，保留自定义节点优先。
  const interestUrls = resolvedRpc.urls;
  let interestProvider = options.rpcUrls?.length || resolvedRpc.customUrl ? 0 : Math.max(0, interestUrls.indexOf(INTEREST_HISTORY_RPC));
  let directOnlyFor = '';
  async function fetchInterest(addresses: readonly string[], head: number, headAt: number, headHash: string, signal?: AbortSignal): Promise<InterestScan> {
    const budget = anySignal(signal ? [signal] : [], Math.min(6_000, rpcBudgetMs));
    let triedHistory = false;
    let issue: InterestIssue = '回溯节点不可用';
    for (let i = 0; i < interestUrls.length && !budget.aborted; i++) {
      const url = interestUrls[interestProvider]!;
      const maxBlocks = url === INTEREST_HISTORY_RPC ? 100 : 10_000;
      try {
        const rpc = async (method: string, params: unknown[]) => {
          budget.throwIfAborted();
          issue = method === 'eth_call' ? '历史汇率待核'
            : method === 'eth_getLogs' ? '历史日志待核'
            : method === 'eth_getBlockByNumber' ? '确认区块待核' : '回溯节点不可用';
          const raw = await fetchJson(fetcher, url, {
            method: 'POST', label: 'YT 底息', signal: budget, maxBytes: MAX_RPC_LOG_BYTES, redirect: 'error',
            logRangeErrors: method === 'eth_getLogs',
            timeoutMs: Math.min(2_500, rpcPerUrlTimeoutMs),
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          });
          if (!isRecord(raw) || raw.error || raw.id !== 1 || raw.jsonrpc !== '2.0') {
            const msg = isRecord(raw) && isRecord(raw.error) ? String(raw.error.message ?? '') : '';
            throw new Error(method === 'eth_getLogs' && isInterestRangeLimit(msg) ? 'block range' : '底息 RPC 异常');
          }
          return raw.result;
        };
        const result = await scanInterest(rpc, addresses, head, headAt, headHash, budget, maxBlocks, group => {
          if (triedHistory) return null;
          triedHistory = true;
          // A slow index plus block header reads can consume the entire round. Reserve the next poll
          // for the direct scanner if this wallet group fails to bootstrap, including after RPC failover.
          if (directOnlyFor === group) {
            directOnlyFor = '';
            return null;
          }
          directOnlyFor = group;
          // The next poll can scan directly. Let receipts and historical rates use this poll's remaining time.
          return {
            signal: budget, rpc,
            get: (endpoint: string) => {
              budget.throwIfAborted();
              return fetchJson(fetcher, endpoint, {
                label: 'YT 交易历史', redirect: 'error', signal: budget, timeoutMs: Math.min(httpTimeoutMs, 2500),
                maxBytes: MAX_RPC_LOG_BYTES,
              });
            },
          };
        });
        if (result.source === 'pendle' || result.amounts) directOnlyFor = '';
        return result;
      } catch {
        interestProvider = (interestProvider + 1) % interestUrls.length;
      }
    }
    throw new InterestUnavailable(budget.aborted ? '回溯超时' : issue);
  }
  let upbitCooldownUntil = 0;
  let gateContractCache: { quantoMultiplier: number; fundingIntervalSec: number | null; fetchedAt: number } | null = null;
  const morphoRest = createMorphoRestClient({
    baseUrl: CAP_YT_URLS.morphoRestBaseUrl,
    chainId: CAP_YT_CONTRACTS.chainId,
    fetchImpl: fetcher,
    now,
    timeoutMs: MORPHO_TIMEOUT_MS,
    skipEmptyUnlistedCache: false,
    knownTokens: [
      { address: CAP_YT_CONTRACTS.pt, symbol: CAP_YT_MORPHO_CORE_MARKET.collateralSymbol, decimals: CAP_YT_DECIMALS },
      { address: CAP_YT_CONTRACTS.usdc, symbol: CAP_YT_MORPHO_CORE_MARKET.loanSymbol, decimals: CAP_YT_MORPHO_CORE_MARKET.loanDecimals },
    ],
  });

  function getCachedGateContract(tNow: number): { quantoMultiplier: number; fundingIntervalSec: number | null } | null {
    if (!gateContractCache) return null;
    if (tNow - gateContractCache.fetchedAt > GATE_CONTRACT_CACHE_TTL_MS || gateContractCache.fetchedAt > tNow + MAX_FUTURE_MS) {
      return null;
    }
    return gateContractCache;
  }

  function updateGateContractCache(contractRaw: unknown, tNow: number): { quantoMultiplier: number; fundingIntervalSec: number | null } | null {
    if (!isRecord(contractRaw)) return null;
    const quantoMultiplier = toPos(contractRaw.quanto_multiplier);
    if (quantoMultiplier === null) return null;
    const fundingIntervalSec = toPos(contractRaw.funding_interval);
    gateContractCache = { quantoMultiplier, fundingIntervalSec, fetchedAt: tNow };
    return gateContractCache;
  }

  function recordOiFailure(venueKey: string, err: unknown, parentSignal?: AbortSignal): void {
    if (parentSignal?.aborted) return;
    const t = now();
    if (err instanceof HttpStatusError) {
      if (err.status === 451) {
        oiCooldownUntil.set(venueKey, t + OI_GEO_BLOCK_COOLDOWN_MS);
        return;
      }
      if (err.status === 429 || err.status === 418) {
        oiCooldownUntil.set(venueKey, t + (err.retryAfterMs ?? OI_RATE_LIMIT_COOLDOWN_MS));
        return;
      }
    }
    oiCooldownUntil.set(venueKey, t + OI_ERROR_COOLDOWN_MS);
  }

  async function fetchVenueOpenInterest(
    key: string,
    existing: CapYtFundingVenueView,
    tNow: number,
    signal?: AbortSignal,
  ): Promise<SingleOi | null> {
    if ((oiCooldownUntil.get(key) ?? 0) > tNow) return null;
    const oiTimeoutMs = Math.min(httpTimeoutMs, OI_HTTP_TIMEOUT_MS);
    const reqAt = now();
    try {
      let oi: SingleOi | null = null;
      switch (key) {
        case 'binance':
        case 'aster': {
          if (existing.markPriceUsd === null || existing.markPriceUsd <= 0) return null;
          const quote = resolveCapQuoteAsset(existing.symbol);
          if (!quote) return null;
          const sym = `CAP${quote}`;
          const baseUrl = key === 'binance' ? CAP_YT_URLS.binanceOpenInterestUrl : CAP_YT_URLS.asterOpenInterestUrl;
          const raw = await fetchOiJson(fetcher, `${baseUrl}?symbol=${encodeURIComponent(sym)}`, {
            signal,
            timeoutMs: oiTimeoutMs,
            label: `${VENUE_LABELS[key] ?? key} CAP 未平仓量`,
          });
          if (!isRecord(raw)) throw new Error('OI 返回格式无效');
          if (typeof raw.symbol === 'string' && raw.symbol.trim().toUpperCase() !== sym) return null;
          oi = { qty: toNonNeg(raw.openInterest), at: reqAt };
          break;
        }
        case 'bybit': {
          const quote = resolveCapQuoteAsset(existing.symbol);
          if (!quote) return null;
          const sym = `CAP${quote}`;
          const raw = await fetchOiJson(
            fetcher,
            `${CAP_YT_URLS.bybitTickersUrl}?category=linear&symbol=${encodeURIComponent(sym)}`,
            { signal, timeoutMs: oiTimeoutMs, label: 'Bybit CAP 未平仓量' },
          );
          if (!isRecord(raw)) throw new Error('Bybit OI 返回格式无效');
          const retCode = toFinite(raw.retCode);
          if (retCode === 10006) throw new HttpStatusError(429, 'Bybit 限流');
          if (retCode !== null && retCode !== 0) throw new Error(`Bybit OI 错误码 ${retCode}`);
          const list = isRecord(raw.result) && Array.isArray(raw.result.list) ? raw.result.list : [];
          const item = list.find(d => isRecord(d) && String(d.symbol ?? '').toUpperCase() === sym)
            ?? (list.length === 1 && isRecord(list[0]) && !list[0].symbol ? list[0] : null);
          oi = isRecord(item) ? parseBybitSingleOi(item, reqAt) : null;
          break;
        }
        case 'okx': {
          const quote = resolveCapQuoteAsset(existing.symbol);
          if (!quote) return null;
          const instId = `CAP-${quote}-SWAP`;
          const raw = await fetchOiJson(
            fetcher,
            `${CAP_YT_URLS.okxOpenInterestUrl}?instType=SWAP&instId=${encodeURIComponent(instId)}`,
            { signal, timeoutMs: oiTimeoutMs, label: 'OKX CAP 未平仓量' },
          );
          if (!isRecord(raw)) throw new Error('OKX OI 返回格式无效');
          const code = typeof raw.code === 'string' ? raw.code.trim() : '';
          if (code === '50011') throw new HttpStatusError(429, 'OKX 限流');
          if (code && code !== '0') throw new Error(`OKX OI 错误码 ${code}`);
          const data = Array.isArray(raw.data) ? raw.data : [];
          const item = data.find(d => isRecord(d) && String(d.instId ?? '').toUpperCase() === instId)
            ?? (data.length === 1 && isRecord(data[0]) && !data[0].instId ? data[0] : null);
          if (isRecord(item)) {
            const directUsd = toNonNeg(item.oiUsd);
            oi = directUsd !== null ? { usd: directUsd, at: reqAt } : { qty: toNonNeg(item.oiCcy), at: reqAt };
          }
          break;
        }
        case 'bitget': {
          if (existing.markPriceUsd === null || existing.markPriceUsd <= 0) return null;
          const quote = resolveCapQuoteAsset(existing.symbol);
          if (!quote) return null;
          const sym = `CAP${quote}`;
          const productType = quote === 'USDC' ? 'USDC-FUTURES' : 'USDT-FUTURES';
          const raw = await fetchOiJson(
            fetcher,
            `${CAP_YT_URLS.bitgetOpenInterestUrl}?productType=${encodeURIComponent(productType)}&symbol=${encodeURIComponent(sym)}`,
            { signal, timeoutMs: oiTimeoutMs, label: 'Bitget CAP 未平仓量' },
          );
          if (!isRecord(raw)) throw new Error('Bitget OI 返回格式无效');
          const code = typeof raw.code === 'string' ? raw.code.trim() : '';
          if (code === '42999') throw new HttpStatusError(429, 'Bitget 限流');
          if (code && code !== '00000') throw new Error(`Bitget OI 错误码 ${code}`);
          const list = isRecord(raw.data) && Array.isArray(raw.data.openInterestList) ? raw.data.openInterestList : [];
          const item = list.find(d => isRecord(d) && String(d.symbol ?? '').toUpperCase() === sym)
            ?? (list.length === 1 && isRecord(list[0]) && !list[0].symbol ? list[0] : null);
          oi = isRecord(item) ? { qty: toNonNeg(item.size), at: reqAt } : null;
          break;
        }
        case 'gate': {
          if (resolveCapQuoteAsset(existing.symbol) !== 'USDT') return null;
          const cached = getCachedGateContract(tNow);
          const [tickersRaw, contractRaw] = await Promise.all([
            fetchOiJson(fetcher, CAP_YT_URLS.gateTickerUrl, { signal, timeoutMs: oiTimeoutMs, label: 'Gate CAP 未平仓量' }),
            cached
              ? Promise.resolve(null)
              : fetchOiJson(fetcher, CAP_YT_URLS.gateContractUrl, { signal, timeoutMs: oiTimeoutMs, label: 'Gate CAP 合约' }).catch(err => {
                  if (err instanceof HttpStatusError && (err.status === 429 || err.status === 418 || err.status === 451)) throw err;
                  return null;
                }),
          ]);
          const spec = updateGateContractCache(contractRaw, tNow) ?? cached;
          const ticker = Array.isArray(tickersRaw) ? tickersRaw[0] : null;
          if (isRecord(ticker)) {
            const totalSize = toNonNeg(ticker.total_size);
            const mult = spec?.quantoMultiplier ?? toPos(ticker.quanto_multiplier);
            if (totalSize !== null && mult !== null) {
              oi = { qty: totalSize * mult, at: reqAt, ticker: toPos(ticker.mark_price) ?? toPos(ticker.last) };
            }
          }
          break;
        }
        case 'lighter': {
          const booksRaw = await fetchOiJson(fetcher, CAP_YT_URLS.lighterBooksUrl, {
            signal,
            timeoutMs: oiTimeoutMs,
            label: 'Lighter CAP 未平仓量',
          });
          const capBook = findLighterCapBook(booksRaw);
          if (capBook) oi = { qty: toNonNeg(capBook.open_interest), at: reqAt, ticker: toPos(capBook.mark_price) ?? toPos(capBook.last_trade_price) };
          break;
        }
        case 'variational': {
          const raw = await fetchOiJson(fetcher, CAP_YT_URLS.variationalStatsUrl, {
            signal,
            timeoutMs: oiTimeoutMs,
            label: 'Variational CAP 未平仓量',
          });
          const listings = isRecord(raw) && Array.isArray(raw.listings) ? raw.listings : [];
          const capRow = listings.find(item => isRecord(item) && String(item.ticker ?? '').toUpperCase() === 'CAP');
          if (isRecord(capRow)) oi = { usd: parseVariationalOiUsd(capRow), at: reqAt };
          break;
        }
        default:
          return null;
      }
      oiCooldownUntil.delete(key);
      return oi;
    } catch (err) {
      recordOiFailure(key, err, signal);
      return null;
    }
  }

  async function fetchOnchainYt(addresses: readonly string[], signal?: AbortSignal, eligibility?: Promise<number>): Promise<OnchainYtReadResult> {
    const validAddrs = [...new Set(addresses.map(a => a.trim().toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a)))];
    const calls: Multicall3Call[] = [
      { target: CAP_YT_CONTRACTS.yt, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
      { target: CAP_YT_CONTRACTS.multicall3, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
      { target: CAP_YT_CONTRACTS.multicall3, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
      {
        target: CAP_YT_CONTRACTS.morphoBlue,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(CAP_YT_MORPHO_CORE_MARKET.marketId)]),
      },
      {
        target: CAP_YT_MORPHO_CORE_MARKET.irm,
        allowFailure: true,
        callData: encodeAdaptiveCurveRateAtTarget(CAP_YT_MORPHO_CORE_MARKET.marketId),
      },
      ...validAddrs.map(addr => ({
        target: CAP_YT_CONTRACTS.yt,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(addr)]),
      })),
      ...CAP_DUMP_TRACKED_WALLETS.flatMap(w => [
        {
          target: CAP_YT_CONTRACTS.capToken,
          allowFailure: true,
          callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(w.address)]),
        },
        {
          target: CAP_YT_CONTRACTS.multicall3,
          allowFailure: true,
          callData: encodeCall(ABI_SELECTORS.getEthBalance, [encodeAddress(w.address)]),
        },
      ]),
    ];
    const callData = encodeAggregate3(calls);
    const bodyAt = (blockHash: string | null) => JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: CAP_YT_CONTRACTS.multicall3, data: callData }, blockHash ? { blockHash, requireCanonical: true } : 'latest'],
    });

    const t0 = now();
    const candidates = resolvedRpc.urls.filter(u => (rpcCooldownUntil.get(u) ?? 0) <= t0);
    const ordered = candidates.length > 0 ? candidates : resolvedRpc.urls;
    const budgetSignal = anySignal(signal ? [signal] : [], rpcBudgetMs);
    let lastErr = '以太坊 RPC 不可用';
    let fallback: OnchainYtReadResult | undefined;
    let partial: OnchainYtReadResult | undefined;

    for (const url of ordered) {
      if (budgetSignal.aborted) break;
      const label = rpcEndpointLabel(url, url === resolvedRpc.customUrl);
      try {
        // 先保留普通余额，再尝试其他节点的 EIP-1898 同块余额，不能把另一个节点的哈希贴到旧余额上。
        const header = (height: number | 'latest') => interestBlock(async (method, params) => {
          const res = await fetchJson(fetcher, url, {
            method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: budgetSignal, timeoutMs: Math.min(2_000, rpcPerUrlTimeoutMs), label: 'YT 余额区块',
          });
          return isRecord(res) && res.id === 1 && !res.error ? res.result : null;
        }, height).catch(() => null);
        let anchor = validAddrs.length ? await header('latest') : null;
        if (!anchor && fallback) continue;
        const readBalances = (hash: string | null) => fetchJson(fetcher, url, {
          method: 'POST',
          body: bodyAt(hash),
          signal: budgetSignal,
          timeoutMs: rpcPerUrlTimeoutMs,
          label: `ETH RPC(${label})`,
        });
        let raw = anchor ? await readBalances(anchor.hash).catch(() => null) : null;
        if (!isRecord(raw) || raw.error || raw.id !== 1 || typeof raw.result !== 'string' || raw.result.length < 66) {
          if (fallback) continue;
          anchor = null;
          raw = await readBalances(null);
        }
        if (!isRecord(raw) || typeof raw.result !== 'string' || !raw.result.startsWith('0x')) {
          const rpcMsg = isRecord(raw) && isRecord(raw.error) && typeof raw.error.message === 'string'
            ? raw.error.message
            : 'RPC 返回格式无效';
          throw new Error(rpcMsg);
        }
        const results = decodeAggregate3(raw.result);
        if (results.length !== calls.length) {
          throw new Error('Multicall3 返回条目数不匹配');
        }
        const supplyRes = results[0]!;
        const totalSupply = supplyRes.success && supplyRes.returnData.length >= 66
          ? scaleBigInt(decodeUint256(supplyRes.returnData), CAP_YT_DECIMALS)
          : null;
        const blockRes = results[1]!;
        const rawBlock = blockRes.success && blockRes.returnData.length >= 66 ? decodeUint256(blockRes.returnData) : null;
        const blockNumber = rawBlock !== null && rawBlock > 0n && rawBlock <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(rawBlock)
          : null;
        const tsRes = results[2]!;
        const rawTs = tsRes.success && tsRes.returnData.length >= 66 ? decodeUint256(tsRes.returnData) : null;
        const blockTimestamp = rawTs !== null && rawTs > 0n && rawTs <= BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
          ? Number(rawTs) * 1_000
          : null;
        if (anchor) {
          const checked = await header(anchor.number);
          if (anchor.number !== blockNumber || anchor.at !== blockTimestamp
            || checked?.hash !== anchor.hash || checked.at !== anchor.at) {
            // 复核失败的整份 Multicall 可能来自已失效分支，不能清空哈希后再作为普通余额使用。
            throw new Error('余额区块复核失败');
          }
        }
        const blockHash = anchor?.hash ?? null;
        const morphoRes = results[3]!;
        const rateAtTargetRes = results[4]!;
        let morphoCore: CapYtMorphoMarketInput | null = null;
        if (morphoRes.success && morphoRes.returnData.length >= 386) {
          try {
            const m = decodeMorphoMarket(morphoRes.returnData);
            const supplyAssets = roundNum(scaleBigInt(m.totalSupplyAssets, CAP_YT_MORPHO_CORE_MARKET.loanDecimals, 4), 2);
            const borrowAssets = roundNum(scaleBigInt(m.totalBorrowAssets, CAP_YT_MORPHO_CORE_MARKET.loanDecimals, 4), 2);
            const liqRaw = m.totalSupplyAssets > m.totalBorrowAssets ? m.totalSupplyAssets - m.totalBorrowAssets : 0n;
            const liquidityAssets = roundNum(scaleBigInt(liqRaw, CAP_YT_MORPHO_CORE_MARKET.loanDecimals, 4), 2);
            const utilization = m.totalSupplyAssets > 0n
              ? roundNum(Math.min(1, Number((m.totalBorrowAssets * 100_000n) / m.totalSupplyAssets) / 100_000), 5)
              : 0;
            let borrowApy: number | null = null;
            let supplyApy: number | null = null;
            if (rateAtTargetRes.success && rateAtTargetRes.returnData.length >= 66) {
              try {
                const rateAtTargetRaw = decodeAdaptiveCurveRateAtTarget(rateAtTargetRes.returnData);
                const blockSec = rawTs !== null && rawTs > 0n ? rawTs : BigInt(Math.max(0, Math.floor(now() / 1_000)));
                const ratePerSec = computeAdaptiveCurveBorrowRatePerSecond(m, rateAtTargetRaw, blockSec);
                if (ratePerSec !== null) {
                  const rawBorrowApy = borrowRatePerSecondToApy(ratePerSec);
                  borrowApy = roundNum(rawBorrowApy, 5);
                  supplyApy = roundNum(computeMorphoSupplyApy(rawBorrowApy, utilization, m.fee), 5);
                }
              } catch { /* rateAtTarget 解码失败时优雅降级为 null，不影响核心池余额 */ }
            }
            morphoCore = {
              marketId: CAP_YT_MORPHO_CORE_MARKET.marketId.toLowerCase(),
              label: CAP_YT_MORPHO_CORE_MARKET.label,
              isCore: true,
              listed: null,
              source: 'onchain',
              collateralSymbol: CAP_YT_MORPHO_CORE_MARKET.collateralSymbol,
              loanSymbol: CAP_YT_MORPHO_CORE_MARKET.loanSymbol,
              lltv: CAP_YT_MORPHO_CORE_MARKET.lltv,
              supplyAssets,
              borrowAssets,
              liquidityAssets,
              supplyUsd: supplyAssets,
              borrowUsd: borrowAssets,
              liquidityUsd: liquidityAssets,
              utilization,
              borrowApy,
              supplyApy,
              oracle: CAP_YT_MORPHO_CORE_MARKET.oracle,
            };
          } catch { /* ignore decode failure */ }
        }
        const balances = new Map<string, number | null>();
        for (let i = 0; i < validAddrs.length; i++) {
          const item = results[i + 5]!;
          const bal = item.success && item.returnData.length >= 66
            ? scaleBigInt(decodeUint256(item.returnData), CAP_YT_DECIMALS)
            : null;
          balances.set(validAddrs[i]!, bal);
        }
        const dumpOffset = 5 + validAddrs.length;
        const dumpWallets: OnchainDumpWalletRead[] = CAP_DUMP_TRACKED_WALLETS.map((w, idx) => {
          const capItem = results[dumpOffset + idx * 2]!;
          const ethItem = results[dumpOffset + idx * 2 + 1]!;
          const capBalance = capItem.success && capItem.returnData.length >= 66
            ? roundNum(scaleBigInt(decodeUint256(capItem.returnData), CAP_YT_DECIMALS, 4), 2)
            : null;
          const ethBalance = ethItem.success && ethItem.returnData.length >= 66
            ? roundNum(scaleBigInt(decodeUint256(ethItem.returnData), 18, 6), 6)
            : null;
          return { key: w.key, capBalance, ethBalance };
        });
        rpcCooldownUntil.delete(url);
        const result = { endpointLabel: label, totalSupply, balances, blockNumber, blockTimestamp, blockHash, morphoCore, dumpWallets };
        if (!validAddrs.length) return result;
        // 规范块只能证明读取的分支，不能代替各子调用成功。缺项保留作最后降级，继续寻找完整快照。
        const epoch = await eligibility;
        if (blockNumber === null || blockTimestamp === null || blockTimestamp > now() || totalSupply === null
          || !capYtFreshAt(blockTimestamp, now(), CAP_YT_PRICE_MAX_AGE_MS) || blockTimestamp < (epoch ?? 0)
          || validAddrs.some(addr => balances.get(addr) == null)) {
          partial ??= result;
          continue;
        }
        if (blockHash && blockNumber >= (fallback?.blockNumber ?? 0) && blockTimestamp >= (fallback?.blockTimestamp ?? 0)) return result;
        fallback ??= result;
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        rpcCooldownUntil.set(url, now() + RPC_COOLDOWN_MS);
        lastErr = sanitizeCapYtError(error, `ETH RPC(${label}) 读取失败`);
      }
    }
    if (!signal?.aborted) {
      if (fallback) return fallback;
      if (partial) return partial;
    }
    throw new Error(lastErr);
  }

  async function fetchCapCampaign(signal?: AbortSignal): Promise<CapYtCampaignInput> {
    const raw = await fetchJson(fetcher, CAP_YT_URLS.capApiBase, {
      signal,
      timeoutMs: httpTimeoutMs,
      label: 'Cap Campaign API',
    });
    if (!isRecord(raw)) throw new Error('Cap Campaign API 返回格式无效');
    const parsedStartMs = typeof raw.dateGte === 'string' && Number.isFinite(Date.parse(raw.dateGte))
      ? Date.parse(raw.dateGte)
      : CAP_YT_CAMPAIGN.startMs;
    const parsedMaturityMs = typeof raw.dateLt === 'string' && Number.isFinite(Date.parse(raw.dateLt))
      ? Date.parse(raw.dateLt)
      : CAP_YT_CAMPAIGN.maturityMs;
    const validWindow = parsedMaturityMs > parsedStartMs;
    const startMs = validWindow ? parsedStartMs : CAP_YT_CAMPAIGN.startMs;
    const maturityMs = validWindow ? parsedMaturityMs : CAP_YT_CAMPAIGN.maturityMs;
    const ytTotal = toNonNeg(raw.ytTotal);
    const cumulativeCapAllocated = toNonNeg(raw.cumulativeCapAllocated);
    if (ytTotal === null && cumulativeCapAllocated === null) {
      throw new Error('Cap Campaign API 缺少核心字段');
    }
    return {
      asOf: typeof raw.asOf === 'string' ? raw.asOf : null,
      startMs,
      maturityMs,
      capTotal: toPos(raw.capTotal) ?? CAP_YT_CAMPAIGN.baseCapPool,
      ytTotal,
      holders: toNonNeg(raw.holders),
      cumulativeCapAllocated,
    };
  }

  async function fetchCapAccount(address: string, signal?: AbortSignal, snapshotMs?: number): Promise<CapAccountApiResult> {
    const addr = address.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr)) throw new Error('无效的 EVM 地址');
    try {
      // 账户端点可缓存 300 秒。仅错期复查按全网快照分开缓存，响应仍需校验。
      const query = snapshotMs === undefined ? '' : '?snapshot=' + snapshotMs;
      const raw = await fetchJson(fetcher, `${CAP_YT_URLS.capApiBase}/accounts/${addr}${query}`, {
        signal,
        timeoutMs: snapshotMs === undefined ? httpTimeoutMs : Math.min(2_500, httpTimeoutMs),
        label: 'Cap Account API',
      });
      if (!isRecord(raw)) throw new Error('Cap 账户接口返回格式无效');
      const ytBalance = toNonNeg(raw.ytBalance);
      const cumulativeCapAllocated = toNonNeg(raw.cumulativeCapAllocated);
      if (ytBalance === null || cumulativeCapAllocated === null) {
        throw new Error('Cap 账户接口缺少余额或奖励字段');
      }
      return {
        asOf: typeof raw.asOf === 'string' ? raw.asOf : null,
        ytBalance,
        ytTotal: toNonNeg(raw.ytTotal),
        allocatedShare: toNonNeg(raw.allocatedShare),
        cumulativeCapAllocated,
      };
    } catch (error) {
      throw new Error(sanitizeCapYtError(error, 'Cap 账户奖励读取失败'));
    }
  }

  async function fetchCapTimeseries(range: CapYtHistoryRange, signal?: AbortSignal): Promise<CapYtHistoryPoint[]> {
    const interval = range === '7d' ? '1h_1W' : range === '30d' ? '1d_1M' : '1d_1Y';
    const raw = await fetchJson(fetcher, `${CAP_YT_URLS.capApiBase}/timeseries/${interval}`, {
      signal,
      timeoutMs: httpTimeoutMs,
      label: 'Cap Timeseries API',
    });
    if (!isRecord(raw) || !Array.isArray(raw.timeseries)) {
      throw new Error('Cap 历史序列格式无效');
    }
    const points: CapYtHistoryPoint[] = [];
    for (const item of raw.timeseries.slice(0, 2000)) {
      if (!isRecord(item) || typeof item.timestamp !== 'string') continue;
      const at = Date.parse(item.timestamp);
      if (!Number.isFinite(at)) continue;
      points.push({
        at,
        ytTotal: roundNum(toNonNeg(item.ytTotal), 2),
        holders: toNonNeg(item.holders),
        cumulativeCapAllocated: roundNum(toNonNeg(item.cumulativeCapAllocated), 2),
        ytPriceUsd: null,
        capPriceUsd: null,
        myEffectiveYt: null,
        myAccruedCap: null,
      });
    }
    points.sort((a, b) => a.at - b.at);
    return points;
  }

  // V1 报价没有 Total TVL。V2 的 timestamp 是建池时间，按本轮采集时间判鲜。
  async function fetchPendleTvl(signal?: AbortSignal): Promise<number | null> {
    const raw = await fetchJson(fetcher, CAP_YT_URLS.pendleTvlUrl, {
      signal, timeoutMs: httpTimeoutMs, maxBytes: 128 * 1024, label: 'Pendle Total TVL',
    });
    if (!isRecord(raw) || !Array.isArray(raw.results) || raw.results.length !== 1) return null;
    const market = raw.results[0];
    if (!isRecord(market) || market.chainId !== 1
      || typeof market.address !== 'string' || market.address.toLowerCase() !== CAP_YT_CONTRACTS.market
      || typeof market.yt !== 'string' || market.yt.toLowerCase() !== `1-${CAP_YT_CONTRACTS.yt}`
      || !isRecord(market.details)) return null;
    return toNonNeg(market.details.totalTvl);
  }

  async function fetchPendleMarket(signal?: AbortSignal): Promise<Omit<CapYtMarketInput, 'capPriceUsd' | 'capPriceSource'>> {
    const raw = await fetchJson(fetcher, CAP_YT_URLS.pendleMarketUrl, {
      signal,
      timeoutMs: httpTimeoutMs,
      label: 'Pendle V2 API',
    });
    if (!isRecord(raw)) throw new Error('Pendle 市场接口返回格式无效');
    const ytPriceUsd = isRecord(raw.yt) && isRecord(raw.yt.price) ? toPos(raw.yt.price.usd) : null;
    const ptPriceUsd = isRecord(raw.pt) && isRecord(raw.pt.price) ? toPos(raw.pt.price.usd) : null;
    const syPriceUsd = isRecord(raw.sy) && isRecord(raw.sy.price) ? toPos(raw.sy.price.usd) : null;
    const liquidityUsd = isRecord(raw.liquidity) ? toNonNeg(raw.liquidity.usd) : null;
    const volume24hUsd = isRecord(raw.tradingVolume) ? toNonNeg(raw.tradingVolume.usd) : null;
    const impliedApy = toFinite(raw.impliedApy);
    const underlyingApy = toFinite(raw.underlyingApy);
    if (ytPriceUsd === null && impliedApy === null) {
      throw new Error('Pendle 市场接口缺少价格与 APY');
    }
    return {
      ytPriceUsd,
      ptPriceUsd,
      syPriceUsd,
      impliedApy,
      underlyingApy,
      liquidityUsd,
      volume24hUsd,
      totalTvlUsd: null,
    };
  }

  async function fetchCapPriceAndFunding(
    platformQuotes: readonly CapPerpetualQuoteInput[],
    signal?: AbortSignal,
  ): Promise<CapPriceFundingResult> {
    const venuesByKey = new Map<string, CapYtFundingVenueView>();
    const tNow = now();

    function platformVenue(key: string, q: CapPerpetualQuoteInput, at: number): CapYtFundingVenueView {
      const fresh = (ts: number | null | undefined, limit: number) =>
        capYtFreshAt(ts, tNow, limit) && capYtFreshAt(ts, at, limit);
      // receivedAt 也会随费率更新，不能作为价格或费率的替代时间。
      const markVal = fresh(q.markAt, CAP_YT_PRICE_MAX_AGE_MS) ? toPos(q.mark) : null;
      const bidVal = toPos(q.bid);
      const askVal = toPos(q.ask);
      const mid = bidVal !== null && askVal !== null && askVal >= bidVal && fresh(q.bidAskAt, CAP_YT_PRICE_MAX_AGE_MS)
        ? (bidVal + askVal) / 2 : null;
      const last = fresh(q.lastAt, CAP_YT_PRICE_MAX_AGE_MS) ? toPos(q.last) : null;
      const freshMark = markVal ?? mid ?? last;
      const priceAt = markVal !== null ? q.markAt : mid !== null ? q.bidAskAt : q.lastAt;

      const fundingAt = q.fundingAt;
      const fundingFresh = fresh(fundingAt, CAP_YT_FUNDING_MAX_AGE_MS);
      const rate = fundingFresh ? toFinite(q.fundingRate) : null;
      const intervalHours = fundingFresh ? toPos(q.fundingIntervalHours) : null;
      const annPct = rate !== null && intervalHours !== null ? rate * ((365 * 24) / intervalHours) * 100 : null;

      return {
        venue: VENUE_LABELS[key] ?? q.exchange,
        symbol: q.symbol,
        markPriceUsd: roundNum(freshMark, 5),
        fundingRatePeriod: roundNum(rate, 6),
        intervalHours: intervalHours !== null ? Math.round(intervalHours * 100) / 100 : null,
        fundingAnnualizedPct: roundNum(annPct, 2),
        openInterestUsd: null,
        openInterestAt: null,
        source: 'platform',
        updatedAt: (freshMark !== null ? priceAt : fundingAt) ?? null,
        fundingAt: rate !== null ? fundingAt : null,
      };
    }

    const platformByKey = new Map<string, CapPerpetualQuoteInput>();
    for (const q of platformQuotes) {
      if (!isPlatformCapQuote(q)) continue;
      const key = q.exchange.trim().toLowerCase();
      if (!key) continue;
      const venue = platformVenue(key, q, tNow);
      if (venue.markPriceUsd === null && venue.fundingRatePeriod === null) continue;
      platformByKey.set(key, q);
      venuesByKey.set(key, venue);
    }

    const errors: string[] = [];
    const hasCompletePlatformVenue = (key: string): boolean => {
      const existing = venuesByKey.get(key);
      return !!existing && existing.markPriceUsd !== null && existing.fundingRatePeriod !== null && existing.intervalHours !== null;
    };
    const needGate = !hasCompletePlatformVenue('gate') && resolveCapQuoteAsset(venuesByKey.get('gate')?.symbol) === 'USDT';
    const needLighter = !hasCompletePlatformVenue('lighter');
    const needVar = !hasCompletePlatformVenue('variational');

    const mergePublicVenue = (key: string, pub: CapYtFundingVenueView): void => {
      if (pub.markPriceUsd === null && pub.fundingRatePeriod === null) return;
      pub.fundingAt = pub.fundingRatePeriod !== null ? pub.updatedAt : null;
      const existing = venuesByKey.get(key);
      if (!existing) {
        venuesByKey.set(key, pub);
        return;
      }
      // 费率、结算周期与年化必须同源原子择优，禁止把平台 1h 费率与公开 8h 周期混拼（D1）。
      const existingFundingComplete = existing.fundingRatePeriod !== null && existing.intervalHours !== null;
      const pubFundingComplete = pub.fundingRatePeriod !== null && pub.intervalHours !== null;
      const usePubFunding = !existingFundingComplete && (
        pubFundingComplete
        || (existing.fundingRatePeriod === null && pub.fundingRatePeriod !== null)
      );
      const fundingSource = usePubFunding ? pub : existing;
      const usePubMark = existing.markPriceUsd === null && pub.markPriceUsd !== null;
      const takePubOi = existing.openInterestUsd === null && pub.openInterestUsd !== null;
      venuesByKey.set(key, {
        ...existing,
        markPriceUsd: usePubMark ? pub.markPriceUsd : existing.markPriceUsd,
        fundingRatePeriod: fundingSource.fundingRatePeriod,
        intervalHours: fundingSource.intervalHours,
        fundingAnnualizedPct: fundingSource.fundingAnnualizedPct,
        fundingAt: fundingSource.fundingAt,
        openInterestUsd: takePubOi ? pub.openInterestUsd : existing.openInterestUsd,
        openInterestAt: takePubOi ? (pub.openInterestAt ?? null) : (existing.openInterestAt ?? null),
        updatedAt: usePubMark
          ? pub.updatedAt
          : (existing.markPriceUsd !== null ? existing.updatedAt : (usePubFunding ? pub.updatedAt : existing.updatedAt)),
        source: usePubMark ? pub.source : existing.source,
      });
    };

    const cachedGateSpec = needGate ? getCachedGateContract(tNow) : null;
    const oiTargets: Array<readonly [string, CapYtFundingVenueView]> = [];
    for (const [key, existing] of venuesByKey.entries()) {
      if (existing.openInterestUsd !== null) continue;
      if (!OI_ENRICH_VENUES.has(key)) continue;
      if (key === 'gate' && needGate) continue;
      if (key === 'lighter' && needLighter) continue;
      if (key === 'variational' && needVar) continue;
      oiTargets.push([key, existing]);
    }

    const [llamaRes, gateRes, lighterRes, varRes, oiRes] = await Promise.allSettled([
      fetchJson(fetcher, CAP_YT_URLS.defiLlamaPriceUrl, { signal, timeoutMs: httpTimeoutMs, label: 'DefiLlama CAP 价格' }),
      needGate
        ? Promise.all([
            fetchJson(fetcher, CAP_YT_URLS.gateTickerUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Gate CAP 行情' }),
            cachedGateSpec
              ? Promise.resolve(null)
              : fetchJson(fetcher, CAP_YT_URLS.gateContractUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Gate CAP 合约' }).catch(() => null),
          ])
        : Promise.resolve(null),
      needLighter
        ? Promise.all([
            fetchJson(fetcher, CAP_YT_URLS.lighterFundingUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Lighter 资金费' })
              .catch(error => { errors.push(sanitizeCapYtError(error, 'Lighter 资金费失败')); return null; }),
            fetchJson(fetcher, CAP_YT_URLS.lighterBooksUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Lighter 合约目录' }).catch(() => null),
          ])
        : Promise.resolve(null),
      needVar
        ? fetchJson(fetcher, CAP_YT_URLS.variationalStatsUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Variational 公开统计' })
        : Promise.resolve(null),
      oiTargets.length > 0
        ? Promise.all(
            oiTargets.map(async ([key, existing]) => [key, await fetchVenueOpenInterest(key, existing, tNow, signal)] as const),
          )
        : Promise.resolve([] as Array<readonly [string, SingleOi | null]>),
    ]);

    // Re-evaluate the original candidates before merging public data. OI requests
    // may outlive the preferred mark even though the book or last trade is fresh.
    const selectedAt = now();
    const openInterest = new Map(oiRes.status === 'fulfilled' ? oiRes.value : []);
    if (selectedAt !== tNow) {
      for (const [key, q] of platformByKey) venuesByKey.set(key, platformVenue(key, q, selectedAt));
    }

    let llamaPrice: number | null = null;
    let llamaAt: number | null = null;
    if (llamaRes.status === 'fulfilled' && isRecord(llamaRes.value) && isRecord(llamaRes.value.coins)) {
      const key = `ethereum:${CAP_YT_CONTRACTS.capToken}`;
      const coin = llamaRes.value.coins[key] ?? llamaRes.value.coins[key.toLowerCase()];
      if (isRecord(coin)) {
        const seconds = toPos(coin.timestamp);
        llamaAt = seconds === null ? null : seconds * 1000;
        if (capYtFreshAt(llamaAt, tNow, CAP_YT_PRICE_MAX_AGE_MS)) llamaPrice = toPos(coin.price);
      }
    } else if (llamaRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(llamaRes.reason, 'DefiLlama 失败'));
    }

    if (gateRes.status === 'fulfilled' && Array.isArray(gateRes.value)) {
      const [tickersRaw, contractRaw] = gateRes.value;
      const gateSpec = updateGateContractCache(contractRaw, tNow) ?? cachedGateSpec;
      const ticker = Array.isArray(tickersRaw) ? tickersRaw[0] : null;
      if (isRecord(ticker)) {
        const mark = toPos(ticker.mark_price) ?? toPos(ticker.last);
        const rate = toFinite(ticker.funding_rate);
        const intervalSec = gateSpec?.fundingIntervalSec ?? (isRecord(contractRaw) ? toPos(contractRaw.funding_interval) : null);
        const intervalHours = intervalSec ? Math.max(1, Math.round(intervalSec / 3600)) : null;
        const annPct = rate !== null && intervalHours !== null ? rate * ((365 * 24) / intervalHours) * 100 : null;
        const totalSize = toNonNeg(ticker.total_size);
        const mult = gateSpec?.quantoMultiplier ?? toPos(ticker.quanto_multiplier);
        if (totalSize !== null && mult !== null) openInterest.set('gate', { qty: totalSize * mult, at: tNow });
        mergePublicVenue('gate', {
          venue: 'Gate',
          symbol: 'CAP_USDT',
          markPriceUsd: roundNum(mark, 5),
          fundingRatePeriod: roundNum(rate, 6),
          intervalHours,
          fundingAnnualizedPct: roundNum(annPct, 2),
          openInterestUsd: null,
          openInterestAt: null,
          source: 'public',
          updatedAt: tNow,
        });
      }
    } else if (gateRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(gateRes.reason, 'Gate 失败'));
    }

    if (lighterRes.status === 'fulfilled' && Array.isArray(lighterRes.value)) {
      const [fundingRaw, booksRaw] = lighterRes.value;
      const rates = isRecord(fundingRaw) && Array.isArray(fundingRaw.funding_rates) ? fundingRaw.funding_rates : [];
      const capRate = rates.find(r => isRecord(r) && String(r.exchange ?? '').toLowerCase() === 'lighter' && String(r.symbol ?? '').toUpperCase() === 'CAP');
      const capBook = findLighterCapBook(booksRaw);
      const rate = isRecord(capRate) ? toFinite(capRate.rate) : null;
      const mark = capBook ? (toPos(capBook.last_trade_price) ?? toPos(capBook.mark_price)) : null;
      const oiTokens = capBook ? toNonNeg(capBook.open_interest) : null;
      if (oiTokens !== null) openInterest.set('lighter', { qty: oiTokens, at: tNow });
      if (rate !== null || mark !== null) {
        // Lighter /api/v1/funding-rates 返回 8 小时等价费率
        const intervalHours = 8;
        const annPct = rate !== null ? rate * ((365 * 24) / intervalHours) * 100 : null;
        mergePublicVenue('lighter', {
          venue: 'Lighter',
          symbol: 'CAP',
          markPriceUsd: roundNum(mark, 5),
          fundingRatePeriod: roundNum(rate, 6),
          intervalHours,
          fundingAnnualizedPct: roundNum(annPct, 2),
          openInterestUsd: null,
          openInterestAt: null,
          source: 'public',
          updatedAt: tNow,
        });
      }
    } else if (lighterRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(lighterRes.reason, 'Lighter 失败'));
    }

    if (varRes.status === 'fulfilled' && isRecord(varRes.value) && Array.isArray(varRes.value.listings)) {
      const capRow = varRes.value.listings.find(item => isRecord(item) && String(item.ticker ?? '').toUpperCase() === 'CAP');
      if (isRecord(capRow)) {
        const mark = toPos(capRow.mark_price);
        const annDecimal = toFinite(capRow.funding_rate);
        const intervalSec = toPos(capRow.funding_interval_s) ?? 28_800;
        const intervalHours = Math.max(1, Math.round(intervalSec / 3600));
        const ratePerPeriod = annDecimal !== null ? annDecimal * (intervalHours / (365 * 24)) : null;
        const varOiUsd = parseVariationalOiUsd(capRow);
        mergePublicVenue('variational', {
          venue: 'Variational',
          symbol: 'CAP',
          markPriceUsd: roundNum(mark, 5),
          fundingRatePeriod: roundNum(ratePerPeriod, 6),
          intervalHours,
          fundingAnnualizedPct: annDecimal !== null ? roundNum(annDecimal * 100, 2) : null,
          openInterestUsd: varOiUsd,
          openInterestAt: varOiUsd !== null ? tNow : null,
          source: 'public',
          updatedAt: tNow,
        });
      }
    } else if (varRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(varRes.reason, 'Variational 失败'));
    }

    const funding = [...venuesByKey.entries()]
      .sort(([a], [b]) => venueSortKey(a) - venueSortKey(b))
      .map(([key, v]) => {
        const row = capYtVenueAt(v, selectedAt, CAP_YT_PRICE_MAX_AGE_MS);
        const oi = openInterest.get(key);
        if (oi && row.openInterestUsd === null) {
          const oiTickerFresh = capYtFreshAt(oi.at, selectedAt, CAP_YT_PRICE_MAX_AGE_MS);
          const resolved = resolveSingleOi(oi, row.markPriceUsd, row.markPriceUsd !== null ? row.updatedAt : null, oiTickerFresh);
          if (resolved.usd !== null && capYtFreshAt(resolved.at, selectedAt, CAP_YT_OI_MAX_AGE_MS)) {
            row.openInterestUsd = resolved.usd;
            row.openInterestAt = resolved.at;
          } else {
            row.openInterestUsd = null;
            row.openInterestAt = null;
          }
        }
        return row;
      });

    let capPriceUsd: number | null = null;
    let capPriceSource: string | null = null;
    let capPriceAt: number | null = null;
    for (const v of funding) {
      if (v.markPriceUsd !== null && v.markPriceUsd > 0) {
        capPriceUsd = v.markPriceUsd;
        capPriceAt = v.updatedAt;
        capPriceSource = `${v.venue}${v.source === 'platform' ? ' (平台行情)' : ' 公开'}`;
        break;
      }
    }
    if (capPriceUsd === null && llamaPrice !== null && capYtFreshAt(llamaAt, selectedAt, CAP_YT_PRICE_MAX_AGE_MS)) {
      capPriceUsd = roundNum(llamaPrice, 5);
      capPriceSource = 'DefiLlama';
      capPriceAt = llamaAt;
    }

    return { capPriceUsd, capPriceSource, capPriceAt, funding, errors };
  }

  function mergeCapYtMorphoMarkets(
    restMarkets: readonly CapYtMorphoMarketInput[],
    onchainCore: CapYtMorphoMarketInput | null,
  ): CapYtMorphoMarketInput[] {
    const coreId = CAP_YT_MORPHO_CORE_MARKET.marketId.toLowerCase();
    const byId = new Map<string, CapYtMorphoMarketInput>();
    for (const m of restMarkets) {
      byId.set(m.marketId.toLowerCase(), { ...m, marketId: m.marketId.toLowerCase(), isCore: m.marketId.toLowerCase() === coreId });
    }
    if (onchainCore) {
      const idLower = onchainCore.marketId.toLowerCase();
      const restItem = byId.get(idLower);
      if (!restItem) {
        byId.set(idLower, { ...onchainCore, marketId: idLower, isCore: true });
      } else {
        byId.set(idLower, {
          ...restItem,
          isCore: true,
          source: 'onchain_rest',
          supplyAssets: onchainCore.supplyAssets ?? restItem.supplyAssets,
          borrowAssets: onchainCore.borrowAssets ?? restItem.borrowAssets,
          liquidityAssets: onchainCore.liquidityAssets ?? restItem.liquidityAssets,
          supplyUsd: onchainCore.supplyUsd ?? restItem.supplyUsd,
          borrowUsd: onchainCore.borrowUsd ?? restItem.borrowUsd,
          liquidityUsd: onchainCore.liquidityUsd ?? restItem.liquidityUsd,
          utilization: onchainCore.utilization ?? restItem.utilization,
          borrowApy: onchainCore.borrowApy ?? restItem.borrowApy,
          supplyApy: onchainCore.supplyApy ?? restItem.supplyApy,
          oracle: restItem.oracle ?? onchainCore.oracle,
        });
      }
    }
    return [...byId.values()].sort((a, b) => {
      if (a.isCore !== b.isCore) return a.isCore ? -1 : 1;
      const diff = (b.supplyUsd ?? 0) - (a.supplyUsd ?? 0);
      if (diff !== 0) return diff;
      return a.marketId < b.marketId ? -1 : 1;
    });
  }

  async function fetchMorphoMarkets(
    onchainCore: CapYtMorphoMarketInput | null,
    signal?: AbortSignal,
  ): Promise<CapYtMorphoFetchOutcome> {
    const coreFallback = mergeCapYtMorphoMarkets([], onchainCore);
    const coreId = CAP_YT_MORPHO_CORE_MARKET.marketId.toLowerCase();
    try {
      const restRes = await morphoRest.discoverMarkets({
        collateralAddresses: [CAP_YT_CONTRACTS.pt],
        coreMarketIds: new Set([coreId]),
        fallbackTokenUsdPrices: new Map([[CAP_YT_CONTRACTS.usdc.toLowerCase(), 1]]),
        signal,
      });
      if (restRes.inCooldown) {
        return {
          ok: coreFallback.length > 0,
          discoveryComplete: false,
          markets: coreFallback,
          detail: coreFallback.length > 0 ? `链上核心池 ${coreFallback.length} 池（Morpho API 冷却中）` : 'Morpho REST API 冷却中',
          error: 'Morpho REST API 冷却中',
        };
      }

      const parsed: CapYtMorphoMarketInput[] = restRes.markets.map(item => ({
        marketId: item.marketId,
        label: `${item.collateralSymbol} / ${item.loanSymbol}`,
        isCore: item.marketId === coreId,
        listed: item.listed,
        source: 'rest',
        collateralSymbol: item.collateralSymbol,
        loanSymbol: item.loanSymbol,
        lltv: item.lltv,
        supplyAssets: item.supplyAssets,
        borrowAssets: item.borrowAssets,
        liquidityAssets: item.liquidityAssets,
        supplyUsd: item.supplyUsd,
        borrowUsd: item.borrowUsd,
        liquidityUsd: item.liquidityUsd,
        utilization: item.utilization,
        borrowApy: item.borrowApy,
        supplyApy: item.supplyApy,
        oracle: item.oracleAddress,
      }));

      const merged = mergeCapYtMorphoMarkets(parsed, onchainCore);
      if (restRes.complete) {
        return {
          ok: true,
          discoveryComplete: true,
          markets: merged,
          detail: `${onchainCore ? '链上 + Morpho API' : 'Morpho API'} ${merged.length} 池`,
          error: null,
        };
      }
      const errText = sanitizeCapYtError(restRes.error, 'Morpho REST API 读取失败');
      return {
        ok: merged.length > 0,
        discoveryComplete: false,
        markets: merged,
        detail: merged.length > 0
          ? `${onchainCore ? '链上核心池' : 'Morpho 部分池'} ${merged.length} 池（Morpho API 降级）`
          : errText,
        error: errText,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      const errText = sanitizeCapYtError(error, 'Morpho REST API 读取失败');
      return {
        ok: coreFallback.length > 0,
        discoveryComplete: false,
        markets: coreFallback,
        detail: coreFallback.length > 0 ? `链上核心池 ${coreFallback.length} 池（Morpho API 降级）` : errText,
        error: errText,
      };
    }
  }

  function parseHexUint(raw: unknown): number | null {
    if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]+$/.test(raw)) return null;
    try {
      const bi = BigInt(raw);
      if (bi < 0n || bi > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return Number(bi);
    } catch {
      return null;
    }
  }

  async function requestRpcGetLogsChunk(
    filter: { address: string; fromBlock: number; toBlock: number; topics: readonly string[] },
    signal?: AbortSignal,
    budgetMs = rpcBudgetMs,
  ): Promise<{ label: string; url: string; logs: unknown[] }> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [{
        address: filter.address,
        fromBlock: `0x${filter.fromBlock.toString(16)}`,
        toBlock: `0x${filter.toBlock.toString(16)}`,
        topics: filter.topics,
      }],
    });
    const t0 = now();
    const candidates = resolvedRpc.urls.filter(u => (logCooldownUntil.get(u) ?? 0) <= t0);
    const ordered = candidates.length > 0 ? candidates : resolvedRpc.urls;
    const budgetSignal = anySignal(signal ? [signal] : [], Math.max(500, budgetMs));
    let lastErr = 'eth_getLogs 暂不可用';
    let chunkLimitErr: LogChunkLimitError | null = null;

    for (const url of ordered) {
      if (budgetSignal.aborted) break;
      const label = rpcEndpointLabel(url, url === resolvedRpc.customUrl);
      try {
        const res = await fetcher(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: anySignal([budgetSignal], rpcPerUrlTimeoutMs),
        });
        if (!res.ok) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          if (res.status === 413) {
            const msg = `ETH RPC(${label}) HTTP 413`;
            chunkLimitErr ??= new LogChunkLimitError(msg);
            lastErr = msg;
            continue;
          }
          logCooldownUntil.set(url, now() + (res.status === 429 ? LOG_RATE_LIMIT_COOLDOWN_MS : LOG_ERROR_COOLDOWN_MS));
          lastErr = `ETH RPC(${label}) HTTP ${res.status}`;
          continue;
        }
        const raw = await readJsonResponse(res, { maxBytes: MAX_RPC_LOG_BYTES, signal: budgetSignal });
        if (!isRecord(raw) || !Array.isArray(raw.result)) {
          const msg = isRecord(raw) && isRecord(raw.error) && typeof raw.error.message === 'string'
            ? raw.error.message
            : 'eth_getLogs 返回格式无效';
          if (isLogChunkLimitMessage(msg)) {
            const cleaned = sanitizeCapYtError(msg, `ETH RPC(${label}) 日志跨度超限`);
            chunkLimitErr ??= new LogChunkLimitError(cleaned);
            lastErr = cleaned;
            continue;
          }
          const cleaned = sanitizeCapYtError(msg, `ETH RPC(${label}) 日志扫描失败`);
          logCooldownUntil.set(url, now() + (LOG_RATE_LIMIT_RE.test(msg) ? LOG_RATE_LIMIT_COOLDOWN_MS : LOG_ERROR_COOLDOWN_MS));
          lastErr = cleaned;
          continue;
        }
        if (raw.result.length > CAP_YT_LOG_MAX_ROWS) {
          throw new LogChunkLimitError('eth_getLogs 返回条数超过上限');
        }
        logCooldownUntil.delete(url);
        return { label, url, logs: raw.result };
      } catch (error) {
        if (signal?.aborted || error instanceof LogChunkLimitError) throw error;
        if (error instanceof ExchangeResponseError && error.code === 'response_limit') {
          const msg = `ETH RPC(${label}) 日志响应超过大小上限`;
          chunkLimitErr ??= new LogChunkLimitError(msg);
          lastErr = msg;
          continue;
        }
        const cleaned = sanitizeCapYtError(error, `ETH RPC(${label}) 日志扫描失败`);
        logCooldownUntil.set(url, now() + (LOG_RATE_LIMIT_RE.test(cleaned) ? LOG_RATE_LIMIT_COOLDOWN_MS : LOG_ERROR_COOLDOWN_MS));
        lastErr = cleaned;
      }
    }
    if (chunkLimitErr) throw chunkLimitErr;
    throw new Error(lastErr);
  }

  // Resolve each event block once on the provider which returned its logs. Unverified times never enter a live window.
  async function resolveLogBlockTimes<T extends { blockHash?: string; blockTimestamp?: number }>(
    blocks: Map<string, Map<number, T[]>>, deadline: number, label: string, signal?: AbortSignal,
    priorityBlocks?: ReadonlySet<number>,
  ): Promise<void> {
    for (const [url, grouped] of blocks) {
      const numbers = [...grouped.keys()].sort((a, b) => {
        if (priorityBlocks) {
          const pa = priorityBlocks.has(a) ? 1 : 0;
          const pb = priorityBlocks.has(b) ? 1 : 0;
          if (pa !== pb) return pb - pa;
        }
        return b - a;
      });
      for (let i = 0; i < numbers.length; i += 10) {
        const remaining = deadline - now();
        if (remaining < 200) return;
        const requests = numbers.slice(i, i + 10).map(id => ({
          jsonrpc: '2.0', id, method: 'eth_getBlockByNumber', params: [`0x${id.toString(16)}`, false],
        }));
        try {
          const raw = await fetchJson(fetcher, url, {
            method: 'POST', body: JSON.stringify(requests.length === 1 ? requests[0] : requests),
            signal, timeoutMs: Math.min(remaining, rpcPerUrlTimeoutMs), maxBytes: MAX_RPC_LOG_BYTES, label,
          });
          for (const row of Array.isArray(raw) ? raw : [raw]) {
            if (!isRecord(row) || !isRecord(row.result)) continue;
            const block = parseHexUint(row.result.number);
            const seconds = parseHexUint(row.result.timestamp);
            if (block === null || block !== row.id || !requests.some(req => req.id === block)
              || !seconds || seconds * 1000 > 8.64e15) continue;
            for (const event of grouped.get(block) ?? []) {
              if (event.blockHash && event.blockHash !== String(row.result.hash).toLowerCase()) continue;
              event.blockTimestamp = seconds * 1000;
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          // Preserve the single-transaction evidence. The alert engine reports incomplete window coverage.
          break;
        }
      }
    }
  }

  async function fetchPtTransfers(
    fromBlock: number,
    toBlock: number,
    signal?: AbortSignal,
  ): Promise<PtTransferScanResult> {
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock <= 0 || toBlock < fromBlock) {
      throw new Error('无效的 PT 日志扫描区块范围');
    }
    const maxSpan = CAP_YT_LOG_CHUNK_BLOCKS * CAP_YT_LOG_MAX_CHUNKS_PER_POLL;
    const truncated = toBlock - fromBlock + 1 > maxSpan;
    const effectiveFrom = truncated ? toBlock - maxSpan + 1 : fromBlock;
    const droppedBlocks = truncated ? effectiveFrom - fromBlock : 0;
    const ptLower = CAP_YT_CONTRACTS.pt.toLowerCase();
    const events: PtTransferLogEvent[] = [];
    const blocks = new Map<string, Map<number, PtTransferLogEvent[]>>();
    let lastLabel = 'rpc';
    const deadline = now() + rpcBudgetMs;

    for (let cursor = effectiveFrom; cursor <= toBlock; cursor += CAP_YT_LOG_CHUNK_BLOCKS) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('已中止', 'AbortError');
      const chunkEnd = Math.min(toBlock, cursor + CAP_YT_LOG_CHUNK_BLOCKS - 1);
      const remaining = deadline - now();
      if (remaining <= 200) throw new Error('PT 日志扫描超出单轮时限');
      const { label, url, logs } = await requestRpcGetLogsChunk({
        address: CAP_YT_CONTRACTS.pt,
        fromBlock: cursor,
        toBlock: chunkEnd,
        topics: [ERC20_TRANSFER_TOPIC],
      }, signal, remaining);
      lastLabel = label;

      for (const item of logs) {
        if (!isRecord(item) || item.removed === true) continue;
        if (typeof item.address !== 'string' || item.address.toLowerCase() !== ptLower) continue;
        const txHash = typeof item.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item.transactionHash)
          ? item.transactionHash.toLowerCase()
          : null;
        const blockNum = parseHexUint(item.blockNumber);
        const logIndex = parseHexUint(item.logIndex);
        if (!txHash || blockNum === null || logIndex === null || blockNum < cursor || blockNum > chunkEnd) continue;
        if (!Array.isArray(item.topics) || item.topics.length < 3 || typeof item.data !== 'string' || item.data.length < 66) continue;
        const t0 = typeof item.topics[0] === 'string' ? item.topics[0].toLowerCase() : '';
        const t1 = typeof item.topics[1] === 'string' ? item.topics[1] : '';
        const t2 = typeof item.topics[2] === 'string' ? item.topics[2] : '';
        if (t0 !== ERC20_TRANSFER_TOPIC || !/^0x[0-9a-fA-F]{64}$/.test(t1) || !/^0x[0-9a-fA-F]{64}$/.test(t2)) continue;
        try {
          const from = `0x${t1.slice(-40).toLowerCase()}`;
          const to = `0x${t2.slice(-40).toLowerCase()}`;
          const amountPtRaw = decodeUint256(item.data, 0);
          if (amountPtRaw <= 0n) continue;
          const amountPt = roundNum(scaleBigInt(amountPtRaw, CAP_YT_DECIMALS, 4), 2) ?? 0;
          const blockHash = typeof item.blockHash === 'string' ? item.blockHash.toLowerCase() : undefined;
          const event = { blockNumber: blockNum, blockHash, logIndex, txHash, from, to, amountPtRaw, amountPt };
          events.push(event);
          if (!blocks.has(url)) blocks.set(url, new Map());
          const byNumber = blocks.get(url)!;
          if (!byNumber.has(blockNum)) byNumber.set(blockNum, []);
          byNumber.get(blockNum)!.push(event);
        } catch { /* skip malformed log */ }
      }
    }

    await resolveLogBlockTimes(blocks, deadline, 'PT 区块时间', signal);
    events.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    return {
      events,
      scannedFromBlock: effectiveFrom,
      scannedToBlock: toBlock,
      truncated,
      droppedBlocks,
      endpointLabel: lastLabel,
    };
  }

  async function fetchMorphoCreateMarkets(
    fromBlock: number,
    toBlock: number,
    signal?: AbortSignal,
  ): Promise<MorphoCreateScanResult> {
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock <= 0 || toBlock < fromBlock) {
      throw new Error('无效的 Morpho CreateMarket 扫描区块范围');
    }
    const maxSpan = CAP_YT_LOG_CHUNK_BLOCKS * CAP_YT_LOG_MAX_CHUNKS_PER_POLL;
    const truncated = toBlock - fromBlock + 1 > maxSpan;
    const effectiveFrom = truncated ? toBlock - maxSpan + 1 : fromBlock;
    const droppedBlocks = truncated ? effectiveFrom - fromBlock : 0;
    const morphoLower = CAP_YT_CONTRACTS.morphoBlue.toLowerCase();
    const ptLower = CAP_YT_CONTRACTS.pt.toLowerCase();
    const events: MorphoCreateMarketLogEvent[] = [];
    let lastLabel = 'rpc';
    const deadline = now() + rpcBudgetMs;

    for (let cursor = effectiveFrom; cursor <= toBlock; cursor += CAP_YT_LOG_CHUNK_BLOCKS) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('已中止', 'AbortError');
      const chunkEnd = Math.min(toBlock, cursor + CAP_YT_LOG_CHUNK_BLOCKS - 1);
      const remaining = deadline - now();
      if (remaining <= 200) throw new Error('Morpho CreateMarket 扫描超出单轮时限');
      const { label, logs } = await requestRpcGetLogsChunk({
        address: CAP_YT_CONTRACTS.morphoBlue,
        fromBlock: cursor,
        toBlock: chunkEnd,
        topics: [MORPHO_CREATE_MARKET_TOPIC],
      }, signal, remaining);
      lastLabel = label;

      for (const item of logs) {
        if (!isRecord(item) || item.removed === true) continue;
        if (typeof item.address !== 'string' || item.address.toLowerCase() !== morphoLower) continue;
        const txHash = typeof item.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item.transactionHash)
          ? item.transactionHash.toLowerCase()
          : null;
        const blockNum = parseHexUint(item.blockNumber);
        const logIndex = parseHexUint(item.logIndex);
        if (!txHash || blockNum === null || logIndex === null || blockNum < cursor || blockNum > chunkEnd) continue;
        if (!Array.isArray(item.topics) || item.topics.length < 2 || typeof item.data !== 'string' || item.data.length < 322) continue;
        const t0 = typeof item.topics[0] === 'string' ? item.topics[0].toLowerCase() : '';
        const marketId = typeof item.topics[1] === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item.topics[1])
          ? item.topics[1].toLowerCase()
          : null;
        if (t0 !== MORPHO_CREATE_MARKET_TOPIC || !marketId) continue;
        try {
          const loanToken = decodeAddress(item.data, 0);
          const collateralToken = decodeAddress(item.data, 1);
          if (collateralToken !== ptLower) continue;
          const oracle = decodeAddress(item.data, 2);
          const irm = decodeAddress(item.data, 3);
          const lltvRaw = decodeUint256(item.data, 4);
          const lltv = roundNum(scaleBigInt(lltvRaw, 18, 4), 4) ?? 0;
          events.push({
            blockNumber: blockNum,
            logIndex,
            txHash,
            marketId,
            loanToken,
            collateralToken,
            oracle,
            irm,
            lltv,
          });
        } catch { /* skip malformed log */ }
      }
    }

    events.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    return {
      events,
      scannedFromBlock: effectiveFrom,
      scannedToBlock: toBlock,
      truncated,
      droppedBlocks,
      endpointLabel: lastLabel,
    };
  }

  async function fetchCapTransfers(
    fromBlock: number,
    toBlock: number,
    signal?: AbortSignal,
  ): Promise<CapTransferScanResult> {
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock <= 0 || toBlock < fromBlock) {
      throw new Error('无效的 CAP 日志扫描区块范围');
    }
    const maxSpan = CAP_YT_LOG_CHUNK_BLOCKS * CAP_YT_LOG_MAX_CHUNKS_PER_POLL;
    // 主力充币统计采用前向逐批推进，绝不跳过前段区块；超过 24 小时断层由告警引擎显式跳转并标示不完整。
    const effectiveTo = Math.min(toBlock, fromBlock + maxSpan - 1);
    const truncated = effectiveTo < toBlock;
    const capLower = CAP_YT_CONTRACTS.capToken.toLowerCase();
    const events: RawCapTransferLogEvent[] = [];
    const blocks = new Map<string, Map<number, RawCapTransferLogEvent[]>>();
    const priorityBlocks = new Set<number>();
    let lastLabel = 'rpc';
    const deadline = now() + rpcBudgetMs;

    for (let cursor = fromBlock; cursor <= effectiveTo; cursor += CAP_YT_LOG_CHUNK_BLOCKS) {
      const chunkEnd = Math.min(effectiveTo, cursor + CAP_YT_LOG_CHUNK_BLOCKS - 1);
      // 暴跌放量期若 40 块返回日志超限或体积过大，在总时限内有界二分缩小块跨度，避免卡死直到触发断层跳扫。
      const segments: Array<[number, number]> = [[cursor, chunkEnd]];
      while (segments.length > 0) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('已中止', 'AbortError');
        const [segStart, segEnd] = segments.pop()!;
        const remaining = deadline - now();
        if (remaining <= 200) throw new Error('CAP 日志扫描超出单轮时限');
        let res: { label: string; url: string; logs: unknown[] };
        try {
          res = await requestRpcGetLogsChunk({
            address: CAP_YT_CONTRACTS.capToken,
            fromBlock: segStart,
            toBlock: segEnd,
            topics: [ERC20_TRANSFER_TOPIC],
          }, signal, remaining);
        } catch (err) {
          if (signal?.aborted) throw err;
          if (segEnd > segStart && err instanceof LogChunkLimitError) {
            const mid = Math.floor((segStart + segEnd) / 2);
            segments.push([mid + 1, segEnd], [segStart, mid]);
            continue;
          }
          throw err;
        }
        const { label, url, logs } = res;
        lastLabel = label;

        for (const item of logs) {
          if (!isRecord(item) || item.removed === true) continue;
          if (typeof item.address !== 'string' || item.address.toLowerCase() !== capLower) continue;
          const txHash = typeof item.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item.transactionHash)
            ? item.transactionHash.toLowerCase()
            : null;
          const blockNum = parseHexUint(item.blockNumber);
          const logIndex = parseHexUint(item.logIndex);
          if (!txHash || blockNum === null || logIndex === null || blockNum < segStart || blockNum > segEnd) continue;
          if (!Array.isArray(item.topics) || item.topics.length < 3 || typeof item.data !== 'string' || item.data.length < 66) continue;
          const t0 = typeof item.topics[0] === 'string' ? item.topics[0].toLowerCase() : '';
          const t1 = typeof item.topics[1] === 'string' ? item.topics[1] : '';
          const t2 = typeof item.topics[2] === 'string' ? item.topics[2] : '';
          if (t0 !== ERC20_TRANSFER_TOPIC || !/^0x[0-9a-fA-F]{64}$/.test(t1) || !/^0x[0-9a-fA-F]{64}$/.test(t2)) continue;
          try {
            const from = `0x${t1.slice(-40).toLowerCase()}`;
            const to = `0x${t2.slice(-40).toLowerCase()}`;
            const amountCapRaw = decodeUint256(item.data, 0);
            if (amountCapRaw <= 0n) continue;
            const amountCap = roundNum(scaleBigInt(amountCapRaw, CAP_YT_DECIMALS, 4), 2) ?? 0;
            const blockHash = typeof item.blockHash === 'string' ? item.blockHash.toLowerCase() : undefined;
            const event: RawCapTransferLogEvent = { blockNumber: blockNum, blockHash, logIndex, txHash, from, to, amountCapRaw, amountCap };
            events.push(event);
            if (isCapDumpRelevantPair(from, to)) {
              priorityBlocks.add(blockNum);
              if (!blocks.has(url)) blocks.set(url, new Map());
              const byNumber = blocks.get(url)!;
              if (!byNumber.has(blockNum)) byNumber.set(blockNum, []);
              byNumber.get(blockNum)!.push(event);
            }
          } catch { /* skip malformed log */ }
        }
      }
    }

    if (blocks.size > 0) {
      await resolveLogBlockTimes(blocks, deadline, 'CAP 区块时间', signal, priorityBlocks);
    }
    events.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    return {
      events,
      scannedFromBlock: fromBlock,
      scannedToBlock: effectiveTo,
      truncated,
      droppedBlocks: 0,
      endpointLabel: lastLabel,
    };
  }

  async function fetchUpbitCapMarket(signal?: AbortSignal): Promise<CapDumpUpbitMarketInput> {
    const t0 = now();
    if (upbitCooldownUntil > t0) {
      throw new Error('Upbit 行情接口冷却中');
    }
    const timeoutMs = Math.min(httpTimeoutMs, UPBIT_HTTP_TIMEOUT_MS);
    try {
      let usedFallbackBook = false;
      const [tickerRaw, bookRaw] = await Promise.all([
        fetchOiJson(fetcher, CAP_YT_URLS.upbitTickerUrl, {
          signal,
          timeoutMs,
          label: 'Upbit CAP Ticker',
        }),
        fetchOiJson(fetcher, CAP_YT_URLS.upbitOrderbookUrl, {
          signal,
          timeoutMs,
          label: 'Upbit CAP 盘口',
        }).catch(async err => {
          if (signal?.aborted) throw err;
          if (err instanceof HttpStatusError && err.status === 400) {
            usedFallbackBook = true;
            return fetchOiJson(fetcher, CAP_YT_URLS.upbitOrderbookFallbackUrl, {
              signal,
              timeoutMs,
              label: 'Upbit CAP 默认盘口',
            });
          }
          throw err;
        }),
      ]);

      // L049：以请求发起时刻 t0 锚定采集时间，防止慢响应静默延长 TTL。
      const fetchedAt = t0;
      const tickers = Array.isArray(tickerRaw) ? tickerRaw : [];
      const capTicker = tickers.find(item => isRecord(item) && String(item.market ?? '').toUpperCase() === 'KRW-CAP');
      const usdtTicker = tickers.find(item => isRecord(item) && String(item.market ?? '').toUpperCase() === 'KRW-USDT');
      if (!isRecord(capTicker) || !isRecord(usdtTicker)) {
        throw new Error('Upbit Ticker 缺少 KRW-CAP 或 KRW-USDT');
      }
      const priceKrw = toPos(capTicker.trade_price);
      const krwUsdt = toPos(usdtTicker.trade_price);
      if (priceKrw === null || krwUsdt === null) {
        throw new Error('Upbit Ticker 价格无效');
      }

      const books = Array.isArray(bookRaw) ? bookRaw : [];
      const capBook = books.find(item => isRecord(item) && String(item.market ?? '').toUpperCase() === 'KRW-CAP');
      const units = isRecord(capBook) && Array.isArray(capBook.orderbook_units) ? capBook.orderbook_units : [];
      const bids: Array<{ priceKrw: number; sizeCap: number }> = [];
      const asks: Array<{ priceKrw: number; sizeCap: number }> = [];
      for (const u of units) {
        if (!isRecord(u)) continue;
        const bp = toPos(u.bid_price);
        const bs = toPos(u.bid_size);
        if (bp !== null && bs !== null) bids.push({ priceKrw: bp, sizeCap: bs });
        const ap = toPos(u.ask_price);
        const asz = toPos(u.ask_size);
        if (ap !== null && asz !== null) asks.push({ priceKrw: ap, sizeCap: asz });
      }
      if (bids.length === 0 && asks.length === 0) {
        throw new Error('Upbit 盘口档位为空');
      }

      // A quiet ticker can lag a moving book. Each clock only dates its own fields.
      const receivedAt = now();
      const sourceTime = (value: unknown) => {
        const ts = toPos(value);
        return ts !== null && Number.isSafeInteger(ts) && ts <= receivedAt + 5_000 ? ts : null;
      };
      const exchangeTimestamp = isRecord(capBook) ? sourceTime(capBook.timestamp) : null;
      const tickerTime = (ticker: Record<string, unknown>) => {
        const at = sourceTime(ticker.timestamp);
        const tradeAt = ticker.trade_timestamp === undefined ? at : sourceTime(ticker.trade_timestamp);
        return at === null || tradeAt === null ? null : Math.min(fetchedAt, at, tradeAt);
      };
      const changeRate = toFinite(capTicker.signed_change_rate);
      const change24hPct = changeRate !== null ? changeRate * 100 : null;
      const volume24hCap = toNonNeg(capTicker.acc_trade_volume_24h);
      const volume24hKrw = toNonNeg(capTicker.acc_trade_price_24h);

      upbitCooldownUntil = 0;
      return {
        fetchedAt,
        exchangeTimestamp,
        tickerAt: tickerTime(capTicker),
        fxAt: tickerTime(usdtTicker),
        krwUsdt,
        priceKrw,
        change24hPct,
        volume24hCap,
        volume24hKrw,
        bestBidKrw: bids[0]?.priceKrw ?? null,
        bestAskKrw: asks[0]?.priceKrw ?? null,
        levels: Math.max(bids.length, asks.length),
        bids,
        asks,
        usedFallbackBook,
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      const t = now();
      if (err instanceof HttpStatusError) {
        if (err.status === 451 || err.status === 403) {
          upbitCooldownUntil = t + UPBIT_GEO_BLOCK_COOLDOWN_MS;
        } else if (err.status === 429 || err.status === 418) {
          upbitCooldownUntil = t + (err.retryAfterMs ?? UPBIT_RATE_LIMIT_COOLDOWN_MS);
        } else {
          upbitCooldownUntil = t + UPBIT_ERROR_COOLDOWN_MS;
        }
      } else {
        upbitCooldownUntil = t + UPBIT_ERROR_COOLDOWN_MS;
      }
      throw new Error(sanitizeCapYtError(err, 'Upbit 行情读取失败'));
    }
  }

  return {
    fetchOnchainYt,
    fetchInterest,
    fetchCapCampaign,
    fetchCapAccount,
    fetchCapTimeseries,
    fetchPendleMarket,
    fetchPendleTvl,
    fetchCapPriceAndFunding,
    fetchMorphoMarkets,
    fetchPtTransfers,
    fetchMorphoCreateMarkets,
    fetchCapTransfers,
    fetchUpbitCapMarket,
  };
}
