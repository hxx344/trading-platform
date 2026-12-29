// CrossEx 公共合约目录缓存（全量过滤为 9 所永续 live 合约，支持按 symbols 定向轻查询，10 分钟 TTL，singleflight）。
// 严禁挂入 GET /api/crossex/state 主体轮询，仅通过 GET /api/crossex/catalog 按需查询。
import { readJsonResponse } from '../vendor/response.mjs';
import { limitOnlyVenue, isHyperliquidTag, isMarketSupportedVenue, isValidCrossExSymbol, parseSymbolInfo, supportsQuote } from './pair.ts';
import { isTradingVenue, type CatalogItem, type CatalogResponse, type Venue } from './types.ts';

const CATALOG_URL = 'https://api.gateio.ws/api/v4/crossex/rule/symbols';
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_FULL_TIMEOUT_MS = 9_000;
const CATALOG_TARGETED_TIMEOUT_MS = 6_000;
const CATALOG_FULL_RETRY_DELAY_MS = 500;
const CATALOG_TARGETED_RETRY_DELAY_MS = 400;
const CATALOG_MAX_BYTES = 24 * 1024 * 1024;
const CATALOG_TARGETED_MAX_BYTES = 2 * 1024 * 1024;
const TARGETED_CACHE_MAX = 64;
const PINNED_BASES = ['KORU', 'EWY', 'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'SOXL', 'SOXS', 'TQQQ', 'SQQQ', 'TSLA', 'NVDA'];
const PINNED_RANK = new Map(PINNED_BASES.map((base, idx) => [base, idx]));

class CatalogHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`CrossEx 合约目录请求失败（HTTP ${status}）`);
    this.status = status;
  }
}

class CatalogFormatError extends Error {
  constructor() {
    super('CrossEx 合约目录格式无效');
  }
}

function isRetryableUpstreamError(error: unknown): boolean {
  if (error instanceof CatalogFormatError) return false;
  if (error instanceof CatalogHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && error.message.includes('response_limit')) return false;
  return true;
}

function sanitizeLogReason(error: unknown): string {
  if (error instanceof CatalogHttpError) return `HTTP ${error.status}`;
  if (error instanceof CatalogFormatError) return 'invalid_format';
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
    const cleaned = error.message.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e\u4e00-\u9fff]/g, ' ').trim();
    return cleaned.slice(0, 120) || error.name || 'unknown';
  }
  return 'unknown';
}

function defaultPause(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('aborted', 'AbortError');
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => { signal.removeEventListener('abort', onAbort); resolve(val); },
      err => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

const isTrue = (v: unknown) => v === true || v === 'true';
const strOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

export function filterCatalogRows(raw: unknown): CatalogItem[] {
  if (!Array.isArray(raw)) throw new CatalogFormatError();
  const items: CatalogItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (row.business_type !== 'FUTURE' || row.state !== 'live') continue;
    if (String(row.delist_time ?? '0') !== '0') continue;
    const parsed = parseSymbolInfo(row.symbol);
    if (!parsed || row.exchange_type !== parsed.venue || !isMarketSupportedVenue(parsed.venue)) continue;
    const step = strOrNull(row.lot_size);
    const tick = strOrNull(row.tick_size);
    const min = strOrNull(row.min_size);
    const maxLimit = strOrNull(row.max_limit_size);
    const maxMarket = strOrNull(row.max_market_size);
    const defaultLeverage = strOrNull(row.default_leverage);
    if (!step || !tick || !min || !defaultLeverage) continue;
    if (!supportsQuote(parsed)) continue;
    if (parsed.venue === 'HYPERLIQUID') {
      if (!isHyperliquidTag(row.tag)) continue;
      // 仅显式 null 表示主盘没有独立数量上限，不能把缺项、空串或畸形值折叠成 null。
      if (row.tag === '' && row.max_limit_size !== null &&
          (!maxLimit || !/^\d{1,18}(?:\.\d{1,24})?$/.test(maxLimit) || !(Number(maxLimit) > 0))) continue;
    } else if (!limitOnlyVenue(parsed.venue) && isTradingVenue(parsed.venue) && (!maxLimit || !maxMarket)) continue;
    items.push({
      symbol: parsed.symbol,
      ...(parsed.venue === 'HYPERLIQUID' && isHyperliquidTag(row.tag) ? { tag: row.tag } : {}),
      venue: parsed.venue,
      base: parsed.base,
      quote: parsed.quote,
      step,
      tick,
      min,
      minNotional: strOrNull(row.min_notional),
      maxLimit,
      maxMarket,
      defaultLeverage,
      supportRpi: !limitOnlyVenue(parsed.venue) && isTrue(row.support_rpi),
      supportCross: isTrue(row.support_cross),
    });
  }
  items.sort((a, b) => {
    const ra = PINNED_RANK.get(a.base) ?? 999;
    const rb = PINNED_RANK.get(b.base) ?? 999;
    if (ra !== rb) return ra - rb;
    if (a.base !== b.base) return a.base.localeCompare(b.base);
    if (a.supportCross !== b.supportCross) return a.supportCross ? -1 : 1;
    return a.symbol.localeCompare(b.symbol);
  });
  return items;
}

