// STRC 永续合约对照行情采集（docs/apyx.md）：
// 1) 优先零开销复用行情监控永续采集（monitor.perpetual.liveQuotes），覆盖 Binance / Hyperliquid / Lighter 等多所；
// 2) 未启行情监控或监控中尚无新鲜 STRC 报价时，降级读取 Binance 公开 premiumIndex + fundingInfo（缓存 10 分钟、容忍 1 小时旧值）；
// 3) 若 Binance 公开接口不可用/超时/451 受限，继续只读兜底 Hyperliquid HIP-3 xyz 盘（POST /info metaAndAssetCtxs, dex:"xyz" -> xyz:STRC，1h 资金费）；
// 4) 拒绝臆测资金费周期：Binance 缺少 STRCUSDT 的 fundingInfo 周期时将年化费率置为 null；Hyperliquid 兜底仅用于只读监控与理论 CR 估算。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { BINANCE_FAPI_BASE } from './contracts.ts';
import { ratioAndPct, roundNum, type StrcComparisonMetrics, type StrcRefSource, type StrcVenueQuote } from './model.ts';
import type { FetchImpl } from './rpc.ts';

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';

export interface StrcPerpetualQuoteInput {
  exchange: string;
  symbol: string;
  base: string;
  displayBase?: string | null;
  rawBase?: string | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  last: number | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  receivedAt: number;
  bidAskAt?: number | null;
  markAt?: number | null;
  fundingAt?: number | null;
  delisting?: boolean | null;
}

const BOOK_STALE_MS = 60_000;
const FUNDING_STALE_MS = 300_000;
const MAX_FUTURE_MS = 30_000;
const BINANCE_TIMEOUT_MS = 8_000;
const MAX_BINANCE_BYTES = 2 * 1024 * 1024;
const FUNDING_INFO_TTL_MS = 10 * 60_000;
const FUNDING_INFO_MAX_STALE_MS = 60 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const GEO_BLOCK_COOLDOWN_MS = 10 * 60_000;
const ERROR_COOLDOWN_MS = 30_000;

const VENUE_PRIORITY = new Map<string, number>([
  ['binance', 0],
  ['hyperliquid', 1],
  ['lighter', 2],
  ['okx', 3],
  ['bybit', 4],
  ['gate', 5],
  ['bitget', 6],
]);

const KLINE_MS = 60_000;

/** 1 分钟 K 线内取离目标时刻更近的一端：前半分钟用开盘价，后半分钟用收盘价。 */
function klinePriceAt(atMs: number, start: number, open: number | null, close: number | null): number | null {
  return atMs - start < KLINE_MS / 2 ? (open ?? close) : (close ?? open);
}

export interface StrcReferencePrice {
  price: number;
  at: number;
  source: StrcRefSource;
}

export interface StrcFetchOutcome {
  ok: boolean;
  comparison: StrcComparisonMetrics;
  error: string | null;
  detail: string;
}

export interface ApyxStrcClient {
  fetchComparison(oraclePrice: number | null, signal?: AbortSignal): Promise<StrcFetchOutcome>;
  /** 读取指定历史时刻的 STRC 永续价（1 分钟 K 线：Binance 为标记价，Hyperliquid 为成交价），preferVenue 为 hyperliquid 时先读 Hyperliquid，否则先读 Binance；取不到返回 null。 */
  fetchPriceAt?(atMs: number, preferVenue: string | null, signal?: AbortSignal): Promise<StrcReferencePrice | null>;
}

export interface ApyxStrcOptions {
  perpetualQuotes?: () => readonly StrcPerpetualQuoteInput[];
  binanceBaseUrl?: string;
  hyperliquidInfoUrl?: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
  timeoutMs?: number;
}

function isStrcQuote(q: StrcPerpetualQuoteInput): boolean {
  if (q.delisting === true) return false;
  const candidates = [q.base, q.displayBase, q.rawBase].map(s => (typeof s === 'string' ? s.trim().toUpperCase() : ''));
  if (candidates.some(c => c === 'STRC' || c === 'XYZ:STRC')) return true;
  const sym = typeof q.symbol === 'string' ? q.symbol.trim().toUpperCase() : '';
  return /^(?:XYZ:)?STRC(?:[-_/]?(?:USDT|USDC|USD|PERP))?$/.test(sym);
}

