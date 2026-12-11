// Automatic multi-venue universe scanner for cex-wick: filters Gate/Bitget ∩ Binance USDT perpetuals
// by identity, price parity, volume, 50bps depth & slippage, basis, funding, and L205 isolation.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../any-signal.mjs';
import type { VenueConnector } from '../connector.ts';
import type { AccountBinding } from '../contracts.ts';
import { cmp, decimal, isZero } from '../decimal.ts';
import type { FetchLike } from '../live/http.ts';
import { EXCLUDED_NATIVE_BASES, isKnownEquityTicker } from '../live/native-symbols.ts';
import {
  CATCH_VENUES,
  commonDecimalStep,
  diffBps,
  midDecimal,
  sanitizeErrorText,
  TOP_CAP_DEFAULT_EXCLUDE,
  venueSymbolKey,
  type CatchVenueId,
  type SymbolContractRules,
  type UniverseExcludedEntry,
  type UniverseSnapshot,
  type UniverseSymbolEntry,
  type VenueSymbolKey,
  type VenueWickConfig,
  type WickConfig,
  type WickTier,
} from './types.ts';
import type {
  CatchVenueAdapter,
  VenueContractSummary,
  VenueDepth,
  VenueOpenOrderSummary,
  VenuePositionRow,
  VenuePremiumIndex,
  VenueTicker24h,
} from './venues/types.ts';

const BINANCE_FAPI = 'https://fapi.binance.com';
const MULTIPLIER_RE = /^(?:10{3,7}|1M)[A-Z0-9]+USDT$/;
const TOP_CAP_SET = new Set<string>(TOP_CAP_DEFAULT_EXCLUDE);
const MAX_RATE_LIMIT_BACKOFF_MS = 4_000;

export interface DepthProbePolicy {
  concurrency: number;
  minIntervalMs: number;
  maxRetries: number;
  retryBaseMs: number;
}

export const VENUE_DEPTH_PROBE_POLICY: Record<CatchVenueId, DepthProbePolicy> = {
  gate: { concurrency: 4, minIntervalMs: 0, maxRetries: 2, retryBaseMs: 500 },
  // Bitget /api/v2/mix/market/merge-depth enforces 20 req/s per IP (shared across modules on the same host).
  // Keep steady probing around ~9 req/s with low concurrency and shared 429 backoff so scans never trip 429 storms.
  bitget: { concurrency: 2, minIntervalMs: 110, maxRetries: 3, retryBaseMs: 600 },
};

export function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\bHTTP\s*429\b/i.test(msg)
    || /错误码\s*429\b/.test(msg)
    || /\bTOO_MANY_REQUESTS\b/i.test(msg)
    || /\bREQUEST_RATE_LIMIT\b/i.test(msg)
    || /too many requests/i.test(msg)
    || /rate\s*limit/i.test(msg);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class DepthRequestPacer {
  private nextSlotAt = 0;
  private cooldownUntil = 0;
  private cooldownEpoch = 0;
  private readonly minIntervalMs: number;
  private readonly monoNow: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(
    minIntervalMs: number,
    monoNow: () => number,
    sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  ) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.monoNow = monoNow;
    this.sleep = sleep;
  }

  /** Push back all concurrent & subsequent requests for this venue after a 429 reply. */
  backoff(cooldownMs: number): void {
    if (cooldownMs <= 0) return;
    const until = this.monoNow() + cooldownMs;
    this.cooldownEpoch++;
    if (until > this.cooldownUntil) this.cooldownUntil = until;
    if (until > this.nextSlotAt) this.nextSlotAt = until;
  }

  async acquire(signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      const now = this.monoNow();
      if (now < this.cooldownUntil) {
        await this.sleep(this.cooldownUntil - now, signal);
        if (this.monoNow() <= now) return;
        continue;
      }
      if (this.minIntervalMs <= 0) return;
      if (now >= this.nextSlotAt) {
        this.nextSlotAt = now + this.minIntervalMs;
        return;
      }
      const epochBefore = this.cooldownEpoch;
      const target = this.nextSlotAt;
      this.nextSlotAt = target + this.minIntervalMs;
      await this.sleep(target - now, signal);
      const after = this.monoNow();
      if (after <= now) return;
      if (this.cooldownEpoch === epochBefore && after >= this.cooldownUntil) return;
    }
  }
}

export type ScannerVenueApi = Pick<CatchVenueAdapter, 'venue' | 'allLimitRules' | 'tickers24h' | 'premiumIndex' | 'depth'>;

export interface L205ExclusionResult {
  blockedFor(venue: CatchVenueId, symbol: string): string | null;
  blockedSymbols: string[];
}

export interface ScannerDeps {
  venues: Partial<Record<CatchVenueId, ScannerVenueApi>>;
  fetchImpl?: FetchLike;
  l205Check: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  now?: () => number;
  monoNow?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  depthProbePolicy?: Partial<Record<CatchVenueId, Partial<DepthProbePolicy>>>;
  timeoutMs?: number;
  binanceBaseUrl?: string;
}

interface BinanceContractMeta {
  symbol: string;
  baseAsset: string;
  status: string;
  contractType: string;
  underlyingType: string;
  underlyingSubType: string[];
  quoteAsset: string;
  marginAsset: string;
  tickSize: string;
  qtyStep: string;
  minQty: string;
  maxQty: string;
  maxMarketQty: string;
  minNotional: string;
}

interface BookMetrics {
  mid: string;
  spreadBps: number;
  bidDepth50Usd: number;
  askDepth50Usd: number;
  minDepth50Usd: number;
  slip5kBps: number;
  slip2kBps: number;
  slip500Bps: number;
}

