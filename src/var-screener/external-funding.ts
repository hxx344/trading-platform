// Var 标的筛选多所资金费率采集与归并（docs/var-screener.md）：
// 1) 优先零开销复用行情监控永续采集（monitor.perpetual.liveQuotes，最多 11 家交易所）；
// 2) 未开行情监控或永续采集未运行时，仅在页面查看期间按需轮询 Binance / Bybit / Gate / Hyperliquid 批量公开 REST；
// 3) 统一换算为年化小数，并对加密（crypto:）与股票/ETF（equity:）严格命名空间隔离。
import {
  boundedResponseStream,
  createBoundedSignal,
  createHttpGuard,
  formatSanitizedHttpError,
  HttpGuardError,
  parseRetryAfterMs as parseHttpRetryAfterMs,
} from '../core/http-guard.ts';
import { canonicalBase } from '../vendor/asset-identity.mjs';
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';
import { contractFeeMaxAgeMs, resolveTakerFee } from '../vendor/perpetual-fees.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import { isImmutableQuotesSnapshot } from '../monitor/perpetual.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import type {
  ExternalFundingSourceKind,
  ExternalFundingSummary,
  ExternalFundingVenueStatus,
  ExternalVenueFunding,
  VarStatsListing,
} from './model.ts';

export const EXTERNAL_VENUE_META = [
  { id: 'binance', name: 'Binance' },
  { id: 'bybit', name: 'Bybit' },
  { id: 'okx', name: 'OKX' },
  { id: 'bitget', name: 'Bitget' },
  { id: 'gate', name: 'Gate' },
  { id: 'hyperliquid', name: 'Hyperliquid' },
  { id: 'lighter', name: 'Lighter' },
  { id: 'aster', name: 'Aster' },
  { id: 'kraken', name: 'Kraken' },
  { id: 'rh-lighter', name: 'rh-Lighter' },
  { id: 'entropy', name: 'Entropy' },
] as const;

export const FALLBACK_VENUE_IDS = ['binance', 'bybit', 'gate', 'hyperliquid'] as const;
export type FallbackVenueId = typeof FALLBACK_VENUE_IDS[number];

export const EXTERNAL_FUNDING_STALE_MS = 300_000;
export const EXTERNAL_BOOK_STALE_MS = 60_000;
export const EXTERNAL_POLL_MS = 45_000;
export const EXTERNAL_TIMEOUT_MS = 10_000;
export const BINANCE_FUNDING_INFO_TTL_MS = 10 * 60_000;
export const BINANCE_FUNDING_INFO_MAX_STALE_MS = 60 * 60_000;
export const EXTERNAL_COOLDOWN_MS = 60_000;

const MAX_EXTERNAL_BYTES = 4_000_000;
const HOUR_MS = 3_600_000;
const MAX_FUTURE_SKEW_MS = 5_000;

function isTimestampFresh(at: number | null, currentNow: number, maxAgeMs: number): boolean {
  return at !== null && Number.isFinite(at) && currentNow - at <= maxAgeMs && at <= currentNow + MAX_FUTURE_SKEW_MS;
}

export const BINANCE_PREMIUM_INDEX_URL = 'https://fapi.binance.com/fapi/v1/premiumIndex';
export const BINANCE_FUNDING_INFO_URL = 'https://fapi.binance.com/fapi/v1/fundingInfo';
export const BYBIT_LINEAR_TICKERS_URL = 'https://api.bybit.com/v5/market/tickers?category=linear';
export const GATE_USDT_CONTRACTS_URL = 'https://api.gateio.ws/api/v4/futures/usdt/contracts';
export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';

const VENUE_ORDER = new Map<string, number>(EXTERNAL_VENUE_META.map((v, i) => [v.id, i]));
const QUOTE_PRIORITY = new Map<string, number>([
  ['USDT', 5],
  ['USDC', 4],
  ['USD', 3],
  ['USDG', 2],
  ['USD1', 1],
]);

// 与 perpetual-exchanges.mjs 保持一致：资金费率按名义本金计价，1000x/k 缩放不改变单期与年化费率。
const SCALED_BASES = new Set([
  'PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'XEC', 'SATS', 'RATS', 'CAT', 'CHEEMS', 'BABYDOGE',
  'WHY', 'MOG', 'TOSHI', 'NOT', 'BTT', 'DOGS', 'TURBO', 'MUMU', 'NEIRO', 'APU',
]);
const HL_SCALED = new Set(['kPEPE', 'kSHIB', 'kBONK', 'kFLOKI', 'kLUNC', 'kDOGS']);

export interface ExternalFundingQuote {
  exchange: string;
  symbol: string;
  base: string;
  quoteCurrency: string;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  nextFundingAt: number | null;
  nextFundingAtUpdatedAt?: number;
  fundingVenueAt?: number;
  fundingAt?: number | null;
  comparable?: boolean | null;
  assetClass?: string | null;
  delisting?: boolean | null;
  bid?: number | null;
  ask?: number | null;
  bidAskAt?: number | null;
  takerFeeRate?: number | null;
  takerFeeAt?: number | null;
  takerFeeSource?: string | null;
}

export interface ExternalFundingSource {
  running(): boolean;
  quotes(): readonly ExternalFundingQuote[];
  quotesVersion?(): number;
  version?(): number;
}

export interface ExternalFundingSnapshot {
  summary: ExternalFundingSummary;
  byKey: Map<string, ExternalVenueFunding[]>;
}

interface RankedVenueEntry {
  key: string;
  quoteCurrency: string;
  observedAt: number;
  funding: ExternalVenueFunding;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const decimal = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};

