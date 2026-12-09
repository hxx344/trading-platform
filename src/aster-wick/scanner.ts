// Automatic universe scanner for aster-wick: filters Aster ∩ Binance USDT perpetuals
// by identity, price parity, volume, 50bps depth & slippage, basis, funding, and L205 isolation.
import { anySignal } from '../any-signal.mjs';
import type { AsterContractSummary, AsterDepth, AsterPremiumIndex, AsterTicker24h } from '../aster/trading.ts';
import type { VenueConnector } from '../connector.ts';
import type { AccountBinding } from '../contracts.ts';
import { cmp, decimal, isZero } from '../decimal.ts';
import type { FetchLike } from '../live/http.ts';
import { EXCLUDED_NATIVE_BASES, isKnownEquityTicker } from '../live/native-symbols.ts';
import {
  commonDecimalStep,
  diffBps,
  midDecimal,
  TOP_CAP_DEFAULT_EXCLUDE,
  type SymbolContractRules,
  type UniverseExcludedEntry,
  type UniverseSnapshot,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickTier,
} from './types.ts';

const BINANCE_FAPI = 'https://fapi.binance.com';
const MULTIPLIER_RE = /^(?:10{3,7}|1M)[A-Z0-9]+USDT$/;
const TOP_CAP_SET = new Set<string>(TOP_CAP_DEFAULT_EXCLUDE);
const DEPTH_CONCURRENCY = 4;

export interface ScannerAsterApi {
  allLimitRules(options: { signal: AbortSignal }): Promise<AsterContractSummary[]>;
  tickers24h(options: { signal: AbortSignal }): Promise<AsterTicker24h[]>;
  premiumIndex(options: { signal: AbortSignal }): Promise<AsterPremiumIndex[]>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
}

export interface L205ExclusionResult {
  /** symbol -> human-readable reason why it cannot be quoted */
  blocked: Map<string, string>;
}

export interface ScannerDeps {
  aster: ScannerAsterApi;
  fetchImpl?: FetchLike;
  l205Check: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  now?: () => number;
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
    // Align strictly with src/live/binance.ts parseInstrument (P2-5)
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
      if (cmp(qtyStep, mStep) !== 0) continue; // enforce equal limit & market step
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

export class UniverseScanner {
  private readonly aster: ScannerAsterApi;
  private readonly fetchImpl: FetchLike;
  private readonly l205Check: (signal: AbortSignal) => Promise<L205ExclusionResult>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly binanceBaseUrl: string;

  constructor(deps: ScannerDeps) {
    this.aster = deps.aster;
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.l205Check = deps.l205Check;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? 8_000;
    this.binanceBaseUrl = deps.binanceBaseUrl ?? BINANCE_FAPI;
  }