/** Compute 50bps cumulative depth and weighted execution slippage (in bps) from L2 bids/asks. */
export function computeDepthMetrics(bids: readonly [string, string][], asks: readonly [string, string][]): BookMetrics | null {
  if (!bids.length || !asks.length) return null;
  const bestBid = Number(bids[0]![0]);
  const bestAsk = Number(asks[0]![0]);
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0 || bestAsk <= 0 || bestBid > bestAsk) return null;
  const midNum = (bestBid + bestAsk) / 2;
  const mid = midDecimal(bids[0]![0], asks[0]![0]);
  const bidCut = midNum * (1 - 0.005);
  const askCut = midNum * (1 + 0.005);

  let bidDepth50Usd = 0;
  for (const [pStr, qStr] of bids) {
    const p = Number(pStr), q = Number(qStr);
    if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) continue;
    if (p < bidCut) break;
    bidDepth50Usd += p * q;
  }
  let askDepth50Usd = 0;
  for (const [pStr, qStr] of asks) {
    const p = Number(pStr), q = Number(qStr);
    if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) continue;
    if (p > askCut) break;
    askDepth50Usd += p * q;
  }

  const sideSlip = (levels: readonly [string, string][], targetUsd: number, isAsk: boolean): number => {
    let remUsd = targetUsd;
    let totalQty = 0;
    let totalUsd = 0;
    for (const [pStr, qStr] of levels) {
      const p = Number(pStr), q = Number(qStr);
      if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) continue;
      const lvlUsd = p * q;
      const takeUsd = Math.min(remUsd, lvlUsd);
      totalUsd += takeUsd;
      totalQty += takeUsd / p;
      remUsd -= takeUsd;
      if (remUsd <= 1e-6) break;
    }
    if (remUsd > targetUsd * 0.05 || totalQty <= 0) return 999;
    const avg = totalUsd / totalQty;
    return isAsk ? ((avg - midNum) / midNum) * 10_000 : ((midNum - avg) / midNum) * 10_000;
  };

  const slip5kBps = Math.max(sideSlip(bids, 5_000, false), sideSlip(asks, 5_000, true));
  const slip2kBps = Math.max(sideSlip(bids, 2_000, false), sideSlip(asks, 2_000, true));
  const slip500Bps = Math.max(sideSlip(bids, 500, false), sideSlip(asks, 500, true));

  return {
    mid,
    spreadBps: Number((((bestAsk - bestBid) / midNum) * 10_000).toFixed(2)),
    bidDepth50Usd: Math.round(bidDepth50Usd),
    askDepth50Usd: Math.round(askDepth50Usd),
    minDepth50Usd: Math.round(Math.min(bidDepth50Usd, askDepth50Usd)),
    slip5kBps: Number(slip5kBps.toFixed(2)),
    slip2kBps: Number(slip2kBps.toFixed(2)),
    slip500Bps: Number(slip500Bps.toFixed(2)),
  };
}

