// Dual-exchange details reader for native cross-exchange spreads:
// compares bid/ask, bid-ask spread, CEX L2 orderbook depth + slippage VWAP vs Variational 3-tier OLP quotes,
// funding rate & annualized gap, contract specs, and bound account positions.
import { anySignal } from '../any-signal.mjs';
import type { VenueConnector } from '../connector.ts';
import {
  VENUES, VENUE_NAMES, VENUE_SETTLE_ASSET, exactKeys, oneOf, reject, type AccountBinding, type Instrument, type SettleAsset, type Venue,
} from '../contracts.ts';
import { add, cmp, decimal, fromUnits, isZero, mul, sub, units } from '../decimal.ts';
import { exchange, type FetchLike } from '../live/http.ts';
import { hyperliquidCoinOf, type HyperliquidMarket } from '../live/hyperliquid-market.ts';
import { BINANCE_PEPE, PEPE_SIZE, perPepe } from '../live/pepe-units.ts';
import { variationalProbeQty } from '../live/variational.ts';
import { ShapeError, amount, describe, list, record } from '../live/values.ts';
import type { VariationalSession } from '../monitor/variational-session.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import { resolveTakerFee, type TakerFee } from '../vendor/perpetual-fees.ts';
import {
  VAR_STATS_V2_URL, parseVarStatsWithQuotes, type VarListingQuotes, type VarQuoteTier, type VarStatsListing,
} from '../vendor/variational-stats.ts';
import {
  VARIATIONAL_USER_AGENT, requestVariational, type VariationalFetcher,
} from '../vendor/variational-market.mjs';
import { isDynamicNativeSymbol, knownEquityTickerOf, nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol, verifiedEquityBase } from '../live/native-symbols.ts';

export interface DepthLevel {
  price: string;
  quantity: string;
  notionalUsd: string;
}

export interface DepthImpactEstimate {
  label: string;
  targetNotionalUsd: string | null;
  targetQuantity: string | null;
  buyVwap: string | null;
  buyImpactBps: number | null;
  buyFilledNotionalUsd: string | null;
  buyFilledQuantity: string | null;
  buySufficient: boolean;
  sellVwap: string | null;
  sellImpactBps: number | null;
  sellFilledNotionalUsd: string | null;
  sellFilledQuantity: string | null;
  sellSufficient: boolean;
}

export interface LegFundingDetail {
  observedAt?: number | null;
  rate: number | null;
  intervalHours: number | null;
  rate8h: number | null;
  annualized: number | null;
  nextAt: number | null;
  source: 'monitor' | 'rest' | 'stats' | null;
}

export interface LegSpecDetail {
  /** Only the executable instrument directory supplies these limits. */
  catalogVersion?: string;
  minNotional?: string;
  maxMarketQuantity?: string;
  settleAsset: SettleAsset;
  contractSize: string | null;
  quantityStep: string | null;
  minQuantity: string | null;
  maxQuantity: string | null;
  tickSize: string | null;
}

export interface LegPositionDetail {
  side: 'long' | 'short';
  quantity: string;
  /** Present when hedge-mode holds both long and short legs on the same contract (P2-5). */
  longQuantity?: string;
  shortQuantity?: string;
}

export type LegPositionStatus = 'ok' | 'unbound' | 'unavailable' | 'error';

export interface VarOlpTierDetail {
  tier: 'base' | '1k' | '100k';
  label: string;
  bid: string;
  ask: string;
  mid: string;
  spreadBps: number;
}

export interface VarIndicativeDetail {
  bid: string;
  ask: string;
  mid: string;
  spreadBps: number;
  markPrice: string;
  qty: string;
  receivedAt: number;
  qtyLimits: {
    minQuantity: string;
    maxQuantity: string;
    quantityStep: string;
  } | null;
}

export interface NativeLegDetail {
  takerFee?: TakerFee;
  side: 'long' | 'short';
  venue: Venue;
  venueName: string;
  venueSymbol: string;
  settleAsset: SettleAsset;
  bound: boolean;
  bid: string | null;
  ask: string | null;
  mid: string | null;
  markPrice: string | null;
  indexPrice: string | null;
  bidAskDiff: string | null;
  bidAskPct: number | null;
  bidAskBps: number | null;
  quoteTime: number | null;
  quoteSource: string | null;
  quoteStale: boolean;
  depthKind: 'clob' | 'olp_tiers';
  topBids: DepthLevel[];
  topAsks: DepthLevel[];
  bidDepth5Usd: string | null;
  askDepth5Usd: string | null;
  bidDepth10Usd: string | null;
  askDepth10Usd: string | null;
  impacts: DepthImpactEstimate[];
  olpTiers?: VarOlpTierDetail[];
  indicative?: VarIndicativeDetail | null;
  authRequired?: boolean;
  varMarket?: {
    marketStatus: 'open' | 'closed' | 'unknown';
    totalOiUsd: number | null;
    longOiUsd: number | null;
    shortOiUsd: number | null;
    volume24hUsd: number | null;
    quoteUpdatedAt: number | null;
  };
  funding: LegFundingDetail;
  spec: LegSpecDetail;
  position: LegPositionDetail | null;
  positionStatus: LegPositionStatus;
  assetClass?: 'crypto' | 'equity' | null;
  warnings: string[];
}

export interface NativePairDetailSummary {
  openSpreadPct: string | null;
  openSpreadBps: number | null;
  closeSpreadPct: string | null;
  closeSpreadBps: number | null;
  midSpreadPct: string | null;
  midSpreadBps: number | null;
  execOpenSpreadPct: string | null;
  execOpenSpreadBps: number | null;
  combinedBidAskBps: number | null;
  funding: {
    longRate8h: number | null;
    shortRate8h: number | null;
    net8h: number | null;
    longAnnualized: number | null;
    shortAnnualized: number | null;
    netAnnualized: number | null;
    direction: 'earn' | 'pay' | 'flat' | null;
  };
  crossSettlement: boolean;
  settlementNote: string;
}

export interface NativeSpreadDetails {
  fetchedAt: number;
  symbol: string;
  base: string;
  quantity: string | null;
  longVenue: Venue;
  shortVenue: Venue;
  long: NativeLegDetail;
  short: NativeLegDetail;
  pair: NativePairDetailSummary;
}

export interface PerpetualQuoteSnapshot {
  assetClass?: string | null;
  identitySource?: string | null;
  identityVerified?: boolean | null;
  takerFeeRate?: number | null;
  takerFeeSource?: string | null;
  takerFeeAt?: number | null;
  exchange: string;
  symbol: string;
  base: string;
  quoteCurrency: string;
  multiplier?: number;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  equityIndex?: number | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  nextFundingAt: number | null;
  receivedAt: number;
  bidAskAt?: number;
  markAt?: number;
  fundingAt?: number;
  contractKind?: 'linear' | 'quanto';
}

/** 非三家主 CEX 与非 Var/主盘 Hyperliquid 的公开行情读取：合约名用原生合约名（如 BTCUSDT），价格与数量是十进制字符串。 */
export type ExternalMarketVenue = 'aster' | 'bitget' | 'gate' | 'lighter' | 'rh-lighter' | 'hl-xyz';
export const EXTERNAL_MARKET_VENUES: readonly ExternalMarketVenue[] = ['aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'];
export const isExternalMarketVenue = (venue: Venue): venue is ExternalMarketVenue => (EXTERNAL_MARKET_VENUES as readonly string[]).includes(venue);

export interface NativeVenueMarket {
  contract(symbol: string, signal: AbortSignal, maxAgeMs?: number): Promise<{
    markPrice: string | null; indexPrice: string | null;
    fundingRate: string | null; fundingIntervalHours: number | null; nextFundingAt: number | null;
    fundingAt?: number;
  }>;
  book(symbol: string, signal: AbortSignal): Promise<{
    bids: readonly { price: string; quantity: string }[];
    asks: readonly { price: string; quantity: string }[];
    sourceTime: number | null;
    rawSourceTime?: number | null;
  }>;
}

export interface NativeSpreadDetailsDeps {
  fetchImpl?: FetchLike;
  variationalFetch: VariationalFetcher;
  variationalSession: Pick<VariationalSession, 'tradingCredentials'>;
  /** Hyperliquid 的公开行情读取（盘口、标记价、资金费）；不给时 Hyperliquid 腿只有合约规格与持仓。 */
  hyperliquidMarket?: Pick<HyperliquidMarket, 'contract' | 'book'>;
  venueMarkets?: Partial<Record<ExternalMarketVenue, NativeVenueMarket>>;
  connectors: ReadonlyMap<Venue, VenueConnector> | readonly VenueConnector[];
  accounts: () => readonly AccountBinding[];
  perpetualQuotes?: () => readonly PerpetualQuoteSnapshot[];
  varScreenerDetail?: (base: string) => VarListingDetail | null;
  now?: () => number;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 8_000;
const VAR_STALE_MS = 10 * 60_000;
const CEX_STALE_MS = 30_000;
const MONITOR_FUNDING_MAX_AGE_MS = 120_000;
const MONITOR_FUNDING_MAX_FUTURE_MS = 5_000;

function isFreshMonitorFunding(monitor: PerpetualQuoteSnapshot | null | undefined, at: number): monitor is PerpetualQuoteSnapshot {
  if (!monitor) return false;
  const ts = monitor.fundingAt ?? monitor.receivedAt;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return false;
  const age = at - ts;
  return age >= -MONITOR_FUNDING_MAX_FUTURE_MS && age <= MONITOR_FUNDING_MAX_AGE_MS;
}
const VAR_STATS_TTL_MS = 30_000;
const VAR_FUNDING_TTL_MS = 15_000;
const BINANCE_FUNDING_INFO_TTL_MS = 600_000;
const BYBIT_INFO_TTL_MS = 600_000;
const OKX_INFO_TTL_MS = 600_000;
const INSTRUMENT_TTL_MS = 30_000;
const ACCOUNT_POS_TTL_MS = 5_000;
const PUBLIC_BOOK_CACHE_TTL_MS = 300;
const DEPTH_NOTIONAL_BUCKETS = [
  { label: '$1k', usd: 1_000 },
  { label: '$10k', usd: 10_000 },
  { label: '$100k', usd: 100_000 },
] as const;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function formatPriceNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 100) return value.toFixed(4).replace(/\.?0+$/, '');
  if (value >= 1) return value.toFixed(6).replace(/\.?0+$/, '');
  return value.toFixed(10).replace(/\.?0+$/, '') || '0';
}