const positive = (value: unknown): number | null => {
  const n = decimal(value);
  return n !== null && n > 0 ? n : null;
};

const positiveMs = (value: unknown): number | null => {
  const n = positive(value);
  if (n === null || !Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : null;
};

const SCALED_BASE_RE = /^(1000|10000|100000|1000000|10000000)([A-Z][A-Z0-9]*)$/;
const EMPTY_FEE_OVERRIDES = Object.freeze({});

export function normalizeCryptoBase(rawBase: string, exchange = ''): string {
  const raw = String(rawBase ?? '').trim();
  if (!raw) return '';
  if (exchange === 'hyperliquid' && HL_SCALED.has(raw)) {
    return raw.slice(1).toUpperCase();
  }
  const upper = raw.toUpperCase();
  if (upper.charCodeAt(0) === 49 && upper.length > 4) {
    const match = SCALED_BASE_RE.exec(upper);
    if (match && SCALED_BASES.has(match[2]!)) {
      return match[2]!;
    }
  }
  return canonicalBase(exchange, upper);
}

/** 仅允许加密与股票/ETF 跨所配对，commodity/index/other 不按同名代码瞎猜匹配。 */
export function listingLookupKey(listing: Pick<VarStatsListing, 'symbol' | 'category'>): string | null {
  if (listing.category === 'crypto') {
    const norm = normalizeCryptoBase(listing.symbol);
    return norm ? `crypto:${norm}` : null;
  }
  if (listing.category === 'equity' || listing.category === 'etf') {
    const clean = listing.symbol.trim().toUpperCase();
    return clean ? `equity:${clean}` : null;
  }
  return null;
}

/** 将任意周期的单期资金费率（小数，如 0.0001）统一折算为年化小数（如 0.1095 = 10.95%/年）。 */
export function annualizeFunding(rate: number, intervalHours: number): number | null {
  if (!Number.isFinite(rate) || Math.abs(rate) >= 1) return null;
  if (!Number.isFinite(intervalHours) || intervalHours <= 0 || intervalHours > 168) return null;
  const ann = rate * (8760 / intervalHours);
  if (!Number.isFinite(ann) || Math.abs(ann) >= 100) return null;
  return Math.round(ann * 1_000_000) / 1_000_000;
}

function roundInterval(hours: number): number {
  return Math.round(hours * 1000) / 1000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 计算外所一档买卖点差（bp），买卖价倒挂、非正或异常宽（>500%）时返回 null。 */
export function computeBookSpreadBps(bid: number | null | undefined, ask: number | null | undefined): number | null {
  if (typeof bid !== 'number' || typeof ask !== 'number' || !Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (bid <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  const bps = ((ask - bid) / mid) * 10_000;
  if (!Number.isFinite(bps) || bps < 0 || bps > 50_000) return null;
  return round2(bps);
}

function resolveQuoteTakerFeeBps(quote: ExternalFundingQuote, now: number): number | null {
  const fee = resolveTakerFee(quote, EMPTY_FEE_OVERRIDES, now);
  return fee.percent !== null ? round2(fee.percent * 100) : null;
}

function preferEntry(candidate: RankedVenueEntry, current: RankedVenueEntry | undefined): boolean {
  if (!current) return true;
  const qpNew = QUOTE_PRIORITY.get(candidate.quoteCurrency) ?? 0;
  const qpOld = QUOTE_PRIORITY.get(current.quoteCurrency) ?? 0;
  if (qpNew !== qpOld) return qpNew > qpOld;
  if (candidate.observedAt !== current.observedAt) return candidate.observedAt > current.observedAt;
  return candidate.funding.symbol < current.funding.symbol;
}

function dedupeVenueEntries(entries: readonly RankedVenueEntry[]): Map<string, RankedVenueEntry> {
  const map = new Map<string, RankedVenueEntry>();
  for (const entry of entries) {
    if (preferEntry(entry, map.get(entry.key))) map.set(entry.key, entry);
  }
  return map;
}

function buildByKeyMap(venueMaps: Iterable<ReadonlyMap<string, ExternalVenueFunding>>): Map<string, ExternalVenueFunding[]> {
  const byKey = new Map<string, ExternalVenueFunding[]>();
  for (const map of venueMaps) {
    for (const [key, item] of map) {
      let list = byKey.get(key);
      if (!list) {
        list = [];
        byKey.set(key, list);
      }
      list.push(item);
    }
  }
  for (const list of byKey.values()) {
    if (list.length > 1) {
      list.sort((a, b) => (VENUE_ORDER.get(a.venue) ?? 999) - (VENUE_ORDER.get(b.venue) ?? 999) || a.venue.localeCompare(b.venue));
    }
  }
  return byKey;
}

function monitorQuoteKey(quote: ExternalFundingQuote): string | null {
  if (quote.base.startsWith('EQUITY:')) {
    const sym = quote.base.slice('EQUITY:'.length).trim().toUpperCase();
    return sym ? `equity:${sym}` : null;
  }
  if ((!quote.assetClass || quote.assetClass === 'crypto') && !quote.base.includes(':')) {
    const norm = normalizeCryptoBase(quote.base, quote.exchange);
    return norm ? `crypto:${norm}` : null;
  }
  return null;
}

export function indexMonitorQuotes(quotes: readonly ExternalFundingQuote[], now: number): ExternalFundingSnapshot {
  const perVenue = new Map<string, Map<string, RankedVenueEntry>>();
  const maxAtByVenue = new Map<string, number>();

  for (const quote of quotes) {
    if (!VENUE_ORDER.has(quote.exchange)) continue;
    if (quote.comparable === false || quote.delisting === true) continue;
    if (typeof quote.fundingAt !== 'number' || !Number.isFinite(quote.fundingAt) || quote.fundingAt <= 0) continue;
    if (now - quote.fundingAt > EXTERNAL_FUNDING_STALE_MS || quote.fundingAt > now + 5_000) continue;
    if (quote.fundingRate === null || quote.fundingIntervalHours === null) continue;
    if (now >= fundingRateExpiresAt(quote.fundingAt, quote.fundingIntervalHours, quote.nextFundingAt, quote.nextFundingAtUpdatedAt, quote.fundingVenueAt)) continue;
    const annualized = annualizeFunding(quote.fundingRate, quote.fundingIntervalHours);
    if (annualized === null) continue;
    const key = monitorQuoteKey(quote);
    if (!key) continue;

    let venueMap = perVenue.get(quote.exchange);
    if (!venueMap) {
      venueMap = new Map();
      perVenue.set(quote.exchange, venueMap);
    }
    const nextAt = typeof quote.nextFundingAt === 'number' && Number.isFinite(quote.nextFundingAt) && quote.nextFundingAt > 0
      ? Math.round(quote.nextFundingAt)
      : null;
    const bookFresh = typeof quote.bidAskAt === 'number'
      && Number.isFinite(quote.bidAskAt)
      && quote.bidAskAt > 0
      && now - quote.bidAskAt <= EXTERNAL_BOOK_STALE_MS
      && quote.bidAskAt <= now + 5_000;
    const spreadBps = bookFresh ? computeBookSpreadBps(quote.bid, quote.ask) : null;
    const takerFeeBps = resolveQuoteTakerFeeBps(quote, now);
    const candidate: RankedVenueEntry = {
      key,
      quoteCurrency: quote.quoteCurrency,
      observedAt: quote.fundingAt,
      funding: {
        venue: quote.exchange,
        symbol: quote.symbol,
        annualized,
        rate: quote.fundingRate,
        intervalHours: roundInterval(quote.fundingIntervalHours),
        nextAt,
        ...(spreadBps !== null ? { spreadBps } : {}),
        ...(takerFeeBps !== null ? { takerFeeBps } : {}),
      },
    };
    if (preferEntry(candidate, venueMap.get(key))) {
      venueMap.set(key, candidate);
    }
    const prevAt = maxAtByVenue.get(quote.exchange) ?? 0;
    if (quote.fundingAt > prevAt) maxAtByVenue.set(quote.exchange, quote.fundingAt);
  }

  const byKey = new Map<string, ExternalVenueFunding[]>();
  const venues: ExternalFundingVenueStatus[] = [];
  let updatedAt: number | null = null;

  for (const meta of EXTERNAL_VENUE_META) {
    const entries = perVenue.get(meta.id);
    if (entries && entries.size > 0) {
      for (const [k, v] of entries) {
        let list = byKey.get(k);
        if (!list) {
          list = [];
          byKey.set(k, list);
        }
        list.push(v.funding);
      }
      const venueUpdatedAt = maxAtByVenue.get(meta.id) ?? null;
      if (venueUpdatedAt !== null && (updatedAt === null || venueUpdatedAt > updatedAt)) updatedAt = venueUpdatedAt;
      venues.push({ id: meta.id, name: meta.name, ok: true, count: entries.size, updatedAt: venueUpdatedAt, error: null });
    } else {
      venues.push({ id: meta.id, name: meta.name, ok: false, count: 0, updatedAt: null, error: null });
    }
  }

  return {
    summary: { source: 'monitor', updatedAt, matchedSymbols: 0, venues },
    byKey,
  };
}

export function parseBinanceFundingInfoMap(raw: unknown): Map<string, number> {
  if (!Array.isArray(raw)) throw new Error('Binance fundingInfo 格式无效');
  const map = new Map<string, number>();
  for (const item of raw.slice(0, 5000)) {
    const row = record(item);
    if (!row || typeof row.symbol !== 'string' || !row.symbol) continue;
    const hours = positive(row.fundingIntervalHours);
    if (hours !== null && hours <= 168) map.set(row.symbol, hours);
  }
  return map;
}

export function parseBinanceBulkFunding(
  premiumIndex: unknown,
  fundingInfo: ReadonlyMap<string, number> | null,
  now: number,
): Map<string, ExternalVenueFunding> {
  if (!fundingInfo) throw new Error('Binance 结算周期接口不可用，暂不猜测 8h 周期');
  if (!Array.isArray(premiumIndex)) throw new Error('Binance premiumIndex 格式无效');
  const entries: RankedVenueEntry[] = [];
  for (const item of premiumIndex.slice(0, 5000)) {
    const row = record(item);
    if (!row || typeof row.symbol !== 'string') continue;
    const match = row.symbol.match(/^([A-Z0-9]+)(USDT|USDC)$/);
    if (!match) continue;
    const nextAt = positiveMs(row.nextFundingTime);
    if (nextAt === null) continue;
    if (row.time !== undefined && row.time !== null) {
      const rowTime = positiveMs(row.time);
      if (!isTimestampFresh(rowTime, now, EXTERNAL_FUNDING_STALE_MS)) continue;
    }
    const intervalHours = fundingInfo.get(row.symbol) ?? 8;
    const rate = decimal(row.lastFundingRate);
    if (rate === null) continue;
    const annualized = annualizeFunding(rate, intervalHours);
    if (annualized === null) continue;

    const eqTicker = verifiedEquityTicker('binance', row.symbol);
    const key = eqTicker ? `equity:${eqTicker}` : `crypto:${normalizeCryptoBase(match[1]!, 'binance')}`;
    const observedAt = positiveMs(row.time) ?? now;
    const quoteCurrency = match[2]!;
    const takerFeeBps = eqTicker ? null : (quoteCurrency === 'USDT' ? 5 : quoteCurrency === 'USDC' ? 4 : null);
    entries.push({
      key,
      quoteCurrency,
      observedAt,
      funding: {
        venue: 'binance',
        symbol: row.symbol,
        ...(row.time == null ? {} : { observedAt }),
        annualized,
        rate,
        intervalHours: roundInterval(intervalHours),
        nextAt,
        ...(takerFeeBps !== null ? { takerFeeBps } : {}),
      },
    });
  }
  const deduped = dedupeVenueEntries(entries);
  return new Map([...deduped].map(([k, v]) => [k, v.funding]));
}

function parseBybitBulkFundingWithTime(
  payload: unknown,
  now: number,
  requestStartedAt: number,
): { entries: Map<string, ExternalVenueFunding>; updatedAt: number } {
  const root = record(payload);
  const result = root ? record(root.result) : null;
  if (!root || root.retCode !== 0 || !result || !Array.isArray(result.list)) {
    throw new Error('Bybit 资金费应答格式无效');
  }
  const respTime = root.time !== undefined && root.time !== null ? positiveMs(root.time) : null;
  if (root.time !== undefined && root.time !== null && (respTime === null || respTime > now + MAX_FUTURE_SKEW_MS || now - respTime > EXTERNAL_FUNDING_STALE_MS)) {
    throw new Error('Bybit 资金费应答时间戳陈旧或无效');
  }
  const observedAt = respTime ?? requestStartedAt;
  const entries: RankedVenueEntry[] = [];
  for (const item of result.list.slice(0, 5000)) {
    const row = record(item);
    if (!row || typeof row.symbol !== 'string') continue;
    const match = row.symbol.match(/^([A-Z0-9]+)(USDT|USDC)$/);
    if (!match) continue;
    if (row.fundingRate === undefined || row.fundingRate === null || (typeof row.fundingRate === 'string' && row.fundingRate.trim() === '')) continue;
    const rate = decimal(row.fundingRate);
    const intervalHours = positive(row.fundingIntervalHour);
    if (rate === null || intervalHours === null) continue;
    const annualized = annualizeFunding(rate, intervalHours);
    if (annualized === null) continue;

    const eqTicker = verifiedEquityTicker('bybit', row.symbol);
    if (!eqTicker && /STOCK(?:USDT|USDC)$/.test(row.symbol)) continue;
    const key = eqTicker ? `equity:${eqTicker}` : `crypto:${normalizeCryptoBase(match[1]!, 'bybit')}`;
    const nextAt = positiveMs(row.nextFundingTime);
    const bookFresh = respTime === null || isTimestampFresh(respTime, now, EXTERNAL_BOOK_STALE_MS);
    const spreadBps = bookFresh ? computeBookSpreadBps(decimal(row.bid1Price), decimal(row.ask1Price)) : null;
    entries.push({
      key,
      quoteCurrency: match[2]!,
      observedAt,
      funding: {
        venue: 'bybit',
        symbol: row.symbol,
        annualized,
        rate,
        intervalHours: roundInterval(intervalHours),
        nextAt,
        ...(spreadBps !== null ? { spreadBps } : {}),
      },
    });
  }
  const deduped = dedupeVenueEntries(entries);
  return {
    entries: new Map([...deduped].map(([k, v]) => [k, v.funding])),
    updatedAt: observedAt,
  };
}

export function parseBybitBulkFunding(payload: unknown, now: number): Map<string, ExternalVenueFunding> {
  return parseBybitBulkFundingWithTime(payload, now, now).entries;
}

export function parseGateBulkFunding(payload: unknown, now: number): Map<string, ExternalVenueFunding> {
  if (!Array.isArray(payload)) throw new Error('Gate 合约应答格式无效');
  const entries: RankedVenueEntry[] = [];
  for (const item of payload.slice(0, 5000)) {
    const row = record(item);
    if (!row || row.type !== 'direct' || typeof row.name !== 'string' || !row.name.endsWith('_USDT')) continue;
    if (row.name === 'EDGE_USDT') continue;
    if (row.is_pre_market === true) continue;
    if (row.in_delisting === true) continue;
    if (typeof row.status === 'string' && row.status && row.status !== 'trading') continue;

    const eqTicker = verifiedEquityTicker('gate', row.name);
    if (!eqTicker && typeof row.contract_type === 'string' && row.contract_type !== '' && row.contract_type !== 'crypto') continue;

    const rate = decimal(row.funding_rate);
    const intervalSec = positive(row.funding_interval);
    if (rate === null || intervalSec === null) continue;
    const intervalHours = intervalSec / 3600;
    const annualized = annualizeFunding(rate, intervalHours);
    if (annualized === null) continue;

    const nextSec = positive(row.funding_next_apply);
    const nextAt = nextSec !== null ? Math.round(nextSec * 1000) : null;
    const rawBase = row.name.slice(0, -5);
    const key = eqTicker ? `equity:${eqTicker}` : `crypto:${normalizeCryptoBase(rawBase, 'gate')}`;
    const takerFeeBps = eqTicker ? null : 5;
    entries.push({
      key,
      quoteCurrency: 'USDT',
      observedAt: now,
      funding: {
        venue: 'gate',
        symbol: row.name,
        annualized,
        rate,
        intervalHours: roundInterval(intervalHours),
        nextAt,
        ...(takerFeeBps !== null ? { takerFeeBps } : {}),
      },
    });
  }
  const deduped = dedupeVenueEntries(entries);
  return new Map([...deduped].map(([k, v]) => [k, v.funding]));
}

export function parseHyperliquidBulkFunding(payload: unknown, now: number): Map<string, ExternalVenueFunding> {
  if (!Array.isArray(payload) || payload.length < 2) throw new Error('Hyperliquid 资金费应答格式无效');
  const meta = record(payload[0]);
  const ctxs = Array.isArray(payload[1]) ? payload[1] : null;
  if (!meta || !Array.isArray(meta.universe) || !ctxs) throw new Error('Hyperliquid 资金费应答格式无效');
  if (meta.collateralToken !== undefined && meta.collateralToken !== 0) throw new Error('Hyperliquid 结算资产不是 USDC');

  const nextAt = (Math.floor(now / HOUR_MS) + 1) * HOUR_MS;
  const entries: RankedVenueEntry[] = [];
  const len = Math.min(meta.universe.length, ctxs.length, 5000);
  for (let i = 0; i < len; i++) {
    const u = record(meta.universe[i]);
    const ctx = record(ctxs[i]);
    if (!u || !ctx || typeof u.name !== 'string' || !u.name) continue;
    if (u.isDelisted === true || u.name.includes(':')) continue;
    const rate = decimal(ctx.funding);
    if (rate === null) continue;
    const annualized = annualizeFunding(rate, 1);
    if (annualized === null) continue;
    const norm = normalizeCryptoBase(u.name, 'hyperliquid');
    if (!norm) continue;
    entries.push({
      key: `crypto:${norm}`,
      quoteCurrency: u.name === 'HYPE' || u.name === 'PURR' ? 'USDC' : 'USDT',
      observedAt: now,
      funding: {
        venue: 'hyperliquid',
        symbol: u.name,
        annualized,
        rate,
        intervalHours: 1,
        nextAt,
        takerFeeBps: 4.5,
      },
    });
  }
  const deduped = dedupeVenueEntries(entries);
  return new Map([...deduped].map(([k, v]) => [k, v.funding]));
}

export interface ExternalFundingCollectorOptions {
  source?: () => ExternalFundingSource | null;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
  enableFallback?: boolean;
  onFallbackUpdated?: (at: number) => void;
}

export interface ExternalFundingCollector {
  touch(): void;
  sleep(): void;
  snapshot(): ExternalFundingSnapshot;
  close(): void;
}

interface VenueCacheState {
  entries: Map<string, ExternalVenueFunding>;
  updatedAt: number | null;
  error: string | null;
}

class VenueCooldownError extends Error {
  readonly status: number;
  readonly cooldownMs: number;
  constructor(status: number, cooldownMs: number, message: string) {
    super(message);
    this.status = status;
    this.cooldownMs = cooldownMs;
  }
}

function resolveCooldownMs(response: Response, nowMs: number): number {
  const parsedMs = parseHttpRetryAfterMs(response.headers.get('retry-after'), nowMs, 120_000);
  if (parsedMs !== null) {
    return Math.max(5_000, parsedMs);
  }
  return EXTERNAL_COOLDOWN_MS;
}

function formatVenueFailure(venueName: string, error: unknown): string {
  if (error instanceof HttpGuardError) {
    if (error.code === 'response_too_large') return `${venueName} 响应过大`;
    if (error.code === 'request_timeout' || error.code === 'request_aborted') return `${venueName} 请求超时`;
    return `${venueName} ${formatSanitizedHttpError(error, { maxLen: 160 })}`;
  }
  if (error instanceof ExchangeResponseError) {
    if (error.code === 'response_limit') return `${venueName} 响应过大`;
    if (error.code === 'invalid_data') return `${venueName} 响应不是有效的 JSON`;
    return `${venueName} 读取超时或被中止`;
  }
  if (error instanceof Error) {
    if (/[\u4e00-\u9fff]/.test(error.message)) return error.message;
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return `${venueName} 请求超时`;
  }
  return `${venueName} 公开接口暂不可用`;
}

export function createExternalFundingCollector({
  source,
  fetchImpl = fetch,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
  enableFallback = true,
  onFallbackUpdated,
}: ExternalFundingCollectorOptions = {}): ExternalFundingCollector {
  const closedController = new AbortController();
  const httpGuard = createHttpGuard({
    now,
    cooldownStatuses: [418, 429],
    cooldownByStatus: { 418: EXTERNAL_COOLDOWN_MS, 429: EXTERNAL_COOLDOWN_MS },
    maxCooldownMs: 120_000,
    backoffFactor: 1,
    cooldownJitterRatio: 0,
    defaultTimeoutMs: EXTERNAL_TIMEOUT_MS,
    maxResponseBytes: MAX_EXTERNAL_BYTES,
    signal: closedController.signal,
  });
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let inflightController: AbortController | null = null;
  let polling = false;
  let active = false;
  let lastPollAttemptAt = 0;

  let binanceIntervals: { map: Map<string, number>; fetchedAt: number } | null = null;
  const venueCache = new Map<FallbackVenueId, VenueCacheState>(
    FALLBACK_VENUE_IDS.map(id => [id, { entries: new Map(), updatedAt: null, error: null }]),
  );

  function cancelPollTimer(): void {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function stopFallback(): void {
    active = false;
    cancelPollTimer();
    if (inflightController) {
      inflightController.abort();
      inflightController = null;
    }
  }

  function isMonitorRunning(): boolean {
    try {
      return source?.()?.running() === true;
    } catch {
      return false;
    }
  }

  async function readJson(
    venueId: FallbackVenueId,
    venueName: string,
    url: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await fetchImpl(url, { ...init, signal });
    if (response.status === 418 || response.status === 429) {
      const at = now();
      const waitMs = resolveCooldownMs(response, at);
      const appliedMs = httpGuard.recordCooldown(venueId, response.status, {
        floorMs: waitMs,
        retryAfterMs: waitMs,
        at,
      });
      await response.body?.cancel().catch(() => {});
      throw new VenueCooldownError(
        response.status,
        appliedMs,
        `${venueName} 接口限流（${response.status}），${Math.round(appliedMs / 1_000)} 秒后重试`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        response.status === 451
          ? `${venueName} 公开接口返回 451（地域受限）`
          : `${venueName} 公开接口返回 ${response.status}`,
      );
    }
    const bounded = boundedResponseStream(response, MAX_EXTERNAL_BYTES);
    return readJsonResponse(bounded, { maxBytes: MAX_EXTERNAL_BYTES, signal });
  }

  async function pollOneVenue(venueId: FallbackVenueId, batchSignal: AbortSignal): Promise<void> {
    const currentNow = now();
    const state = venueCache.get(venueId)!;
    const venueName = EXTERNAL_VENUE_META.find(v => v.id === venueId)?.name ?? venueId;
    if (httpGuard.checkBlocked(venueId, { at: currentNow })) return;

    const reqSignal = createBoundedSignal([closedController.signal, batchSignal], EXTERNAL_TIMEOUT_MS);
    try {
      if (venueId === 'binance') {
        const needInfo = !binanceIntervals || currentNow - binanceIntervals.fetchedAt >= BINANCE_FUNDING_INFO_TTL_MS;
        const [premiumRes, infoRes] = await Promise.allSettled([
          readJson(venueId, 'Binance', BINANCE_PREMIUM_INDEX_URL, { headers: { accept: 'application/json' } }, reqSignal),
          needInfo
            ? readJson(venueId, 'Binance', BINANCE_FUNDING_INFO_URL, { headers: { accept: 'application/json' } }, reqSignal)
            : Promise.resolve(null),
        ]);
        if (batchSignal.aborted || closedController.signal.aborted) return;

        // 同 IP 限流任一接口返回 418/429 时统一按限流冷却处理。
        if (infoRes.status === 'rejected' && infoRes.reason instanceof VenueCooldownError) throw infoRes.reason;
        // 先保留已成功拉到的 fundingInfo（即使本轮 premiumIndex 临时失败），避免下次重复消耗权重。
        if (needInfo && infoRes.status === 'fulfilled' && infoRes.value !== null) {
          try {
            binanceIntervals = { map: parseBinanceFundingInfoMap(infoRes.value), fetchedAt: now() };
          } catch (infoErr) {
            if (premiumRes.status === 'rejected') throw premiumRes.reason;
            throw infoErr;
          }
        }
        if (premiumRes.status === 'rejected') throw premiumRes.reason;

        if (needInfo && infoRes.status === 'rejected') {
          const hasFreshCache = binanceIntervals !== null && now() - binanceIntervals.fetchedAt <= BINANCE_FUNDING_INFO_MAX_STALE_MS;
          if (!hasFreshCache) {
            throw new Error('Binance 结算周期接口不可用，暂不猜测 8h 周期');
          }
        }
        const activeIntervals = binanceIntervals && now() - binanceIntervals.fetchedAt <= BINANCE_FUNDING_INFO_MAX_STALE_MS
          ? binanceIntervals.map
          : null;
        const okAt = now();
        const parsed = parseBinanceBulkFunding(premiumRes.value, activeIntervals, okAt);
        httpGuard.noteSuccess(venueId, okAt);
        state.entries = parsed;
        state.updatedAt = currentNow;
        state.error = null;
        return;
      }

      if (venueId === 'bybit') {
        const raw = await readJson(venueId, 'Bybit', BYBIT_LINEAR_TICKERS_URL, { headers: { accept: 'application/json' } }, reqSignal);
        if (batchSignal.aborted || closedController.signal.aborted) return;
        const okAt = now();
        const parsed = parseBybitBulkFundingWithTime(raw, okAt, currentNow);
        httpGuard.noteSuccess(venueId, okAt);
        state.entries = parsed.entries;
        state.updatedAt = parsed.updatedAt;
        state.error = null;
        return;
      }

      if (venueId === 'gate') {
        const raw = await readJson(venueId, 'Gate', GATE_USDT_CONTRACTS_URL, { headers: { accept: 'application/json' } }, reqSignal);
        if (batchSignal.aborted || closedController.signal.aborted) return;
        const okAt = now();
        const parsed = parseGateBulkFunding(raw, okAt);
        httpGuard.noteSuccess(venueId, okAt);
        state.entries = parsed;
        state.updatedAt = currentNow;
        state.error = null;
        return;
      }

      const raw = await readJson(
        venueId,
        'Hyperliquid',
        HYPERLIQUID_INFO_URL,
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
        },
        reqSignal,
      );
      if (batchSignal.aborted || closedController.signal.aborted) return;
      const okAt = now();
      const parsed = parseHyperliquidBulkFunding(raw, okAt);
      httpGuard.noteSuccess(venueId, okAt);
      state.entries = parsed;
      state.updatedAt = currentNow;
      state.error = null;
    } catch (error) {
      if (batchSignal.aborted || closedController.signal.aborted) return;
      if (error instanceof VenueCooldownError) {
        state.error = error.message;
        log(`Var 标的筛选外所资金费：${error.message}`);
        return;
      }
      state.error = formatVenueFailure(venueName, error);
    }
  }

  function scheduleNextPoll(delayMs = EXTERNAL_POLL_MS): void {
    cancelPollTimer();
    if (closedController.signal.aborted || !active || !enableFallback || isMonitorRunning()) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (!closedController.signal.aborted && active && !isMonitorRunning()) {
        void pollAll();
      }
    }, Math.max(0, delayMs));
    pollTimer.unref?.();
  }

  async function pollAll(): Promise<void> {
    if (closedController.signal.aborted || !active || !enableFallback || polling || isMonitorRunning()) return;
    polling = true;
    lastPollAttemptAt = now();
    const batch = new AbortController();
    inflightController = batch;
    try {
      await Promise.allSettled(FALLBACK_VENUE_IDS.map(id => pollOneVenue(id, batch.signal)));
      // The synchronous history callback below calls snapshot() and must see this batch, even on a warm cache.
      cachedFallback = null;
      if (!batch.signal.aborted && !closedController.signal.aborted && !isMonitorRunning()) {
        const at = now();
        let anyUpdated = false;
        for (const state of venueCache.values()) {
          if (isTimestampFresh(state.updatedAt, at, EXTERNAL_FUNDING_STALE_MS) && state.entries.size > 0) {
            anyUpdated = true;
            break;
          }
        }
        if (anyUpdated) {
          try {
            onFallbackUpdated?.(at);
          } catch (err) {
            log(`Var 标的筛选外所历史回调异常：${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    } finally {
      if (inflightController === batch) inflightController = null;
      polling = false;
      fallbackRevision++;
      cachedFallback = null;
      if (!closedController.signal.aborted && active && !isMonitorRunning()) {
        const elapsed = Math.max(0, now() - lastPollAttemptAt);
        scheduleNextPoll(Math.max(1_000, EXTERNAL_POLL_MS - elapsed));
      }
    }
  }

  let fallbackRevision = 0;
  let cachedMonitor: {
    version: number | null;
    quotesRef: readonly ExternalFundingQuote[] | null;
    builtAt: number;
    validUntil: number;
    snapshot: ExternalFundingSnapshot;
  } | null = null;
  let cachedFallback: {
    rev: number;
    builtAt: number;
    validUntil: number;
    snapshot: ExternalFundingSnapshot;
  } | null = null;

  function computeMonitorValidUntil(quotes: readonly ExternalFundingQuote[], currentNow: number): number {
    let validUntil = Infinity;
    const bound = (edge: number) => { if (edge >= currentNow && edge < validUntil) validUntil = edge; };
    for (const q of quotes) {
      if (typeof q.fundingAt === 'number' && Number.isFinite(q.fundingAt)) {
          bound(fundingRateExpiresAt(q.fundingAt, q.fundingIntervalHours, q.nextFundingAt, q.nextFundingAtUpdatedAt, q.fundingVenueAt) - 1);
        if (q.fundingAt <= currentNow + MAX_FUTURE_SKEW_MS && currentNow - q.fundingAt <= EXTERNAL_FUNDING_STALE_MS) {
          bound(q.fundingAt + EXTERNAL_FUNDING_STALE_MS);
        } else if (q.fundingAt > currentNow + MAX_FUTURE_SKEW_MS) {
          bound(q.fundingAt - MAX_FUTURE_SKEW_MS - 1);
        }
      }
      if (typeof q.bidAskAt === 'number' && Number.isFinite(q.bidAskAt)) {
        if (q.bidAskAt <= currentNow + MAX_FUTURE_SKEW_MS && currentNow - q.bidAskAt <= EXTERNAL_BOOK_STALE_MS) {
          bound(q.bidAskAt + EXTERNAL_BOOK_STALE_MS);
        } else if (q.bidAskAt > currentNow + MAX_FUTURE_SKEW_MS) {
          bound(q.bidAskAt - MAX_FUTURE_SKEW_MS - 1);
        }
      }
      if (typeof q.takerFeeAt === 'number' && Number.isFinite(q.takerFeeAt)) {
        if (q.takerFeeAt <= currentNow + MAX_FUTURE_SKEW_MS && currentNow - q.takerFeeAt <= contractFeeMaxAgeMs) {
          bound(q.takerFeeAt + contractFeeMaxAgeMs);
        }
      }
    }
    return validUntil;
  }

  function hasFreshFallbackData(currentNow: number): boolean {
    for (const state of venueCache.values()) {
      if (isTimestampFresh(state.updatedAt, currentNow, EXTERNAL_FUNDING_STALE_MS)) return true;
      if (state.error !== null) return true;
    }
    return false;
  }

  return {
    touch(): void {
      if (closedController.signal.aborted) return;
      if (isMonitorRunning()) {
        stopFallback();
        return;
      }
      if (!enableFallback) return;
      const wasActive = active;
      active = true;
      const currentNow = now();
      const due = !wasActive
        || lastPollAttemptAt === 0
        || currentNow < lastPollAttemptAt
        || currentNow - lastPollAttemptAt >= EXTERNAL_POLL_MS
        || !hasFreshFallbackData(currentNow);
      if (due && !polling) {
        cancelPollTimer();
        void pollAll();
      } else if (!polling && pollTimer === undefined) {
        const remaining = Math.max(0, EXTERNAL_POLL_MS - (currentNow - lastPollAttemptAt));
        scheduleNextPoll(remaining);
      }
    },

    sleep(): void {
      stopFallback();
    },

    snapshot(): ExternalFundingSnapshot {
      const src = (() => {
        try { return source?.() ?? null; }
        catch { return null; }
      })();
      const currentNow = now();
      if (src?.running()) {
        stopFallback();
        const verFn = src.quotesVersion ?? src.version;
        if (typeof verFn === 'function') {
          const ver = verFn();
          if (
            cachedMonitor
            && cachedMonitor.version === ver
            && currentNow >= cachedMonitor.builtAt
            && currentNow <= cachedMonitor.validUntil
          ) {
            return cachedMonitor.snapshot;
          }
          const quotes = src.quotes();
          const snapshot = indexMonitorQuotes(quotes, currentNow);
          const validUntil = computeMonitorValidUntil(quotes, currentNow);
          cachedMonitor = { version: ver, quotesRef: quotes, builtAt: currentNow, validUntil, snapshot };
          return snapshot;
        }
        const quotes = src.quotes();
        if (
          isImmutableQuotesSnapshot(quotes)
          && cachedMonitor
          && cachedMonitor.quotesRef === quotes
          && currentNow >= cachedMonitor.builtAt
          && currentNow <= cachedMonitor.validUntil
        ) {
          return cachedMonitor.snapshot;
        }
        const snapshot = indexMonitorQuotes(quotes, currentNow);
        if (isImmutableQuotesSnapshot(quotes)) {
          const validUntil = computeMonitorValidUntil(quotes, currentNow);
          cachedMonitor = { version: null, quotesRef: quotes, builtAt: currentNow, validUntil, snapshot };
        } else {
          cachedMonitor = null;
        }
        return snapshot;
      }
      cachedMonitor = null;

      if (
        cachedFallback
        && cachedFallback.rev === fallbackRevision
        && currentNow >= cachedFallback.builtAt
        && currentNow <= cachedFallback.validUntil
      ) {
        return cachedFallback.snapshot;
      }

      const freshMaps: Map<string, ExternalVenueFunding>[] = [];
      const venues: ExternalFundingVenueStatus[] = [];
      let updatedAt: number | null = null;
      let anyAttempted = active || lastPollAttemptAt > 0;
      let fbValidUntil = Infinity;
      const boundFb = (edge: number) => { if (edge >= currentNow && edge < fbValidUntil) fbValidUntil = edge; };

      for (const meta of EXTERNAL_VENUE_META) {
        const state = venueCache.get(meta.id as FallbackVenueId);
        if (!state) {
          venues.push({ id: meta.id, name: meta.name, ok: false, count: 0, updatedAt: null, error: null });
          continue;
        }
        const fresh = isTimestampFresh(state.updatedAt, currentNow, EXTERNAL_FUNDING_STALE_MS);
        const bookFresh = isTimestampFresh(state.updatedAt, currentNow, EXTERNAL_BOOK_STALE_MS);
        if (state.updatedAt !== null && Number.isFinite(state.updatedAt)) {
          if (fresh) boundFb(state.updatedAt + EXTERNAL_FUNDING_STALE_MS);
          else if (state.updatedAt > currentNow + MAX_FUTURE_SKEW_MS) boundFb(state.updatedAt - MAX_FUTURE_SKEW_MS - 1);
          if (bookFresh) boundFb(state.updatedAt + EXTERNAL_BOOK_STALE_MS);
        }
        if (fresh) {
          anyAttempted = true;
          // A recent batch may contain a nearly expired contract. A stale book only strips the spread.
          const visible = new Map<string, ExternalVenueFunding>();
          for (const [k, item] of state.entries) {
            const source = item.observedAt ?? state.updatedAt!;
            const end = fundingRateExpiresAt(source, item.intervalHours, item.nextAt);
            if (source > currentNow + MAX_FUTURE_SKEW_MS) boundFb(source - MAX_FUTURE_SKEW_MS - 1);
            if (!isTimestampFresh(source, currentNow, EXTERNAL_FUNDING_STALE_MS) || currentNow >= end) continue;
            boundFb(Math.min(end - 1, source + EXTERNAL_FUNDING_STALE_MS));
            if (!bookFresh && item.spreadBps !== undefined) {
              const { spreadBps: _dropped, ...rest } = item;
              visible.set(k, rest);
            } else visible.set(k, item);
          }
          freshMaps.push(visible);
          if (updatedAt === null || state.updatedAt! > updatedAt) updatedAt = state.updatedAt;
          venues.push({
            id: meta.id,
            name: meta.name,
            ok: state.error === null,
            count: visible.size,
            updatedAt: state.updatedAt,
            error: state.error,
          });
        } else {
          if (state.error !== null) anyAttempted = true;
          venues.push({
            id: meta.id,
            name: meta.name,
            ok: false,
            count: 0,
            updatedAt: state.updatedAt,
            error: state.error,
          });
        }
      }

      const sourceKind: ExternalFundingSourceKind = enableFallback && anyAttempted ? 'public_rest' : 'idle';
      const fallbackSnap: ExternalFundingSnapshot = {
        summary: { source: sourceKind, updatedAt, matchedSymbols: 0, venues },
        byKey: buildByKeyMap(freshMaps),
      };
      cachedFallback = { rev: fallbackRevision, builtAt: currentNow, validUntil: fbValidUntil, snapshot: fallbackSnap };
      return fallbackSnap;
    },

    close(): void {
      closedController.abort();
      stopFallback();
    },
  };
}
