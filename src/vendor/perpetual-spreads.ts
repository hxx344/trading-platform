// 来自工作台 c84ba27 的 modules/monitor/lib/perpetual-spreads.ts。
import type { EquityPriceField, PerpetualExchange, PerpetualPairMode, PerpetualPriceMode, PerpetualQuote, PerpetualSnapshot } from "./perpetual-types.ts";
import { contractFeeMaxAgeMs, defaultQualityBudget, resolveTakerFee, validFeePercent, type QualityBudget } from "./perpetual-fees.ts";
import { quoteCurrencyFx, type PerpetualFxSnapshot } from "./perpetual-fx.ts";
import { fundingRateExpiresAt } from "./perpetual-funding-period.ts";

export interface PerpetualFilters {
  search: string;
  exchanges: string[] | null;
  pairMode: PerpetualPairMode;
  priceMode: PerpetualPriceMode;
  crossCurrency: boolean;
  minSpreadPercent: number;
  /** Minimum positive short-minus-long funding carry, in percentage points per eight hours. */
  minFundingSpreadPercent?: number;
  /** Scanner range inputs apply numeric bounds after discovery; other consumers keep legacy thresholds. */
  applyNumericThresholds?: boolean;
  favoritesOnly: boolean;
  favorites: string[];
  /** Gross/net use minSpreadPercent; funding uses its independent eight-hour threshold. */
  sortBy?: "gross" | "net" | "funding";
  favoritePairs?: string[];
  blockedPairs?: string[];
  /** Optional truth/tradability guards (off by default to preserve legacy callers). */
  excludeDelisting?: boolean;
  maxLegSpreadPercent?: number | null;
  maxMarkDeviationPercent?: number | null;
  minTopBookUsd?: number | null;
  maxBookAgeMs?: number | null;
  maxPairSkewMs?: number | null;
}

export interface PerpetualSpread {
  base: string;
  long: PerpetualQuote;
  short: PerpetualQuote;
  buyPrice: number;
  sellPrice: number;
  spreadPercent: number;
  /** Short funding income minus long funding expense, normalized to eight hours. */
  fundingSpread8h: number | null;
  updatedAt: number;
  crossCurrency: boolean;
  /** Estimated convergence edge after four taker fills and the configured slippage budget. */
  netSpreadPercent?: number | null;
  roundTripFeePercent?: number | null;
  netUnavailableReason?: "mark" | "cross-currency" | "fees" | "budget" | null;
  fxAdjusted?: boolean;
  fxAt?: number | null;
  rawSpreadPercent?: number;
  referenceBuyPrice?: number;
  referenceSellPrice?: number;
  /** Derived L1 microstructure metrics (percentage points / USDT). */
  longSpreadPct?: number | null;
  shortSpreadPct?: number | null;
  longMarkDevPct?: number | null;
  shortMarkDevPct?: number | null;
  longTopNotionalUsd?: number | null;
  shortTopNotionalUsd?: number | null;
  immediateCrossingCostPct?: number | null;
}

/** A direction and both contracts identify an opportunity, even within the same base. */
export const perpetualSpreadKey = (row: { base: string; long: Pick<PerpetualQuote, "exchange" | "symbol">; short: Pick<PerpetualQuote, "exchange" | "symbol"> }): string =>
  JSON.stringify([row.base, `${row.long.exchange}:${row.long.symbol}`, `${row.short.exchange}:${row.short.symbol}`]);

/** Legacy asset favorites remain active until the user removes them explicitly. */
export const perpetualSpreadIsFavorite = (row: Pick<PerpetualSpread, "base" | "long" | "short">, filters: PerpetualFilters): boolean =>
  filters.favorites.includes(row.base) || (filters.favoritePairs?.includes(perpetualSpreadKey(row)) ?? false);

const stableQuotes = new Set(["USD", "USDT", "USDC", "USD1", "USDG"]);
const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;
const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
const compareLegs = (leftLong: PerpetualQuote, leftShort: PerpetualQuote, rightLong: PerpetualQuote, rightShort: PerpetualQuote): number =>
  compareText(leftLong.exchange, rightLong.exchange) || compareText(leftLong.symbol, rightLong.symbol)
  || compareText(leftShort.exchange, rightShort.exchange) || compareText(leftShort.symbol, rightShort.symbol);

export function quotePriceTime(quote: Pick<PerpetualQuote, "bidAskAt" | "markAt" | "receivedAt">, mode: PerpetualPriceMode): number {
  const priceTime = mode === "book" ? quote.bidAskAt : quote.markAt;
  // A recent funding or ticker message must never make an older order book fresh.
  return typeof priceTime === "number" ? Math.min(priceTime, quote.receivedAt) : NaN;
}

export function quoteIsFresh(quote: Pick<PerpetualQuote, "bidAskAt" | "markAt" | "receivedAt">, mode: PerpetualPriceMode, now: number, staleAfterMs: number): boolean {
  const timestamp = quotePriceTime(quote, mode);
  return Number.isFinite(timestamp) && Number.isFinite(now) && staleAfterMs > 0 && timestamp > 0 && timestamp <= now + 5_000 && now - timestamp <= staleAfterMs;
}

