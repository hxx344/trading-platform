// CrossEx 公共合约目录缓存（12,896 条全量过滤为 9 所永续 live 合约，标注 supportCross 全仓/逐仓，10 分钟 TTL，singleflight）。
// 严禁挂入 GET /api/crossex/state 主体轮询，仅通过 GET /api/crossex/catalog 按需搜索。
import { readJsonResponse } from '../vendor/response.mjs';
import { isHyperliquidTag, isMarketSupportedVenue, parseSymbolInfo, supportsQuote } from './pair.ts';
import { isPairSelectionVenue, isTradingVenue, UNSUPPORTED_HYPERLIQUID_PAIR, type CatalogItem, type CatalogResponse, type Venue } from './types.ts';

const CATALOG_URL = 'https://api.gateio.ws/api/v4/crossex/rule/symbols';
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_TIMEOUT_MS = 12_000;
const CATALOG_MAX_BYTES = 24 * 1024 * 1024;
const PINNED_BASES = ['KORU', 'EWY', 'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'SOXL', 'SOXS', 'TQQQ', 'SQQQ', 'TSLA', 'NVDA'];
const PINNED_RANK = new Map(PINNED_BASES.map((base, idx) => [base, idx]));

const isTrue = (v: unknown) => v === true || v === 'true';
const strOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

export function filterCatalogRows(raw: unknown): CatalogItem[] {
  if (!Array.isArray(raw)) throw new Error('CrossEx 合约目录格式无效');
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
    } else if (parsed.venue !== 'LIGHTER' && isTradingVenue(parsed.venue) && (!maxLimit || !maxMarket)) continue;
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
      supportRpi: parsed.venue !== 'LIGHTER' && isTrue(row.support_rpi),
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
  forPairSelection?: boolean;
  q?: string;
  venue?: Venue | 'ALL';
  limit?: number;
  refresh?: boolean;
}

export function createCatalog(fetchImpl: typeof fetch = fetch) {
  let cached: { at: number; items: CatalogItem[] } | null = null;
  let inFlight: Promise<{ at: number; items: CatalogItem[] }> | null = null;
  let lastError: string | null = null;

  async function load(force = false): Promise<{ at: number; items: CatalogItem[]; stale: boolean }> {
    const now = Date.now();
    if (!force && cached && now >= cached.at && now - cached.at < CATALOG_TTL_MS) {
      return { at: cached.at, items: cached.items, stale: false };
    }
    if (!inFlight) {
      inFlight = (async () => {
        const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
        const res = await fetchImpl(CATALOG_URL, {
          redirect: 'error',
          cache: 'no-store',
          signal,
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          throw new Error(`CrossEx 合约目录请求失败（HTTP ${res.status}）`);
        }
        const data = await readJsonResponse(res, {
          maxBytes: CATALOG_MAX_BYTES,
          signal,
          reviver: (_key, value, context) => typeof value === 'number' ? context?.source ?? value : value,
        });
        const items = filterCatalogRows(data);
        const snap = { at: Date.now(), items };
        cached = snap;
        lastError = null;
        return snap;
      })().finally(() => { inFlight = null; });
    }
    try {
      const snap = await inFlight;
      return { at: snap.at, items: snap.items, stale: false };
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'CrossEx 合约目录不可用';
      if (cached) return { at: cached.at, items: cached.items, stale: true };
      throw err;
    }
  }

  async function search(query: CatalogQuery = {}): Promise<CatalogResponse> {
    const venueFilter = query.venue && query.venue !== 'ALL' ? query.venue : null;
    const eligible = query.forPairSelection ? isPairSelectionVenue : isMarketSupportedVenue;
    if (venueFilter && !eligible(venueFilter)) {
      return {
        updatedAt: cached?.at ?? Date.now(),
        stale: false,
        error: venueFilter === 'HYPERLIQUID' ? UNSUPPORTED_HYPERLIQUID_PAIR : `${venueFilter} 暂未接入公开盘口行情，暂不支持选择或交易`,
        totalCrossPerps: cached?.items.filter(item => eligible(item.venue)).length ?? 0,
        totalMatches: 0,
        items: [],
      };
    }
    const { at, items, stale } = await load(Boolean(query.refresh));
    const rawQ = (query.q ?? '').trim().toUpperCase();
    const tokens = rawQ ? rawQ.split(/[\s_/:-]+/).filter(Boolean) : [];
    const rawLimit = query.limit;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 80;

    const filtered: CatalogItem[] = [];
    let totalCrossPerps = 0;
    for (const item of items) {
      if (!eligible(item.venue)) continue;
      totalCrossPerps++;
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
      totalCrossPerps,
      totalMatches,
      items: filtered.slice(0, limit),
    };
  }

  return { search, peek: () => cached };
}

export type CrossExCatalog = ReturnType<typeof createCatalog>;
