// 合约价差资金费模式可选并入 Variational 与资费稳定性纯逻辑（无 DOM 依赖，docs/monitor.md、docs/var-screener.md）。
import { knownEquityTickerOf, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { canonicalBase } from '../../../src/vendor/asset-identity.mjs';
import { defaultQualityBudget, resolveTakerFee, type QualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import type { PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import {
  normalizedFunding8h,
  perpetualSpreadKey,
  quotePrice,
  type PerpetualFilters,
  type PerpetualSpread,
} from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange, PerpetualPairMode, PerpetualQuote, PerpetualSnapshot } from '../../../src/vendor/perpetual-types.ts';
import {
  FUNDING_HISTORY_WINDOWS,
  computePairPayback,
  type ExternalVenueFunding,
  type FundingHistoryWindow,
  type PairFundingStability,
  type PairPayback,
  type StabilityFilter,
  type VarScreenerFundingStatsView,
  type VarScreenerItem,
  type VarScreenerView,
} from '../var-screener/var-screener.ts';

export const VARIATIONAL_EXCHANGE_ID = 'variational';
export const VARIATIONAL_EXCHANGE_NAME = 'Variational';
export const PERPETUAL_VAR_PREFS_KEY = 'tp:perpetual-var-funding:v1';

const STABLE_QUOTES = new Set(['USD', 'USDT', 'USDC', 'USD1', 'USDG']);
const VALID_STABILITY_FILTERS = new Set<StabilityFilter>(['all', 'sufficient', 'medium_plus', 'high']);
const VALID_WINDOWS = new Set<FundingHistoryWindow>(FUNDING_HISTORY_WINDOWS);
const SCALED_BASES = new Set([
  'PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'XEC', 'SATS', 'RATS', 'CAT', 'CHEEMS', 'BABYDOGE',
  'WHY', 'MOG', 'TOSHI', 'NOT', 'BTT', 'DOGS', 'TURBO', 'MUMU', 'NEIRO', 'APU',
]);
const HL_SCALED = new Set(['kPEPE', 'kSHIB', 'kBONK', 'kFLOKI', 'kLUNC', 'kDOGS']);
const SCALED_BASE_RE = /^(1000|10000|100000|1000000|10000000)([A-Z][A-Z0-9]*)$/;
const EXTERNAL_BOOK_STALE_MS = 60_000;
const HOURS_PER_YEAR = 8760;

export interface VarFundingPreferences {
  version: 1;
  includeVariational: boolean;
  onlyVariational: boolean;
  stabilityWindow: FundingHistoryWindow;
  stabilityFilter: StabilityFilter;
}

export const defaultVarFundingPreferences: VarFundingPreferences = {
  version: 1,
  includeVariational: false,
  onlyVariational: false,
  stabilityWindow: '24h',
  stabilityFilter: 'all',
};

export interface VarPairMeta {
  rowKey: string;
  varItem: VarScreenerItem;
  varSide: 'long' | 'short';
  extVenue: string;
  extSymbol: string;
  extQuote: PerpetualQuote;
  extFunding: ExternalVenueFunding;
  direction: 'long_var_short_ext' | 'short_var_long_ext';
  fundingIntervalInferred: boolean;
  stability: PairFundingStability | null;
  /** 按当前行方向调整符号后的历史年化均差（小数，正值表示当前行方向历史净收款）。 */
  orientedMeanDiffAnn: number | null;
  /** 按当前行方向调整符号后的 8h 折算百分点均差（与 11 所费差列同口径）。 */
  orientedMeanDiff8hPct: number | null;
  /** 历史样本充足且有明确主导方向，但与当前行方向相反。 */
  reversedAgainstRow: boolean;
  /** 历史样本充足且主导方向与当前实时费差方向相反。 */
  flipped: boolean;
  /** 基于 Var 1k（缺失时回退 Base）点差与外所点差/吃单费的点差回本；仅当前行实时费差 > 0 时计算。 */
  payback: PairPayback | null;
  varSpread1kBps: number | null;
}

export interface VarFundingSynthesisResult {
  rows: PerpetualSpread[];
  metaByKey: Map<string, VarPairMeta>;
  varMetrics: Record<string, PerpetualMarketMetricsLeg>;
  stale: boolean;
  matchedSymbols: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function parseVarFundingPreferences(raw: unknown): VarFundingPreferences {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { ...defaultVarFundingPreferences }; }
  }
  if (!isObj(value)) return { ...defaultVarFundingPreferences };
  const includeVariational = value.includeVariational === true;
  const onlyVariational = includeVariational && value.onlyVariational === true;
  const stabilityWindow = typeof value.stabilityWindow === 'string' && VALID_WINDOWS.has(value.stabilityWindow as FundingHistoryWindow)
    ? value.stabilityWindow as FundingHistoryWindow
    : defaultVarFundingPreferences.stabilityWindow;
  const stabilityFilter = typeof value.stabilityFilter === 'string' && VALID_STABILITY_FILTERS.has(value.stabilityFilter as StabilityFilter)
    ? value.stabilityFilter as StabilityFilter
    : defaultVarFundingPreferences.stabilityFilter;
  return { version: 1, includeVariational, onlyVariational, stabilityWindow, stabilityFilter };
}

export function isVariationalExchange(exchange: string): boolean {
  return exchange === VARIATIONAL_EXCHANGE_ID;
}

export function isVariationalRow(row: Pick<PerpetualSpread, 'long' | 'short'>): boolean {
  return row.long.exchange === VARIATIONAL_EXCHANGE_ID || row.short.exchange === VARIATIONAL_EXCHANGE_ID;
}

export function isVariationalContractKey(key: string): boolean {
  return key.startsWith(`${VARIATIONAL_EXCHANGE_ID}:`);
}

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

/** 仅放行 1:1 加密永续与已核对 1:1 股票/ETF 永续，严禁商品/指数/其他品类按同名代码瞎猜匹配。 */
export function varListingMatchKey(item: Pick<VarScreenerItem, 'symbol' | 'category' | 'contractType'>): string | null {
  if (item.contractType !== 'perpetual') return null;
  if (item.category === 'crypto') {
    const norm = normalizeCryptoBase(item.symbol);
    return norm ? `crypto:${norm}` : null;
  }
  if (item.category === 'equity' || item.category === 'etf') {
    const clean = item.symbol.trim().toUpperCase();
    return clean && knownEquityTickerOf(clean) === clean ? `equity:${clean}` : null;
  }
  return null;
}

/** 将合约价差 11 所快照行情归入与 Var 相同的命名空间键，确保加密与股票严格隔离。 */
export function externalQuoteMatchKey(quote: Pick<PerpetualQuote, 'exchange' | 'symbol' | 'base' | 'assetClass' | 'comparable' | 'delisting'>): string | null {
  if (quote.comparable === false || quote.delisting === true) return null;
  if (quote.base.startsWith('EQUITY:')) {
    const ticker = quote.base.slice(7).trim().toUpperCase();
    if (!ticker || knownEquityTickerOf(ticker) !== ticker) return null;
    return verifiedEquityBase(quote.exchange, quote.symbol) === ticker ? `equity:${ticker}` : null;
  }
  if (quote.base.includes(':')) return null;
  const assetClass = typeof quote.assetClass === 'string' ? quote.assetClass.trim().toLowerCase() : '';
  if (assetClass && assetClass !== 'crypto') return null;
  const norm = normalizeCryptoBase(quote.base, quote.exchange);
  return norm ? `crypto:${norm}` : null;
}

export function isVarViewFresh(view: VarScreenerView | null | undefined, now: number): boolean {
  if (!view || !Number.isFinite(now)) return false;
  const { at, stale, staleAfterMs } = view.rest;
  if (at === null || !Number.isFinite(at) || at <= 0 || stale || !Number.isFinite(staleAfterMs) || staleAfterMs <= 0) return false;
  return at <= now + 5_000 && now - at <= staleAfterMs;
}

function compatibleWithVar(extVenue: PerpetualExchange, mode: PerpetualPairMode): boolean {
  if (extVenue.id === VARIATIONAL_EXCHANGE_ID) return false;
  if (mode === 'cex-cex') return false;
  if (mode === 'cex-dex') return extVenue.kind === 'cex';
  if (mode === 'dex-dex') return extVenue.kind === 'dex';
  return true;
}

function bookSpreadBps(quote: PerpetualQuote, now: number): number | null {
  if (!finite(quote.bid) || !finite(quote.ask) || quote.bid <= 0 || quote.ask < quote.bid) return null;
  const at = quote.bidAskAt ?? quote.receivedAt;
  if (!finite(at) || at <= 0 || at > now + 5_000 || now - at > EXTERNAL_BOOK_STALE_MS) return null;
  const mid = (quote.bid + quote.ask) / 2;
  if (mid <= 0) return null;
  const bps = ((quote.ask - quote.bid) / mid) * 10_000;
  return Number.isFinite(bps) && bps >= 0 && bps <= 50_000 ? Math.round(bps * 100) / 100 : null;
}

interface CachedExtQuoteTerms {
  spreadBps: number | null;
  takerFeeBps: number | null;
}

function buildExternalFunding(
  item: VarScreenerItem,
  extQuote: PerpetualQuote,
  extFunding8h: number,
  extTerms: CachedExtQuoteTerms,
): ExternalVenueFunding {
  let exactMatch: ExternalVenueFunding | undefined;
  let venueFallback: ExternalVenueFunding | undefined;
  const extList = item.externalFunding;
  for (let i = 0; i < extList.length; i++) {
    const e = extList[i]!;
    if (e.venue === extQuote.exchange) {
      if (e.symbol === extQuote.symbol) {
        exactMatch = e;
        break;
      }
      if (!venueFallback) venueFallback = e;
    }
  }
  const fromVar = exactMatch ?? venueFallback;
  const spreadBps = extTerms.spreadBps ?? fromVar?.spreadBps ?? null;
  const takerFeeBps = extTerms.takerFeeBps ?? fromVar?.takerFeeBps ?? null;
  const intervalHours = finite(extQuote.fundingIntervalHours) && extQuote.fundingIntervalHours > 0
    ? extQuote.fundingIntervalHours
    : fromVar?.intervalHours ?? 8;
  const rate = finite(extQuote.fundingRate) ? extQuote.fundingRate : extFunding8h * (intervalHours / 8);
  const annualized = extFunding8h * (HOURS_PER_YEAR / 8);
  return {
    venue: extQuote.exchange,
    symbol: extQuote.symbol,
    annualized,
    rate,
    intervalHours,
    nextAt: finite(extQuote.nextFundingAt) ? extQuote.nextFundingAt : fromVar?.nextAt ?? null,
    spreadBps,
    takerFeeBps,
  };
}

function buildVarQuote(item: VarScreenerItem, base: string, restAt: number): { quote: PerpetualQuote; fundingIntervalInferred: boolean } {
  const hasInterval = finite(item.fundingIntervalS) && item.fundingIntervalS > 0 && item.fundingIntervalS <= 168 * 3600;
  const intervalHours = hasInterval ? Math.max(0.001, Math.round((item.fundingIntervalS! / 3600) * 1000) / 1000) : 8;
  const fundingAnnualized = item.fundingAnnualized!;
  const fundingRate = fundingAnnualized * (intervalHours / HOURS_PER_YEAR);
  const isCrypto = item.category === 'crypto';
  return {
    fundingIntervalInferred: !hasInterval,
    quote: {
      exchange: VARIATIONAL_EXCHANGE_ID,
      symbol: item.ticker,
      base,
      quoteCurrency: 'USDC',
      collateralCurrency: 'USDC',
      settlementCurrency: 'USDC',
      contractKind: 'linear',
      multiplier: 1,
      bid: null,
      ask: null,
      mark: item.markPrice,
      last: null,
      fundingRate,
      fundingIntervalHours: intervalHours,
      nextFundingAt: null,
      sourceTime: item.quoteUpdatedAt ?? restAt,
      receivedAt: restAt,
      transport: 'rest',
      markAt: item.quoteUpdatedAt ?? restAt,
      fundingAt: restAt,
      historyIdentity: null,
      comparable: true,
      assetClass: isCrypto ? 'crypto' : 'equity',
      identitySource: 'variational-stats',
      identityVerified: isCrypto,
      delisting: false,
      takerFeeRate: 0,
      takerFeeAt: restAt,
      takerFeeSource: 'variational-zero-fee',
    },
  };
}

function buildVarMetricLeg(item: VarScreenerItem, restAt: number): PerpetualMarketMetricsLeg {
  const key = `${VARIATIONAL_EXCHANGE_ID}:${item.ticker}`;
  return {
    key,
    exchange: VARIATIONAL_EXCHANGE_ID,
    symbol: item.ticker,
    identity: `variational:${item.ticker}`,
    status: 'ready',
    fetchedAt: restAt,
    volume24h: {
      value: finite(item.volume24hUsd) && item.volume24hUsd >= 0 ? item.volume24hUsd : null,
      currency: finite(item.volume24hUsd) && item.volume24hUsd >= 0 ? 'USD' : null,
      observedAt: finite(item.volume24hUsd) ? restAt : null,
      source: 'Variational /metadata/v2/stats',
      error: '',
    },
    openInterest: {
      value: finite(item.totalOiUsd) && item.totalOiUsd >= 0 ? item.totalOiUsd : null,
      currency: finite(item.totalOiUsd) && item.totalOiUsd >= 0 ? 'USD' : null,
      observedAt: finite(item.totalOiUsd) ? restAt : null,
      source: 'Variational /metadata/v2/stats',
      error: '',
    },
    error: '',
  };
}

/**
 * 仅在合约价差「资金费套利」模式下合成 Variational 跨所组合。
 * 严格保持：不伪造 bid/ask、spreadPercent 为 NaN、跨币（USDC/USDT）放行资金费率比较并标注 crossCurrency、
 * 加密与股票/ETF 严格命名空间隔离、方向符号与稳定度对齐。
 */
export function synthesizeVariationalSpreads(
  snapshot: PerpetualSnapshot | null | undefined,
  varView: VarScreenerView | null | undefined,
  fundingStats: VarScreenerFundingStatsView | null | undefined,
  filters: Pick<PerpetualFilters, 'search' | 'exchanges' | 'pairMode' | 'priceMode' | 'favoritesOnly' | 'favorites' | 'favoritePairs' | 'blockedPairs'>,
  now: number,
  budget: QualityBudget = defaultQualityBudget,
): VarFundingSynthesisResult {
  const empty: VarFundingSynthesisResult = {
    rows: [],
    metaByKey: new Map(),
    varMetrics: {},
    stale: Boolean(varView) && !isVarViewFresh(varView, now),
    matchedSymbols: 0,
  };
  if (!snapshot || snapshot.status === 'unavailable' || !varView || !isVarViewFresh(varView, now)) return empty;
  const restAt = varView.rest.at!;
  const venues = new Map(snapshot.exchanges.map(v => [v.id, v]));
  const selected = filters.exchanges === null ? null : new Set(filters.exchanges);
  const favorites = new Set(filters.favorites);
  const favoritePairs = new Set(filters.favoritePairs ?? []);
  const blockedPairs = new Set(filters.blockedPairs ?? []);
  const search = filters.search.trim().toUpperCase();
  const requireKnownOpen = varView.marketStatusWs.knownCount > 0;

  // 1) 为 11 所实时在线且有新鲜资金费率的合约建命名空间索引，并预计算每条外所腿的盘口点差与吃单费
  const extByKey = new Map<string, { quote: PerpetualQuote; venue: PerpetualExchange; funding8h: number; upperBase: string; terms: CachedExtQuoteTerms }[]>();
  for (const quote of snapshot.quotes) {
    const venue = venues.get(quote.exchange);
    if (!venue || venue.status !== 'live') continue;
    if (selected && !selected.has(quote.exchange)) continue;
    if (!compatibleWithVar(venue, filters.pairMode)) continue;
    if (!STABLE_QUOTES.has(quote.quoteCurrency)) continue;
    const funding8h = normalizedFunding8h(quote, now);
    if (funding8h === null) continue;
    const matchKey = externalQuoteMatchKey(quote);
    if (!matchKey) continue;
    const resolvedFee = resolveTakerFee(quote, budget.takerOverrides, now);
    const terms: CachedExtQuoteTerms = {
      spreadBps: bookSpreadBps(quote, now),
      takerFeeBps: resolvedFee.percent !== null ? Math.round(resolvedFee.percent * 100 * 100) / 100 : null,
    };
    const list = extByKey.get(matchKey);
    const entry = { quote, venue, funding8h, upperBase: quote.base.toUpperCase(), terms };
    if (list) list.push(entry);
    else extByKey.set(matchKey, [entry]);
  }
  if (extByKey.size === 0) return empty;

  // 2) 为 Var 历史资金费稳定度建索引（内存降级时 pairs 仍有效，照常读取并由提示条标明降级）
  const statsByPair = new Map<string, PairFundingStability>();
  if (fundingStats) {
    for (const st of fundingStats.pairs) {
      statsByPair.set(`${st.symbol.toUpperCase()}:${st.venue}`, st);
    }
  }

  const rows: PerpetualSpread[] = [];
  const metaByKey = new Map<string, VarPairMeta>();
  const varMetrics: Record<string, PerpetualMarketMetricsLeg> = {};
  const matchedSymbols = new Set<string>();

  for (const item of varView.items) {
    if (item.contractType !== 'perpetual') continue;
    if (item.marketStatus === 'closed' || (requireKnownOpen && item.marketStatus === 'unknown')) continue;
    if (item.quoteStale || !finite(item.markPrice) || item.markPrice <= 0) continue;
    if (item.fundingAnnualized === null || !finite(item.fundingAnnualized)) continue;
    const matchKey = varListingMatchKey(item);
    if (!matchKey) continue;
    const peers = extByKey.get(matchKey);
    if (!peers || peers.length === 0) continue;

    const varFunding8h = item.fundingAnnualized * (8 / HOURS_PER_YEAR);
    if (!Number.isFinite(varFunding8h)) continue;
    const varSpreadForPayback = finite(item.spread1kBps) && item.spread1kBps >= 0
      ? item.spread1kBps
      : finite(item.spreadBaseBps) && item.spreadBaseBps >= 0 ? item.spreadBaseBps : null;
    const itemSymUpper = item.symbol.toUpperCase();
    const varMetricKey = `${VARIATIONAL_EXCHANGE_ID}:${item.ticker}`;

    for (const peer of peers) {
      const extQuote = peer.quote;
      const base = extQuote.base;
      if (search && !peer.upperBase.includes(search)) continue;
      if (filters.favoritesOnly && !favorites.has(base) && favoritePairs.size === 0) continue;

      const { quote: varQuote, fundingIntervalInferred } = buildVarQuote(item, base, restAt);
      const extFunding = buildExternalFunding(item, extQuote, peer.funding8h, peer.terms);
      const stability = statsByPair.get(`${itemSymUpper}:${extQuote.exchange}`) ?? null;
      const liveDiffAnn = extFunding.annualized - item.fundingAnnualized;
      const liveDir = Math.abs(liveDiffAnn) < 1e-6
        ? 'flat'
        : liveDiffAnn > 0 ? 'long_var_short_ext' : 'short_var_long_ext';
      const flipped = Boolean(
        stability && stability.sufficient && stability.dominantDir !== 'flat'
        && liveDir !== 'flat' && liveDir !== stability.dominantDir,
      );
      const crossCurrency = extQuote.quoteCurrency !== 'USDC';
      const updatedAt = Math.min(restAt, extQuote.fundingAt ?? extQuote.receivedAt);

      const directions: readonly { long: PerpetualQuote; short: PerpetualQuote; varSide: 'long' | 'short'; direction: 'long_var_short_ext' | 'short_var_long_ext'; fundingSpread8h: number }[] = [
        { long: varQuote, short: extQuote, varSide: 'long', direction: 'long_var_short_ext', fundingSpread8h: peer.funding8h - varFunding8h },
        { long: extQuote, short: varQuote, varSide: 'short', direction: 'short_var_long_ext', fundingSpread8h: varFunding8h - peer.funding8h },
      ];

      for (const spec of directions) {
        const key = perpetualSpreadKey({ base, long: spec.long, short: spec.short });
        if (blockedPairs.has(key)) continue;
        if (filters.favoritesOnly && !favorites.has(base) && !favoritePairs.has(key)) continue;

        const buyPrice = spec.long.exchange === VARIATIONAL_EXCHANGE_ID
          ? item.markPrice
          : quotePrice(spec.long, filters.priceMode, 'buy') ?? spec.long.mark ?? NaN;
        const sellPrice = spec.short.exchange === VARIATIONAL_EXCHANGE_ID
          ? item.markPrice
          : quotePrice(spec.short, filters.priceMode, 'sell') ?? spec.short.mark ?? NaN;

        const row: PerpetualSpread = {
          base,
          long: spec.long,
          short: spec.short,
          buyPrice,
          sellPrice,
          spreadPercent: NaN,
          fundingSpread8h: spec.fundingSpread8h,
          updatedAt,
          crossCurrency,
          roundTripFeePercent: null,
          netSpreadPercent: null,
          netUnavailableReason: 'mark',
          fxAdjusted: false,
          fxAt: null,
        };

        const sign = spec.direction === 'long_var_short_ext' ? 1 : -1;
        const orientedMeanDiffAnn = stability ? stability.meanDiff * sign : null;
        const orientedMeanDiff8hPct = orientedMeanDiffAnn !== null ? orientedMeanDiffAnn * (8 / HOURS_PER_YEAR) * 100 : null;
        const reversedAgainstRow = Boolean(
          stability && stability.sufficient && stability.dominantDir !== 'flat' && stability.dominantDir !== spec.direction,
        );
        // 仅当本行实时方向净收资金费时计算点差回本，避免赔钱方向给出误导回本时长。
        const payback = spec.fundingSpread8h > 0 && liveDir === spec.direction
          ? computePairPayback(varSpreadForPayback, item.fundingAnnualized, extFunding, stability, 'current', 'taker')
          : null;

        rows.push(row);
        metaByKey.set(key, {
          rowKey: key,
          varItem: item,
          varSide: spec.varSide,
          extVenue: extQuote.exchange,
          extSymbol: extQuote.symbol,
          extQuote,
          extFunding,
          direction: spec.direction,
          fundingIntervalInferred,
          stability,
          orientedMeanDiffAnn,
          orientedMeanDiff8hPct,
          reversedAgainstRow,
          flipped,
          payback,
          varSpread1kBps: finite(item.spread1kBps) && item.spread1kBps >= 0 ? item.spread1kBps : null,
        });
        matchedSymbols.add(item.symbol);
        if (!varMetrics[varMetricKey]) {
          varMetrics[varMetricKey] = buildVarMetricLeg(item, restAt);
        }
      }
    }
  }

  return { rows, metaByKey, varMetrics, stale: false, matchedSymbols: matchedSymbols.size };
}

export function matchesVarStabilityFilter(meta: VarPairMeta | undefined, filter: StabilityFilter): boolean {
  if (filter === 'all') return true;
  if (!meta) return true; // 仅过滤 Var 行，保留常规 11 所同表对比（用户可另点「仅看含 Var」）
  const st = meta.stability;
  if (!st || !st.sufficient) return false;
  if (filter === 'sufficient') return true;
  if (meta.reversedAgainstRow) return false;
  if (filter === 'medium_plus') return st.grade === 'high' || st.grade === 'medium';
  return st.grade === 'high';
}

function stabilityRank(meta: VarPairMeta): number | null {
  const st = meta.stability;
  if (!st) return null;
  if (meta.reversedAgainstRow) return 0;
  if (!st.sufficient || st.grade === 'insufficient') return 1;
  if (st.grade === 'low') return 2;
  if (st.grade === 'medium') return 3;
  return 4;
}

/**
 * 比较两条含 Var 行的资费稳定度（正值表示 left 更优、应排在降序前；返回 null 表示缺少 Var 稳定度数据）。
 * 排序规则：正向高稳(4) > 较稳(3) > 易翻(2) > 样本不足(1) > 历史反向(0)；同档按方向对齐均差、同向率、少翻转排序。
 */
export function compareVarStabilityMeta(left: VarPairMeta | undefined, right: VarPairMeta | undefined): number {
  const lr = left ? stabilityRank(left) : null;
  const rr = right ? stabilityRank(right) : null;
  if (lr === null && rr === null) return 0;
  if (lr === null) return -1;
  if (rr === null) return 1;
  if (lr !== rr) return lr - rr;
  const lMean = left!.orientedMeanDiffAnn ?? -Infinity;
  const rMean = right!.orientedMeanDiffAnn ?? -Infinity;
  if (lMean !== rMean) return lMean - rMean;
  const lSame = left!.stability?.sameDirPct ?? -1;
  const rSame = right!.stability?.sameDirPct ?? -1;
  if (lSame !== rSame) return lSame - rSame;
  return (right!.stability?.flips ?? 0) - (left!.stability?.flips ?? 0);
}

export function hasVarStabilityScore(meta: VarPairMeta | undefined): boolean {
  return Boolean(meta && stabilityRank(meta) !== null);
}

export interface MetricPairRequest {
  base: string;
  longKey: string;
  shortKey: string;
}

export interface PartitionMetricPairsOptions {
  now?: number;
  /** 仅当需要为外所腿补齐成交额/持仓量指标时才生成 11 所辅助配对；纯历史资金费场景关闭以避免多余回补请求。 */
  includeVarHelpers?: boolean;
}

/**
 * 剥离含 Variational 的组合，防止传给 /api/monitor/perpetual/{metrics,scanner-data} 触发 400。
 * 同时为仅出现在 Var 行里、未出现在常规 11 所行里的外所合约补充合法的 11 所辅助配对（排除下架/不可比合约）；
 * 若该币种在 11 所中仅单所在线，记录至 unsupportedExtKeys 以便注入 unsupported 状态防止界面永久「采集中」。
 */
export function partitionMetricPairsForBackend<T extends MetricPairRequest>(
  rows: readonly PerpetualSpread[],
  baseRequests: readonly T[],
  snapshot: PerpetualSnapshot | null | undefined,
  options: PartitionMetricPairsOptions = {},
): { backendPairs: T[]; unsupportedExtKeys: Set<string> } {
  const backendPairs: T[] = [];
  const coveredExtKeys = new Set<string>();
  const seenPairKeys = new Set<string>();
  const neededExt = new Map<string, { base: string; exchange: string; symbol: string }>();
  const includeVarHelpers = options.includeVarHelpers !== false;
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const req = baseRequests[i];
    if (!req) continue;
    if (!isVariationalRow(row)) {
      const pk = `${req.base}\0${req.longKey}\0${req.shortKey}`;
      if (!seenPairKeys.has(pk)) {
        seenPairKeys.add(pk);
        backendPairs.push(req);
      }
      coveredExtKeys.add(req.longKey);
      coveredExtKeys.add(req.shortKey);
    } else if (includeVarHelpers) {
      const ext = row.long.exchange === VARIATIONAL_EXCHANGE_ID ? row.short : row.long;
      const extKey = `${ext.exchange}:${ext.symbol}`;
      if (!neededExt.has(extKey)) {
        neededExt.set(extKey, { base: row.base, exchange: ext.exchange, symbol: ext.symbol });
      }
    }
  }

  const unsupportedExtKeys = new Set<string>();
  if (!includeVarHelpers || neededExt.size === 0 || !snapshot) return { backendPairs, unsupportedExtKeys };

  const liveVenues = new Set(snapshot.exchanges.filter(e => e.status === 'live').map(e => e.id));
  const peersByBase = new Map<string, PerpetualQuote[]>();
  for (const q of snapshot.quotes) {
    if (!liveVenues.has(q.exchange) || q.comparable === false) continue;
    if (q.delisting === true || (typeof q.delistingAt === 'number' && Number.isFinite(q.delistingAt) && q.delistingAt > 0 && q.delistingAt <= now)) continue;
    const list = peersByBase.get(q.base);
    if (list) list.push(q);
    else peersByBase.set(q.base, [q]);
  }

  for (const [extKey, info] of neededExt) {
    if (coveredExtKeys.has(extKey)) continue;
    const peers = peersByBase.get(info.base) ?? [];
    const helper = peers.find(q => q.exchange !== info.exchange && `${q.exchange}:${q.symbol}` !== extKey);
    if (helper) {
      const helperKey = `${helper.exchange}:${helper.symbol}`;
      const pk = `${info.base}\0${extKey}\0${helperKey}`;
      if (!seenPairKeys.has(pk)) {
        seenPairKeys.add(pk);
        backendPairs.push({ base: info.base, longKey: extKey, shortKey: helperKey } as T);
      }
      coveredExtKeys.add(extKey);
    } else {
      unsupportedExtKeys.add(extKey);
    }
  }

  return { backendPairs, unsupportedExtKeys };
}

export function mergeEffectiveMetrics(
  backendMetrics: Readonly<Record<string, PerpetualMarketMetricsLeg>> | undefined,
  varMetrics: Readonly<Record<string, PerpetualMarketMetricsLeg>>,
  unsupportedExtKeys: ReadonlySet<string>,
): Record<string, PerpetualMarketMetricsLeg> {
  const merged: Record<string, PerpetualMarketMetricsLeg> = { ...(backendMetrics ?? {}), ...varMetrics };
  for (const extKey of unsupportedExtKeys) {
    if (merged[extKey]) continue;
    const sep = extKey.indexOf(':');
    const exchange = sep > 0 ? extKey.slice(0, sep) : extKey;
    const symbol = sep > 0 ? extKey.slice(sep + 1) : extKey;
    merged[extKey] = {
      key: extKey,
      exchange,
      symbol,
      identity: extKey,
      status: 'unsupported',
      fetchedAt: null,
      volume24h: { value: null, currency: null, observedAt: null, source: '', error: '' },
      openInterest: { value: null, currency: null, observedAt: null, source: '', error: '' },
      error: '该标的仅单家外所在线，暂无法通过双腿指标接口读取',
    };
  }
  return merged;
}