export function normalizedFunding8h(
  quote: Pick<PerpetualQuote, "fundingRate" | "fundingIntervalHours" | "fundingAt"> & { nextFundingAt?: number | null; nextFundingAtUpdatedAt?: number; fundingVenueAt?: number },
  now?: number,
): number | null {
  if (quote.fundingRate === null || !Number.isFinite(quote.fundingRate) || !positive(quote.fundingIntervalHours) || quote.fundingIntervalHours > 168) return null;
  if (now !== undefined && (!Number.isFinite(now) || typeof quote.fundingAt !== "number" || !Number.isFinite(quote.fundingAt) || quote.fundingAt <= 0 || now - quote.fundingAt > 300_000 || quote.fundingAt > now + 5_000)) return null;
  if (now !== undefined && now >= fundingRateExpiresAt(quote.fundingAt, quote.fundingIntervalHours, quote.nextFundingAt, quote.nextFundingAtUpdatedAt, quote.fundingVenueAt)) return null;
  const normalized = quote.fundingRate * 8 / quote.fundingIntervalHours;
  return Number.isFinite(normalized) ? normalized : null;
}

export function quotePrice(quote: Pick<PerpetualQuote, "bid" | "ask" | "mark">, mode: PerpetualPriceMode, side: "buy" | "sell"): number | null {
  if (mode === "mark") return positive(quote.mark) ? quote.mark : null;
  // Crossed books indicate an incomplete or invalid upstream update.
  if (positive(quote.bid) && positive(quote.ask) && quote.bid > quote.ask) return null;
  const price = side === "buy" ? quote.ask : quote.bid;
  return positive(price) ? price : null;
}

export function isQuoteReduceOnly(quote: Pick<PerpetualQuote, "reduceOnly" | "reduceOnlyAt">, now: number): boolean {
  if (quote.reduceOnly === true) return true;
  return typeof quote.reduceOnlyAt === "number" && Number.isFinite(quote.reduceOnlyAt) && quote.reduceOnlyAt > 0 && quote.reduceOnlyAt <= now;
}

export function quoteLegSpreadPercent(quote: Pick<PerpetualQuote, "bid" | "ask">): number | null {
  if (!positive(quote.bid) || !positive(quote.ask) || quote.ask < quote.bid) return null;
  const mid = (quote.bid + quote.ask) / 2;
  return mid > 0 ? ((quote.ask - quote.bid) / mid) * 100 : null;
}

export function quoteMarkDeviationPercent(
  quote: PerpetualQuote,
  side: "buy" | "sell",
  now: number,
  staleAfterMs: number,
): number | null {
  const execPrice = quotePrice(quote, "book", side);
  if (execPrice === null || !positive(quote.mark)) return null;
  if (typeof quote.markAt === "number" && !quoteIsFresh(quote, "mark", now, staleAfterMs)) return null;
  return (Math.abs(execPrice - quote.mark) / quote.mark) * 100;
}

export function quoteTopNotionalUsd(
  quote: Pick<PerpetualQuote, "bid" | "ask" | "bidSize" | "askSize" | "quoteCurrency">,
  side: "buy" | "sell",
  fxRate: { bid: number; ask: number } | null = null,
): number | null {
  const levelPrice = side === "buy" ? quote.ask : quote.bid;
  const levelSize = side === "buy" ? quote.askSize : quote.bidSize;
  if (!positive(levelPrice) || typeof levelSize !== "number" || !Number.isFinite(levelSize) || levelSize <= 0) return null;
  const rate = quote.quoteCurrency === "USDT" ? 1 : side === "buy" ? fxRate?.ask : fxRate?.bid;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
  const notional = levelPrice * levelSize * rate;
  return Number.isFinite(notional) && notional > 0 ? notional : null;
}

const CRYPTO_MARK_CONFLICT_EXEC_RATIO = 1.3;
const CRYPTO_MARK_CONFLICT_MARK_RATIO = 1.25;
const CRYPTO_EXTREME_EXEC_RATIO = 2.0;

function cryptoAnomalyReview(
  base: string,
  long: PerpetualQuote,
  short: PerpetualQuote,
  referenceBuyPrice: number,
  referenceSellPrice: number,
  longRate: number,
  shortRate: number,
  now: number,
  staleAfterMs: number,
): string | null {
  const execRatio = priceRatio(referenceBuyPrice, referenceSellPrice);
  if (execRatio < CRYPTO_MARK_CONFLICT_EXEC_RATIO) return null;
  const names = [`${long.exchange}/${long.symbol}`, `${short.exchange}/${short.symbol}`].sort().join("、");
  const longMarkFresh = positive(long.mark) && (typeof long.markAt !== "number" || quoteIsFresh(long, "mark", now, staleAfterMs));
  const shortMarkFresh = positive(short.mark) && (typeof short.markAt !== "number" || quoteIsFresh(short, "mark", now, staleAfterMs));
  if (longMarkFresh && shortMarkFresh) {
    const markRatio = priceRatio(long.mark! * longRate, short.mark! * shortRate);
    if (markRatio >= CRYPTO_MARK_CONFLICT_MARK_RATIO) {
      return `${base} · ${names} · 两所报价相差 ${execRatio.toFixed(2)} 倍且标记价相差 ${markRatio.toFixed(2)} 倍（疑似同名异币或合约面值口径不同）`;
    }
  }
  if (execRatio >= CRYPTO_EXTREME_EXEC_RATIO) {
    return `${base} · ${names} · 两所报价相差 ${execRatio.toFixed(2)} 倍（疑似同名异币或异常报价）`;
  }
  return null;
}