function formatUsd2(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

function formatQtyText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  return value >= 1000
    ? (Math.round(value * 100) / 100).toString()
    : value >= 1
      ? value.toFixed(4).replace(/\.?0+$/, '')
      : value.toFixed(8).replace(/\.?0+$/, '') || '0';
}

export function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveNum(value: unknown): number | null {
  const n = finiteNumber(value);
  return n !== null && n > 0 ? n : null;
}

export function normalizeTimestampMs(value: unknown): number | null {
  const n = finiteNumber(value);
  if (n !== null && n > 0) {
    return n < 10_000_000_000 ? Math.round(n * 1_000) : Math.round(n);
  }
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim())) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function computeSpreadPairStats(bid: string | null, ask: string | null): { mid: string | null; diff: string | null; pct: number | null; bps: number | null } {
  if (!bid || !ask) return { mid: null, diff: null, pct: null, bps: null };
  try {
    const b = units(bid), a = units(ask);
    if (b <= 0n || a < b) return { mid: null, diff: null, pct: null, bps: null };
    const midStr = fromUnits((b + a) / 2n);
    const diffStr = sub(ask, bid);
    const bidNum = Number(bid), askNum = Number(ask), midNum = (bidNum + askNum) / 2;
    if (!Number.isFinite(midNum) || midNum <= 0) return { mid: midStr, diff: diffStr, pct: null, bps: null };
    const ratio = (askNum - bidNum) / midNum;
    return { mid: midStr, diff: diffStr, pct: round4(ratio * 100), bps: round4(ratio * 10_000) };
  } catch {
    return { mid: null, diff: null, pct: null, bps: null };
  }
}

function walkDepthByNotional(levels: readonly { priceNum: number; qtyNum: number }[], targetUsd: number, refBestPrice: number, isBuy: boolean) {
  let remUsd = targetUsd;
  let totalUsd = 0;
  let totalQty = 0;
  for (const level of levels) {
    if (remUsd <= 1e-8) break;
    const lvlUsd = level.priceNum * level.qtyNum;
    if (!(lvlUsd > 0)) continue;
    const takeUsd = Math.min(remUsd, lvlUsd);
    totalUsd += takeUsd;
    totalQty += takeUsd / level.priceNum;
    remUsd -= takeUsd;
  }
  if (totalQty <= 0) {
    return { vwap: null, impactBps: null, filledUsd: null, filledQty: null, sufficient: false };
  }
  const vwapNum = totalUsd / totalQty;
  const rawBps = refBestPrice > 0
    ? (isBuy ? ((vwapNum - refBestPrice) / refBestPrice) * 10_000 : ((refBestPrice - vwapNum) / refBestPrice) * 10_000)
    : 0;
  return {
    vwap: formatPriceNumber(vwapNum),
    impactBps: round4(Math.abs(rawBps) < 1e-6 ? 0 : rawBps),
    filledUsd: formatUsd2(totalUsd),
    filledQty: formatQtyText(totalQty),
    sufficient: remUsd <= 1e-4,
  };
}

function walkDepthByQuantity(levels: readonly { priceNum: number; qtyNum: number }[], targetQty: number, refBestPrice: number, isBuy: boolean) {
  let remQty = targetQty;
  let totalUsd = 0;
  let totalQty = 0;
  for (const level of levels) {
    if (remQty <= 1e-10) break;
    const takeQty = Math.min(remQty, level.qtyNum);
    if (!(takeQty > 0)) continue;
    totalQty += takeQty;
    totalUsd += takeQty * level.priceNum;
    remQty -= takeQty;
  }
  if (totalQty <= 0) {
    return { vwap: null, impactBps: null, filledUsd: null, filledQty: null, sufficient: false };
  }
  const vwapNum = totalUsd / totalQty;
  const rawBps = refBestPrice > 0
    ? (isBuy ? ((vwapNum - refBestPrice) / refBestPrice) * 10_000 : ((refBestPrice - vwapNum) / refBestPrice) * 10_000)
    : 0;
  return {
    vwap: formatPriceNumber(vwapNum),
    impactBps: round4(Math.abs(rawBps) < 1e-6 ? 0 : rawBps),
    filledUsd: formatUsd2(totalUsd),
    filledQty: formatQtyText(totalQty),
    sufficient: remQty <= 1e-7,
  };
}

interface ParsedBookLevel {
  price: string;
  quantity: string;
  notionalUsd: string;
  priceNum: number;
  qtyNum: number;
}

function parseBookSide(rawLevels: unknown, contractSize: string, descending: boolean, scaledPrice = false): ParsedBookLevel[] {
  if (!Array.isArray(rawLevels)) return [];
  const parsed: ParsedBookLevel[] = [];
  for (const item of rawLevels.slice(0, 50)) {
    if (!Array.isArray(item) || item.length < 2) continue;
    let priceStr: string;
    let rawQtyStr: string;
    try {
      priceStr = amount(item[0], '盘口价格', 'positive');
      if (scaledPrice) priceStr = perPepe(priceStr);
      rawQtyStr = amount(item[1], '盘口数量', 'positive');
    } catch {
      continue;
    }
    const baseQty = contractSize === '1' ? rawQtyStr : mul(rawQtyStr, contractSize);
    const priceNum = Number(priceStr), qtyNum = Number(baseQty);
    if (!Number.isFinite(priceNum) || !Number.isFinite(qtyNum) || priceNum <= 0 || qtyNum <= 0) continue;
    parsed.push({
      price: priceStr,
      quantity: baseQty,
      notionalUsd: mul(priceStr, baseQty),
      priceNum,
      qtyNum,
    });
  }
  parsed.sort((a, b) => descending ? b.priceNum - a.priceNum : a.priceNum - b.priceNum);
  return parsed;
}

function sumDepthUsd(levels: readonly ParsedBookLevel[], count: number): string | null {
  if (levels.length === 0) return null;
  let total = '0';
  for (const level of levels.slice(0, count)) {
    total = add(total, level.notionalUsd);
  }
  return total;
}

export function fundingNumbers(rate: number | null, intervalHours: number | null): { rate: number | null; intervalHours: number | null; rate8h: number | null; annualized: number | null } {
  if (rate === null || !Number.isFinite(rate) || Math.abs(rate) > 1 || intervalHours === null || !Number.isFinite(intervalHours) || intervalHours <= 0 || intervalHours > 24) {
    return { rate: null, intervalHours, rate8h: null, annualized: null };
  }
  return {
    rate,
    intervalHours,
    rate8h: rate * (8 / intervalHours),
    annualized: rate * (8760 / intervalHours),
  };
}

function buildOlpTier(tier: 'base' | '1k' | '100k', label: string, raw: VarQuoteTier | null): VarOlpTierDetail | null {
  if (!raw) return null;
  const stats = computeSpreadPairStats(raw.bid, raw.ask);
  return {
    tier,
    label,
    bid: raw.bid,
    ask: raw.ask,
    mid: stats.mid ?? raw.bid,
    spreadBps: raw.spreadBps,
  };
}

function normalizeQuery(input: unknown): { symbol: string; base: string; longVenue: Venue; shortVenue: Venue; quantity: string | null } {
  const row = exactKeys(input, ['symbol', 'longVenue', 'shortVenue'], ['quantity']);
  if (typeof row.symbol !== 'string') return reject('symbol', '合约代码缺失');
  const normalized = normalizeNativeSymbol(row.symbol);
  if (!normalized || !isDynamicNativeSymbol(normalized)) return reject('symbol', '合约代码无效，须为 1:1 加密或股票/ETF 线性永续合约');
  const symbol: string = normalized;
  const base = nativeBaseOf(symbol);
  if (!base) return reject('symbol', '合约代码无效，须为 1:1 加密或股票/ETF 线性永续合约');
  const longVenue = oneOf(row.longVenue, VENUES, '做多交易所');
  const shortVenue = oneOf(row.shortVenue, VENUES, '做空交易所');
  if (longVenue === shortVenue) return reject('same_venue', '多空两腿须选择不同交易所');
  let quantity: string | null = null;
  if (row.quantity !== undefined && row.quantity !== null && row.quantity !== '') {
    if (typeof row.quantity !== 'string') return reject('quantity', '查询数量格式无效');
    try {
      const clean = decimal(row.quantity.trim(), 'positive');
      if (isZero(clean)) throw new Error();
      quantity = clean;
    } catch {
      return reject('quantity', '查询数量须为大于 0 的十进制数字');
    }
  }
  return { symbol, base, longVenue, shortVenue, quantity };
}

