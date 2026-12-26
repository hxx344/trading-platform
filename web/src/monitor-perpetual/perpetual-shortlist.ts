import type { PerpetualDepthVerifyEntry, PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import type { FundingHistoryPairRequest } from '../../../src/vendor/perpetual-funding-history.ts';
import { fundingStabilityRankScore, type DirectedFundingStability } from '../../../src/vendor/perpetual-funding-stability.ts';
import { scannerDataStabilityForRow } from '../../../src/vendor/perpetual-scanner-data.ts';
import type { QualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import { isQuoteReduceOnly, normalizedFunding8h, perpetualSpreadKey, quoteIsFresh, quotePrice, quotePriceTime, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { estimatePerpetualHoldingScenario } from './perpetual-opportunity.ts';
import { keepPositions, rankingKey } from './perpetual-ranking-order.ts';
import type { ScannerHistoryTotals } from './perpetual-scanner-filters.ts';
import { evaluateFundingStabilityFilter, type FundingStabilityFilter } from './perpetual-truth.ts';

export function shortlistHistoryFailed(pair: FundingHistoryPairRequest, failedKeys: ReadonlySet<string>, errorWithoutReport: boolean) {
  return failedKeys.has(pair.longKey) || failedKeys.has(pair.shortKey) || (failedKeys.size === 0 && errorWithoutReport);
}

export interface ShortlistItem {
  row: PerpetualSpread;
  net: number;
  gross: number;
  cost: number;
  carry8h: number | null;
  bookAt: number;
  depthEntry?: PerpetualDepthVerifyEntry;
  stability30d?: DirectedFundingStability;
  stability7d?: DirectedFundingStability;
  stabilityScore?: number;
}

export interface ShortlistOptions {
  depthReport?: PerpetualDepthVerifyReport | null;
  scannerHistory?: ScannerHistoryTotals;
  fundingStabilityFilter?: FundingStabilityFilter | null;
  displayed?: ReadonlyMap<string, string>;
}

/** Compare all matched directions before grouping or pagination. An equal
 * entry/exit spread has no convergence profit in the funding scenario. */
export function shortlistOpportunities(
  rows: readonly PerpetualSpread[],
  funding: boolean,
  budget: QualityBudget,
  now: number,
  staleAfterMs: number,
  options?: ShortlistOptions,
) {
  const best = new Map<string, ShortlistItem>();
  const displayed = options?.displayed;
  let priced = 0, positive = 0;
  const depthItems = options?.depthReport?.items;
  const stabilityFilter = funding && options?.fundingStabilityFilter?.enabled ? options.fundingStabilityFilter : null;
  const historyReport = options?.scannerHistory ? { history: options.scannerHistory } : null;
  for (const row of rows) {
    const { long, short } = row;
    if (row.crossCurrency || long.quoteCurrency !== short.quoteCurrency || row.netUnavailableReason
      || long.exchange === 'variational' || short.exchange === 'variational'
      || [long, short].some(q => q.comparable === false || q.delisting || (q.delistingAt != null && q.delistingAt > 0) || isQuoteReduceOnly(q, now)
        || !quoteIsFresh(q, 'book', now, staleAfterMs) || !quotePrice(q, 'book', 'buy') || !quotePrice(q, 'book', 'sell'))) continue;
    const depthEntry = depthItems?.[perpetualSpreadKey(row)];
    if (depthEntry?.status === 'insufficient') continue;
    const a = quotePriceTime(long, 'book'), b = quotePriceTime(short, 'book');
    if (Math.abs(a - b) > 5000 || !Number.isFinite(row.spreadPercent) || !Number.isFinite(row.roundTripFeePercent)) continue;
    const l = normalizedFunding8h(long, now), s = normalizedFunding8h(short, now);
    const carry8h = l === null || s === null ? null : (s - l) * 100;
    const cost = row.roundTripFeePercent! + budget.slippagePercent;
    let gross = row.spreadPercent, net = row.netSpreadPercent;
    let stability30d: DirectedFundingStability | undefined;
    let stability7d: DirectedFundingStability | undefined;
    let stabilityScore: number | undefined;
    if (funding && historyReport) {
      stability30d = scannerDataStabilityForRow(historyReport, row, 720, now);
      stability7d = scannerDataStabilityForRow(historyReport, row, 168, now);
    }
    if (stabilityFilter) {
      if (evaluateFundingStabilityFilter(row, stabilityFilter, historyReport, now) !== 'match') continue;
      if (!stability30d?.metrics || stability30d.netPercent === null) continue;
      gross = stability30d.netPercent;
      net = stability30d.netPercent - cost;
      stabilityScore = fundingStabilityRankScore(
        stability30d.metrics,
        stability7d?.status === 'ready' && stability7d.validDays === 7 ? stability7d.metrics : null,
      );
    } else if (funding) {
      const scenario = estimatePerpetualHoldingScenario(row, budget, {
        holdingHours: 24, exitSpreadPercent: row.spreadPercent, priceMode: 'book', staleAfterMs,
      }, now);
      if (scenario.fundingPercent === null) continue;
      gross = scenario.fundingPercent;
      net = scenario.estimatedNetPercent;
    }
    if (net == null || !Number.isFinite(net) || !Number.isFinite(cost)) continue;
    priced++;
    if (net <= 0 || (funding && (carry8h === null || carry8h <= 0))) continue;
    // Do not spotlight a funding edge that cannot cover today's bid/ask
    // crossing if both books stand still. The displayed scenario stays
    // identical to the holding detail; this is an additional eligibility test.
    if (funding && net <= (short.ask! / long.bid! - 1) * 100 - row.spreadPercent) continue;
    positive++;
    const bookAt = Math.min(a, b);
    const previous = best.get(row.base);
    // Retain a card only after rechecking every eligibility gate above.
    // A previously shown pair can now be outside the top three, or even
    // behind another direction of the same coin.
    const preferred = displayed?.get(row.base);
    if (preferred && previous && rankingKey(previous.row) === preferred) continue;
    const better = !previous || (preferred && rankingKey(row) === preferred)
      || (stabilityFilter
        ? (stabilityScore! > (previous.stabilityScore ?? -Infinity)
          || (stabilityScore === previous.stabilityScore && (net > previous.net || (net === previous.net && bookAt > previous.bookAt))))
        : (net > previous.net || (net === previous.net && bookAt > previous.bookAt)));
    if (better) {
      best.set(row.base, {
        row, net, gross, cost, carry8h, bookAt,
        ...(depthEntry ? { depthEntry } : {}),
        ...(stability30d ? { stability30d } : {}),
        ...(stability7d ? { stability7d } : {}),
        ...(stabilityScore !== undefined ? { stabilityScore } : {}),
      });
    }
  }
  const ranked = [...best.values()].sort((a, b) => (stabilityFilter
    ? ((b.stabilityScore ?? -Infinity) - (a.stabilityScore ?? -Infinity))
    : 0)
    || b.net - a.net || b.bookAt - a.bookAt || a.row.base.localeCompare(b.row.base));
  const leaders = (displayed ? keepPositions(ranked, [...displayed.values()], item => rankingKey(item.row)) : ranked).slice(0, 3);
  return { leaders, priced, positive, bases: best.size };
}