function compatiblePair(long: PerpetualExchange, short: PerpetualExchange, mode: PerpetualPairMode): boolean {
  if (long.id === short.id) return false;
  if (mode === "cex-dex") return long.kind !== short.kind;
  if (mode === "cex-cex") return long.kind === "cex" && short.kind === "cex";
  if (mode === "dex-dex") return long.kind === "dex" && short.kind === "dex";
  return true;
}

// In multiplicative distance this is halfway between parity and a 3-for-2 split.
// Only a separate, current venue reference can explain a larger dislocation as a price spread.
const EQUITY_RECHECK_RATIO = Math.sqrt(1.5);
const EQUITY_REFERENCE_AGREEMENT = 1.03;
const priceRatio = (a: number, b: number) => Math.max(a, b) / Math.min(a, b);

// Older snapshots only carry bidAskAt (the older side). Their receipt is an upper bound
// on formation time, never a lower bound on when either side was actually observed.
function lastBookObservation(quote: PerpetualQuote, sides: "bid" | "ask" | "both"): number {
  const bid = sides === "ask" ? -Infinity : quote.bidAt ?? quote.receivedAt;
  const ask = sides === "bid" ? -Infinity : quote.askAt ?? quote.receivedAt;
  return Math.min(quote.receivedAt, Math.max(bid, ask));
}

function equityUnitReview(left: PerpetualQuote, right: PerpetualQuote, mode: PerpetualPriceMode, leftRate: number, rightRate: number, now: number): string | null {
  const bookMid = (quote: PerpetualQuote) => positive(quote.bid) && positive(quote.ask) && quote.ask >= quote.bid ? (quote.bid + quote.ask) / 2 : null;
  const a = mode === "mark" ? left.mark : bookMid(left), b = mode === "mark" ? right.mark : bookMid(right);
  // With only one book side, compare only a genuine non-overlapping bid/ask. A wide or incomplete
  // book cannot manufacture evidence of a unit change from an arbitrary side taken as its midpoint.
  const sellLeft = positive(left.bid) && positive(right.ask) ? left.bid * leftRate / (right.ask * rightRate) : 0;
  const sellRight = positive(right.bid) && positive(left.ask) ? right.bid * rightRate / (left.ask * leftRate) : 0;
  const executableRatio = Math.max(sellLeft, sellRight);
  const names = () => [`${left.exchange}/${left.symbol}`, `${right.exchange}/${right.symbol}`].sort().join("、");
  if ([left, right].some(quote => mode === "mark" ? quote.equityEvidence?.mark?.ambiguous : quote.equityEvidence?.bid?.ambiguous || quote.equityEvidence?.ask?.ambiguous)) {
    return `${left.base.slice(7)} · ${names()} · ${mode === "mark" ? "标记价" : "盘口"}的不同报价落在重叠的源时间内，等待下一次可排序的报价`;
  }
  if (mode === "book" && executableRatio < EQUITY_RECHECK_RATIO) return null;
  const bothMids = positive(a) && positive(b);
  const ratio = bothMids ? priceRatio(a * leftRate, b * rightRate) : executableRatio;
  if (ratio < EQUITY_RECHECK_RATIO) return null;
  const reference = (quote: PerpetualQuote, side: "bid" | "ask") => {
    const primaryAt = mode === "mark" ? quotePriceTime(quote, "mark") : lastBookObservation(quote, bothMids ? "both" : side);
    const primary: EquityPriceField[] = mode === "mark" ? ["mark"] : bothMids ? ["bid", "ask"] : [side];
    const [value, stamp, source, referenceFields] = quote.equityIndexAt != null
      ? [quote.equityIndex, quote.equityIndexAt, "指数", ["equityIndex"]] as const
      : mode === "book" ? [quote.mark, quote.markAt, "标记价", ["mark"]] as const : [bookMid(quote), quote.bidAskAt, "盘口中间价", ["bid", "ask"]] as const;
    const firstAt = Math.min(quote.receivedAt, stamp ?? NaN);
    const lastAt = source === "盘口中间价" ? lastBookObservation(quote, "both") : firstAt;
    // A row proves co-observation only for fields actually accepted from it. Separate rows need disjoint venue-clock intervals.
    const ordered = referenceFields.every(field => {
      const ref = quote.equityEvidence?.[field];
      return ref?.row && primary.every(field => {
        const price = quote.equityEvidence?.[field];
        return price?.row && (price.row === ref.row || ref.confirmedFromUs > price.throughUs);
      });
    });
    const localSpan = Math.max(lastAt, primaryAt) - Math.min(firstAt, primaryAt);
    if (!ordered || typeof value !== "number" || !positive(value) || !(lastAt >= firstAt && lastAt <= now + 5_000 && localSpan <= 5_000)) return null;
    return { value, firstAt, lastAt, source };
  };
  const first = reference(left, sellLeft >= sellRight ? "bid" : "ask"), second = reference(right, sellLeft >= sellRight ? "ask" : "bid");
  const priceKind = mode === "mark" ? "标记价" : a !== null && b !== null ? "盘口中间价" : "两腿可成交报价";
  const evidence = `${left.base.slice(7)} · ${names()} · ${priceKind}相差 ${ratio.toFixed(2)} 倍`;
  if (!first || !second || Math.max(first.lastAt, second.lastAt) - Math.min(first.firstAt, second.firstAt) > 5_000) return `${evidence}，缺少变价后同步的指数或参考报价`;
  const referenceRatio = priceRatio(first.value * leftRate, second.value * rightRate);
  if (referenceRatio <= EQUITY_REFERENCE_AGREEMENT) return null;
  const sources = [...new Set([first.source, second.source])].sort().join("与");
  return `${evidence}，两所${sources}相差 ${referenceRatio.toFixed(2)} 倍`;
}