export interface CatalogQuery {
  q?: string;
  venue?: Venue | 'ALL';
  symbols?: readonly string[];
  limit?: number;
  refresh?: boolean;
}

export interface CatalogOptions {
  pause?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

type CatalogSnapshot = { at: number; items: CatalogItem[] };

export function createCatalog(fetchImpl: typeof fetch = fetch, options: CatalogOptions = {}) {
  const pause = options.pause ?? defaultPause;
  const log = options.log;
  let cached: CatalogSnapshot | null = null;
  let inFlight: Promise<CatalogSnapshot> | null = null;
  let lastError: string | null = null;
  const targetedCache = new Map<string, CatalogSnapshot>();
  const targetedInFlight = new Map<string, Promise<CatalogSnapshot>>();

  const isFresh = (snap: CatalogSnapshot | null | undefined, now: number): snap is CatalogSnapshot =>
    Boolean(snap && now >= snap.at && now - snap.at < CATALOG_TTL_MS);

  function setTargetedCache(key: string, snap: CatalogSnapshot) {
    targetedCache.delete(key);
    targetedCache.set(key, snap);
    while (targetedCache.size > TARGETED_CACHE_MAX) {
      const oldest = targetedCache.keys().next().value;
      if (oldest === undefined) break;
      targetedCache.delete(oldest);
    }
  }

  async function fetchCatalogOnce(url: string, timeoutMs: number, maxBytes: number): Promise<CatalogItem[]> {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(url, {
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new CatalogHttpError(res.status);
    }
    const data = await readJsonResponse(res, {
      maxBytes,
      signal,
      reviver: (_key, value, context) => typeof value === 'number' ? context?.source ?? value : value,
    });
    return filterCatalogRows(data);
  }

  async function fetchCatalogWithRetry(
    url: string,
    opts: { mode: string; timeoutMs: number; maxBytes: number; retryDelayMs: number },
  ): Promise<CatalogItem[]> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await fetchCatalogOnce(url, opts.timeoutMs, opts.maxBytes);
      } catch (err) {
        lastErr = err;
        if (attempt < 2 && isRetryableUpstreamError(err)) {
          await pause(opts.retryDelayMs);
          continue;
        }
        log?.(`crossex catalog(${opts.mode.slice(0, 120)}) failed after ${attempt} attempt(s): ${sanitizeLogReason(err)}`);
        throw err;
      }
    }
    throw lastErr;
  }

  async function loadFull(force = false, signal?: AbortSignal): Promise<{ at: number; items: CatalogItem[]; stale: boolean }> {
    const now = Date.now();
    if (!force && isFresh(cached, now)) {
      return { at: cached.at, items: cached.items, stale: false };
    }
    if (signal?.aborted) throw abortReason(signal);
    if (!inFlight) {
      const pending = (async () => {
        try {
          const items = await fetchCatalogWithRetry(CATALOG_URL, {
            mode: 'full',
            timeoutMs: CATALOG_FULL_TIMEOUT_MS,
            maxBytes: CATALOG_MAX_BYTES,
            retryDelayMs: CATALOG_FULL_RETRY_DELAY_MS,
          });
          const snap = { at: Date.now(), items };
          cached = snap;
          lastError = null;
          return snap;
        } catch (err) {
          lastError = err instanceof Error ? err.message : 'CrossEx 合约目录不可用';
          throw err;
        }
      })().finally(() => { inFlight = null; });
      pending.catch(() => {});
      inFlight = pending;
    }
    const current = inFlight;
    try {
      const snap = await raceSignal(current, signal);
      return { at: snap.at, items: snap.items, stale: false };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (cached) return { at: cached.at, items: cached.items, stale: true };
      throw err;
    }
  }

  async function loadTargeted(requested: readonly string[], force = false, signal?: AbortSignal): Promise<CatalogSnapshot> {
    const symbolSet = new Set(requested);
    const now = Date.now();
    const sortedSymbols = [...symbolSet].sort();
    const cacheKey = sortedSymbols.join(',');
    const hit = targetedCache.get(cacheKey);
    const freshFull = !force && isFresh(cached, now) ? cached : null;
    const freshTargeted = !force && isFresh(hit, now) ? hit : null;
    if (hit && !freshTargeted && !force) targetedCache.delete(cacheKey);
    if (freshTargeted && (!freshFull || freshTargeted.at >= freshFull.at)) {
      targetedCache.delete(cacheKey);
      targetedCache.set(cacheKey, freshTargeted);
      return freshTargeted;
    }
    if (freshFull) {
      return { at: freshFull.at, items: freshFull.items.filter(item => symbolSet.has(item.symbol)) };
    }
    if (signal?.aborted) throw abortReason(signal);
    let pending = targetedInFlight.get(cacheKey);
    if (!pending) {
      const url = `${CATALOG_URL}?symbols=${sortedSymbols.map(encodeURIComponent).join(',')}`;
      pending = (async () => {
        const items = (await fetchCatalogWithRetry(url, {
          mode: `symbols:${cacheKey}`,
          timeoutMs: CATALOG_TARGETED_TIMEOUT_MS,
          maxBytes: CATALOG_TARGETED_MAX_BYTES,
          retryDelayMs: CATALOG_TARGETED_RETRY_DELAY_MS,
        })).filter(item => symbolSet.has(item.symbol));
        const snap = { at: Date.now(), items };
        setTargetedCache(cacheKey, snap);
        return snap;
      })().finally(() => { targetedInFlight.delete(cacheKey); });
      pending.catch(() => {});
      targetedInFlight.set(cacheKey, pending);
    }
    return await raceSignal(pending, signal);
  }

  async function search(query: CatalogQuery = {}, signal?: AbortSignal): Promise<CatalogResponse> {
    const rawLimit = query.limit;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 80;

    if (query.symbols !== undefined) {
      const requested = [...new Set(query.symbols.filter(s => s.length <= 80 && isValidCrossExSymbol(s)))];
      if (requested.length === 0) {
        return {
          updatedAt: cached?.at ?? Date.now(),
          stale: false,
          error: null,
          totalCrossPerps: cached?.items.length ?? 0,
          totalMatches: 0,
          items: [],
        };
      }
      const snap = await loadTargeted(requested, Boolean(query.refresh), signal);
      return {
        updatedAt: snap.at,
        stale: false,
        error: null,
        totalCrossPerps: cached?.items.length ?? snap.items.length,
        totalMatches: snap.items.length,
        items: snap.items.slice(0, limit),
      };
    }

    const venueFilter = query.venue && query.venue !== 'ALL' ? query.venue : null;
    if (venueFilter && !isMarketSupportedVenue(venueFilter)) {
      return {
        updatedAt: cached?.at ?? Date.now(),
        stale: false,
        error: `${venueFilter} 暂未接入公开盘口行情，暂不支持选择或交易`,
        totalCrossPerps: cached?.items.length ?? 0,
        totalMatches: 0,
        items: [],
      };
    }
    const { at, items, stale } = await loadFull(Boolean(query.refresh), signal);
    const rawQ = (query.q ?? '').trim().toUpperCase();
    const tokens = rawQ ? rawQ.split(/[\s_/:-]+/).filter(Boolean) : [];

    const filtered: CatalogItem[] = [];
    for (const item of items) {
      if (venueFilter && item.venue !== venueFilter) continue;
      if (tokens.length > 0) {
        const haystack = `${item.symbol} ${item.venue} ${item.base} ${item.quote}`;
        if (!tokens.every(tok => haystack.includes(tok))) continue;
      }
      filtered.push(item);
    }

    // 精确匹配 base 放最前
    if (tokens.length === 1) {
      const q = tokens[0];
      filtered.sort((a, b) => {
        const ea = a.base === q ? 0 : a.base.startsWith(q) ? 1 : 2;
        const eb = b.base === q ? 0 : b.base.startsWith(q) ? 1 : 2;
        return ea - eb;
      });
    }

    const totalMatches = filtered.length;
    return {
      updatedAt: at,
      stale,
      error: stale ? lastError : null,
      totalCrossPerps: items.length,
      totalMatches,
      items: filtered.slice(0, limit),
    };
  }

  return { search, peek: () => cached };
}

export type CrossExCatalog = ReturnType<typeof createCatalog>;