async function fetchJson(fetchImpl: FetchLike, url: string, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
  const reqSig = anySignal([signal], timeoutMs);
  const resp = await fetchImpl(url, { method: 'GET', signal: reqSig });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} (${url.split('?')[0]})`);
  return resp.json();
}

function parseBinanceCatalog(raw: unknown): Map<string, BinanceContractMeta> {
  const map = new Map<string, BinanceContractMeta>();
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { symbols?: unknown }).symbols)) {
    throw new Error('Binance exchangeInfo 返回格式无效');
  }
  for (const item of (raw as { symbols: unknown[] }).symbols) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.symbol !== 'string' || typeof row.baseAsset !== 'string') continue;
    if (row.quoteAsset !== 'USDT' || row.marginAsset !== 'USDT') continue;
    if (row.status !== 'TRADING') continue;
    if (row.baseAsset !== row.symbol.slice(0, -4)) continue;
    if (row.deliveryDate !== undefined && row.deliveryDate !== 4_133_404_800_000 && row.deliveryDate !== '4133404800000') continue;
    const filters = Array.isArray(row.filters) ? row.filters as Record<string, unknown>[] : [];
    const pf = filters.find(f => f?.filterType === 'PRICE_FILTER');
    const lot = filters.find(f => f?.filterType === 'LOT_SIZE');
    const mlot = filters.find(f => f?.filterType === 'MARKET_LOT_SIZE');
    const mn = filters.find(f => f?.filterType === 'MIN_NOTIONAL');
    if (!pf || !lot || !mlot || !mn) continue;
    try {
      const tickSize = decimal(String(pf.tickSize), 'positive');
      const qtyStep = decimal(String(lot.stepSize), 'positive');
      const mStep = decimal(String(mlot.stepSize), 'positive');
      if (cmp(qtyStep, mStep) !== 0) continue;
      const lotMin = decimal(String(lot.minQty), 'positive');
      const mMin = decimal(String(mlot.minQty), 'positive');
      const minQty = cmp(mMin, lotMin) > 0 ? mMin : lotMin;
      const lotMax = decimal(String(lot.maxQty), 'positive');
      const maxMarketQty = decimal(String(mlot.maxQty), 'positive');
      const maxQty = cmp(lotMax, maxMarketQty) <= 0 ? lotMax : maxMarketQty;
      const minNotional = decimal(String(mn.notional ?? mn.minNotional ?? '0'), 'nonnegative');
      const subTypes = Array.isArray(row.underlyingSubType)
        ? row.underlyingSubType.filter((s): s is string => typeof s === 'string').map(s => s.toLowerCase())
        : [];
      map.set(row.symbol, {
        symbol: row.symbol,
        baseAsset: row.baseAsset,
        status: String(row.status),
        contractType: String(row.contractType ?? ''),
        underlyingType: String(row.underlyingType ?? ''),
        underlyingSubType: subTypes,
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        tickSize,
        qtyStep,
        minQty,
        maxQty,
        maxMarketQty,
        minNotional,
      });
    } catch { /* skip malformed */ }
  }
  return map;
}

async function runPool<T, R>(items: readonly T[], concurrency: number, signal: AbortSignal, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length && !signal.aborted) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()));
  return results;
}

interface PreliminaryCandidate {
  venue: CatchVenueId;
  symbol: string;
  catchRule: VenueContractSummary;
  binMeta: BinanceContractMeta;
  catchVol24hUsd: number;
  binanceVol24hUsd: number;
  catchTrades24h: number | null;
  catchFundingRatePct: number;
  binanceFundingRatePct: number;
  nextFundingTime: number;
  rules: SymbolContractRules;
}

export class UniverseScanner {
  private readonly venues: Partial<Record<CatchVenueId, ScannerVenueApi>>;
  private readonly fetchImpl: FetchLike;
  private readonly l205Check: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly depthPolicies: Record<CatchVenueId, DepthProbePolicy>;
  private readonly depthPacers: Record<CatchVenueId, DepthRequestPacer>;
  private readonly timeoutMs: number;
  private readonly binanceBaseUrl: string;

  constructor(deps: ScannerDeps) {
    this.venues = deps.venues;
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.l205Check = deps.l205Check;
    this.now = deps.now ?? Date.now;
    this.monoNow = deps.monoNow ?? (() => performance.now());
    this.sleep = deps.sleep ?? abortableSleep;
    const resolvePolicy = (venue: CatchVenueId): DepthProbePolicy => {
      const base = VENUE_DEPTH_PROBE_POLICY[venue];
      const override = deps.depthProbePolicy?.[venue];
      return {
        concurrency: Math.max(1, Math.trunc(override?.concurrency ?? base.concurrency)),
        minIntervalMs: Math.max(0, override?.minIntervalMs ?? base.minIntervalMs),
        maxRetries: Math.max(0, Math.trunc(override?.maxRetries ?? base.maxRetries)),
        retryBaseMs: Math.max(0, override?.retryBaseMs ?? base.retryBaseMs),
      };
    };
    this.depthPolicies = {
      gate: resolvePolicy('gate'),
      bitget: resolvePolicy('bitget'),
    };
    this.depthPacers = {
      gate: new DepthRequestPacer(this.depthPolicies.gate.minIntervalMs, this.monoNow, this.sleep),
      bitget: new DepthRequestPacer(this.depthPolicies.bitget.minIntervalMs, this.monoNow, this.sleep),
    };
    this.timeoutMs = deps.timeoutMs ?? 8_000;
    this.binanceBaseUrl = deps.binanceBaseUrl ?? BINANCE_FAPI;
  }

  async scan(config: WickConfig, prevEmaBasis: ReadonlyMap<VenueSymbolKey, number>, signal: AbortSignal): Promise<UniverseSnapshot> {
    const scanStartedAt = this.now();
    const excluded: UniverseExcludedEntry[] = [];
    const allowSet = new Set(config.allowlist);
    const denySet = new Set(config.denylist);
    const enabledVenues = CATCH_VENUES.filter(v => this.venues[v] && config.venues[v].enabled);
    if (enabledVenues.length === 0) {
      return { scannedAt: scanStartedAt, active: [], excluded: [], l205BlockedSymbols: [], error: null };
    }

    const [binInfoRaw, binTickersRaw, binPremiumRaw, l205] = await Promise.all([
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/exchangeInfo`, this.timeoutMs, signal),
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/ticker/24hr`, this.timeoutMs, signal),
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/premiumIndex`, this.timeoutMs, signal),
      this.l205Check(signal),
    ]);

    const binCatalog = parseBinanceCatalog(binInfoRaw);
    const binTickerMap = new Map<string, { lastPrice: string; quoteVolume: number }>();
    if (Array.isArray(binTickersRaw)) {
      for (const row of binTickersRaw) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        if (typeof r.symbol !== 'string' || typeof r.lastPrice !== 'string') continue;
        const vol = Number(r.quoteVolume ?? 0);
        if (Number.isFinite(vol)) binTickerMap.set(r.symbol, { lastPrice: r.lastPrice, quoteVolume: vol });
      }
    }
    const binPremMap = new Map<string, { markPrice: string; fundingRatePct: number; nextFundingTime: number }>();
    if (Array.isArray(binPremiumRaw)) {
      for (const row of binPremiumRaw) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        if (typeof r.symbol !== 'string') continue;
        const rate = Number(r.lastFundingRate ?? 0) * 100;
        const nextFundingTime = Number(r.nextFundingTime ?? 0);
        binPremMap.set(r.symbol, {
          markPrice: typeof r.markPrice === 'string' ? r.markPrice : '0',
          fundingRatePct: Number.isFinite(rate) ? rate : 0,
          nextFundingTime: Number.isFinite(nextFundingTime) ? nextFundingTime : 0,
        });
      }
    }

    const binDepthCache = new Map<string, Promise<BookMetrics | null>>();
    const fetchBinDepth = (symbol: string): Promise<BookMetrics | null> => {
      let cached = binDepthCache.get(symbol);
      if (!cached) {
        cached = fetchJson(
          this.fetchImpl,
          `${this.binanceBaseUrl}/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=50`,
          this.timeoutMs,
          signal,
        ).then(raw => {
          const row = raw as { bids?: [string, string][]; asks?: [string, string][] };
          return computeDepthMetrics(Array.isArray(row.bids) ? row.bids : [], Array.isArray(row.asks) ? row.asks : []);
        });
        binDepthCache.set(symbol, cached);
      }
      return cached;
    };

    const venueErrors: Partial<Record<CatchVenueId, string>> = {};
    const perVenueResults = await Promise.all(enabledVenues.map(async venue => {
      const api = this.venues[venue]!;
      const venueCfg = config.venues[venue];
      try {
        return await this.scanVenue({
          venue,
          api,
          venueCfg,
          config,
          scanStartedAt,
          allowSet,
          denySet,
          binCatalog,
          binTickerMap,
          binPremMap,
          l205,
          fetchBinDepth,
          prevEmaBasis,
          excluded,
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        venueErrors[venue] = sanitizeErrorText(error);
        return [] as UniverseSymbolEntry[];
      }
    }));
    signal.throwIfAborted();

    const failedCount = Object.keys(venueErrors).length;
    if (failedCount === enabledVenues.length) {
      const msg = enabledVenues.map(v => `${v.toUpperCase()}: ${venueErrors[v]}`).join('；');
      throw new Error(`全接针场馆扫描失败：${msg}`);
    }

    const active = perVenueResults.flat().sort((a, b) => {
      const aAllow = allowSet.has(a.symbol) ? 1 : 0;
      const bAllow = allowSet.has(b.symbol) ? 1 : 0;
      if (aAllow !== bAllow) return bAllow - aAllow;
      return b.score - a.score;
    });

    const prioritizedExcluded = [
      ...excluded.filter(e => e.category === 'l205'),
      ...excluded.filter(e => e.category !== 'l205' && e.category !== 'volume'),
      ...excluded.filter(e => e.category === 'volume'),
    ];

    return {
      scannedAt: this.now(),
      active,
      excluded: prioritizedExcluded.slice(0, 160),
      l205BlockedSymbols: [...l205.blockedSymbols].sort(),
      error: null,
      ...(failedCount > 0 ? { venueErrors } : {}),
    };
  }

  private async scanVenue(params: {
    venue: CatchVenueId;
    api: ScannerVenueApi;
    venueCfg: VenueWickConfig;
    config: WickConfig;
    scanStartedAt: number;
    allowSet: ReadonlySet<string>;
    denySet: ReadonlySet<string>;
    binCatalog: ReadonlyMap<string, BinanceContractMeta>;
    binTickerMap: ReadonlyMap<string, { lastPrice: string; quoteVolume: number }>;
    binPremMap: ReadonlyMap<string, { markPrice: string; fundingRatePct: number; nextFundingTime: number }>;
    l205: L205ExclusionResult;
    fetchBinDepth: (symbol: string) => Promise<BookMetrics | null>;
    prevEmaBasis: ReadonlyMap<VenueSymbolKey, number>;
    excluded: UniverseExcludedEntry[];
    signal: AbortSignal;
  }): Promise<UniverseSymbolEntry[]> {
    const {
      venue, api, venueCfg, config, scanStartedAt, allowSet, denySet, binCatalog, binTickerMap, binPremMap,
      l205, fetchBinDepth, prevEmaBasis, excluded, signal,
    } = params;
    const venueLabel = venue === 'gate' ? 'Gate' : 'Bitget';

    const [catchRules, catchTickers, catchPremium] = await Promise.all([
      api.allLimitRules({ signal }),
      api.tickers24h({ signal }),
      api.premiumIndex({ signal }),
    ]);

    const tickerMap = new Map<string, VenueTicker24h>(catchTickers.map(t => [t.symbol, t]));
    const premMap = new Map<string, VenuePremiumIndex>(catchPremium.map(p => [p.symbol, p]));
    const candidates: PreliminaryCandidate[] = [];

    for (const cr of catchRules) {
      const symbol = cr.symbol;
      const bin = binCatalog.get(symbol);
      if (!bin) continue;

      const l205Reason = l205.blockedFor(venue, symbol);
      if (l205Reason) {
        excluded.push({ venue, symbol, reason: l205Reason, category: 'l205' });
        continue;
      }
      if (denySet.has(symbol)) {
        excluded.push({ venue, symbol, reason: '在手工黑名单中', category: 'manual' });
        continue;
      }

      const base = symbol.slice(0, -4);
      if (EXCLUDED_NATIVE_BASES.has(base) || isKnownEquityTicker(base)) {
        excluded.push({ venue, symbol, reason: '专用商品或美股永续合约（硬排除）', category: 'identity' });
        continue;
      }
      if (
        bin.contractType !== 'PERPETUAL'
        || bin.underlyingType !== 'COIN'
        || bin.underlyingSubType.some(s => ['stock', 'etf', 'commodities', 'commodity', 'forex', 'index', 'indices', 'tradfi'].includes(s))
        || bin.underlyingSubType.some(s => /pre.?launch|pre.?market|pre.?ipo/i.test(s))
      ) {
        excluded.push({ venue, symbol, reason: '非标准加密永续或盘前合约', category: 'identity' });
        continue;
      }
      if (!cr.supportsGtx || !cr.tradable || cr.status !== 'TRADING') {
        excluded.push({ venue, symbol, reason: `${venueLabel} 不可交易或不支持 Post-Only 挂单`, category: 'filter' });
        continue;
      }
      if (MULTIPLIER_RE.test(symbol) && !config.allowMultiplier) {
        excluded.push({ venue, symbol, reason: '倍数合约未启用（allowMultiplier=false）', category: 'identity' });
        continue;
      }
      if (config.excludeTopCaps && TOP_CAP_SET.has(base) && !allowSet.has(symbol)) {
        excluded.push({ venue, symbol, reason: '主流大币默认不参与接针（防逆向做市竞争）', category: 'manual' });
        continue;
      }

      const catchTk = tickerMap.get(symbol);
      const binTk = binTickerMap.get(symbol);
      if (!catchTk || !binTk) {
        excluded.push({ venue, symbol, reason: '缺少 24h 行情数据', category: 'volume' });
        continue;
      }
      const catchVol = Number(catchTk.quoteVolume);
      const binVol = binTk.quoteVolume;
      if (!Number.isFinite(catchVol) || catchVol < 0 || !Number.isFinite(binVol) || binVol < 0) {
        excluded.push({ venue, symbol, reason: '24h 成交额数据无效', category: 'volume' });
        continue;
      }
      const catchTrades24h = catchTk.count !== null && Number.isFinite(catchTk.count) && catchTk.count >= 0
        ? Math.trunc(catchTk.count)
        : null;
      if (!allowSet.has(symbol)) {
        if (catchVol < venueCfg.minVol24hUsd) {
          excluded.push({ venue, symbol, reason: `${venueLabel} 24h 成交额不足（$${Math.round(catchVol).toLocaleString()}）`, category: 'volume' });
          continue;
        }
        if (binVol < config.minBinanceVol24hUsd) {
          excluded.push({ venue, symbol, reason: `Binance 24h 成交额不足（${Math.round(binVol / 1e4)} 万美元）`, category: 'volume' });
          continue;
        }
        if (catchTrades24h !== null && venueCfg.minTrades24h > 0 && catchTrades24h < venueCfg.minTrades24h) {
          excluded.push({ venue, symbol, reason: `${venueLabel} 24h 成交笔数不足（${catchTrades24h} < ${venueCfg.minTrades24h}）`, category: 'volume' });
          continue;
        }
      }

      const catchP = Number(catchTk.lastPrice);
      const binP = Number(binTk.lastPrice);
      if (!Number.isFinite(catchP) || !Number.isFinite(binP) || catchP <= 0 || binP <= 0) {
        excluded.push({ venue, symbol, reason: '最新成交价无效', category: 'identity' });
        continue;
      }
      const divPct = (Math.abs(catchP - binP) / binP) * 100;
      if (divPct > config.maxPriceDivergencePct) {
        excluded.push({ venue, symbol, reason: `两所价差过大（${divPct.toFixed(2)}% > ${config.maxPriceDivergencePct}%），疑似同名异币或 1000 倍脱钩`, category: 'identity' });
        continue;
      }

      let commonQtyStep: string;
      try {
        commonQtyStep = commonDecimalStep(cr.quantityStep, bin.qtyStep);
        if (isZero(commonQtyStep)) continue;
      } catch {
        excluded.push({ venue, symbol, reason: '两所数量步长不兼容', category: 'filter' });
        continue;
      }

      const catchPrem = premMap.get(symbol);
      const binPrem = binPremMap.get(symbol);
      const catchFundingRatePct = catchPrem ? Number(catchPrem.lastFundingRate) * 100 : 0;
      const binanceFundingRatePct = binPrem ? binPrem.fundingRatePct : 0;
      const nextFundingTime = Math.min(
        catchPrem?.nextFundingTime && catchPrem.nextFundingTime > scanStartedAt ? catchPrem.nextFundingTime : Number.MAX_SAFE_INTEGER,
        binPrem?.nextFundingTime && binPrem.nextFundingTime > scanStartedAt ? binPrem.nextFundingTime : Number.MAX_SAFE_INTEGER,
      );

      candidates.push({
        venue,
        symbol,
        catchRule: cr,
        binMeta: bin,
        catchVol24hUsd: catchVol,
        binanceVol24hUsd: binVol,
        catchTrades24h,
        catchFundingRatePct: Number.isFinite(catchFundingRatePct) ? catchFundingRatePct : 0,
        binanceFundingRatePct: Number.isFinite(binanceFundingRatePct) ? binanceFundingRatePct : 0,
        nextFundingTime: nextFundingTime === Number.MAX_SAFE_INTEGER ? 0 : nextFundingTime,
        rules: {
          venue,
          symbol,
          baseAsset: base,
          catchTickSize: cr.tickSize,
          catchQtyStep: cr.quantityStep,
          catchMinQty: cr.minQuantity,
          catchMaxQty: cr.maxQuantity,
          catchMinNotional: cr.minNotional,
          catchPercentUp: cr.percentPriceUp,
          catchPercentDown: cr.percentPriceDown,
          quantoMultiplier: cr.quantoMultiplier ?? null,
          binanceTickSize: bin.tickSize,
          binanceQtyStep: bin.qtyStep,
          binanceMinQty: bin.minQty,
          binanceMaxQty: bin.maxQty,
          binanceMaxMarketQty: bin.maxMarketQty,
          binanceMinNotional: bin.minNotional,
          commonQtyStep,
        },
      });
    }

    candidates.sort((a, b) => {
      const aAllow = allowSet.has(a.symbol) ? 1 : 0;
      const bAllow = allowSet.has(b.symbol) ? 1 : 0;
      if (aAllow !== bAllow) return bAllow - aAllow;
      return (Math.log10(Math.max(b.binanceVol24hUsd, 100_000)) * Math.log10(Math.max(b.catchVol24hUsd, 10_000)))
        - (Math.log10(Math.max(a.binanceVol24hUsd, 100_000)) * Math.log10(Math.max(a.catchVol24hUsd, 10_000)));
    });
    const probeLimit = Math.min(candidates.length, Math.max(venueCfg.maxSymbols * 2, 140));
    const toProbe = candidates.slice(0, probeLimit);
    const policy = this.depthPolicies[venue];
    const pacer = this.depthPacers[venue];
    const probeCatchDepth = async (symbol: string, probeSignal: AbortSignal): Promise<VenueDepth> => {
      const maxAttempts = policy.maxRetries + 1;
      let lastError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await pacer.acquire(probeSignal);
        try {
          return await api.depth(symbol, 50, { signal: probeSignal });
        } catch (error) {
          lastError = error;
          if (probeSignal.aborted || attempt >= policy.maxRetries || !isRateLimitError(error)) {
            throw error;
          }
          const cooldownMs = Math.min(MAX_RATE_LIMIT_BACKOFF_MS, policy.retryBaseMs * (2 ** attempt));
          pacer.backoff(cooldownMs);
        }
      }
      throw lastError;
    };

    const probed = await runPool(toProbe, policy.concurrency, signal, async cand => {
      const candCtrl = new AbortController();
      const candSignal = anySignal([signal, candCtrl.signal]);
      try {
        const [catchDepth, binMetrics] = await Promise.all([
          probeCatchDepth(cand.symbol, candSignal),
          fetchBinDepth(cand.symbol),
        ]);
        const catchMetrics = computeDepthMetrics(catchDepth.bids, catchDepth.asks);
        return { cand, catchMetrics, binMetrics, error: null as string | null };
      } catch (error) {
        if (signal.aborted) throw error;
        return { cand, catchMetrics: null, binMetrics: null, error: error instanceof Error ? error.message : '深度拉取失败' };
      } finally {
        candCtrl.abort();
      }
    });
    signal.throwIfAborted();

    const scannedAt = this.now();
    const tierCEnabled = venueCfg.tierC.notionalUsd > 0;
    const scored: UniverseSymbolEntry[] = [];
    for (const item of probed) {
      if (!item) continue;
      const { cand, catchMetrics, binMetrics, error } = item;
      if (error || !catchMetrics || !binMetrics) {
        excluded.push({ venue, symbol: cand.symbol, reason: error ?? '盘口深度缺失', category: 'depth' });
        continue;
      }

      const midDivPct = Math.abs(diffBps(catchMetrics.mid, binMetrics.mid)) / 100;
      if (midDivPct > config.maxPriceDivergencePct) {
        excluded.push({ venue, symbol: cand.symbol, reason: `盘口中间价偏差 ${midDivPct.toFixed(2)}% 超限`, category: 'identity' });
        continue;
      }
      if (catchMetrics.minDepth50Usd < venueCfg.minDepth50BpsUsd) {
        excluded.push({
          venue,
          symbol: cand.symbol,
          reason: `${venueLabel} 50bps 深度不足（$${catchMetrics.minDepth50Usd.toLocaleString()} < $${venueCfg.minDepth50BpsUsd.toLocaleString()}）`,
          category: 'depth',
        });
        continue;
      }
      if (catchMetrics.spreadBps > venueCfg.maxSpreadBps) {
        excluded.push({
          venue,
          symbol: cand.symbol,
          reason: `${venueLabel} 盘口点差过宽（${catchMetrics.spreadBps} bps > ${venueCfg.maxSpreadBps} bps）`,
          category: 'depth',
        });
        continue;
      }

      let tier: WickTier | null = null;
      let slipBps = binMetrics.slip5kBps;
      if (binMetrics.minDepth50Usd >= venueCfg.tierAMinDepth50BpsUsd && binMetrics.slip5kBps <= venueCfg.tierAMaxSlip5kBps) {
        tier = 'A';
        slipBps = binMetrics.slip5kBps;
      } else if (binMetrics.minDepth50Usd >= venueCfg.tierBMinDepth50BpsUsd && binMetrics.slip2kBps <= venueCfg.tierBMaxSlip2kBps) {
        tier = 'B';
        slipBps = binMetrics.slip2kBps;
      } else if (tierCEnabled && binMetrics.minDepth50Usd >= venueCfg.tierCMinDepth50BpsUsd && binMetrics.slip500Bps <= venueCfg.tierCMaxSlip500Bps) {
        tier = 'C';
        slipBps = binMetrics.slip500Bps;
      }
      if (!tier) {
        excluded.push({
          venue,
          symbol: cand.symbol,
          reason: tierCEnabled
            ? `Binance 50bps 深度不足或滑点过大（深度 $${binMetrics.minDepth50Usd.toLocaleString()}，2k滑点 ${binMetrics.slip2kBps} bps，500滑点 ${binMetrics.slip500Bps} bps）`
            : `Binance 50bps 深度不足或滑点过大（深度 $${binMetrics.minDepth50Usd.toLocaleString()}，2k滑点 ${binMetrics.slip2kBps} bps，C 档已禁用）`,
          category: 'depth',
        });
        continue;
      }

      if (tier === 'A') {
        const minCatchAUsd = Math.max(venueCfg.minDepth50BpsUsd, venueCfg.tierA.notionalUsd * 3);
        const minCatchAVol = Math.max(venueCfg.minVol24hUsd, 500_000);
        const maxCatchASpread = Math.min(venueCfg.maxSpreadBps, 20);
        if (cand.catchVol24hUsd < minCatchAVol || catchMetrics.minDepth50Usd < minCatchAUsd || catchMetrics.spreadBps > maxCatchASpread) {
          tier = 'B';
          slipBps = binMetrics.slip2kBps;
        }
      }
      if (tier === 'B') {
        const minCatchBUsd = Math.max(venueCfg.minDepth50BpsUsd, venueCfg.tierB.notionalUsd * 3);
        const minCatchBVol = Math.max(venueCfg.minVol24hUsd, 100_000);
        const maxCatchBSpread = Math.min(venueCfg.maxSpreadBps, 30);
        if (cand.catchVol24hUsd < minCatchBVol || catchMetrics.minDepth50Usd < minCatchBUsd || catchMetrics.spreadBps > maxCatchBSpread) {
          if (tierCEnabled) {
            tier = 'C';
            slipBps = binMetrics.slip500Bps;
          } else {
            excluded.push({
              venue,
              symbol: cand.symbol,
              reason: `${venueLabel} 流动性未达 B 档要求且 C 档已禁用（24h $${Math.round(cand.catchVol24hUsd).toLocaleString()}，深度 $${catchMetrics.minDepth50Usd.toLocaleString()}，点差 ${catchMetrics.spreadBps} bps）`,
              category: 'depth',
            });
            continue;
          }
        }
      }

      const liveBasisBps = Number(diffBps(catchMetrics.mid, binMetrics.mid).toFixed(2));
      const basisPaused = Math.abs(liveBasisBps) > config.maxLiveBasisBps;
      const maxAbsFunding = Math.max(Math.abs(cand.catchFundingRatePct), Math.abs(cand.binanceFundingRatePct));
      const msToFunding = cand.nextFundingTime > scannedAt ? cand.nextFundingTime - scannedAt : Number.MAX_SAFE_INTEGER;
      const fundingPaused = (maxAbsFunding > config.maxAbsFundingRatePct && msToFunding <= config.fundingFreezeMin * 60_000)
        || maxAbsFunding > config.maxAbsFundingRatePct * 1.5;

      const depthRatio = binMetrics.minDepth50Usd / Math.max(catchMetrics.minDepth50Usd, 2_000);
      const catchHealth = Math.min(1, catchMetrics.minDepth50Usd / 5_000) / (1 + catchMetrics.spreadBps / 25);
      const tierBonus = tier === 'A' ? 1.5 : tier === 'B' ? 1.0 : 0.7;
      const score = Number((tierBonus * Math.min(depthRatio, 15) * catchHealth * Math.log10(Math.max(cand.catchVol24hUsd, 10_000))).toFixed(2));
      const vKey = venueSymbolKey(venue, cand.symbol);
      const prevEma = prevEmaBasis.get(vKey);
      const clampedEma = prevEma !== undefined ? prevEma : Math.max(-25, Math.min(25, liveBasisBps));

      scored.push({
        venue,
        venueKey: vKey,
        symbol: cand.symbol,
        baseAsset: cand.rules.baseAsset,
        tier,
        score,
        catchVol24hUsd: Math.round(cand.catchVol24hUsd),
        binanceVol24hUsd: Math.round(cand.binanceVol24hUsd),
        catchDepth50BpsUsd: catchMetrics.minDepth50Usd,
        binanceDepth50BpsUsd: binMetrics.minDepth50Usd,
        catchSpreadBps: catchMetrics.spreadBps,
        catchTrades24h: cand.catchTrades24h,
        binanceSlipBps: slipBps,
        catchMid: catchMetrics.mid,
        binanceMid: binMetrics.mid,
        liveBasisBps,
        emaBasisBps: Number(clampedEma.toFixed(2)),
        catchFundingRatePct: Number(cand.catchFundingRatePct.toFixed(4)),
        binanceFundingRatePct: Number(cand.binanceFundingRatePct.toFixed(4)),
        nextFundingTime: cand.nextFundingTime,
        basisPaused,
        fundingPaused,
        momentumCoolingUntil: null,
        rules: cand.rules,
      });
    }

    scored.sort((a, b) => {
      const aAllow = allowSet.has(a.symbol) ? 1 : 0;
      const bAllow = allowSet.has(b.symbol) ? 1 : 0;
      if (aAllow !== bAllow) return bAllow - aAllow;
      return b.score - a.score;
    });

    const active = scored.slice(0, venueCfg.maxSymbols);
    for (const overflow of scored.slice(venueCfg.maxSymbols)) {
      excluded.push({ venue, symbol: overflow.symbol, reason: `超出 ${venueLabel} 最大池容量（${venueCfg.maxSymbols} 个）`, category: 'filter' });
    }
    return active;
  }
}