export function rankPerpetualSpreads(snapshot: PerpetualSnapshot, filters: PerpetualFilters, now: number, budget: QualityBudget = defaultQualityBudget, fx: PerpetualFxSnapshot | null = null): PerpetualSpread[] {
  return collectPerpetualSpreads(snapshot, filters, now, false, budget, fx);
}

/** Bounded background discovery: watched pairs are sampled separately by the history service. */
export function rankBestPerpetualSpreads(snapshot: PerpetualSnapshot, filters: PerpetualFilters, now: number, budget: QualityBudget = defaultQualityBudget, fx: PerpetualFxSnapshot | null = null): PerpetualSpread[] {
  return collectPerpetualSpreads(snapshot, filters, now, true, budget, fx);
}

function rankingContext(snapshot: PerpetualSnapshot, filters: PerpetualFilters, now: number, budget: QualityBudget, fx: PerpetualFxSnapshot | null) {
  const venues = new Map(snapshot.exchanges.map(exchange => [exchange.id, exchange]));
  const selected = filters.exchanges === null ? null : new Set(filters.exchanges);
  const favorites = new Set(filters.favorites);
  const favoritePairs = new Set(filters.favoritePairs);
  const blockedPairs = new Set(filters.blockedPairs);
  const search = filters.search.trim().toUpperCase();
  const netSort = filters.sortBy === "net";
  const fundingSort = filters.sortBy === "funding";
  const applyNumericThresholds = filters.applyNumericThresholds !== false;
  const excludeDelisting = filters.excludeDelisting === true;
  const maxLegSpreadPercent = typeof filters.maxLegSpreadPercent === "number" && Number.isFinite(filters.maxLegSpreadPercent) && filters.maxLegSpreadPercent > 0 ? filters.maxLegSpreadPercent : null;
  const maxMarkDeviationPercent = typeof filters.maxMarkDeviationPercent === "number" && Number.isFinite(filters.maxMarkDeviationPercent) && filters.maxMarkDeviationPercent > 0 ? filters.maxMarkDeviationPercent : null;
  const minTopBookUsd = typeof filters.minTopBookUsd === "number" && Number.isFinite(filters.minTopBookUsd) && filters.minTopBookUsd > 0 ? filters.minTopBookUsd : null;
  const effectiveStaleMs = typeof filters.maxBookAgeMs === "number" && Number.isFinite(filters.maxBookAgeMs) && filters.maxBookAgeMs > 0
    ? Math.min(snapshot.staleAfterMs, filters.maxBookAgeMs)
    : snapshot.staleAfterMs;
  const effectiveSkewMs = typeof filters.maxPairSkewMs === "number" && Number.isFinite(filters.maxPairSkewMs) && filters.maxPairSkewMs > 0
    ? Math.min(5_000, filters.maxPairSkewMs)
    : 5_000;
  const comparableMetric = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? value : -Infinity;
  const compare = (a: PerpetualSpread, b: PerpetualSpread) =>
    (fundingSort ? comparableMetric(b.fundingSpread8h) - comparableMetric(a.fundingSpread8h) : netSort ? comparableMetric(b.netSpreadPercent) - comparableMetric(a.netSpreadPercent) : b.spreadPercent - a.spreadPercent)
    || compareText(a.base, b.base) || compareLegs(a.long, a.short, b.long, b.short);
  return { compare, collect(base: string, source: Iterable<PerpetualQuote>, bestPerBase: boolean, reviews?: Set<string>, anomalies?: Set<string>): PerpetualSpread[] {
    if (snapshot.status === "unavailable" || (search && !base.includes(search))) return [];
    if (filters.favoritesOnly && !favorites.has(base) && favoritePairs.size === 0) return [];
    const quotes = [];
    for (const quote of source) {
      const venue = venues.get(quote.exchange);
      if (!venue || venue.status !== "live" || quote.comparable === false || (selected && !selected.has(quote.exchange))) continue;
      if (excludeDelisting && (quote.delisting === true || isQuoteReduceOnly(quote, now))) continue;
      if (!quoteIsFresh(quote, filters.priceMode, now, effectiveStaleMs)) continue;
      const quoteFx = filters.crossCurrency || quote.quoteCurrency !== "USDT" ? quoteCurrencyFx(quote.quoteCurrency, fx, now) : null;
      // Resolve each contract once; a venue can participate in many combinations.
      quotes.push({
        quote, venue, time: quotePriceTime(quote, filters.priceMode),
        buy: quotePrice(quote, filters.priceMode, "buy"), sell: quotePrice(quote, filters.priceMode, "sell"),
        funding: normalizedFunding8h(quote, now), fee: resolveTakerFee(quote, budget.takerOverrides, now).percent,
        fx: quoteFx,
        legSpreadPct: quoteLegSpreadPercent(quote),
        buyMarkDevPct: quoteMarkDeviationPercent(quote, "buy", now, snapshot.staleAfterMs),
        sellMarkDevPct: quoteMarkDeviationPercent(quote, "sell", now, snapshot.staleAfterMs),
        buyTopUsd: quoteTopNotionalUsd(quote, "buy", quoteFx),
        sellTopUsd: quoteTopNotionalUsd(quote, "sell", quoteFx),
      });
    }
    const rows: PerpetualSpread[] = [];
    if (quotes.length < 2) return rows;
    let best: PerpetualSpread | null = null;
    let bestMetric = -Infinity;
    for (const longLeg of quotes) {
      const long = longLeg.quote;
      const buyPrice = longLeg.buy;
      if (buyPrice === null) continue;
      if (filters.priceMode === "book") {
        if (maxLegSpreadPercent !== null && (longLeg.legSpreadPct === null || longLeg.legSpreadPct > maxLegSpreadPercent)) continue;
        if (maxMarkDeviationPercent !== null && longLeg.buyMarkDevPct !== null && longLeg.buyMarkDevPct > maxMarkDeviationPercent) continue;
        if (minTopBookUsd !== null && (longLeg.buyTopUsd === null || longLeg.buyTopUsd < minTopBookUsd)) continue;
      }
      for (const shortLeg of quotes) {
        const short = shortLeg.quote;
        if (!compatiblePair(longLeg.venue, shortLeg.venue, filters.pairMode)) continue;
        if (Math.abs(longLeg.time - shortLeg.time) > effectiveSkewMs) continue;
        const crossCurrency = long.quoteCurrency !== short.quoteCurrency;
        if (crossCurrency && (!filters.crossCurrency || !stableQuotes.has(long.quoteCurrency) || !stableQuotes.has(short.quoteCurrency))) continue;
        const sellPrice = shortLeg.sell;
        if (sellPrice === null) continue;
        if (filters.priceMode === "book") {
          if (maxLegSpreadPercent !== null && (shortLeg.legSpreadPct === null || shortLeg.legSpreadPct > maxLegSpreadPercent)) continue;
          if (maxMarkDeviationPercent !== null && shortLeg.sellMarkDevPct !== null && shortLeg.sellMarkDevPct > maxMarkDeviationPercent) continue;
          if (minTopBookUsd !== null && (shortLeg.sellTopUsd === null || shortLeg.sellTopUsd < minTopBookUsd)) continue;
        }
        // Never compare unlike currency units directly or silently assume a stablecoin peg.
        if (crossCurrency && (!longLeg.fx || !shortLeg.fx)) continue;
        if (blockedPairs.size || (filters.favoritesOnly && !favorites.has(base))) {
          const key = perpetualSpreadKey({ base, long, short });
          if (blockedPairs.has(key) || (filters.favoritesOnly && !favorites.has(base) && !favoritePairs.has(key))) continue;
        }
        const longMidRate = crossCurrency ? (longLeg.fx!.bid + longLeg.fx!.ask) / 2 : 1;
        const shortMidRate = crossCurrency ? (shortLeg.fx!.bid + shortLeg.fx!.ask) / 2 : 1;
        if (base.startsWith("EQUITY:")) {
          const review = equityUnitReview(long, short, filters.priceMode, longMidRate, shortMidRate, now);
          if (review) { reviews?.add(review); continue; }
        }
        const referenceBuyPrice = crossCurrency ? buyPrice * longLeg.fx!.ask : buyPrice;
        const referenceSellPrice = crossCurrency ? sellPrice * shortLeg.fx!.bid : sellPrice;
        if (!base.startsWith("EQUITY:")) {
          const anomaly = cryptoAnomalyReview(base, long, short, referenceBuyPrice, referenceSellPrice, longMidRate, shortMidRate, now, snapshot.staleAfterMs);
          if (anomaly) { anomalies?.add(anomaly); continue; }
        }
        const spreadPercent = (referenceSellPrice / referenceBuyPrice - 1) * 100;
        if (!Number.isFinite(spreadPercent)) continue;
        const roundTripFeePercent = longLeg.fee === null || shortLeg.fee === null ? null : 2 * (longLeg.fee + shortLeg.fee);
        const netUnavailableReason = filters.priceMode === "mark" ? "mark" : roundTripFeePercent === null ? "fees" : !validFeePercent(budget.slippagePercent) ? "budget" : null;
        const netSpreadPercent = netUnavailableReason === null ? spreadPercent - roundTripFeePercent! - budget.slippagePercent : null;
        const longFunding = longLeg.funding, shortFunding = shortLeg.funding;
        const fundingSpread8h = longFunding === null || shortFunding === null ? null : shortFunding - longFunding;
        const metric = fundingSort ? fundingSpread8h === null ? null : fundingSpread8h * 100 : netSort ? netSpreadPercent : spreadPercent;
        if (applyNumericThresholds) {
          if (metric === null) continue;
          if (fundingSort ? !Number.isFinite(metric) || metric <= 0 || metric < (filters.minFundingSpreadPercent ?? 0) : metric < filters.minSpreadPercent) continue;
        }
        const orderingMetric = comparableMetric(metric);
        if (best && (orderingMetric < bestMetric || (orderingMetric === bestMetric && compareLegs(long, short, best.long, best.short) >= 0))) continue;
        const longExitPrice = positive(long.bid) ? (crossCurrency ? long.bid * longLeg.fx!.bid : long.bid) : null;
        const shortExitPrice = positive(short.ask) ? (crossCurrency ? short.ask * shortLeg.fx!.ask : short.ask) : null;
        const immediateCrossingCostPct = filters.priceMode === "book" && longExitPrice !== null && shortExitPrice !== null && referenceBuyPrice > 0
          ? Math.max(0, ((referenceBuyPrice - longExitPrice) + (shortExitPrice - referenceSellPrice)) / referenceBuyPrice * 100)
          : null;
        const row: PerpetualSpread = { base, long, short, buyPrice, sellPrice, spreadPercent, fundingSpread8h,
          updatedAt: Math.min(longLeg.time, shortLeg.time), crossCurrency, roundTripFeePercent, netSpreadPercent, netUnavailableReason,
          fxAdjusted: crossCurrency, fxAt: crossCurrency ? Math.min(longLeg.fx!.at, shortLeg.fx!.at) : null,
          rawSpreadPercent: (sellPrice / buyPrice - 1) * 100, referenceBuyPrice, referenceSellPrice,
          longSpreadPct: longLeg.legSpreadPct, shortSpreadPct: shortLeg.legSpreadPct,
          longMarkDevPct: longLeg.buyMarkDevPct, shortMarkDevPct: shortLeg.sellMarkDevPct,
          longTopNotionalUsd: longLeg.buyTopUsd, shortTopNotionalUsd: shortLeg.sellTopUsd,
          immediateCrossingCostPct };
        if (bestPerBase) { best = row; bestMetric = orderingMetric; } else rows.push(row);
      }
    }
    if (best) rows.push(best);
    return rows;
  } };
}

