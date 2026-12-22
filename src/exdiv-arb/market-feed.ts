// 除息套利公共行情采集器：读取 Binance Futures (fapi) 与 Hyperliquid xyz: HIP-3 盘口/资金费/精度。
// 遵循 L206（使用 anySignal 替代 AbortSignal.any 避免长驻信号泄漏）与 L208（保留抓取时间戳与陈旧判定）。
import { anySignal } from '../any-signal.mjs';
import { hip3Asset } from '../live/hyperliquid-signing.ts';
import type { FetchLike } from '../live/http.ts';
import {
  currentFundingInterval, EXDIV_CATALOG_TTL_MS as CATALOG_TTL_MS,
  effectiveLegQuoteAt, sanitizeErrorText, type DepthLevel, type ExDivEvent, type ExDivEventQuote, type ExDivLegQuote,
} from './types.ts';

const BN_FAPI = 'https://fapi.binance.com';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const REQUEST_TIMEOUT_MS = 8_000;
/** 缓存盘口时间允许相对当前墙钟的最大超前容差；超过此值视为墙钟回拨或未来跳变（P2-9）。 */
const FUTURE_CLOCK_TOLERANCE_MS = 5_000;

interface BnRule {
  stepSize: string;
  tickSize: string;
  minQty: string;
  minNotional: number;
}

interface BnCatalog {
  rules: Map<string, BnRule>;
  fundingIntervals: Map<string, number> | null;
  fetchedAt: number;
}

interface HlXyzMeta {
  dexIndex: number;
  byCoin: Map<string, {
    assetId: number;
    szDecimals: number | null;
    markPx: number;
    midPx: number;
    funding: number | null;
    dayNtlVlm: number | null;
    openInterestUsd: number | null;
  }>;
  fetchedAt: number;
}

export interface ExDivMarketFeed {
  refreshEvents(
    events: readonly ExDivEvent[],
    signal: AbortSignal,
    extraBinanceSymbols?: readonly string[],
  ): Promise<Map<string, ExDivEventQuote>>;
  fetchEventQuote(event: ExDivEvent, signal: AbortSignal): Promise<ExDivEventQuote>;
  fetchBinanceQuote?(symbol: string, signal: AbortSignal): Promise<ExDivLegQuote>;
  getCachedQuote(eventId: string): ExDivEventQuote | null;
  getCachedBinanceQuote?(symbol: string): ExDivLegQuote | null;
  resolveHlXyzAsset(coin: string, signal: AbortSignal): Promise<{ assetId: number; szDecimals: number }>;
  resolveBinanceRule(symbol: string, signal: AbortSignal): Promise<BnRule>;
}

export interface ExDivMarketFeedOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export function requireHlSizeDecimals(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8) {
    throw new Error('Hyperliquid xyz 数量精度缺失或无效');
  }
  return value;
}

function asNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function parseOptionalSourceTimeMs(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  const n = asNumber(value);
  if (n === null || !(n > 0) || !Number.isSafeInteger(Math.trunc(n))) {
    throw new Error(`${label} 时间戳无效`);
  }
  return Math.trunc(n);
}

/**
 * 保守计算单次必需接口的有效采样时间（ms）：
 * 取请求发起时刻、响应到达时刻与交易所来源时间（若有）的最小值；
 * 既防止慢响应完成后用完成时刻覆盖采样时间（L049），也防止交易所时钟略领先本机时延长 TTL（L100）。
 */
