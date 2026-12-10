// Cap Pendle YT-stcUSD 外部公开数据采集客户端（docs/cap-yt.md）。
// - 以太坊主网 Multicall3 一次同块聚合读取 YT.totalSupply() 与所有资产 EVM 钱包的 YT.balanceOf()；
// - Cap 官方公开 API 读取全网活动、单钱包合格 YT/已累计 CAP 与历史序列；
// - Pendle V2 API 读取市场 Implied/Underlying APY、YT 价格与流动性；
// - $CAP 实时价格与多所资金费率优先复用平台 monitor.perpetual.liveQuotes()，缺失时并发回退公开接口；
// - 遵循 L206（统一 anySignal）与 L208（BigInt 精度缩放）；全部错误文本剥离 42 位以太坊地址。
import { anySignal } from '../any-signal.mjs';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeCall,
  scaleBigInt,
  type Multicall3Call,
} from '../apyx/abi.ts';
import { resolveEthRpcUrls, rpcEndpointLabel } from '../apyx/contracts.ts';
import { createKeepAliveFetch, type EthFetchImpl } from '../eth/http-pool.ts';
import { readJsonResponse } from '../vendor/response.mjs';
import {
  CAP_YT_CAMPAIGN,
  CAP_YT_CONTRACTS,
  CAP_YT_DECIMALS,
  CAP_YT_URLS,
  isCapPerpSymbol,
  sanitizeCapYtError,
} from './contracts.ts';
import {
  roundNum,
  type CapYtCampaignInput,
  type CapYtFundingVenueView,
  type CapYtHistoryPoint,
  type CapYtHistoryRange,
  type CapYtMarketInput,
} from './model.ts';

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_PER_URL_TIMEOUT_MS = 7_000;
const DEFAULT_RPC_BUDGET_MS = 16_000;
const RPC_COOLDOWN_MS = 45_000;
const PLATFORM_PRICE_STALE_MS = 180_000;
const PLATFORM_FUNDING_STALE_MS = 300_000;
const MAX_FUTURE_MS = 60_000;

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
  funding: CapYtFundingVenueView[];
  errors: string[];
}

export interface CapYtClients {
  fetchOnchainYt(addresses: readonly string[], signal?: AbortSignal): Promise<OnchainYtReadResult>;
  fetchCapCampaign(signal?: AbortSignal): Promise<CapYtCampaignInput>;
  fetchCapAccount(address: string, signal?: AbortSignal): Promise<CapAccountApiResult>;
  fetchCapTimeseries(range: CapYtHistoryRange, signal?: AbortSignal): Promise<CapYtHistoryPoint[]>;
  fetchPendleMarket(signal?: AbortSignal): Promise<Omit<CapYtMarketInput, 'capPriceUsd' | 'capPriceSource'>>;
  fetchCapPriceAndFunding(platformQuotes: readonly CapPerpetualQuoteInput[], signal?: AbortSignal): Promise<CapPriceFundingResult>;
}