function collectPerpetualSpreads(snapshot: PerpetualSnapshot, filters: PerpetualFilters, now: number, bestPerBase: boolean, budget: QualityBudget, fx: PerpetualFxSnapshot | null): PerpetualSpread[] {
  if (snapshot.status === "unavailable") return [];
  const context = rankingContext(snapshot, filters, now, budget, fx);
  const groups = new Map<string, PerpetualQuote[]>();
  for (const quote of snapshot.quotes) {
    const group = groups.get(quote.base);
    if (group) group.push(quote); else groups.set(quote.base, [quote]);
  }
  const rows: PerpetualSpread[] = [];
  for (const [base, quotes] of groups) rows.push(...context.collect(base, quotes, bestPerBase));
  // Compare fields directly: no per-comparison key allocation or locale-dependent ties.
  return rows.sort(context.compare);
}

export interface PerpetualQuoteSelection {
  byKey: Map<string, PerpetualQuote>;
  keys: string[];
  baseCount: number;
}

/** Price updates replace values, not the alphabetical market ordering or filter membership. */
export function createPerpetualQuoteSelector() {
  let previousQuotes: PerpetualQuote[] | null = null;
  let byKey = new Map<string, PerpetualQuote>();
  let order: string[] = [];
  let baseCount = 0;
  let search = "", exchanges: string[] | null | undefined, favorites: string[] | undefined, favoritePairs: string[] | undefined, favoritesOnly = false;
  let keys: string[] = [];
  return (quotes: PerpetualQuote[], filters: PerpetualFilters): PerpetualQuoteSelection => {
    let catalogChanged = previousQuotes === null;
    if (quotes !== previousQuotes) {
      const next = new Map<string, PerpetualQuote>();
      for (const quote of quotes) {
        const key = `${quote.exchange}:${quote.symbol}`, previous = byKey.get(key);
        if (!previous || previous.base !== quote.base || previous.displayBase !== quote.displayBase) catalogChanged = true;
        next.set(key, quote);
      }
      if (next.size !== byKey.size) catalogChanged = true;
      byKey = next;
      previousQuotes = quotes;
      if (catalogChanged) {
        order = [...next.keys()].sort((a, b) => { const left = next.get(a)!, right = next.get(b)!; return left.base.localeCompare(right.base) || left.exchange.localeCompare(right.exchange) || left.symbol.localeCompare(right.symbol); });
        baseCount = new Set(quotes.map(quote => quote.base)).size;
      }
    }
    const nextSearch = filters.search.trim().toUpperCase();
    if (catalogChanged || search !== nextSearch || exchanges !== filters.exchanges || favorites !== filters.favorites || favoritePairs !== filters.favoritePairs || favoritesOnly !== filters.favoritesOnly) {
      search = nextSearch; exchanges = filters.exchanges; favorites = filters.favorites; favoritePairs = filters.favoritePairs; favoritesOnly = filters.favoritesOnly;
      const selected = exchanges === null ? null : new Set(exchanges);
      const starred = new Set(favorites);
      const starredContracts = new Set<string>();
      for (const key of favoritePairs ?? []) {
        try { const tuple = JSON.parse(key); if (Array.isArray(tuple) && tuple.length === 3) { starredContracts.add(tuple[1]); starredContracts.add(tuple[2]); } } catch { /* Invalid saved key. */ }
      }
      keys = order.filter(key => {
        const quote = byKey.get(key)!;
        return (!selected || selected.has(quote.exchange)) && (!favoritesOnly || starred.has(quote.base) || starredContracts.has(key))
          && (!search || `${quote.base} ${quote.displayBase ?? ""} ${quote.symbol}`.toUpperCase().includes(search));
      });
    }
    return { byKey, keys, baseCount };
  };
}