function conservativeSampleAt(startedAt: number, receivedAt: number, sourceTimeMs: number | null): number {
  let ts = Math.min(startedAt, receivedAt);
  if (sourceTimeMs !== null && sourceTimeMs < ts) {
    ts = sourceTimeMs;
  }
  return ts;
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
  const bnSymbolCache = new Map<string, ExDivLegQuote>();
  let bnCatalog: BnCatalog | null = null;
  let hlDexIndexCache: { dexIndex: number; fetchedAt: number } | null = null;

  function parseFundingIntervals(fundingRaw: unknown): Map<string, number> | null {
    if (!Array.isArray(fundingRaw)) return null;
    const map = new Map<string, number>();
    for (const row of fundingRaw as Record<string, unknown>[]) {
      const symbol = typeof row?.symbol === 'string' ? row.symbol : '';
      const raw = row?.fundingIntervalHours;
      const hours = typeof raw === 'string' && /^\d{1,2}$/.test(raw) ? Number(raw) : raw;
      // 有坏行或重复合约时不能证明未列出的合约为默认周期。
      if (!/^[\p{L}\p{N}_.-]+$/u.test(symbol) || symbol !== symbol.toUpperCase() || map.has(symbol)
        || typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24) return null;
      map.set(symbol, hours);
    }
    return map;
  }

  async function loadFundingIntervals(signal: AbortSignal) {
    const raw = await fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/fundingInfo`, { method: 'GET' }, signal, timeoutMs)
      .catch(() => null);
    return parseFundingIntervals(raw);
  }

  async function loadBinanceCatalog(signal: AbortSignal): Promise<BnCatalog> {
    const cached = bnCatalog;
    const fetchedAt = now();
    if (cached && fetchedAt >= cached.fetchedAt && fetchedAt - cached.fetchedAt < CATALOG_TTL_MS) {
      if (cached.fundingIntervals) return cached;
      // 精度目录仍有效时仅重试周期，不延长原目录寿命，不把旧请求结果写回新目录。
      const refreshed = { ...cached, fundingIntervals: await loadFundingIntervals(signal) };
      if (bnCatalog === cached && refreshed.fundingIntervals && !signal.aborted) bnCatalog = refreshed;
      return refreshed;
    }
    const [infoRaw, fundingIntervals] = await Promise.all([
      fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/exchangeInfo`, { method: 'GET' }, signal, timeoutMs),
      loadFundingIntervals(signal),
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
      const stepSize = typeof lot?.stepSize === 'string' && lot.stepSize.trim() ? lot.stepSize.trim() : null;
      const tickSize = typeof price?.tickSize === 'string' && price.tickSize.trim() ? price.tickSize.trim() : null;
      if (!stepSize || !tickSize) continue;
      const minQtyRaw = typeof lot?.minQty === 'string' && lot.minQty.trim() ? lot.minQty.trim() : null;
      const minQtyNum = minQtyRaw !== null ? Number(minQtyRaw) : NaN;
      const minQty = minQtyRaw !== null && Number.isFinite(minQtyNum) && minQtyNum > 0 ? minQtyRaw : stepSize;
      const minNotional = asNumber(notional?.notional) ?? 5;
      rules.set(symbol, { stepSize, tickSize, minQty, minNotional });
    }
    if (rules.size === 0) {
      throw new Error('Binance exchangeInfo 返回合约目录为空或缺少有效精度规则');
    }
    const catalog = { rules, fundingIntervals, fetchedAt };
    if (!signal.aborted && (bnCatalog === cached || !bnCatalog || fetchedAt > bnCatalog.fetchedAt)) bnCatalog = catalog;
    return catalog;
  }

  async function loadHlXyzMeta(signal: AbortSignal): Promise<HlXyzMeta> {
    let dexIndex: number;
    const dexAge = hlDexIndexCache ? now() - hlDexIndexCache.fetchedAt : Infinity;
    if (hlDexIndexCache && dexAge >= 0 && dexAge < CATALOG_TTL_MS) {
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

    const metaStartedAt = now();
    const raw = await fetchJson(
      fetchImpl,
      HL_INFO,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs', dex: 'xyz' }) },
      signal,
      timeoutMs,
    );
    const metaReceivedAt = now();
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
      const szDecimals = typeof u.szDecimals === 'number' ? u.szDecimals : null;
      const markPx = asNumber(ctx.markPx) ?? 0;
      const midPx = asNumber(ctx.midPx) ?? markPx;
      const funding = asNumber(ctx.funding);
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
    return { dexIndex, byCoin, fetchedAt: Math.min(metaStartedAt, metaReceivedAt) };
  }

  async function fetchBinanceLegQuote(
    symbol: string,
    catalog: BnCatalog,
    signal: AbortSignal,
  ): Promise<ExDivLegQuote> {
    const q = encodeURIComponent(symbol);
    const depthStartedAt = now();
    const depthPromise = fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/depth?symbol=${q}&limit=20`, { method: 'GET' }, signal, timeoutMs)
      .then(data => ({ data, startedAt: depthStartedAt, receivedAt: now() }));
    const premStartedAt = now();
    const premPromise = fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/premiumIndex?symbol=${q}`, { method: 'GET' }, signal, timeoutMs)
      .then(data => ({ data, startedAt: premStartedAt, receivedAt: now() }));
    const tickerPromise = fetchJson(fetchImpl, `${BN_FAPI}/fapi/v1/ticker/24hr?symbol=${q}`, { method: 'GET' }, signal, timeoutMs)
      .catch(() => null);

    const [depthRes, premRes, tickerRaw] = await Promise.all([depthPromise, premPromise, tickerPromise]);
    const depth = depthRes.data as { bids?: unknown[]; asks?: unknown[]; E?: unknown; T?: unknown };
    const parseLevels = (rows: unknown[] | undefined): DepthLevel[] => (Array.isArray(rows) ? rows : [])
      .map(r => Array.isArray(r) ? { price: Number(r[0]), size: Number(r[1]) } : { price: NaN, size: NaN })
      .filter(l => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0);
    const bids = parseLevels(depth?.bids).sort((a, b) => b.price - a.price);
    const asks = parseLevels(depth?.asks).sort((a, b) => a.price - b.price);
    const prem = premRes.data as Record<string, unknown>;
    const markPrice = asNumber(prem?.markPrice) ?? 0;
    const rawIndex = asNumber(prem?.indexPrice);
    const indexPrice = rawIndex !== null && rawIndex > 0 ? rawIndex : null;
    const bid = bids[0]?.price ?? 0;
    const ask = asks[0]?.price ?? 0;
    if (!(bid > 0) || !(ask > 0) || ask < bid) throw new Error(`Binance ${symbol} L2 盘口缺失或倒挂`);
    const bookSourceTimeMs = depth?.E !== undefined && depth?.E !== null
      ? parseOptionalSourceTimeMs(depth.E, `Binance ${symbol} depth.E`)
      : parseOptionalSourceTimeMs(depth?.T, `Binance ${symbol} depth.T`);
    const indexSourceTimeMs = parseOptionalSourceTimeMs(prem?.time, `Binance ${symbol} premiumIndex.time`);
    const bookReceivedAt = conservativeSampleAt(depthRes.startedAt, depthRes.receivedAt, bookSourceTimeMs);
    const indexReceivedAt = conservativeSampleAt(premRes.startedAt, premRes.receivedAt, indexSourceTimeMs);
    const receivedAt = Math.min(bookReceivedAt, indexReceivedAt);
    const mid = (bid + ask) / 2;
    const fundingRate = asNumber(prem?.lastFundingRate);
    if (fundingRate === null) throw new Error(`Binance ${symbol} 资金费率缺失或无效`);
    const nextFundingTimeMs = asNumber(prem?.nextFundingTime);
    const ticker = tickerRaw as Record<string, unknown> | null;
    const volume24hUsd = asNumber(ticker?.quoteVolume);
    const rule = catalog.rules.get(symbol);
    const quote: ExDivLegQuote = {
      venue: 'binance',
      symbol,
      bid,
      ask,
      mid,
      markPrice: markPrice > 0 ? markPrice : mid,
      indexPrice,
      fundingRate,
      fundingIntervalHours: catalog.fundingIntervals ? (catalog.fundingIntervals.get(symbol) ?? 8) : null,
      fundingIntervalAt: catalog.fetchedAt,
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
      receivedAt,
      bookReceivedAt,
      indexReceivedAt,
      bookSourceTimeMs,
      indexSourceTimeMs,
    };
    const prevCached = bnSymbolCache.get(symbol);
    const curNow = now();
    quote.fundingIntervalHours = currentFundingInterval(quote, curNow);
    const prevEffective = prevCached ? effectiveLegQuoteAt(prevCached) : -Infinity;
    const prevInFuture = prevCached !== undefined && prevEffective > curNow + FUTURE_CLOCK_TOLERANCE_MS;
    if (!prevCached || prevInFuture || effectiveLegQuoteAt(quote) >= prevEffective) {
      bnSymbolCache.set(symbol, quote);
    }
    return quote;
  }

  async function fetchHlXyzLegQuote(
    coin: string,
    meta: HlXyzMeta,
    signal: AbortSignal,
  ): Promise<ExDivLegQuote> {
    const info = meta.byCoin.get(coin);
    if (!info) throw new Error(`Hyperliquid xyz 未找到合约 ${coin}`);
    const safeSzDecimals = requireHlSizeDecimals(info.szDecimals);
    if (info.funding === null) throw new Error(`Hyperliquid ${coin} 资金费率缺失或无效`);
    const bookStartedAt = now();
    const bookRaw = await fetchJson(
      fetchImpl,
      HL_INFO,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'l2Book', coin }) },
      signal,
      timeoutMs,
    ) as { levels?: [Record<string, unknown>[], Record<string, unknown>[]]; time?: unknown };
    const bookArrivedAt = now();
    const parseSide = (rows: Record<string, unknown>[] | undefined): DepthLevel[] => (Array.isArray(rows) ? rows : [])
      .map(r => ({ price: Number(r.px), size: Number(r.sz) }))
      .filter(l => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0);
    const bids = parseSide(bookRaw?.levels?.[0]).sort((a, b) => b.price - a.price);
    const asks = parseSide(bookRaw?.levels?.[1]).sort((a, b) => a.price - b.price);
    const bid = bids[0]?.price ?? 0;
    const ask = asks[0]?.price ?? 0;
    if (!(bid > 0) || !(ask > 0) || ask < bid) throw new Error(`Hyperliquid ${coin} L2 盘口缺失或倒挂`);
    const bookSourceTimeMs = parseOptionalSourceTimeMs(bookRaw?.time, `Hyperliquid ${coin} l2Book.time`);
    const bookReceivedAt = conservativeSampleAt(bookStartedAt, bookArrivedAt, bookSourceTimeMs);
    const indexReceivedAt = meta.fetchedAt;
    const receivedAt = Math.min(bookReceivedAt, indexReceivedAt);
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
      stepSize: safeSzDecimals === 0 ? '1' : `0.${'0'.repeat(safeSzDecimals - 1)}1`,
      tickSize: null,
      minQty: null,
      minNotional: 10,
      szDecimals: safeSzDecimals,
      hlAssetId: info.assetId,
      receivedAt,
      bookReceivedAt,
      indexReceivedAt,
      bookSourceTimeMs,
      indexSourceTimeMs: null,
    };
  }

  async function fetchEventsInternal(
    events: readonly ExDivEvent[],
    signal: AbortSignal,
    opts: { extraBinanceSymbols?: readonly string[]; updateEventCache: boolean },
  ): Promise<Map<string, ExDivEventQuote>> {
    const active = events.filter(e => e.enabled);
    const bnSymbols = new Set<string>();
    const hlCoins = new Set<string>();
    for (const evt of active) {
      for (const leg of [evt.leg1, evt.leg2]) {
        if (leg.venue === 'binance') bnSymbols.add(leg.symbol);
        else hlCoins.add(leg.symbol);
      }
    }
    if (opts.extraBinanceSymbols) {
      for (const sym of opts.extraBinanceSymbols) {
        if (sym) bnSymbols.add(sym);
      }
    }

    const [catalogRes, hlMetaRes] = await Promise.allSettled([
      bnSymbols.size > 0 ? loadBinanceCatalog(signal) : Promise.resolve({ rules: new Map<string, BnRule>(), fundingIntervals: null, fetchedAt: now() }),
      hlCoins.size > 0 ? loadHlXyzMeta(signal) : Promise.resolve(null),
    ]);

    const bnLegQuotes = new Map<string, ExDivLegQuote>();
    const bnErrors = new Map<string, string>();
    const hlLegQuotes = new Map<string, ExDivLegQuote>();
    const hlErrors = new Map<string, string>();

    const fetchBnTask = async () => {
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
    };

    const fetchHlTask = async () => {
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
    };

    await Promise.all([fetchBnTask(), fetchHlTask()]);

    const fallbackAt = now();
    const out = new Map<string, ExDivEventQuote>();
    for (const evt of active) {
      const leg1 = evt.leg1.venue === 'binance' ? currentLeg(bnLegQuotes.get(evt.leg1.symbol) ?? null, fallbackAt) : (hlLegQuotes.get(evt.leg1.symbol) ?? null);
      const leg2 = evt.leg2.venue === 'binance' ? currentLeg(bnLegQuotes.get(evt.leg2.symbol) ?? null, fallbackAt) : (hlLegQuotes.get(evt.leg2.symbol) ?? null);
      const err1 = evt.leg1.venue === 'binance' ? bnErrors.get(evt.leg1.symbol) : hlErrors.get(evt.leg1.symbol);
      const err2 = evt.leg2.venue === 'binance' ? bnErrors.get(evt.leg2.symbol) : hlErrors.get(evt.leg2.symbol);
      const err = [err1, err2].filter(Boolean).join('；') || null;
      const fetchedAt = leg1 && leg2
        ? Math.min(effectiveLegQuoteAt(leg1), effectiveLegQuoteAt(leg2))
        : leg1
          ? effectiveLegQuoteAt(leg1)
          : leg2
            ? effectiveLegQuoteAt(leg2)
            : fallbackAt;
      const item: ExDivEventQuote = { eventId: evt.id, leg1, leg2, fetchedAt, stale: false, error: err };
      if (opts.updateEventCache && !signal.aborted) {
        const prev = quoteCache.get(evt.id);
        if (!prev) {
          quoteCache.set(evt.id, item);
        } else if (err === null && leg1 && leg2) {
          const prevInFuture = prev.fetchedAt > now() + FUTURE_CLOCK_TOLERANCE_MS;
          if (!prev.leg1 || !prev.leg2 || prev.error !== null || prevInFuture || fetchedAt >= prev.fetchedAt) {
            quoteCache.set(evt.id, item);
          }
        } else if (prev.leg1 && prev.leg2) {
          // 刷新部分或全部失败时保留既有盘口并标 stale，避免将有效报价清空为 null
          quoteCache.set(evt.id, {
            eventId: evt.id,
            leg1: leg1 ?? prev.leg1,
            leg2: leg2 ?? prev.leg2,
            fetchedAt: leg1 && leg2 ? fetchedAt : prev.fetchedAt,
            stale: true,
            error: err,
          });
        } else {
          quoteCache.set(evt.id, item);
        }
      }
      out.set(evt.id, item);
    }
    return out;
  }

  function currentLeg(leg: ExDivLegQuote | null, at: number) {
    if (!leg || currentFundingInterval(leg, at) === leg.fundingIntervalHours) return leg;
    return { ...leg, fundingIntervalHours: null };
  }

  async function refreshEvents(
    events: readonly ExDivEvent[],
    signal: AbortSignal,
    extraBinanceSymbols?: readonly string[],
  ): Promise<Map<string, ExDivEventQuote>> {
    return await fetchEventsInternal(events, signal, { extraBinanceSymbols, updateEventCache: true });
  }

  return {
    refreshEvents,
    async fetchEventQuote(event, signal) {
      // 按需拉取不覆写全局事件缓存，防止平仓还原历史腿（exitEvent）或请求中途取消污染榜单与自动规则报价
      const map = await fetchEventsInternal([{ ...event, enabled: true }], signal, { updateEventCache: false });
      return map.get(event.id) ?? { eventId: event.id, leg1: null, leg2: null, fetchedAt: now(), stale: true, error: '行情抓取失败' };
    },
    async fetchBinanceQuote(symbol, signal) {
      const cat = await loadBinanceCatalog(signal);
      return await fetchBinanceLegQuote(symbol, cat, signal);
    },
    getCachedQuote(eventId) {
      const cached = quoteCache.get(eventId);
      if (!cached) return null;
      const at = now();
      const limit = at + FUTURE_CLOCK_TOLERANCE_MS;
      const future = cached.fetchedAt > limit
        || (cached.leg1 !== null && effectiveLegQuoteAt(cached.leg1) > limit)
        || (cached.leg2 !== null && effectiveLegQuoteAt(cached.leg2) > limit);
      const leg1 = currentLeg(cached.leg1, at), leg2 = currentLeg(cached.leg2, at);
      return future || leg1 !== cached.leg1 || leg2 !== cached.leg2
        ? { ...cached, leg1, leg2, stale: cached.stale || future } : cached;
    },
    getCachedBinanceQuote(symbol) {
      const cached = bnSymbolCache.get(symbol);
      if (!cached) return null;
      const at = now();
      return effectiveLegQuoteAt(cached) > at + FUTURE_CLOCK_TOLERANCE_MS ? null : currentLeg(cached, at);
    },
    async resolveHlXyzAsset(coin, signal) {
      const meta = await loadHlXyzMeta(signal);
      const found = meta.byCoin.get(coin);
      if (!found) throw new Error(`Hyperliquid xyz 合约目录中未找到 ${coin}`);
      return { assetId: found.assetId, szDecimals: requireHlSizeDecimals(found.szDecimals) };
    },
    async resolveBinanceRule(symbol, signal) {
      const cat = await loadBinanceCatalog(signal);
      const found = cat.rules.get(symbol);
      if (!found) throw new Error(`Binance 合约目录中未找到 ${symbol}`);
      return found;
    },
  };
}