export interface CapYtClientsOptions {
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
    label: string;
  },
): Promise<unknown> {
  const sig = anySignal(opts.signal ? [opts.signal] : [], opts.timeoutMs);
  const res = await fetcher(url, {
    method: opts.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    ...(opts.body ? { body: opts.body } : {}),
    signal: sig,
  });
  if (!res.ok) {
    throw new Error(`${opts.label} HTTP ${res.status}`);
  }
  return readJsonResponse(res, { maxBytes: opts.maxBytes ?? MAX_JSON_BYTES, signal: sig });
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

  async function fetchOnchainYt(addresses: readonly string[], signal?: AbortSignal): Promise<OnchainYtReadResult> {
    const validAddrs = [...new Set(addresses.map(a => a.trim().toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a)))];
    const calls: Multicall3Call[] = [
      { target: CAP_YT_CONTRACTS.yt, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
      ...validAddrs.map(addr => ({
        target: CAP_YT_CONTRACTS.yt,
        allowFailure: true,
        callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(addr)]),
      })),
    ];
    const callData = encodeAggregate3(calls);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: CAP_YT_CONTRACTS.multicall3, data: callData }, 'latest'],
    });

    const t0 = now();
    const candidates = resolvedRpc.urls.filter(u => (rpcCooldownUntil.get(u) ?? 0) <= t0);
    const ordered = candidates.length > 0 ? candidates : resolvedRpc.urls;
    const budgetSignal = anySignal(signal ? [signal] : [], rpcBudgetMs);
    let lastErr = '以太坊 RPC 不可用';

    for (const url of ordered) {
      if (budgetSignal.aborted) break;
      const label = rpcEndpointLabel(url, url === resolvedRpc.customUrl);
      try {
        const raw = await fetchJson(fetcher, url, {
          method: 'POST',
          body,
          signal: budgetSignal,
          timeoutMs: rpcPerUrlTimeoutMs,
          label: `ETH RPC(${label})`,
        });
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
        const balances = new Map<string, number | null>();
        for (let i = 0; i < validAddrs.length; i++) {
          const item = results[i + 1]!;
          const bal = item.success && item.returnData.length >= 66
            ? scaleBigInt(decodeUint256(item.returnData), CAP_YT_DECIMALS)
            : null;
          balances.set(validAddrs[i]!, bal);
        }
        rpcCooldownUntil.delete(url);
        return { endpointLabel: label, totalSupply, balances };
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        rpcCooldownUntil.set(url, now() + RPC_COOLDOWN_MS);
        lastErr = sanitizeCapYtError(error, `ETH RPC(${label}) 读取失败`);
      }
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
    const startMs = typeof raw.dateGte === 'string' && Number.isFinite(Date.parse(raw.dateGte))
      ? Date.parse(raw.dateGte)
      : CAP_YT_CAMPAIGN.startMs;
    const maturityMs = typeof raw.dateLt === 'string' && Number.isFinite(Date.parse(raw.dateLt))
      ? Date.parse(raw.dateLt)
      : CAP_YT_CAMPAIGN.maturityMs;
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

  async function fetchCapAccount(address: string, signal?: AbortSignal): Promise<CapAccountApiResult> {
    const addr = address.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr)) throw new Error('无效的 EVM 地址');
    try {
      const raw = await fetchJson(fetcher, `${CAP_YT_URLS.capApiBase}/accounts/${addr}`, {
        signal,
        timeoutMs: httpTimeoutMs,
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
    const totalTvlUsd = toNonNeg(raw.totalTvl);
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
      totalTvlUsd,
    };
  }

  async function fetchCapPriceAndFunding(
    platformQuotes: readonly CapPerpetualQuoteInput[],
    signal?: AbortSignal,
  ): Promise<CapPriceFundingResult> {
    const venuesByKey = new Map<string, CapYtFundingVenueView>();
    const tNow = now();

    const isFreshTs = (ts: number | null | undefined, maxAgeMs: number): ts is number =>
      typeof ts === 'number' && Number.isFinite(ts) && tNow - ts <= maxAgeMs && ts <= tNow + MAX_FUTURE_MS;

    for (const q of platformQuotes) {
      if (!isPlatformCapQuote(q)) continue;
      const key = q.exchange.trim().toLowerCase();
      if (!key) continue;
      const markVal = toPos(q.mark);
      const bidVal = toPos(q.bid);
      const askVal = toPos(q.ask);
      const lastVal = toPos(q.last);
      const rawMark = markVal ?? (bidVal !== null && askVal !== null ? (bidVal + askVal) / 2 : lastVal);
      const priceAt = markVal !== null
        ? (q.markAt ?? q.receivedAt)
        : (bidVal !== null && askVal !== null ? (q.bidAskAt ?? q.receivedAt) : q.receivedAt);
      const freshMark = rawMark !== null && isFreshTs(priceAt, PLATFORM_PRICE_STALE_MS) ? rawMark : null;

      const fundingAt = q.fundingAt ?? q.receivedAt;
      const fundingFresh = isFreshTs(fundingAt, PLATFORM_FUNDING_STALE_MS);
      const rate = fundingFresh ? toFinite(q.fundingRate) : null;
      const intervalHours = fundingFresh ? toPos(q.fundingIntervalHours) : null;
      const annPct = rate !== null && intervalHours !== null ? rate * ((365 * 24) / intervalHours) * 100 : null;
      if (freshMark === null && rate === null) continue;

      venuesByKey.set(key, {
        venue: VENUE_LABELS[key] ?? q.exchange,
        symbol: q.symbol,
        markPriceUsd: roundNum(freshMark, 5),
        fundingRatePeriod: roundNum(rate, 6),
        intervalHours: intervalHours !== null ? Math.round(intervalHours * 100) / 100 : null,
        fundingAnnualizedPct: roundNum(annPct, 2),
        openInterestUsd: null,
        source: 'platform',
        updatedAt: freshMark !== null ? priceAt : fundingAt,
      });
    }

    const errors: string[] = [];
    const hasCompletePlatformVenue = (key: string): boolean => {
      const existing = venuesByKey.get(key);
      return !!existing && existing.markPriceUsd !== null && existing.fundingRatePeriod !== null && existing.intervalHours !== null;
    };
    const needGate = !hasCompletePlatformVenue('gate');
    const needLighter = !hasCompletePlatformVenue('lighter');
    const needVar = !hasCompletePlatformVenue('variational');

    const mergePublicVenue = (key: string, pub: CapYtFundingVenueView): void => {
      const existing = venuesByKey.get(key);
      if (!existing) {
        venuesByKey.set(key, pub);
        return;
      }
      const mergedRate = existing.fundingRatePeriod ?? pub.fundingRatePeriod;
      const mergedInterval = existing.intervalHours ?? pub.intervalHours;
      const mergedAnn = existing.fundingAnnualizedPct
        ?? (mergedRate !== null && mergedInterval !== null ? roundNum(mergedRate * ((365 * 24) / mergedInterval) * 100, 2) : pub.fundingAnnualizedPct);
      venuesByKey.set(key, {
        ...existing,
        markPriceUsd: existing.markPriceUsd ?? pub.markPriceUsd,
        fundingRatePeriod: mergedRate,
        intervalHours: mergedInterval,
        fundingAnnualizedPct: mergedAnn,
        openInterestUsd: existing.openInterestUsd ?? pub.openInterestUsd,
        updatedAt: existing.updatedAt ?? pub.updatedAt,
      });
    };

    const [llamaRes, gateRes, lighterRes, varRes] = await Promise.allSettled([
      fetchJson(fetcher, CAP_YT_URLS.defiLlamaPriceUrl, { signal, timeoutMs: httpTimeoutMs, label: 'DefiLlama CAP 价格' }),
      needGate
        ? Promise.all([
            fetchJson(fetcher, CAP_YT_URLS.gateTickerUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Gate CAP 行情' }),
            fetchJson(fetcher, CAP_YT_URLS.gateContractUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Gate CAP 合约' }).catch(() => null),
          ])
        : Promise.resolve(null),
      needLighter
        ? Promise.all([
            fetchJson(fetcher, CAP_YT_URLS.lighterFundingUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Lighter 资金费' }),
            fetchJson(fetcher, CAP_YT_URLS.lighterBooksUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Lighter 合约目录' }).catch(() => null),
          ])
        : Promise.resolve(null),
      needVar
        ? fetchJson(fetcher, CAP_YT_URLS.variationalStatsUrl, { signal, timeoutMs: httpTimeoutMs, label: 'Variational 公开统计' })
        : Promise.resolve(null),
    ]);

    let llamaPrice: number | null = null;
    if (llamaRes.status === 'fulfilled' && isRecord(llamaRes.value) && isRecord(llamaRes.value.coins)) {
      const key = `ethereum:${CAP_YT_CONTRACTS.capToken}`;
      const coin = llamaRes.value.coins[key] ?? llamaRes.value.coins[key.toLowerCase()];
      if (isRecord(coin)) llamaPrice = toPos(coin.price);
    } else if (llamaRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(llamaRes.reason, 'DefiLlama 失败'));
    }

    if (gateRes.status === 'fulfilled' && Array.isArray(gateRes.value)) {
      const [tickersRaw, contractRaw] = gateRes.value;
      const ticker = Array.isArray(tickersRaw) ? tickersRaw[0] : null;
      if (isRecord(ticker)) {
        const mark = toPos(ticker.mark_price) ?? toPos(ticker.last);
        const rate = toFinite(ticker.funding_rate);
        const intervalSec = isRecord(contractRaw) ? toPos(contractRaw.funding_interval) : null;
        const intervalHours = intervalSec ? Math.max(1, Math.round(intervalSec / 3600)) : 4;
        const annPct = rate !== null ? rate * ((365 * 24) / intervalHours) * 100 : null;
        const oiUsd = toNonNeg(ticker.total_size) !== null && mark !== null && isRecord(contractRaw)
          ? (toNonNeg(ticker.total_size)! * (toPos(contractRaw.quanto_multiplier) ?? 1) * mark)
          : null;
        mergePublicVenue('gate', {
          venue: 'Gate',
          symbol: 'CAP_USDT',
          markPriceUsd: roundNum(mark, 5),
          fundingRatePeriod: roundNum(rate, 6),
          intervalHours,
          fundingAnnualizedPct: roundNum(annPct, 2),
          openInterestUsd: roundNum(oiUsd, 2),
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
      const books = isRecord(booksRaw) && Array.isArray(booksRaw.order_book_details) ? booksRaw.order_book_details : [];
      const capBook = books.find(b => isRecord(b) && String(b.symbol ?? '').toUpperCase() === 'CAP');
      const rate = isRecord(capRate) ? toFinite(capRate.rate) : null;
      const mark = isRecord(capBook) ? (toPos(capBook.last_trade_price) ?? toPos(capBook.mark_price)) : null;
      const oiTokens = isRecord(capBook) ? toNonNeg(capBook.open_interest) : null;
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
          openInterestUsd: oiTokens !== null && mark !== null ? roundNum(oiTokens * mark, 2) : null,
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
        const oiRec = isRecord(capRow.open_interest) ? capRow.open_interest : null;
        const oiUsd = oiRec
          ? ((toNonNeg(oiRec.long_open_interest) ?? 0) + (toNonNeg(oiRec.short_open_interest) ?? 0))
          : null;
        mergePublicVenue('variational', {
          venue: 'Variational',
          symbol: 'CAP',
          markPriceUsd: roundNum(mark, 5),
          fundingRatePeriod: roundNum(ratePerPeriod, 6),
          intervalHours,
          fundingAnnualizedPct: annDecimal !== null ? roundNum(annDecimal * 100, 2) : null,
          openInterestUsd: oiUsd !== null && oiUsd > 0 ? roundNum(oiUsd, 2) : null,
          source: 'public',
          updatedAt: tNow,
        });
      }
    } else if (varRes.status === 'rejected') {
      errors.push(sanitizeCapYtError(varRes.reason, 'Variational 失败'));
    }

    const funding = [...venuesByKey.entries()]
      .sort(([a], [b]) => venueSortKey(a) - venueSortKey(b))
      .map(([, v]) => v);

    let capPriceUsd: number | null = null;
    let capPriceSource: string | null = null;
    for (const v of funding) {
      if (v.markPriceUsd !== null && v.markPriceUsd > 0) {
        capPriceUsd = v.markPriceUsd;
        capPriceSource = `${v.venue}${v.source === 'platform' ? ' (平台行情)' : ' 公开'}`;
        break;
      }
    }
    if (capPriceUsd === null && llamaPrice !== null) {
      capPriceUsd = roundNum(llamaPrice, 5);
      capPriceSource = 'DefiLlama';
    }

    return { capPriceUsd, capPriceSource, funding, errors };
  }

  return {
    fetchOnchainYt,
    fetchCapCampaign,
    fetchCapAccount,
    fetchCapTimeseries,
    fetchPendleMarket,
    fetchCapPriceAndFunding,
  };
}