  async scan(config: WickConfig, prevEmaBasis: ReadonlyMap<string, number>, signal: AbortSignal): Promise<UniverseSnapshot> {
    const scanStartedAt = this.now();
    const excluded: UniverseExcludedEntry[] = [];
    const allowSet = new Set(config.allowlist);
    const denySet = new Set(config.denylist);

    const [asterRules, asterTickers, asterPremium, binInfoRaw, binTickersRaw, binPremiumRaw, l205] = await Promise.all([
      this.aster.allLimitRules({ signal }),
      this.aster.tickers24h({ signal }),
      this.aster.premiumIndex({ signal }),
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/exchangeInfo`, this.timeoutMs, signal),
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/ticker/24hr`, this.timeoutMs, signal),
      fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/premiumIndex`, this.timeoutMs, signal),
      this.l205Check(signal),
    ]);

    const binCatalog = parseBinanceCatalog(binInfoRaw);
    const asterTickerMap = new Map(asterTickers.map(t => [t.symbol, t]));
    const asterPremMap = new Map(asterPremium.map(p => [p.symbol, p]));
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

    interface PreliminaryCandidate {
      symbol: string;
      asterRule: AsterContractSummary;
      binMeta: BinanceContractMeta;
      asterVol24hUsd: number;
      binanceVol24hUsd: number;
      asterTrades24h: number;
      asterFundingRatePct: number;
      binanceFundingRatePct: number;
      nextFundingTime: number;
      rules: SymbolContractRules;
    }

    const candidates: PreliminaryCandidate[] = [];

    for (const ast of asterRules) {
      const symbol = ast.symbol;
      const bin = binCatalog.get(symbol);
      if (!bin) continue; // Only consider Aster ∩ Binance overlap

      // 1. Hard L205 exclusion (external position / open order / lock / native rule)
      const l205Reason = l205.blocked.get(symbol);
      if (l205Reason) {
        excluded.push({ symbol, reason: l205Reason, category: 'l205' });
        continue;
      }

      // 2. Manual denylist
      if (denySet.has(symbol)) {
        excluded.push({ symbol, reason: '在手工黑名单中', category: 'manual' });
        continue;
      }

      // 3. Dedicated commodities, equities, non-coin perpetuals
      const base = symbol.slice(0, -4);
      if (EXCLUDED_NATIVE_BASES.has(base) || isKnownEquityTicker(base)) {
        excluded.push({ symbol, reason: '专用商品或美股永续合约（硬排除）', category: 'identity' });
        continue;
      }
      if (
        bin.contractType !== 'PERPETUAL'
        || bin.underlyingType !== 'COIN'
        || bin.underlyingSubType.some(s => ['stock', 'etf', 'commodities', 'commodity', 'forex', 'index', 'indices', 'tradfi'].includes(s))
        || bin.underlyingSubType.some(s => /pre.?launch|pre.?market|pre.?ipo/i.test(s))
      ) {
        excluded.push({ symbol, reason: '非标准加密永续或盘前合约', category: 'identity' });
        continue;
      }
      if (!ast.supportsGtx || ast.status !== 'TRADING') {
        excluded.push({ symbol, reason: 'Aster 不可交易或不支持 GTX Post-Only', category: 'filter' });
        continue;
      }

      // 4. Multiplier check (1000* / 1M*)
      if (MULTIPLIER_RE.test(symbol) && !config.allowMultiplier) {
        excluded.push({ symbol, reason: '倍数合约未启用（allowMultiplier=false）', category: 'identity' });
        continue;
      }

      // 5. Top-cap filter (unless explicitly in allowlist)
      if (config.excludeTopCaps && TOP_CAP_SET.has(base) && !allowSet.has(symbol)) {
        excluded.push({ symbol, reason: '主流大币默认不参与接针（防逆向做市竞争）', category: 'manual' });
        continue;
      }

      // 6. 24h volume & price parity
      const astTk = asterTickerMap.get(symbol);
      const binTk = binTickerMap.get(symbol);
      if (!astTk || !binTk) {
        excluded.push({ symbol, reason: '缺少 24h 行情数据', category: 'volume' });
        continue;
      }
      const asterVol = Number(astTk.quoteVolume);
      const binVol = binTk.quoteVolume;
      if (!Number.isFinite(asterVol) || asterVol < 0 || !Number.isFinite(binVol) || binVol < 0) {
        excluded.push({ symbol, reason: '24h 成交额数据无效', category: 'volume' });
        continue;
      }
      const asterTrades24h = Number.isFinite(astTk.count) && astTk.count >= 0 ? Math.trunc(astTk.count) : 0;
      if (!allowSet.has(symbol)) {
        if (asterVol < config.minAsterVol24hUsd) {
          excluded.push({ symbol, reason: `Aster 24h 成交额不足（${Math.round(asterVol / 1e4)} 万美元）`, category: 'volume' });
          continue;
        }
        if (binVol < config.minBinanceVol24hUsd) {
          excluded.push({ symbol, reason: `Binance 24h 成交额不足（${Math.round(binVol / 1e4)} 万美元）`, category: 'volume' });
          continue;
        }
        if (config.minAsterTrades24h > 0 && asterTrades24h < config.minAsterTrades24h) {
          excluded.push({ symbol, reason: `Aster 24h 成交笔数不足（${asterTrades24h} < ${config.minAsterTrades24h}）`, category: 'volume' });
          continue;
        }
      }

      // Price parity check (blocks same-name different-coin tokens)
      const astP = Number(astTk.lastPrice);
      const binP = Number(binTk.lastPrice);
      if (!Number.isFinite(astP) || !Number.isFinite(binP) || astP <= 0 || binP <= 0) {
        excluded.push({ symbol, reason: '最新成交价无效', category: 'identity' });
        continue;
      }
      const divPct = (Math.abs(astP - binP) / binP) * 100;
      if (divPct > config.maxPriceDivergencePct) {
        excluded.push({ symbol, reason: `两所价差过大（${divPct.toFixed(2)}% > ${config.maxPriceDivergencePct}%），疑似同名异币或脱钩`, category: 'identity' });
        continue;
      }

      // Common step calculation
      let commonQtyStep: string;
      try {
        commonQtyStep = commonDecimalStep(ast.quantityStep, bin.qtyStep);
        if (isZero(commonQtyStep)) continue;
      } catch {
        excluded.push({ symbol, reason: '两所数量步长不兼容', category: 'filter' });
        continue;
      }

      const astPrem = asterPremMap.get(symbol);
      const binPrem = binPremMap.get(symbol);
      const asterFundingRatePct = astPrem ? Number(astPrem.lastFundingRate) * 100 : 0;
      const binanceFundingRatePct = binPrem ? binPrem.fundingRatePct : 0;
      const nextFundingTime = Math.min(
        astPrem?.nextFundingTime && astPrem.nextFundingTime > scanStartedAt ? astPrem.nextFundingTime : Number.MAX_SAFE_INTEGER,
        binPrem?.nextFundingTime && binPrem.nextFundingTime > scanStartedAt ? binPrem.nextFundingTime : Number.MAX_SAFE_INTEGER,
      );

      candidates.push({
        symbol,
        asterRule: ast,
        binMeta: bin,
        asterVol24hUsd: asterVol,
        binanceVol24hUsd: binVol,
        asterTrades24h,
        asterFundingRatePct: Number.isFinite(asterFundingRatePct) ? asterFundingRatePct : 0,
        binanceFundingRatePct: Number.isFinite(binanceFundingRatePct) ? binanceFundingRatePct : 0,
        nextFundingTime: nextFundingTime === Number.MAX_SAFE_INTEGER ? 0 : nextFundingTime,
        rules: {
          symbol,
          baseAsset: base,
          asterTickSize: ast.tickSize,
          asterQtyStep: ast.quantityStep,
          asterMinQty: ast.minQuantity,
          asterMaxQty: ast.maxQuantity,
          asterMinNotional: ast.minNotional,
          asterPercentUp: ast.percentPriceUp,
          asterPercentDown: ast.percentPriceDown,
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

    // Prioritize allowlist + balanced dual-venue log activity so thick-book caps don't starve active mid/small caps
    candidates.sort((a, b) => {
      const aAllow = allowSet.has(a.symbol) ? 1 : 0;
      const bAllow = allowSet.has(b.symbol) ? 1 : 0;
      if (aAllow !== bAllow) return bAllow - aAllow;
      return (Math.log10(Math.max(b.binanceVol24hUsd, 100_000)) * Math.log10(Math.max(b.asterVol24hUsd, 10_000)))
        - (Math.log10(Math.max(a.binanceVol24hUsd, 100_000)) * Math.log10(Math.max(a.asterVol24hUsd, 10_000)));
    });
    const probeLimit = Math.min(candidates.length, Math.max(config.maxSymbols * 2, 140));
    const toProbe = candidates.slice(0, probeLimit);

    const probed = await runPool(toProbe, DEPTH_CONCURRENCY, signal, async cand => {
      try {
        const [astDepth, binDepthRaw] = await Promise.all([
          this.aster.depth(cand.symbol, 50, { signal }),
          fetchJson(this.fetchImpl, `${this.binanceBaseUrl}/fapi/v1/depth?symbol=${encodeURIComponent(cand.symbol)}&limit=50`, this.timeoutMs, signal),
        ]);
        const binRow = binDepthRaw as { bids?: [string, string][]; asks?: [string, string][] };
        const astMetrics = computeDepthMetrics(astDepth.bids, astDepth.asks);
        const binMetrics = computeDepthMetrics(Array.isArray(binRow.bids) ? binRow.bids : [], Array.isArray(binRow.asks) ? binRow.asks : []);
        return { cand, astMetrics, binMetrics, error: null as string | null };
      } catch (error) {
        return { cand, astMetrics: null, binMetrics: null, error: error instanceof Error ? error.message : '深度拉取失败' };
      }
    });

    // Capture scannedAt AFTER depth probes finish so pre-/mid-probe WS samples never override post-probe basisPaused
    const scannedAt = this.now();
    const tierCEnabled = config.tierC.notionalUsd > 0;
    const scored: UniverseSymbolEntry[] = [];
    for (const item of probed) {
      if (!item) continue;
      const { cand, astMetrics, binMetrics, error } = item;
      if (error || !astMetrics || !binMetrics) {
        excluded.push({ symbol: cand.symbol, reason: error ?? '盘口深度缺失', category: 'depth' });
        continue;
      }

      // Live mid parity double check on real book
      const midDivPct = Math.abs(diffBps(astMetrics.mid, binMetrics.mid)) / 100;
      if (midDivPct > config.maxPriceDivergencePct) {
        excluded.push({ symbol: cand.symbol, reason: `盘口中间价偏差 ${midDivPct.toFixed(2)}% 超限`, category: 'identity' });
        continue;
      }

      // Structural Aster exit-liquidity floors (apply even to allowlist so empty/vacuum books are never quoted)
      if (astMetrics.minDepth50Usd < config.minAsterDepth50BpsUsd) {
        excluded.push({
          symbol: cand.symbol,
          reason: `Aster 50bps 深度不足（$${astMetrics.minDepth50Usd.toLocaleString()} < $${config.minAsterDepth50BpsUsd.toLocaleString()}）`,
          category: 'depth',
        });
        continue;
      }
      if (astMetrics.spreadBps > config.maxAsterSpreadBps) {
        excluded.push({
          symbol: cand.symbol,
          reason: `Aster 盘口点差过宽（${astMetrics.spreadBps} bps > ${config.maxAsterSpreadBps} bps）`,
          category: 'depth',
        });
        continue;
      }

      // Classify A / B / C tier (Tier C disabled when tierC.notionalUsd === 0)
      let tier: WickTier | null = null;
      let slipBps = binMetrics.slip5kBps;
      if (binMetrics.minDepth50Usd >= config.tierAMinDepth50BpsUsd && binMetrics.slip5kBps <= config.tierAMaxSlip5kBps) {
        tier = 'A';
        slipBps = binMetrics.slip5kBps;
      } else if (binMetrics.minDepth50Usd >= config.tierBMinDepth50BpsUsd && binMetrics.slip2kBps <= config.tierBMaxSlip2kBps) {
        tier = 'B';
        slipBps = binMetrics.slip2kBps;
      } else if (tierCEnabled && binMetrics.minDepth50Usd >= config.tierCMinDepth50BpsUsd && binMetrics.slip500Bps <= config.tierCMaxSlip500Bps) {
        tier = 'C';
        slipBps = binMetrics.slip500Bps;
      }
      if (!tier) {
        excluded.push({
          symbol: cand.symbol,
          reason: tierCEnabled
            ? `Binance 50bps 深度不足或滑点过大（深度 $${binMetrics.minDepth50Usd.toLocaleString()}，2k滑点 ${binMetrics.slip2kBps} bps，500滑点 ${binMetrics.slip500Bps} bps）`
            : `Binance 50bps 深度不足或滑点过大（深度 $${binMetrics.minDepth50Usd.toLocaleString()}，2k滑点 ${binMetrics.slip2kBps} bps，C 档已禁用）`,
          category: 'depth',
        });
        continue;
      }

      // Cap tier downward by Aster liquidity so thin Aster books never get oversized Tier A/B quotes
      if (tier === 'A') {
        const minAstAUsd = Math.max(config.minAsterDepth50BpsUsd, config.tierA.notionalUsd * 3);
        const minAstAVol = Math.max(config.minAsterVol24hUsd, 500_000);
        const maxAstASpread = Math.min(config.maxAsterSpreadBps, 20);
        if (
          cand.asterVol24hUsd < minAstAVol
          || astMetrics.minDepth50Usd < minAstAUsd
          || astMetrics.spreadBps > maxAstASpread
        ) {
          tier = 'B';
          slipBps = binMetrics.slip2kBps;
        }
      }
      if (tier === 'B') {
        const minAstBUsd = Math.max(config.minAsterDepth50BpsUsd, config.tierB.notionalUsd * 3);
        const minAstBVol = Math.max(config.minAsterVol24hUsd, 200_000);
        const maxAstBSpread = Math.min(config.maxAsterSpreadBps, 30);
        if (
          cand.asterVol24hUsd < minAstBVol
          || astMetrics.minDepth50Usd < minAstBUsd
          || astMetrics.spreadBps > maxAstBSpread
        ) {
          if (tierCEnabled) {
            tier = 'C';
            slipBps = binMetrics.slip500Bps;
          } else {
            excluded.push({
              symbol: cand.symbol,
              reason: `Aster 流动性未达 B 档要求且 C 档已禁用（24h $${Math.round(cand.asterVol24hUsd / 1e4)}万，深度 $${astMetrics.minDepth50Usd.toLocaleString()}，点差 ${astMetrics.spreadBps} bps）`,
              category: 'depth',
            });
            continue;
          }
        }
      }

      const liveBasisBps = Number(diffBps(astMetrics.mid, binMetrics.mid).toFixed(2));
      const basisPaused = Math.abs(liveBasisBps) > config.maxLiveBasisBps;
      const maxAbsFunding = Math.max(Math.abs(cand.asterFundingRatePct), Math.abs(cand.binanceFundingRatePct));
      const msToFunding = cand.nextFundingTime > scannedAt ? cand.nextFundingTime - scannedAt : Number.MAX_SAFE_INTEGER;
      const fundingPaused = maxAbsFunding > config.maxAbsFundingRatePct
        && msToFunding <= config.fundingFreezeMin * 60_000
        || maxAbsFunding > config.maxAbsFundingRatePct * 1.5;

      // Higher Binance/Aster depth ratio = easier for Aster to wick, tempered by Aster depth health & spread so dead books don't rank first
      const depthRatio = binMetrics.minDepth50Usd / Math.max(astMetrics.minDepth50Usd, 2_000);
      const asterHealth = Math.min(1, astMetrics.minDepth50Usd / 5_000) / (1 + astMetrics.spreadBps / 25);
      const tierBonus = tier === 'A' ? 1.5 : tier === 'B' ? 1.0 : 0.7;
      const score = Number((tierBonus * Math.min(depthRatio, 15) * asterHealth * Math.log10(Math.max(cand.asterVol24hUsd, 10_000))).toFixed(2));
      const prevEma = prevEmaBasis.get(cand.symbol);
      const clampedEma = prevEma !== undefined ? prevEma : Math.max(-25, Math.min(25, liveBasisBps));

      scored.push({
        symbol: cand.symbol,
        baseAsset: cand.rules.baseAsset,
        tier,
        score,
        asterVol24hUsd: Math.round(cand.asterVol24hUsd),
        binanceVol24hUsd: Math.round(cand.binanceVol24hUsd),
        asterDepth50BpsUsd: astMetrics.minDepth50Usd,
        binanceDepth50BpsUsd: binMetrics.minDepth50Usd,
        asterSpreadBps: astMetrics.spreadBps,
        asterTrades24h: cand.asterTrades24h,
        binanceSlipBps: slipBps,
        asterMid: astMetrics.mid,
        binanceMid: binMetrics.mid,
        liveBasisBps,
        emaBasisBps: Number(clampedEma.toFixed(2)),
        asterFundingRatePct: Number(cand.asterFundingRatePct.toFixed(4)),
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

    const active = scored.slice(0, config.maxSymbols);
    for (const overflow of scored.slice(config.maxSymbols)) {
      excluded.push({ symbol: overflow.symbol, reason: `超出最大池容量（${config.maxSymbols} 个）`, category: 'filter' });
    }

    // Keep L205 safety exclusions first, then probed/filtered reasons, and low-volume noise last
    const prioritizedExcluded = [
      ...excluded.filter(e => e.category === 'l205'),
      ...excluded.filter(e => e.category !== 'l205' && e.category !== 'volume'),
      ...excluded.filter(e => e.category === 'volume'),
    ];

    return {
      scannedAt,
      active,
      excluded: prioritizedExcluded.slice(0, 120),
      l205BlockedSymbols: [...l205.blocked.keys()].sort(),
      error: null,
    };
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

const l205StmtCache = new WeakMap<LocalL205Db, CachedL205Stmts>();
const L205_RULE_CACHE_MAX = 512;
const l205RuleSymbolCache = new Map<string, string | null>();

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

function cacheL205RuleSymbol(json: string, value: string | null): void {
  if (!l205RuleSymbolCache.has(json) && l205RuleSymbolCache.size >= L205_RULE_CACHE_MAX) {
    const oldest = l205RuleSymbolCache.keys().next().value;
    if (oldest !== undefined) l205RuleSymbolCache.delete(oldest);
  }
  l205RuleSymbolCache.set(json, value);
}

/**
 * Synchronously reads local executor SQLite L205 exclusions (contract `locks` + active Binance `native_spread_rules`).
 * Intentionally fail-closed: any DB error or malformed rule row throws so callers halt quoting rather than running blind.
 */
export function readLocalBinanceL205(db: LocalL205Db, binanceAccountKey: string): Map<string, string> {
  const blocked = new Map<string, string>();
  const prefix = `${binanceAccountKey}:`;
  const stmts = getL205Stmts(db);
  const lockRows = stmts.locks.all() as { resource: string }[];
  for (const row of lockRows) {
    if (typeof row.resource !== 'string') continue;
    if (row.resource.startsWith(prefix) || row.resource.startsWith('binance:')) {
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
    for (const row of ruleRows) {
      if (l205RuleSymbolCache.has(row.json)) {
        const cachedSym = l205RuleSymbolCache.get(row.json)!;
        if (cachedSym !== null) {
          blocked.set(cachedSym, '原生跨所套利规则占用（同 Binance 账户 L205 隔离）');
        }
        continue;
      }
      const parsed = JSON.parse(row.json) as {
        ticket?: { symbol?: string; longVenue?: string; shortVenue?: string };
        pair?: { symbol?: string; longVenue?: string; shortVenue?: string };
        symbol?: string;
      };
      const source = parsed.ticket ?? parsed.pair;
      const involvesBinance = source
        ? (source.longVenue === 'binance' || source.shortVenue === 'binance')
        : true;
      if (!involvesBinance) {
        cacheL205RuleSymbol(row.json, null);
        continue;
      }
      const rawSym = (source?.symbol ?? parsed.symbol ?? '').trim().toUpperCase();
      if (!rawSym) {
        throw new Error('native_spread_rules 存在缺少 symbol 的活动规则，按 L205 fail-closed 拒绝放行');
      }
      const normalized = rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`;
      cacheL205RuleSymbol(row.json, normalized);
      blocked.set(normalized, '原生跨所套利规则占用（同 Binance 账户 L205 隔离）');
    }
  }
  return blocked;
}

/**
 * L205 exclusions read from the Binance account itself: symbols with a position or an open order that this engine's
 * own live positions do not explain. Shared by the main-thread engine and the worker thread (docs/aster-wick.md 18).
 */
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