export function createNativeSpreadDetails(deps: NativeSpreadDetailsDeps) {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const connectorMap: ReadonlyMap<Venue, VenueConnector> = Array.isArray(deps.connectors)
    ? new Map(deps.connectors.map(connector => [connector.venue, connector]))
    : deps.connectors as ReadonlyMap<Venue, VenueConnector>;

  let binanceFundingInfoCache: { map: Map<string, number>; expiresAt: number } | null = null;
  let binanceFundingInfoReading: Promise<void> | null = null;
  const BINANCE_FUNDING_INFO_RETRY_MS = 30_000;
  const bybitInfoCache = new Map<string, { fundingIntervalHours: number | null; spec: Partial<LegSpecDetail>; expiresAt: number }>();
  const bybitInfoInFlight = new Map<string, Promise<{ fundingIntervalHours: number | null; spec: Partial<LegSpecDetail>; expiresAt: number }>>();
  const okxInfoCache = new Map<string, { contractSize: string; spec: Partial<LegSpecDetail>; expiresAt: number }>();
  const okxInfoInFlight = new Map<string, Promise<{ contractSize: string; spec: Partial<LegSpecDetail>; expiresAt: number }>>();
  const instrumentCache = new Map<string, { instrument: Instrument; expiresAt: number }>();
  const instrumentInFlight = new Map<string, Promise<Instrument>>();
  const positionCache = new Map<string, { position: LegPositionDetail | null; dualSide: boolean; expiresAt: number }>();
  const varFundingCache = new Map<string, { funding: LegFundingDetail; expiresAt: number }>();
  const varFundingInFlight = new Map<string, Promise<LegFundingDetail | null>>();
  let varStatsCache: { listings: Map<string, VarStatsListing>; quotes: Map<string, VarListingQuotes>; fetchedAt: number; expiresAt: number } | null = null;
  let varStatsInFlight: Promise<void> | null = null;

  function pruneTimedCache<V extends { expiresAt: number }>(cache: Map<string, V>, nowMs: number, maxEntries = 256): void {
    if (cache.size <= maxEntries) return;
    for (const [k, v] of cache) {
      if (nowMs >= v.expiresAt) cache.delete(k);
    }
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  async function publicJson(url: string, signal: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
    const reply = await exchange(fetchImpl, timeoutMs, {
      url,
      method: 'GET',
      maxBytes,
      headers: { Accept: 'application/json', 'User-Agent': VARIATIONAL_USER_AGENT },
    }, { signal: anySignal([signal], timeoutMs) });
    if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
    return reply.data;
  }

  async function getInstrumentCached(venue: Venue, symbol: string, signal: AbortSignal, warnings?: string[]): Promise<Instrument | null> {
    if (signal.aborted) return null;
    const key = `${venue}:${symbol}`;
    const time = now();
    const hit = instrumentCache.get(key);
    if (hit && time < hit.expiresAt) return hit.instrument;
    const connector = connectorMap.get(venue);
    if (!connector) return null;
    if (venue === 'variational' && connector.available?.() === false) return null;
    let flight = instrumentInFlight.get(key);
    if (!flight) {
      const own = anySignal([], timeoutMs);
      flight = connector.instrument(symbol, { signal: own })
        .then(inst => {
          instrumentCache.set(key, { instrument: inst, expiresAt: now() + INSTRUMENT_TTL_MS });
          return inst;
        })
        .finally(() => { instrumentInFlight.delete(key); });
      instrumentInFlight.set(key, flight);
    }
    try {
      return await raceAbort(flight, signal);
    } catch (error) {
      if (warnings && !signal.aborted) {
        warnings.push(`${VENUE_NAMES[venue]} 合约核验未通过：${describe(error)}`);
      }
      return null;
    }
  }

  async function getPositionCached(
    venue: Venue,
    binding: AccountBinding | undefined,
    symbol: string,
    signal: AbortSignal,
    warnings: string[],
  ): Promise<{ position: LegPositionDetail | null; status: LegPositionStatus; dualSide?: boolean }> {
    if (!binding) return { position: null, status: 'unbound' };
    const connector = connectorMap.get(venue);
    if (!connector || connector.available?.() === false) return { position: null, status: 'unavailable' };
    const key = `${venue}:${binding.accountId}:${binding.credentialVersion}:${symbol}`;
    const time = now();
    const hit = positionCache.get(key);
    if (hit && time < hit.expiresAt) return { position: hit.position, status: 'ok', dualSide: hit.dualSide };
    try {
      const snapshot = await connector.account(binding, [symbol], { signal: anySignal([signal], timeoutMs) });
      const matching = snapshot.positions.filter(p => p.symbol === symbol);
      let position: LegPositionDetail | null = null;
      let dualSide = false;
      if (matching.length === 1) {
        position = { side: matching[0]!.side, quantity: matching[0]!.quantity };
      } else if (matching.length > 1) {
        let longQty = '0';
        let shortQty = '0';
        for (const row of matching) {
          if (row.side === 'long') longQty = add(longQty, row.quantity);
          else shortQty = add(shortQty, row.quantity);
        }
        const hasLong = !isZero(longQty);
        const hasShort = !isZero(shortQty);
        if (hasLong && hasShort) {
          dualSide = true;
          const net = sub(longQty, shortQty);
          if (isZero(net)) {
            // Hedge-mode equal long & short must NOT collapse to null/empty (P2-5).
            position = { side: 'long', quantity: '0', longQuantity: longQty, shortQuantity: shortQty };
          } else {
            position = cmp(net, '0') > 0
              ? { side: 'long', quantity: net, longQuantity: longQty, shortQuantity: shortQty }
              : { side: 'short', quantity: sub('0', net), longQuantity: longQty, shortQuantity: shortQty };
          }
        } else if (hasLong) {
          position = { side: 'long', quantity: longQty };
        } else if (hasShort) {
          position = { side: 'short', quantity: shortQty };
        }
      }
      positionCache.set(key, { position, dualSide, expiresAt: now() + ACCOUNT_POS_TTL_MS });
      return { position, status: 'ok', dualSide };
    } catch (error) {
      warnings.push(`${VENUE_NAMES[venue]} 持仓读取失败：${describe(error)}`);
      return { position: null, status: 'error' };
    }
  }

  function monitorQuoteOf(venue: Venue, venueSymbol: string, base: string): PerpetualQuoteSnapshot | null {
    const list = deps.perpetualQuotes?.();
    if (!list) return null;
    for (const q of list) {
      if (q.exchange !== venue) continue;
      if (venue === 'binance' && venueSymbol === BINANCE_PEPE) {
        if (q.symbol === venueSymbol && q.base === base && q.multiplier === 1000 && q.quoteCurrency === 'USDT' && q.contractKind !== 'quanto') return q;
        continue;
      }
      if (q.symbol === venueSymbol || (q.base === base && q.quoteCurrency === 'USDT' && (q.multiplier ?? 1) === 1 && q.contractKind !== 'quanto')) {
        return q;
      }
    }
    return null;
  }

  function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise<T>((resolve, rejectPromise) => {
      const onAbort = () => rejectPromise(new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); rejectPromise(error); },
      );
    });
  }

  async function binanceFundingInterval(symbol: string, signal: AbortSignal): Promise<number | null> {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!binanceFundingInfoCache || now() >= binanceFundingInfoCache.expiresAt) {
      binanceFundingInfoReading ??= (async () => {
        const own = anySignal([], timeoutMs);
        try {
          const reply = await exchange(fetchImpl, timeoutMs, {
            url: 'https://fapi.binance.com/fapi/v1/fundingInfo',
            method: 'GET',
            maxBytes: 2 * 1024 * 1024,
            headers: { Accept: 'application/json', 'User-Agent': VARIATIONAL_USER_AGENT },
          }, { signal: own });
          if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
          const data = reply.data;
          if (!Array.isArray(data)) throw new ShapeError('Binance fundingInfo 格式无效');
          const map = new Map<string, number>();
          for (const item of data) {
            const row = item && typeof item === 'object' ? item as Record<string, unknown> : null;
            if (!row || typeof row.symbol !== 'string') continue;
            const hours = finiteNumber(row.fundingIntervalHours);
            if (hours !== null && Number.isInteger(hours) && hours >= 1 && hours <= 24) map.set(row.symbol, hours);
          }
          binanceFundingInfoCache = { map, expiresAt: now() + BINANCE_FUNDING_INFO_TTL_MS };
        } catch (error) {
          const aborted = own.aborted || (error instanceof Error && error.name === 'AbortError');
          if (aborted) return;
          if (binanceFundingInfoCache) {
            binanceFundingInfoCache = { map: new Map(binanceFundingInfoCache.map), expiresAt: now() + BINANCE_FUNDING_INFO_RETRY_MS };
          }
        }
      })().finally(() => { binanceFundingInfoReading = null; });
      await raceAbort(binanceFundingInfoReading, signal);
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!binanceFundingInfoCache) return null;
    return binanceFundingInfoCache.map.get(symbol) ?? 8;
  }

  async function bybitInstrumentMeta(symbol: string, signal: AbortSignal) {
    const time = now();
    const hit = bybitInfoCache.get(symbol);
    if (hit && time < hit.expiresAt) return hit;
    let flight = bybitInfoInFlight.get(symbol);
    if (!flight) {
      const own = anySignal([], timeoutMs);
      flight = (async () => {
        const raw = await publicJson(`https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=${encodeURIComponent(symbol)}`, own, 512 * 1024);
        const root = record(raw, 'Bybit 合约信息');
        if (root.retCode !== 0) throw new ShapeError('retCode 非 0');
        const result = record(root.result, 'Bybit result');
        const rows = list(result.list, 'Bybit list', 10);
        const row = rows.map(item => record(item, 'Bybit row')).find(item => item.symbol === symbol);
        if (!row) throw new ShapeError('缺失合约');
        const mins = finiteNumber(row.fundingInterval);
        const fundingIntervalHours = mins !== null && mins > 0 && mins <= 1440 ? Math.round((mins / 60) * 1000) / 1000 : null;
        const lot = row.lotSizeFilter && typeof row.lotSizeFilter === 'object' ? row.lotSizeFilter as Record<string, unknown> : null;
        const pf = row.priceFilter && typeof row.priceFilter === 'object' ? row.priceFilter as Record<string, unknown> : null;
        const entry = {
          fundingIntervalHours,
          spec: {
            settleAsset: 'USDT' as const,
            contractSize: '1',
            quantityStep: typeof lot?.qtyStep === 'string' ? lot.qtyStep : null,
            minQuantity: typeof lot?.minOrderQty === 'string' ? lot.minOrderQty : null,
            maxQuantity: typeof lot?.maxOrderQty === 'string' ? lot.maxOrderQty : null,
            tickSize: typeof pf?.tickSize === 'string' ? pf.tickSize : null,
          },
          expiresAt: now() + BYBIT_INFO_TTL_MS,
        };
        bybitInfoCache.set(symbol, entry);
        return entry;
      })().finally(() => { bybitInfoInFlight.delete(symbol); });
      bybitInfoInFlight.set(symbol, flight);
    }
    try {
      return await raceAbort(flight, signal);
    } catch {
      return { fundingIntervalHours: null, spec: {}, expiresAt: 0 };
    }
  }

  async function okxInstrumentMeta(instId: string, base: string, signal: AbortSignal) {
    const time = now();
    const hit = okxInfoCache.get(instId);
    if (hit && time < hit.expiresAt) return hit;
    let flight = okxInfoInFlight.get(instId);
    if (!flight) {
      const own = anySignal([], timeoutMs);
      flight = (async () => {
        const raw = await publicJson(`https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(instId)}`, own, 512 * 1024);
        const root = record(raw, 'OKX 合约信息');
        if (root.code !== '0') throw new ShapeError(`code ${String(root.code)}`);
        const rows = list(root.data, 'OKX data', 10);
        const row = rows.map(item => record(item, 'OKX row')).find(item => item.instId === instId);
        if (!row || row.ctType !== 'linear' || row.settleCcy !== 'USDT' || row.ctValCcy !== base || row.state !== 'live'
          || (row.expTime !== undefined && row.expTime !== '' && row.expTime !== '0' && row.expTime !== 0)) {
          throw new ShapeError('非可交易的 1:1 USDT 线性永续');
        }
        if (row.ctMult && Number(row.ctMult) !== 1) throw new ShapeError('非标准 ctMult');
        const ctVal = amount(row.ctVal, 'OKX 面值', 'positive');
        const entry = {
          contractSize: ctVal,
          spec: {
            settleAsset: 'USDT' as const,
            contractSize: ctVal,
            quantityStep: typeof row.lotSz === 'string' ? row.lotSz : null,
            minQuantity: typeof row.minSz === 'string' ? row.minSz : null,
            maxQuantity: typeof row.maxMktSz === 'string' ? row.maxMktSz : typeof row.maxLmtSz === 'string' ? row.maxLmtSz : null,
            tickSize: typeof row.tickSz === 'string' ? row.tickSz : null,
          },
          expiresAt: now() + OKX_INFO_TTL_MS,
        };
        okxInfoCache.set(instId, entry);
        return entry;
      })().finally(() => { okxInfoInFlight.delete(instId); });
      okxInfoInFlight.set(instId, flight);
    }
    return raceAbort(flight, signal);
  }

  // Public-only L2 orderbook + public funding/mark read (zero private account/cookie data):
  // coalesced singleflight + 300ms micro-cache keyed by (venue, venueSymbol); per-request VWAP is computed locally.
  async function loadPublicCexBookAndFund(
    venue: Exclude<Venue, 'variational'>,
    symbol: string,
    venueSymbol: string,
    base: string,
    monitor: PerpetualQuoteSnapshot | null,
    own: AbortSignal,
  ) {
    if (venue === 'hyperliquid') {
      const coin = hyperliquidCoinOf(symbol)?.coin, market = deps.hyperliquidMarket;
      const unavailable = (): Promise<never> => Promise.reject(new Error(market ? '没有已核对的 1:1 永续合约' : '行情读取未启用'));
      const [bookRes, contractRes] = await Promise.allSettled([
        market && coin ? market.book(coin, anySignal([own], timeoutMs)) : unavailable(),
        market && coin ? market.contract(symbol, anySignal([own], timeoutMs), 5_000) : unavailable(),
      ]);
      return { kind: 'hyperliquid' as const, bookRes, contractRes };
    }
    if (isExternalMarketVenue(venue)) {
      const market = deps.venueMarkets?.[venue];
      const unavailable = (): Promise<never> => Promise.reject(new Error('行情读取未启用'));
      const [bookRes, contractRes] = await Promise.allSettled([
        market ? market.book(symbol, anySignal([own], timeoutMs)) : unavailable(),
        market ? market.contract(symbol, anySignal([own], timeoutMs), 5_000) : unavailable(),
      ]);
      return { kind: 'market' as const, name: VENUE_NAMES[venue], bookRes, contractRes };
    }
    if (venue === 'binance') {
      const monitorHasFunding = isFreshMonitorFunding(monitor, now())
        && monitor.fundingRate !== null && monitor.fundingIntervalHours !== null;
      const [depthRes, premRes, intervalRes] = await Promise.allSettled([
        publicJson(`https://fapi.binance.com/fapi/v1/depth?symbol=${encodeURIComponent(venueSymbol)}&limit=20`, own, 1024 * 1024),
        publicJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(venueSymbol)}`, own, 256 * 1024),
        monitorHasFunding ? Promise.resolve(monitor!.fundingIntervalHours!) : binanceFundingInterval(venueSymbol, own),
      ]);
      return { kind: 'binance' as const, depthRes, premRes, intervalRes, intervalFromMonitor: monitorHasFunding };
    }
    if (venue === 'bybit') {
      const [depthRes, tickerRes, infoRes] = await Promise.allSettled([
        publicJson(`https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${encodeURIComponent(venueSymbol)}&limit=25`, own, 1024 * 1024),
        publicJson(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(venueSymbol)}`, own, 256 * 1024),
        bybitInstrumentMeta(venueSymbol, own),
      ]);
      return { kind: 'bybit' as const, depthRes, tickerRes, infoRes };
    }
    // OKX
    const [metaRes, depthRes, fundingRes, markRes] = await Promise.allSettled([
      okxInstrumentMeta(venueSymbol, base, own),
      publicJson(`https://www.okx.com/api/v5/market/books?instId=${encodeURIComponent(venueSymbol)}&sz=20`, own, 1024 * 1024),
      publicJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(venueSymbol)}`, own, 256 * 1024),
      publicJson(`https://www.okx.com/api/v5/public/mark-price?instType=SWAP&instId=${encodeURIComponent(venueSymbol)}`, own, 256 * 1024),
    ]);
    return { kind: 'okx' as const, metaRes, depthRes, fundingRes, markRes };
  }

  type PublicCexBookAndFund = Awaited<ReturnType<typeof loadPublicCexBookAndFund>>;
  const hasCustomClock = deps.now !== undefined;
  const cexPublicCache = new Map<string, { value: PublicCexBookAndFund; cachedAt: number; expiresAt: number }>();
  const cexPublicInFlight = new Map<string, Promise<PublicCexBookAndFund>>();

  function canCachePublicCexBook(res: PublicCexBookAndFund): boolean {
    if (res.kind === 'hyperliquid' || res.kind === 'market') {
      return res.bookRes.status === 'fulfilled' && res.contractRes.status === 'fulfilled';
    }
    if (res.kind === 'binance') {
      return res.depthRes.status === 'fulfilled'
        && res.premRes.status === 'fulfilled'
        && !res.intervalFromMonitor
        && res.intervalRes.status === 'fulfilled'
        && res.intervalRes.value !== null;
    }
    if (res.kind === 'bybit') {
      return res.depthRes.status === 'fulfilled'
        && res.tickerRes.status === 'fulfilled'
        && res.infoRes.status === 'fulfilled'
        && res.infoRes.value.expiresAt > 0;
    }
    return res.metaRes.status === 'fulfilled'
      && res.depthRes.status === 'fulfilled'
      && res.fundingRes.status === 'fulfilled'
      && res.markRes.status === 'fulfilled';
  }

  async function getPublicCexBookAndFund(
    venue: Exclude<Venue, 'variational'>,
    symbol: string,
    venueSymbol: string,
    base: string,
    monitor: PerpetualQuoteSnapshot | null,
    signal: AbortSignal,
  ): Promise<PublicCexBookAndFund> {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const key = `${venue}:${venueSymbol}`;
    const time = now();
    const hit = cexPublicCache.get(key);
    if (hit && time < hit.expiresAt && (hasCustomClock ? time > hit.cachedAt : time >= hit.cachedAt)) {
      return hit.value;
    }
    let flight = cexPublicInFlight.get(key);
    if (!flight) {
      const own = anySignal([], timeoutMs);
      flight = loadPublicCexBookAndFund(venue, symbol, venueSymbol, base, monitor, own)
        .then(res => {
          if (!own.aborted && canCachePublicCexBook(res)) {
            const settledAt = now();
            cexPublicCache.set(key, {
              value: res,
              cachedAt: settledAt,
              expiresAt: settledAt + PUBLIC_BOOK_CACHE_TTL_MS,
            });
          }
          return res;
        })
        .finally(() => { cexPublicInFlight.delete(key); });
      cexPublicInFlight.set(key, flight);
    }
    return raceAbort(flight, signal);
  }

  async function readCexLeg(
    side: 'long' | 'short',
    venue: Exclude<Venue, 'variational'>,
    symbol: string,
    base: string,
    targetQty: string | null,
    binding: AccountBinding | undefined,
    signal: AbortSignal,
  ): Promise<NativeLegDetail> {
    const venueSymbol = nativeVenueSymbol(venue, symbol);
    const warnings: string[] = [];
    const monitor = monitorQuoteOf(venue, venueSymbol, base);
    const startedAt = now();

    const [instrument, posResult, bookAndFund] = await Promise.all([
      getInstrumentCached(venue, symbol, signal, warnings),
      getPositionCached(venue, binding, symbol, signal, warnings),
      getPublicCexBookAndFund(venue, symbol, venueSymbol, base, monitor, signal),
    ]);

    let rawBids: unknown = null;
    let rawAsks: unknown = null;
    const scaled = venue === 'binance' && venueSymbol === BINANCE_PEPE;
    let contractSize = scaled ? (instrument?.contractSize === PEPE_SIZE ? PEPE_SIZE : null)
      : instrument?.contractSize ?? (venue === 'okx' ? null : '1');
    let bid: string | null = null;
    let ask: string | null = null;
    let markPrice: string | null = monitor?.mark !== null && monitor?.mark !== undefined ? formatPriceNumber(monitor.mark) : null;
    let indexPrice: string | null = monitor?.equityIndex !== null && monitor?.equityIndex !== undefined ? formatPriceNumber(monitor.equityIndex) : null;
    let quoteTime: number | null = null;
    let quoteSource: string | null = null;
    const settleAsset = VENUE_SETTLE_ASSET[venue];
    let spec: LegSpecDetail = {
      ...(instrument && instrument.venue === venue && instrument.symbol === symbol && instrument.settleAsset === settleAsset
        && (venue !== 'gate' || instrument.contractSize === '1') ? {
          catalogVersion: instrument.catalogVersion,
          minNotional: instrument.minNotional,
          maxMarketQuantity: instrument.maxMarketQuantity,
        } : {}),
      settleAsset,
      // Gate depth is already in base units. Show its wire contract face value
      // separately without applying it to book levels a second time.
      contractSize: venue === 'gate' ? instrument?.quantityStep ?? null : contractSize,
      quantityStep: instrument?.quantityStep ?? null,
      minQuantity: instrument?.minQuantity ?? null,
      maxQuantity: instrument?.maxQuantity ?? null,
      tickSize: instrument?.tickSize ?? null,
    };
    let funding: LegFundingDetail = {
      rate: null,
      intervalHours: null,
      rate8h: null,
      annualized: null,
      nextAt: null,
      source: null,
    };

    if (bookAndFund.kind === 'market') {
      const name = bookAndFund.name;
      if (bookAndFund.bookRes.status === 'fulfilled') {
        const book = bookAndFund.bookRes.value;
        rawBids = book.bids.map(level => [level.price, level.quantity]);
        rawAsks = book.asks.map(level => [level.price, level.quantity]);
        quoteTime = 'rawSourceTime' in book ? (book.rawSourceTime ?? null) : book.sourceTime;
        quoteSource = `${name} REST L2`;
      } else {
        warnings.push(`${name} 盘口读取失败：${describe(bookAndFund.bookRes.reason)}`);
      }
      if (bookAndFund.contractRes.status === 'fulfilled') {
        const contract = bookAndFund.contractRes.value;
        if (contract.markPrice !== null) markPrice = contract.markPrice;
        if (contract.indexPrice !== null) indexPrice = contract.indexPrice;
        // 周期读不到时不按 8 小时猜：该腿的资金费留空。
        const nums = contract.fundingRate === null || contract.fundingIntervalHours === null
          ? null : fundingNumbers(finiteNumber(contract.fundingRate), contract.fundingIntervalHours);
        if (nums && nums.rate !== null) funding = { ...nums, nextAt: contract.nextFundingAt, source: 'rest', observedAt: contract.fundingAt ?? startedAt };
      } else {
        warnings.push(`${name} 标记价与资金费读取失败：${describe(bookAndFund.contractRes.reason)}`);
      }
    } else if (bookAndFund.kind === 'hyperliquid') {
      if (bookAndFund.bookRes.status === 'fulfilled') {
        const book = bookAndFund.bookRes.value;
        rawBids = book.bids.map(level => [level.price, level.quantity]);
        rawAsks = book.asks.map(level => [level.price, level.quantity]);
        quoteTime = book.sourceTime;
        quoteSource = 'Hyperliquid REST L2';
      } else {
        warnings.push(`Hyperliquid 盘口读取失败：${describe(bookAndFund.bookRes.reason)}`);
      }
      if (bookAndFund.contractRes.status === 'fulfilled') {
        const contract = bookAndFund.contractRes.value;
        markPrice = contract.markPrice;
        indexPrice = contract.oraclePrice;
        // 每小时结算一次；下次结算在下一个整点。
        const nums = fundingNumbers(contract.fundingRate === null ? null : finiteNumber(contract.fundingRate), 1);
        if (nums.rate !== null) funding = { ...nums, nextAt: (Math.floor(contract.receivedAt / 3_600_000) + 1) * 3_600_000, source: 'rest', observedAt: contract.receivedAt };
        if (contract.onlyIsolated) warnings.push('Hyperliquid 该合约只支持逐仓保证金');
      } else {
        warnings.push(`Hyperliquid 标记价与资金费读取失败：${describe(bookAndFund.contractRes.reason)}`);
      }
    } else if (bookAndFund.kind === 'binance') {
      if (bookAndFund.depthRes.status === 'fulfilled') {
        try {
          const d = record(bookAndFund.depthRes.value, 'Binance 深度');
          if (scaled && d.s !== undefined && d.s !== venueSymbol) throw new ShapeError('盘口合约不符');
          rawBids = d.bids;
          rawAsks = d.asks;
          quoteTime = normalizeTimestampMs(d.E ?? d.T);
          quoteSource = 'Binance REST L2';
        } catch (error) {
          warnings.push(`Binance 深度格式无效：${describe(error)}`);
        }
      } else {
        warnings.push(`Binance 深度读取失败：${describe(bookAndFund.depthRes.reason)}`);
      }
      if (bookAndFund.premRes.status === 'fulfilled') {
        try {
          const p = record(bookAndFund.premRes.value, 'Binance 溢价指数');
          if (scaled && p.symbol !== venueSymbol) throw new ShapeError('标记价格合约不符');
          const mp = positiveNum(p.markPrice);
          const ip = positiveNum(p.indexPrice);
          const fr = finiteNumber(p.lastFundingRate);
          const nt = normalizeTimestampMs(p.nextFundingTime);
          if (mp !== null) markPrice = scaled ? perPepe(amount(p.markPrice, '标记价')) : formatPriceNumber(mp);
          if (ip !== null) indexPrice = scaled ? perPepe(amount(p.indexPrice, '指数价')) : formatPriceNumber(ip);
          const freshMonitorHours = isFreshMonitorFunding(monitor, now()) && monitor.fundingIntervalHours !== null
            ? monitor.fundingIntervalHours
            : null;
          const hours = (bookAndFund.intervalRes.status === 'fulfilled' ? bookAndFund.intervalRes.value : null) ?? freshMonitorHours;
          const nums = fundingNumbers(fr, hours);
          if (nums.rate !== null) {
            funding = { ...nums, nextAt: nt, source: 'rest', observedAt: normalizeTimestampMs(p.time) ?? startedAt };
          } else if (fr !== null && hours === null) {
            warnings.push('Binance 资金费结算周期暂不可用，已省略年化换算');
          }
        } catch (error) {
          warnings.push(`Binance 资金费解析失败：${describe(error)}`);
        }
      } else if (isFreshMonitorFunding(monitor, now()) && monitor.fundingRate !== null && monitor.fundingIntervalHours !== null) {
        const nums = fundingNumbers(monitor.fundingRate, monitor.fundingIntervalHours);
        funding = { ...nums, nextAt: monitor.nextFundingAt, source: 'monitor' };
      } else {
        warnings.push(`Binance 资金费读取失败：${describe(bookAndFund.premRes.reason)}`);
      }
    } else if (bookAndFund.kind === 'bybit') {
      const infoMeta = bookAndFund.infoRes.status === 'fulfilled' ? bookAndFund.infoRes.value : null;
      if (infoMeta && !instrument) {
        spec = {
          settleAsset: 'USDT',
          contractSize: '1',
          quantityStep: infoMeta.spec.quantityStep ?? null,
          minQuantity: infoMeta.spec.minQuantity ?? null,
          maxQuantity: infoMeta.spec.maxQuantity ?? null,
          tickSize: infoMeta.spec.tickSize ?? null,
        };
      }
      if (bookAndFund.depthRes.status === 'fulfilled') {
        try {
          const root = record(bookAndFund.depthRes.value, 'Bybit 深度');
          if (root.retCode !== 0) throw new ShapeError(`retCode ${String(root.retCode)}`);
          const res = record(root.result, 'Bybit result');
          if (res.s !== venueSymbol) throw new ShapeError('合约代码不一致');
          rawBids = res.b;
          rawAsks = res.a;
          quoteTime = normalizeTimestampMs(res.ts);
          quoteSource = 'Bybit REST L2';
        } catch (error) {
          warnings.push(`Bybit 深度解析失败：${describe(error)}`);
        }
      } else {
        warnings.push(`Bybit 深度读取失败：${describe(bookAndFund.depthRes.reason)}`);
      }
      if (bookAndFund.tickerRes.status === 'fulfilled') {
        try {
          const root = record(bookAndFund.tickerRes.value, 'Bybit ticker');
          if (root.retCode !== 0) throw new ShapeError(`retCode ${String(root.retCode)}`);
          const rows = list(record(root.result, 'Bybit result').list, 'Bybit list', 10);
          const row = rows.map(item => record(item, 'Bybit ticker row')).find(item => item.symbol === venueSymbol);
          if (row) {
            const mp = positiveNum(row.markPrice), ip = positiveNum(row.indexPrice);
            if (mp !== null) markPrice = formatPriceNumber(mp);
            if (ip !== null) indexPrice = formatPriceNumber(ip);
            const b1 = positiveNum(row.bid1Price), a1 = positiveNum(row.ask1Price);
            if (!rawBids && b1 !== null) bid = formatPriceNumber(b1);
            if (!rawAsks && a1 !== null) ask = formatPriceNumber(a1);
            const fr = finiteNumber(row.fundingRate);
            const freshMonitorHours = isFreshMonitorFunding(monitor, now()) && monitor.fundingIntervalHours !== null
              ? monitor.fundingIntervalHours
              : null;
            const hours = finiteNumber(row.fundingIntervalHour) ?? infoMeta?.fundingIntervalHours ?? freshMonitorHours;
            const nt = normalizeTimestampMs(row.nextFundingTime);
            const nums = fundingNumbers(fr, hours);
            if (nums.rate !== null) {
              funding = { ...nums, nextAt: nt, source: 'rest', observedAt: normalizeTimestampMs(root.time) ?? startedAt };
            } else if (fr !== null && hours === null) {
              warnings.push('Bybit 资金费结算周期暂不可用，已省略年化换算');
            }
          }
        } catch (error) {
          warnings.push(`Bybit 行情/资金费解析失败：${describe(error)}`);
        }
      } else if (isFreshMonitorFunding(monitor, now()) && monitor.fundingRate !== null && monitor.fundingIntervalHours !== null) {
        const nums = fundingNumbers(monitor.fundingRate, monitor.fundingIntervalHours);
        funding = { ...nums, nextAt: monitor.nextFundingAt, source: 'monitor' };
      } else {
        warnings.push(`Bybit 资金费读取失败：${describe(bookAndFund.tickerRes.reason)}`);
      }
    } else {
      // OKX
      const meta = bookAndFund.metaRes.status === 'fulfilled' ? bookAndFund.metaRes.value : null;
      if (meta) {
        contractSize = meta.contractSize;
        if (instrument && cmp(instrument.contractSize, meta.contractSize) !== 0) {
          delete spec.catalogVersion;
          warnings.push('OKX 盘口与执行目录面值不一致，暂不按金额折算');
        }
        if (!instrument) {
          spec = {
            settleAsset: 'USDT',
            contractSize: meta.contractSize,
            quantityStep: meta.spec.quantityStep ?? null,
            minQuantity: meta.spec.minQuantity ?? null,
            maxQuantity: meta.spec.maxQuantity ?? null,
            tickSize: meta.spec.tickSize ?? null,
          };
        }
      } else if (!contractSize) {
        warnings.push(`OKX 合约面值未确认（${describe(bookAndFund.metaRes.status === 'rejected' ? bookAndFund.metaRes.reason : '未知')}），暂无法换算 L2 深度`);
      }
      if (contractSize && bookAndFund.depthRes.status === 'fulfilled') {
        try {
          const root = record(bookAndFund.depthRes.value, 'OKX 深度');
          if (root.code !== '0') throw new ShapeError(`code ${String(root.code)}`);
          const rows = list(root.data, 'OKX data', 5);
          const row = rows[0] ? record(rows[0], 'OKX book') : null;
          if (!row) throw new ShapeError('深度为空');
          rawBids = row.bids;
          rawAsks = row.asks;
          quoteTime = normalizeTimestampMs(row.ts);
          quoteSource = 'OKX REST L2';
        } catch (error) {
          warnings.push(`OKX 深度解析失败：${describe(error)}`);
        }
      } else if (bookAndFund.depthRes.status === 'rejected') {
        warnings.push(`OKX 深度读取失败：${describe(bookAndFund.depthRes.reason)}`);
      }
      if (bookAndFund.fundingRes.status === 'fulfilled') {
        try {
          const root = record(bookAndFund.fundingRes.value, 'OKX 资金费');
          if (root.code !== '0') throw new ShapeError(`code ${String(root.code)}`);
          const rows = list(root.data, 'OKX funding data', 5);
          const row = rows.map(item => record(item, 'OKX funding')).find(item => item.instId === venueSymbol);
          if (row) {
            const fr = finiteNumber(row.fundingRate);
            const ft = normalizeTimestampMs(row.fundingTime);
            const nt = normalizeTimestampMs(row.nextFundingTime);
            let hours = ft !== null && nt !== null && nt > ft ? Math.round(((nt - ft) / 3_600_000) * 1000) / 1000 : null;
            if (hours !== null && (hours < 1 || hours > 24)) hours = null;
            const freshMonitorHours = isFreshMonitorFunding(monitor, now()) && monitor.fundingIntervalHours !== null
              ? monitor.fundingIntervalHours
              : null;
            hours = hours ?? freshMonitorHours;
            const nums = fundingNumbers(fr, hours);
            if (nums.rate !== null) {
              funding = { ...nums, nextAt: ft ?? nt, source: 'rest', observedAt: normalizeTimestampMs(row.ts) ?? startedAt };
            } else if (fr !== null && hours === null) {
              warnings.push('OKX 资金费结算周期暂不可用，已省略年化换算');
            }
          }
        } catch (error) {
          warnings.push(`OKX 资金费解析失败：${describe(error)}`);
        }
      } else if (isFreshMonitorFunding(monitor, now()) && monitor.fundingRate !== null && monitor.fundingIntervalHours !== null) {
        const nums = fundingNumbers(monitor.fundingRate, monitor.fundingIntervalHours);
        funding = { ...nums, nextAt: monitor.nextFundingAt, source: 'monitor' };
      } else {
        warnings.push(`OKX 资金费读取失败：${describe(bookAndFund.fundingRes.reason)}`);
      }
      if (bookAndFund.markRes.status === 'fulfilled') {
        try {
          const root = record(bookAndFund.markRes.value, 'OKX 标记价');
          if (root.code === '0') {
            const rows = list(root.data, 'OKX mark data', 5);
            const row = rows.map(item => record(item, 'OKX mark')).find(item => item.instId === venueSymbol);
            const mp = row ? positiveNum(row.markPx) : null;
            if (mp !== null) markPrice = formatPriceNumber(mp);
          }
        } catch { /* non-fatal mark fallback */ }
      }
    }

    // Prefer fresh monitor funding when REST funding missed
    if (funding.rate === null && isFreshMonitorFunding(monitor, now()) && monitor.fundingRate !== null && monitor.fundingIntervalHours !== null) {
      const nums = fundingNumbers(monitor.fundingRate, monitor.fundingIntervalHours);
      funding = { ...nums, nextAt: monitor.nextFundingAt, source: 'monitor' };
    }

    // OKX and Binance 1000PEPE account() report raw contracts; convert using verified contractSize to base units (D1).
    let position: LegPositionDetail | null = posResult.position;
    let positionStatus: LegPositionStatus = posResult.status;
    if ((venue === 'okx' || scaled) && position !== null) {
      if (contractSize !== null) {
        position = {
          side: position.side,
          quantity: mul(position.quantity, contractSize),
          ...(position.longQuantity !== undefined ? { longQuantity: mul(position.longQuantity, contractSize) } : {}),
          ...(position.shortQuantity !== undefined ? { shortQuantity: mul(position.shortQuantity, contractSize) } : {}),
        };
      } else {
        position = null;
        positionStatus = 'error';
        warnings.push(VENUE_NAMES[venue] + ' 合约面值未确认，暂无法换算当前持仓数量');
      }
    }
    if (position !== null && posResult.dualSide && position.longQuantity && position.shortQuantity) {
      warnings.push(
        isZero(position.quantity)
          ? `${VENUE_NAMES[venue]} 存在双向等量持仓（多 ${position.longQuantity} / 空 ${position.shortQuantity}，净额为 0），请勿误判为空仓`
          : `${VENUE_NAMES[venue]} 存在双向持仓（多 ${position.longQuantity} / 空 ${position.shortQuantity}，净${position.side === 'long' ? '多' : '空'} ${position.quantity}）`,
      );
    }

    const effectiveSize = contractSize ?? '1';
    const parsedBids = rawBids && contractSize ? parseBookSide(rawBids, effectiveSize, true, scaled) : [];
    const parsedAsks = rawAsks && contractSize ? parseBookSide(rawAsks, effectiveSize, false, scaled) : [];
    if (parsedBids[0] && parsedAsks[0] && parsedBids[0].priceNum < parsedAsks[0].priceNum) {
      bid = parsedBids[0].price;
      ask = parsedAsks[0].price;
    } else if (!bid || !ask) {
      // REST L2 returned empty or crossed levels; clear its timestamp/source so stale monitor fallback cannot spoof freshness.
      quoteTime = null;
      quoteSource = null;
      if (monitor && monitor.bid !== null && monitor.ask !== null && monitor.bid < monitor.ask) {
        bid = formatPriceNumber(monitor.bid);
        ask = formatPriceNumber(monitor.ask);
        quoteTime = monitor.bidAskAt ?? monitor.receivedAt;
        quoteSource = '监控实时流';
      }
    }

    const bestBidNum = parsedBids[0]?.priceNum ?? (bid ? Number(bid) : null);
    const bestAskNum = parsedAsks[0]?.priceNum ?? (ask ? Number(ask) : null);
    const impacts: DepthImpactEstimate[] = [];
    if (parsedBids.length > 0 && parsedAsks.length > 0 && bestBidNum && bestAskNum) {
      for (const bucket of DEPTH_NOTIONAL_BUCKETS) {
        const buy = walkDepthByNotional(parsedAsks, bucket.usd, bestAskNum, true);
        const sell = walkDepthByNotional(parsedBids, bucket.usd, bestBidNum, false);
        impacts.push({
          label: bucket.label,
          targetNotionalUsd: String(bucket.usd),
          targetQuantity: null,
          buyVwap: buy.vwap,
          buyImpactBps: buy.impactBps,
          buyFilledNotionalUsd: buy.filledUsd,
          buyFilledQuantity: buy.filledQty,
          buySufficient: buy.sufficient,
          sellVwap: sell.vwap,
          sellImpactBps: sell.impactBps,
          sellFilledNotionalUsd: sell.filledUsd,
          sellFilledQuantity: sell.filledQty,
          sellSufficient: sell.sufficient,
        });
      }
      if (targetQty !== null) {
        const qNum = Number(targetQty);
        if (Number.isFinite(qNum) && qNum > 0) {
          const buy = walkDepthByQuantity(parsedAsks, qNum, bestAskNum, true);
          const sell = walkDepthByQuantity(parsedBids, qNum, bestBidNum, false);
          impacts.push({
            label: '目标数量',
            targetNotionalUsd: buy.filledUsd ?? sell.filledUsd,
            targetQuantity: targetQty,
            buyVwap: buy.vwap,
            buyImpactBps: buy.impactBps,
            buyFilledNotionalUsd: buy.filledUsd,
            buyFilledQuantity: buy.filledQty,
            buySufficient: buy.sufficient,
            sellVwap: sell.vwap,
            sellImpactBps: sell.impactBps,
            sellFilledNotionalUsd: sell.filledUsd,
            sellFilledQuantity: sell.filledQty,
            sellSufficient: sell.sufficient,
          });
        }
      }
    }

    const topBids = parsedBids.slice(0, 10).map(({ price, quantity, notionalUsd }) => ({ price, quantity, notionalUsd }));
    const topAsks = parsedAsks.slice(0, 10).map(({ price, quantity, notionalUsd }) => ({ price, quantity, notionalUsd }));
    const spreadStats = computeSpreadPairStats(bid, ask);
    const currentNow = now();
    pruneTimedCache(instrumentCache, currentNow);
    pruneTimedCache(positionCache, currentNow);
    pruneTimedCache(varFundingCache, currentNow);
    pruneTimedCache(cexPublicCache, currentNow);
    const quoteStale = quoteTime === null || !Number.isFinite(quoteTime)
      ? true
      : (quoteTime > currentNow + 5_000 || currentNow - quoteTime > CEX_STALE_MS);
    // The display fallback can match by base. Never borrow another listing's fee metadata.
    const listed = monitor && monitor.symbol === venueSymbol && (monitor.base === base || monitor.base === `EQUITY:${base}`)
      && (monitor.multiplier ?? 1) === (scaled ? 1000 : 1) && monitor.contractKind !== 'quanto'
      && (monitor.quoteCurrency === settleAsset || (venue === 'hyperliquid' && monitor.quoteCurrency === 'USDT')) ? monitor : null;
    if (funding.source === 'monitor') funding.observedAt = listed?.fundingAt ?? listed?.receivedAt ?? null;
    // Static crypto schedules require affirmative classification. An unqualified ticker alone
    // is ambiguous when execution metadata is unavailable, even with a matching market symbol.
    const staticVenue = venue === 'binance' || venue === 'gate' || venue === 'hyperliquid';
    const crypto = !verifiedEquityBase(venue, venueSymbol) && !listed?.base.startsWith('EQUITY:')
      && (!instrument?.assetClass || instrument.assetClass === 'crypto') && (!listed?.assetClass || listed.assetClass === 'crypto')
      && ((spec.catalogVersion && instrument?.assetClass === 'crypto')
        || (listed?.assetClass === 'crypto' && listed.identityVerified === true && listed.identitySource?.trim()));
    const takerFee: TakerFee = staticVenue && !crypto
      ? { basis: 'missing', percent: null, source: null, checkedAt: null, detail: '该合约未核实适用加密永续费率，请填写账户费率' }
      : resolveTakerFee(listed ?? { exchange: venue, symbol: venueSymbol, base, quoteCurrency: settleAsset }, {}, currentNow);

    return {
      side,
      takerFee,
      venue,
      venueName: VENUE_NAMES[venue],
      venueSymbol,
      settleAsset,
      bound: Boolean(binding),
      bid,
      ask,
      mid: spreadStats.mid,
      markPrice,
      indexPrice,
      bidAskDiff: spreadStats.diff,
      bidAskPct: spreadStats.pct,
      bidAskBps: spreadStats.bps,
      quoteTime,
      quoteSource,
      quoteStale,
      depthKind: 'clob',
      topBids,
      topAsks,
      bidDepth5Usd: sumDepthUsd(parsedBids, 5),
      askDepth5Usd: sumDepthUsd(parsedAsks, 5),
      bidDepth10Usd: sumDepthUsd(parsedBids, 10),
      askDepth10Usd: sumDepthUsd(parsedAsks, 10),
      impacts,
      funding,
      spec,
      position,
      positionStatus,
      assetClass: instrument?.assetClass === 'crypto' || instrument?.assetClass === 'equity' ? instrument.assetClass : null,
      warnings,
    };
  }

  async function readVarStatsEntry(base: string, signal: AbortSignal): Promise<VarListingDetail | null> {
    const screenerHit = deps.varScreenerDetail?.(base) ?? null;
    if (screenerHit && now() - screenerHit.fetchedAt <= VAR_STALE_MS) return screenerHit;
    const time = now();
    if (!varStatsCache || time >= varStatsCache.expiresAt) {
      varStatsInFlight ??= (async () => {
        const own = anySignal([], timeoutMs);
        const raw = await publicJson(VAR_STATS_V2_URL, own, 4 * 1024 * 1024);
        const { snapshot, quotesBySymbol } = parseVarStatsWithQuotes(raw, now());
        const listings = new Map<string, VarStatsListing>();
        for (const item of snapshot.listings) {
          const prev = listings.get(item.symbol);
          if (prev && prev.contractType === 'perpetual' && item.contractType !== 'perpetual') continue;
          listings.set(item.symbol, item);
        }
        varStatsCache = { listings, quotes: quotesBySymbol, fetchedAt: snapshot.fetchedAt, expiresAt: now() + VAR_STATS_TTL_MS };
      })().finally(() => { varStatsInFlight = null; });
      await raceAbort(varStatsInFlight, signal);
    }
    if (!varStatsCache) return screenerHit;
    const listing = varStatsCache.listings.get(base);
    if (!listing) return screenerHit;
    return {
      listing,
      quotes: varStatsCache.quotes.get(listing.symbol) ?? null,
      marketStatus: screenerHit?.marketStatus ?? 'unknown',
      livePrice: screenerHit?.livePrice ?? { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
      fetchedAt: varStatsCache.fetchedAt,
    };
  }

  function intervalSecondsToHours(intervalS: number | null | undefined): number {
    return intervalS !== null && intervalS !== undefined && intervalS >= 60 && intervalS <= 86_400
      ? Math.round((intervalS / 3600) * 1000) / 1000
      : 1;
  }

  async function readVarFunding(
    base: string,
    instType: 'perpetual_future' | 'perpetual_rwa_future',
    fallbackListing: VarStatsListing | null,
    signal: AbortSignal,
    warnings: string[],
  ): Promise<LegFundingDetail> {
    const time = now();
    const cacheKey = `${base}:${instType}`;
    const hit = varFundingCache.get(cacheKey);
    if (hit && time < hit.expiresAt) return hit.funding;
    try {
      let flight = varFundingInFlight.get(cacheKey);
      if (!flight) {
        const own = anySignal([], timeoutMs);
        // L207: public /funding/v2 must strictly never attach cookie (token = null).
        flight = requestVariational(`/funding/v2?underlying=${encodeURIComponent(base)}&instrument_type=${instType}`, null, {
          fetcher: deps.variationalFetch,
          signal: own,
        }).then(raw => {
          const root = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
          const body = (root?.result && typeof root.result === 'object' ? root.result
            : root?.funding && typeof root.funding === 'object' ? root.funding
            : root) as Record<string, unknown> | null;
          const intervalS = finiteNumber(body?.funding_interval_s ?? body?.interval_seconds ?? root?.funding_interval_s) ?? fallbackListing?.fundingIntervalS ?? 3600;
          const intervalHours = intervalSecondsToHours(intervalS);
          const directRate = finiteNumber(body?.funding_rate ?? body?.rate ?? root?.funding_rate);
          const annualizedRaw = finiteNumber(body?.predicted_funding_rate ?? body?.annualized_rate ?? body?.funding_annualized ?? root?.predicted_funding_rate ?? root?.annualized_rate);
          const rate = directRate !== null
            ? directRate
            : annualizedRaw !== null
              ? annualizedRaw * (intervalHours / 8760)
              : fallbackListing?.fundingAnnualized !== null && fallbackListing?.fundingAnnualized !== undefined
                ? fallbackListing.fundingAnnualized * (intervalHours / 8760)
                : null;
          const nextAt = normalizeTimestampMs(body?.next_funding_time ?? body?.next_funding_at ?? body?.next_settlement_time ?? root?.next_funding_time);
          const nums = fundingNumbers(rate, intervalHours);
          if (nums.rate !== null) {
            const result: LegFundingDetail = { ...nums, nextAt, source: 'rest', observedAt: time };
            varFundingCache.set(cacheKey, { funding: result, expiresAt: now() + VAR_FUNDING_TTL_MS });
            return result;
          }
          return null;
        }).finally(() => { varFundingInFlight.delete(cacheKey); });
        varFundingInFlight.set(cacheKey, flight);
      }
      const fetched = await raceAbort(flight, signal);
      if (fetched) return fetched;
    } catch (error) {
      warnings.push(`Variational 实时资金费读取失败，回退统计快照：${describe(error)}`);
    }
    if (fallbackListing?.fundingAnnualized !== null && fallbackListing?.fundingAnnualized !== undefined) {
      const intervalHours = intervalSecondsToHours(fallbackListing.fundingIntervalS);
      const rate = fallbackListing.fundingAnnualized * (intervalHours / 8760);
      const nums = fundingNumbers(rate, intervalHours);
      return { ...nums, nextAt: null, source: 'stats' };
    }
    return { rate: null, intervalHours: null, rate8h: null, annualized: null, nextAt: null, source: null };
  }

  async function readVarLeg(
    side: 'long' | 'short',
    symbol: string,
    base: string,
    targetQty: string | null,
    binding: AccountBinding | undefined,
    signal: AbortSignal,
  ): Promise<NativeLegDetail> {
    const warnings: string[] = [];
    const varConnector = connectorMap.get('variational');
    const hasSession = deps.variationalSession.tradingCredentials() !== null;

    let detail: VarListingDetail | null = null;
    let statsReadOk = false;
    try {
      detail = await readVarStatsEntry(base, signal);
      statsReadOk = true;
    } catch (error) {
      warnings.push(`Variational 公开统计读取失败：${describe(error)}`);
    }
    const listing = detail?.listing ?? null;
    let varAssetClass: 'crypto' | 'equity' | null = null;
    if (listing !== null) {
      if (listing.contractType === 'perpetual' && listing.category === 'crypto') {
        varAssetClass = 'crypto';
      } else if (listing.contractType === 'perpetual' && (listing.category === 'equity' || listing.category === 'etf')) {
        if (knownEquityTickerOf(base) === base) {
          varAssetClass = 'equity';
        } else {
          warnings.push(`${base} 未通过 1:1 股票/ETF 永续核对，已跳过实时询价与资金费读取`);
        }
      } else {
        warnings.push(`${base} 不是 Variational 可交易的加密或股票/ETF 永续合约，已跳过实时询价与资金费读取`);
      }
    } else if (!statsReadOk) {
      varAssetClass = null;
    } else {
      warnings.push(`Variational 未上架 ${base} 永续合约，已跳过实时询价与资金费读取`);
    }
    const varTradable = varAssetClass !== null || !statsReadOk;
    const varFundingInstType = (varAssetClass === 'equity' || (!statsReadOk && knownEquityTickerOf(base) === base))
      ? 'perpetual_rwa_future'
      : 'perpetual_future';

    const knownMark = detail?.livePrice.markPrice ?? listing?.markPrice ?? undefined;
    const probeQty = targetQty ?? variationalProbeQty(knownMark);

    const [fundingRes, instRes, quoteRes, posRes] = await Promise.allSettled([
      varTradable ? readVarFunding(base, varFundingInstType, listing, signal, warnings) : Promise.resolve<LegFundingDetail>({ rate: null, intervalHours: null, rate8h: null, annualized: null, nextAt: null, source: null }),
      varTradable && hasSession ? getInstrumentCached('variational', symbol, signal) : Promise.resolve(null),
      varTradable && hasSession && varConnector ? varConnector.quote(symbol, { signal: anySignal([signal], timeoutMs), quantity: probeQty }) : Promise.resolve(null),
      getPositionCached('variational', binding, symbol, signal, warnings),
    ]);

    const olpTiers: VarOlpTierDetail[] = [];
    const tBase = buildOlpTier('base', 'Base 报价', detail?.quotes?.base ?? null);
    const t1k = buildOlpTier('1k', '$1k 档位', detail?.quotes?.size1k ?? null);
    const t100k = buildOlpTier('100k', '$100k 档位', detail?.quotes?.size100k ?? null);
    if (tBase) olpTiers.push(tBase);
    if (t1k) olpTiers.push(t1k);
    if (t100k) olpTiers.push(t100k);

    const inst = instRes.status === 'fulfilled' ? instRes.value : null;
    const liveQuote = quoteRes.status === 'fulfilled' ? quoteRes.value : null;
    if (quoteRes.status === 'rejected') {
      warnings.push(`Variational 实时询价失败：${describe(quoteRes.reason)}`);
    }

    const markNum = detail?.livePrice.state === 'live' && detail.livePrice.markPrice !== null
      ? detail.livePrice.markPrice
      : listing?.markPrice ?? null;
    const indexNum = detail?.livePrice.state === 'live' ? detail.livePrice.indexPrice : null;

    let indicative: VarIndicativeDetail | null = null;
    if (liveQuote) {
      const indStats = computeSpreadPairStats(liveQuote.bid, liveQuote.ask);
      indicative = {
        bid: liveQuote.bid,
        ask: liveQuote.ask,
        mid: indStats.mid ?? liveQuote.bid,
        spreadBps: indStats.bps ?? 0,
        markPrice: markNum !== null ? formatPriceNumber(markNum) : (indStats.mid ?? liveQuote.bid),
        qty: probeQty,
        receivedAt: liveQuote.receivedAt,
        qtyLimits: inst ? { minQuantity: inst.minQuantity, maxQuantity: inst.maxQuantity, quantityStep: inst.quantityStep } : null,
      };
    }

    const refTier = tBase ?? t1k ?? null;
    const bid = indicative?.bid ?? refTier?.bid ?? null;
    const ask = indicative?.ask ?? refTier?.ask ?? null;
    const spreadStats = computeSpreadPairStats(bid, ask);
    // Match an authenticated quote by the exchange timestamp. Neither receipt nor the
    // public tier's timestamp can establish when the quoted prices were observed.
    const quoteTime = indicative ? liveQuote?.sourceTime ?? null : detail?.quotes?.updatedAt ?? listing?.quoteUpdatedAt ?? null;
    const quoteSource = indicative
      ? `Variational ${targetQty ? '认证询价' : '认证探测询价'} (${indicative.qty} ${base})`
      : refTier ? `Variational 公开 OLP (${refTier.label})` : null;
    const checkedAt = now();
    const quoteStale = indicative
      ? quoteTime === null || !Number.isSafeInteger(quoteTime) || !Number.isSafeInteger(indicative.receivedAt)
        || checkedAt - quoteTime > CEX_STALE_MS || checkedAt - indicative.receivedAt > CEX_STALE_MS
        || quoteTime > checkedAt + 5_000 || indicative.receivedAt > checkedAt + 5_000
        || quoteTime > indicative.receivedAt + 2_000
      : quoteTime === null || checkedAt - quoteTime > VAR_STALE_MS;

    const fundingFromRest = fundingRes.status === 'fulfilled' && fundingRes.value.rate !== null ? fundingRes.value : null;
    const statsHours = intervalSecondsToHours(listing?.fundingIntervalS);
    const funding: LegFundingDetail = !varTradable
      ? { rate: null, intervalHours: null, rate8h: null, annualized: null, nextAt: null, source: null }
      : fundingFromRest
        ?? (listing?.fundingAnnualized !== null && listing?.fundingAnnualized !== undefined
          ? {
              ...fundingNumbers(listing.fundingAnnualized * (statsHours / 8760), statsHours),
              nextAt: null,
              source: 'stats',
            }
          : { rate: null, intervalHours: null, rate8h: null, annualized: null, nextAt: null, source: null });

    const posResult = posRes.status === 'fulfilled' ? posRes.value : { position: null, status: 'error' as const };
    const position = posResult.position;
    const positionStatus: LegPositionStatus = !binding ? 'unbound' : !hasSession ? 'unavailable' : posResult.status;

    return {
      side,
      venue: 'variational',
      venueName: VENUE_NAMES.variational,
      venueSymbol: base,
      settleAsset: 'USDC',
      bound: Boolean(binding) && hasSession,
      bid,
      ask,
      mid: spreadStats.mid,
      markPrice: markNum !== null ? formatPriceNumber(markNum) : null,
      indexPrice: indexNum !== null ? formatPriceNumber(indexNum) : null,
      bidAskDiff: spreadStats.diff,
      bidAskPct: spreadStats.pct,
      bidAskBps: spreadStats.bps,
      quoteTime,
      quoteSource,
      quoteStale,
      depthKind: 'olp_tiers',
      topBids: [],
      topAsks: [],
      bidDepth5Usd: null,
      askDepth5Usd: null,
      bidDepth10Usd: null,
      askDepth10Usd: null,
      impacts: [],
      olpTiers,
      indicative,
      authRequired: !hasSession,
      varMarket: listing ? {
        marketStatus: detail?.marketStatus ?? 'unknown',
        totalOiUsd: listing.totalOiUsd,
        longOiUsd: listing.longOiUsd,
        shortOiUsd: listing.shortOiUsd,
        volume24hUsd: listing.volume24hUsd,
        quoteUpdatedAt: listing.quoteUpdatedAt,
      } : undefined,
      funding,
      spec: {
        settleAsset: 'USDC',
        contractSize: inst?.contractSize ?? '1',
        quantityStep: inst?.quantityStep ?? null,
        minQuantity: inst?.minQuantity ?? null,
        maxQuantity: inst?.maxQuantity ?? null,
        tickSize: inst?.tickSize ?? '0.00000001',
      },
      position,
      positionStatus,
      assetClass: inst?.assetClass === 'crypto' || inst?.assetClass === 'equity' ? inst.assetClass : varAssetClass,
      warnings,
    };
  }

  function pctAndBps(numStr: string | null, denStr: string | null): { pct: string | null; bps: number | null } {
    if (!numStr || !denStr) return { pct: null, bps: null };
    const n = Number(numStr), d = Number(denStr);
    if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return { pct: null, bps: null };
    const pctNum = ((n - d) / d) * 100;
    const pctStr = fromUnits(((units(numStr) - units(denStr)) * units('100')) / units(denStr));
    return { pct: pctStr, bps: round4(pctNum * 100) };
  }

  return async function readDetails(input: unknown, signal = new AbortController().signal): Promise<NativeSpreadDetails> {
    const query = normalizeQuery(input);
    const activeAccounts = new Map(deps.accounts().map(acc => [acc.venue, acc]));
    const readLeg = (side: 'long' | 'short', venue: Venue): Promise<NativeLegDetail> => venue === 'variational'
      ? readVarLeg(side, query.symbol, query.base, query.quantity, activeAccounts.get(venue), signal)
      : readCexLeg(side, venue, query.symbol, query.base, query.quantity, activeAccounts.get(venue), signal);

    const [long, short] = await Promise.all([readLeg('long', query.longVenue), readLeg('short', query.shortVenue)]);
    if (long.assetClass && short.assetClass && long.assetClass !== short.assetClass) {
      const msg = '两腿合约资产类别不一致（加密与股票/ETF 不可跨类配对），无法下单';
      long.warnings.push(msg);
      short.warnings.push(msg);
    }

    const open = pctAndBps(short.bid, long.ask);
    const close = pctAndBps(short.ask, long.bid);
    const mid = pctAndBps(short.mid, long.mid);

    let execLongAsk: string | null = long.ask;
    let execShortBid: string | null = short.bid;
    if (query.quantity) {
      if (long.depthKind === 'clob') {
        const target = long.impacts.find(row => row.label === '目标数量');
        execLongAsk = target?.buyVwap ?? null;
      } else {
        execLongAsk = long.indicative?.ask ?? null;
      }
      if (short.depthKind === 'clob') {
        const target = short.impacts.find(row => row.label === '目标数量');
        execShortBid = target?.sellVwap ?? null;
      } else {
        execShortBid = short.indicative?.bid ?? null;
      }
    }
    const execOpen = query.quantity && execLongAsk && execShortBid ? pctAndBps(execShortBid, execLongAsk) : { pct: null, bps: null };

    const combinedBidAskBps = long.bidAskBps !== null && short.bidAskBps !== null
      ? round4(long.bidAskBps + short.bidAskBps)
      : null;

    const longRate8h = long.funding.rate8h, shortRate8h = short.funding.rate8h;
    const net8h = longRate8h !== null && shortRate8h !== null ? shortRate8h - longRate8h : null;
    const longAnn = long.funding.annualized, shortAnn = short.funding.annualized;
    const netAnnualized = longAnn !== null && shortAnn !== null ? shortAnn - longAnn : null;
    const direction = net8h === null ? null : Math.abs(net8h) < 1e-8 ? 'flat' : net8h > 0 ? 'earn' : 'pay';

    const crossSettlement = long.settleAsset !== short.settleAsset;
    const settlementNote = crossSettlement
      ? `${long.venueName} 以 ${long.settleAsset} 结算，${short.venueName} 以 ${short.settleAsset} 结算；跨币结算存在 ${long.settleAsset}/${short.settleAsset} 轻微汇率基差与各自保证金独立占用`
      : `两腿均以 ${long.settleAsset} 结算`;

    return {
      fetchedAt: now(),
      symbol: query.symbol,
      base: query.base,
      quantity: query.quantity,
      longVenue: query.longVenue,
      shortVenue: query.shortVenue,
      long,
      short,
      pair: {
        openSpreadPct: open.pct,
        openSpreadBps: open.bps,
        closeSpreadPct: close.pct,
        closeSpreadBps: close.bps,
        midSpreadPct: mid.pct,
        midSpreadBps: mid.bps,
        execOpenSpreadPct: execOpen.pct,
        execOpenSpreadBps: execOpen.bps,
        combinedBidAskBps,
        funding: {
          longRate8h,
          shortRate8h,
          net8h,
          longAnnualized: longAnn,
          shortAnnualized: shortAnn,
          netAnnualized,
          direction,
        },
        crossSettlement,
        settlementNote,
      },
    };
  };
}