export interface LocalL205Db {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
}

interface CachedL205Stmts {
  locks: ReturnType<LocalL205Db['prepare']>;
  hasNative: ReturnType<LocalL205Db['prepare']>;
  nativeTableKnownTrue?: boolean;
  rules?: ReturnType<LocalL205Db['prepare']>;
}

interface ParsedRuleMeta {
  symbol: string | null;
  venues: Set<string> | 'all';
}

const l205StmtCache = new WeakMap<LocalL205Db, CachedL205Stmts>();
const L205_RULE_CACHE_MAX = 512;
const l205RuleCache = new Map<string, ParsedRuleMeta>();

function getL205Stmts(db: LocalL205Db): CachedL205Stmts {
  let stmts = l205StmtCache.get(db);
  if (!stmts) {
    stmts = {
      locks: db.prepare('SELECT resource FROM locks'),
      hasNative: db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'"),
    };
    l205StmtCache.set(db, stmts);
  }
  return stmts;
}

function parseRuleMeta(json: string): ParsedRuleMeta {
  const cached = l205RuleCache.get(json);
  if (cached) return cached;
  const parsed = JSON.parse(json) as {
    ticket?: { symbol?: string; longVenue?: string; shortVenue?: string };
    pair?: { symbol?: string; longVenue?: string; shortVenue?: string };
    symbol?: string;
  };
  const source = parsed.ticket ?? parsed.pair;
  const venues: Set<string> | 'all' = source
    ? new Set([source.longVenue, source.shortVenue].filter((v): v is string => typeof v === 'string'))
    : 'all';
  const rawSym = (source?.symbol ?? parsed.symbol ?? '').trim().toUpperCase();
  if (!rawSym && (venues === 'all' || venues.has('binance') || venues.has('bitget') || venues.has('gate'))) {
    throw new Error('native_spread_rules 存在缺少 symbol 的活动规则，按 L205 fail-closed 拒绝放行');
  }
  const normalized = rawSym ? (rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`) : null;
  const entry: ParsedRuleMeta = { symbol: normalized, venues };
  if (l205RuleCache.size >= L205_RULE_CACHE_MAX) {
    const oldest = l205RuleCache.keys().next().value;
    if (oldest !== undefined) l205RuleCache.delete(oldest);
  }
  l205RuleCache.set(json, entry);
  return entry;
}

/**
 * Synchronously read local executor SQLite L205 exclusions (contract `locks` + active `native_spread_rules`)
 * for a given venue (`binance`, `bitget`, or `gate`). Fail-closed on corrupt/malformed DB rows.
 */
export function readLocalVenueL205(
  db: LocalL205Db,
  accountKey: string,
  venue: 'binance' | CatchVenueId,
): Map<string, string> {
  const blocked = new Map<string, string>();
  const prefix = `${accountKey}:`;
  const stmts = getL205Stmts(db);
  const lockRows = stmts.locks.all() as { resource: string }[];
  for (const row of lockRows) {
    if (typeof row.resource !== 'string') continue;
    if (row.resource.startsWith(prefix) || row.resource.startsWith(`${venue}:`)) {
      const idx = row.resource.lastIndexOf(':');
      const raw = (idx >= 0 ? row.resource.slice(idx + 1) : '').trim().toUpperCase();
      if (raw) {
        blocked.set(raw.endsWith('USDT') ? raw : `${raw}USDT`, '执行器合约锁占用（含在途或待人工处理任务）');
      }
    }
  }
  const hasNativeTable = stmts.nativeTableKnownTrue || Boolean(stmts.hasNative.get());
  if (hasNativeTable) {
    stmts.nativeTableKnownTrue = true;
    stmts.rules ??= db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0');
    const ruleRows = stmts.rules.all() as { json: string }[];
    const label = venue === 'binance' ? 'Binance' : venue === 'bitget' ? 'Bitget' : 'Gate';
    for (const row of ruleRows) {
      const meta = parseRuleMeta(row.json);
      if (meta.venues !== 'all' && !meta.venues.has(venue)) continue;
      if (!meta.symbol) {
        throw new Error(`native_spread_rules 存在缺少 symbol 的 ${label} 活动规则，按 L205 fail-closed 拒绝放行`);
      }
      blocked.set(meta.symbol, `原生跨所套利规则占用（同 ${label} 账户 L205 隔离）`);
    }
  }
  return blocked;
}

export function readLocalBinanceL205(db: LocalL205Db, binanceAccountKey: string): Map<string, string> {
  return readLocalVenueL205(db, binanceAccountKey, 'binance');
}

/** Remote Binance L205 exclusion reader comparing external positions/orders against active ledger symbols. */
export async function readVenueBinanceL205(
  binance: Pick<VenueConnector, 'nativePositions' | 'allOpenOrderSymbols'>,
  binding: AccountBinding,
  ownLiveSymbols: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const blocked = new Map<string, string>();
  if (binance.nativePositions) {
    const snap = await binance.nativePositions(binding, { signal });
    for (const pos of snap.positions) {
      const sym = pos.symbol.toUpperCase();
      if (!ownLiveSymbols.has(sym)) {
        blocked.set(sym, `Binance 账户已有外部持仓（${pos.side === 'long' ? '多' : '空'} ${pos.quantity}），按 L205 隔离跳过`);
      }
    }
  }
  if (binance.allOpenOrderSymbols) {
    const openSyms = await binance.allOpenOrderSymbols(binding, { signal });
    for (const symRaw of openSyms) {
      const sym = symRaw.toUpperCase();
      if (!ownLiveSymbols.has(sym) && !blocked.has(sym)) {
        blocked.set(sym, 'Binance 账户已有外部未成交委托（含普通挂单或条件单），按 L205 隔离跳过');
      }
    }
  }
  return blocked;
}

/**
 * Remote L205 scan on a catch venue (Gate or Bitget): excludes symbols with external positions
 * or non-prefixed open orders (e.g. `pa1*` on Bitget or manual web orders).
 */
export async function readCatchVenueRemoteL205(
  venue: CatchVenueId,
  adapter: Pick<CatchVenueAdapter, 'orderPrefix' | 'positions' | 'allOpenOrdersDetailed'>,
  ownLiveSymbols: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const blocked = new Map<string, string>();
  const label = venue === 'gate' ? 'Gate' : 'Bitget';
  const [posRows, openOrders] = await Promise.all([
    adapter.positions({ signal }),
    adapter.allOpenOrdersDetailed({ signal }),
  ]);
  for (const pos of posRows as VenuePositionRow[]) {
    if (isZero(pos.amount)) continue;
    const sym = pos.symbol.toUpperCase();
    if (!ownLiveSymbols.has(sym)) {
      blocked.set(sym, `${label} 账户已有外部持仓（数量 ${pos.amount}），按 L205 隔离跳过`);
    }
  }
  for (const ord of openOrders as VenueOpenOrderSummary[]) {
    if (ord.clientOrderId.startsWith(adapter.orderPrefix)) continue;
    const sym = ord.symbol.toUpperCase();
    if (!blocked.has(sym)) {
      blocked.set(sym, `${label} 账户已有非本模块委托（${ord.clientOrderId || ord.orderId}），按 L205 隔离跳过`);
    }
  }
  return blocked;
}