/** Missing prices are unavailable, not stale; both stay out of executable rankings. */
export function classifyPerpetualQuote(quote: PerpetualQuote, mode: PerpetualPriceMode, now: number, staleAfterMs: number): "fresh" | "stale" | "unavailable" {
  const time = quotePriceTime(quote, mode);
  if (!Number.isFinite(time) || time <= 0 || time > now + 5_000 || (quotePrice(quote, mode, "buy") === null && quotePrice(quote, mode, "sell") === null)) return "unavailable";
  return now - time > staleAfterMs ? "stale" : "fresh";
}

function quoteRankingExpiry(quote: PerpetualQuote, mode: PerpetualPriceMode, staleAfterMs: number, now: number): number {
  let expiry = Infinity;
  const deadline = (timestamp: number | null | undefined, maxAge: number) => {
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return;
    if (timestamp > now + 5_000) expiry = Math.min(expiry, timestamp - 5_000);
    if (timestamp + maxAge + 1 > now) expiry = Math.min(expiry, timestamp + maxAge + 1);
  };
  deadline(quotePriceTime(quote, mode), staleAfterMs);
  if (quote.receivedAt > now + 5_000 && quote.base.startsWith("EQUITY:")) {
    const referenceAt = quote.equityIndexAt ?? (mode === "book" ? quote.markAt : lastBookObservation(quote, "both"));
    const lastAt = Math.min(quote.receivedAt, referenceAt ?? NaN);
    if (lastAt > now + 5_000) expiry = Math.min(expiry, lastAt - 5_000);
  }
  deadline(quote.fundingAt, 300_000);
  deadline(quote.takerFeeAt, contractFeeMaxAgeMs);
  if (typeof quote.reduceOnlyAt === "number" && Number.isFinite(quote.reduceOnlyAt) && quote.reduceOnlyAt > now) {
    expiry = Math.min(expiry, quote.reduceOnlyAt);
  }
  return expiry;
}

