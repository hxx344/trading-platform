// 除息套利公共行情采集器：读取 Binance Futures (fapi) 与 Hyperliquid xyz: HIP-3 盘口/资金费/精度。
// 遵循 L206（使用 anySignal 替代 AbortSignal.any 避免长驻信号泄漏）与 L208（保留抓取时间戳与陈旧判定）。
import { anySignal } from '../any-signal.mjs';
import { hip3Asset } from '../live/hyperliquid-signing.ts';
import type { FetchLike } from '../live/http.ts';
import {
  sanitizeErrorText, type DepthLevel, type ExDivEvent, type ExDivEventQuote, type ExDivLegQuote,
} from './types.ts';

const BN_FAPI = 'https://fapi.binance.com';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const REQUEST_TIMEOUT_MS = 8_000;
const CATALOG_TTL_MS = 10 * 60_000;
const FUNDING_HISTORY_TTL_MS = 5 * 60_000;
const FUNDING_HISTORY_LIMIT = 1000;
const MINUTE_MS = 60_000;

/** 一次公开结算的资金费。 */
export interface ExDivFundingPoint {
  fundingTime: number;
  fundingRate: number;
  markPrice: number | null;
}

export interface ExDivFundingHistory {
  symbol: string;
  /** 读取起点；覆盖范围为 [since, fetchedAt]。 */
  since: number;
  points: ExDivFundingPoint[];
  /** 满页或含无法解析的行：累计值不可信，调用方按读取不完整处理（L093）。 */
  complete: boolean;
  fetchedAt: number;
}

interface BnRule {
  stepSize: string;
  tickSize: string;
  minQty: string;
  minNotional: number;
}

interface HlXyzMeta {
  dexIndex: number;
  byCoin: Map<string, {
    assetId: number;
    szDecimals: number;
    markPx: number;
    midPx: number;
    funding: number;
    dayNtlVlm: number | null;
    openInterestUsd: number | null;
  }>;
  fetchedAt: number;
}

export interface ExDivMarketFeed {
  refreshEvents(events: readonly ExDivEvent[], signal: AbortSignal): Promise<Map<string, ExDivEventQuote>>;
  fetchEventQuote(event: ExDivEvent, signal: AbortSignal): Promise<ExDivEventQuote>;
  getCachedQuote(eventId: string): ExDivEventQuote | null;
  resolveHlXyzAsset(coin: string, signal: AbortSignal): Promise<{ assetId: number; szDecimals: number }>;
  resolveBinanceRule(symbol: string, signal: AbortSignal): Promise<BnRule>;
  /**
   * 币安指数价 1 分钟线在某次收盘前最后一根的收盘价（十进制字符串）。
   * 那一根尚未出现、已缺失或价格无效时抛错，不用相邻分钟或估算值代替。
   */
  fetchIndexClose(symbol: string, closeUtcMs: number, signal: AbortSignal): Promise<string>;
  /** 读取并缓存某合约自 since 起的公开资金费结算记录。 */
  refreshFundingHistory(symbol: string, since: number, signal: AbortSignal): Promise<ExDivFundingHistory>;
  getCachedFundingHistory(symbol: string): ExDivFundingHistory | null;
}

export interface ExDivMarketFeedOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

function asNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<unknown> {
  const combined = anySignal([parentSignal], timeoutMs);
  const response = await fetchImpl(url, { ...init, signal: combined });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

export function createExDivMarketFeed(options: ExDivMarketFeedOptions = {}): ExDivMarketFeed {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const quoteCache = new Map<string, ExDivEventQuote>();
  let bnCatalog: { rules: Map<string, BnRule>; fundingIntervals: Map<string, number>; fetchedAt: number } | null = null;
  let hlDexIndexCache: { dexIndex: number; fetchedAt: number } | null = null;
  const fundingCache = new Map<string, ExDivFundingHistory>();

  async function loadBinanceCatalog(signal: AbortSignal): Promise<{ rules: Map<string, BnRule>; fundingIntervals: Map<string, number> }> {
    if (bnCatalog && now() - bnCatalog.fetchedAt < CATALOG_TTL_MS) {
      return bnCatalog;
    }
    const [infoRaw, fundingRaw] = await Promise.all([
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/exchangeInfo`, { method: 'GET' }, signal, timeoutMs),
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/fundingInfo`, { method: 'GET' }, signal, timeoutMs).catch(() => []),
    ]);
    const rules = new Map<string, BnRule>();
    const symbols = Array.isArray((infoRaw as { symbols?: unknown })?.symbols)
      ? (infoRaw as { symbols: Record<string, unknown>[] }).symbols
      : [];
    for (const row of symbols) {
      const symbol = typeof row.symbol === 'string' ? row.symbol : '';
      if (!symbol) continue;
      const filters = Array.isArray(row.filters) ? (row.filters as Record<string, unknown>[]) : [];
      const lot = filters.find(f => f.filterType === 'LOT_SIZE');
      const price = filters.find(f => f.filterType === 'PRICE_FILTER');
      const notional = filters.find(f => f.filterType === 'MIN_NOTIONAL');
      const stepSize = typeof lot?.stepSize === 'string' ? lot.stepSize : '0.01';
      const minQty = typeof lot?.minQty === 'string' ? lot.minQty : stepSize;
      const tickSize = typeof price?.tickSize === 'string' ? price.tickSize : '0.001';
      const minNotional = asNumber(notional?.notional) ?? 5;
      rules.set(symbol, { stepSize, tickSize, minQty, minNotional });
    }
    const fundingIntervals = new Map<string, number>();
    if (Array.isArray(fundingRaw)) {
      for (const row of fundingRaw as Record<string, unknown>[]) {
        const symbol = typeof row.symbol === 'string' ? row.symbol : '';
        const hours = asNumber(row.fundingIntervalHours);
        if (symbol && hours && hours > 0) fundingIntervals.set(symbol, hours);
      }
    }
    bnCatalog = { rules, fundingIntervals, fetchedAt: now() };
    return bnCatalog;
  }

  async function loadHlXyzMeta(signal: AbortSignal): Promise<HlXyzMeta> {
    let dexIndex: number;
    if (hlDexIndexCache && now() - hlDexIndexCache.fetchedAt < CATALOG_TTL_MS) {
      dexIndex = hlDexIndexCache.dexIndex;
    } else {
      const dexs = await fetchJson(
        fetchImpl,
        HL_INFO,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'perpDexs' }) },
        signal,
        timeoutMs,
      );
      if (!Array.isArray(dexs)) throw new Error('Hyperliquid perpDexs 格式无效');
      const idx = dexs.findIndex(item => item && typeof item === 'object' && (item as { name?: unknown }).name === 'xyz');
      if (idx < 1) throw new Error('Hyperliquid perpDexs 中未找到 xyz 盘');
      dexIndex = idx;
      hlDexIndexCache = { dexIndex, fetchedAt: now() };
    }

    const raw = await fetchJson(
      fetchImpl,
      HL_INFO,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs', dex: 'xyz' }) },
      signal,
      timeoutMs,
    );
    if (!Array.isArray(raw) || raw.length < 2) throw new Error('Hyperliquid xyz metaAndAssetCtxs 格式无效');
    const meta = raw[0] as { universe?: Record<string, unknown>[] };
    const ctxs = Array.isArray(raw[1]) ? (raw[1] as Record<string, unknown>[]) : [];
    const universe = Array.isArray(meta?.universe) ? meta.universe : [];
    const byCoin: HlXyzMeta['byCoin'] = new Map();
    for (let i = 0; i < universe.length; i++) {
      const u = universe[i];
      const ctx = ctxs[i] ?? {};
      const coin = typeof u?.name === 'string' ? u.name : '';
      if (!coin) continue;
      const szDecimals = typeof u.szDecimals === 'number' && Number.isSafeInteger(u.szDecimals) ? u.szDecimals : 2;
      const markPx = asNumber(ctx.markPx) ?? 0;
      const midPx = asNumber(ctx.midPx) ?? markPx;
      const funding = asNumber(ctx.funding) ?? 0;
      const dayNtlVlm = asNumber(ctx.dayNtlVlm);
      const oi = asNumber(ctx.openInterest);
      const openInterestUsd = oi !== null && markPx > 0 ? oi * markPx : null;
      byCoin.set(coin, {
        assetId: hip3Asset(dexIndex, i),
        szDecimals,
        markPx,
        midPx,
        funding,
        dayNtlVlm,
        openInterestUsd,
      });
    }
    return { dexIndex, byCoin, fetchedAt: now() };
  }

  async function fetchBinanceLegQuote(
    symbol: string,
    catalog: { rules: Map<string, BnRule>; fundingIntervals: Map<string, number> },
    signal: AbortSignal,
  ): Promise<ExDivLegQuote> {
    const q = encodeURIComponent(symbol);
    const [depthRaw, premRaw, tickerRaw] = await Promise.all([
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/depth?symbol=${q}&limit=20`, { method: 'GET' }, signal, timeoutMs),
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/premiumIndex?symbol=${q}`, { method: 'GET' }, signal, timeoutMs),
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/ticker/24hr?symbol=${q}`, { method: 'GET' }, signal, timeoutMs).catch(() => null),
    ]);
    const depth = depthRaw as { bids?: unknown[]; asks?: unknown[] };
    const parseLevels = (rows: unknown[] | undefined): DepthLevel[] => (Array.isArray(rows) ? rows : [])
      .map(r => Array.isArray(r) ? { price: Number(r[0]), size: Number(r[1]) } : { price: NaN, size: NaN })
      .filter(l => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0);
    const bids = parseLevels(depth?.bids);
    const asks = parseLevels(depth?.asks);
    const prem = premRaw as Record<string, unknown>;
    const markPrice = asNumber(prem?.markPrice) ?? 0;
    const indexPrice = asNumber(prem?.indexPrice);
    const bid = bids[0]?.price ?? 0;
    const ask = asks[0]?.price ?? 0;
    if (!(bid > 0) || !(ask > 0)) throw new Error(`Binance ${symbol} L2 盘口缺失`);
    const mid = (bid + ask) / 2;
    const fundingRate = asNumber(prem?.lastFundingRate) ?? 0;
    const nextFundingTimeMs = asNumber(prem?.nextFundingTime);
    const ticker = tickerRaw as Record<string, unknown> | null;
    const volume24hUsd = asNumber(ticker?.quoteVolume);
    const rule = catalog.rules.get(symbol);
    return {
      venue: 'binance',
      symbol,
      bid,
      ask,
      mid,
      markPrice: markPrice > 0 ? markPrice : mid,
      indexPrice: indexPrice !== null && indexPrice > 0 ? indexPrice : null,
      fundingRate,
      fundingIntervalHours: catalog.fundingIntervals.get(symbol) ?? 8,
      nextFundingTimeMs,
      volume24hUsd,
      openInterestUsd: null,
      bids,
      asks,
      stepSize: rule?.stepSize ?? null,
      tickSize: rule?.tickSize ?? null,
      minQty: rule?.minQty ?? null,
      minNotional: rule?.minNotional ?? null,
      szDecimals: null,
      hlAssetId: null,
      receivedAt: now(),
    };
  }

  async function fetchHlXyzLegQuote(
    coin: string,
    meta: HlXyzMeta,
    signal: AbortSignal,
  ): Promise<ExDivLegQuote> {
    const info = meta.byCoin.get(coin);
    if (!info) throw new Error(`Hyperliquid xyz 未找到合约 ${coin}`);
    const bookRaw = await fetchJson(
      fetchImpl,
      HL_INFO,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'l2Book', coin }) },
      signal,
      timeoutMs,
    ) as { levels?: [Record<string, unknown>[], Record<string, unknown>[]] };
    const parseSide = (rows: Record<string, unknown>[] | undefined): DepthLevel[] => (Array.isArray(rows) ? rows : [])
      .map(r => ({ price: Number(r.px), size: Number(r.sz) }))
      .filter(l => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0);
    const bids = parseSide(bookRaw?.levels?.[0]);
    const asks = parseSide(bookRaw?.levels?.[1]);
    const bid = bids[0]?.price ?? 0;
    const ask = asks[0]?.price ?? 0;
    if (!(bid > 0) || !(ask > 0)) throw new Error(`Hyperliquid ${coin} L2 盘口缺失`);
    const mid = (bid + ask) / 2;
    const nextHour = Math.floor(now() / 3_600_000) * 3_600_000 + 3_600_000;
    return {
      venue: 'hyperliquid-xyz',
      symbol: coin,
      bid,
      ask,
      mid,
      markPrice: info.markPx > 0 ? info.markPx : mid,
      fundingRate: info.funding,
      fundingIntervalHours: 1,
      nextFundingTimeMs: nextHour,
      volume24hUsd: info.dayNtlVlm,
      openInterestUsd: info.openInterestUsd,
      bids,
      asks,
      stepSize: info.szDecimals === 0 ? '1' : `0.${'0'.repeat(info.szDecimals - 1)}1`,
      tickSize: null,
      minQty: null,
      minNotional: 10,
      szDecimals: info.szDecimals,
      hlAssetId: info.assetId,
      receivedAt: now(),
    };
  }

  async function refreshEvents(events: readonly ExDivEvent[], signal: AbortSignal): Promise<Map<string, ExDivEventQuote>> {
    const active = events.filter(e => e.enabled);
    const bnSymbols = new Set<string>();
    const hlCoins = new Set<string>();
    for (const evt of active) {
      for (const leg of [evt.leg1, evt.leg2]) {
        if (leg.venue === 'binance') bnSymbols.add(leg.symbol);
        else hlCoins.add(leg.symbol);
      }
    }

    const [catalogRes, hlMetaRes] = await Promise.allSettled([
      bnSymbols.size > 0 ? loadBinanceCatalog(signal) : Promise.resolve({ rules: new Map<string, BnRule>(), fundingIntervals: new Map<string, number>() }),
      hlCoins.size > 0 ? loadHlXyzMeta(signal) : Promise.resolve(null),
    ]);

    const bnLegQuotes = new Map<string, ExDivLegQuote>();
    const bnErrors = new Map<string, string>();
    if (catalogRes.status === 'fulfilled') {
      await Promise.all([...bnSymbols].map(async sym => {
        try {
          bnLegQuotes.set(sym, await fetchBinanceLegQuote(sym, catalogRes.value, signal));
        } catch (err) {
          bnErrors.set(sym, sanitizeErrorText(err));
        }
      }));
    } else {
      const msg = sanitizeErrorText(catalogRes.reason);
      for (const sym of bnSymbols) bnErrors.set(sym, msg);
    }

    const hlLegQuotes = new Map<string, ExDivLegQuote>();
    const hlErrors = new Map<string, string>();
    if (hlMetaRes.status === 'fulfilled' && hlMetaRes.value) {
      const meta = hlMetaRes.value;
      await Promise.all([...hlCoins].map(async coin => {
        try {
          hlLegQuotes.set(coin, await fetchHlXyzLegQuote(coin, meta, signal));
        } catch (err) {
          hlErrors.set(coin, sanitizeErrorText(err));
        }
      }));
    } else if (hlMetaRes.status === 'rejected') {
      const msg = sanitizeErrorText(hlMetaRes.reason);
      for (const coin of hlCoins) hlErrors.set(coin, msg);
    }

    const fetchedAt = now();
    const out = new Map<string, ExDivEventQuote>();
    for (const evt of active) {
      const leg1 = evt.leg1.venue === 'binance' ? (bnLegQuotes.get(evt.leg1.symbol) ?? null) : (hlLegQuotes.get(evt.leg1.symbol) ?? null);
      const leg2 = evt.leg2.venue === 'binance' ? (bnLegQuotes.get(evt.leg2.symbol) ?? null) : (hlLegQuotes.get(evt.leg2.symbol) ?? null);
      const err1 = evt.leg1.venue === 'binance' ? bnErrors.get(evt.leg1.symbol) : hlErrors.get(evt.leg1.symbol);
      const err2 = evt.leg2.venue === 'binance' ? bnErrors.get(evt.leg2.symbol) : hlErrors.get(evt.leg2.symbol);
      const err = [err1, err2].filter(Boolean).join('；') || null;
      const item: ExDivEventQuote = { eventId: evt.id, leg1, leg2, fetchedAt, stale: false, error: err };
      quoteCache.set(evt.id, item);
      out.set(evt.id, item);
    }
    return out;
  }

  async function fetchIndexClose(symbol: string, closeUtcMs: number, signal: AbortSignal): Promise<string> {
    if (!Number.isSafeInteger(closeUtcMs) || closeUtcMs % MINUTE_MS !== 0) throw new Error('收盘时刻须为整分钟');
    const openTime = closeUtcMs - MINUTE_MS;
    const url = `${BN_FAPI}/fapi/v1/indexPriceKlines?pair=${encodeURIComponent(symbol)}&interval=1m`
      + `&startTime=${openTime}&endTime=${closeUtcMs - 1}&limit=2`;
    const raw = await fetchJson(fetchImpl, url, { method: 'GET' }, signal, timeoutMs);
    if (!Array.isArray(raw)) throw new Error(`Binance ${symbol} 指数价 K 线格式无效`);
    // 只认开盘时间恰为收盘前一分钟的那一根，并要求它已经走完。
    const row = raw.find(item => Array.isArray(item) && Number(item[0]) === openTime) as unknown[] | undefined;
    if (!row) throw new Error(`Binance ${symbol} 指数价缺少收盘前最后一根 1 分钟线`);
    if (now() < closeUtcMs) throw new Error(`Binance ${symbol} 收盘前最后一根 1 分钟线尚未走完`);
    const close = typeof row[4] === 'string' ? row[4].trim() : '';
    if (!/^\d{1,7}(?:\.\d{1,8})?$/.test(close) || !(Number(close) > 0)) {
      throw new Error(`Binance ${symbol} 指数价收盘值无效`);
    }
    return close;
  }

  async function refreshFundingHistory(symbol: string, since: number, signal: AbortSignal): Promise<ExDivFundingHistory> {
    const cached = fundingCache.get(symbol);
    if (cached && cached.since <= since && now() - cached.fetchedAt < FUNDING_HISTORY_TTL_MS) return cached;
    const from = Math.max(0, Math.floor(since));
    const url = `${BN_FAPI}/fapi/v1/fundingRate?symbol=${encodeURIComponent(symbol)}&startTime=${from}&limit=${FUNDING_HISTORY_LIMIT}`;
    const raw = await fetchJson(fetchImpl, url, { method: 'GET' }, signal, timeoutMs);
    if (!Array.isArray(raw)) throw new Error(`Binance ${symbol} 资金费历史格式无效`);
    const points: ExDivFundingPoint[] = [];
    let complete = raw.length < FUNDING_HISTORY_LIMIT;
    for (const item of raw as Record<string, unknown>[]) {
      const fundingTime = asNumber(item?.fundingTime);
      const fundingRate = asNumber(item?.fundingRate);
      if (item?.symbol !== symbol || fundingTime === null || fundingRate === null) { complete = false; continue; }
      const markPrice = asNumber(item.markPrice);
      points.push({ fundingTime, fundingRate, markPrice: markPrice !== null && markPrice > 0 ? markPrice : null });
    }
    points.sort((a, b) => a.fundingTime - b.fundingTime);
    const history: ExDivFundingHistory = { symbol, since: from, points, complete, fetchedAt: now() };
    fundingCache.set(symbol, history);
    return history;
  }

  return {
    refreshEvents,
    fetchIndexClose,
    refreshFundingHistory,
    getCachedFundingHistory: symbol => fundingCache.get(symbol) ?? null,
    async fetchEventQuote(event, signal) {
      const map = await refreshEvents([{ ...event, enabled: true }], signal);
      return map.get(event.id) ?? { eventId: event.id, leg1: null, leg2: null, fetchedAt: now(), stale: true, error: '行情抓取失败' };
    },
    getCachedQuote: eventId => quoteCache.get(eventId) ?? null,
    async resolveHlXyzAsset(coin, signal) {
      const meta = await loadHlXyzMeta(signal);
      const found = meta.byCoin.get(coin);
      if (!found) throw new Error(`Hyperliquid xyz 合约目录中未找到 ${coin}`);
      return { assetId: found.assetId, szDecimals: found.szDecimals };
    },
    async resolveBinanceRule(symbol, signal) {
      const cat = await loadBinanceCatalog(signal);
      const found = cat.rules.get(symbol);
      if (!found) throw new Error(`Binance 合约目录中未找到 ${symbol}`);
      return found;
    },
  };
}