function finitePos(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function finiteDecimal(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function annualizeFunding(rate: number | null, intervalHours: number | null): number | null {
  if (rate === null || intervalHours === null || !Number.isFinite(rate) || Math.abs(rate) >= 1) return null;
  if (!Number.isFinite(intervalHours) || intervalHours <= 0 || intervalHours > 168) return null;
  return roundNum(rate * (24 / intervalHours) * 365, 5);
}

function extractMonitorVenues(quotes: readonly StrcPerpetualQuoteInput[], t: number): StrcVenueQuote[] {
  const byVenue = new Map<string, StrcVenueQuote>();
  for (const q of quotes) {
    if (!isStrcQuote(q)) continue;
    const bid = finitePos(q.bid);
    const ask = finitePos(q.ask);
    const markVal = finitePos(q.mark);
    const mark = markVal ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null) ?? finitePos(q.last);
    if (mark === null) continue;
    const priceAt = markVal !== null
      ? (q.markAt ?? q.receivedAt)
      : (bid !== null && ask !== null ? (q.bidAskAt ?? q.receivedAt) : q.receivedAt);
    if (typeof priceAt !== 'number' || !Number.isFinite(priceAt) || t - priceAt > BOOK_STALE_MS || priceAt > t + MAX_FUTURE_MS) continue;
    const spreadBps = bid !== null && ask !== null && ask >= bid
      ? roundNum(((ask - bid) / ((ask + bid) / 2)) * 10_000, 1)
      : null;

    const fundingAt = q.fundingAt ?? q.receivedAt;
    const fundingFresh = typeof fundingAt === 'number' && Number.isFinite(fundingAt) && t - fundingAt <= FUNDING_STALE_MS && fundingAt <= t + MAX_FUTURE_MS;
    const intervalHours = fundingFresh ? finitePos(q.fundingIntervalHours) : null;
    const fundingAnnualized = fundingFresh ? annualizeFunding(finiteDecimal(q.fundingRate), intervalHours) : null;

    const venue = String(q.exchange || '').toLowerCase();
    if (!venue) continue;
    const entry: StrcVenueQuote = {
      venue,
      symbol: q.symbol,
      markPrice: roundNum(mark, 4),
      bid: roundNum(bid, 4),
      ask: roundNum(ask, 4),
      spreadBps,
      fundingAnnualized,
      fundingIntervalHours: intervalHours,
      fundingUpdatedAt: fundingFresh ? fundingAt : null,
      updatedAt: priceAt,
    };
    const prev = byVenue.get(venue);
    if (!prev || (entry.updatedAt ?? 0) > (prev.updatedAt ?? 0)) {
      byVenue.set(venue, entry);
    }
  }
  return [...byVenue.values()].sort((a, b) => {
    const pa = VENUE_PRIORITY.get(a.venue) ?? 99;
    const pb = VENUE_PRIORITY.get(b.venue) ?? 99;
    if (pa !== pb) return pa - pb;
    return a.venue.localeCompare(b.venue);
  });
}

function buildComparison(
  source: StrcComparisonMetrics['source'],
  venues: StrcVenueQuote[],
  oraclePrice: number | null,
): StrcComparisonMetrics {
  const primary = venues.find(v => v.markPrice !== null) ?? null;
  const markPrice = primary?.markPrice ?? null;
  return {
    source,
    primaryVenue: primary?.venue ?? null,
    markPrice,
    fundingAnnualized: primary?.fundingAnnualized ?? null,
    oraclePrice,
    perpVsOraclePct: ratioAndPct(markPrice, oraclePrice).pct,
    venues,
  };
}

export function createApyxStrcClient(options: ApyxStrcOptions = {}): ApyxStrcClient {
  const perpetualQuotes = options.perpetualQuotes;
  const baseUrl = (options.binanceBaseUrl ?? BINANCE_FAPI_BASE).replace(/\/+$/, '');
  const hlInfoUrl = options.hyperliquidInfoUrl ?? HYPERLIQUID_INFO_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? BINANCE_TIMEOUT_MS;

  let binanceCooldownUntil = 0;
  let binanceCooldownReason: string | null = null;
  let hlCooldownUntil = 0;
  let hlCooldownReason: string | null = null;
  let fundingInfoCache: { intervals: Map<string, number>; fetchedAt: number } | null = null;

  async function fetchHyperliquidFallback(
    oraclePrice: number | null,
    binanceErr: string,
    signal?: AbortSignal,
  ): Promise<StrcFetchOutcome> {
    const t = now();
    if (t < hlCooldownUntil) {
      const msg = `${binanceErr}；Hyperliquid 兜底冷却中（${hlCooldownReason ?? '暂不可用'}）`;
      return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
    }
    const reqSignal = anySignal([signal], timeoutMs);
    try {
      const response = await fetchImpl(hlInfoUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'metaAndAssetCtxs', dex: 'xyz' }),
        redirect: 'error',
        signal: reqSignal,
      });
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        hlCooldownUntil = now() + (response.status === 429 ? RATE_LIMIT_COOLDOWN_MS : ERROR_COOLDOWN_MS);
        hlCooldownReason = `Hyperliquid 返回 HTTP ${response.status}`;
        const msg = `${binanceErr}；${hlCooldownReason}`;
        return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
      }
      const data = await readJsonResponse(response, { maxBytes: MAX_BINANCE_BYTES, signal: reqSignal });
      if (!Array.isArray(data) || data.length < 2) {
        hlCooldownUntil = now() + ERROR_COOLDOWN_MS;
        hlCooldownReason = 'Hyperliquid metaAndAssetCtxs 结构无效';
        const msg = `${binanceErr}；${hlCooldownReason}`;
        return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
      }
      const meta = data[0] as { universe?: unknown } | null;
      const ctxs = data[1];
      if (!meta || !Array.isArray(meta.universe) || !Array.isArray(ctxs)) {
        hlCooldownUntil = now() + ERROR_COOLDOWN_MS;
        hlCooldownReason = 'Hyperliquid 合约目录结构无效';
        const msg = `${binanceErr}；${hlCooldownReason}`;
        return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
      }
      const idx = meta.universe.findIndex(item => {
        if (!item || typeof item !== 'object') return false;
        const name = String((item as { name?: unknown }).name ?? '').trim().toUpperCase();
        return name === 'XYZ:STRC' || name === 'STRC';
      });
      if (idx < 0 || idx >= ctxs.length) {
        hlCooldownUntil = now() + ERROR_COOLDOWN_MS;
        hlCooldownReason = 'Hyperliquid xyz 盘未找到 STRC 合约';
        const msg = `${binanceErr}；${hlCooldownReason}`;
        return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
      }
      const ctx = ctxs[idx] as { markPx?: unknown; midPx?: unknown; funding?: unknown } | null;
      const markPrice = finitePos(ctx?.markPx) ?? finitePos(ctx?.midPx);
      if (markPrice === null) {
        hlCooldownUntil = now() + ERROR_COOLDOWN_MS;
        hlCooldownReason = 'Hyperliquid xyz:STRC 未返回有效价格';
        const msg = `${binanceErr}；${hlCooldownReason}`;
        return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
      }
      const rate1h = finiteDecimal(ctx?.funding);
      const fundingAnnualized = annualizeFunding(rate1h, 1);
      hlCooldownUntil = 0;
      hlCooldownReason = null;
      const rawName = String((meta.universe[idx] as { name?: unknown }).name ?? 'xyz:STRC');
      const fetchedAt = now();
      const venue: StrcVenueQuote = {
        venue: 'hyperliquid',
        symbol: rawName,
        markPrice: roundNum(markPrice, 4),
        bid: null,
        ask: null,
        spreadBps: null,
        fundingAnnualized,
        fundingIntervalHours: 1,
        fundingUpdatedAt: fundingAnnualized !== null ? fetchedAt : null,
        updatedAt: fetchedAt,
      };
      return {
        ok: true,
        comparison: buildComparison('hyperliquid_public', [venue], oraclePrice),
        error: null,
        detail: 'Hyperliquid 公开兜底（xyz:STRC）',
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      hlCooldownUntil = now() + ERROR_COOLDOWN_MS;
      hlCooldownReason = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
        ? 'Hyperliquid 公开接口超时'
        : 'Hyperliquid 公开接口暂不可用';
      const msg = `${binanceErr}；${hlCooldownReason}`;
      return { ok: false, comparison: buildComparison('none', [], oraclePrice), error: msg, detail: msg };
    }
  }

  async function resolveBinanceIntervalHours(symbol: string, signal?: AbortSignal): Promise<number | null> {
    const t = now();
    if (fundingInfoCache && t - fundingInfoCache.fetchedAt <= FUNDING_INFO_TTL_MS) {
      return fundingInfoCache.intervals.get(symbol) ?? null;
    }
    const reqSignal = anySignal([signal], timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}/fapi/v1/fundingInfo`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: reqSignal,
      });
      if (response.ok) {
        const rows = await readJsonResponse(response, { maxBytes: MAX_BINANCE_BYTES, signal: reqSignal });
        if (Array.isArray(rows)) {
          const intervals = new Map<string, number>();
          for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const rec = row as { symbol?: unknown; fundingIntervalHours?: unknown };
            const hours = finitePos(rec.fundingIntervalHours);
            if (typeof rec.symbol === 'string' && hours !== null && hours <= 168) {
              intervals.set(rec.symbol.toUpperCase(), hours);
            }
          }
          fundingInfoCache = { intervals, fetchedAt: now() };
          return intervals.get(symbol) ?? null;
        }
      } else {
        try { await response.body?.cancel(); } catch { /* ignore */ }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (fundingInfoCache && now() - fundingInfoCache.fetchedAt <= FUNDING_INFO_MAX_STALE_MS) {
      return fundingInfoCache.intervals.get(symbol) ?? null;
    }
    return null;
  }

  async function binanceKlineAt(atMs: number, signal?: AbortSignal): Promise<StrcReferencePrice | null> {
    if (now() < binanceCooldownUntil) return null;
    const start = Math.floor(atMs / KLINE_MS) * KLINE_MS;
    const reqSignal = anySignal([signal], timeoutMs);
    const response = await fetchImpl(`${baseUrl}/fapi/v1/markPriceKlines?symbol=STRCUSDT&interval=1m&startTime=${start}&limit=1`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: reqSignal,
    });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      if (response.status === 451) {
        binanceCooldownUntil = now() + GEO_BLOCK_COOLDOWN_MS;
        binanceCooldownReason = 'Binance 公共接口受地区限制（HTTP 451）';
      } else if (response.status === 418 || response.status === 429) {
        binanceCooldownUntil = now() + RATE_LIMIT_COOLDOWN_MS;
        binanceCooldownReason = `Binance 公共接口限流（HTTP ${response.status}）`;
      }
      return null;
    }
    const rows = await readJsonResponse(response, { maxBytes: MAX_BINANCE_BYTES, signal: reqSignal });
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!Array.isArray(row) || Number(row[0]) !== start) return null;
    const price = klinePriceAt(atMs, start, finitePos(row[1]), finitePos(row[4]));
    return price === null ? null : { price: roundNum(price, 4)!, at: atMs, source: 'binance_kline' };
  }

  async function hyperliquidKlineAt(atMs: number, signal?: AbortSignal): Promise<StrcReferencePrice | null> {
    if (now() < hlCooldownUntil) return null;
    const start = Math.floor(atMs / KLINE_MS) * KLINE_MS;
    const reqSignal = anySignal([signal], timeoutMs);
    const response = await fetchImpl(hlInfoUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:STRC', interval: '1m', startTime: start, endTime: start + KLINE_MS - 1 } }),
      redirect: 'error',
      signal: reqSignal,
    });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return null;
    }
    const rows = await readJsonResponse(response, { maxBytes: MAX_BINANCE_BYTES, signal: reqSignal });
    if (!Array.isArray(rows)) return null;
    const row = rows.find(item => item && typeof item === 'object' && Number((item as { t?: unknown }).t) === start) as { o?: unknown; c?: unknown } | undefined;
    if (!row) return null;
    const price = klinePriceAt(atMs, start, finitePos(row.o), finitePos(row.c));
    return price === null ? null : { price: roundNum(price, 4)!, at: atMs, source: 'hyperliquid_kline' };
  }

  return {
    async fetchPriceAt(atMs: number, preferVenue: string | null, signal?: AbortSignal): Promise<StrcReferencePrice | null> {
      if (!Number.isFinite(atMs) || atMs <= 0 || atMs > now() + MAX_FUTURE_MS) return null;
      const order = preferVenue === 'hyperliquid' ? [hyperliquidKlineAt, binanceKlineAt] : [binanceKlineAt, hyperliquidKlineAt];
      for (const read of order) {
        try {
          const hit = await read(atMs, signal);
          if (hit) return hit;
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }
      return null;
    },

    async fetchComparison(oraclePrice: number | null, signal?: AbortSignal): Promise<StrcFetchOutcome> {
      const t = now();
      if (perpetualQuotes) {
        try {
          const quotes = perpetualQuotes();
          const venues = extractMonitorVenues(quotes, t);
          if (venues.length > 0) {
            return {
              ok: true,
              comparison: buildComparison('monitor', venues, oraclePrice),
              error: null,
              detail: `复用行情监控 ${venues.length} 所`,
            };
          }
        } catch { /* fall through to Binance public */ }
      }

      if (t < binanceCooldownUntil) {
        return fetchHyperliquidFallback(oraclePrice, binanceCooldownReason ?? 'Binance STRC 接口冷却中', signal);
      }

      const reqSignal = anySignal([signal], timeoutMs);
      try {
        const response = await fetchImpl(`${baseUrl}/fapi/v1/premiumIndex?symbol=STRCUSDT`, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: reqSignal,
        });
        if (!response.ok) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          if (response.status === 451) {
            binanceCooldownUntil = now() + GEO_BLOCK_COOLDOWN_MS;
            binanceCooldownReason = 'Binance 公共接口受地区限制（HTTP 451）';
          } else if (response.status === 418 || response.status === 429) {
            const retryRaw = Number(response.headers.get('retry-after') ?? '');
            const cd = Number.isFinite(retryRaw) && retryRaw > 0
              ? Math.min(120_000, Math.max(10_000, retryRaw * 1_000))
              : RATE_LIMIT_COOLDOWN_MS;
            binanceCooldownUntil = now() + cd;
            binanceCooldownReason = `Binance 公共接口限流（HTTP ${response.status}）`;
          } else {
            binanceCooldownUntil = now() + ERROR_COOLDOWN_MS;
            binanceCooldownReason = `Binance 公共接口返回 HTTP ${response.status}`;
          }
          return fetchHyperliquidFallback(oraclePrice, binanceCooldownReason, signal);
        }

        const data = await readJsonResponse(response, { maxBytes: MAX_BINANCE_BYTES, signal: reqSignal }) as {
          symbol?: unknown;
          markPrice?: unknown;
          lastFundingRate?: unknown;
          time?: unknown;
        };
        const markPrice = finitePos(data?.markPrice);
        if (markPrice === null) {
          return fetchHyperliquidFallback(oraclePrice, 'Binance STRCUSDT 未返回有效标记价', signal);
        }
        const rawTime = finitePos(data?.time);
        const checkNow = now();
        if (rawTime === null || rawTime < checkNow - BOOK_STALE_MS || rawTime > checkNow + MAX_FUTURE_MS) {
          const reason = rawTime === null
            ? 'Binance STRCUSDT 缺少有效时间戳'
            : rawTime < checkNow - BOOK_STALE_MS
              ? `Binance STRCUSDT 报价陈旧（滞后 ${Math.round((checkNow - rawTime) / 1_000)}s）`
              : `Binance STRCUSDT 报价时间超前（超前 ${Math.round((rawTime - checkNow) / 1_000)}s）`;
          binanceCooldownUntil = checkNow + ERROR_COOLDOWN_MS;
          binanceCooldownReason = reason;
          return fetchHyperliquidFallback(oraclePrice, reason, signal);
        }
        const rate = finiteDecimal(data?.lastFundingRate);
        const intervalHours = await resolveBinanceIntervalHours('STRCUSDT', signal);
        const fundingAnnualized = annualizeFunding(rate, intervalHours);
        const updatedAt = rawTime;

        binanceCooldownUntil = 0;
        binanceCooldownReason = null;

        const venue: StrcVenueQuote = {
          venue: 'binance',
          symbol: 'STRCUSDT',
          markPrice: roundNum(markPrice, 4),
          bid: null,
          ask: null,
          spreadBps: null,
          fundingAnnualized,
          fundingIntervalHours: intervalHours,
          fundingUpdatedAt: fundingAnnualized !== null ? updatedAt : null,
          updatedAt,
        };
        return {
          ok: true,
          comparison: buildComparison('binance_public', [venue], oraclePrice),
          error: null,
          detail: intervalHours !== null ? 'Binance 公开兜底' : 'Binance 公开兜底（缺资费周期）',
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        binanceCooldownUntil = now() + ERROR_COOLDOWN_MS;
        let msg = 'Binance 公开接口暂不可用';
        if (error instanceof ExchangeResponseError) msg = 'Binance 响应异常';
        else if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) msg = 'Binance 公开接口超时';
        binanceCooldownReason = msg;
        return fetchHyperliquidFallback(oraclePrice, msg, signal);
      }
    },
  };
}