/** Rebuild only changed/expired assets; retained rows preserve identity across other assets' ticks. */
export function createPerpetualRankingSelector() {
  let previousQuotes: PerpetualQuote[] | null = null;
  let previousByKey = new Map<string, PerpetualQuote>();
  const groups = new Map<string, { quotes: Map<string, PerpetualQuote>; rows: PerpetualSpread[]; nextExpiry: number }>();
  let previousSettings = "";
  let settingsKey = "";
  let previousFilters: PerpetualFilters | null = null;
  let previousBudget: QualityBudget | null = null;
  let previousFx: PerpetualFxSnapshot | null = null;
  let nextFxExpiry = Infinity;
  let previousVenues = "";
  let previousStatus = "";
  let previousStaleAfter = 0;
  let previousNow = 0;
  let result: PerpetualSpread[] = [];
  const reviews = new Map<string, Set<string>>();
  const anomalies = new Map<string, Set<string>>();
  const select = (snapshot: PerpetualSnapshot, filters: PerpetualFilters, now: number, budget: QualityBudget = defaultQualityBudget, fx: PerpetualFxSnapshot | null = null): PerpetualSpread[] => {
    const effectiveStaleMs = typeof filters.maxBookAgeMs === "number" && Number.isFinite(filters.maxBookAgeMs) && filters.maxBookAgeMs > 0
      ? Math.min(snapshot.staleAfterMs, filters.maxBookAgeMs)
      : snapshot.staleAfterMs;
    const venueKey = snapshot.exchanges.map(exchange => `${exchange.id}:${exchange.kind}:${exchange.status}`).join("|");
    const statusKey = snapshot.status === "unavailable" ? "unavailable" : "available";
    if (filters !== previousFilters || budget !== previousBudget) settingsKey = JSON.stringify([filters, budget]);
    const allChanged = previousQuotes === null || settingsKey !== previousSettings || venueKey !== previousVenues || statusKey !== previousStatus || snapshot.staleAfterMs !== previousStaleAfter || now < previousNow
      || fx !== previousFx || now >= nextFxExpiry;
    const dirty = new Set<string>();
    if (snapshot.quotes !== previousQuotes) {
      const nextByKey = new Map<string, PerpetualQuote>();
      for (const quote of snapshot.quotes) {
        const key = `${quote.exchange}:${quote.symbol}`;
        const previous = previousByKey.get(key);
        nextByKey.set(key, quote);
        if (previous === quote) continue;
        if (previous && previous.base !== quote.base) {
          groups.get(previous.base)?.quotes.delete(key);
          dirty.add(previous.base);
        }
        let group = groups.get(quote.base);
        if (!group) { group = { quotes: new Map(), rows: [], nextExpiry: Infinity }; groups.set(quote.base, group); }
        group.quotes.set(key, quote);
        dirty.add(quote.base);
      }
      for (const [key, quote] of previousByKey) {
        if (nextByKey.has(key)) continue;
        groups.get(quote.base)?.quotes.delete(key);
        dirty.add(quote.base);
      }
      previousByKey = nextByKey;
    }
    for (const [base, group] of groups) {
      if (!group.quotes.size) { groups.delete(base); dirty.add(base); }
      else if (allChanged || now >= group.nextExpiry) dirty.add(base);
    }
    if (dirty.size) {
      const context = rankingContext(snapshot, filters, now, budget, fx);
      const changedRows: PerpetualSpread[] = [];
      let changedGroupCount = 0;
      for (const base of dirty) {
        reviews.delete(base);
        anomalies.delete(base);
        const group = groups.get(base);
        if (!group) continue;
        changedGroupCount++;
        const reasons = base.startsWith("EQUITY:") ? new Set<string>() : undefined;
        const anomalySet = base.startsWith("EQUITY:") ? undefined : new Set<string>();
        group.rows = context.collect(base, group.quotes.values(), false, reasons, anomalySet);
        if (reasons?.size) reviews.set(base, reasons);
        if (anomalySet?.size) anomalies.set(base, anomalySet);
        changedRows.push(...group.rows);
        group.nextExpiry = Infinity;
        for (const quote of group.quotes.values()) group.nextExpiry = Math.min(group.nextExpiry, quoteRankingExpiry(quote, filters.priceMode, effectiveStaleMs, now));
      }
      changedRows.sort(context.compare);
      if (allChanged || changedGroupCount === groups.size) result = changedRows;
      else {
        // The unaffected part is already sorted. Merge new rows without sorting the whole market.
        const merged: PerpetualSpread[] = [];
        let oldIndex = 0, changedIndex = 0;
        while (oldIndex < result.length || changedIndex < changedRows.length) {
          while (oldIndex < result.length && dirty.has(result[oldIndex].base)) oldIndex++;
          if (oldIndex >= result.length) { while (changedIndex < changedRows.length) merged.push(changedRows[changedIndex++]); break; }
          if (changedIndex >= changedRows.length || context.compare(result[oldIndex], changedRows[changedIndex]) <= 0) merged.push(result[oldIndex++]);
          else merged.push(changedRows[changedIndex++]);
        }
        result = merged;
      }
    }
    previousQuotes = snapshot.quotes; previousSettings = settingsKey; previousVenues = venueKey;
    previousFilters = filters; previousBudget = budget;
    previousFx = fx;
    nextFxExpiry = Infinity;
    if (fx) {
      for (const rate of Object.values(fx.rates)) {
        const deadline = rate.at + Math.min(180_000, fx.staleAfterMs) + 1;
        if (deadline > now) nextFxExpiry = Math.min(nextFxExpiry, deadline);
        if (rate.at > now + 5_000) nextFxExpiry = Math.min(nextFxExpiry, rate.at - 5_000);
      }
    }
    previousStatus = statusKey; previousStaleAfter = snapshot.staleAfterMs; previousNow = now;
    return result;
  };
  return Object.assign(select, {
    equityReviews: () => [...reviews.values()].flatMap(reasons => [...reasons]).sort(),
    anomalyReviews: () => [...anomalies.values()].flatMap(reasons => [...reasons]).sort(),
  });
}

export const defaultPerpetualFilters: PerpetualFilters = {
  search: "", exchanges: null, pairMode: "all", priceMode: "book", crossCurrency: false,
  minSpreadPercent: 0, minFundingSpreadPercent: 0, favoritesOnly: false, favorites: [],
  sortBy: "gross", favoritePairs: [], blockedPairs: [],
};

/** Versioned browser preferences are untrusted and may have been written by an older release. */
export function parsePerpetualPreferences(value: string | null): PerpetualFilters {
  if (!value) return { ...defaultPerpetualFilters, favorites: [] };
  try {
    const parsed = JSON.parse(value);
    if (!parsed || ![1, 2].includes(parsed.version)) return { ...defaultPerpetualFilters, favorites: [] };
    const strings = (items: unknown): string[] => Array.isArray(items) ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.length <= 80))].slice(0, 1000) : [];
    return {
      search: typeof parsed.search === "string" ? parsed.search.slice(0, 40) : "",
      exchanges: Array.isArray(parsed.exchanges) ? strings(parsed.exchanges) : null,
      pairMode: ["all", "cex-dex", "cex-cex", "dex-dex"].includes(parsed.pairMode) ? parsed.pairMode : "all",
      priceMode: parsed.priceMode === "mark" ? "mark" : "book",
      crossCurrency: parsed.crossCurrency === true,
      minSpreadPercent: typeof parsed.minSpreadPercent === "number" && Number.isFinite(parsed.minSpreadPercent) ? Math.min(1000, Math.max(-100, parsed.minSpreadPercent)) : 0,
      minFundingSpreadPercent: typeof parsed.minFundingSpreadPercent === "number" && Number.isFinite(parsed.minFundingSpreadPercent) ? Math.min(1000, Math.max(0, parsed.minFundingSpreadPercent)) : 0,
      favoritesOnly: parsed.favoritesOnly === true,
      favorites: strings(parsed.favorites),
      sortBy: parsed.sortBy === "funding" ? "funding" : parsed.sortBy === "net" ? "net" : "gross",
      favoritePairs: parsePairKeys(parsed.favoritePairs),
      blockedPairs: parsePairKeys(parsed.blockedPairs),
    };
  } catch { return { ...defaultPerpetualFilters, favorites: [] }; }
}

/** Pair keys can contain namespaced contracts, so validate the tuple rather than splitting on ':'. */
function parsePairKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const key of value) {
    if (typeof key !== "string" || key.length > 512) continue;
    try {
      const tuple = JSON.parse(key);
      if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(item => typeof item === "string" && item.length > 0 && item.length <= 160)) continue;
      if (!tuple[1].includes(":") || !tuple[2].includes(":") || tuple[1] === tuple[2]) continue;
      keys.add(JSON.stringify(tuple));
      if (keys.size >= 1000) break;
    } catch { /* Ignore malformed browser preferences. */ }
  }
  return [...keys];
}
